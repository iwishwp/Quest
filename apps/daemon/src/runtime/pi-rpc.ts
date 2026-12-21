import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type { AgentRole, Task } from '@quest/protocol';
import { redactChannelToolError } from '../channel/tool-adapter.js';
import type { AgentCallbacks, AgentChannelToolContext, AgentRuntime, LiveAgentHandle } from './types.js';

interface PiRpcEvent {
  type?: string;
  event?: string;
  id?: string | number;
  tool?: string;
  arguments?: Record<string, unknown>;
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

    // Never inject QUEST_TOOL_TOKEN into Pi's child process environment;
    // Pi invokes Quest channel tools via the in-process controlled adapter over RPC stdio.
    const child = spawn(role.command, role.args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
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

    const handle = new PiRpcHandle(child, callbacks, channelTools);
    callbacks.onStatus('idle', `${role.name} (pi --mode rpc) 就绪`);
    return handle;
  }
}

class PiRpcHandle implements LiveAgentHandle {
  readonly channelToolsMode: 'controlled_adapter' | 'none';
  private buffer = '';
  private closed = false;
  private activeResolve: ((val: string) => void) | null = null;
  private activeReject: ((err: Error) => void) | null = null;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly callbacks: AgentCallbacks,
    private readonly channelTools?: AgentChannelToolContext,
  ) {
    this.channelToolsMode = channelTools ? 'controlled_adapter' : 'none';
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
      if (this.closed) return;
      const wrapped = new Error(`Pi RPC 启动失败（请确认已安装 pi coding agent）：${err.message}`);
      this.callbacks.onStatus('error', wrapped.message);
      this.activeReject?.(wrapped);
      this.activeResolve = null;
      this.activeReject = null;
    });

    child.on('exit', (code, signal) => {
      if (this.closed) return;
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
    this.closed = true;
    if (this.child.stdin.writable) {
      this.child.stdin.end();
    }
    this.child.kill('SIGTERM');
  }

  private handleEvent(ev: PiRpcEvent): void {
    if (ev.type === 'quest_tool_call') {
      void this.handleControlledToolCall(ev);
      return;
    }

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

  private async handleControlledToolCall(ev: PiRpcEvent): Promise<void> {
    const reqId = ev.id ?? null;
    const writeResult = (payload: Record<string, unknown>) => {
      if (this.child.stdin.writable) {
        this.child.stdin.write(JSON.stringify({ type: 'quest_tool_result', id: reqId, ...payload }) + '\n');
      }
    };
    if (!this.channelTools) {
      writeResult({ ok: false, error: 'channel_tools_unavailable: 当前运行时未启用 Quest 频道工具' });
      return;
    }
    const name = typeof ev.tool === 'string' ? ev.tool : '';
    const args = ev.arguments && typeof ev.arguments === 'object' ? ev.arguments : {};
    try {
      let result: unknown;
      switch (name) {
        case 'quest_get_task_context':
          result = await this.channelTools.adapter.getTaskContext();
          break;
        case 'quest_get_step_owners':
          result = await this.channelTools.adapter.getStepOwners({
            stepId: typeof args.stepId === 'string' ? args.stepId : undefined,
            query: typeof args.query === 'string' ? args.query : undefined,
          });
          break;
        case 'quest_read_messages':
          result = await this.channelTools.adapter.readMessages({
            query: typeof args.query === 'string' ? args.query : undefined,
            messageIds: Array.isArray(args.messageIds)
              ? args.messageIds.filter((x): x is string => typeof x === 'string')
              : undefined,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
            before: typeof args.before === 'number' ? args.before : undefined,
            after: typeof args.after === 'number' ? args.after : undefined,
            includeProcess: typeof args.includeProcess === 'boolean' ? args.includeProcess : undefined,
          });
          break;
        case 'quest_send_message': {
          const content = typeof args.content === 'string' ? args.content : '';
          const idempotencyKey = typeof args.idempotencyKey === 'string' ? args.idempotencyKey : '';
          if (!content.trim() || !idempotencyKey.trim()) {
            throw new Error('invalid_arguments: content 和 idempotencyKey 为必填项');
          }
          result = await this.channelTools.adapter.sendMessage({
            content,
            idempotencyKey,
            targetRoleIds: Array.isArray(args.targetRoleIds)
              ? args.targetRoleIds.filter((x): x is string => typeof x === 'string')
              : undefined,
            quoteMessageIds: Array.isArray(args.quoteMessageIds)
              ? args.quoteMessageIds.filter((x): x is string => typeof x === 'string')
              : undefined,
          });
          break;
        }
        default:
          throw new Error(`unknown_tool: ${name}`);
      }
      writeResult({ ok: true, result });
    } catch (err) {
      writeResult({
        ok: false,
        error: redactChannelToolError(err, [this.channelTools.toolToken]),
      });
    }
  }
}
