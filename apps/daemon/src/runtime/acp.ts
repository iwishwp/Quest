import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import type { AgentModelOption, AgentReasoningEffortOption, AgentRole, Task } from '@quest/protocol';
import { spawnCli } from './availability.js';
import { buildSanitizedRuntimeEnv } from './env.js';
import type {
  AgentCallbacks,
  AgentChannelToolContext,
  AgentModelConfig,
  AgentRuntime,
  AgentRuntimeStartOptions,
  LiveAgentHandle,
} from './types.js';

interface AcpConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[];
}

interface AcpSessionNewResult {
  sessionId?: string;
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId: string; name?: string }>;
  };
  configOptions?: AcpConfigOption[];
}

export function parseAcpModels(result: AcpSessionNewResult): AgentModelOption[] {
  const configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
  const modelOpt = configOptions.find((c) => c.category === 'model' || c.id === 'model');
  const effortOpt = configOptions.find((c) => c.category === 'thought_level' || c.id === 'thought_level');
  const availableVariants = result.models?.availableModels ?? [];

  if (modelOpt?.options?.length) {
    const allEfforts: AgentReasoningEffortOption[] = (effortOpt?.options ?? []).map((o) => ({
      id: o.value,
      label: o.name || o.value,
      description: o.description,
    }));
    const defaultEffort = effortOpt?.currentValue;

    return modelOpt.options.map((opt) => {
      let supportedEfforts = allEfforts;
      if (availableVariants.length > 0 && allEfforts.length > 0) {
        const prefix = `${opt.value}-`;
        const matched = allEfforts.filter((e) =>
          availableVariants.some((v) => v.modelId === `${prefix}${e.id}`),
        );
        const exactOnly = availableVariants.some((v) => v.modelId === opt.value);
        if (matched.length > 0) {
          supportedEfforts = matched;
        } else if (exactOnly) {
          supportedEfforts = [];
        }
      }
      const modelDefaultEffort =
        defaultEffort && supportedEfforts.some((e) => e.id === defaultEffort)
          ? defaultEffort
          : supportedEfforts[0]?.id;
      return {
        id: opt.value,
        displayName: opt.name || opt.value,
        description: opt.description,
        isDefault: opt.value === modelOpt.currentValue,
        defaultReasoningEffort: modelDefaultEffort,
        supportedReasoningEfforts: supportedEfforts,
      };
    });
  }

  return availableVariants.map((m) => ({
    id: m.modelId,
    displayName: m.name || m.modelId,
    isDefault: m.modelId === result.models?.currentModelId,
  }));
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface AcpRuntimeOptions {
  rpcTimeoutMs?: number;
}

function classifyAcpExit(code: number | null, signal: NodeJS.Signals | null, stderrTail: string): string {
  const lower = stderrTail.toLowerCase();
  if (lower.includes('unauthenticated') || lower.includes('login') || lower.includes('unauthorized') || lower.includes('auth')) {
    return 'ACP_AUTH_REQUIRED: ACP 认证未完成或已失效，请先在终端完成 CLI 登录';
  }
  if (lower.includes('read-only file system') || lower.includes('permission denied') || lower.includes('eacces')) {
    return 'ACP_ENV_ERROR: ACP 本地运行环境初始化失败，请检查 CLI 配置目录权限';
  }
  const reason = code !== null ? `code=${code}` : `signal=${signal ?? 'unknown'}`;
  return `ACP_PROCESS_EXITED: ACP 进程异常退出（${reason}），请重试或在终端检查 CLI 状态`;
}

function classifySpawnError(error: NodeJS.ErrnoException): string {
  if (error.code === 'ENOENT') {
    return 'ACP_BINARY_NOT_FOUND: 未找到 ACP 可执行文件，请检查 CLI 安装与 PATH 配置';
  }
  if (error.code === 'EACCES') {
    return 'ACP_PERMISSION_DENIED: 无法执行 ACP 命令，请检查可执行权限';
  }
  return `ACP_SPAWN_ERROR: ACP 启动失败（${error.code ?? 'unknown'}），请检查本地 CLI 配置`;
}

/**
 * Agent Client Protocol (ACP) JSON-RPC 2.0 over stdio runtime.
 * Directly drives native ACP servers such as `agy acp --stdio`.
 */
export class AcpAgentRuntime implements AgentRuntime {
  readonly kind = 'acp' as const;
  private readonly rpcTimeoutMs: number;

  constructor(opts: AcpRuntimeOptions = {}) {
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? ACP_RPC_TIMEOUT_MS;
  }

  async start(
    task: Task,
    role: AgentRole,
    callbacks: AgentCallbacks,
    threadId?: string,
    modelConfig?: AgentModelConfig,
    channelTools?: AgentChannelToolContext,
    options?: AgentRuntimeStartOptions,
  ): Promise<LiveAgentHandle> {
    if (options?.executionPolicy === 'assistant_restricted') {
      throw new Error(
        'ASSISTANT_RESTRICTION_UNSUPPORTED: Antigravity (ACP) 当前无法在运行时层强制限制 Shell 与业务代码写入，已安全禁用，不得降级为无限制 Agent',
      );
    }
    const cwd =
      task.worktree && !task.worktree.archived && !task.worktree.path.startsWith('~')
        ? task.worktree.path
        : task.cwd ?? process.cwd();
    // Never inject QUEST_TOOL_TOKEN or QUEST_PAIRING_TOKEN into the main ACP process environment;
    // pass toolToken strictly inside the local MCP server entry in session/new, session/load, and session/resume.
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

    const mcpServers = channelTools
      ? [
          {
            name: channelTools.mcpServer.name,
            command: channelTools.mcpServer.command,
            args: channelTools.mcpServer.args,
            env: Object.entries(channelTools.mcpServer.env).map(([name, value]) => ({ name, value })),
          },
        ]
      : [];

    const handle = new AcpProcessHandle(child, cwd, callbacks, modelConfig, this.rpcTimeoutMs, mcpServers);
    try {
      await handle.initialize(threadId);
      return handle;
    } catch (error) {
      handle.stop();
      throw error;
    }
  }

  async listModels(role: AgentRole, cwd?: string): Promise<AgentModelOption[]> {
    const workdir = cwd && !cwd.startsWith('~') ? cwd : process.cwd();
    const child = spawnCli(role.command, role.args, {
      cwd: workdir,
      env: buildSanitizedRuntimeEnv(),
    });
    const noopCb: AgentCallbacks = {
      onStatus: () => {},
      onDelta: () => {},
      onProcess: () => {},
      onApprovalRequest: async () => false,
      onExternalSessionId: () => {},
    };
    const handle = new AcpProcessHandle(child, workdir, noopCb, undefined, this.rpcTimeoutMs);
    try {
      return await handle.fetchModels();
    } finally {
      handle.stop();
    }
  }
}

const ACP_RPC_TIMEOUT_MS = 30_000;

class AcpProcessHandle implements LiveAgentHandle {
  readonly channelToolsMode: 'mcp' | 'none';
  private nextId = 1;
  private sessionId: string | null = null;
  private turnBuffer = '';
  private closed = false;
  private busy = false;
  private stderrTail = '';
  private configOptions: AcpConfigOption[] = [];
  private desiredConfig: AgentModelConfig;
  private configDirty = false;
  private readonly pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }
  >();

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly cwd: string,
    private readonly callbacks: AgentCallbacks,
    modelConfig?: AgentModelConfig,
    private readonly defaultRpcTimeoutMs = ACP_RPC_TIMEOUT_MS,
    private readonly mcpServers: Array<{
      name: string;
      command: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
    }> = [],
  ) {
    this.channelToolsMode = this.mcpServers.length > 0 ? 'mcp' : 'none';
    this.desiredConfig = {
      model: modelConfig?.model || undefined,
      reasoningEffort: modelConfig?.reasoningEffort || undefined,
    };
    child.stderr.on('data', (chunk: Buffer | string) => {
      const next = this.stderrTail + String(chunk);
      this.stderrTail = next.length > 1024 ? next.slice(-1024) : next;
    });
    child.on('error', (error) => this.fail(new Error(classifySpawnError(error as NodeJS.ErrnoException))));
    child.stdin.on('error', () => this.fail(new Error('ACP_IO_ERROR: ACP 输入流异常中断，请重试')));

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

    child.once('exit', (code, signal) => {
      const msg = classifyAcpExit(code, signal, this.stderrTail);
      this.fail(new Error(msg), code === 0 ? 'done' : 'error');
    });
  }

  private fail(err: Error, status: 'done' | 'error' = 'error'): void {
    if (this.closed) return;
    this.closed = true;
    this.callbacks.onExit?.();
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    this.callbacks.onStatus(status, err.message);
    this.terminateChild();
  }

  private terminateChild(): void {
    if (this.child.stdin.writable) {
      this.child.stdin.end();
    }
    const child = this.child;
    if (child.exitCode === null && !child.signalCode) {
      child.kill('SIGTERM');
    }
    setTimeout(() => {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    }, 1500).unref();
  }

  isAlive(): boolean {
    return !this.closed && this.child.exitCode === null && !this.child.signalCode && this.child.stdin.writable;
  }

  async fetchModels(): Promise<AgentModelOption[]> {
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
    })) as AcpSessionNewResult;
    return parseAcpModels(created ?? {});
  }

  async initialize(resumeSessionId?: string): Promise<void> {
    this.callbacks.onStatus('working', resumeSessionId ? '正在恢复 ACP 会话…' : '正在建立 ACP 连接…');
    const initResult = (await this.rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: 'quest-daemon', version: '0.1.0' },
    })) as {
      agentCapabilities?: {
        loadSession?: boolean;
        load_session?: boolean;
        sessionCapabilities?: { resume?: unknown; load?: unknown };
        session_capabilities?: { resume?: unknown; load?: unknown };
      };
    } | undefined;

    let sessionResult: AcpSessionNewResult;
    if (resumeSessionId) {
      const caps = initResult?.agentCapabilities;
      const canResume = Boolean(caps?.sessionCapabilities?.resume || caps?.session_capabilities?.resume);
      const canLoad = Boolean(
        caps?.loadSession || caps?.load_session || caps?.sessionCapabilities?.load || caps?.session_capabilities?.load,
      );
      if (!canResume && !canLoad) {
        throw new Error(`ACP 运行时不支持恢复历史会话 (${resumeSessionId})`);
      }
      const method = canResume ? 'session/resume' : 'session/load';
      const resumed = (await this.rpc(method, {
        sessionId: resumeSessionId,
        cwd: this.cwd,
        mcpServers: this.mcpServers,
      })) as AcpSessionNewResult | undefined;
      sessionResult = {
        ...resumed,
        sessionId: resumed?.sessionId || resumeSessionId,
      };
    } else {
      sessionResult = (await this.rpc('session/new', {
        cwd: this.cwd,
        mcpServers: this.mcpServers,
      })) as AcpSessionNewResult;
    }

    if (!sessionResult?.sessionId) {
      throw new Error('ACP session/new did not return a sessionId');
    }
    this.sessionId = sessionResult.sessionId;
    this.configOptions = Array.isArray(sessionResult.configOptions) ? sessionResult.configOptions : [];
    await this.applyDesiredConfig();
    this.callbacks.onExternalSessionId(sessionResult.sessionId);
    this.callbacks.onStatus('idle', resumeSessionId ? 'ACP 会话已恢复' : 'ACP 会话已就绪');
  }

  async setModelConfig(config: AgentModelConfig): Promise<void> {
    this.desiredConfig = {
      model: config.model || undefined,
      reasoningEffort: config.reasoningEffort || undefined,
    };
    this.configDirty = true;
    if (!this.busy && this.sessionId) {
      await this.applyDesiredConfig();
    }
  }

  private async applyDesiredConfig(): Promise<void> {
    if (!this.sessionId) return;
    this.configDirty = false;
    const hasConfigOptions = this.configOptions.length > 0;
    if (this.desiredConfig.model) {
      const modelOpt = this.configOptions.find((c) => c.category === 'model' || c.id === 'model');
      if (modelOpt && modelOpt.currentValue !== this.desiredConfig.model) {
        const res = (await this.rpc('session/set_config_option', {
          sessionId: this.sessionId,
          configId: modelOpt.id,
          value: this.desiredConfig.model,
        })) as { configOptions?: AcpConfigOption[] } | undefined;
        if (Array.isArray(res?.configOptions)) {
          this.configOptions = res.configOptions;
        }
      } else if (!hasConfigOptions) {
        await this.rpc('session/set_model', {
          sessionId: this.sessionId,
          modelId: this.desiredConfig.model,
        });
      }
    }

    if (this.desiredConfig.reasoningEffort) {
      const effortOpt = this.configOptions.find(
        (c) => c.category === 'thought_level' || c.id === 'thought_level',
      );
      const valid = effortOpt?.options?.some((o) => o.value === this.desiredConfig.reasoningEffort);
      if (effortOpt && valid && effortOpt.currentValue !== this.desiredConfig.reasoningEffort) {
        const res = (await this.rpc('session/set_config_option', {
          sessionId: this.sessionId,
          configId: effortOpt.id,
          value: this.desiredConfig.reasoningEffort,
        })) as { configOptions?: AcpConfigOption[] } | undefined;
        if (Array.isArray(res?.configOptions)) {
          this.configOptions = res.configOptions;
        }
      }
    }
  }

  async sendTurn(prompt: string): Promise<string> {
    if (!this.sessionId) throw new Error('ACP session not initialized');
    if (this.configDirty) {
      await this.applyDesiredConfig();
    }
    this.busy = true;
    this.turnBuffer = '';
    this.callbacks.onStatus('working', '思考与执行中…');
    try {
      await this.rpc(
        'session/prompt',
        {
          sessionId: this.sessionId,
          prompt: [{ type: 'text', text: prompt }],
        },
        0,
      );
      this.callbacks.onStatus('idle');
      return this.turnBuffer.trim() || '已完成本轮执行。';
    } catch (err) {
      this.callbacks.onStatus('error', err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      this.busy = false;
    }
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('ACP handle stopped'));
    }
    this.pending.clear();
    this.terminateChild();
  }

  private rpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.defaultRpcTimeoutMs,
  ): Promise<unknown> {
    if (this.closed || !this.child.stdin.writable) {
      return Promise.reject(new Error('ACP_DISCONNECTED: ACP 连接已断开'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const timeoutErr = new Error(`ACP_TIMEOUT: ACP 响应超时（${method}），请重试或检查本地 CLI 状态`);
              if (this.closed) {
                this.pending.delete(id);
                reject(timeoutErr);
              } else {
                // Leave `id` in `this.pending` so `fail()` rejects this caller alongside any other in-flight RPCs.
                this.fail(timeoutErr);
              }
            }, timeoutMs)
          : undefined;
      this.pending.set(id, { resolve, reject, timer });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      this.child.stdin.write(payload, (err) => {
        if (err) {
          if (timer) clearTimeout(timer);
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
      clearTimeout(waiter.timer);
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
