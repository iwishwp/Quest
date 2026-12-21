import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type { AgentRole, Task } from '@quest/protocol';
import type { AgentCallbacks, AgentChannelToolContext, AgentRuntime, LiveAgentHandle } from './types.js';

interface PiRpcEvent {
  type?: string;
  event?: string;
  delta?: string;
  text?: string;
  toolName?: string;
  assistantMessageEvent?: {
    type?: string;
    delta?: string;
  };
  error?: string;
}

/**
 * Native Pi coding agent RPC runtime (`pi --mode rpc`, NDJSON over stdio).
 * Aligns directly with future `pi-durable` integration (ADR 0003).
 */
export class PiRpcAgentRuntime implements AgentRuntime {
  readonly kind = 'pi-rpc' as const;

  async start(
    task: Task,
    role: AgentRole,
    callbacks: AgentCallbacks,
    _threadId?: string,
    _modelConfig?: unknown,
    channelTools?: AgentChannelToolContext,
  ): Promise<LiveAgentHandle> {
    const cwd =
      task.worktree && !task.worktree.archived && !task.worktree.path.startsWith('~')
        ? task.worktree.path
        : task.cwd ?? process.cwd();

    const child = spawn(role.command, role.args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ...(channelTools
          ? {
              QUEST_DAEMON_URL: channelTools.daemonBaseUrl,
              QUEST_TOOL_TOKEN: channelTools.toolToken,
            }
          : {}),
        ...(role.providerBot
          ? {
              GIT_AUTHOR_NAME: role.providerBot.gitName,
              GIT_AUTHOR_EMAIL: role.providerBot.gitEmail,
              GIT_COMMITTER_NAME: role.providerBot.gitName,
              GIT_COMMITTER_EMAIL: role.providerBot.gitEmail,
            }
          : {}),
      },
    });

    const handle = new PiRpcHandle(child, callbacks);
    callbacks.onStatus('idle', `${role.name} (pi --mode rpc) 就绪`);
    return handle;
  }
}

class PiRpcHandle implements LiveAgentHandle {
  private buffer = '';
  private activeResolve: ((val: string) => void) | null = null;
  private activeReject: ((err: Error) => void) | null = null;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly callbacks: AgentCallbacks,
  ) {
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const ev = JSON.parse(trimmed) as PiRpcEvent;
        this.handleEvent(ev);
      } catch {
        // Non-JSON stdout line
      }
    });

    child.on('error', (err) => {
      const wrapped = new Error(`Pi RPC 启动失败（请确认已安装 pi coding agent）：${err.message}`);
      this.callbacks.onStatus('error', wrapped.message);
      this.activeReject?.(wrapped);
      this.activeResolve = null;
      this.activeReject = null;
    });

    child.on('exit', (code, signal) => {
      const err = new Error(`Pi RPC 进程退出 (code=${code}, signal=${signal})`);
      if (this.activeReject) {
        this.activeReject(err);
        this.activeResolve = null;
        this.activeReject = null;
      }
      this.callbacks.onStatus(code === 0 ? 'done' : 'error', err.message);
    });
  }

  sendTurn(prompt: string): Promise<string> {
    this.buffer = '';
    this.callbacks.onStatus('working', 'Pi 思考与执行中…');
    return new Promise<string>((resolve, reject) => {
      this.activeResolve = resolve;
      this.activeReject = reject;
      const payload = JSON.stringify({ type: 'prompt', message: prompt }) + '\n';
      this.child.stdin.write(payload, (err) => {
        if (err) {
          this.activeResolve = null;
          this.activeReject = null;
          reject(err);
        }
      });
    });
  }

  stop(): void {
    this.child.kill('SIGTERM');
  }

  private handleEvent(ev: PiRpcEvent): void {
    if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') {
      const delta = ev.assistantMessageEvent.delta ?? '';
      if (delta) {
        this.buffer += delta;
        this.callbacks.onDelta(delta);
      }
      return;
    }

    if (ev.type === 'text_delta' && ev.delta) {
      this.buffer += ev.delta;
      this.callbacks.onDelta(ev.delta);
      return;
    }

    if (ev.type === 'tool_execution_start') {
      this.callbacks.onProcess(`Pi 执行工具：${ev.toolName ?? 'tool'}`);
      return;
    }

    if (ev.type === 'agent_end' || ev.type === 'turn_end') {
      this.callbacks.onStatus('idle');
      if (this.activeResolve) {
        const res = this.activeResolve;
        this.activeResolve = null;
        this.activeReject = null;
        res(this.buffer.trim() || '已完成本轮 Pi 执行。');
      }
      return;
    }

    if (ev.type === 'error' && ev.error) {
      const err = new Error(ev.error);
      this.callbacks.onStatus('error', ev.error);
      if (this.activeReject) {
        const rej = this.activeReject;
        this.activeResolve = null;
        this.activeReject = null;
        rej(err);
      }
    }
  }
}
