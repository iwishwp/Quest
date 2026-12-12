import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import type { AgentRole, Task } from '@quest/protocol';
import type { AgentCallbacks, AgentRuntime, LiveAgentHandle } from './types.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Agent Client Protocol (ACP) JSON-RPC 2.0 over stdio runtime.
 * Directly drives native ACP servers such as `agy acp --stdio`.
 */
export class AcpAgentRuntime implements AgentRuntime {
  readonly kind = 'acp' as const;

  async start(task: Task, role: AgentRole, callbacks: AgentCallbacks): Promise<LiveAgentHandle> {
    const cwd = task.worktree?.path && !task.worktree.path.startsWith('~') ? task.worktree.path : task.cwd ?? process.cwd();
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

    const handle = new AcpProcessHandle(child, cwd, callbacks);
    await handle.initialize();
    return handle;
  }
}

class AcpProcessHandle implements LiveAgentHandle {
  private nextId = 1;
  private sessionId: string | null = null;
  private turnBuffer = '';
  private readonly pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly cwd: string,
    private readonly callbacks: AgentCallbacks,
  ) {
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as JsonRpcRequest;
        this.handleIncoming(msg);
      } catch {
        // Ignore non-JSON log lines on stdout
      }
    });

    child.on('exit', (code, signal) => {
      const err = new Error(`ACP process exited (code=${code}, signal=${signal})`);
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
      this.callbacks.onStatus(code === 0 ? 'done' : 'error', err.message);
    });
  }

  async initialize(): Promise<void> {
    this.callbacks.onStatus('working', '正在建立 ACP 连接…');
    await this.rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: 'quest-daemon', version: '0.1.0' },
    });

    const created = (await this.rpc('session/new', {
      cwd: this.cwd,
      mcpServers: [],
    })) as { sessionId?: string };

    if (!created?.sessionId) {
      throw new Error('ACP session/new did not return a sessionId');
    }
    this.sessionId = created.sessionId;
    this.callbacks.onExternalSessionId(created.sessionId);
    this.callbacks.onStatus('idle', 'ACP 会话已就绪');
  }

  async sendTurn(prompt: string): Promise<string> {
    if (!this.sessionId) throw new Error('ACP session not initialized');
    this.turnBuffer = '';
    this.callbacks.onStatus('working', '思考与执行中…');
    try {
      await this.rpc('session/prompt', {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text: prompt }],
      });
      this.callbacks.onStatus('idle');
      return this.turnBuffer.trim() || '已完成本轮执行。';
    } catch (err) {
      this.callbacks.onStatus('error', err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  stop(): void {
    this.child.kill('SIGTERM');
  }

  private rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      this.child.stdin.write(payload, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  private respond(id: number | string, result: unknown): void {
    const payload = JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n';
    this.child.stdin.write(payload);
  }

  private handleIncoming(msg: JsonRpcRequest): void {
    // 1. Response to our RPC request
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(Number(msg.id));
      if (!waiter) return;
      this.pending.delete(Number(msg.id));
      if (msg.error) {
        waiter.reject(new Error(`ACP RPC error ${msg.error.code}: ${msg.error.message}`));
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    // 2. Server notification: session/update
    if (msg.method === 'session/update' && msg.params) {
      const update = (msg.params.update ?? msg.params) as Record<string, unknown>;
      const kind = String(update.sessionUpdate ?? update.type ?? '');
      if (kind === 'agent_message_chunk') {
        const content = update.content as { type?: string; text?: string } | undefined;
        const delta = typeof content?.text === 'string' ? content.text : '';
        if (delta) {
          this.turnBuffer += delta;
          this.callbacks.onDelta(delta);
        }
      } else if (kind === 'tool_call' || kind === 'tool_call_update') {
        const title = String(update.title ?? update.name ?? '执行工具');
        const status = String(update.status ?? 'running');
        this.callbacks.onProcess(`${title} (${status})`);
      }
      return;
    }

    // 3. Server request: session/request_permission -> surface approval card in Quest
    if (msg.method === 'session/request_permission' && msg.id !== undefined && msg.params) {
      const reqId = msg.id;
      const toolCall = (msg.params.toolCall ?? {}) as { title?: string; kind?: string };
      const options = (msg.params.options ?? []) as Array<{ optionId: string; kind?: string; name?: string }>;
      this.callbacks.onStatus('blocked', '等待人工权限确认');
      void this.callbacks
        .onApprovalRequest({
          id: `acp-perm-${randomUUID().slice(0, 8)}`,
          title: `权限确认：${toolCall.title ?? '执行敏感操作'}`,
          description: `Agent 请求执行操作（${toolCall.kind ?? 'tool'}），请确认是否允许继续。`,
          trustTier: 'write',
        })
        .then((approved) => {
          const allowOpt = options.find((o) => o.kind?.includes('allow')) ?? options[0];
          const rejectOpt = options.find((o) => o.kind?.includes('reject'));
          if (approved && allowOpt) {
            this.respond(reqId, { outcome: { outcome: 'selected', optionId: allowOpt.optionId } });
          } else if (rejectOpt) {
            this.respond(reqId, { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } });
          } else {
            this.respond(reqId, { outcome: { outcome: 'cancelled' } });
          }
          this.callbacks.onStatus('working', approved ? '已批准，继续执行…' : '已拒绝该操作');
        });
    }
  }
}
