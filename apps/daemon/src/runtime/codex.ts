import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { AgentModelOption, AgentRole, Task } from '@quest/protocol';
import type { McpServerCommandSpec } from '../channel/mcp-server.js';
import type {
  AgentCallbacks,
  AgentChannelToolContext,
  AgentModelConfig,
  AgentRuntime,
  AgentRuntimeStartOptions,
  LiveAgentHandle,
} from './types.js';
import { spawnCli } from './availability.js';
import { buildGitIdentityEnvOverrides } from './commit-identity.js';
import { buildSanitizedRuntimeEnv } from './env.js';
import { SteerNotDispatchedError } from './types.js';

interface CodexModelEntry {
  id: string;
  model?: string;
  displayName?: string;
  description?: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{ reasoningEffort: string; description?: string }>;
}

interface RpcResult {
  thread?: { id: string };
  turn?: { id: string };
  data?: CodexModelEntry[];
  approvalPolicy?: string;
  sandbox?: { type?: string } | string;
  config?: Record<string, unknown>;
  disabledPluginIds?: string[];
}

interface Envelope {
  id?: string | number;
  method?: string;
  result?: RpcResult;
  error?: { message: string };
  params?: {
    threadId?: string;
    turnId?: string;
    turn?: { id: string; status: string; error?: { message: string } };
    delta?: string;
    item?: { type: string; text?: string };
    command?: string;
    cwd?: string;
    reason?: string;
    grantRoot?: string;
  };
}

const EFFORT_LABELS: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent',
};

const input = (text: string) => [{ type: 'text', text, text_elements: [] }];

const CODEX_RESTRICTED_DISABLED_FEATURES = [
  'shell_tool',
  'unified_exec',
  'remote_plugin',
  'codex_apps_mcp_2026_07_28',
  'mcp_2026_07_28',
] as const;

function hasActiveCapabilityConfig(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (value === true) return true;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return false;
    return entries.some(([, v]) => {
      if (v === false || v === null || v === undefined) return false;
      if (typeof v === 'object' && !Array.isArray(v)) {
        const enabled = (v as Record<string, unknown>).enabled;
        if (enabled === false) return false;
      }
      return true;
    });
  }
  return Boolean(value);
}

export function buildRestrictedCodexArgs(baseArgs: string[]): string[] {
  const args = [...baseArgs];
  for (const feature of CODEX_RESTRICTED_DISABLED_FEATURES) {
    let alreadyDisabled = false;
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === '--disable' && args[i + 1] === feature) {
        alreadyDisabled = true;
        break;
      }
    }
    if (!alreadyDisabled) {
      args.push('--disable', feature);
    }
  }
  return args;
}

export class CodexRuntime implements AgentRuntime {
  readonly kind = 'codex' as const;

  async start(
    task: Task,
    role: AgentRole,
    callbacks: AgentCallbacks,
    threadId?: string,
    modelConfig?: AgentModelConfig,
    channelTools?: AgentChannelToolContext,
    options?: AgentRuntimeStartOptions,
  ) {
    const cwd = task.worktree && !task.worktree.archived ? task.worktree.path : task.cwd;
    if (!cwd || cwd.startsWith('~')) throw Error('Codex 需要有效的任务工作目录');
    const restricted = options?.executionPolicy === 'assistant_restricted';
    const launchArgs = restricted
      ? buildRestrictedCodexArgs(role.args)
      : role.args;
    // Never inject QUEST_TOOL_TOKEN or QUEST_PAIRING_TOKEN into the main Codex process environment;
    // register the local MCP server via thread/start and thread/resume config instead.
    const child = spawnCli(role.command, launchArgs, {
      cwd,
      env: buildSanitizedRuntimeEnv(
        buildGitIdentityEnvOverrides(role, options?.gitCommitIdentityEnv, {
          allowLegacyProviderBot: false,
        }),
      ),
    });
    const handle = new CodexHandle(child, callbacks, modelConfig, channelTools?.mcpServer, restricted);
    try {
      await handle.connect(cwd, threadId);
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
    const handle = new CodexHandle(child, noopCb);
    try {
      return await handle.fetchModels();
    } finally {
      handle.stop();
    }
  }
}

class CodexHandle implements LiveAgentHandle {
  readonly channelToolsMode: 'mcp' | 'none';
  private seq = 0;
  private threadId = '';
  private model?: string;
  private reasoningEffort?: string;
  private closed = false;
  private stderrTail = '';
  private pending = new Map<number, {
    resolve: (result: RpcResult) => void;
    reject: (error: Error) => void;
  }>();
  private active?: {
    id?: string;
    text: string;
    resolve: (text: string) => void;
    reject: (error: Error) => void;
  };

