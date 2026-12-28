import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import type { AgentRole, Task } from '@quest/protocol';
import { redactChannelToolError } from '../channel/tool-adapter.js';
import { spawnCli } from './availability.js';
import { buildSanitizedRuntimeEnv } from './env.js';
import type {
  AgentCallbacks,
  AgentChannelToolContext,
  AgentRuntime,
  AgentRuntimeStartOptions,
  LiveAgentHandle,
} from './types.js';

interface PiRpcEvent {
  type?: string;
  event?: string;
  id?: string | number;
  command?: string;
  success?: boolean;
  data?: {
    commands?: Array<{ name?: string; source?: string }>;
    capabilities?: { questChannelTools?: boolean };
  };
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
    options?: AgentRuntimeStartOptions,
  ): Promise<LiveAgentHandle> {
    if (options?.executionPolicy === 'assistant_restricted') {
      throw new Error(
        'ASSISTANT_RESTRICTION_UNSUPPORTED: Pi (RPC) 当前无法在运行时层强制限制 Shell 与业务代码写入，已安全禁用，不得降级为无限制 Agent',
      );
    }
    const cwd =
      task.worktree && !task.worktree.archived && !task.worktree.path.startsWith('~')
        ? task.worktree.path
        : task.cwd ?? process.cwd();

    // Never inject QUEST_TOOL_TOKEN or QUEST_PAIRING_TOKEN into Pi's child process environment;
    // Pi invokes Quest channel tools via the in-process controlled adapter over RPC stdio.
    const child = spawnCli(role.command, role.args, {
      cwd,
      env: buildSanitizedRuntimeEnv(
        role.providerBot
          ? {
              GIT_AUTHOR_NAME: role.providerBot.gitName,
              GIT_AUTHOR_EMAIL: role.providerBot.gitEmail,
              GIT_COMMITTER_NAME: role.providerBot.gitName,
              GIT_COMMITTER_EMAIL: role.providerBot.gitEmail,
            }
          : undefined,
      ),
    });

    const handle = new PiRpcHandle(child, callbacks, channelTools);
    if (channelTools) {
      await handle.negotiateCapabilities();
    }
    callbacks.onStatus('idle', `${role.name} (pi --mode rpc) 就绪`);
    return handle;
  }
}

class PiRpcHandle implements LiveAgentHandle {
  channelToolsMode: 'controlled_adapter' | 'none' = 'none';
  private buffer = '';
  private closed = false;
  private activeResolve: ((val: string) => void) | null = null;
  private activeReject: ((err: Error) => void) | null = null;
  private capResolve: ((supported: boolean) => void) | null = null;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly callbacks: AgentCallbacks,
    private readonly channelTools?: AgentChannelToolContext,
  ) {
    // Default to 'none'; only explicit RPC capability negotiation enables controlled_adapter.
    this.channelToolsMode = 'none';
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
      this.closed = true;
      this.callbacks.onExit?.();
      this.capResolve?.(false);
      this.capResolve = null;
      const wrapped = new Error(`Pi RPC 启动失败（请确认已安装 pi coding agent）：${err.message}`);
      this.callbacks.onStatus('error', wrapped.message);
      this.activeReject?.(wrapped);
      this.activeResolve = null;
      this.activeReject = null;
    });

    child.on('exit', (code, signal) => {
      if (this.closed) return;
      this.closed = true;
      this.callbacks.onExit?.();
      this.capResolve?.(false);
      this.capResolve = null;
      const err = new Error(`Pi RPC 进程退出 (code=${code}, signal=${signal})`);
      if (this.activeReject) {
        this.activeReject(err);
        this.activeResolve = null;
        this.activeReject = null;
      }
      this.callbacks.onStatus(code === 0 ? 'done' : 'error', err.message);
    });
  }

  isAlive(): boolean {
    return !this.closed && this.child.exitCode === null && !this.child.signalCode && this.child.stdin.writable;
  }

  async negotiateCapabilities(timeoutMs = 1500): Promise<void> {
    if (!this.channelTools || !this.isAlive()) {
      this.channelToolsMode = 'none';
      return;
    }
    const supported = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.capResolve) {
          this.capResolve = null;
          resolve(false);
        }
      }, timeoutMs);
      this.capResolve = (ok) => {
        clearTimeout(timer);
        resolve(ok);
      };
      const probe = JSON.stringify({ id: 'quest-cap-probe', type: 'get_commands' }) + '\n';
      this.child.stdin.write(probe, (err) => {
        if (err && this.capResolve) {
          const fn = this.capResolve;
          this.capResolve = null;
          fn(false);
        }
      });
    });
    this.channelToolsMode = supported ? 'controlled_adapter' : 'none';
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
    if (ev.type === 'response' && ev.id === 'quest-cap-probe') {
      const isValidResponse =
        ev.command === 'get_commands' &&
        ev.success === true &&
        ev.data !== null &&
        typeof ev.data === 'object';
      const commands =
        isValidResponse && Array.isArray(ev.data?.commands) ? ev.data.commands : [];
      const hasExtensionCommand = commands.some(
        (c) =>
          c !== null &&
          typeof c === 'object' &&
          c.name === 'quest_channel_tools' &&
          c.source === 'extension',
      );
      const hasCapFlag =
        isValidResponse &&
        ev.data?.capabilities !== null &&
        typeof ev.data?.capabilities === 'object' &&
        ev.data.capabilities.questChannelTools === true;
      const supported = isValidResponse && (hasExtensionCommand || hasCapFlag);
      const fn = this.capResolve;
      this.capResolve = null;
      fn?.(supported);
      return;
    }

    if (ev.type === 'quest_tool_call') {
      // Never open channel tools to unnegotiated plain RPC events.
      if (this.channelToolsMode !== 'controlled_adapter') {
        return;
      }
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