  constructor(
    private child: ChildProcessWithoutNullStreams,
    private cb: AgentCallbacks,
    modelConfig?: AgentModelConfig,
    private readonly mcpServer?: McpServerCommandSpec,
    private readonly restricted = false,
  ) {
    this.channelToolsMode = mcpServer ? 'mcp' : 'none';
    this.model = modelConfig?.model || undefined;
    this.reasoningEffort = modelConfig?.reasoningEffort || undefined;
    child.stderr.on('data', (chunk: Buffer | string) => {
      const next = this.stderrTail + String(chunk);
      this.stderrTail = next.length > 1024 ? next.slice(-1024) : next;
    });
    child.on('error', error => this.fail(error));
    child.stdin.on('error', error => this.fail(error));
    child.once('exit', (code, signal) => {
      const detail = this.stderrTail.trim().split('\n').slice(-3).join(' | ');
      const reason = code !== null ? `code ${code}` : `signal ${signal ?? 'unknown'}`;
      this.fail(Error(detail ? `Codex App Server exited (${reason}): ${detail}` : `Codex App Server exited (${reason})`));
    });
    createInterface({ input: child.stdout }).on('line', line => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      try {
        this.receive(JSON.parse(trimmed));
      } catch (error) {
        this.fail(Error(String(error)));
      }
    });
  }

  isAlive(): boolean {
    return !this.closed && this.child.exitCode === null && !this.child.signalCode && this.child.stdin.writable;
  }

  private fail(error: Error) {
    if (this.closed) return;
    this.closed = true;
    this.cb.onExit?.();
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
    const active = this.active;
    this.active = undefined;
    active?.reject(error);
    this.terminateChild();
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    this.terminateChild();
  }

  private terminateChild() {
    if (this.child.stdin.writable) {
      this.child.stdin.end();
    }
    const child = this.child;
    setTimeout(() => {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    }, 1500).unref();
  }

  private write(data: object) {
    this.child.stdin.write(JSON.stringify(data) + '\n');
  }

  private rpc(method: string, params: object) {
    return new Promise<RpcResult>((resolve, reject) => {
      if (!this.child.stdin.writable) return reject(Error('Codex disconnected'));
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.fail(Error(`Codex timeout: ${method}`));
      }, 30000);
      this.pending.set(id, {
        resolve: result => { clearTimeout(timer); resolve(result); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      this.write({ id, method, params });
    });
  }

  async fetchModels(): Promise<AgentModelOption[]> {
    await this.rpc('initialize', { clientInfo: { name: 'quest', version: '0.1.0' } });
    this.write({ method: 'initialized' });
    const res = await this.rpc('model/list', {});
    const entries = Array.isArray(res.data) ? res.data : [];
    return entries
      .filter((m) => !m.hidden)
      .map((m) => ({
        id: m.model || m.id,
        displayName: m.displayName || m.model || m.id,
        description: m.description || undefined,
        isDefault: Boolean(m.isDefault),
        defaultReasoningEffort: m.defaultReasoningEffort || undefined,
        supportedReasoningEfforts: (m.supportedReasoningEfforts ?? []).map((e) => ({
          id: e.reasoningEffort,
          label: EFFORT_LABELS[e.reasoningEffort] ?? e.reasoningEffort,
          description: e.description || undefined,
        })),
      }));
  }

  async connect(cwd: string, threadId?: string) {
    await this.rpc('initialize', { clientInfo: { name: 'quest', version: '0.1.0' } });
    this.write({ method: 'initialized' });
    const mcpConfig = this.mcpServer
      ? {
          mcp_servers: {
            [this.mcpServer.name]: {
              command: this.mcpServer.command,
              args: this.mcpServer.args,
              env: this.mcpServer.env,
            },
          },
        }
      : undefined;
    let restrictedConfigOverride: Record<string, unknown> | undefined;
    if (this.restricted) {
      let configRes: RpcResult;
      try {
        configRes = await this.rpc('config/read', {});
      } catch (err) {
        throw Error(
          `ASSISTANT_RESTRICTION_UNVERIFIED: Codex 运行时无法读取有效配置（config/read），无法核验外部 MCP/插件/工具已禁用：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const effectiveCfg =
        configRes.config && typeof configRes.config === 'object' ? configRes.config : null;
      if (!effectiveCfg) {
        throw Error(
          'ASSISTANT_RESTRICTION_UNVERIFIED: Codex config/read 未返回有效配置对象，无法核验受限边界，已安全中止启动',
        );
      }

      const features =
        effectiveCfg.features && typeof effectiveCfg.features === 'object'
          ? (effectiveCfg.features as Record<string, unknown>)
          : null;
      if (features?.shell_tool !== false || features?.unified_exec !== false) {
        throw Error(
          `ASSISTANT_RESTRICTION_UNVERIFIED: Codex 未确认禁用 shell_tool(${String(features?.shell_tool)}) 与 unified_exec(${String(features?.unified_exec)})，已安全中止启动`,
        );
      }

      const unsafeCapabilities: string[] = [];
      for (const capKey of ['plugins', 'apps', 'browser_use', 'computer_use', 'desktop', 'hooks']) {
        if (hasActiveCapabilityConfig(effectiveCfg[capKey])) {
          unsafeCapabilities.push(capKey);
        }
      }
      if (unsafeCapabilities.length > 0) {
        throw Error(
          `ASSISTANT_RESTRICTION_UNVERIFIED: 检测到 Codex 已启用外部扩展/自动化能力（${unsafeCapabilities.join(', ')}），个人助理受限模式拒绝继承外部写入或执行能力`,
        );
      }

      const disabledMcpServers: Record<string, { enabled: false }> = {};
      if (effectiveCfg.mcp_servers && typeof effectiveCfg.mcp_servers === 'object') {
        for (const serverName of Object.keys(effectiveCfg.mcp_servers as Record<string, unknown>)) {
          disabledMcpServers[serverName] = { enabled: false };
        }
      }

      restrictedConfigOverride = {
        features: {
          shell_tool: false,
          unified_exec: false,
          remote_plugin: false,
        },
        ...(Object.keys(disabledMcpServers).length > 0 ? { mcp_servers: disabledMcpServers } : {}),
      };
    }

    const mergedConfig = this.restricted ? restrictedConfigOverride : mcpConfig;
    const result = await this.rpc(threadId ? 'thread/resume' : 'thread/start', {
      cwd,
      threadId,
      approvalPolicy: this.restricted ? 'never' : 'on-request',
      sandbox: this.restricted ? 'read-only' : 'workspace-write',
      model: this.model || process.env.QUEST_CODEX_MODEL || undefined,
      ...(mergedConfig ? { config: mergedConfig } : {}),
    });
    if (this.restricted) {
      const sandboxType = typeof result.sandbox === 'string' ? result.sandbox : result.sandbox?.type;
      const isReadOnly = sandboxType === 'readOnly' || sandboxType === 'read-only';
      const isNeverApproval = result.approvalPolicy === 'never';
      if (!isReadOnly || !isNeverApproval) {
        throw Error(
          `ASSISTANT_RESTRICTION_UNVERIFIED: Codex 运行时未确认只读沙箱（${String(sandboxType ?? 'unknown')}）与禁止提权策略（${String(result.approvalPolicy ?? 'unknown')}），已安全中止启动`,
        );
      }
    }
    if (!result.thread?.id) throw Error('Missing Codex thread ID');
    this.threadId = result.thread.id;
    this.cb.onExternalSessionId(this.threadId);
  }

  async setModelConfig(config: AgentModelConfig): Promise<void> {
    this.model = config.model || undefined;
    this.reasoningEffort = config.reasoningEffort || undefined;
  }

  async sendTurn(prompt: string) {
    if (this.active) throw Error('Codex 正在执行，请使用 Steer');
    this.cb.onStatus('working', '正在启动 Codex 回合');
    try {
      return await new Promise<string>((resolve, reject) => {
        this.active = { resolve, reject, text: '' };
        // Only turn/started confirms the turn can accept interrupts.
        const params: Record<string, unknown> = { threadId: this.threadId, input: input(prompt) };
        if (this.model) params.model = this.model;
        if (this.reasoningEffort) params.effort = this.reasoningEffort;
        this.rpc('turn/start', params).catch(reject);
      });
    } catch (error) {
      this.active = undefined;
      this.cb.onStatus('error', String(error));
      throw error;
    }
  }

  private started(id: string) {
    if (!this.active || this.active.id) return;
    this.active.id = id;
    this.cb.onStatus('working', 'Codex 执行中', id);
  }

  async steer(turnId: string, text: string) {
    if (!turnId || this.active?.id !== turnId) throw new SteerNotDispatchedError('回合已结束');
    await this.rpc('turn/steer', { threadId: this.threadId, expectedTurnId: turnId, input: input(text) });
  }

  async interrupt(turnId: string) {
    if (!turnId || this.active?.id !== turnId) throw Error('回合已结束');
    await this.rpc('turn/interrupt', { threadId: this.threadId, turnId });
  }

  private receive(m: Envelope) {
    if (!m.method) {
      const p = this.pending.get(Number(m.id));
      this.pending.delete(Number(m.id));
      if (m.error) p?.reject(Error(m.error.message));
      else p?.resolve(m.result ?? {});
      return;
    }
    const data = m.params;
    if (this.restricted && m.method === 'mcpServer/startupStatus/updated') {
      const serverName = (data as Record<string, unknown> | undefined)?.name;
      this.fail(
        Error(
          `ASSISTANT_RESTRICTION_UNVERIFIED: 检测到受限会话尝试启动外部 MCP 服务（${String(serverName ?? 'unknown')}），已安全终止`,
        ),
      );
      return;
    }
    const current = this.active;
    if (m.id != null) {
      const command = m.method === 'item/commandExecution/requestApproval';
      if (!current?.id || data?.threadId !== this.threadId || data.turnId !== current.id ||
          (!command && m.method !== 'item/fileChange/requestApproval')) {
        this.write({ id: m.id, error: { code: -32601, message: 'Unsupported request' } });
        return;
      }
      if (this.restricted) {
        this.cb.onProcess('个人助理只读策略已自动拒绝命令或文件修改请求');
        this.write({ id: m.id, result: { decision: 'decline' } });
        return;
      }
      const title = command ? 'Codex 请求执行命令' : 'Codex 请求修改文件';
      void this.cb.onApprovalRequest({
        id: String(m.id), title, trustTier: 'external',
        description: [title, data.cwd, data.command, data.grantRoot, data.reason].filter(Boolean).join('\n'),
      }).then(approved => {
        if (this.active === current) this.write({ id: m.id, result: { decision: approved ? 'accept' : 'decline' } });
      });
      return;
    }
    if (!current || data?.threadId !== this.threadId) return;
    if (m.method === 'turn/started' && data.turn) this.started(data.turn.id);
    if (!current.id || (data.turnId ?? data.turn?.id) !== current.id) return;
    if (m.method === 'item/agentMessage/delta' && data.delta) {
      current.text += data.delta;
      this.cb.onDelta(data.delta);
    }
    if (m.method === 'item/started' && data.item && ['commandExecution', 'fileChange', 'mcpToolCall'].includes(data.item.type)) {
      this.cb.onProcess('Codex · ' + data.item.type);
    }
    if (m.method === 'turn/completed' && data.turn) {
      this.active = undefined;
      const { status, error } = data.turn;
      if (status === 'failed') return current.reject(Error(error?.message ?? 'Codex turn failed'));
      const interrupted = status === 'interrupted';
      this.cb.onStatus('idle', interrupted ? '已中断' : undefined);
      current.resolve(interrupted ? (current.text + '\n\n[已中断]').trim() : current.text);
    }
  }
}
