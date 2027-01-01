import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { URL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type {
  AddTaskMemberInput,
  AgentAvailability,
  AgentGroup,
  AgentGroupMember,
  AgentModelOption,
  AgentProfile,
  AgentProfileRuntimeKind,
  AgentRole,
  AgentRoleModelsResponse,
  AgentSession,
  ApproveChangeInput,
  TrackChangeInput,
  AssignTaskProjectInput,
  AssistantDispatchInput,
  BindProjectInput,
  CallerEntry,
  CallerIdentity,
  ChannelDeliveryMode,
  ChannelMessage,
  ChannelMessageDelivery,
  ChannelMessageQuote,
  ChannelToolContextResponse,
  ChannelToolHandoffReason,
  ChannelToolReadMessagesResponse,
  ChannelToolSendMessageInput,
  ChannelToolSendMessageResponse,
  ChannelToolStepOwnerInfo,
  CloneProjectInput,
  CreateAgentGrantInput,
  CreateAgentGroupInput,
  CreateDraftMrInput,
  CreateTaskInput,
  CreateWorktreeInput,
  ExecuteOperationInput,
  LegacyDemoCleanupResult,
  LocalBootstrapExchangeInput,
  OperationApprovalStatus,
  OperationApprovalTicket,
  OperationId,
  PostReviewCommentInput,
  Project,
  QuestEvent,
  ReconcileDeliveryInput,
  RenameProjectInput,
  ReopenSessionInput,
  ResolveApprovalInput,
  ResolveAssistantReportInput,
  ResolveOperationApprovalInput,
  RevokeOperationApprovalInput,
  SaveGitLabConfigInput,
  SendMessageInput,
  SpawnTaskInput,
  StartConsensusInput,
  Task,
  TaskLink,
  TaskParticipant,
  TaskStatus,
  TaskStep,
  TaskWorktreeInfo,
  UpdateAgentGroupInput,
  UpdateProjectMergePolicyInput,
  UpdateSessionConfigInput,
  UpdateTaskCollaborationInput,
  UpdateTaskStatusInput,
  UpdateTaskStepsInput,
} from '@quest/protocol';
import { ChannelBridgeRegistry } from './channel/bridge.js';
import { resolveMcpServerCommand } from './channel/mcp-server.js';
import { buildDeliveryPrompt, buildQuoteExcerpt } from './channel/prompt.js';
import { ControlledChannelToolAdapter, redactChannelToolError } from './channel/tool-adapter.js';
import { runCrossModelConsensus } from './consensus.js';
import { GitLabPermissionError, GitLabService } from './gitlab/client.js';
import {
  GITLAB_PERSONAL_PAT_RETIRED_CODE,
  GITLAB_PERSONAL_PAT_RETIRED_MESSAGE,
  GitLabCredentialStore,
  GitLabPersonalPatRetiredError,
  hasNonEmptyPersonalPat,
} from './gitlab/credentials.js';
import { OperationError, QuestOperationEngine } from './operations/engine.js';
import {
  canonicalizeForHash,
  DEFAULT_AGENT_SESSION_OPERATIONS,
  isAssistantDispatchCaller,
  listOperationDefinitions,
  sanitizeApprovalNote,
  validateGrantableOperations,
  verifySecretHash,
  hashSecret,
} from './operations/registry.js';
import {
  canonicalPathKey,
  cloneGitRepository,
  detectGitRepository,
  inspectBindDirectory,
  normalizeProjectGitHubMergePolicy,
  normalizeProjectName,
  normalizeProjectPath,
  resolveDefaultProjectGitHubMergePolicy,
  validateCloneUrl,
  type GitCommandRunner,
} from './projects.js';
import { probeAgentAvailability } from './runtime/availability.js';
import { AssistantDispatchService } from './assistant/dispatch.js';
import { createChangeAccess, type ChangeBroker } from './change-providers/access.js';
import { ChangeError, ChangeFlow, type ChangeAccess } from './change-flow/index.js';
import { AssistantReports } from './assistant/reports.js';
import { PersonalAssistantService } from './assistant/service.js';
import { CodexRuntime } from './runtime/codex.js';
import {
  resolveTaskGitCommitIdentityAsync,
  type TrustedBotIdentitySourceLike,
} from './runtime/commit-identity.js';
import { AcpAgentRuntime } from './runtime/acp.js';
import { PiRpcAgentRuntime } from './runtime/pi-rpc.js';
import {
  SteerNotDispatchedError,
  type AgentChannelToolContext,
  type AgentRuntime,
  type LiveAgentHandle,
} from './runtime/types.js';
import {
  buildTrustedRoleFromProfile,
  isAgentProfileRuntimeKind,
  normalizeTaskCollaboration,
  QuestStore,
} from './store.js';
import {
  archiveTaskWorktree,
  assertSafeAgentWorktreeArchive,
  createTaskWorktree,
  getWorkspaceDiff,
  hasSetupScriptInDir,
  inspectGitWorktreeBase,
  inspectWorktreeDirtyState,
  inspectWorktreeRuntimeState,
  listWorkspaceFiles,
  readWorkspaceFile,
  resolveGitRepoRoot,
  resolveWorktreeCreateTarget,
  validateGitRefInput,
  WorktreeError,
} from './worktree.js';

function collectStringLeaves(value: unknown, out: string[], depth = 0): void {
  if (depth > 4 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringLeaves(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectStringLeaves(item, out, depth + 1);
    }
  }
}

function collectGitLabConfigSecrets(input: unknown): string[] {
  if (!input || typeof input !== 'object') return [];
  const record = input as Record<string, unknown>;
  const secrets: string[] = [];
  collectStringLeaves(record.personalPat, secrets);
  collectStringLeaves(record.roleBotTokens, secrets);
  return secrets;
}

export interface DaemonServerOptions {
  changeBroker?: ChangeBroker;
  /** Direct flow injection for isolated tests. */
  changeAccess?: ChangeAccess;
  /** Enables Quest self-repo default human merge policy when isolated human auth is ready. */
  githubHumanMergeDefaultReady?: boolean;
  /**
   * Trusted host Bot binding/commit identity source (aligned with B-line `bot-host.ts`
   * and real cross-process Unix socket projection `createCrossProcessBotIdentitySource`).
   * Never populated from ordinary client input; missing/inactive bindings fail closed.
   */
  trustedBotIdentitySource?: TrustedBotIdentitySourceLike;
  host?: string;
  port?: number;
  store: QuestStore;
  worktreesRoot?: string;
  credentialsPath?: string;
  runtimes?: Partial<Record<AgentRole['runtimeKind'], AgentRuntime>>;
  probeAvailability?: (role: AgentRole) => Promise<AgentAvailability>;
  gitCloneRunner?: GitCommandRunner;
  createWorktree?: typeof createTaskWorktree;
  archiveWorktree?: typeof archiveTaskWorktree;
  /** Optional clock provider for deterministic expiration & event timestamp tests. */
  now?: () => number;
  /** Optional sweep interval (ms) for expiring stale approved operation tickets. Defaults to 30s. */
  approvalSweepIntervalMs?: number;
}

export interface RunningDaemon {
  server: http.Server;
  wss: WebSocketServer;
  port: number;
  baseUrl: string;
  wsUrl: string;
  token: string;
  bootstrapCode: string;
  issueAgentToolContext(
    taskId: string,
    roleId: string,
    opts?: { allowedOperations?: OperationId[] },
  ): AgentChannelToolContext;
  revokeAgentToolToken(taskId: string, roleId: string): void;
  close(): Promise<void>;
}

function isLoopbackAddress(addr?: string): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return (raw ? JSON.parse(raw) : {}) as T;
}

function formatModelDiscoveryError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (raw.startsWith('ACP_TIMEOUT:')) {
    return 'ACP_TIMEOUT: ACP 响应超时，请重试或检查本地 CLI 状态';
  }
  if (raw.startsWith('ACP_BINARY_NOT_FOUND:')) {
    return 'ACP_BINARY_NOT_FOUND: 未找到 ACP 可执行文件，请检查 CLI 安装与 PATH 配置';
  }
  if (raw.startsWith('ACP_PERMISSION_DENIED:')) {
    return 'ACP_PERMISSION_DENIED: 无法执行 ACP 命令，请检查可执行权限';
  }
  if (raw.startsWith('ACP_AUTH_REQUIRED:')) {
    return 'ACP_AUTH_REQUIRED: ACP 认证未完成或已失效，请先在终端完成 CLI 登录';
  }
  if (raw.startsWith('ACP_ENV_ERROR:')) {
    return 'ACP_ENV_ERROR: ACP 本地运行环境初始化失败，请检查 CLI 配置目录权限';
  }
  if (raw.startsWith('ACP_PROCESS_EXITED:')) {
    return 'ACP_PROCESS_EXITED: ACP 进程异常退出，请重试或在终端检查 CLI 状态';
  }
  if (raw.startsWith('ACP_SPAWN_ERROR:') || raw.startsWith('ACP_IO_ERROR:') || raw.startsWith('ACP_DISCONNECTED:')) {
    return 'ACP_UNAVAILABLE: ACP 服务连接失败，请重试或检查本地 CLI 状态';
  }
  const lower = raw.toLowerCase();
  if (code === 'ENOENT' || lower.includes('enoent')) {
    return 'MODEL_DISCOVERY_BINARY_NOT_FOUND: 未找到 Agent 可执行文件，请检查 CLI 安装与 PATH 配置';
  }
  if (lower.includes('timeout')) {
    return 'MODEL_DISCOVERY_TIMEOUT: 模型列表查询超时，请重试或检查本地 CLI 状态';
  }
  if (
    lower.includes('unauthenticated') ||
    lower.includes('unauthorized') ||
    lower.includes('login') ||
    lower.includes('auth')
  ) {
    return 'MODEL_DISCOVERY_AUTH_REQUIRED: Agent 认证未完成或已失效，请先在终端完成 CLI 登录';
  }
  if (
    lower.includes('read-only file system') ||
    lower.includes('permission denied') ||
    lower.includes('eacces')
  ) {
    return 'MODEL_DISCOVERY_ENV_ERROR: Agent 运行环境初始化失败，请检查本地配置目录权限';
  }
  return 'MODEL_DISCOVERY_FAILED: 获取模型列表失败，请重试或在终端检查 CLI 状态';
}

function computeIdempotencyFingerprint(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function isLegacyMessageCompatible(
  cached: unknown,
  expected: {
    op: 'send_message' | 'reconcile_delivery';
    clientMsgId: string;
    taskId: string;
    content?: string;
    targetRoleIds?: string[];
    quoteMessageIds?: string[];
    deliveryMode?: ChannelDeliveryMode;
    deliveryId?: string;
  },
): cached is ChannelMessage {
  if (!cached || typeof cached !== 'object') return false;
  const candidate = cached as Partial<ChannelMessage>;
  if (typeof candidate.id !== 'string' || typeof candidate.taskId !== 'string') return false;
  if (candidate.taskId !== expected.taskId) return false;
  if (expected.op === 'send_message') {
    if (candidate.kind !== 'user' || candidate.content !== expected.content) return false;
    const expectedTargets = expected.targetRoleIds ?? [];
    if (Array.isArray(candidate.targetRoleIds)) {
      if (!arraysEqual(candidate.targetRoleIds, expectedTargets)) return false;
    } else if (Array.isArray(candidate.deliveries)) {
      if (!arraysEqual(candidate.deliveries.map((d) => d.roleId), expectedTargets)) return false;
    }
    const expectedQuotes = expected.quoteMessageIds ?? [];
    if (Array.isArray(candidate.quotes)) {
      if (!arraysEqual(candidate.quotes.map((q) => q.messageId), expectedQuotes)) return false;
    } else if (expectedQuotes.length > 0) {
      return false;
    }
    if (
      candidate.deliveryMode !== undefined &&
      expected.deliveryMode !== undefined &&
      candidate.deliveryMode !== expected.deliveryMode
    ) {
      return false;
    }
    return true;
  }
  if (expected.op === 'reconcile_delivery') {
    if (candidate.clientMsgId === expected.clientMsgId) return false;
    return Array.isArray(candidate.deliveries) && candidate.deliveries.some((d) => d.id === expected.deliveryId);
  }
  return false;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

class SessionResumeError extends Error {
  constructor(readonly safeMessage: string) {
    super(safeMessage);
  }
}

function formatSessionRecoveryError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const lower = raw.toLowerCase();
  if (raw.startsWith('ACP_BINARY_NOT_FOUND:') || code === 'ENOENT' || lower.includes('enoent')) {
    return 'SESSION_RESUME_BINARY_NOT_FOUND: 未找到 Agent 可执行文件，请检查 CLI 安装与 PATH 配置';
  }
  if (raw.startsWith('ACP_TIMEOUT:') || lower.includes('timeout')) {
    return 'SESSION_RESUME_TIMEOUT: 原生会话恢复超时，请重试恢复或确认重开新会话';
  }
  if (
    raw.startsWith('ACP_AUTH_REQUIRED:') ||
    lower.includes('unauthenticated') ||
    lower.includes('unauthorized') ||
    lower.includes('login') ||
    lower.includes('auth')
  ) {
    return 'SESSION_RESUME_AUTH_REQUIRED: 原生会话恢复失败：Agent 认证未完成或已失效，请先在终端完成登录';
  }
  if (
    raw.startsWith('ACP_ENV_ERROR:') ||
    lower.includes('read-only file system') ||
    lower.includes('permission denied') ||
    lower.includes('eacces')
  ) {
    return 'SESSION_RESUME_ENV_ERROR: 原生会话恢复失败：本地运行环境或目录权限异常';
  }
  if (raw.includes('不支持恢复') || lower.includes('unsupported')) {
    return 'SESSION_RESUME_UNSUPPORTED: 当前运行时不支持恢复历史原生会话，请确认重开新会话';
  }
  if (
    lower.includes('not found') ||
    lower.includes('missing') ||
    lower.includes('no such') ||
    lower.includes('expired') ||
    lower.includes('unknown thread') ||
    lower.includes('unknown session')
  ) {
    return 'SESSION_RESUME_NOT_FOUND: 原生会话上下文已不存在或失效，请确认重开新会话';
  }
  return 'SESSION_RESUME_FAILED: 原生会话恢复失败，你可以重试恢复或确认重开新会话';
}

function isDefiniteSteerNotDeliveredError(err: unknown): boolean {
  return err instanceof SteerNotDispatchedError;
}

function formatExecutionError(err: unknown, context: 'turn' | 'steer' = 'turn'): string {
  if (err instanceof SessionResumeError) return err.safeMessage;
  const raw = err instanceof Error ? err.message : String(err);
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const lower = raw.toLowerCase();

  if (context === 'steer' && isDefiniteSteerNotDeliveredError(err)) {
    return 'TURN_NOT_ACTIVE: 当前回合已结束或不支持追加';
  }
  if (raw.startsWith('mock_runtime_disabled:')) {
    return raw;
  }
  if (raw.startsWith('runtime_not_available:')) {
    return raw;
  }
  if (raw.startsWith('ACP_BINARY_NOT_FOUND:') || code === 'ENOENT' || lower.includes('enoent')) {
    return 'EXECUTION_BINARY_NOT_FOUND: 未找到 Agent 可执行文件，请检查 CLI 安装与 PATH 配置';
  }
  if (raw.startsWith('ACP_TIMEOUT:') || lower.includes('timeout') || lower.includes('timed out')) {
    return context === 'steer'
      ? 'STEER_TIMEOUT: 追加指令响应超时，结果待确认，未自动重放'
      : 'EXECUTION_TIMEOUT: Agent 执行超时，请重试或检查本地运行时状态';
  }
  if (
    raw.startsWith('ACP_AUTH_REQUIRED:') ||
    lower.includes('unauthenticated') ||
    lower.includes('unauthorized') ||
    lower.includes('login') ||
    lower.includes('auth')
  ) {
    return 'EXECUTION_AUTH_REQUIRED: Agent 认证未完成或已失效，请先在终端完成登录';
  }
  if (
    raw.startsWith('ACP_ENV_ERROR:') ||
    lower.includes('read-only file system') ||
    lower.includes('permission denied') ||
    lower.includes('eacces')
  ) {
    return 'EXECUTION_ENV_ERROR: Agent 本地运行环境或目录权限异常，请检查工作目录与配置';
  }
  if (
    raw.startsWith('ACP_PROCESS_EXITED:') ||
    raw.startsWith('ACP_DISCONNECTED:') ||
    lower.includes('exited') ||
    lower.includes('disconnected') ||
    lower.includes('closed') ||
    lower.includes('broken pipe') ||
    code === 'EPIPE'
  ) {
    return context === 'steer'
      ? 'STEER_DISCONNECTED: 追加指令时连接中断，结果待确认，未自动重放'
      : 'EXECUTION_PROCESS_EXITED: Agent 进程异常退出，请重试或在终端检查 CLI 状态';
  }
  return context === 'steer'
    ? 'STEER_OUTCOME_UNKNOWN: 追加指令结果不确定，已转待确认，未自动重放'
    : 'EXECUTION_FAILED: Agent 执行失败，请重试或检查本地运行时状态';
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  });
  res.end(JSON.stringify(data));
}

export async function startDaemonServer(opts: DaemonServerOptions): Promise<RunningDaemon> {
  const host = opts.host ?? '127.0.0.1';
  const requestedPort = opts.port ?? 4317;
  const store = opts.store;
  const now = opts.now ?? (() => Date.now());
  // B1: Always issue an independent revocable human session for daemon.token (even when
  // an explicit pairingToken is configured for bootstrap exchange).
  const token = store.createHumanSession('daemon-local').token;
  const initialBootstrapCode = `qboot_${randomBytes(16).toString('hex')}`;
  let pendingBootstrapCodeHash: string | null = hashSecret(initialBootstrapCode);
  const operationEngine = new QuestOperationEngine(store, {
    recoverOnInit: false,
    now,
    onApprovalChanged: (ticket) => {
      emitOperationApprovalUpdated(ticket);
    },
  });

  const runtimes: Partial<Record<AgentRole['runtimeKind'], AgentRuntime>> = {
    codex: new CodexRuntime(),
    acp: new AcpAgentRuntime(),
    'pi-rpc': new PiRpcAgentRuntime(),
    ...opts.runtimes,
  };

  const isRoleEnabled = (role: AgentRole): boolean =>
    role.runtimeKind !== 'mock' || Boolean(runtimes.mock);

  const getEnabledRoles = (): AgentRole[] =>
    store.getRoles().filter(isRoleEnabled);

  const probeRole = opts.probeAvailability ?? ((role: AgentRole) => probeAgentAvailability(role));
  const availabilityCache = new Map<string, AgentAvailability>();
  const availabilityRoleSeq = new Map<string, number>();
  let availabilityInFlight: Promise<AgentAvailability[]> | null = null;
  let serverClosed = false;

  const invalidateRoleModelsCache = (roleId: string): void => {
    const prefix = `${roleId}:`;
    for (const cacheKey of [...roleModelsCache.keys()]) {
      if (cacheKey === roleId || cacheKey.startsWith(prefix)) {
        roleModelsCache.delete(cacheKey);
      }
    }
    for (const cacheKey of [...roleModelsInFlight.keys()]) {
      if (cacheKey === roleId || cacheKey.startsWith(prefix)) {
        roleModelsInFlight.delete(cacheKey);
      }
    }
    for (const cacheKey of [...roleModelsReqSeq.keys()]) {
      if (cacheKey === roleId || cacheKey.startsWith(prefix)) {
        roleModelsReqSeq.set(cacheKey, (roleModelsReqSeq.get(cacheKey) ?? 0) + 1);
      }
    }
    roleModelsReqSeq.set(roleId, (roleModelsReqSeq.get(roleId) ?? 0) + 1);
  };

  const getCachedAvailabilityList = (): AgentAvailability[] => {
    const enabled = getEnabledRoles();
    return enabled
      .map((role) => availabilityCache.get(role.id))
      .filter((item): item is AgentAvailability => Boolean(item));
  };

  const probeAndCacheAvailability = async (options?: {
    refresh?: boolean;
    roleId?: string;
    broadcastUpdate?: boolean;
  }): Promise<AgentAvailability[]> => {
    const enabled = getEnabledRoles();
    const targetRoleId = options?.roleId?.trim() || undefined;
    const refresh = Boolean(options?.refresh);

    if (targetRoleId) {
      const targetRole = enabled.find((r) => r.id === targetRoleId);
      if (!targetRole) {
        throw new HttpError(404, `role_not_found: ${targetRoleId}`);
      }
      if (!refresh) {
        const cached = availabilityCache.get(targetRole.id);
        if (cached) {
          return [cached];
        }
        if (availabilityInFlight) {
          await availabilityInFlight;
          const afterInFlight = availabilityCache.get(targetRole.id);
          if (afterInFlight) {
            return [afterInFlight];
          }
        }
      }
      const seq = (availabilityRoleSeq.get(targetRole.id) ?? 0) + 1;
      availabilityRoleSeq.set(targetRole.id, seq);
      if (refresh) {
        invalidateRoleModelsCache(targetRole.id);
      }
      const result = await probeRole(targetRole);
      if (!serverClosed && availabilityRoleSeq.get(targetRole.id) === seq) {
        availabilityCache.set(targetRole.id, result);
        if (refresh && options?.broadcastUpdate) {
          broadcast(
            store.recordEvent({
              type: 'agent_availability.updated',
              availability: getCachedAvailabilityList(),
            }),
          );
        }
      }
      if (!refresh) {
        const latest = availabilityCache.get(targetRole.id);
        return latest ? [latest] : [result];
      }
      return getCachedAvailabilityList();
    }

    const allCached = enabled.every((r) => availabilityCache.has(r.id));
    if (!refresh && allCached) {
      return getCachedAvailabilityList();
    }

    if (!refresh && availabilityInFlight) {
      return availabilityInFlight;
    }

    const seqByRole = new Map<string, number>();
    for (const r of enabled) {
      const nextSeq = (availabilityRoleSeq.get(r.id) ?? 0) + 1;
      availabilityRoleSeq.set(r.id, nextSeq);
      seqByRole.set(r.id, nextSeq);
      if (refresh) {
        invalidateRoleModelsCache(r.id);
      }
    }

    const run = (async () => {
      const results = await Promise.all(enabled.map((r) => probeRole(r)));
      if (!serverClosed) {
        const enabledIdSet = new Set(enabled.map((r) => r.id));
        for (const cachedRoleId of [...availabilityCache.keys()]) {
          if (!enabledIdSet.has(cachedRoleId)) {
            availabilityCache.delete(cachedRoleId);
          }
        }
        let committedCount = 0;
        for (const item of results) {
          if (availabilityRoleSeq.get(item.roleId) === seqByRole.get(item.roleId)) {
            availabilityCache.set(item.roleId, item);
            committedCount += 1;
          }
        }
        const latestList = getCachedAvailabilityList();
        if (options?.broadcastUpdate && committedCount > 0) {
          broadcast(store.recordEvent({ type: 'agent_availability.updated', availability: latestList }));
        }
        return latestList;
      }
      return results;
    })();

    if (!refresh) {
      let tracked: Promise<AgentAvailability[]> | null = null;
      tracked = run.finally(() => {
        if (availabilityInFlight === tracked) {
          availabilityInFlight = null;
        }
      });
      availabilityInFlight = tracked;
      return tracked;
    }
    return run;
  };

  const pickDefaultFallbackRoleId = (): string | undefined => {
    const enabled = getEnabledRoles();
    if (enabled.length === 0) return undefined;
    const avail = enabled.find((r) => availabilityCache.get(r.id)?.status === 'available');
    if (avail) return avail.id;
    const unverified = enabled.find((r) => availabilityCache.get(r.id)?.status === 'unverified');
    if (unverified) return unverified.id;
    return enabled[0]?.id;
  };

  const bridgeRegistry = new ChannelBridgeRegistry();
  const gitlabCreds = new GitLabCredentialStore(opts.credentialsPath);
  const gitlabService = new GitLabService(gitlabCreds);

  const buildSnapshot = () => {
    operationEngine.expireStaleApprovals();
    reports.refresh();
    const enabledRoles = getEnabledRoles();
    return store.getSnapshot({
      changeApprovalEnabled: !!changes,
      roles: enabledRoles,
      agentAvailability: getCachedAvailabilityList(),
      legacyDemoData: store.inspectLegacyDemoData(),
      bridges: bridgeRegistry.listInfo(),
      gitlabConfig: gitlabCreds.getPublicView(enabledRoles),
    });
  };

  const activeTaskRun = new Map<
    string,
    {
      roleId: string;
      roleName: string;
      runtimeKind: AgentRole['runtimeKind'];
      startupId: string;
      directoryKey: string;
      dispatchWaiters?: Set<string>;
      deliveryId?: string;
      cancelled: boolean;
    }
  >();
  const drainingTasks = new Set<string>();
  const inFlightIdempotency = new Map<string, { fingerprint: string; promise: Promise<ChannelMessage> }>();
  const inFlightSpawnIdempotency = new Map<
    string,
    { fingerprint: string; promise: Promise<{ status: number; body: unknown }> }
  >();

  const isWorktreeIsolationBlocked = (task: Task): boolean =>
    Boolean(task.worktreeRequired && (!task.worktree || task.worktree.archived));

  const formatSafeWorktreeError = (
    err: unknown,
    mode: 'create' | 'archive',
  ): { code: string; message: string } => {
    if (err instanceof WorktreeError) {
      return { code: err.code, message: err.message };
    }
    if (mode === 'archive') {
      return {
        code: 'worktree_archive_failed',
        message: 'worktree_archive_failed: 归档清理 Worktree 失败，请检查目录占用或 Git 状态后重试。',
      };
    }
    return {
      code: 'worktree_create_failed',
      message:
        'worktree_create_failed: 创建独立 Worktree 失败，未静默降级至原目录，请排查仓库状态或初始化脚本后重试。',
    };
  };
  const inFlightAgentToolIdempotency = new Map<
    string,
    { fingerprint: string; promise: Promise<ChannelToolSendMessageResponse> }
  >();
  let boundBaseUrl = `http://${host}:${requestedPort}`;
  const toolTokens = new Map<
    string,
    {
      taskId: string;
      roleId: string;
      sessionId: string;
      allowedOperations: OperationId[];
      handleRef?: LiveAgentHandle;
    }
  >();
  const sessionToolTokenByKey = new Map<string, string>();
  const wsSessionMap = new Map<WebSocket, string | undefined>();

  const resolveScopedRouteIdempotent = <T>(
    clientMsgId: string,
    op: string,
    scopeId?: string,
    semantic?: Record<string, unknown>,
    opts?: { allowInFlightSpawn?: boolean },
  ): { hit: true; response: T; fingerprint: string } | { hit: false; fingerprint: string } => {
    const fingerprint = computeIdempotencyFingerprint(
      semantic !== undefined
        ? { op, scopeId: scopeId ?? null, semantic }
        : { op, scopeId: scopeId ?? null },
    );
    if (
      inFlightIdempotency.has(clientMsgId) ||
      (!opts?.allowInFlightSpawn && inFlightSpawnIdempotency.has(clientMsgId))
    ) {
      throw new HttpError(409, 'idempotency_conflict: clientMsgId 正在被其他任务或操作使用');
    }
    const entry = store.getIdempotentEntry<T>(clientMsgId);
    if (!entry) return { hit: false, fingerprint };
    if (entry.fingerprint) {
      if (entry.fingerprint !== fingerprint) {
        throw new HttpError(409, 'idempotency_conflict: clientMsgId 已被其他任务或操作占用');
      }
      return { hit: true, response: entry.response, fingerprint };
    }
    if (entry.response && typeof entry.response === 'object') {
      const rec = entry.response as Record<string, unknown>;
      if (rec.kind === 'user' || Array.isArray(rec.deliveries) || Array.isArray(rec.targetRoleIds)) {
        throw new HttpError(409, 'idempotency_conflict: clientMsgId 已被消息记录占用');
      }
      if (scopeId && typeof rec.taskId === 'string' && rec.taskId !== scopeId) {
        throw new HttpError(409, 'idempotency_conflict: clientMsgId 已被其他任务占用');
      }
    }
    return { hit: true, response: entry.response, fingerprint };
  };

  for (const session of store.getSessions()) {
    if (session.activeTurnId || session.status === 'working') {
      session.activeTurnId = undefined;
      session.status = 'idle';
      session.statusDetail = '服务已重启';
      store.upsertSession(session);
    }
  }
  store.reconcileInFlightOnStartup();
  const liveHandles = new Map<string, LiveAgentHandle>();
  const liveHandleCwds = new Map<string, string>();
  const liveHandleGitIdentityFingerprints = new Map<string, string>();
  const startingHandles = new Set<string>();
  const pendingWorktreeOps = new Set<string>();
  const pendingApprovals = new Map<string, (approved: boolean) => void>();
  const sockets = new Set<WebSocket>();
  const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
  const roleModelsCache = new Map<string, { models: AgentModelOption[]; fetchedAt: number }>();
  const roleModelsInFlight = new Map<string, Promise<AgentModelOption[]>>();
  const roleModelsReqSeq = new Map<string, number>();

  const getRoleModels = async (role: AgentRole, refresh = false): Promise<AgentRoleModelsResponse> => {
    const runtime = runtimes[role.runtimeKind];
    if (!runtime?.listModels) {
      return { roleId: role.id, runtimeKind: role.runtimeKind, supported: false, models: [] };
    }
    const cacheKey = `${role.id}:${role.runtimeKind}`;
    const cached = roleModelsCache.get(cacheKey);
    let models: AgentModelOption[];
    if (!refresh && cached && Date.now() - cached.fetchedAt < MODEL_CACHE_TTL_MS) {
      models = cached.models;
    } else {
      let pending = refresh ? undefined : roleModelsInFlight.get(cacheKey);
      if (!pending) {
        const reqSeq = (roleModelsReqSeq.get(cacheKey) ?? 0) + 1;
        roleModelsReqSeq.set(cacheKey, reqSeq);
        const request = runtime
          .listModels(role, process.cwd())
          .then((list) => {
            if (roleModelsReqSeq.get(cacheKey) === reqSeq) {
              if (list.length > 0) {
                roleModelsCache.set(cacheKey, { models: list, fetchedAt: Date.now() });
              } else {
                roleModelsCache.delete(cacheKey);
              }
            }
            return list;
          })
          .finally(() => {
            if (roleModelsInFlight.get(cacheKey) === request) {
              roleModelsInFlight.delete(cacheKey);
            }
          });
        roleModelsInFlight.set(cacheKey, request);
        pending = request;
      }
      models = await pending;
    }
    const defaultModel = models.find((m) => m.isDefault) ?? models[0];
    return {
      roleId: role.id,
      runtimeKind: role.runtimeKind,
      supported: true,
      models,
      defaultModelId: defaultModel?.id,
      defaultReasoningEffort: defaultModel?.defaultReasoningEffort,
    };
  };

  const validateMembers = (
    rawMembers: AgentGroupMember[],
    existingRoles: AgentRole[] = [],
  ): Array<{ role: AgentRole; member: AgentGroupMember }> => {
    const seenRoleIds = new Set<string>(existingRoles.map((r) => r.id));
    const seenBaseAgents = new Set<string>(existingRoles.map((r) => r.runtimeKind));
    const resolved: Array<{ role: AgentRole; member: AgentGroupMember }> = [];

    for (const raw of rawMembers) {
      const roleId = raw.roleId?.trim();
      if (!roleId) {
        throw new HttpError(400, 'member roleId is required');
      }
      const role = store.getRole(roleId);
      if (!role) {
        throw new HttpError(400, `unknown_role: ${roleId}`);
      }
      if (!isRoleEnabled(role)) {
        throw new HttpError(
          400,
          'mock_role_disabled: 正式环境不再提供 Demo Bot / Mock 角色，请选择真实 BaseAgent（Codex、Antigravity 或 Pi）',
        );
      }
      if (seenRoleIds.has(role.id) || seenBaseAgents.has(role.runtimeKind)) {
        throw new HttpError(
          400,
          `duplicate_base_agent: 同一个 Task 中每种 BaseAgent 最多加入一位（重复：${role.name} / ${role.runtimeKind}）`,
        );
      }
      seenRoleIds.add(role.id);
      seenBaseAgents.add(role.runtimeKind);
      resolved.push({
        role,
        member: {
          roleId: role.id,
          ...(raw.model?.trim() ? { model: raw.model.trim() } : {}),
          ...(raw.reasoningEffort?.trim() ? { reasoningEffort: raw.reasoningEffort.trim() } : {}),
          ...(raw.responsibility?.trim() ? { responsibility: raw.responsibility.trim() } : {}),
        },
      });
    }
    return resolved;
  };

  const resolveTaskMembersAndParticipants = (
    input: {
      members?: AgentGroupMember[];
      agentGroupId?: string;
      roleId?: string;
      model?: string;
      reasoningEffort?: string;
      participants?: TaskParticipant[];
    },
    fallbackRoleId?: string,
  ): {
    resolvedMembers: Array<{ role: AgentRole; member: AgentGroupMember }>;
    participants: TaskParticipant[];
  } => {
    const rawParticipants = Array.isArray(input.participants) ? input.participants : undefined;
    const humanParticipants: TaskParticipant[] = rawParticipants
      ? rawParticipants.filter((p) => p.type === 'human')
      : [];
    const effectiveHumans: TaskParticipant[] =
      humanParticipants.length > 0 ? humanParticipants : [{ type: 'human', id: 'human-a', name: '你' }];
    const agentParticipants = rawParticipants
      ? rawParticipants.filter((p) => p.type === 'agent_role')
      : [];

    const hasExplicitMemberSpec =
      Array.isArray(input.members) ||
      Boolean(input.agentGroupId) ||
      Boolean(input.roleId);

    // Always validate agent participants if provided
    const validatedParticipantMembers =
      agentParticipants.length > 0
        ? validateMembers(
            agentParticipants.map((p) => ({
              roleId: p.id,
              ...(p.responsibility?.trim() ? { responsibility: p.responsibility.trim() } : {}),
            })),
          )
        : [];

    let resolvedMembers: Array<{ role: AgentRole; member: AgentGroupMember }>;
    if (hasExplicitMemberSpec) {
      resolvedMembers = resolveTaskMembersInput(input, fallbackRoleId);
      if (validatedParticipantMembers.length > 0) {
        const expectedRoleIds = new Set(resolvedMembers.map((r) => r.role.id));
        const participantRoleIds = new Set(validatedParticipantMembers.map((r) => r.role.id));
        if (
          expectedRoleIds.size !== participantRoleIds.size ||
          [...participantRoleIds].some((id) => !expectedRoleIds.has(id))
        ) {
          throw new HttpError(
            400,
            'conflicting_task_members: participants 中的 Agent 成员与 members/agentGroupId/roleId 不一致',
          );
        }
      }
    } else if (validatedParticipantMembers.length > 0) {
      resolvedMembers = validatedParticipantMembers;
    } else {
      resolvedMembers = resolveTaskMembersInput(input, fallbackRoleId);
    }

    const participants: TaskParticipant[] = [
      ...effectiveHumans,
      ...resolvedMembers.map(({ role, member }) => {
        const orig = agentParticipants.find((p) => p.id === role.id);
        const resp = member.responsibility ?? orig?.responsibility;
        const badge = resp ?? orig?.badge;
        return {
          type: 'agent_role' as const,
          id: role.id,
          name: role.name,
          ...(resp ? { responsibility: resp } : {}),
          ...(badge ? { badge } : {}),
        };
      }),
    ];

    return { resolvedMembers, participants };
  };

  const resolveTaskMembersInput = (
    input: {
      members?: AgentGroupMember[];
      agentGroupId?: string;
      roleId?: string;
      model?: string;
      reasoningEffort?: string;
    },
    fallbackRoleId?: string,
  ): Array<{ role: AgentRole; member: AgentGroupMember }> => {
    if (Array.isArray(input.members)) {
      if (input.members.length === 0) return [];
      return validateMembers(input.members);
    }
    if (input.agentGroupId) {
      const group = store.getAgentGroup(input.agentGroupId);
      if (!group) {
        throw new HttpError(404, 'agent_group_not_found');
      }
      return validateMembers(group.members);
    }
    if (input.roleId) {
      return validateMembers([
        {
          roleId: input.roleId,
          ...(input.model?.trim() ? { model: input.model.trim() } : {}),
          ...(input.reasoningEffort?.trim() ? { reasoningEffort: input.reasoningEffort.trim() } : {}),
        },
      ]);
    }
    if (!fallbackRoleId) return [];
    const role = store.getRole(fallbackRoleId);
    if (!role || !isRoleEnabled(role)) {
      return [];
    }
    return [
      {
        role,
        member: {
          roleId: role.id,
          ...(input.model?.trim() ? { model: input.model.trim() } : {}),
          ...(input.reasoningEffort?.trim() ? { reasoningEffort: input.reasoningEffort.trim() } : {}),
        },
      },
    ];
  };

  const broadcast = (event: QuestEvent): void => {
    reports.observe(event);
    const raw = JSON.stringify(event);
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) ws.send(raw);
    }
  };

  const emitOperationApprovalUpdated = (ticket: OperationApprovalTicket): QuestEvent => {
    const ev = store.recordEvent({ type: 'operation_approval.updated', approval: ticket });
    broadcast(ev);
    dispatchService.approvalChanged(ticket);
    return ev;
  };

  const reports: AssistantReports = new AssistantReports(store, broadcast, now,
    () => assistantService.busy, () => operationEngine.expireStaleApprovals());
  const access = opts.changeBroker ? createChangeAccess(opts.changeBroker) : opts.changeAccess;
  const changes = access && new ChangeFlow(store, access, broadcast);
  const assistantService = new PersonalAssistantService({
    changeApprovalEnabled: !!changes,
    onIdle: () => reports.scheduleNotice(),
    reportContext: (req, conversation, id) => {
      if (!authenticateHumanBearer(extractBearer(req))) throw new HttpError(401, 'unauthorized');
      return reports.context(conversation, id);
    },
    store,
    runtimes,
    broadcast,
    sendJson,
    readJsonBody,
  });

  const resolveTaskBaseCwd = (task: Task): string => {
    if (task.cwd) return task.cwd;
    if (task.projectId) {
      const proj = store.getProject(task.projectId);
      if (proj) return proj.rootPath;
    }
    return process.cwd();
  };

  const resolveTaskRoot = (taskId: string): string | null => {
    const task = store.getTask(taskId);
    if (!task) return null;
    if (task.worktree && !task.worktree.archived && !task.worktree.path.startsWith('~')) {
      return task.worktree.path;
    }
    return resolveTaskBaseCwd(task);
  };

  const dispatchWaitDetail = '同一工作目录有助理委派或前序任务，已排队等待';
  const dispatchWaitersFor = (directoryKey: string): Set<string> | undefined => {
    for (const run of activeTaskRun.values()) {
      if (run.directoryKey === directoryKey && run.dispatchWaiters) return run.dispatchWaiters;
    }
    return undefined;
  };

  const hasActiveOrStartingSession = (tId: string): boolean => {
    if (activeTaskRun.has(tId)) return true;
    for (const handleKey of startingHandles) {
      if (handleKey.startsWith(`${tId}:`)) return true;
    }
    return store.getTaskSessions(tId).some((s) => s.status === 'working');
  };

  const evictMismatchedIdleHandles = (tId: string, nextCwd: string): number => {
    if (hasActiveOrStartingSession(tId)) return 0;
    let evicted = 0;
    const prefix = `${tId}:`;
    for (const [handleKey, handle] of [...liveHandles.entries()]) {
      if (!handleKey.startsWith(prefix)) continue;
      const boundCwd = liveHandleCwds.get(handleKey);
      if (boundCwd && boundCwd !== nextCwd) {
        handle.stop();
        liveHandles.delete(handleKey);
        liveHandleCwds.delete(handleKey);
        liveHandleGitIdentityFingerprints.delete(handleKey);
        evicted += 1;
      }
    }
    return evicted;
  };

  const resolveTaskMemberRole = (task: Task, roleId: string): AgentRole | undefined => {
    const globalRole = store.getRole(roleId);
    const pinned = task.memberProfiles?.find((p) => p.id === roleId);
    if (pinned && isAgentProfileRuntimeKind(pinned.runtimeKind)) {
      if (globalRole && globalRole.runtimeKind === pinned.runtimeKind) {
        return {
          ...globalRole,
          id: pinned.id,
          name: pinned.name,
          runtimeKind: pinned.runtimeKind,
        };
      }
      return buildTrustedRoleFromProfile(pinned, globalRole);
    }

    const session = store.getTaskSessions(task.id).find((s) => s.roleId === roleId);
    const participant = task.participants.find((p) => p.type === 'agent_role' && p.id === roleId);
    if (session) {
      const pinnedName = session.roleName?.trim() || participant?.name?.trim() || globalRole?.name || roleId;
      if (globalRole && globalRole.runtimeKind === session.runtimeKind) {
        return {
          ...globalRole,
          id: roleId,
          name: pinnedName,
          runtimeKind: session.runtimeKind,
        };
      }
      if (isAgentProfileRuntimeKind(session.runtimeKind)) {
        return buildTrustedRoleFromProfile(
          { id: roleId, name: pinnedName, runtimeKind: session.runtimeKind, revision: 1 },
          globalRole,
        );
      }
      return {
        id: roleId,
        name: pinnedName,
        runtimeKind: session.runtimeKind,
        command: session.runtimeKind === 'mock' ? 'mock' : '',
        args: [],
        modelVendor: session.runtimeKind === 'mock' ? 'Local Mock' : undefined,
      };
    }

    if (participant) {
      // Legacy fallback when no memberProfiles/session exist yet: only use existing global role, never guess.
      return globalRole;
    }

    return undefined;
  };

  const getTaskMemberRoles = (taskId: string): AgentRole[] => {
    const task = store.getTask(taskId);
    if (!task) return [];
    const seen = new Set<string>();
    const roles: AgentRole[] = [];
    const pushMember = (id: string) => {
      if (seen.has(id)) return;
      const resolved = resolveTaskMemberRole(task, id);
      if (resolved) {
        seen.add(id);
        roles.push(resolved);
      }
    };
    for (const p of task.memberProfiles ?? []) {
      pushMember(p.id);
    }
    for (const s of store.getTaskSessions(taskId)) {
      pushMember(s.roleId);
    }
    for (const p of task.participants) {
      if (p.type === 'agent_role') pushMember(p.id);
    }
    return roles;
  };

  const assertTaskMember = (taskId: string, roleId: string): AgentRole => {
    const task = store.getTask(taskId);
    if (!task) {
      throw new HttpError(404, 'task_not_found');
    }
    const existingRoles = getTaskMemberRoles(taskId);
    const matched = existingRoles.find((r) => r.id === roleId);
    if (matched) {
      return matched;
    }
    const isOrphanedParticipant = task.participants.some(
      (p) => p.type === 'agent_role' && p.id === roleId,
    );
    if (isOrphanedParticipant) {
      throw new HttpError(
        409,
        `member_profile_missing: 成员 ${roleId} 缺少有效基座关联，已拒绝猜测执行`,
      );
    }
    const role = store.getRole(roleId);
    if (!role) {
      throw new HttpError(404, 'role_not_found');
    }
    const hasAnyBoundAgent =
      existingRoles.length > 0 || task.participants.some((p) => p.type === 'agent_role');
    if (!hasAnyBoundAgent) {
      // Legacy task with zero bound members: allow first valid role
      return role;
    }
    throw new HttpError(400, `role_not_in_task: ${role.name} 不是当前任务成员，请先添加到任务中`);
  };

  const snapshotProfilesForRoles = (rolesList: AgentRole[]): AgentProfile[] => {
    const out: AgentProfile[] = [];
    for (const role of rolesList) {
      if (!isAgentProfileRuntimeKind(role.runtimeKind)) continue;
      const current = store.getProfile(role.id);
      if (current && current.runtimeKind === role.runtimeKind) {
        out.push({ ...current });
      } else {
        out.push({
          id: role.id,
          name: role.name,
          runtimeKind: role.runtimeKind,
          revision: 1,
        });
      }
    }
    return out;
  };

  const snapshotPinnedExistingMembers = (task: Task, existingRoles: AgentRole[]): AgentProfile[] => {
    const existingById = new Map((task.memberProfiles ?? []).map((p) => [p.id, { ...p }]));
    const out: AgentProfile[] = [];
    for (const role of existingRoles) {
      const pinned = existingById.get(role.id);
      if (pinned) {
        out.push(pinned);
        continue;
      }
      if (!isAgentProfileRuntimeKind(role.runtimeKind)) continue;
      // Preserve historical pinned identity without overwriting name/revision from current global profile
      out.push({
        id: role.id,
        name: role.name,
        runtimeKind: role.runtimeKind,
        revision: 1,
      });
    }
    return out;
  };

  const issueAgentToolContext = (
    taskId: string,
    roleId: string,
    explicitSessionOrOpts?: string | { sessionId?: string; allowedOperations?: OperationId[] },
  ): AgentChannelToolContext => {
    const task = store.getTask(taskId);
    if (!task) throw new HttpError(404, 'task_not_found');
    const role = assertTaskMember(taskId, roleId);
    const key = `${taskId}:${role.id}`;
    const existingSession = store.getTaskSessions(taskId).find((s) => s.roleId === role.id);
    const explicitSessionId =
      typeof explicitSessionOrOpts === 'string'
        ? explicitSessionOrOpts
        : explicitSessionOrOpts?.sessionId;
    const requestedOps =
      typeof explicitSessionOrOpts === 'object' && explicitSessionOrOpts?.allowedOperations
        ? explicitSessionOrOpts.allowedOperations
        : [...DEFAULT_AGENT_SESSION_OPERATIONS];
    const validatedOps = validateGrantableOperations(requestedOps);
    if (!validatedOps.ok) {
      throw new HttpError(403, validatedOps.error);
    }
    const sessionId = explicitSessionId ?? existingSession?.id;
    if (!sessionId) {
      throw new HttpError(409, 'session_not_initialized: 成员会话尚未初始化');
    }
    // Always rotate to a fresh per-handle token and revoke any previous token for this member.
    const previous = sessionToolTokenByKey.get(key);
    if (previous) {
      toolTokens.delete(previous);
    }
    const toolToken = randomBytes(24).toString('hex');
    sessionToolTokenByKey.set(key, toolToken);
    toolTokens.set(toolToken, {
      taskId,
      roleId: role.id,
      sessionId,
      allowedOperations: validatedOps.normalized,
    });
    return {
      daemonBaseUrl: boundBaseUrl,
      toolToken,
      mcpServer: resolveMcpServerCommand({ daemonBaseUrl: boundBaseUrl, toolToken }),
      adapter: new ControlledChannelToolAdapter({ daemonBaseUrl: boundBaseUrl, toolToken }),
    };
  };

  const revokeSpecificToolToken = (toolToken: string, taskId: string, roleId: string): void => {
    toolTokens.delete(toolToken);
    const key = `${taskId}:${roleId}`;
    if (sessionToolTokenByKey.get(key) === toolToken) {
      sessionToolTokenByKey.delete(key);
    }
  };

  const revokeAgentToolToken = (taskId: string, roleId: string): void => {
    const key = `${taskId}:${roleId}`;
    const existing = sessionToolTokenByKey.get(key);
    if (existing) {
      toolTokens.delete(existing);
      sessionToolTokenByKey.delete(key);
    }
  };

  const buildStepOwnerInfos = (task: Task): ChannelToolStepOwnerInfo[] => {
    const memberRoles = getTaskMemberRoles(task.id);
    const memberById = new Map(memberRoles.map((r) => [r.id, r]));
    const sessionByRole = new Map(store.getTaskSessions(task.id).map((s) => [s.roleId, s]));
    const participantByRole = new Map(
      task.participants.filter((p) => p.type === 'agent_role').map((p) => [p.id, p]),
    );
    const toMemberRef = (rId: string) => {
      const role = memberById.get(rId);
      if (!role) return null;
      const responsibility =
        sessionByRole.get(rId)?.responsibility?.trim() ||
        participantByRole.get(rId)?.responsibility?.trim() ||
        undefined;
      return {
        roleId: role.id,
        name: role.name,
        ...(responsibility ? { responsibility } : {}),
      };
    };

    return task.steps.map((step) => {
      const owner = step.ownerRoleId ? toMemberRef(step.ownerRoleId) : null;
      const collaborators = (step.collaboratorRoleIds ?? [])
        .map((id) => toMemberRef(id))
        .filter((x): x is NonNullable<typeof x> => Boolean(x) && x?.roleId !== owner?.roleId);
      const needsHumanHandling = !owner;
      return {
        stepId: step.id,
        title: step.title,
        status: step.status,
        owner,
        collaborators,
        needsHumanHandling,
        ...(needsHumanHandling ? { guidance: '当前步骤未指定负责人，请提示人工处理' } : {}),
      };
    });
  };

  const ensureAgentHandle = async (taskId: string, roleId: string): Promise<{ session: AgentSession; handle: LiveAgentHandle }> => {
    const task = store.getTask(taskId);
    if (!task) throw new HttpError(404, 'task_not_found');
    const role = assertTaskMember(taskId, roleId);

    const key = `${taskId}:${role.id}`;
    const existingSessions = store.getTaskSessions(taskId);
    let session = existingSessions.find((s) => s.roleId === role.id);
    if (!session) {
      session = {
        id: `sess-${randomUUID().slice(0, 8)}`,
        taskId,
        roleId: role.id,
        roleName: role.name,
        runtimeKind: role.runtimeKind,
        status: 'idle',
        updatedAt: Date.now(),
      };
      broadcast(store.upsertSession(session));
    }

    if (isWorktreeIsolationBlocked(task)) {
      throw new Error(
        'worktree_required_not_ready: 该任务要求独立 Worktree 隔离，当前 Worktree 尚未就绪，禁止在原目录执行；请先重试创建 Worktree。',
      );
    }
    // Materialize legacy task.cwd BEFORE any async runtime.start so concurrent or post-turn
    // project reassignment preserves the exact directory this handle was started in.
    if (!task.cwd) {
      task.cwd = resolveTaskBaseCwd(task);
      broadcast(store.upsertTask(task));
    }
    const desiredCwd = resolveTaskRoot(taskId) ?? resolveTaskBaseCwd(task);

    const activeRun = activeTaskRun.get(taskId);
    const startup = activeRun && activeRun.roleId === role.id && role.runtimeKind === 'codex' ? activeRun : undefined;
    if (startup) {
      session.activeTurnId = startup.startupId;
      session.status = 'working';
      session.statusDetail = '正在启动 Codex';
      broadcast(store.upsertSession(session));
    }
    // Re-verify the task's actual effective repository and trusted Bot binding BEFORE reusing any live handle.
    const taskProject = task.projectId ? store.getProject(task.projectId) : undefined;
    const actualGitRepo = opts.trustedBotIdentitySource
      ? await detectGitRepository(desiredCwd)
      : undefined;
    const resolvedGitIdentity = await resolveTaskGitCommitIdentityAsync({
      profileId: role.id,
      project: taskProject,
      actualRepo: actualGitRepo,
      trustedBotIdentitySource: opts.trustedBotIdentitySource,
    });
    const runtimeStartOptions = resolvedGitIdentity.env
      ? { gitCommitIdentityEnv: resolvedGitIdentity.env }
      : undefined;

    const existingHandle = liveHandles.get(key);
    const existingCwd = liveHandleCwds.get(key);
    const existingGitFp = liveHandleGitIdentityFingerprints.get(key);
    if (existingHandle && (existingHandle.isAlive?.() ?? true)) {
      if (
        (existingCwd && existingCwd !== desiredCwd)
        || existingGitFp !== resolvedGitIdentity.fingerprint
      ) {
        existingHandle.stop();
        liveHandles.delete(key);
        liveHandleCwds.delete(key);
        liveHandleGitIdentityFingerprints.delete(key);
      } else {
        await existingHandle.setModelConfig?.({
          model: session.model,
          reasoningEffort: session.reasoningEffort,
        });
        return { session, handle: existingHandle };
      }
    } else if (existingHandle) {
      existingHandle.stop();
      liveHandles.delete(key);
      liveHandleCwds.delete(key);
      liveHandleGitIdentityFingerprints.delete(key);
    }

    if (session.runtimeKind !== role.runtimeKind && session.externalSessionId) {
      const safeReason = `INCOMPATIBLE_SESSION_RUNTIME: 原生会话所属基座（${session.runtimeKind}）与当前目标基座（${role.runtimeKind}）不兼容，已拒绝复用原生线程`;
      session.activeTurnId = undefined;
      session.status = 'error';
      session.recoveryError = safeReason;
      session.statusDetail = safeReason;
      broadcast(store.upsertSession(session));
      throw new SessionResumeError(safeReason);
    }

    const runtime = runtimes[role.runtimeKind];
    if (!runtime) {
      if (role.runtimeKind === 'mock') {
        throw new Error(
          'mock_runtime_disabled: 正式环境已禁用 Demo Bot / Mock 运行时，历史记录已保留，请改用真实 BaseAgent（Codex、Antigravity 或 Pi）',
        );
      }
      throw new Error(`runtime_not_available: 运行时 ${role.runtimeKind} 不可用`);
    }

    let activeStreamingMsgId: string | null = null;
    const approvals = new Set<string>();
    let exited = false;
    const rejectPending = () => {
      for (const id of approvals) {
        const update = store.updateApproval(taskId, id, false, '回合已结束');
        if (update) broadcast(update.event);
        pendingApprovals.get(id)?.(false);
        pendingApprovals.delete(id);
      }
    };
    const updateSession = (mutate: (current: AgentSession) => void): AgentSession => {
      const current = store.getTaskSessions(taskId).find((s) => s.roleId === role.id) ?? session!;
      mutate(current);
      session = current;
      broadcast(store.upsertSession(current));
      return current;
    };
    const attemptingResume = Boolean(session.externalSessionId);
    const channelTools = issueAgentToolContext(taskId, role.id, session.id);
    let handleStarted = false;
    let handle: LiveAgentHandle;
    const taskForRuntime: Task = { ...task, cwd: resolveTaskBaseCwd(task) };
    startingHandles.add(key);
    try {
      handle = await runtime.start(taskForRuntime, role, {
        onExit: () => {
          exited = true;
          revokeSpecificToolToken(channelTools.toolToken, taskId, role.id);
          if (!serverClosed) rejectPending();
        },
        onStatus: (status, detail, turnId) => {
          const run = activeTaskRun.get(taskId);
          const pending = run && run.roleId === role.id && role.runtimeKind === 'codex' ? run : undefined;
          const nextActiveTurnId = turnId ?? (status === 'working' ? pending?.startupId : undefined);
          if (turnId && pending?.cancelled) {
            void liveHandles.get(key)?.interrupt?.(turnId).catch(error => {
              const latest = store.getTaskSessions(taskId).find((s) => s.roleId === role.id);
              if (latest?.activeTurnId === turnId) {
                updateSession((current) => {
                  current.statusDetail = formatExecutionError(error, 'turn');
                });
              }
            });
          }
          if (!turnId && role.runtimeKind === 'codex') rejectPending();
          const safeDetail =
            status === 'error'
              ? !handleStarted && attemptingResume
                ? formatSessionRecoveryError(detail ?? '')
                : formatExecutionError(detail ?? '', 'turn')
              : detail;
          updateSession((current) => {
            current.activeTurnId = nextActiveTurnId;
            current.status = status;
            current.statusDetail = safeDetail;
          });
        },
        onExternalSessionId: (extId) => {
          updateSession((current) => {
            current.externalSessionId = extId;
            current.recoveryError = undefined;
          });
        },
        onProcess: (summary) => {
          const procMsg: ChannelMessage = {
            id: `msg-${randomUUID().slice(0, 8)}`,
            taskId,
            channelId: `ch-${taskId}`,
            authorId: role.id,
            authorName: role.name,
            kind: 'process',
            content: summary,
            processSummary: summary,
            createdAt: Date.now(),
          };
          broadcast(store.appendMessage(procMsg));
        },
        onDelta: (delta) => {
          if (!activeStreamingMsgId) {
            activeStreamingMsgId = `stream-${randomUUID().slice(0, 8)}`;
          }
          broadcast({
            type: 'message.delta',
            taskId,
            messageId: activeStreamingMsgId,
            roleId: role.id,
            authorName: role.name,
            delta,
            seq: store.getCurrentSeq(),
            ts: Date.now(),
          });
        },
        onApprovalRequest: (req) => {
          if (serverClosed || exited) return Promise.resolve(false);
          const msgId = `msg-runtime-${randomUUID()}`;
          const approvalMsg: ChannelMessage = {
            id: msgId,
            taskId,
            channelId: `ch-${taskId}`,
            authorId: role.id,
            authorName: role.name,
            kind: 'approval',
            content: req.description,
            approval: { ...req, status: 'pending' },
            createdAt: Date.now(),
          };
          broadcast(store.appendMessage(approvalMsg));
          const t = store.getTask(taskId);
          if (t && t.status !== 'waiting_human') {
            t.status = 'waiting_human';
            broadcast(store.upsertTask(t));
          }
          return new Promise<boolean>((resolve) => {
            approvals.add(msgId);
            pendingApprovals.set(msgId, approved => {
              approvals.delete(msgId);
              if (role.runtimeKind === 'codex' && !approvals.size && store.getTask(taskId)?.status === 'waiting_human') {
                const update = store.updateTaskStatus(taskId, 'in_progress');
                if (update) broadcast(update.event);
              }
              resolve(approved);
            });
          });
        },
      }, session.externalSessionId, {
        model: session.model,
        reasoningEffort: session.reasoningEffort,
      }, channelTools, runtimeStartOptions);
      handleStarted = true;
    } catch (err) {
      exited = true;
      if (!serverClosed) rejectPending();
      revokeSpecificToolToken(channelTools.toolToken, taskId, role.id);
      if (attemptingResume) {
        const safeReason = formatSessionRecoveryError(err);
        updateSession((current) => {
          current.activeTurnId = undefined;
          current.status = 'error';
          current.recoveryError = safeReason;
          current.statusDetail = safeReason;
        });
        throw new SessionResumeError(safeReason);
      }
      throw err;
    } finally {
      startingHandles.delete(key);
    }

    if (session.recoveryError) {
      updateSession((current) => {
        current.recoveryError = undefined;
      });
    }

    const effectiveToolsMode = handle.channelToolsMode ?? 'none';
    if (effectiveToolsMode === 'none') {
      // Do not leave an active credential open for runtimes without channel tool support.
      revokeSpecificToolToken(channelTools.toolToken, taskId, role.id);
    } else {
      const grantEntry = toolTokens.get(channelTools.toolToken);
      if (grantEntry) {
        grantEntry.handleRef = handle;
      }
    }

    const wrappedHandle: LiveAgentHandle = {
      channelToolsMode: effectiveToolsMode,
      interrupt: handle.interrupt?.bind(handle),
      steer: handle.steer?.bind(handle),
      setModelConfig: handle.setModelConfig?.bind(handle),
      isAlive: handle.isAlive?.bind(handle),
      async sendTurn(prompt: string): Promise<string> {
        activeStreamingMsgId = null;
        return handle.sendTurn(prompt);
      },
      stop: () => {
        exited = true;
        if (!serverClosed) rejectPending();
        revokeSpecificToolToken(channelTools.toolToken, taskId, role.id);
        handle.stop();
      },
    };

    liveHandles.set(key, wrappedHandle);
    liveHandleCwds.set(key, desiredCwd);
    liveHandleGitIdentityFingerprints.set(key, resolvedGitIdentity.fingerprint);
    return { session, handle: wrappedHandle };
  };

  const publishDelivery = (update: { event: QuestEvent; delivery: ChannelMessageDelivery }): void => {
    broadcast(update.event);
    dispatchService.deliveryChanged(update.delivery);
  };

  interface DirectoryHandoff {
    directoryKey: string;
    waiters: Set<string>;
  }

  // Select by the persisted delivery order, including follow-ups on the previous
  // owner. A cancelled head must not reserve a turn or let a newer message jump ahead.
  const handOffDirectory = (queue: DirectoryHandoff): void => {
    const candidates = [];
    for (const id of queue.waiters) {
      const order = store.getNextQueuedDeliveryOrder(id);
      if (order === undefined) queue.waiters.delete(id);
      else candidates.push({ id, order });
    }
    candidates.sort((a, b) => a.order - b.order);
    for (const { id } of candidates) {
      queue.waiters.delete(id);
      drainTaskQueue(id, queue);
      // The claim happens synchronously before runtime startup. Skip tasks that
      // moved directories or are no longer runnable (e.g. pending worktree).
      if (activeTaskRun.get(id)?.dispatchWaiters === queue.waiters) break;
    }
  };

  const drainTaskQueue = (taskId: string, inherited?: DirectoryHandoff): void => {
    if (drainingTasks.has(taskId) || activeTaskRun.has(taskId) || pendingWorktreeOps.has(taskId)) return;
    drainingTasks.add(taskId);

    void (async () => {
      let handoff: DirectoryHandoff | undefined;
      try {
        while (!handoff) {
          if (activeTaskRun.has(taskId) || pendingWorktreeOps.has(taskId)) break;
          const delivery = store.getNextQueuedDelivery(taskId);
          if (!delivery) break;

          const task = store.getTask(taskId);
          if (task && isWorktreeIsolationBlocked(task)) break;
          const sourceMsg = store.getMessage(delivery.messageId);
          const targetRole = task ? resolveTaskMemberRole(task, delivery.roleId) : undefined;
          if (!task || !sourceMsg || !targetRole) {
            const failed = store.updateDelivery(delivery.id, (d) => {
              d.status = 'failed';
              d.statusDetail = '任务、消息或成员已不存在';
            });
            if (failed) publishDelivery(failed);
            continue;
          }

          // Enforce user pause or disable on queued auto-handoffs that have not started yet.
          // Quota auto-pause (pauseSource === 'quota') preserves the last legal queued delivery,
          // and human / manual_trigger deliveries always proceed normally.
          if (delivery.origin === 'auto_handoff') {
            const collab = normalizeTaskCollaboration(task.collaboration);
            const blockedByUserControl =
              !collab.autoHandoffEnabled || (collab.paused && collab.pauseSource === 'user');
            if (blockedByUserControl) {
              const reasonDetail = !collab.autoHandoffEnabled
                ? '自动协作已关闭，已阻止尚未开始的自动交接，可手动投递'
                : '自动协作已由用户暂停，已阻止尚未开始的自动交接，可手动投递';
              const blocked = store.updateDelivery(delivery.id, (d) => {
                d.status = 'recorded';
                d.statusDetail = reasonDetail;
              });
              if (blocked) broadcast(blocked.event);
              if (collab.autoHandoffCount > 0) {
                collab.autoHandoffCount -= 1;
                task.collaboration = collab;
                broadcast(store.upsertTask(task));
              }
              continue;
            }
          }

          // Claim the effective worktree before the first await. Recheck at dequeue even
          // for messages recorded before the dispatch or retried via another entry.
          const directoryKey = canonicalPathKey(resolveTaskRoot(taskId)!);
          const waiters = dispatchWaitersFor(directoryKey);
          if (waiters) {
            waiters.add(taskId);
            if (delivery.statusDetail !== dispatchWaitDetail) {
              const waiting = store.updateDelivery(delivery.id, d => { d.statusDetail = dispatchWaitDetail; });
              if (waiting) broadcast(waiting.event);
            }
            break;
          }
          const startupId = 'starting-' + randomUUID();
          const key = `${taskId}:${targetRole.id}`;
          const isCodex = targetRole.runtimeKind === 'codex';
          // Dispatch creation drains synchronously. Pin the initial context before runtime
          // startup yields, so edits during startup produce a delta on the next turn.
          const dispatchContext = delivery.id.startsWith('delegate-')
            ? { task, sessions: store.getTaskSessions(taskId), roles: getTaskMemberRoles(taskId) }
            : undefined;
          activeTaskRun.set(taskId, {
            roleId: targetRole.id,
            roleName: targetRole.name,
            runtimeKind: targetRole.runtimeKind,
            startupId,
            directoryKey,
            dispatchWaiters: dispatchContext ? new Set<string>()
              : inherited?.directoryKey === directoryKey ? inherited.waiters : undefined,
            deliveryId: delivery.id,
            cancelled: false,
          });

          let turnAttempted = false;
          const isStartupCancelled = (): boolean => {
            const run = activeTaskRun.get(taskId);
            return Boolean(run && run.startupId === startupId && run.cancelled);
          };
          const abortCancelledStartup = (role: AgentRole, session?: AgentSession): void => {
            const latest = store.getTaskSessions(taskId).find((s) => s.roleId === role.id) ?? session;
            if (latest) {
              latest.status = 'idle';
              latest.activeTurnId = undefined;
              latest.statusDetail = '已中断';
              broadcast(store.upsertSession(latest));
            }

            const cancelAgentMsg: ChannelMessage = {
              id: `msg-${randomUUID().slice(0, 8)}`,
              taskId,
              channelId: `ch-${taskId}`,
              authorId: role.id,
              authorName: role.name,
              kind: 'agent',
              content: '[已中断]',
              createdAt: Date.now(),
            };
            broadcast(store.appendMessage(cancelAgentMsg));

            const cancelDelivery = store.updateDelivery(delivery.id, (d) => {
              d.status = 'failed';
              d.statusDetail = '启动时已中断（未送达）';
              d.responseMessageId = cancelAgentMsg.id;
            });
            if (cancelDelivery) publishDelivery(cancelDelivery);
          };
          try {
            const deliveringUpdate = store.updateDelivery(delivery.id, (d) => {
              d.status = 'delivering';
              d.deliveryMethod = 'turn';
              d.statusDetail = '正在投递给成员';
            });
            if (deliveringUpdate) broadcast(deliveringUpdate.event);

            await dispatchService.beforeTurn(delivery);
            if (serverClosed) return;
            if (isStartupCancelled()) {
              abortCancelledStartup(targetRole);
              continue;
            }
            const { session, handle } = await ensureAgentHandle(taskId, targetRole.id);
            if (serverClosed) return;
            const role = resolveTaskMemberRole(task, session.roleId) ?? targetRole;
            if (isStartupCancelled()) {
              abortCancelledStartup(role, session);
              continue;
            }

            await dispatchService.beforeTurn(delivery);
            if (serverClosed) return;
            if (isStartupCancelled()) {
              abortCancelledStartup(role, session);
              continue;
            }
            reports.beforeTurn(delivery);
            const context = dispatchContext ?? {
              task: store.getTask(taskId) ?? task,
              sessions: store.getTaskSessions(taskId),
              roles: getTaskMemberRoles(taskId),
            };
            const promptSession = context.sessions.find((s) => s.roleId === session.roleId) ?? session;
            const { prompt, contextHash } = buildDeliveryPrompt({
              ...context,
              recipientRole: dispatchContext ? targetRole : role,
              session: promptSession,
              messageContent: sourceMsg.content,
              quotes: sourceMsg.quotes,
              isSteer: false,
              channelToolsMode: handle.channelToolsMode ?? 'none',
            });

            turnAttempted = true;
            const replyText = await handle.sendTurn(prompt);

            const afterSession = store.getTaskSessions(taskId).find((s) => s.roleId === session.roleId) ?? promptSession;
            afterSession.contextInitialized = true;
            afterSession.lastTaskContextHash = contextHash;
            broadcast(store.upsertSession(afterSession));

            const agentMsg: ChannelMessage = {
              id: `msg-${randomUUID().slice(0, 8)}`,
              taskId,
              channelId: `ch-${taskId}`,
              authorId: session.roleId,
              authorName: role.name,
              kind: 'agent',
              content: replyText,
              createdAt: Date.now(),
            };
            broadcast(store.appendMessage(agentMsg));

            const completedUpdate = store.updateDelivery(delivery.id, (d) => {
              d.status = 'delivered';
              d.deliveryMethod = 'turn';
              d.responseMessageId = agentMsg.id;
              d.deliveredAt = Date.now();
              d.statusDetail = replyText.includes('[已中断]') ? '已投递（回合已中断）' : '已投递';
            });
            if (completedUpdate) publishDelivery(completedUpdate);
          } catch (err) {
            if (serverClosed) return;
            const safeReason = err instanceof OperationError && delivery.id.startsWith('delegate-')
              ? `${err.code}: 派发条件已变化，未向成员发送消息`
              : formatExecutionError(err, 'turn');
            if (isCodex || err instanceof SessionResumeError) {
              liveHandles.get(key)?.stop();
              liveHandles.delete(key);
              liveHandleCwds.delete(key);
              liveHandleGitIdentityFingerprints.delete(key);
              const failed = store.getTaskSessions(taskId).find((s) => s.roleId === targetRole.id);
              if (failed && (failed.activeTurnId || !(err instanceof SessionResumeError))) {
                failed.activeTurnId = undefined;
                failed.status = 'error';
                failed.statusDetail = safeReason;
                broadcast(store.upsertSession(failed));
              }
            }
            const failedDelivery = store.updateDelivery(delivery.id, (d) => {
              const uncertain = turnAttempted && (delivery.id.startsWith('delegate-') || delivery.id.startsWith('answer-'));
              d.status = uncertain ? 'pending_reconcile' : 'failed';
              d.statusDetail = uncertain ? '派发结果待核实，请先检查原任务，未自动重放' : safeReason;
            });
            if (failedDelivery) publishDelivery(failedDelivery);

            const content =
              err instanceof SessionResumeError
                ? `${targetRole.name} 原生会话恢复失败（Quest 频道历史已保留）：${err.safeMessage}。之前的消息未送达，可在面板选择「重试恢复」或「确认重开新会话」。`
                : `Agent 执行失败：${safeReason}`;
            const errMsg: ChannelMessage = {
              id: `msg-${randomUUID().slice(0, 8)}`,
              taskId,
              channelId: `ch-${taskId}`,
              authorId: 'system',
              authorName: 'Quest Daemon',
              kind: 'system',
              content,
              createdAt: Date.now(),
            };
            broadcast(store.appendMessage(errMsg));
          } finally {
            const finished = activeTaskRun.get(taskId);
            if (finished?.startupId === startupId) {
              activeTaskRun.delete(taskId);
              if (finished.dispatchWaiters) {
                finished.dispatchWaiters.add(taskId);
                handoff = { directoryKey, waiters: finished.dispatchWaiters };
              }
            }
          }
        }
      } finally {
        drainingTasks.delete(taskId);
        if (handoff && !serverClosed) handOffDirectory(handoff);
      }
    })();
  };

  // ============================================================================
  // M3.5.0 Trusted Caller Identity & Unified Operation Handlers (ADR 0007)
  // ============================================================================

  const extractBearer = (req: IncomingMessage): string => {
    const authHeader = req.headers.authorization ?? '';
    return authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  };

  const authenticateHumanBearer = (presented: string): CallerIdentity | null => {
    if (!presented) return null;
    // B1: Normal HTTP/WS endpoints ONLY accept revocable human sessions (with grantId).
    // Explicit pairingToken is strictly limited to POST /api/local-bootstrap/exchange.
    const activeSession = store.findActiveHumanSessionByToken(presented);
    if (activeSession) {
      return {
        kind: 'human',
        principalId: `human:${activeSession.id}`,
        displayName: '你',
        entry: 'web',
        grantId: activeSession.id,
        scope: { kind: 'quest' },
        isolationBoundary: 'controlled_tool',
      };
    }
    return null;
  };

  const authenticateAgentBearer = (
    presented: string,
    defaultEntry: CallerEntry = 'agent_api',
  ): { caller: CallerIdentity; toolGrant?: { taskId: string; roleId: string; sessionId: string } } | null => {
    if (!presented) return null;

    // 1. In-memory per-session agent tool token
    const toolGrant = toolTokens.get(presented);
    if (toolGrant) {
      if (toolGrant.handleRef && toolGrant.handleRef.isAlive && !toolGrant.handleRef.isAlive()) {
        revokeSpecificToolToken(presented, toolGrant.taskId, toolGrant.roleId);
        throw new HttpError(401, 'unauthorized_tool_token: 成员运行时句柄已退出，凭证已失效');
      }
      const task = store.getTask(toolGrant.taskId);
      if (!task) {
        throw new HttpError(404, 'task_not_found');
      }
      const memberRoles = getTaskMemberRoles(toolGrant.taskId);
      const callerRole = memberRoles.find((r) => r.id === toolGrant.roleId);
      if (!callerRole) {
        throw new HttpError(403, 'not_a_task_member: 当前成员已不在任务协作组中');
      }
      const activeSession = store
        .getTaskSessions(toolGrant.taskId)
        .find((s) => s.roleId === callerRole.id);
      if (!activeSession || activeSession.id !== toolGrant.sessionId) {
        throw new HttpError(401, 'unauthorized_tool_token: 会话凭证已过期或与当前成员会话不匹配');
      }
      return {
        caller: {
          kind: 'agent_session',
          principalId: `agent_session:${toolGrant.taskId}:${callerRole.id}:${toolGrant.sessionId}`,
          displayName: callerRole.name,
          entry: defaultEntry,
          scope: { kind: 'task', taskId: toolGrant.taskId },
          allowedOperations: [...toolGrant.allowedOperations],
          isolationBoundary: 'same_os_user_unisolated',
        },
        toolGrant: {
          taskId: toolGrant.taskId,
          roleId: callerRole.id,
          sessionId: toolGrant.sessionId,
        },
      };
    }

    // 2. Persisted revocable external agent grant (hashed in SQLite)
    const opGrant = store.findOperationGrantByToken(presented);
    if (opGrant) {
      if (opGrant.status === 'revoked') {
        throw new HttpError(401, 'grant_revoked: 授权已撤销');
      }
      if (opGrant.status === 'expired') {
        throw new HttpError(401, 'grant_expired: 授权已过期');
      }
      return {
        caller: {
          kind: 'external_agent',
          principalId: `external_agent:${opGrant.id}`,
          displayName: opGrant.label,
          entry: defaultEntry,
          grantId: opGrant.id,
          scope: {
            kind: opGrant.scopeKind,
            ...(opGrant.projectId ? { projectId: opGrant.projectId } : {}),
            ...(opGrant.taskId ? { taskId: opGrant.taskId } : {}),
          },
          allowedOperations: [...opGrant.allowedOperations],
          isolationBoundary: opGrant.isolationBoundary,
        },
      };
    }

    return null;
  };

  const authenticateAnyBearer = (
    presented: string,
    agentDefaultEntry: CallerEntry = 'agent_api',
  ): CallerIdentity | null => {
    const human = authenticateHumanBearer(presented);
    if (human) return human;
    const agent = authenticateAgentBearer(presented, agentDefaultEntry);
    return agent ? agent.caller : null;
  };

  const buildTaskContextPayload = (task: Task, callerRole?: AgentRole): ChannelToolContextResponse => {
    const memberRoles = getTaskMemberRoles(task.id);
    const taskSessions = store.getTaskSessions(task.id);
    const sessionByRole = new Map(taskSessions.map((s) => [s.roleId, s]));
    const participantByRole = new Map(
      task.participants.filter((p) => p.type === 'agent_role').map((p) => [p.id, p]),
    );
    const collab = normalizeTaskCollaboration(task.collaboration);
    const callerResp = callerRole
      ? sessionByRole.get(callerRole.id)?.responsibility?.trim() ||
        participantByRole.get(callerRole.id)?.responsibility?.trim() ||
        undefined
      : undefined;
    return {
      task: {
        id: task.id,
        code: task.code,
        title: task.title,
        description: task.description,
        status: task.status,
      },
      caller: callerRole
        ? {
            roleId: callerRole.id,
            roleName: callerRole.name,
            ...(callerResp ? { responsibility: callerResp } : {}),
          }
        : {
            roleId: 'human',
            roleName: '你',
          },
      members: memberRoles.map((r) => {
        const s = sessionByRole.get(r.id);
        const resp =
          s?.responsibility?.trim() ||
          participantByRole.get(r.id)?.responsibility?.trim() ||
          undefined;
        return {
          roleId: r.id,
          name: r.name,
          runtimeKind: r.runtimeKind,
          ...(resp ? { responsibility: resp } : {}),
          status: s?.status ?? 'idle',
        };
      }),
      steps: buildStepOwnerInfos(task),
      collaboration: collab,
      artifacts: task.artifacts.map((a) => ({
        id: a.id,
        kind: a.kind,
        label: a.label,
        ...(a.path ? { path: a.path } : {}),
        ...(a.url ? { url: a.url } : {}),
      })),
    };
  };

  const applyTaskStatusUpdate = (taskId: string, rawStatus: unknown): Task => {
    const validStatuses: TaskStatus[] = ['todo', 'in_progress', 'waiting_human', 'done'];
    if (typeof rawStatus !== 'string' || !validStatuses.includes(rawStatus as TaskStatus)) {
      throw new OperationError(400, 'invalid_task_status', `invalid_task_status: ${String(rawStatus)}`);
    }
    const updated = store.updateTaskStatus(taskId, rawStatus as TaskStatus);
    if (!updated) {
      throw new OperationError(404, 'task_not_found', 'task_not_found');
    }
    broadcast(updated.event);
    return updated.task;
  };

  const applyTaskStepsUpdate = (taskId: string, rawSteps: unknown): Task => {
    const task = store.getTask(taskId);
    if (!task) {
      throw new OperationError(404, 'task_not_found', 'task_not_found');
    }
    if (!Array.isArray(rawSteps)) {
      throw new OperationError(400, 'invalid_steps', 'steps must be an array');
    }
    const memberRoleIds = new Set(getTaskMemberRoles(taskId).map((r) => r.id));
    const existingById = new Map(task.steps.map((s) => [s.id, s]));
    const now = Date.now();
    const nextSteps: TaskStep[] = [];
    const seenStepIds = new Set<string>();
    for (const item of rawSteps as UpdateTaskStepsInput['steps']) {
      const title = typeof item?.title === 'string' ? item.title.trim() : '';
      if (!title) {
        throw new OperationError(400, 'invalid_step_title', 'step title is required');
      }
      const status = item.status ?? 'pending';
      if (!['pending', 'in_progress', 'done', 'blocked'].includes(status)) {
        throw new OperationError(400, 'invalid_step_status', `invalid_step_status: ${String(status)}`);
      }
      const ownerRoleId =
        typeof item.ownerRoleId === 'string' && item.ownerRoleId.trim()
          ? item.ownerRoleId.trim()
          : undefined;
      if (ownerRoleId && !memberRoleIds.has(ownerRoleId)) {
        throw new OperationError(
          400,
          'role_not_in_task',
          `role_not_in_task: 步骤负责人 ${ownerRoleId} 不是当前任务成员`,
        );
      }
      const collaboratorRoleIds: string[] = [];
      if (Array.isArray(item.collaboratorRoleIds)) {
        for (const cId of item.collaboratorRoleIds) {
          if (typeof cId !== 'string' || !cId.trim()) continue;
          const trimmed = cId.trim();
          if (!memberRoleIds.has(trimmed)) {
            throw new OperationError(
              400,
              'role_not_in_task',
              `role_not_in_task: 步骤协作者 ${trimmed} 不是当前任务成员`,
            );
          }
          if (trimmed !== ownerRoleId && !collaboratorRoleIds.includes(trimmed)) {
            collaboratorRoleIds.push(trimmed);
          }
        }
      }
      const candidateId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';
      const stepId =
        candidateId && !seenStepIds.has(candidateId)
          ? candidateId
          : `step-${randomUUID().slice(0, 6)}`;
      seenStepIds.add(stepId);
      const prev = existingById.get(stepId);
      nextSteps.push({
        id: stepId,
        title,
        status,
        ...(ownerRoleId ? { ownerRoleId } : {}),
        ...(collaboratorRoleIds.length > 0 ? { collaboratorRoleIds } : {}),
        updatedAt:
          prev && prev.title === title && prev.status === status && prev.ownerRoleId === ownerRoleId
            ? prev.updatedAt
            : now,
      });
    }
    task.steps = nextSteps;
    broadcast(store.upsertTask(task));
    return task;
  };

  const applyCreateTask = (input: Omit<CreateTaskInput, 'clientMsgId'>, emit = broadcast): Task => {
    if (!input.title?.trim()) {
      throw new OperationError(400, 'invalid_arguments', 'title is required');
    }
    let resolvedProjectId: string | undefined;
    let resolvedCwd = input.cwd?.trim() || undefined;
    if (typeof input.projectId === 'string' && input.projectId.trim()) {
      const proj = store.getProject(input.projectId.trim());
      if (!proj) {
        throw new OperationError(404, 'project_not_found', 'project_not_found: 指定的项目不存在');
      }
      resolvedProjectId = proj.id;
      if (!resolvedCwd) {
        resolvedCwd = proj.rootPath;
      }
    }
    const { resolvedMembers, participants } = resolveTaskMembersAndParticipants(
      input,
      pickDefaultFallbackRoleId(),
    );
    const memberProfiles = snapshotProfilesForRoles(resolvedMembers.map((m) => m.role));
    const { task, event } = store.createTask({
      ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      tags: input.tags ?? [],
      title: input.title.trim(),
      description: input.description?.trim() ?? '',
      cwd: resolvedCwd,
      participants,
      ...(memberProfiles.length > 0 ? { memberProfiles } : {}),
    });
    emit(event);

    for (const { role, member } of resolvedMembers) {
      const session: AgentSession = {
        id: `sess-${randomUUID().slice(0, 8)}`,
        taskId: task.id,
        roleId: role.id,
        roleName: role.name,
        runtimeKind: role.runtimeKind,
        ...(member.model ? { model: member.model } : {}),
        ...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {}),
        ...(member.responsibility ? { responsibility: member.responsibility } : {}),
        status: 'idle',
        updatedAt: Date.now(),
      };
      emit(store.upsertSession(session));
    }
    return task;
  };

  // Register unified operation handlers shared by Human GUI/Client and Agent entries
  operationEngine.registerHandler('project.list', () => {
    return store.getProjects();
  });

  operationEngine.registerHandler('project.read', ({ targetId }) => {
    const project = targetId ? store.getProject(targetId) : undefined;
    if (!project) throw new OperationError(404, 'project_not_found', 'project_not_found');
    return project;
  });

  operationEngine.registerHandler('project.bind', async ({ caller, params }) => {
    const rawPath = typeof params.rootPath === 'string' ? params.rootPath : '';
    const normalizedPath = normalizeProjectPath(rawPath);
    const name = normalizeProjectName(
      typeof params.name === 'string' ? params.name : undefined,
      normalizedPath,
    );
    const inspected = await inspectBindDirectory(normalizedPath);
    const duplicate = store
      .getProjects()
      .find((p) => canonicalPathKey(p.rootPath) === inspected.canonicalKey);
    if (duplicate) {
      throw new OperationError(
        409,
        'project_path_already_bound',
        `该目录已绑定为项目「${duplicate.name}」，请直接使用现有项目或选择其他目录。`,
      );
    }
    let githubMergePolicy: Project['githubMergePolicy'];
    if (params.githubMergePolicy !== undefined) {
      if (caller.kind !== 'human') {
        throw new OperationError(403, 'human_only_operation', '仅人类会话可配置项目 GitHub 合入身份策略。');
      }
      githubMergePolicy = normalizeProjectGitHubMergePolicy(params.githubMergePolicy, {
        isGitRepo: inspected.isGitRepo,
        remoteUrl: inspected.remoteUrl,
        hasProfile: (id) => Boolean(store.getProfile(id)),
      });
    } else if (caller.kind === 'human') {
      githubMergePolicy = resolveDefaultProjectGitHubMergePolicy(inspected.remoteUrl, {
        isGitRepo: inspected.isGitRepo,
        isolatedHumanMergeReady: Boolean(opts.githubHumanMergeDefaultReady),
      });
    }
    const { project, event } = store.createProject({
      name,
      rootPath: inspected.rootPath,
      isGitRepo: inspected.isGitRepo,
      ...(inspected.remoteUrl ? { remoteUrl: inspected.remoteUrl } : {}),
      ...(githubMergePolicy ? { githubMergePolicy } : {}),
    });
    broadcast(event);
    return project;
  });

  operationEngine.registerHandler('project.clone', async ({ caller, params }) => {
    const rawUrl = typeof params.remoteUrl === 'string' ? params.remoteUrl : '';
    const rawTarget = typeof params.targetPath === 'string' ? params.targetPath : '';
    const normalizedTarget = normalizeProjectPath(rawTarget);
    // Validate project name, clone URL, caller privilege, and merge policy BEFORE any Git or filesystem side effects.
    const name = normalizeProjectName(
      typeof params.name === 'string' ? params.name : undefined,
      normalizedTarget,
    );
    const { sanitizedUrl } = validateCloneUrl(rawUrl);
    let prevalidatedMergePolicy: Project['githubMergePolicy'];
    if (params.githubMergePolicy !== undefined) {
      if (caller.kind !== 'human') {
        throw new OperationError(403, 'human_only_operation', '仅人类会话可配置项目 GitHub 合入身份策略。');
      }
      prevalidatedMergePolicy = normalizeProjectGitHubMergePolicy(params.githubMergePolicy, {
        isGitRepo: true,
        remoteUrl: sanitizedUrl,
        hasProfile: (id) => Boolean(store.getProfile(id)),
      });
    }
    const targetCanonical = canonicalPathKey(normalizedTarget);
    const duplicate = store
      .getProjects()
      .find((p) => canonicalPathKey(p.rootPath) === targetCanonical);
    if (duplicate) {
      throw new OperationError(
        409,
        'project_path_already_bound',
        `目标目录已绑定为项目「${duplicate.name}」，未修改原文件，请更换保存位置。`,
      );
    }
    const cloned = await cloneGitRepository({
      remoteUrl: rawUrl,
      targetPath: normalizedTarget,
      gitRunner: opts.gitCloneRunner,
    });
    const githubMergePolicy =
      prevalidatedMergePolicy !== undefined
        ? prevalidatedMergePolicy
        : caller.kind === 'human'
          ? resolveDefaultProjectGitHubMergePolicy(cloned.remoteUrl, {
              isGitRepo: cloned.isGitRepo,
              isolatedHumanMergeReady: Boolean(opts.githubHumanMergeDefaultReady),
            })
          : undefined;
    const { project, event } = store.createProject({
      name,
      rootPath: cloned.rootPath,
      isGitRepo: cloned.isGitRepo,
      ...(cloned.remoteUrl ? { remoteUrl: cloned.remoteUrl } : {}),
      ...(githubMergePolicy ? { githubMergePolicy } : {}),
    });
    broadcast(event);
    return project;
  });

  operationEngine.registerHandler('project.rename', ({ targetId, params }) => {
    if (!targetId) throw new OperationError(400, 'target_project_required', 'targetId is required');
    const name = normalizeProjectName(typeof params.name === 'string' ? params.name : undefined);
    const updated = store.renameProject(targetId, name);
    if (!updated) throw new OperationError(404, 'project_not_found', 'project_not_found');
    broadcast(updated.event);
    return updated.project;
  });

  operationEngine.registerHandler('project.update_merge_policy', ({ targetId, params }) => {
    if (!targetId) throw new OperationError(400, 'target_project_required', 'targetId is required');
    const project = store.getProject(targetId);
    if (!project) throw new OperationError(404, 'project_not_found', 'project_not_found');
    const policy = normalizeProjectGitHubMergePolicy(params.githubMergePolicy, {
      isGitRepo: project.isGitRepo,
      remoteUrl: project.remoteUrl,
      hasProfile: (id) => Boolean(store.getProfile(id)),
    });
    const updated = store.updateProjectMergePolicy(targetId, policy);
    if (!updated) throw new OperationError(404, 'project_not_found', 'project_not_found');
    if (updated.event) broadcast(updated.event);
    return updated.project;
  });

  operationEngine.registerHandler('project.remove', ({ targetId }) => {
    if (!targetId) throw new OperationError(400, 'target_project_required', 'targetId is required');
    const removed = store.removeProject(targetId);
    if (!removed) throw new OperationError(404, 'project_not_found', 'project_not_found');
    for (const ev of removed.events) {
      broadcast(ev);
    }
    return {
      removed: removed.removed,
      projectId: removed.projectId,
      detachedTaskIds: removed.detachedTaskIds,
    };
  });

  operationEngine.registerHandler('task.assign_project', ({ targetId, params }) => {
    if (!targetId) throw new OperationError(400, 'target_task_required', 'targetId is required');
    const task = store.getTask(targetId);
    if (!task) throw new OperationError(404, 'task_not_found', 'task_not_found');
    let nextProjectId: string | null = null;
    let projectRootPath: string | undefined;
    if (params.projectId !== null && params.projectId !== undefined && params.projectId !== '') {
      if (typeof params.projectId !== 'string') {
        throw new OperationError(400, 'invalid_arguments', 'projectId must be a string or null');
      }
      const trimmed = params.projectId.trim();
      const proj = store.getProject(trimmed);
      if (!proj) {
        throw new OperationError(404, 'project_not_found', 'project_not_found: 指定的项目不存在');
      }
      nextProjectId = proj.id;
      projectRootPath = proj.rootPath;
    }
    const updated = store.assignTaskProject(targetId, nextProjectId, projectRootPath);
    if (!updated) throw new OperationError(404, 'task_not_found', 'task_not_found');
    broadcast(updated.event);
    return updated.task;
  });

  operationEngine.registerHandler('task.list', ({ caller, params }) => {
    let tasks = store.getTasks();

    // Enforce authorized scope filtering so list results never leak out-of-scope tasks.
    if (caller.kind !== 'human') {
      if (caller.scope.kind === 'task') {
        tasks = tasks.filter((t) => t.id === caller.scope.taskId);
      } else if (caller.scope.kind === 'project') {
        tasks = tasks.filter((t) => t.projectId === caller.scope.projectId);
      }
    }

    if (params.projectId !== undefined) {
      if (params.projectId === null) {
        tasks = tasks.filter((t) => !t.projectId);
      } else if (typeof params.projectId === 'string') {
        const pid = params.projectId.trim();
        if (pid) tasks = tasks.filter((t) => t.projectId === pid);
      } else {
        throw new OperationError(400, 'invalid_arguments', 'projectId must be a string or null');
      }
    }

    if (params.status !== undefined) {
      const allowedStatuses: TaskStatus[] = ['todo', 'in_progress', 'waiting_human', 'done'];
      if (typeof params.status !== 'string' || !allowedStatuses.includes(params.status as TaskStatus)) {
        throw new OperationError(400, 'invalid_arguments', 'invalid task status filter');
      }
      tasks = tasks.filter((t) => t.status === params.status);
    }

    if (params.tag !== undefined) {
      if (typeof params.tag !== 'string') {
        throw new OperationError(400, 'invalid_arguments', 'tag must be a string');
      }
      const tagFilter = params.tag.trim().toLowerCase();
      if (tagFilter) {
        tasks = tasks.filter((t) => t.tags.some((tag) => tag.toLowerCase() === tagFilter));
      }
    }

    if (params.query !== undefined) {
      if (typeof params.query !== 'string') {
        throw new OperationError(400, 'invalid_arguments', 'query must be a string');
      }
      const q = params.query.trim().toLowerCase();
      if (q) {
        tasks = tasks.filter(
          (t) =>
            t.code.toLowerCase().includes(q) ||
            t.title.toLowerCase().includes(q) ||
            t.description.toLowerCase().includes(q),
        );
      }
    }

    return tasks;
  });

  operationEngine.registerHandler('task.read_context', ({ caller, targetId }) => {
    const task = targetId ? store.getTask(targetId) : undefined;
    if (!task) throw new OperationError(404, 'task_not_found', 'task_not_found');
    let callerRole: AgentRole | undefined;
    if (caller.kind === 'agent_session') {
      const parts = caller.principalId.split(':');
      callerRole = parts[2] ? resolveTaskMemberRole(task, parts[2]) : undefined;
    }
    return buildTaskContextPayload(task, callerRole);
  });

  operationEngine.registerHandler('task.read_steps', ({ targetId, params }) => {
    const task = targetId ? store.getTask(targetId) : undefined;
    if (!task) throw new OperationError(404, 'task_not_found', 'task_not_found');
    const stepIdFilter = typeof params.stepId === 'string' ? params.stepId.trim() : '';
    const queryFilter = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
    let steps = buildStepOwnerInfos(task);
    if (stepIdFilter) steps = steps.filter((s) => s.stepId === stepIdFilter);
    if (queryFilter) steps = steps.filter((s) => s.title.toLowerCase().includes(queryFilter));
    const hasUnassigned = steps.some((s) => s.needsHumanHandling);
    const guidance =
      steps.length === 0
        ? '当前任务未找到匹配步骤，请提示人工处理'
        : hasUnassigned
          ? '存在未指定负责人的步骤，请提示人工处理'
          : undefined;
    return {
      taskId: task.id,
      steps,
      hasUnassigned,
      ...(guidance ? { guidance } : {}),
    };
  });

  operationEngine.registerHandler('task.update_status', ({ targetId, params }) => {
    if (!targetId) throw new OperationError(400, 'target_task_required', 'targetId is required');
    return applyTaskStatusUpdate(targetId, params.status);
  });

  operationEngine.registerHandler('task.update_steps', ({ targetId, params }) => {
    if (!targetId) throw new OperationError(400, 'target_task_required', 'targetId is required');
    return applyTaskStepsUpdate(targetId, params.steps);
  });

  const dispatchService = new AssistantDispatchService({
    store, engine: operationEngine, broadcast, now, validateMembers,
    createTask: applyCreateTask,
    drain: drainTaskQueue,
    directoryBusy: (path, exceptTaskId) => store.getTasks().some(task =>
      task.id !== exceptTaskId && hasActiveOrStartingSession(task.id) &&
      (activeTaskRun.get(task.id)?.directoryKey ?? canonicalPathKey(resolveTaskRoot(task.id)!)) === canonicalPathKey(path)),
    detectGitRepo: detectGitRepository,
    resolveGitRepoRoot,
    resolveWorktreeTarget: async ({ worktreeKey, title, repoPath }) => {
      try {
        const base = await inspectGitWorktreeBase(repoPath);
        const target = await resolveWorktreeCreateTarget({
          taskId: worktreeKey,
          code: worktreeKey,
          title,
          repoPath: base.repoRoot,
          baseRef: base.baseCommit,
          worktreesRoot: opts.worktreesRoot,
        });
        return {
          repoRoot: base.repoRoot,
          wtPath: target.wtPath,
          branch: target.branch,
          baseRef: base.baseRef,
          baseCommit: base.baseCommit,
        };
      } catch (err) {
        if (err instanceof WorktreeError) {
          throw new OperationError(
            err.code === 'worktree_invalid_ref' ? 400 : 422,
            err.code,
            err.message,
          );
        }
        throw err;
      }
    },
    createWorktree: async ({ worktreeKey, title, repoPath, branch, baseRef }) => {
      const lockKey = `dispatch-wt:${worktreeKey}`;
      if (pendingWorktreeOps.has(lockKey)) {
        throw new OperationError(
          409,
          'worktree_operation_in_progress',
          'worktree_operation_in_progress: 当前委派正在创建独立 Worktree，请稍候完成后再操作。',
        );
      }
      pendingWorktreeOps.add(lockKey);
      try {
        const gitInfo = await detectGitRepository(repoPath);
        if (!gitInfo.isGitRepo) {
          throw new OperationError(
            400,
            'not_a_git_repository',
            'not_a_git_repository: 当前目录不是 Git 仓库，无法创建独立 Worktree。',
          );
        }
        if (hasSetupScriptInDir(repoPath)) {
          throw new OperationError(
            403,
            'worktree_setup_script_requires_human',
            'worktree_setup_script_requires_human: 仓库包含初始化脚本（.quest/setup.sh），委派不会自动执行未经审批的脚本；请由人类核查脚本后通过人类入口创建 Worktree。',
          );
        }
        const createWorktreeFn = opts.createWorktree ?? createTaskWorktree;
        let createdWt: { worktree: NonNullable<Task['worktree']>; setupRan: boolean };
        try {
          createdWt = await createWorktreeFn({
            taskId: worktreeKey,
            code: worktreeKey,
            title,
            repoPath,
            branch,
            baseRef,
            worktreesRoot: opts.worktreesRoot,
            setupScriptPolicy: 'reject',
            createPolicy: 'strict_new',
          });
        } catch (err) {
          if (err instanceof WorktreeError && err.code === 'worktree_setup_script_requires_human') {
            throw new OperationError(403, err.code, err.message);
          }
          if (err instanceof WorktreeError && err.code === 'worktree_invalid_ref') {
            throw new OperationError(400, err.code, err.message);
          }
          const safe = formatSafeWorktreeError(err, 'create');
          throw new OperationError(422, safe.code, safe.message);
        }
        return {
          worktree: {
            ...createdWt.worktree,
            instanceId: createdWt.worktree.instanceId ?? `wt-${randomUUID().slice(0, 12)}`,
          },
          setupRan: createdWt.setupRan,
        };
      } finally {
        pendingWorktreeOps.delete(lockKey);
      }
    },
    inspectWorktreeState: inspectWorktreeRuntimeState,
  });

  operationEngine.registerHandler('task.create', ({ caller, params, idempotencyKey }) => {
    if (isAssistantDispatchCaller(caller)) {
      return dispatchService.create(idempotencyKey!);
    }
    return applyCreateTask(params as Omit<CreateTaskInput, 'clientMsgId'>);
  });

  const getWorktreeInstanceKey = (wt: NonNullable<Task['worktree']>): string =>
    wt.instanceId ??
    `legacy:${canonicalPathKey(wt.repoPath)}:${canonicalPathKey(wt.path)}:${wt.branch}`;

  const resolveWorktreeArchiveBinding = (task: Task) => {
    if (!task.worktree) {
      throw new OperationError(404, 'worktree_not_found', 'worktree_not_found');
    }
    if (task.worktree.archived) {
      throw new OperationError(
        409,
        'worktree_already_archived',
        'worktree_already_archived: 当前 Worktree 已归档，无法继续使用该归档申请。',
      );
    }
    const worktreeInstanceId = getWorktreeInstanceKey(task.worktree);
    return {
      binding: {
        kind: 'worktree.archive',
        taskId: task.id,
        worktreeInstanceId,
        worktreePath: canonicalPathKey(task.worktree.path),
        branch: task.worktree.branch,
        repoPath: canonicalPathKey(task.worktree.repoPath),
      },
      summary: {
        taskId: task.id,
        taskCode: task.code,
        worktreeInstanceId,
        worktreePath: task.worktree.path,
        branch: task.worktree.branch,
        repoPath: task.worktree.repoPath,
      },
      mismatchCode: 'worktree_instance_mismatch',
      mismatchMessage:
        'worktree_instance_mismatch: 目标 Worktree 实例已变化（可能已归档或重建），原批准已失效且未触碰当前工作树，请重新申请审批。',
    };
  };

  const resolveWorktreeCreateBinding = async (
    caller: CallerIdentity,
    task: Task,
    params: Record<string, unknown>,
  ) => {
    if (params.repoPath !== undefined && typeof params.repoPath !== 'string') {
      throw new OperationError(400, 'invalid_arguments', 'repoPath must be a string');
    }
    if (params.branch !== undefined && typeof params.branch !== 'string') {
      throw new OperationError(400, 'invalid_arguments', 'branch must be a string');
    }
    if (params.baseRef !== undefined && typeof params.baseRef !== 'string') {
      throw new OperationError(400, 'invalid_arguments', 'baseRef must be a string');
    }

    const rawRepoPath = typeof params.repoPath === 'string' ? params.repoPath.trim() : '';
    let branch: string | undefined;
    let baseRef: string | undefined;
    try {
      branch =
        typeof params.branch === 'string' && params.branch.trim()
          ? validateGitRefInput(params.branch, 'branch')
          : undefined;
      baseRef =
        typeof params.baseRef === 'string' && params.baseRef.trim()
          ? validateGitRefInput(params.baseRef, 'baseRef')
          : undefined;
    } catch (err) {
      if (err instanceof WorktreeError) {
        throw new OperationError(400, err.code, err.message);
      }
      throw err;
    }

    const baseCwd = resolveTaskBaseCwd(task);
    if (caller.kind !== 'human' && rawRepoPath) {
      const normalizedOverride = normalizeProjectPath(rawRepoPath);
      if (canonicalPathKey(normalizedOverride) !== canonicalPathKey(baseCwd)) {
        throw new OperationError(
          403,
          'worktree_repo_override_denied',
          'worktree_repo_override_denied: Agent 不允许指定或覆盖任务源目录，请由人类在任务设置或工作树入口手动指定仓库目录。',
        );
      }
    }

    const repoPath = caller.kind === 'human' && rawRepoPath ? rawRepoPath : baseCwd;
    const gitInfo = await detectGitRepository(repoPath);
    if (!gitInfo.isGitRepo) {
      throw new OperationError(
        400,
        'not_a_git_repository',
        'not_a_git_repository: 当前目录不是 Git 仓库，无法创建独立 Worktree。',
      );
    }

    let target: Awaited<ReturnType<typeof resolveWorktreeCreateTarget>>;
    try {
      target = await resolveWorktreeCreateTarget({
        taskId: task.id,
        code: task.code,
        title: task.title,
        repoPath,
        branch,
        baseRef,
        worktreesRoot: opts.worktreesRoot,
      });
    } catch (err) {
      if (err instanceof WorktreeError) {
        throw new OperationError(
          err.code === 'worktree_invalid_ref' ? 400 : 422,
          err.code,
          err.message,
        );
      }
      throw err;
    }

    return {
      binding: {
        kind: 'worktree.create',
        taskId: task.id,
        projectId: task.projectId ?? null,
        baseCwd: canonicalPathKey(baseCwd),
        repoRoot: canonicalPathKey(target.repoRoot),
        targetPath: canonicalPathKey(target.wtPath),
        branch: target.branch,
        baseRef: target.baseRef ?? null,
      },
      summary: {
        taskId: task.id,
        taskCode: task.code,
        ...(task.projectId ? { projectId: task.projectId } : {}),
        repoPath: target.repoRoot,
        targetPath: target.wtPath,
        branch: target.branch,
        ...(target.baseRef ? { baseRef: target.baseRef } : {}),
      },
      mismatchCode: 'worktree_target_drifted',
      mismatchMessage:
        'worktree_target_drifted: 任务源目录或 Worktree 目标已发生变化，原批准已失效且未创建工作树，请重新申请审批。',
    };
  };

  operationEngine.registerHandler('worktree.read', async ({ targetId }): Promise<TaskWorktreeInfo> => {
    if (!targetId) throw new OperationError(400, 'target_task_required', 'targetId is required');
    const task = store.getTask(targetId);
    if (!task) throw new OperationError(404, 'task_not_found', 'task_not_found');
    const baseCwd = resolveTaskBaseCwd(task);
    const effectiveCwd = resolveTaskRoot(task.id) ?? baseCwd;
    const gitInfo = await detectGitRepository(baseCwd);
    const activeWt = task.worktree && !task.worktree.archived ? task.worktree : null;
    const hasSetupScript = hasSetupScriptInDir(activeWt?.path ?? baseCwd);
    let dirty: boolean | undefined;
    let dirtyFiles: string[] | undefined;
    let ignoredCount: number | undefined;
    if (activeWt && fs.existsSync(activeWt.path)) {
      const state = await inspectWorktreeDirtyState(activeWt.path);
      if (state.verified) {
        dirty = state.dirty;
        if (state.files.length > 0) {
          dirtyFiles = state.files.slice(0, 20);
        }
        if (state.ignoredCount > 0) {
          ignoredCount = state.ignoredCount;
        }
      }
    }
    return {
      taskId: task.id,
      code: task.code,
      ...(task.projectId ? { projectId: task.projectId } : {}),
      baseCwd,
      effectiveCwd,
      isGitRepo: gitInfo.isGitRepo,
      worktree: task.worktree ?? null,
      worktreeRequired: Boolean(task.worktreeRequired),
      ...(task.worktreeError ? { worktreeError: task.worktreeError } : {}),
      hasSetupScript,
      ...(dirty !== undefined ? { dirty } : {}),
      ...(dirtyFiles ? { dirtyFiles } : {}),
      ...(ignoredCount !== undefined ? { ignoredCount } : {}),
    };
  });

  operationEngine.registerHandler(
    'worktree.create',
    async ({ caller, targetId, params, approvedBinding }): Promise<Task> => {
      if (!targetId) throw new OperationError(400, 'target_task_required', 'targetId is required');
      const taskId = targetId;
      const initialTask = store.getTask(taskId);
      if (!initialTask) {
        throw new OperationError(404, 'task_not_found', 'task_not_found');
      }

      if (params.repoPath !== undefined && typeof params.repoPath !== 'string') {
        throw new OperationError(400, 'invalid_arguments', 'repoPath must be a string');
      }
      if (params.branch !== undefined && typeof params.branch !== 'string') {
        throw new OperationError(400, 'invalid_arguments', 'branch must be a string');
      }
      if (params.baseRef !== undefined && typeof params.baseRef !== 'string') {
        throw new OperationError(400, 'invalid_arguments', 'baseRef must be a string');
      }

      const rawRepoPath = typeof params.repoPath === 'string' ? params.repoPath.trim() : '';
      let branch: string | undefined;
      let baseRef: string | undefined;
      try {
        branch =
          typeof params.branch === 'string' && params.branch.trim()
            ? validateGitRefInput(params.branch, 'branch')
            : undefined;
        baseRef =
          typeof params.baseRef === 'string' && params.baseRef.trim()
            ? validateGitRefInput(params.baseRef, 'baseRef')
            : undefined;
      } catch (err) {
        if (err instanceof WorktreeError) {
          throw new OperationError(400, err.code, err.message);
        }
        throw err;
      }

      // Agents may never override the task's bound source directory with an arbitrary repoPath.
      if (caller.kind !== 'human' && rawRepoPath) {
        const normalizedOverride = normalizeProjectPath(rawRepoPath);
        const baseCwd = resolveTaskBaseCwd(initialTask);
        if (canonicalPathKey(normalizedOverride) !== canonicalPathKey(baseCwd)) {
          throw new OperationError(
            403,
            'worktree_repo_override_denied',
            'worktree_repo_override_denied: Agent 不允许指定或覆盖任务源目录，请由人类在任务设置或工作树入口手动指定仓库目录。',
          );
        }
      }

      if (initialTask.worktree && !initialTask.worktree.archived) {
        throw new OperationError(
          409,
          'worktree_already_exists',
          'worktree_already_exists: 当前任务已存在未归档的 Worktree，请先归档后再重建或直接使用现有工作树。',
        );
      }

      if (pendingWorktreeOps.has(taskId)) {
        throw new OperationError(
          409,
          'worktree_operation_in_progress',
          'worktree_operation_in_progress: 当前任务正在创建或归档 Worktree，请稍候完成后再操作。',
        );
      }
      if (hasActiveOrStartingSession(taskId)) {
        throw new OperationError(
          409,
          'worktree_change_blocked_by_active_run',
          'worktree_change_blocked_by_active_run: 任务当前有正在启动或运行的 Agent 会话，请先等待结束或中断后再创建 Worktree，避免目录切换导致写入错位。',
        );
      }

      pendingWorktreeOps.add(taskId);
      try {
        const taskBeforeWt = store.getTask(taskId);
        if (!taskBeforeWt) {
          throw new OperationError(404, 'task_not_found', 'task_not_found');
        }
        if (taskBeforeWt.worktree && !taskBeforeWt.worktree.archived) {
          throw new OperationError(
            409,
            'worktree_already_exists',
            'worktree_already_exists: 当前任务已存在未归档的 Worktree，请先归档后再重建或直接使用现有工作树。',
          );
        }
        // Re-verify approved source directory & target binding INSIDE the per-task lock.
        if (approvedBinding) {
          const live = await resolveWorktreeCreateBinding(caller, taskBeforeWt, params);
          if (canonicalizeForHash(live.binding) !== canonicalizeForHash(approvedBinding)) {
            throw new OperationError(409, live.mismatchCode, live.mismatchMessage);
          }
        }
        const repoPath =
          caller.kind === 'human' && rawRepoPath ? rawRepoPath : resolveTaskBaseCwd(taskBeforeWt);
        const gitInfo = await detectGitRepository(repoPath);
        if (!gitInfo.isGitRepo) {
          throw new OperationError(
            400,
            'not_a_git_repository',
            'not_a_git_repository: 当前目录不是 Git 仓库，无法创建独立 Worktree。',
          );
        }
        // Defense-in-depth: refuse unapproved .quest/setup.sh for Agent callers before invoking createWorktreeFn.
        if (caller.kind !== 'human' && hasSetupScriptInDir(repoPath)) {
          throw new OperationError(
            403,
            'worktree_setup_script_requires_human',
            'worktree_setup_script_requires_human: 仓库包含初始化脚本（.quest/setup.sh），Agent 入口不会自动执行未经审批的脚本；请由人类核查脚本后通过人类入口创建 Worktree。',
          );
        }

        const createWorktreeFn = opts.createWorktree ?? createTaskWorktree;
        let createdWt: { worktree: Task['worktree']; setupRan: boolean };
        try {
          createdWt = await createWorktreeFn({
            taskId: taskBeforeWt.id,
            code: taskBeforeWt.code,
            title: taskBeforeWt.title,
            repoPath,
            branch,
            baseRef,
            worktreesRoot: opts.worktreesRoot,
            setupScriptPolicy: caller.kind === 'human' ? 'run' : 'reject',
          });
        } catch (err) {
          if (err instanceof WorktreeError && err.code === 'worktree_setup_script_requires_human') {
            throw new OperationError(403, err.code, err.message);
          }
          if (err instanceof WorktreeError && err.code === 'worktree_invalid_ref') {
            throw new OperationError(400, err.code, err.message);
          }
          const safe = formatSafeWorktreeError(err, 'create');
          const latestFailed = store.getTask(taskId);
          if (latestFailed && latestFailed.worktreeRequired) {
            latestFailed.worktreeError = safe.message;
            broadcast(store.upsertTask(latestFailed));
          }
          throw new OperationError(422, safe.code, safe.message);
        }
        const { worktree: rawWorktree, setupRan } = createdWt;
        const worktree = rawWorktree
          ? {
              ...rawWorktree,
              instanceId: rawWorktree.instanceId ?? `wt-${randomUUID().slice(0, 12)}`,
            }
          : undefined;
        // Re-read latest task from SQLite to avoid overwriting concurrent updates (status, steps, projectId)
        const latestTask = store.getTask(taskId);
        if (!latestTask) {
          throw new OperationError(404, 'task_not_found', 'task_not_found');
        }
        latestTask.worktree = worktree;
        delete latestTask.worktreeError;
        broadcast(store.upsertTask(latestTask));
        const evictedCount = evictMismatchedIdleHandles(taskId, worktree!.path);

        const noteMsg: ChannelMessage = {
          id: `msg-${randomUUID().slice(0, 8)}`,
          taskId: latestTask.id,
          channelId: `ch-${latestTask.id}`,
          authorId: 'system',
          authorName: 'Quest Daemon',
          kind: 'process',
          content: `已创建 Worktree (${worktree!.branch})${setupRan ? ' 并执行了 .quest/setup.sh' : ''}${evictedCount > 0 ? '；已重置旧目录空闲会话句柄，下一轮将在 Worktree 目录运行' : ''}`,
          processSummary: `已创建 Worktree (${worktree!.branch})${setupRan ? ' 并执行了 .quest/setup.sh' : ''}`,
          createdAt: Date.now(),
        };
        broadcast(store.appendMessage(noteMsg));
        return latestTask;
      } finally {
        pendingWorktreeOps.delete(taskId);
        drainTaskQueue(taskId);
      }
    },
    {
      resolveApprovalBinding: async ({ caller, targetId, params }) => {
        if (!targetId) throw new OperationError(400, 'target_task_required', 'targetId is required');
        const task = store.getTask(targetId);
        if (!task) throw new OperationError(404, 'task_not_found', 'task_not_found');
        if (task.worktree && !task.worktree.archived) {
          throw new OperationError(
            409,
            'worktree_already_exists',
            'worktree_already_exists: 当前任务已存在未归档的 Worktree，请先归档后再重建或直接使用现有工作树。',
          );
        }
        return resolveWorktreeCreateBinding(caller, task, params);
      },
    },
  );

  operationEngine.registerHandler(
    'worktree.archive',
    async ({ caller, targetId, params, approvedBinding }): Promise<Task> => {
      if (!targetId) throw new OperationError(400, 'target_task_required', 'targetId is required');
      const taskId = targetId;
      const initialTask = store.getTask(taskId);
      if (!initialTask || !initialTask.worktree) {
        throw new OperationError(404, 'worktree_not_found', 'worktree_not_found');
      }

      if (caller.kind !== 'human' && params.force === true) {
        throw new OperationError(
          403,
          'worktree_force_archive_denied',
          'worktree_force_archive_denied: Agent 不允许强制归档 Worktree；若存在未提交或被忽略的文件，请先清理或由人类确认后处理。',
        );
      }

      if (pendingWorktreeOps.has(taskId)) {
        throw new OperationError(
          409,
          'worktree_operation_in_progress',
          'worktree_operation_in_progress: 当前任务正在创建或归档 Worktree，请稍候完成后再操作。',
        );
      }
      if (hasActiveOrStartingSession(taskId)) {
        throw new OperationError(
          409,
          'worktree_change_blocked_by_active_run',
          'worktree_change_blocked_by_active_run: 任务当前有正在启动或运行的 Agent 会话，请先等待结束或中断后再归档 Worktree，避免目录切换导致写入错位。',
        );
      }

      pendingWorktreeOps.add(taskId);
      try {
        const taskBeforeArchive = store.getTask(taskId);
        if (!taskBeforeArchive || !taskBeforeArchive.worktree) {
          throw new OperationError(404, 'worktree_not_found', 'worktree_not_found');
        }

        // Re-verify bound Worktree instance identity INSIDE the per-task lock before touching disk.
        if (approvedBinding) {
          const live = resolveWorktreeArchiveBinding(taskBeforeArchive);
          if (canonicalizeForHash(live.binding) !== canonicalizeForHash(approvedBinding)) {
            throw new OperationError(409, live.mismatchCode, live.mismatchMessage);
          }
        }

        const forceArchive = caller.kind === 'human' ? params.force !== false : false;
        if (!forceArchive) {
          try {
            await assertSafeAgentWorktreeArchive(taskBeforeArchive.worktree);
          } catch (err) {
            if (err instanceof WorktreeError) {
              throw new OperationError(409, err.code, err.message);
            }
            throw err;
          }
        }

        const archiveWorktreeFn = opts.archiveWorktree ?? archiveTaskWorktree;
        let archivedWt: Task['worktree'];
        try {
          archivedWt = forceArchive
            ? await archiveWorktreeFn(taskBeforeArchive.worktree)
            : await archiveWorktreeFn(taskBeforeArchive.worktree, { force: false });
        } catch (err) {
          if (
            err instanceof WorktreeError &&
            (err.code === 'worktree_dirty_requires_human' ||
              err.code === 'worktree_archive_unverified_state')
          ) {
            throw new OperationError(409, err.code, err.message);
          }
          const safe = formatSafeWorktreeError(err, 'archive');
          throw new OperationError(422, safe.code, safe.message);
        }

        // Re-read latest task from SQLite to preserve any concurrent updates
        const latestTask = store.getTask(taskId);
        if (!latestTask) {
          throw new OperationError(404, 'task_not_found', 'task_not_found');
        }
        latestTask.worktree = archivedWt;
        delete latestTask.worktreeRequired;
        delete latestTask.worktreeError;
        broadcast(store.upsertTask(latestTask));
        evictMismatchedIdleHandles(taskId, resolveTaskBaseCwd(latestTask));
        return latestTask;
      } finally {
        pendingWorktreeOps.delete(taskId);
        drainTaskQueue(taskId);
      }
    },
    {
      resolveApprovalBinding: ({ caller, targetId, params }) => {
        if (!targetId) throw new OperationError(400, 'target_task_required', 'targetId is required');
        if (caller.kind !== 'human' && params.force === true) {
          throw new OperationError(
            403,
            'worktree_force_archive_denied',
            'worktree_force_archive_denied: Agent 不允许强制归档 Worktree；若存在未提交或被忽略的文件，请先清理或由人类确认后处理。',
          );
        }
        const task = store.getTask(targetId);
        if (!task) throw new OperationError(404, 'task_not_found', 'task_not_found');
        return resolveWorktreeArchiveBinding(task);
      },
    },
  );

  operationEngine.registerHandler('agent.list_availability', async ({ params }) => {
    if (params.refresh === true) {
      throw new OperationError(
        403,
        'recheck_not_granted',
        'recheck_not_granted: agent.list_availability 仅支持只读查询，主动重检请调用 agent.recheck_availability',
      );
    }
    const roleId = typeof params.roleId === 'string' ? params.roleId : undefined;
    return probeAndCacheAvailability({ refresh: false, roleId, broadcastUpdate: false });
  });

  operationEngine.registerHandler('agent.recheck_availability', async ({ params }) => {
    const roleId = typeof params.roleId === 'string' ? params.roleId : undefined;
    return probeAndCacheAvailability({ refresh: true, roleId, broadcastUpdate: true });
  });

  const validateProfileName = (raw: unknown): string => {
    if (typeof raw !== 'string') {
      throw new OperationError(400, 'invalid_profile_name', 'invalid_profile_name: name 必须为非空字符串');
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new OperationError(400, 'invalid_profile_name', 'invalid_profile_name: name 不能为空');
    }
    if (trimmed.length > 64) {
      throw new OperationError(400, 'invalid_profile_name', 'invalid_profile_name: name 长度不能超过 64 个字符');
    }
    if (/[\r\n\0]/.test(trimmed)) {
      throw new OperationError(400, 'invalid_profile_name', 'invalid_profile_name: name 包含非法控制字符');
    }
    return trimmed;
  };

  const validateProfileRuntimeKind = (raw: unknown): AgentProfileRuntimeKind => {
    if (!isAgentProfileRuntimeKind(raw)) {
      throw new OperationError(
        400,
        'invalid_runtime_kind',
        'invalid_runtime_kind: runtimeKind 仅允许 codex、acp 或 pi-rpc',
      );
    }
    return raw;
  };

  const assertAllowedProfileParamKeys = (
    params: Record<string, unknown>,
    allowedKeys: ReadonlySet<string>,
  ): void => {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      if (!allowedKeys.has(key)) {
        throw new OperationError(
          400,
          'untrusted_profile_params',
          `untrusted_profile_params: 不允许传入字段 ${key}；服务端仅使用受信 BaseAgent 配置，拒绝自定义命令或权限透传`,
        );
      }
    }
  };

  const PROFILE_CREATE_ALLOWED_KEYS = new Set(['name', 'runtimeKind']);
  const PROFILE_UPDATE_ALLOWED_KEYS = new Set(['name', 'runtimeKind', 'expectedRevision']);

  operationEngine.registerHandler('profile.list', (): AgentProfile[] => {
    return store.getProfiles();
  });

  operationEngine.registerHandler('profile.create', ({ params }): AgentProfile => {
    assertAllowedProfileParamKeys(params, PROFILE_CREATE_ALLOWED_KEYS);
    const name = validateProfileName(params.name);
    const runtimeKind = validateProfileRuntimeKind(params.runtimeKind);
    const { profile, event } = store.createProfile({ name, runtimeKind });
    broadcast(event);
    return profile;
  });

  operationEngine.registerHandler('profile.update', ({ targetId, params }): AgentProfile => {
    const profileId = targetId?.trim();
    if (!profileId) {
      throw new OperationError(400, 'target_profile_required', 'target_profile_required: 必须指定 targetId');
    }
    assertAllowedProfileParamKeys(params, PROFILE_UPDATE_ALLOWED_KEYS);
    if (
      typeof params.expectedRevision !== 'number' ||
      !Number.isInteger(params.expectedRevision) ||
      params.expectedRevision < 1
    ) {
      throw new OperationError(
        400,
        'invalid_expected_revision',
        'invalid_expected_revision: expectedRevision 必须为正整数',
      );
    }
    const name = validateProfileName(params.name);
    const runtimeKind = validateProfileRuntimeKind(params.runtimeKind);
    const updated = store.updateProfile({
      id: profileId,
      name,
      runtimeKind,
      expectedRevision: params.expectedRevision,
    });
    if (updated.status === 'not_found') {
      throw new OperationError(404, 'profile_not_found', `profile_not_found: ${profileId}`);
    }
    if (updated.status === 'conflict') {
      throw new OperationError(
        409,
        'profile_revision_conflict',
        `profile_revision_conflict: 版本已过期（期望 ${params.expectedRevision}，当前 ${updated.currentRevision}）`,
      );
    }
    invalidateRoleModelsCache(updated.profile.id);
    if (updated.previousRuntimeKind !== updated.profile.runtimeKind) {
      availabilityCache.delete(updated.profile.id);
      availabilityRoleSeq.set(
        updated.profile.id,
        (availabilityRoleSeq.get(updated.profile.id) ?? 0) + 1,
      );
    } else {
      const cachedAvail = availabilityCache.get(updated.profile.id);
      if (cachedAvail) {
        availabilityCache.set(updated.profile.id, {
          ...cachedAvail,
          roleName: updated.profile.name,
        });
      }
    }
    broadcast(updated.event);
    for (const groupEvent of updated.groupEvents) {
      broadcast(groupEvent);
    }
    return updated.profile;
  });

  operationEngine.registerHandler('maintenance.cleanup_legacy_demo', ({ params }) => {
    if (params.confirm !== true) {
      throw new OperationError(
        400,
        'confirmation_required',
        'confirmation_required: 必须传入 confirm: true 以执行旧演示数据安全清理',
      );
    }
    const result = store.cleanupLegacyDemoData();
    broadcast(store.recordEvent({ type: 'snapshot', snapshot: buildSnapshot() }));
    return result;
  });

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        sendJson(res, 204, null);
        return;
      }

      const url = new URL(req.url ?? '/', `http://${host}`);
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, seq: store.getCurrentSeq() });
        return;
      }

      // M3.5.0: Loopback address alone is NOT sufficient to identify a human client (ADR 0007).
      // Unauthenticated GET /api/local-bootstrap is permanently disabled so local shell processes cannot acquire human privileges.
      if (req.method === 'GET' && pathname === '/api/local-bootstrap') {
        sendJson(res, 403, {
          error:
            'local_bootstrap_disabled: 本机回环地址不足以识别人类客户端，请使用一次性引导码或配对凭据通过 POST /api/local-bootstrap/exchange 交换人类会话',
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/local-bootstrap/exchange') {
        if (!isLoopbackAddress(req.socket.remoteAddress)) {
          sendJson(res, 403, { error: 'local_bootstrap_loopback_only' });
          return;
        }
        const body = await readJsonBody<LocalBootstrapExchangeInput>(req);
        const code = typeof body.code === 'string' ? body.code.trim() : '';
        if (!code) {
          sendJson(res, 401, { error: 'invalid_bootstrap_code: 缺少本地引导码或配对凭据' });
          return;
        }
        let verified = false;
        if (pendingBootstrapCodeHash && verifySecretHash(code, pendingBootstrapCodeHash)) {
          // One-time bootstrap code: consume immediately on first valid exchange.
          pendingBootstrapCodeHash = null;
          verified = true;
        } else if (store.verifyExplicitPairingToken(code)) {
          verified = true;
        }
        if (!verified) {
          sendJson(res, 401, { error: 'invalid_bootstrap_code: 无效或已失效的本地引导码' });
          return;
        }
        const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 64) : 'local-web';
        const { session, token: sessionToken } = store.createHumanSession(label);
        sendJson(res, 200, { sessionId: session.id, token: sessionToken });
        return;
      }

      // Unified Operations API: accepts verified Human or Agent Bearer tokens (strictly server-verified identity)
      if (req.method === 'GET' && pathname === '/api/operations') {
        const presented = extractBearer(req);
        const caller = authenticateAnyBearer(presented);
        if (!caller) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        sendJson(res, 200, listOperationDefinitions());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/operations/execute') {
        const presented = extractBearer(req);
        let caller: CallerIdentity | null;
        try {
          caller = authenticateAnyBearer(presented, 'agent_api');
        } catch (err) {
          const status = err instanceof HttpError ? err.status : 401;
          sendJson(res, status, {
            error: redactChannelToolError(err, [presented, token, initialBootstrapCode]),
          });
          return;
        }
        if (!caller) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        const body = await readJsonBody<ExecuteOperationInput>(req);
        if (!body.operationId || typeof body.operationId !== 'string') {
          sendJson(res, 400, { error: 'operationId is required' });
          return;
        }
        const opSecrets = [
          presented,
          token,
          initialBootstrapCode,
          ...(body.operationId === 'provider.gitlab.save_config' ? collectGitLabConfigSecrets(body.params) : []),
        ];
        if (
          caller.kind === 'human' &&
          body.operationId === 'provider.gitlab.save_config' &&
          hasNonEmptyPersonalPat(body.params?.personalPat)
        ) {
          const audit = operationEngine.auditExternalExecution({
            caller,
            operationId: 'provider.gitlab.save_config',
            targetId: body.targetId?.trim() || undefined,
            decision: 'deny',
            outcome: 'denied',
            reasonCode: GITLAB_PERSONAL_PAT_RETIRED_CODE,
            idempotencyKey: body.idempotencyKey?.trim() || undefined,
            params: body.params,
            secretsToRedact: opSecrets,
          });
          sendJson(res, 403, {
            error: GITLAB_PERSONAL_PAT_RETIRED_MESSAGE,
            code: GITLAB_PERSONAL_PAT_RETIRED_CODE,
            auditId: audit.id,
          });
          return;
        }
        try {
          const result = await operationEngine.execute({
            caller,
            operationId: body.operationId,
            targetId: body.targetId,
            params: body.params,
            idempotencyKey: body.idempotencyKey,
            approvalId: body.approvalId,
            secretsToRedact: opSecrets,
          });
          const status = result.outcome === 'pending_approval' ? 202 : 200;
          sendJson(res, status, result);
        } catch (err) {
          if (err instanceof OperationError) {
            sendJson(res, err.status, {
              error: redactChannelToolError(err, opSecrets),
              code: err.code,
              ...(err.auditId ? { auditId: err.auditId } : {}),
            });
          } else {
            const status = err instanceof HttpError ? err.status : 500;
            sendJson(res, status, {
              error: redactChannelToolError(err, opSecrets),
            });
          }
        }
        return;
      }

      if (pathname.startsWith('/api/agent-tools/')) {
        const authHeader = req.headers.authorization ?? '';
        const presented = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const grant = presented ? toolTokens.get(presented) : undefined;
        if (!grant) {
          sendJson(res, 401, { error: 'unauthorized_tool_token: 无效或已失效的成员工具凭证' });
          return;
        }
        if (grant.handleRef && grant.handleRef.isAlive && !grant.handleRef.isAlive()) {
          revokeSpecificToolToken(presented, grant.taskId, grant.roleId);
          sendJson(res, 401, { error: 'unauthorized_tool_token: 成员运行时句柄已退出，凭证已失效' });
          return;
        }
        try {
          const task = store.getTask(grant.taskId);
          if (!task) {
            sendJson(res, 404, { error: 'task_not_found' });
            return;
          }
          const memberRoles = getTaskMemberRoles(grant.taskId);
          const callerRole = memberRoles.find((r) => r.id === grant.roleId);
          if (!callerRole) {
            sendJson(res, 403, { error: 'not_a_task_member: 当前成员已不在任务协作组中，无权读写该任务频道' });
            return;
          }

          const taskSessions = store.getTaskSessions(grant.taskId);
          const sessionByRole = new Map(taskSessions.map((s) => [s.roleId, s]));
          const activeSession = sessionByRole.get(callerRole.id);
          if (!activeSession || activeSession.id !== grant.sessionId) {
            sendJson(res, 401, { error: 'unauthorized_tool_token: 会话凭证已过期或与当前成员会话不匹配' });
            return;
          }
          const participantByRole = new Map(
            task.participants.filter((p) => p.type === 'agent_role').map((p) => [p.id, p]),
          );
          const collab = normalizeTaskCollaboration(task.collaboration);

          if (req.method === 'GET' && pathname === '/api/agent-tools/context') {
            const callerResp =
              sessionByRole.get(callerRole.id)?.responsibility?.trim() ||
              participantByRole.get(callerRole.id)?.responsibility?.trim() ||
              undefined;
            const payload: ChannelToolContextResponse = {
              task: {
                id: task.id,
                code: task.code,
                title: task.title,
                description: task.description,
                status: task.status,
              },
              caller: {
                roleId: callerRole.id,
                roleName: callerRole.name,
                ...(callerResp ? { responsibility: callerResp } : {}),
              },
              members: memberRoles.map((r) => {
                const s = sessionByRole.get(r.id);
                const resp =
                  s?.responsibility?.trim() ||
                  participantByRole.get(r.id)?.responsibility?.trim() ||
                  undefined;
                return {
                  roleId: r.id,
                  name: r.name,
                  runtimeKind: r.runtimeKind,
                  ...(resp ? { responsibility: resp } : {}),
                  status: s?.status ?? 'idle',
                };
              }),
              steps: buildStepOwnerInfos(task),
              collaboration: collab,
              artifacts: task.artifacts.map((a) => ({
                id: a.id,
                kind: a.kind,
                label: a.label,
                ...(a.path ? { path: a.path } : {}),
                ...(a.url ? { url: a.url } : {}),
              })),
            };
            sendJson(res, 200, payload);
            return;
          }

          if (req.method === 'GET' && pathname === '/api/agent-tools/steps') {
            const stepIdFilter = url.searchParams.get('stepId')?.trim() || '';
            const queryFilter = url.searchParams.get('query')?.trim().toLowerCase() || '';
            let steps = buildStepOwnerInfos(task);
            if (stepIdFilter) {
              steps = steps.filter((s) => s.stepId === stepIdFilter);
            }
            if (queryFilter) {
              steps = steps.filter((s) => s.title.toLowerCase().includes(queryFilter));
            }
            const hasUnassigned = steps.some((s) => s.needsHumanHandling);
            const guidance =
              steps.length === 0
                ? '当前任务未找到匹配步骤，请提示人工处理'
                : hasUnassigned
                  ? '存在未指定负责人的步骤，请提示人工处理'
                  : undefined;
            sendJson(res, 200, {
              taskId: task.id,
              steps,
              hasUnassigned,
              ...(guidance ? { guidance } : {}),
            });
            return;
          }

          if (req.method === 'GET' && pathname === '/api/agent-tools/messages') {
            const includeProcess = url.searchParams.get('includeProcess') === '1';
            const queryText = url.searchParams.get('query')?.trim().toLowerCase() || '';
            const messageIdsRaw = url.searchParams.get('messageIds')?.trim() || '';
            const requestedIds = messageIdsRaw
              ? new Set(
                  messageIdsRaw
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean),
                )
              : null;
            const beforeRaw = url.searchParams.get('before');
            const afterRaw = url.searchParams.get('after');
            const beforeTs = beforeRaw !== null && beforeRaw !== '' ? Number(beforeRaw) : undefined;
            const afterTs = afterRaw !== null && afterRaw !== '' ? Number(afterRaw) : undefined;
            const limitRaw = Number(url.searchParams.get('limit') ?? '20');
            const limit = Number.isFinite(limitRaw)
              ? Math.max(1, Math.min(100, Math.trunc(limitRaw)))
              : 20;

            let filtered = store.getTaskMessages(task.id);
            if (!includeProcess) {
              filtered = filtered.filter((m) => m.kind !== 'process');
            }
            if (requestedIds) {
              filtered = filtered.filter((m) => requestedIds.has(m.id));
            }
            if (queryText) {
              filtered = filtered.filter(
                (m) =>
                  m.content.toLowerCase().includes(queryText) ||
                  m.authorName.toLowerCase().includes(queryText),
              );
            }
            if (beforeTs !== undefined && Number.isFinite(beforeTs)) {
              filtered = filtered.filter((m) => m.createdAt < beforeTs);
            }
            if (afterTs !== undefined && Number.isFinite(afterTs)) {
              filtered = filtered.filter((m) => m.createdAt > afterTs);
            }

            const hasMore = filtered.length > limit;
            const sliced = hasMore ? filtered.slice(filtered.length - limit) : filtered;
            const payload: ChannelToolReadMessagesResponse = {
              taskId: task.id,
              messages: sliced.map((m) => ({
                id: m.id,
                authorId: m.authorId,
                authorName: m.authorName,
                kind: m.kind,
                content: m.content,
                ...(m.targetRoleIds ? { targetRoleIds: m.targetRoleIds } : {}),
                ...(m.quotes ? { quotes: m.quotes } : {}),
                ...(m.deliveries
                  ? {
                      deliveries: m.deliveries.map((d) => ({
                        id: d.id,
                        roleId: d.roleId,
                        roleName: d.roleName,
                        status: d.status,
                        ...(d.statusDetail ? { statusDetail: d.statusDetail } : {}),
                      })),
                    }
                  : {}),
                createdAt: m.createdAt,
              })),
              hasMore,
            };
            sendJson(res, 200, payload);
            return;
          }

          if (req.method === 'POST' && pathname === '/api/agent-tools/messages') {
            const body = await readJsonBody<ChannelToolSendMessageInput>(req);
            const trimmedContent = typeof body.content === 'string' ? body.content.trim() : '';
            const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
            if (!trimmedContent || !idempotencyKey) {
              sendJson(res, 400, { error: 'invalid_arguments: content 和 idempotencyKey 为必填项' });
              return;
            }

            const { reportKind } = body;
            if (reportKind !== undefined) {
              if (!['progress', 'decision', 'acceptance'].includes(reportKind) ||
                  Object.keys(body).some(key => !['content', 'idempotencyKey', 'reportKind', 'targetRoleIds', 'quoteMessageIds'].includes(key)) ||
                  body.targetRoleIds?.length) {
                sendJson(res, 400, { error: 'invalid_report_parameters' });
                return;
              }
              if (toolTokens.get(presented) !== grant || grant.handleRef?.isAlive?.() === false ||
                  !store.getTaskSessions(task.id).some(s => s.id === grant.sessionId && s.roleId === callerRole.id) ||
                  !getTaskMemberRoles(task.id).some(r => r.id === callerRole.id)) {
                sendJson(res, 403, { error: 'report_session_changed' });
                return;
              }
            }
            let rawTargetIds: string[] = [];
            if (body.targetRoleIds !== undefined) {
              if (!Array.isArray(body.targetRoleIds)) {
                sendJson(res, 400, { error: 'invalid_arguments: targetRoleIds 必须为字符串数组' });
                return;
              }
              const deduped: string[] = [];
              for (const rawId of body.targetRoleIds) {
                if (typeof rawId !== 'string') {
                  sendJson(res, 400, { error: 'invalid_arguments: targetRoleIds 元素必须为字符串' });
                  return;
                }
                const trimmed = rawId.trim();
                if (trimmed && !deduped.includes(trimmed)) deduped.push(trimmed);
              }
              rawTargetIds = deduped;
            }

            if (rawTargetIds.includes(callerRole.id)) {
              sendJson(res, 400, { error: 'cannot_target_self: Agent 不能将自己设为交接接收者' });
              return;
            }
            const recipientRoles = rawTargetIds.map((rId) => assertTaskMember(task.id, rId));

            const quotes: ChannelMessageQuote[] = [];
            const normalizedQuoteIds: string[] = [];
            if (body.quoteMessageIds !== undefined) {
              if (!Array.isArray(body.quoteMessageIds)) {
                sendJson(res, 400, { error: 'invalid_arguments: quoteMessageIds 必须为字符串数组' });
                return;
              }
              const seenQuoteIds = new Set<string>();
              for (const rawQId of body.quoteMessageIds) {
                if (typeof rawQId !== 'string' || !rawQId.trim()) continue;
                const qId = rawQId.trim();
                if (seenQuoteIds.has(qId)) continue;
                seenQuoteIds.add(qId);
                const quotedMsg = store.getMessage(qId);
                if (!quotedMsg || quotedMsg.taskId !== task.id) {
                  sendJson(res, 400, { error: 'invalid_quote_message: 引用消息不存在或不属于当前任务' });
                  return;
                }
                normalizedQuoteIds.push(qId);
                quotes.push({
                  messageId: quotedMsg.id,
                  authorId: quotedMsg.authorId,
                  authorName: quotedMsg.authorName,
                  kind: quotedMsg.kind,
                  excerpt: buildQuoteExcerpt(quotedMsg.content),
                  createdAt: quotedMsg.createdAt,
                });
              }
            }

            const scopedIdemKey = `agent_tool:${task.id}:${callerRole.id}:${idempotencyKey}`;
            const requestFingerprint = computeIdempotencyFingerprint({
              op: 'agent_tool.send_message',
              ...(reportKind ? { reportKind } : {}),
              taskId: task.id,
              senderRoleId: callerRole.id,
              content: trimmedContent,
              targetRoleIds: recipientRoles.map((r) => r.id),
              quoteMessageIds: normalizedQuoteIds,
            });

            const cachedEntry = store.getIdempotentEntry<ChannelToolSendMessageResponse>(scopedIdemKey);
            if (cachedEntry) {
              if (cachedEntry.fingerprint !== requestFingerprint) {
                sendJson(res, 409, {
                  error: 'idempotency_conflict: 相同 idempotencyKey 已被不同内容的交接请求占用',
                });
                return;
              }
              const latestMsg = store.getMessage(cachedEntry.response.messageId);
              const latestTask = store.getTask(task.id);
              const latestCollab = normalizeTaskCollaboration(latestTask?.collaboration);
              sendJson(res, 200, {
                ...cachedEntry.response,
                deliveries: latestMsg?.deliveries ?? cachedEntry.response.deliveries,
                remainingAutoHandoffs: Math.max(
                  0,
                  latestCollab.maxAutoHandoffs - latestCollab.autoHandoffCount,
                ),
                deduplicated: true,
              });
              return;
            }

            const inflight = inFlightAgentToolIdempotency.get(scopedIdemKey);
            if (inflight) {
              if (inflight.fingerprint !== requestFingerprint) {
                sendJson(res, 409, {
                  error: 'idempotency_conflict: 相同 idempotencyKey 正在被不同请求使用',
                });
                return;
              }
              const resolved = await inflight.promise;
              sendJson(res, 200, { ...resolved, deduplicated: true });
              return;
            }

            const sendPromise = (async (): Promise<ChannelToolSendMessageResponse> => {
              const now = Date.now();
              const msgId = `msg-${randomUUID().slice(0, 8)}`;
              const latestTask = store.getTask(task.id) ?? task;
              const currentCollab = normalizeTaskCollaboration(latestTask.collaboration);
              const currentRun = activeTaskRun.get(task.id);

              let reason: ChannelToolHandoffReason = 'record_only';
              let notice: string | undefined;
              let autoWakeTriggered = false;
              let deliveries: ChannelMessageDelivery[] = [];
              let hitQuotaLimitNow = false;

              if (recipientRoles.length === 0) {
                reason = 'record_only';
                deliveries = [];
              } else if (!currentCollab.autoHandoffEnabled) {
                reason = 'auto_handoff_disabled';
                notice = '当前任务未开启自动协作，交接消息已保留在频道中，需人工触发投递或开启自动协作。';
                deliveries = recipientRoles.map((role) => ({
                  id: `dlv-${randomUUID().slice(0, 8)}`,
                  messageId: msgId,
                  taskId: task.id,
                  roleId: role.id,
                  roleName: role.name,
                  origin: 'auto_handoff',
                  status: 'recorded',
                  requestedMode: 'queue',
                  statusDetail: '自动协作未开启，已保留消息，需人工触发投递',
                  createdAt: now,
                  updatedAt: now,
                }));
              } else if (currentCollab.paused) {
                reason = 'auto_handoff_paused';
                notice = currentCollab.pauseReason
                  ? `自动协作已暂停（${currentCollab.pauseReason}），交接消息已保留，需人工触发或恢复协作。`
                  : '自动协作已暂停，交接消息已保留，需人工触发或恢复协作。';
                deliveries = recipientRoles.map((role) => ({
                  id: `dlv-${randomUUID().slice(0, 8)}`,
                  messageId: msgId,
                  taskId: task.id,
                  roleId: role.id,
                  roleName: role.name,
                  origin: 'auto_handoff',
                  status: 'recorded',
                  requestedMode: 'queue',
                  statusDetail: currentCollab.pauseReason
                    ? `自动协作已暂停（${currentCollab.pauseReason}），需人工触发`
                    : '自动协作已暂停，需人工触发投递',
                  createdAt: now,
                  updatedAt: now,
                }));
              } else if (currentCollab.autoHandoffCount >= currentCollab.maxAutoHandoffs) {
                reason = 'auto_handoff_quota_exceeded';
                currentCollab.paused = true;
                currentCollab.pauseSource = 'quota';
                currentCollab.pauseReason = `已达到自动交接次数上限（${currentCollab.autoHandoffCount}/${currentCollab.maxAutoHandoffs}）`;
                latestTask.collaboration = currentCollab;
                broadcast(store.upsertTask(latestTask));
                notice = `已达到自动交接次数上限（${currentCollab.autoHandoffCount}/${currentCollab.maxAutoHandoffs}），已自动暂停并保留消息，请等待人工处理。`;
                deliveries = recipientRoles.map((role) => ({
                  id: `dlv-${randomUUID().slice(0, 8)}`,
                  messageId: msgId,
                  taskId: task.id,
                  roleId: role.id,
                  roleName: role.name,
                  origin: 'auto_handoff',
                  status: 'recorded',
                  requestedMode: 'queue',
                  statusDetail: '已达自动交接上限，已暂停并等待人工触发',
                  createdAt: now,
                  updatedAt: now,
                }));
              } else {
                const remaining = currentCollab.maxAutoHandoffs - currentCollab.autoHandoffCount;
                const wakeCount = Math.min(recipientRoles.length, remaining);
                autoWakeTriggered = wakeCount > 0;
                reason = wakeCount < recipientRoles.length ? 'partial_quota_exceeded' : 'queued';
                deliveries = recipientRoles.map((role, idx) => {
                  if (idx < wakeCount) {
                    return {
                      id: `dlv-${randomUUID().slice(0, 8)}`,
                      messageId: msgId,
                      taskId: task.id,
                      roleId: role.id,
                      roleName: role.name,
                      origin: 'auto_handoff',
                      status: 'queued',
                      requestedMode: 'queue',
                      statusDetail: currentRun
                        ? `等待 ${currentRun.roleName} 完成当前回合后按序投递`
                        : idx === 0
                          ? '自动交接排队投递'
                          : '按顺序排队投递',
                      createdAt: now,
                      updatedAt: now,
                    };
                  }
                  return {
                    id: `dlv-${randomUUID().slice(0, 8)}`,
                    messageId: msgId,
                    taskId: task.id,
                    roleId: role.id,
                    roleName: role.name,
                    origin: 'auto_handoff',
                    status: 'recorded',
                    requestedMode: 'queue',
                    statusDetail: '超出剩余自动交接额度，已保留消息，需人工触发',
                    createdAt: now,
                    updatedAt: now,
                  };
                });

                currentCollab.autoHandoffCount += wakeCount;
                if (currentCollab.autoHandoffCount >= currentCollab.maxAutoHandoffs) {
                  currentCollab.paused = true;
                  currentCollab.pauseSource = 'quota';
                  currentCollab.pauseReason = `已达到自动交接次数上限（${currentCollab.autoHandoffCount}/${currentCollab.maxAutoHandoffs}）`;
                  hitQuotaLimitNow = true;
                }
                latestTask.collaboration = currentCollab;
                broadcast(store.upsertTask(latestTask));
                if (reason === 'partial_quota_exceeded') {
                  notice = `剩余自动交接额度仅够唤醒 ${wakeCount} 位成员，其余目标已保留在频道中等待人工触发。`;
                }
              }

              const agentMsg: ChannelMessage = {
                id: msgId,
                taskId: task.id,
                channelId: `ch-${task.id}`,
                clientMsgId: scopedIdemKey,
                authorId: callerRole.id,
                authorName: callerRole.name,
                kind: 'agent',
                content: trimmedContent,
                targetRoleIds: recipientRoles.map((r) => r.id),
                ...(quotes.length > 0 ? { quotes } : {}),
                deliveryMode: 'queue',
                deliveries,
                createdAt: now,
              };

              if (!reportKind) broadcast(store.appendMessageWithDeliveries(agentMsg));

              if (hitQuotaLimitNow) {
                const quotaSysMsg: ChannelMessage = {
                  id: `msg-${randomUUID().slice(0, 8)}`,
                  taskId: task.id,
                  channelId: `ch-${task.id}`,
                  authorId: 'system',
                  authorName: 'Quest Daemon',
                  kind: 'system',
                  content: `自动交接已达到次数上限（${currentCollab.autoHandoffCount}/${currentCollab.maxAutoHandoffs}），已自动暂停后续自动交接。你可以提高上限、重置计数或手动触发未投递的交接消息。`,
                  createdAt: Date.now(),
                };
                broadcast(store.appendMessage(quotaSysMsg));
              }

              const response: ChannelToolSendMessageResponse = {
                messageId: agentMsg.id,
                taskId: task.id,
                senderRoleId: callerRole.id,
                deliveries,
                autoWakeTriggered,
                remainingAutoHandoffs: Math.max(
                  0,
                  currentCollab.maxAutoHandoffs - currentCollab.autoHandoffCount,
                ),
                reason,
                ...(notice ? { notice } : {}),
              };

              if (reportKind) {
                store.commitAssistantChanges(emit => {
                  emit(store.appendMessageWithDeliveries(agentMsg));
                  reports.record(latestTask, agentMsg, reportKind, emit);
                  store.saveIdempotent(scopedIdemKey, response, requestFingerprint);
                }).forEach(broadcast);
              } else {
                store.saveIdempotent(scopedIdemKey, response, requestFingerprint);
              }
              if (autoWakeTriggered) {
                drainTaskQueue(task.id);
              }
              return response;
            })();

            inFlightAgentToolIdempotency.set(scopedIdemKey, {
              fingerprint: requestFingerprint,
              promise: sendPromise,
            });
            try {
              const result = await sendPromise;
              operationEngine.auditExternalExecution({
                caller: {
                  kind: 'agent_session',
                  principalId: `agent_session:${task.id}:${callerRole.id}:${grant.sessionId}`,
                  displayName: callerRole.name,
                  entry: 'mcp',
                  scope: { kind: 'task', taskId: task.id },
                  allowedOperations: [...grant.allowedOperations],
                  isolationBoundary: 'same_os_user_unisolated',
                },
                operationId: 'task.send_message',
                targetId: task.id,
                decision: 'allow',
                outcome: result.deduplicated ? 'deduplicated' : 'succeeded',
                idempotencyKey,
                params: { reportKind, targetRoleIds: recipientRoles.map((r) => r.id) },
                secretsToRedact: [presented, token, initialBootstrapCode],
              });
              sendJson(res, 201, result);
            } finally {
              inFlightAgentToolIdempotency.delete(scopedIdemKey);
            }
            return;
          }

          if (req.method === 'PATCH' && pathname === '/api/agent-tools/status') {
            const body = await readJsonBody<{ status?: string; idempotencyKey?: string }>(req);
            const callerIdentity: CallerIdentity = {
              kind: 'agent_session',
              principalId: `agent_session:${task.id}:${callerRole.id}:${grant.sessionId}`,
              displayName: callerRole.name,
              entry: 'mcp',
              scope: { kind: 'task', taskId: task.id },
              allowedOperations: [...grant.allowedOperations],
              isolationBoundary: 'same_os_user_unisolated',
            };
            const opRes = await operationEngine.execute<Task>({
              caller: callerIdentity,
              operationId: 'task.update_status',
              targetId: task.id,
              params: { status: body.status },
              idempotencyKey: body.idempotencyKey,
              secretsToRedact: [presented, token, initialBootstrapCode],
            });
            sendJson(res, 200, opRes.result);
            return;
          }

          sendJson(res, 404, { error: 'agent_tool_route_not_found' });
          return;
        } catch (err) {
          const status =
            err instanceof OperationError ? err.status : err instanceof HttpError ? err.status : 500;
          const safeError = redactChannelToolError(err, [presented, token, initialBootstrapCode]);
          sendJson(res, status, { error: safeError || 'CHANNEL_TOOL_INTERNAL_ERROR' });
          return;
        }
      }

      // All remaining /api/* routes are strictly HUMAN-ONLY.
      let humanCaller: CallerIdentity | null = null;
      if (pathname.startsWith('/api/')) {
        const presented = extractBearer(req);
        humanCaller = authenticateHumanBearer(presented);
        if (!humanCaller) {
          // If an Agent token attempted to hit a human-only route, audit the denied privilege escalation!
          let attemptedAgent: CallerIdentity | null = null;
          try {
            attemptedAgent = authenticateAgentBearer(presented, 'agent_api')?.caller ?? null;
          } catch {
            // Revoked/expired token: still reject with 401
          }
          if (attemptedAgent) {
            const auditedOp: OperationId = pathname.startsWith('/api/assistant/reports/')
              ? 'task.send_message'
              : pathname === '/api/providers/gitlab/config'
                ? 'provider.gitlab.save_config'
                : pathname.startsWith('/api/auth/grants') || pathname.startsWith('/api/auth/sessions')
                  ? 'auth.manage_grants'
                  : pathname.startsWith('/api/assistant/changes') || pathname.includes('/approvals/') || pathname.startsWith('/api/operation-approvals/')
                    ? 'task.resolve_approval'
                    : req.method === 'GET' && pathname === '/api/tasks'
                      ? 'task.list'
                      : req.method === 'POST' && (pathname === '/api/tasks' || pathname.includes('/dispatches'))
                        ? 'task.create'
                        : req.method === 'GET' && /^\/api\/tasks\/[^/]+\/worktree$/.test(pathname)
                          ? 'worktree.read'
                          : req.method === 'POST' && /^\/api\/tasks\/[^/]+\/worktree$/.test(pathname)
                            ? 'worktree.create'
                            : req.method === 'DELETE' && /^\/api\/tasks\/[^/]+\/worktree$/.test(pathname)
                              ? 'worktree.archive'
                              : req.method === 'PATCH' && /^\/api\/tasks\/[^/]+\/status$/.test(pathname)
                                ? 'task.update_status'
                                : req.method === 'PATCH' && /^\/api\/tasks\/[^/]+\/steps$/.test(pathname)
                                  ? 'task.update_steps'
                                  : 'task.read_context';
            operationEngine.auditExternalExecution({
              caller: attemptedAgent,
              operationId: auditedOp,
              decision: 'deny',
              outcome: 'denied',
              reasonCode: 'human_endpoint_agent_denied',
              params: { method: req.method, pathname },
              secretsToRedact: [presented, token, initialBootstrapCode],
            });
          }
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
      }

      if (req.method === 'GET' && pathname === '/api/operations/audit') {
        const operationId = url.searchParams.get('operationId')?.trim() || undefined;
        const targetId = url.searchParams.get('targetId')?.trim() || undefined;
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw ? Number(limitRaw) : undefined;
        sendJson(res, 200, store.listOperationAudit({ operationId, targetId, limit }));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/operation-approvals') {
        operationEngine.expireStaleApprovals();
        const statusParam = url.searchParams.get('status')?.trim() as OperationApprovalStatus | undefined;
        sendJson(res, 200, store.listOperationApprovals(statusParam || undefined));
        return;
      }

      const opApprovalResolveMatch = pathname.match(/^\/api\/operation-approvals\/([^/]+)\/resolve$/);
      if (req.method === 'POST' && opApprovalResolveMatch) {
        const approvalId = decodeURIComponent(opApprovalResolveMatch[1]);
        const body = await readJsonBody<ResolveOperationApprovalInput>(req);
        if (typeof body.approved !== 'boolean') {
          sendJson(res, 400, { error: 'approved (boolean) is required' });
          return;
        }
        if (!authenticateHumanBearer(extractBearer(req))) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        const safeNote = sanitizeApprovalNote(body.note, [token, initialBootstrapCode]);
        const resolved = store.resolveOperationApproval(
          approvalId,
          body.approved,
          humanCaller!.principalId,
          safeNote,
        );
        if (!resolved) {
          sendJson(res, 404, { error: 'approval_not_found_or_already_resolved' });
          return;
        }
        emitOperationApprovalUpdated(resolved);
        operationEngine.auditExternalExecution({
          caller: humanCaller!,
          operationId: 'task.resolve_approval',
          targetId: resolved.targetId,
          decision: 'allow',
          outcome: 'succeeded',
          approvalId: resolved.id,
          params: { approved: body.approved, ...(safeNote ? { note: safeNote } : {}) },
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, resolved);
        return;
      }

      const opApprovalRevokeMatch = pathname.match(/^\/api\/operation-approvals\/([^/]+)\/revoke$/);
      if (req.method === 'POST' && opApprovalRevokeMatch) {
        const approvalId = decodeURIComponent(opApprovalRevokeMatch[1]);
        const body = await readJsonBody<RevokeOperationApprovalInput>(req);
        const note = sanitizeApprovalNote(body?.note, [token, initialBootstrapCode]);
        const revoked = store.revokeOperationApproval(
          approvalId,
          humanCaller!.principalId,
          note,
          now(),
        );
        if (!revoked.ok) {
          if (revoked.newlyExpired && revoked.ticket) {
            emitOperationApprovalUpdated(revoked.ticket);
          }
          if (revoked.reason === 'not_found') {
            sendJson(res, 404, { error: 'approval_not_found', code: 'approval_not_found' });
            return;
          }
          const reasonCode =
            revoked.reason === 'expired'
              ? 'approval_expired'
              : revoked.reason === 'already_revoked'
                ? 'approval_already_revoked'
                : revoked.reason === 'already_executing'
                  ? 'approval_already_executing'
                  : 'approval_not_revocable';
          operationEngine.auditExternalExecution({
            caller: humanCaller!,
            operationId: 'task.resolve_approval',
            targetId: revoked.ticket?.targetId,
            decision: 'deny',
            outcome: 'denied',
            reasonCode,
            approvalId,
            params: { action: 'revoke', ...(note ? { note } : {}) },
            secretsToRedact: [token, initialBootstrapCode],
          });
          sendJson(res, 409, {
            error: reasonCode,
            code: reasonCode,
            ...(revoked.ticket ? { approval: revoked.ticket } : {}),
          });
          return;
        }
        emitOperationApprovalUpdated(revoked.ticket);
        operationEngine.auditExternalExecution({
          caller: humanCaller!,
          operationId: 'task.resolve_approval',
          targetId: revoked.ticket.targetId,
          decision: 'allow',
          outcome: 'succeeded',
          reasonCode: 'approval_revoked_by_human',
          approvalId: revoked.ticket.id,
          params: { action: 'revoke', ...(note ? { note } : {}) },
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, revoked.ticket);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/auth/grants') {
        sendJson(res, 200, store.listOperationGrants());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/grants') {
        const body = await readJsonBody<CreateAgentGrantInput>(req);
        const label = typeof body.label === 'string' ? body.label.trim() : '';
        if (!label) {
          sendJson(res, 400, { error: 'label is required' });
          return;
        }
        if (body.scopeKind !== 'quest' && body.scopeKind !== 'project' && body.scopeKind !== 'task') {
          sendJson(res, 400, { error: 'scopeKind must be quest, project, or task' });
          return;
        }
        if (body.scopeKind === 'project') {
          const pId = body.projectId?.trim();
          if (!pId || !store.getProject(pId)) {
            sendJson(res, 400, { error: 'valid projectId is required for project-scoped grant' });
            return;
          }
        }
        if (body.scopeKind === 'task') {
          const tId = body.taskId?.trim();
          if (!tId || !store.getTask(tId)) {
            sendJson(res, 400, { error: 'valid taskId is required for task-scoped grant' });
            return;
          }
        }
        const validated = validateGrantableOperations(body.allowedOperations);
        if (!validated.ok) {
          operationEngine.auditExternalExecution({
            caller: humanCaller!,
            operationId: 'auth.manage_grants',
            targetId: body.projectId ?? body.taskId,
            decision: 'deny',
            outcome: 'denied',
            reasonCode: 'operation_not_grantable_to_agent',
            params: { label, scopeKind: body.scopeKind, allowedOperations: body.allowedOperations },
            secretsToRedact: [token, initialBootstrapCode],
          });
          sendJson(res, 403, { error: validated.error });
          return;
        }
        const isolationBoundary =
          body.isolationBoundary === 'same_os_user_unisolated'
            ? 'same_os_user_unisolated'
            : 'controlled_tool';
        const created = store.createOperationGrant({
          label,
          scopeKind: body.scopeKind,
          ...(body.scopeKind === 'project' && body.projectId ? { projectId: body.projectId.trim() } : {}),
          ...(body.scopeKind === 'task' && body.taskId ? { taskId: body.taskId.trim() } : {}),
          allowedOperations: validated.normalized,
          isolationBoundary,
          ...(typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)
            ? { expiresAt: body.expiresAt }
            : {}),
        });
        operationEngine.auditExternalExecution({
          caller: humanCaller!,
          operationId: 'auth.manage_grants',
          targetId: created.grant.id,
          decision: 'allow',
          outcome: 'succeeded',
          params: {
            action: 'create',
            label: created.grant.label,
            scopeKind: created.grant.scopeKind,
            projectId: created.grant.projectId,
            taskId: created.grant.taskId,
            allowedOperations: created.grant.allowedOperations,
            isolationBoundary: created.grant.isolationBoundary,
          },
          secretsToRedact: [created.token, token, initialBootstrapCode],
        });
        sendJson(res, 201, created);
        return;
      }

      const revokeGrantMatch = pathname.match(/^\/api\/auth\/grants\/([^/]+)$/);
      if (req.method === 'DELETE' && revokeGrantMatch) {
        const grantId = decodeURIComponent(revokeGrantMatch[1]);
        const revoked = store.revokeOperationGrant(grantId);
        if (!revoked) {
          sendJson(res, 404, { error: 'grant_not_found' });
          return;
        }
        operationEngine.auditExternalExecution({
          caller: humanCaller!,
          operationId: 'auth.manage_grants',
          targetId: grantId,
          decision: 'allow',
          outcome: 'succeeded',
          params: { action: 'revoke', grantId },
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, { revoked: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/sessions/revoke') {
        if (!humanCaller?.grantId) {
          sendJson(res, 400, { error: 'not_a_revocable_human_session' });
          return;
        }
        const revoked = store.revokeHumanSession(humanCaller.grantId);
        for (const [ws, sessionId] of wsSessionMap.entries()) {
          if (sessionId === humanCaller.grantId) {
            ws.close(4001, 'session_revoked');
            sockets.delete(ws);
            wsSessionMap.delete(ws);
          }
        }
        sendJson(res, 200, { revoked });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/sessions/rotate') {
        if (!humanCaller?.grantId) {
          sendJson(res, 400, { error: 'not_a_revocable_human_session' });
          return;
        }
        const previousSessionId = humanCaller.grantId;
        store.revokeHumanSession(previousSessionId);
        const staleSockets: WebSocket[] = [];
        for (const [ws, sessionId] of wsSessionMap.entries()) {
          if (sessionId === previousSessionId) {
            staleSockets.push(ws);
            sockets.delete(ws);
            wsSessionMap.delete(ws);
          }
        }
        const { session, token: nextToken } = store.createHumanSession('desktop-rotated');
        sendJson(res, 200, { sessionId: session.id, token: nextToken });
        // Close superseded WS sockets after the HTTP 200 response flushes so Desktop Main
        // can deliver the rotated token over private IPC before or alongside 4001.
        setImmediate(() => {
          for (const ws of staleSockets) {
            try {
              ws.close(4001, 'session_rotated');
            } catch {
              // ignore already-closed sockets
            }
          }
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/snapshot') {
        if (availabilityCache.size === 0) {
          await probeAndCacheAvailability({ refresh: false, broadcastUpdate: false });
        }
        sendJson(res, 200, buildSnapshot());
        return;
      }

      const changeRoute = pathname.match(/^\/api\/assistant\/changes(?:\/([^/]+)\/(approve|refresh))?$/);
      if (req.method === 'POST' && changeRoute) {
        if (!changes) throw new HttpError(503, '未启用隔离审批，请先配置受信身份与执行授权');
        const body = await readJsonBody<TrackChangeInput | ApproveChangeInput>(req);
        const caller = authenticateHumanBearer(extractBearer(req));
        if (!caller?.grantId) throw new HttpError(401, 'unauthorized');
        const [, id, action] = changeRoute;
        try {
          const result = action === 'approve'
            ? await changes.approve(caller.grantId, id, body as ApproveChangeInput)
            : action === 'refresh'
              ? await changes.refresh(id, caller.grantId)
              : await changes.track(caller.grantId, body as TrackChangeInput);
          sendJson(res, 200, result);
        } catch (error) {
          operationEngine.auditExternalExecution({
            caller, operationId: 'task.resolve_approval', decision: 'deny', outcome: 'denied',
            reasonCode: 'change_request_rejected', params: { action: action ?? 'track' },
          });
          if (error instanceof ChangeError) throw new HttpError(error.status, error.message);
          throw new HttpError(502, '无法核实变更，请检查平台连接与授权');
        }
        return;
      }

      const resolveReport = pathname.match(/^\/api\/assistant\/reports\/([^/]+)\/resolve$/);
      if (req.method === 'POST' && resolveReport) {
        const input = await readJsonBody<ResolveAssistantReportInput>(req);
        const caller = authenticateHumanBearer(extractBearer(req));
        if (!caller) throw new HttpError(401, 'unauthorized');
        const id = decodeURIComponent(resolveReport[1]);
        const { result, wake } = reports.resolve(id, input, caller.principalId, taskId => {
          operationEngine.auditExternalExecution({
            caller, operationId: 'task.send_message', targetId: taskId, decision: 'allow', outcome: 'succeeded',
            idempotencyKey: input.clientMsgId, params: { reportId: id, action: input.action },
          });
        });
        if (wake) drainTaskQueue(wake);
        sendJson(res, 200, result);
        return;
      }

      const requestDispatch = pathname.match(/^\/api\/assistant\/conversations\/([^/]+)\/dispatches$/);
      const resumeDispatch = pathname.match(/^\/api\/assistant\/dispatches\/([^/]+)\/resume$/);
      if (req.method === 'POST' && (requestDispatch || resumeDispatch)) {
        const body = await readJsonBody<AssistantDispatchInput>(req);
        if (!authenticateHumanBearer(extractBearer(req))) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        if (requestDispatch) {
          sendJson(res, 200, await dispatchService.request(decodeURIComponent(requestDispatch[1]), body));
        } else if (!body || Object.keys(body).length) {
          sendJson(res, 400, { error: 'unexpected_dispatch_parameters' });
        } else {
          sendJson(res, 200, await dispatchService.resume(decodeURIComponent(resumeDispatch![1]), humanCaller!));
        }
        return;
      }

      if (await assistantService.handleRequest(req, res, pathname, url)) {
        return;
      }

      if (req.method === 'GET' && pathname === '/api/agents/availability') {
        const refresh = url.searchParams.get('refresh') === '1';
        const roleId = url.searchParams.get('roleId') ?? undefined;
        const opRes = await operationEngine.execute<AgentAvailability[]>({
          caller: humanCaller!,
          operationId: refresh ? 'agent.recheck_availability' : 'agent.list_availability',
          params: roleId ? { roleId } : {},
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, opRes.result ?? []);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/agents/availability/recheck') {
        const body = await readJsonBody<{ roleId?: string }>(req).catch(() => ({} as { roleId?: string }));
        const opRes = await operationEngine.execute<AgentAvailability[]>({
          caller: humanCaller!,
          operationId: 'agent.recheck_availability',
          params: body.roleId ? { roleId: body.roleId } : {},
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, opRes.result ?? []);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/maintenance/legacy-demo') {
        sendJson(res, 200, store.inspectLegacyDemoData());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/maintenance/legacy-demo/cleanup') {
        const body = await readJsonBody<{ confirm?: boolean }>(req).catch(() => ({} as { confirm?: boolean }));
        try {
          const opRes = await operationEngine.execute<LegacyDemoCleanupResult>({
            caller: humanCaller!,
            operationId: 'maintenance.cleanup_legacy_demo',
            params: { ...(body.confirm !== undefined ? { confirm: body.confirm } : {}) },
            secretsToRedact: [token, initialBootstrapCode],
          });
          sendJson(res, 200, opRes.result);
        } catch (err) {
          if (err instanceof OperationError) {
            sendJson(res, err.status, {
              error: err.message,
              code: err.code,
              ...(err.auditId ? { auditId: err.auditId } : {}),
            });
          } else {
            throw err;
          }
        }
        return;
      }

      const roleModelsMatch = pathname.match(/^\/api\/roles\/([^/]+)\/models$/);
      if (req.method === 'GET' && roleModelsMatch) {
        const roleId = decodeURIComponent(roleModelsMatch[1]);
        const taskIdParam = url.searchParams.get('taskId')?.trim() || undefined;
        let role: AgentRole | undefined;
        if (taskIdParam) {
          const task = store.getTask(taskIdParam);
          if (!task) {
            sendJson(res, 404, { error: 'task_not_found' });
            return;
          }
          role = resolveTaskMemberRole(task, roleId);
        } else {
          role = store.getRole(roleId);
        }
        if (!role) {
          sendJson(res, 404, { error: 'role_not_found' });
          return;
        }
        if (!isRoleEnabled(role)) {
          sendJson(res, 400, {
            error: 'mock_role_disabled: 正式环境不再提供 Demo Bot / Mock 角色',
          });
          return;
        }
        const refresh = url.searchParams.get('refresh') === '1';
        try {
          const catalog = await getRoleModels(role, refresh);
          sendJson(res, 200, catalog);
        } catch (err) {
          sendJson(res, 500, { error: formatModelDiscoveryError(err) });
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/providers/gitlab/config') {
        sendJson(res, 200, gitlabCreds.getPublicView(getEnabledRoles()));
        return;
      }

      if (req.method === 'PUT' && pathname === '/api/providers/gitlab/config') {
        const body = await readJsonBody<SaveGitLabConfigInput>(req);
        const secretValues = [
          token,
          initialBootstrapCode,
          ...collectGitLabConfigSecrets(body),
        ];
        if (hasNonEmptyPersonalPat((body as { personalPat?: unknown }).personalPat)) {
          operationEngine.auditExternalExecution({
            caller: humanCaller!,
            operationId: 'provider.gitlab.save_config',
            decision: 'deny',
            outcome: 'denied',
            reasonCode: GITLAB_PERSONAL_PAT_RETIRED_CODE,
            params: body as unknown as Record<string, unknown>,
            secretsToRedact: secretValues,
          });
          sendJson(res, 403, {
            error: GITLAB_PERSONAL_PAT_RETIRED_MESSAGE,
            code: GITLAB_PERSONAL_PAT_RETIRED_CODE,
          });
          return;
        }
        gitlabCreds.update(body);
        operationEngine.auditExternalExecution({
          caller: humanCaller!,
          operationId: 'provider.gitlab.save_config',
          decision: 'allow',
          outcome: 'succeeded',
          params: body as unknown as Record<string, unknown>,
          secretsToRedact: secretValues,
        });
        sendJson(res, 200, gitlabCreds.getPublicView(getEnabledRoles()));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/agent-groups') {
        sendJson(res, 200, store.getAgentGroups());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/agent-groups') {
        const body = await readJsonBody<CreateAgentGroupInput>(req);
        if (!body.name?.trim() || !body.clientMsgId) {
          sendJson(res, 400, { error: 'name and clientMsgId are required' });
          return;
        }
        const idem = resolveScopedRouteIdempotent<AgentGroup>(body.clientMsgId, 'agent_group.create');
        if (idem.hit) {
          sendJson(res, 200, idem.response);
          return;
        }
        if (!Array.isArray(body.members) || body.members.length === 0) {
          sendJson(res, 400, { error: 'at least one member is required' });
          return;
        }
        const validated = validateMembers(body.members);
        const now = Date.now();
        const group: AgentGroup = {
          id: `group-${randomUUID().slice(0, 8)}`,
          name: body.name.trim(),
          ...(body.description?.trim() ? { description: body.description.trim() } : {}),
          members: validated.map((v) => v.member),
          createdAt: now,
          updatedAt: now,
        };
        broadcast(store.upsertAgentGroup(group));
        store.saveIdempotent(body.clientMsgId, group, idem.fingerprint);
        sendJson(res, 201, group);
        return;
      }

      const groupMatch = pathname.match(/^\/api\/agent-groups\/([^/]+)$/);
      if (groupMatch) {
        const groupId = decodeURIComponent(groupMatch[1]);
        if (req.method === 'PATCH') {
          const existing = store.getAgentGroup(groupId);
          if (!existing) {
            sendJson(res, 404, { error: 'agent_group_not_found' });
            return;
          }
          const body = await readJsonBody<UpdateAgentGroupInput>(req);
          if (body.name !== undefined) {
            if (!body.name.trim()) {
              sendJson(res, 400, { error: 'name cannot be empty' });
              return;
            }
            existing.name = body.name.trim();
          }
          if (body.description !== undefined) {
            existing.description = body.description.trim() || undefined;
          }
          if (body.members !== undefined) {
            if (!Array.isArray(body.members) || body.members.length === 0) {
              sendJson(res, 400, { error: 'at least one member is required' });
              return;
            }
            existing.members = validateMembers(body.members).map((v) => v.member);
          }
          broadcast(store.upsertAgentGroup(existing));
          sendJson(res, 200, existing);
          return;
        }
        if (req.method === 'DELETE') {
          const ev = store.deleteAgentGroup(groupId);
          if (!ev) {
            sendJson(res, 404, { error: 'agent_group_not_found' });
            return;
          }
          broadcast(ev);
          sendJson(res, 200, { deleted: true });
          return;
        }
      }

      // M3.5.3 Projects management routes (routed through unified operation engine)
      if (req.method === 'GET' && pathname === '/api/projects') {
        const opRes = await operationEngine.execute<Project[]>({
          caller: humanCaller!,
          operationId: 'project.list',
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, opRes.result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/projects') {
        const body = await readJsonBody<BindProjectInput>(req);
        if (!body.rootPath?.trim() || !body.clientMsgId) {
          sendJson(res, 400, { error: 'rootPath and clientMsgId are required' });
          return;
        }
        const { clientMsgId, ...bindParams } = body;
        const opRes = await operationEngine.execute<Project>({
          caller: humanCaller!,
          operationId: 'project.bind',
          params: bindParams as unknown as Record<string, unknown>,
          idempotencyKey: clientMsgId,
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, opRes.deduplicated ? 200 : 201, opRes.result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/projects/clone') {
        const body = await readJsonBody<CloneProjectInput>(req);
        if (!body.remoteUrl?.trim() || !body.targetPath?.trim() || !body.clientMsgId) {
          sendJson(res, 400, { error: 'remoteUrl, targetPath and clientMsgId are required' });
          return;
        }
        const { clientMsgId, ...cloneParams } = body;
        const opRes = await operationEngine.execute<Project>({
          caller: humanCaller!,
          operationId: 'project.clone',
          params: cloneParams as unknown as Record<string, unknown>,
          idempotencyKey: clientMsgId,
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, opRes.deduplicated ? 200 : 201, opRes.result);
        return;
      }

      const projectMergePolicyMatch = pathname.match(/^\/api\/projects\/([^/]+)\/merge-policy$/);
      if (req.method === 'PATCH' && projectMergePolicyMatch) {
        const projectId = decodeURIComponent(projectMergePolicyMatch[1]);
        const body = await readJsonBody<UpdateProjectMergePolicyInput>(req);
        const opRes = await operationEngine.execute<Project>({
          caller: humanCaller!,
          operationId: 'project.update_merge_policy',
          targetId: projectId,
          params: { githubMergePolicy: body.githubMergePolicy },
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, opRes.result);
        return;
      }

      const projectItemMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projectItemMatch) {
        const projectId = decodeURIComponent(projectItemMatch[1]);
        if (req.method === 'GET') {
          const opRes = await operationEngine.execute<Project>({
            caller: humanCaller!,
            operationId: 'project.read',
            targetId: projectId,
            secretsToRedact: [token, initialBootstrapCode],
          });
          sendJson(res, 200, opRes.result);
          return;
        }
        if (req.method === 'PATCH') {
          const body = await readJsonBody<RenameProjectInput>(req);
          const opRes = await operationEngine.execute<Project>({
            caller: humanCaller!,
            operationId: 'project.rename',
            targetId: projectId,
            params: { name: body.name },
            secretsToRedact: [token, initialBootstrapCode],
          });
          sendJson(res, 200, opRes.result);
          return;
        }
        if (req.method === 'DELETE') {
          const clientMsgId =
            url.searchParams.get('clientMsgId')?.trim() || `del-${projectId}-${randomUUID().slice(0, 8)}`;
          const opRes = await operationEngine.execute<{
            removed: boolean;
            projectId: string;
            detachedTaskIds: string[];
          }>({
            caller: humanCaller!,
            operationId: 'project.remove',
            targetId: projectId,
            idempotencyKey: clientMsgId,
            secretsToRedact: [token, initialBootstrapCode],
          });
          sendJson(res, 200, opRes.result);
          return;
        }
      }

      const taskProjectMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/project$/);
      if (req.method === 'PATCH' && taskProjectMatch) {
        const taskId = decodeURIComponent(taskProjectMatch[1]);
        const body = await readJsonBody<AssignTaskProjectInput>(req);
        const opRes = await operationEngine.execute<Task>({
          caller: humanCaller!,
          operationId: 'task.assign_project',
          targetId: taskId,
          params: { projectId: body.projectId ?? null },
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, opRes.result);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/tasks') {
        const listParams: Record<string, unknown> = {};
        const projectIdParam = url.searchParams.get('projectId');
        const statusParam = url.searchParams.get('status');
        const tagParam = url.searchParams.get('tag');
        const queryParam = url.searchParams.get('query');
        if (projectIdParam !== null) listParams.projectId = projectIdParam;
        if (statusParam !== null) listParams.status = statusParam;
        if (tagParam !== null) listParams.tag = tagParam;
        if (queryParam !== null) listParams.query = queryParam;
        const opRes = await operationEngine.execute<Task[]>({
          caller: humanCaller!,
          operationId: 'task.list',
          params: listParams,
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, opRes.result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/tasks') {
        const body = await readJsonBody<CreateTaskInput>(req);
        if (!body.title?.trim() || !body.clientMsgId) {
          sendJson(res, 400, { error: 'title and clientMsgId are required' });
          return;
        }
        // M2b: Bidirectional cross-route idempotency guard without regressing to coarse caching.
        // The raw clientMsgId marker reserves the key for task.create by this caller so other routes
        // (e.g. POST /api/agent-groups, sendMessage) reject reuse with 409, while full actor+params
        // verification still runs inside operationEngine.execute.
        const taskCreateMarker = computeIdempotencyFingerprint({
          op: 'task.create.marker',
          actorId: humanCaller!.principalId,
        });
        if (inFlightIdempotency.has(body.clientMsgId) || inFlightSpawnIdempotency.has(body.clientMsgId)) {
          sendJson(res, 409, { error: 'idempotency_conflict: clientMsgId 正在被其他任务或操作使用' });
          return;
        }
        const rawEntry = store.getIdempotentEntry(body.clientMsgId);
        if (rawEntry && rawEntry.fingerprint !== taskCreateMarker) {
          sendJson(res, 409, { error: 'idempotency_conflict: clientMsgId 已被其他任务或操作占用' });
          return;
        }

        const { clientMsgId, ...taskParams } = body;
        const opRes = await operationEngine.execute<Task>({
          caller: humanCaller!,
          operationId: 'task.create',
          params: taskParams as unknown as Record<string, unknown>,
          idempotencyKey: clientMsgId,
          secretsToRedact: [token, initialBootstrapCode],
        });
        if (!rawEntry) {
          store.saveIdempotent(
            body.clientMsgId,
            { op: 'task.create', taskId: opRes.result!.id },
            taskCreateMarker,
          );
        }
        sendJson(res, opRes.deduplicated ? 200 : 201, opRes.result);
        return;
      }

      // Spawn a linked downstream task (TaskLink) inheriting upstream context & artifacts
      const spawnMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/spawn$/);
      if (req.method === 'POST' && spawnMatch) {
        const fromTaskId = decodeURIComponent(spawnMatch[1]);
        const parentTask = store.getTask(fromTaskId);
        if (!parentTask) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<SpawnTaskInput>(req);
        if (!body.title?.trim() || !body.clientMsgId) {
          sendJson(res, 400, { error: 'title and clientMsgId are required' });
          return;
        }
        const spawnSemantic = {
          title: body.title.trim(),
          description: body.description?.trim() ?? '',
          tags: (body.tags ?? ['开发']).map((t) => t.trim()).filter(Boolean),
          projectIdMode:
            body.projectId === undefined
              ? 'inherit'
              : body.projectId === null
                ? 'standalone'
                : 'explicit',
          projectId:
            typeof body.projectId === 'string' && body.projectId.trim()
              ? body.projectId.trim()
              : null,
          relation: body.relation ?? 'spawns',
          createWorktree: Boolean(body.createWorktree),
          roleId: body.roleId?.trim() || null,
          model: body.model?.trim() || null,
          reasoningEffort: body.reasoningEffort?.trim() || null,
          agentGroupId: body.agentGroupId?.trim() || null,
          members: body.members ?? null,
        };
        const idem = resolveScopedRouteIdempotent<
          { task: Task; link: TaskLink } | { __questPendingSpawn: true; taskId: string; linkId: string }
        >(body.clientMsgId, 'task.spawn', fromTaskId, spawnSemantic, {
          allowInFlightSpawn: true,
        });
        const isPendingSpawnRecord = (
          val: unknown,
        ): val is { __questPendingSpawn: true; taskId: string; linkId: string } =>
          Boolean(
            val &&
              typeof val === 'object' &&
              (val as Record<string, unknown>).__questPendingSpawn === true &&
              typeof (val as Record<string, unknown>).taskId === 'string' &&
              typeof (val as Record<string, unknown>).linkId === 'string',
          );

        if (idem.hit && !isPendingSpawnRecord(idem.response)) {
          sendJson(res, 200, idem.response);
          return;
        }

        const inflightSpawn = inFlightSpawnIdempotency.get(body.clientMsgId);
        if (inflightSpawn) {
          if (inflightSpawn.fingerprint !== idem.fingerprint) {
            sendJson(res, 409, { error: 'idempotency_conflict: clientMsgId 正在被不同参数的派生请求使用' });
            return;
          }
          const settled = await inflightSpawn.promise;
          sendJson(res, settled.status, settled.body);
          return;
        }

        const { resolvedMembers, participants } = resolveTaskMembersAndParticipants(
          body,
          pickDefaultFallbackRoleId(),
        );

        let spawnedProjectId: string | undefined;
        let spawnedCwd = parentTask.cwd;
        if (body.projectId === null) {
          spawnedProjectId = undefined;
        } else if (typeof body.projectId === 'string' && body.projectId.trim()) {
          const proj = store.getProject(body.projectId.trim());
          if (!proj) {
            sendJson(res, 404, { error: 'project_not_found' });
            return;
          }
          spawnedProjectId = proj.id;
          spawnedCwd = proj.rootPath;
        } else if (parentTask.projectId) {
          const parentProj = store.getProject(parentTask.projectId);
          if (parentProj) {
            spawnedProjectId = parentProj.id;
            spawnedCwd = parentProj.rootPath;
          }
        }

        const runSpawn = async (): Promise<{ status: number; body: unknown }> => {
          const createWorktreeFn = opts.createWorktree ?? createTaskWorktree;
          const pendingRecord =
            idem.hit && isPendingSpawnRecord(idem.response) ? idem.response : undefined;

          let task: Task | undefined;
          let link: TaskLink | undefined;
          let isRetryOfExisting = false;

          if (pendingRecord) {
            const existingTask = store.getTask(pendingRecord.taskId);
            const existingLink = store.getLinks().find((l) => l.id === pendingRecord.linkId);
            if (existingTask && existingLink) {
              task = existingTask;
              link = existingLink;
              isRetryOfExisting = true;
            }
          }

          if (!task || !link) {
            if (body.createWorktree) {
              const repoPath = spawnedCwd || process.cwd();
              const gitInfo = await detectGitRepository(repoPath);
              if (!gitInfo.isGitRepo) {
                return {
                  status: 400,
                  body: {
                    error:
                      'not_a_git_repository: 当前目录不是 Git 仓库，无法在派生时创建独立 Worktree；请取消勾选独立 Worktree 或改用 Git 项目后重试。',
                  },
                };
              }
            }

            const spawnedMemberProfiles = snapshotProfilesForRoles(
              resolvedMembers.map((m) => m.role),
            );
            const createdTask = store.createTask({
              ...(spawnedProjectId ? { projectId: spawnedProjectId } : {}),
              ...(body.createWorktree ? { worktreeRequired: true } : {}),
              tags: body.tags ?? ['开发'],
              title: body.title.trim(),
              description:
                body.description?.trim() ||
                `由上游任务 ${parentTask.code}（${parentTask.title}）派生。\n\n上游说明：${parentTask.description}`,
              cwd: spawnedCwd,
              participants,
              ...(spawnedMemberProfiles.length > 0 ? { memberProfiles: spawnedMemberProfiles } : {}),
              inheritedArtifacts: parentTask.artifacts,
            });
            const createdLink = store.createLink(fromTaskId, createdTask.task.id, body.relation ?? 'spawns');
            task = createdTask.task;
            link = createdLink.link;

            // Reserve the exact clientMsgId directly in SQLite (no internal prefix key) BEFORE
            // any async worktree creation so other routes get 409 and retries/restarts reuse this task.
            store.saveIdempotent(
              body.clientMsgId,
              { __questPendingSpawn: true, taskId: task.id, linkId: link.id },
              idem.fingerprint,
            );

            const createdSessions: AgentSession[] = [];
            const existingRoleIds = new Set(store.getTaskSessions(task.id).map((s) => s.roleId));
            for (const { role, member } of resolvedMembers) {
              if (existingRoleIds.has(role.id)) continue;
              existingRoleIds.add(role.id);
              createdSessions.push({
                id: `sess-${randomUUID().slice(0, 8)}`,
                taskId: task.id,
                roleId: role.id,
                roleName: role.name,
                runtimeKind: role.runtimeKind,
                ...(member.model ? { model: member.model } : {}),
                ...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {}),
                ...(member.responsibility ? { responsibility: member.responsibility } : {}),
                status: 'idle',
                updatedAt: Date.now(),
              });
            }

            if (body.createWorktree) {
              pendingWorktreeOps.add(task.id);
            }
            broadcast(createdTask.event);
            broadcast(createdLink.event);
            for (const session of createdSessions) {
              broadcast(store.upsertSession(session));
            }
          } else if (body.createWorktree && (!task.worktree || task.worktree.archived)) {
            if (pendingWorktreeOps.has(task.id)) {
              return {
                status: 409,
                body: {
                  error:
                    'worktree_operation_in_progress: 当前任务正在创建或归档 Worktree，请稍候完成后再重试。',
                },
              };
            }
            pendingWorktreeOps.add(task.id);
          }

          let finalTask = task;
          if (body.createWorktree && (!task.worktree || task.worktree.archived)) {
            try {
              const repoPath = resolveTaskBaseCwd(task);
              const { worktree, setupRan } = await createWorktreeFn({
                taskId: task.id,
                code: task.code,
                title: task.title,
                repoPath,
                worktreesRoot: opts.worktreesRoot,
              });
              const latestTask = store.getTask(task.id) ?? task;
              latestTask.worktree = {
                ...worktree,
                instanceId: worktree.instanceId ?? `wt-${randomUUID().slice(0, 12)}`,
              };
              delete latestTask.worktreeError;
              broadcast(store.upsertTask(latestTask));
              evictMismatchedIdleHandles(task.id, worktree.path);
              const noteMsg: ChannelMessage = {
                id: `msg-${randomUUID().slice(0, 8)}`,
                taskId: latestTask.id,
                channelId: `ch-${latestTask.id}`,
                authorId: 'system',
                authorName: 'Quest Daemon',
                kind: 'process',
                content: `已创建 Worktree (${worktree.branch})${setupRan ? ' 并执行了 .quest/setup.sh' : ''}`,
                processSummary: `已创建 Worktree (${worktree.branch})${setupRan ? ' 并执行了 .quest/setup.sh' : ''}`,
                createdAt: Date.now(),
              };
              broadcast(store.appendMessage(noteMsg));
              finalTask = latestTask;
            } catch (err) {
              const safe = formatSafeWorktreeError(err, 'create');
              const latestTask = store.getTask(task.id) ?? task;
              latestTask.worktreeRequired = true;
              latestTask.worktreeError = safe.message;
              broadcast(store.upsertTask(latestTask));
              const errMsg: ChannelMessage = {
                id: `msg-${randomUUID().slice(0, 8)}`,
                taskId: latestTask.id,
                channelId: `ch-${latestTask.id}`,
                authorId: 'system',
                authorName: 'Quest Daemon',
                kind: 'system',
                content: `${safe.message}（已阻止回退至原目录执行，修复后可重试）`,
                createdAt: Date.now(),
              };
              broadcast(store.appendMessage(errMsg));
              return {
                status: 422,
                body: {
                  error: safe.message,
                  code: safe.code,
                  taskId: latestTask.id,
                },
              };
            } finally {
              pendingWorktreeOps.delete(task.id);
              drainTaskQueue(task.id);
            }
          }

          const result = { task: finalTask, link };
          store.saveIdempotent(body.clientMsgId, result, idem.fingerprint);
          return { status: isRetryOfExisting ? 200 : 201, body: result };
        };

        const spawnPromise = runSpawn();
        inFlightSpawnIdempotency.set(body.clientMsgId, {
          fingerprint: idem.fingerprint,
          promise: spawnPromise,
        });
        try {
          const settled = await spawnPromise;
          sendJson(res, settled.status, settled.body);
        } finally {
          inFlightSpawnIdempotency.delete(body.clientMsgId);
        }
        return;
      }

      const addMemberMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/members$/);
      if (req.method === 'POST' && addMemberMatch) {
        const taskId = decodeURIComponent(addMemberMatch[1]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<AddTaskMemberInput>(req);
        const existingRoles = getTaskMemberRoles(taskId);
        const [{ role, member }] = validateMembers([body], existingRoles);

        const nextMemberProfiles = snapshotPinnedExistingMembers(task, existingRoles);
        const [addedProfile] = snapshotProfilesForRoles([role]);
        if (addedProfile && !nextMemberProfiles.some((p) => p.id === addedProfile.id)) {
          nextMemberProfiles.push(addedProfile);
        }
        if (nextMemberProfiles.length > 0) {
          task.memberProfiles = nextMemberProfiles;
        }

        const hasParticipant = task.participants.some((p) => p.type === 'agent_role' && p.id === role.id);
        if (!hasParticipant) {
          task.participants.push({
            type: 'agent_role',
            id: role.id,
            name: role.name,
            ...(member.responsibility ? { responsibility: member.responsibility, badge: member.responsibility } : {}),
          });
        }
        broadcast(store.upsertTask(task));

        const session: AgentSession = {
          id: `sess-${randomUUID().slice(0, 8)}`,
          taskId: task.id,
          roleId: role.id,
          roleName: role.name,
          runtimeKind: role.runtimeKind,
          ...(member.model ? { model: member.model } : {}),
          ...(member.reasoningEffort ? { reasoningEffort: member.reasoningEffort } : {}),
          ...(member.responsibility ? { responsibility: member.responsibility } : {}),
          status: 'idle',
          updatedAt: Date.now(),
        };
        broadcast(store.upsertSession(session));
        sendJson(res, 201, { task, session });
        return;
      }

      const reopenMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/sessions\/([^/]+)\/reopen$/);
      if (req.method === 'POST' && reopenMatch) {
        const taskId = decodeURIComponent(reopenMatch[1]);
        const roleId = decodeURIComponent(reopenMatch[2]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const role = assertTaskMember(taskId, roleId);
        const body = await readJsonBody<Partial<ReopenSessionInput>>(req);
        const expectedExternalSessionId =
          typeof body.expectedExternalSessionId === 'string'
            ? body.expectedExternalSessionId.trim()
            : '';
        if (!expectedExternalSessionId) {
          sendJson(res, 400, {
            error: 'expected_external_session_id_required: 必须提供 expectedExternalSessionId 以确认重开目标会话',
          });
          return;
        }
        const session = store.getTaskSessions(taskId).find((s) => s.roleId === role.id);
        if (!session) {
          sendJson(res, 404, { error: 'session_not_found' });
          return;
        }
        const activeRun = activeTaskRun.get(taskId);
        if (
          (activeRun && activeRun.roleId === role.id) ||
          Boolean(session.activeTurnId) ||
          session.status === 'working'
        ) {
          sendJson(res, 409, { error: 'session_busy: 当前会话正在执行，禁止重开' });
          return;
        }
        if (!session.recoveryError || !session.externalSessionId) {
          sendJson(res, 409, { error: 'session_not_in_recovery_error: 仅允许对恢复失败的原生会话执行重开' });
          return;
        }
        if (session.externalSessionId !== expectedExternalSessionId) {
          sendJson(res, 409, { error: 'stale_reopen_request: 会话上下文已变化，已忽略过期重开请求' });
          return;
        }

        const key = `${taskId}:${role.id}`;
        liveHandles.get(key)?.stop();
        liveHandles.delete(key);
        liveHandleCwds.delete(key);
        liveHandleGitIdentityFingerprints.delete(key);
        revokeAgentToolToken(taskId, role.id);

        session.externalSessionId = undefined;
        session.recoveryError = undefined;
        session.activeTurnId = undefined;
        session.contextInitialized = undefined;
        session.lastTaskContextHash = undefined;
        session.status = 'idle';
        session.statusDetail = '已重开新会话';
        broadcast(store.upsertSession(session));

        const sysMsg: ChannelMessage = {
          id: `msg-${randomUUID().slice(0, 8)}`,
          taskId,
          channelId: `ch-${taskId}`,
          authorId: 'system',
          authorName: 'Quest Daemon',
          kind: 'system',
          content: `已确认重开 ${role.name} 的原生会话。原有 Quest 频道历史已保留，之前的未送达消息不会自动重发，请按需发送新消息。`,
          createdAt: Date.now(),
        };
        broadcast(store.appendMessage(sysMsg));
        sendJson(res, 200, session);
        return;
      }

      const retryResumeMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/sessions\/([^/]+)\/retry-resume$/);
      if (req.method === 'POST' && retryResumeMatch) {
        const taskId = decodeURIComponent(retryResumeMatch[1]);
        const roleId = decodeURIComponent(retryResumeMatch[2]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const role = assertTaskMember(taskId, roleId);
        const session = store.getTaskSessions(taskId).find((s) => s.roleId === role.id);
        if (!session) {
          sendJson(res, 404, { error: 'session_not_found' });
          return;
        }
        if (pendingWorktreeOps.has(taskId)) {
          sendJson(res, 409, {
            error:
              'worktree_operation_in_progress: 当前任务正在创建或归档 Worktree，请稍候完成后再重试恢复会话。',
          });
          return;
        }
        const resumeTask = store.getTask(taskId);
        if (resumeTask && isWorktreeIsolationBlocked(resumeTask)) {
          sendJson(res, 409, {
            error:
              'worktree_required_not_ready: 该任务要求独立 Worktree 隔离，当前 Worktree 尚未就绪，禁止在原目录恢复会话；请先重试创建 Worktree。',
          });
          return;
        }
        const running = activeTaskRun.get(taskId);
        if (running || Boolean(session.activeTurnId) || session.status === 'working') {
          sendJson(res, 409, {
            error: running
              ? `task_busy: 当前任务已有 ${running.roleName} 正在执行，请稍后再重试恢复`
              : 'session_busy: 当前会话正在执行',
          });
          return;
        }
        if (!session.recoveryError || !session.externalSessionId) {
          sendJson(res, 409, { error: 'session_not_in_recovery_error: 当前会话未处于恢复失败状态' });
          return;
        }

        const directoryKey = canonicalPathKey(resolveTaskRoot(taskId)!);
        if (dispatchWaitersFor(directoryKey)) {
          sendJson(res, 409, { error: 'project_directory_busy: 同目录助理委派或前序任务执行中，请稍后恢复会话' });
          return;
        }
        const startupId = 'resuming-' + randomUUID();
        activeTaskRun.set(taskId, {
          roleId: role.id,
          roleName: role.name,
          runtimeKind: role.runtimeKind,
          startupId,
          directoryKey,
          cancelled: false,
        });
        try {
          const { session: resumed } = await ensureAgentHandle(taskId, role.id);
          resumed.activeTurnId = undefined;
          resumed.recoveryError = undefined;
          resumed.status = 'idle';
          resumed.statusDetail = '原生会话已恢复';
          broadcast(store.upsertSession(resumed));

          const sysMsg: ChannelMessage = {
            id: `msg-${randomUUID().slice(0, 8)}`,
            taskId,
            channelId: `ch-${taskId}`,
            authorId: 'system',
            authorName: 'Quest Daemon',
            kind: 'system',
            content: `${role.name} 原生会话已恢复。之前未送达的消息不会自动重发，请按需继续发送。`,
            createdAt: Date.now(),
          };
          broadcast(store.appendMessage(sysMsg));
          sendJson(res, 200, resumed);
        } catch (err) {
          const safeMsg = err instanceof SessionResumeError ? err.safeMessage : formatSessionRecoveryError(err);
          sendJson(res, 502, { error: safeMsg });
        } finally {
          if (activeTaskRun.get(taskId)?.startupId === startupId) {
            activeTaskRun.delete(taskId);
            drainTaskQueue(taskId);
          }
        }
        return;
      }

      // Read / Create / Archive Worktree for a task (routed through unified operation engine)
      const wtMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/worktree$/);
      if (req.method === 'GET' && wtMatch) {
        const taskId = decodeURIComponent(wtMatch[1]);
        const opRes = await operationEngine.execute<TaskWorktreeInfo>({
          caller: humanCaller!,
          operationId: 'worktree.read',
          targetId: taskId,
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, opRes.result);
        return;
      }

      if (req.method === 'POST' && wtMatch) {
        const taskId = decodeURIComponent(wtMatch[1]);
        const body = await readJsonBody<CreateWorktreeInput>(req);
        const { clientMsgId, ...wtParams } = body;
        const idempotencyKey =
          clientMsgId?.trim() ||
          url.searchParams.get('clientMsgId')?.trim() ||
          `wt-create-${taskId}-${randomUUID().slice(0, 8)}`;
        const opRes = await operationEngine.execute<Task>({
          caller: humanCaller!,
          operationId: 'worktree.create',
          targetId: taskId,
          params: wtParams as unknown as Record<string, unknown>,
          idempotencyKey,
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, opRes.deduplicated ? 200 : 201, opRes.result);
        return;
      }

      // Explicitly archive & remove Worktree
      if (req.method === 'DELETE' && wtMatch) {
        const taskId = decodeURIComponent(wtMatch[1]);
        const idempotencyKey =
          url.searchParams.get('clientMsgId')?.trim() ||
          `wt-archive-${taskId}-${randomUUID().slice(0, 8)}`;
        const opRes = await operationEngine.execute<Task>({
          caller: humanCaller!,
          operationId: 'worktree.archive',
          targetId: taskId,
          idempotencyKey,
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, opRes.result);
        return;
      }

      // List workspace / Worktree file tree
      const filesMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/files$/);
      if (req.method === 'GET' && filesMatch) {
        const root = resolveTaskRoot(decodeURIComponent(filesMatch[1]));
        if (!root) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const tree = await listWorkspaceFiles(root);
        sendJson(res, 200, { root, tree });
        return;
      }

      // Read a single workspace file + per-file git diff
      const fileMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/file$/);
      if (req.method === 'GET' && fileMatch) {
        const root = resolveTaskRoot(decodeURIComponent(fileMatch[1]));
        const relPath = url.searchParams.get('path') ?? '';
        if (!root) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        if (!relPath) {
          sendJson(res, 400, { error: 'path_required' });
          return;
        }
        try {
          const data = await readWorkspaceFile(root, relPath);
          sendJson(res, 200, data);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg === 'path_outside_workspace' ? 403 : 404;
          sendJson(res, code, { error: msg });
        }
        return;
      }

      // Full workspace git diff
      const diffMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/diff$/);
      if (req.method === 'GET' && diffMatch) {
        const root = resolveTaskRoot(decodeURIComponent(diffMatch[1]));
        if (!root) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const diff = await getWorkspaceDiff(root);
        sendJson(res, 200, { diff });
        return;
      }

      const statusMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/status$/);
      if (req.method === 'PATCH' && statusMatch) {
        const taskId = decodeURIComponent(statusMatch[1]);
        const body = await readJsonBody<UpdateTaskStatusInput>(req);
        const opRes = await operationEngine.execute<Task>({
          caller: humanCaller!,
          operationId: 'task.update_status',
          targetId: taskId,
          params: { status: body.status },
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, opRes.result);
        return;
      }

      const stepsMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/steps$/);
      if (req.method === 'PATCH' && stepsMatch) {
        const taskId = decodeURIComponent(stepsMatch[1]);
        const body = await readJsonBody<UpdateTaskStepsInput>(req);
        const opRes = await operationEngine.execute<Task>({
          caller: humanCaller!,
          operationId: 'task.update_steps',
          targetId: taskId,
          params: { steps: body.steps },
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, opRes.result);
        return;
      }

      const collabMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/collaboration$/);
      if (req.method === 'PATCH' && collabMatch) {
        const taskId = decodeURIComponent(collabMatch[1]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<UpdateTaskCollaborationInput>(req);
        const collab = normalizeTaskCollaboration(task.collaboration);

        if (body.maxAutoHandoffs !== undefined) {
          const parsedMax = Math.trunc(Number(body.maxAutoHandoffs));
          if (!Number.isFinite(parsedMax) || parsedMax < 1 || parsedMax > 100) {
            sendJson(res, 400, { error: 'invalid_max_auto_handoffs: 自动交接上限必须为 1 到 100 之间的整数' });
            return;
          }
          collab.maxAutoHandoffs = parsedMax;
        }
        if (body.resetCount) {
          collab.autoHandoffCount = 0;
        }
        if (typeof body.autoHandoffEnabled === 'boolean') {
          collab.autoHandoffEnabled = body.autoHandoffEnabled;
        }
        if (typeof body.paused === 'boolean') {
          if (!body.paused && collab.autoHandoffCount >= collab.maxAutoHandoffs) {
            sendJson(res, 409, {
              error: 'quota_exhausted: 自动交接额度已用完，请提高上限或重置计数后再恢复',
            });
            return;
          }
          collab.paused = body.paused;
          if (body.paused) {
            collab.pauseSource = 'user';
            collab.pauseReason = body.pauseReason?.trim() || '已由用户暂停';
          } else {
            collab.pauseSource = undefined;
            collab.pauseReason = undefined;
          }
        } else if (
          (body.resetCount || body.maxAutoHandoffs !== undefined) &&
          collab.autoHandoffCount < collab.maxAutoHandoffs &&
          (collab.pauseSource === 'quota' || collab.pauseReason?.includes('上限'))
        ) {
          collab.paused = false;
          collab.pauseSource = undefined;
          collab.pauseReason = undefined;
        }

        task.collaboration = collab;
        broadcast(store.upsertTask(task));
        sendJson(res, 200, task);
        return;
      }

      const sessionConfigMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/session-config$/);
      if (req.method === 'PATCH' && sessionConfigMatch) {
        const taskId = decodeURIComponent(sessionConfigMatch[1]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<UpdateSessionConfigInput>(req);
        if (!body.roleId) {
          sendJson(res, 400, { error: 'roleId is required' });
          return;
        }
        const role = assertTaskMember(taskId, body.roleId);
        let session = store.getTaskSessions(taskId).find((s) => s.roleId === role.id);
        if (!session) {
          session = {
            id: `sess-${randomUUID().slice(0, 8)}`,
            taskId,
            roleId: role.id,
            roleName: role.name,
            runtimeKind: role.runtimeKind,
            status: 'idle',
            updatedAt: Date.now(),
          };
        }
        const nextModel = 'model' in body ? body.model?.trim() || undefined : undefined;
        const nextEffort = 'reasoningEffort' in body ? body.reasoningEffort?.trim() || undefined : undefined;
        const nextResponsibility = 'responsibility' in body ? body.responsibility?.trim() || undefined : undefined;
        const applyConfigPatch = (target: AgentSession) => {
          if ('model' in body) target.model = nextModel;
          if ('reasoningEffort' in body) target.reasoningEffort = nextEffort;
          if ('responsibility' in body) target.responsibility = nextResponsibility;
        };
        applyConfigPatch(session);
        const handle = liveHandles.get(`${taskId}:${role.id}`);
        if (handle && (handle.isAlive?.() ?? true)) {
          await handle.setModelConfig?.({
            model: session.model,
            reasoningEffort: session.reasoningEffort,
          });
        }
        const latestSession = store.getTaskSessions(taskId).find((s) => s.roleId === role.id) ?? session;
        applyConfigPatch(latestSession);
        broadcast(store.upsertSession(latestSession));
        if ('responsibility' in body) {
          const latestTask = store.getTask(taskId);
          if (latestTask) {
            const pIdx = latestTask.participants.findIndex((p) => p.type === 'agent_role' && p.id === role.id);
            if (pIdx !== -1) {
              latestTask.participants[pIdx] = {
                ...latestTask.participants[pIdx],
                responsibility: nextResponsibility,
                badge: nextResponsibility,
              };
            } else {
              latestTask.participants.push({
                type: 'agent_role',
                id: role.id,
                name: role.name,
                ...(nextResponsibility ? { responsibility: nextResponsibility, badge: nextResponsibility } : {}),
              });
            }
            broadcast(store.upsertTask(latestTask));
          }
        }
        sendJson(res, 200, latestSession);
        return;
      }

      const interruptMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/interrupt$/);
      if (req.method === 'POST' && interruptMatch) {
        const taskId = decodeURIComponent(interruptMatch[1]);
        const { roleId, turnId } = await readJsonBody<{ roleId: string; turnId: string }>(req);
        const key = `${taskId}:${roleId}`;
        const run = activeTaskRun.get(taskId);
        const startup = run && run.roleId === roleId ? run : undefined;
        const handle = liveHandles.get(key);
        if (startup && startup.startupId === turnId) {
          startup.cancelled = true;
          const active = store.getTaskSessions(taskId).find(s => s.roleId === roleId)?.activeTurnId;
          if (!active || active === turnId) return sendJson(res, 202, { accepted: true });
          if (!handle?.interrupt) return sendJson(res, 409, { error: 'no_active_turn' });
          try {
            await handle.interrupt(active);
            return sendJson(res, 200, { accepted: true });
          } catch (error) {
            return sendJson(res, 409, { error: formatExecutionError(error, 'turn') });
          }
        }
        if (!turnId || !handle?.interrupt) return sendJson(res, 409, { error: 'no_active_turn' });
        try {
          await handle.interrupt(turnId);
          return sendJson(res, 200, { accepted: true });
        } catch (error) {
          return sendJson(res, 409, { error: formatExecutionError(error, 'turn') });
        }
      }

      const msgMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/messages$/);
      if (req.method === 'POST' && msgMatch) {
        const taskId = decodeURIComponent(msgMatch[1]);
        const body = await readJsonBody<SendMessageInput>(req);
        if (!body.content?.trim() || !body.clientMsgId) {
          sendJson(res, 400, { error: 'content and clientMsgId are required' });
          return;
        }
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }

        // Resolve structured recipients (M3.2) with backward compatibility for legacy targetRoleId.
        // Empty targetRoleIds (or omitting both targetRoleIds and targetRoleId) = record-only note, never wakes any agent.
        let rawRecipientIds: string[] = [];
        if (body.targetRoleIds !== undefined) {
          if (!Array.isArray(body.targetRoleIds)) {
            sendJson(res, 400, { error: 'targetRoleIds must be an array of role IDs' });
            return;
          }
          const deduped: string[] = [];
          for (const rawId of body.targetRoleIds) {
            if (typeof rawId !== 'string') {
              sendJson(res, 400, { error: 'targetRoleIds entries must be strings' });
              return;
            }
            const trimmed = rawId.trim();
            if (trimmed && !deduped.includes(trimmed)) deduped.push(trimmed);
          }
          if (body.targetRoleId?.trim()) {
            const legacyId = body.targetRoleId.trim();
            if (deduped.length !== 1 || deduped[0] !== legacyId) {
              sendJson(res, 400, { error: 'conflicting_target_roles: targetRoleId 与 targetRoleIds 不一致' });
              return;
            }
          }
          rawRecipientIds = deduped;
        } else if (body.targetRoleId?.trim()) {
          rawRecipientIds = [body.targetRoleId.trim()];
        }

        const recipientRoles: AgentRole[] = rawRecipientIds.map((rId) => assertTaskMember(taskId, rId));

        if (recipientRoles.length > 0 && pendingWorktreeOps.has(taskId)) {
          sendJson(res, 409, {
            error:
              'worktree_operation_in_progress: 当前任务正在创建或归档 Worktree，请稍候完成后再发送消息（草稿已保留）。',
          });
          return;
        }
        if (recipientRoles.length > 0 && isWorktreeIsolationBlocked(task)) {
          sendJson(res, 409, {
            error:
              'worktree_required_not_ready: 该任务要求独立 Worktree 隔离，当前 Worktree 尚未就绪，禁止回退至原目录执行；请先重试创建 Worktree。',
          });
          return;
        }

        // Resolve & validate same-task quoted messages (strict Task isolation)
        const quotes: ChannelMessageQuote[] = [];
        const normalizedQuoteIds: string[] = [];
        if (body.quoteMessageIds !== undefined) {
          if (!Array.isArray(body.quoteMessageIds)) {
            sendJson(res, 400, { error: 'quoteMessageIds must be an array of message IDs' });
            return;
          }
          const seenQuoteIds = new Set<string>();
          for (const rawQId of body.quoteMessageIds) {
            if (typeof rawQId !== 'string' || !rawQId.trim()) continue;
            const qId = rawQId.trim();
            if (seenQuoteIds.has(qId)) continue;
            seenQuoteIds.add(qId);
            const quotedMsg = store.getMessage(qId);
            if (!quotedMsg || quotedMsg.taskId !== taskId) {
              sendJson(res, 400, { error: 'invalid_quote_message: 引用消息不存在或不属于当前任务' });
              return;
            }
            normalizedQuoteIds.push(qId);
            quotes.push({
              messageId: quotedMsg.id,
              authorId: quotedMsg.authorId,
              authorName: quotedMsg.authorName,
              kind: quotedMsg.kind,
              excerpt: buildQuoteExcerpt(quotedMsg.content),
              createdAt: quotedMsg.createdAt,
            });
          }
        }

        const requestedMode: ChannelDeliveryMode =
          body.deliveryMode ?? (body.steerTurnId ? 'steer' : 'auto');
        if (!['auto', 'steer', 'queue'].includes(requestedMode)) {
          sendJson(res, 400, { error: 'invalid_delivery_mode: deliveryMode must be auto, steer, or queue' });
          return;
        }

        const trimmedContent = body.content.trim();
        const requestFingerprint = computeIdempotencyFingerprint({
          op: 'task.send_message',
          taskId,
          content: trimmedContent,
          targetRoleIds: recipientRoles.map((r) => r.id),
          quoteMessageIds: normalizedQuoteIds,
          deliveryMode: requestedMode,
          steerTurnId: body.steerTurnId?.trim() || null,
          model: body.model?.trim() || null,
          reasoningEffort: body.reasoningEffort?.trim() || null,
        });

        const cachedEntry = store.getIdempotentEntry<ChannelMessage>(body.clientMsgId);
        if (cachedEntry) {
          const matches = cachedEntry.fingerprint
            ? cachedEntry.fingerprint === requestFingerprint
            : isLegacyMessageCompatible(cachedEntry.response, {
                op: 'send_message',
                clientMsgId: body.clientMsgId,
                taskId,
                content: trimmedContent,
                targetRoleIds: recipientRoles.map((r) => r.id),
                quoteMessageIds: normalizedQuoteIds,
                deliveryMode: requestedMode,
              });
          if (!matches) {
            sendJson(res, 409, {
              error: 'idempotency_conflict: clientMsgId 已被其他任务、操作或不同请求内容占用',
            });
            return;
          }
          const latest = store.getMessage(cachedEntry.response.id) ?? cachedEntry.response;
          sendJson(res, 200, latest);
          return;
        }
        if (inFlightSpawnIdempotency.has(body.clientMsgId)) {
          sendJson(res, 409, { error: 'idempotency_conflict: clientMsgId 正在被其他任务或操作使用' });
          return;
        }
        const inflight = inFlightIdempotency.get(body.clientMsgId);
        if (inflight) {
          if (inflight.fingerprint !== requestFingerprint) {
            sendJson(res, 409, {
              error: 'idempotency_conflict: clientMsgId 正在被其他任务、操作或不同请求使用',
            });
            return;
          }
          const resolved = await inflight.promise;
          const latest = store.getMessage(resolved.id) ?? resolved;
          sendJson(res, 200, latest);
          return;
        }

        if (recipientRoles.length === 0) {
          if (body.steerTurnId || body.deliveryMode === 'steer') {
            sendJson(res, 400, { error: 'steer_requires_recipient: 追加指令必须指定收件人' });
            return;
          }
          const noteMsg: ChannelMessage = {
            id: `msg-${randomUUID().slice(0, 8)}`,
            taskId,
            channelId: `ch-${taskId}`,
            clientMsgId: body.clientMsgId,
            authorId: 'human',
            authorName: '你',
            kind: 'user',
            content: trimmedContent,
            targetRoleIds: [],
            ...(quotes.length > 0 ? { quotes } : {}),
            deliveries: [],
            createdAt: Date.now(),
          };
          broadcast(store.appendMessageWithDeliveries(noteMsg));
          store.saveIdempotent(body.clientMsgId, noteMsg, requestFingerprint);
          sendJson(res, 201, noteMsg);
          return;
        }

        const processMessagePromise = (async (): Promise<ChannelMessage> => {
          // Optional per-message model/effort update when targeting a single recipient
          if (recipientRoles.length === 1 && (body.model !== undefined || body.reasoningEffort !== undefined)) {
            const singleRole = recipientRoles[0];
            let targetSession = store.getTaskSessions(taskId).find((s) => s.roleId === singleRole.id);
            if (!targetSession) {
              targetSession = {
                id: `sess-${randomUUID().slice(0, 8)}`,
                taskId,
                roleId: singleRole.id,
                roleName: singleRole.name,
                runtimeKind: singleRole.runtimeKind,
                status: 'idle',
                updatedAt: Date.now(),
              };
            }
            if (body.model !== undefined) targetSession.model = body.model.trim() || undefined;
            if (body.reasoningEffort !== undefined) {
              targetSession.reasoningEffort = body.reasoningEffort.trim() || undefined;
            }
            broadcast(store.upsertSession(targetSession));
          }

          const now = Date.now();
          const msgId = `msg-${randomUUID().slice(0, 8)}`;
          const currentRun = activeTaskRun.get(taskId);

          // Automatic steering must not insert new work ahead of directory waiters.
          let steerFallbackDetail: string | undefined;
          if (currentRun?.dispatchWaiters?.size && requestedMode === 'auto' && !body.steerTurnId) {
            steerFallbackDetail = dispatchWaitDetail;
          } else if (requestedMode !== 'queue') {
            const singleRole = recipientRoles.length === 1 ? recipientRoles[0] : undefined;
            const singleKey = singleRole ? `${taskId}:${singleRole.id}` : '';
            const singleSession = singleRole
              ? store.getTaskSessions(taskId).find((s) => s.roleId === singleRole.id)
              : undefined;
            const handle = singleRole ? liveHandles.get(singleKey) : undefined;
            const activeTurnId = body.steerTurnId ?? singleSession?.activeTurnId;
            const isRealTurn =
              Boolean(activeTurnId) &&
              !activeTurnId!.startsWith('starting-') &&
              !activeTurnId!.startsWith('resuming-');
            const sameRoleRunning = Boolean(
              singleRole &&
                ((currentRun && currentRun.roleId === singleRole.id) ||
                  (body.steerTurnId && isRealTurn)),
            );

            if (singleRole && sameRoleRunning && isRealTurn && handle?.steer && activeTurnId) {
              const { prompt: steerPrompt } = buildDeliveryPrompt({
                task,
                recipientRole: singleRole,
                session: singleSession ?? {
                  id: '',
                  taskId,
                  roleId: singleRole.id,
                  roleName: singleRole.name,
                  runtimeKind: singleRole.runtimeKind,
                  status: 'working',
                  updatedAt: now,
                },
                sessions: store.getTaskSessions(taskId),
                roles: getTaskMemberRoles(taskId),
                messageContent: trimmedContent,
                quotes,
                isSteer: true,
              });

              // Persist message, delivering steer record, and idempotency BEFORE calling handle.steer
              // so crashes or local bookkeeping errors never lose evidence or allow blind replay.
              const steerDelivery: ChannelMessageDelivery = {
                id: `dlv-${randomUUID().slice(0, 8)}`,
                messageId: msgId,
                taskId,
                roleId: singleRole.id,
                roleName: singleRole.name,
                origin: 'human',
                status: 'delivering',
                requestedMode,
                deliveryMethod: 'steer',
                turnId: activeTurnId,
                statusDetail: '正在追加到当前回合',
                createdAt: now,
                updatedAt: now,
              };
              const steerMsg: ChannelMessage = {
                id: msgId,
                taskId,
                channelId: `ch-${taskId}`,
                clientMsgId: body.clientMsgId,
                authorId: 'human',
                authorName: '你',
                kind: 'user',
                content: trimmedContent,
                targetRoleIds: [singleRole.id],
                ...(quotes.length > 0 ? { quotes } : {}),
                deliveryMode: requestedMode,
                deliveries: [steerDelivery],
                createdAt: now,
              };
              broadcast(store.appendMessageWithDeliveries(steerMsg));
              store.saveIdempotent(body.clientMsgId, steerMsg, requestFingerprint);

              let steerDispatched = false;
              try {
                await handle.steer(activeTurnId, steerPrompt);
                steerDispatched = true;
                const deliveredUpdate = store.updateDelivery(steerDelivery.id, (d) => {
                  d.status = 'delivered';
                  d.deliveryMethod = 'steer';
                  d.turnId = activeTurnId;
                  d.deliveredAt = Date.now();
                  d.statusDetail = '已追加到当前回合';
                });
                if (deliveredUpdate) {
                  broadcast(deliveredUpdate.event);
                  return deliveredUpdate.message;
                }
                return store.getMessage(msgId) ?? steerMsg;
              } catch (err) {
                if (!steerDispatched && isDefiniteSteerNotDeliveredError(err)) {
                  if (requestedMode === 'auto' && !body.steerTurnId) {
                    const queuedUpdate = store.updateDelivery(
                      steerDelivery.id,
                      (d) => {
                        d.status = 'queued';
                        d.deliveryMethod = undefined;
                        d.turnId = undefined;
                        d.statusDetail = '当前回合已结束，已自动排队';
                      },
                      { bumpQueueOrder: true },
                    );
                    if (queuedUpdate) broadcast(queuedUpdate.event);
                    drainTaskQueue(taskId);
                    return queuedUpdate?.message ?? store.getMessage(msgId) ?? steerMsg;
                  }
                  const safeErr = formatExecutionError(err, 'steer');
                  const failedUpdate = store.updateDelivery(steerDelivery.id, (d) => {
                    d.status = 'failed';
                    d.statusDetail = safeErr;
                  });
                  if (failedUpdate) broadcast(failedUpdate.event);
                  throw new HttpError(409, safeErr);
                }

                // Ambiguous steer outcome (timeout, disconnect, unknown error, or post-steer bookkeeping failure):
                // NEVER fall back to queued/sendTurn! Mark pending_reconcile with safe message.
                const safeReason = steerDispatched
                  ? 'STEER_BOOKKEEPING_ERROR: 追加指令已发出但本地状态记录异常，已转待确认，未自动重放'
                  : formatExecutionError(err, 'steer');
                try {
                  const reconcileUpdate = store.updateDelivery(steerDelivery.id, (d) => {
                    d.status = 'pending_reconcile';
                    d.deliveryMethod = 'steer';
                    d.statusDetail = safeReason;
                  });
                  if (reconcileUpdate) {
                    broadcast(reconcileUpdate.event);
                    return reconcileUpdate.message;
                  }
                } catch {
                  // Already persisted as delivering; restart reconciliation will surface pending_reconcile.
                }
                return store.getMessage(msgId) ?? steerMsg;
              }
            } else if (requestedMode === 'steer' || body.steerTurnId) {
              throw new HttpError(
                409,
                body.steerTurnId
                  ? 'no_active_turn'
                  : 'steer_not_supported: 当前阶段或运行时不支持追加到当前回合，请改用排队发送',
              );
            } else if (currentRun) {
              if (singleRole && currentRun.roleId === singleRole.id) {
                steerFallbackDetail = '当前阶段或运行时不支持追加，已排队等待';
              } else {
                steerFallbackDetail = `等待 ${currentRun.roleName} 完成当前回合后按序投递`;
              }
            }
          } else if (currentRun) {
            steerFallbackDetail = `已选择排队，等待 ${currentRun.roleName} 完成当前回合`;
          }

          if (!currentRun && dispatchWaitersFor(canonicalPathKey(resolveTaskRoot(taskId)!))) {
            steerFallbackDetail = dispatchWaitDetail;
          }
          const deliveries: ChannelMessageDelivery[] = recipientRoles.map((role, idx) => {
            let statusDetail = steerFallbackDetail;
            if (!statusDetail) {
              statusDetail = idx === 0 && !currentRun ? '等待投递' : '按顺序排队投递';
            }
            return {
              id: `dlv-${randomUUID().slice(0, 8)}`,
              messageId: msgId,
              taskId,
              roleId: role.id,
              roleName: role.name,
              origin: 'human',
              status: 'queued',
              requestedMode,
              statusDetail,
              createdAt: now,
              updatedAt: now,
            };
          });

          const userMsg: ChannelMessage = {
            id: msgId,
            taskId,
            channelId: `ch-${taskId}`,
            clientMsgId: body.clientMsgId,
            authorId: 'human',
            authorName: '你',
            kind: 'user',
            content: body.content.trim(),
            targetRoleIds: recipientRoles.map((r) => r.id),
            ...(quotes.length > 0 ? { quotes } : {}),
            deliveryMode: requestedMode,
            deliveries,
            createdAt: now,
          };

          broadcast(store.appendMessageWithDeliveries(userMsg));
          store.saveIdempotent(body.clientMsgId, userMsg, requestFingerprint);

          if (task.status === 'todo') {
            task.status = 'in_progress';
            broadcast(store.upsertTask(task));
          }

          drainTaskQueue(taskId);
          return userMsg;
        })();

        inFlightIdempotency.set(body.clientMsgId, {
          fingerprint: requestFingerprint,
          promise: processMessagePromise,
        });
        try {
          const userMsg = await processMessagePromise;
          sendJson(res, 201, userMsg);
        } finally {
          inFlightIdempotency.delete(body.clientMsgId);
        }
        return;
      }

      const reconcileDeliveryMatch = pathname.match(
        /^\/api\/tasks\/([^/]+)\/deliveries\/([^/]+)\/reconcile$/,
      );
      if (req.method === 'POST' && reconcileDeliveryMatch) {
        const taskId = decodeURIComponent(reconcileDeliveryMatch[1]);
        const deliveryId = decodeURIComponent(reconcileDeliveryMatch[2]);
        const body = await readJsonBody<ReconcileDeliveryInput>(req);
        if (!body.clientMsgId || !body.action) {
          sendJson(res, 400, { error: 'clientMsgId and action are required' });
          return;
        }
        if (!['retry', 'confirm_delivered', 'cancel', 'trigger'].includes(body.action)) {
          sendJson(res, 400, { error: 'invalid_reconcile_action' });
          return;
        }
        const reconcileFingerprint = computeIdempotencyFingerprint({
          op: 'delivery.reconcile',
          taskId,
          deliveryId,
          action: body.action,
          note: body.note?.trim() || '',
        });
        const cachedEntry = store.getIdempotentEntry<ChannelMessage>(body.clientMsgId);
        if (cachedEntry) {
          const matches = cachedEntry.fingerprint
            ? cachedEntry.fingerprint === reconcileFingerprint
            : isLegacyMessageCompatible(cachedEntry.response, {
                op: 'reconcile_delivery',
                clientMsgId: body.clientMsgId,
                taskId,
                deliveryId,
              });
          if (!matches) {
            sendJson(res, 409, {
              error: 'idempotency_conflict: clientMsgId 已被其他任务、操作或不同请求内容占用',
            });
            return;
          }
          const latest = store.getMessage(cachedEntry.response.id) ?? cachedEntry.response;
          sendJson(res, 200, latest);
          return;
        }
        if (inFlightSpawnIdempotency.has(body.clientMsgId)) {
          sendJson(res, 409, { error: 'idempotency_conflict: clientMsgId 正在被其他任务或操作使用' });
          return;
        }
        const inflight = inFlightIdempotency.get(body.clientMsgId);
        if (inflight) {
          if (inflight.fingerprint !== reconcileFingerprint) {
            sendJson(res, 409, {
              error: 'idempotency_conflict: clientMsgId 正在被其他任务、操作或不同请求使用',
            });
            return;
          }
          const resolved = await inflight.promise;
          const latest = store.getMessage(resolved.id) ?? resolved;
          sendJson(res, 200, latest);
          return;
        }
        const existing = store.getDelivery(deliveryId);
        if (!existing || existing.taskId !== taskId) {
          sendJson(res, 404, { error: 'delivery_not_found' });
          return;
        }

        if (body.action === 'trigger') {
          if (existing.status !== 'recorded') {
            sendJson(res, 409, { error: 'delivery_not_triggerable: 仅未自动唤醒的记录态投递可手动触发' });
            return;
          }
          const updated = store.updateDelivery(
            deliveryId,
            (d) => {
              d.origin = 'manual_trigger';
              d.status = 'queued';
              d.turnId = undefined;
              d.responseMessageId = undefined;
              d.statusDetail = body.note?.trim() || '已由人工手动触发投递';
            },
            { bumpQueueOrder: true },
          );
          if (!updated) {
            sendJson(res, 404, { error: 'delivery_not_found' });
            return;
          }
          broadcast(updated.event);
          store.saveIdempotent(body.clientMsgId, updated.message, reconcileFingerprint);
          drainTaskQueue(taskId);
          sendJson(res, 200, updated.message);
          return;
        }

        const isDispatch = !!store.getAssistantDispatch(deliveryId);
        if (body.action === 'retry') {
          if (isDispatch || deliveryId.startsWith('answer-')) {
            sendJson(res, 409, { error: 'dispatch_retry_denied: 请先核实原任务，必要时另发消息。' });
            return;
          }
          if (existing.status !== 'pending_reconcile' && existing.status !== 'failed') {
            sendJson(res, 409, { error: 'delivery_not_retryable: 仅待确认或失败的投递可重新投递' });
            return;
          }
          const updated = store.updateDelivery(
            deliveryId,
            (d) => {
              d.status = 'queued';
              d.turnId = undefined;
              d.responseMessageId = undefined;
              d.statusDetail = body.note?.trim() || '已人工确认重新排队投递';
            },
            { bumpQueueOrder: true },
          );
          if (!updated) {
            sendJson(res, 404, { error: 'delivery_not_found' });
            return;
          }
          broadcast(updated.event);
          store.saveIdempotent(body.clientMsgId, updated.message, reconcileFingerprint);
          drainTaskQueue(taskId);
          sendJson(res, 200, updated.message);
          return;
        }

        if (body.action === 'confirm_delivered') {
          if (existing.status !== 'pending_reconcile') {
            sendJson(res, 409, { error: 'delivery_not_pending_reconcile: 仅待确认投递可标记为已确认' });
            return;
          }
          const updated = store.updateDelivery(deliveryId, (d) => {
            d.status = 'delivered';
            d.deliveredAt = Date.now();
            if (isDispatch) d.reconciliation = 'confirm_delivered';
            d.statusDetail = body.note?.trim() || (isDispatch ? '人工确认已投递' : '已人工确认完成');
          });
          if (!updated) {
            sendJson(res, 404, { error: 'delivery_not_found' });
            return;
          }
          publishDelivery(updated);
          store.saveIdempotent(body.clientMsgId, updated.message, reconcileFingerprint);
          sendJson(res, 200, updated.message);
          return;
        }

        // cancel
        if (existing.status !== 'pending_reconcile' && existing.status !== 'queued') {
          sendJson(res, 409, { error: 'delivery_not_cancellable: 仅排队中或待确认的投递可取消' });
          return;
        }
        const updated = store.updateDelivery(deliveryId, (d) => {
          d.status = 'failed';
          if (isDispatch || deliveryId.startsWith('answer-')) d.reconciliation = 'cancel';
          d.statusDetail = body.note?.trim() || '已取消投递';
        });
        if (!updated) {
          sendJson(res, 404, { error: 'delivery_not_found' });
          return;
        }
        publishDelivery(updated);
        store.saveIdempotent(body.clientMsgId, updated.message, reconcileFingerprint);
        sendJson(res, 200, updated.message);
        return;
      }

      // Cross-model consensus debate
      const consensusMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/consensus$/);
      if (req.method === 'POST' && consensusMatch) {
        const taskId = decodeURIComponent(consensusMatch[1]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<StartConsensusInput>(req);
        if (!body.topic?.trim() || !body.clientMsgId) {
          sendJson(res, 400, { error: 'topic and clientMsgId are required' });
          return;
        }
        const idem = resolveScopedRouteIdempotent(body.clientMsgId, 'task.consensus', taskId);
        if (idem.hit) {
          sendJson(res, 200, idem.response);
          return;
        }

        const pickedRoles = (body.roleIds ?? [])
          .map((id) => resolveTaskMemberRole(task, id) ?? store.getRole(id))
          .filter((r): r is AgentRole => Boolean(r));
        const roles = pickedRoles.length >= 2 ? pickedRoles : store.getRoles().slice(0, 2);

        const consensus = await runCrossModelConsensus({
          task,
          topic: body.topic.trim(),
          roles,
          maxRounds: body.maxRounds,
        });

        const msg: ChannelMessage = {
          id: `msg-${randomUUID().slice(0, 8)}`,
          taskId,
          channelId: `ch-${taskId}`,
          clientMsgId: body.clientMsgId,
          authorId: 'system',
          authorName: '跨模型架构互审',
          kind: 'consensus',
          content: consensus.conclusion ?? consensus.topic,
          consensus,
          createdAt: Date.now(),
        };
        broadcast(store.appendMessage(msg));
        void bridgeRegistry.broadcastMessage(task, msg);
        store.saveIdempotent(body.clientMsgId, msg, idem.fingerprint);
        sendJson(res, 201, msg);
        return;
      }

      // GitLab Bot: open Draft MR as coder bot
      const draftMrMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/gitlab\/draft-mr$/);
      if (req.method === 'POST' && draftMrMatch) {
        const taskId = decodeURIComponent(draftMrMatch[1]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<CreateDraftMrInput>(req);
        if (!body.clientMsgId || !body.roleId || !body.sourceBranch) {
          sendJson(res, 400, { error: 'clientMsgId, roleId, and sourceBranch are required' });
          return;
        }
        const idem = resolveScopedRouteIdempotent(body.clientMsgId, 'gitlab.draft_mr', taskId);
        if (idem.hit) {
          sendJson(res, 200, idem.response);
          return;
        }
        try {
          const workItem = await gitlabService.createDraftMergeRequest({
            roleId: body.roleId,
            sourceBranch: body.sourceBranch,
            targetBranch: body.targetBranch,
            title: body.title ?? task.title,
            description: body.description ?? task.description,
          });
          task.workItem = workItem;
          broadcast(store.upsertTask(task));

          const role = resolveTaskMemberRole(task, body.roleId) ?? store.getRole(body.roleId);
          const procMsg: ChannelMessage = {
            id: `msg-${randomUUID().slice(0, 8)}`,
            taskId,
            channelId: `ch-${taskId}`,
            authorId: body.roleId,
            authorName: role?.providerBot?.displayName ?? role?.name ?? body.roleId,
            kind: 'process',
            content: `已以 ${role?.providerBot?.displayName ?? body.roleId} 身份创建 Draft MR ${workItem.number}`,
            processSummary: `已以 ${role?.providerBot?.displayName ?? body.roleId} 身份创建 Draft MR ${workItem.number}`,
            createdAt: Date.now(),
          };
          broadcast(store.appendMessage(procMsg));

          const result = { workItem };
          store.saveIdempotent(body.clientMsgId, result, idem.fingerprint);
          sendJson(res, 201, result);
        } catch (err) {
          const status = err instanceof GitLabPermissionError ? 403 : 500;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      // GitLab Bot: post MR review comment as reviewer bot
      const reviewNoteMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/gitlab\/review-comment$/);
      if (req.method === 'POST' && reviewNoteMatch) {
        const taskId = decodeURIComponent(reviewNoteMatch[1]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<PostReviewCommentInput>(req);
        if (!body.clientMsgId || !body.roleId || !body.mrIid || !body.body) {
          sendJson(res, 400, { error: 'clientMsgId, roleId, mrIid, and body are required' });
          return;
        }
        const idem = resolveScopedRouteIdempotent(body.clientMsgId, 'gitlab.review_comment', taskId);
        if (idem.hit) {
          sendJson(res, 200, idem.response);
          return;
        }
        try {
          const note = await gitlabService.postReviewComment({
            roleId: body.roleId,
            mrIid: body.mrIid,
            body: body.body,
          });
          const role = resolveTaskMemberRole(task, body.roleId) ?? store.getRole(body.roleId);
          const procMsg: ChannelMessage = {
            id: `msg-${randomUUID().slice(0, 8)}`,
            taskId,
            channelId: `ch-${taskId}`,
            authorId: body.roleId,
            authorName: role?.providerBot?.displayName ?? role?.name ?? body.roleId,
            kind: 'process',
            content: `已以 ${role?.providerBot?.displayName ?? body.roleId} 身份在 MR !${body.mrIid} 发表审核评论`,
            processSummary: `已以 ${role?.providerBot?.displayName ?? body.roleId} 身份在 MR !${body.mrIid} 发表审核评论`,
            createdAt: Date.now(),
          };
          broadcast(store.appendMessage(procMsg));
          store.saveIdempotent(body.clientMsgId, note, idem.fingerprint);
          sendJson(res, 201, note);
        } catch (err) {
          const status = err instanceof GitLabPermissionError ? 403 : 500;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      // Retire the legacy personal-token shortcut, including for already paired clients.
      const mergeMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/gitlab\/approve-merge$/);
      if (req.method === 'POST' && mergeMatch) {
        throw new HttpError(403, '已停用个人令牌直接合入，请在个人助理追踪并明确批准变更');
      }

      const approvalMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/approvals\/([^/]+)$/);
      if (req.method === 'POST' && approvalMatch) {
        const taskId = decodeURIComponent(approvalMatch[1]);
        const messageId = decodeURIComponent(approvalMatch[2]);
        const body = await readJsonBody<ResolveApprovalInput>(req);
        if (!authenticateHumanBearer(extractBearer(req))) throw new HttpError(401, 'unauthorized');
        if (!body.clientMsgId || typeof body.approved !== 'boolean') {
          sendJson(res, 400, { error: 'clientMsgId and approved are required' });
          return;
        }
        const idem = resolveScopedRouteIdempotent(
          body.clientMsgId,
          'task.resolve_approval',
          `${taskId}:${messageId}`,
          { actor: humanCaller!.principalId, approved: body.approved, note: body.note },
        );
        if (idem.hit) {
          sendJson(res, 200, idem.response);
          return;
        }
        const source = store.getMessage(messageId);
        if (source?.taskId === taskId && source.approval && source.approval.status !== 'pending') {
          sendJson(res, 409, { error: 'approval_already_resolved' });
          return;
        }
        const updated = store.updateApproval(taskId, messageId, body.approved, body.note);
        if (!updated) {
          sendJson(res, 404, { error: 'approval_not_found' });
          return;
        }
        broadcast(updated.event);

        const resolver = pendingApprovals.get(messageId);
        if (resolver) {
          pendingApprovals.delete(messageId);
          resolver(body.approved);
        } else {
          const task = store.getTask(taskId);
          if (task) {
            task.status = body.approved ? 'done' : 'in_progress';
            task.steps = task.steps.map((s) =>
              s.status === 'blocked' ? { ...s, status: body.approved ? 'done' : 'in_progress', updatedAt: Date.now() } : s,
            );
            broadcast(store.upsertTask(task));
          }
        }

        store.saveIdempotent(body.clientMsgId, updated.message, idem.fingerprint);
        operationEngine.auditExternalExecution({
          caller: humanCaller!,
          operationId: 'task.resolve_approval',
          targetId: taskId,
          decision: 'allow',
          outcome: 'succeeded',
          approvalId: messageId,
          idempotencyKey: body.clientMsgId,
          params: { approved: body.approved, note: body.note },
          secretsToRedact: [token, initialBootstrapCode],
        });
        sendJson(res, 200, updated.message);
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      if (err instanceof OperationError) {
        sendJson(res, err.status, {
          error: err.message,
          code: err.code,
          ...(err.auditId ? { auditId: err.auditId } : {}),
        });
      } else if (err instanceof GitLabPersonalPatRetiredError) {
        sendJson(res, err.status, { error: err.message, code: err.code });
      } else if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message });
      } else {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url ?? '/ws', `http://${host}`);
    const presented = url.searchParams.get('token') ?? '';
    const wsHuman = authenticateHumanBearer(presented);
    if (!wsHuman) {
      ws.close(4001, 'unauthorized');
      return;
    }

    // M2: Run expiration sweep and initial replay/snapshot BEFORE registering ws in `sockets`
    // so a reconnecting client never receives a live broadcast of a newly-expired event ahead of
    // (and duplicated by) its afterSeq replay stream.
    const afterSeqParam = url.searchParams.get('afterSeq');
    if (afterSeqParam !== null) {
      operationEngine.expireStaleApprovals();
      const afterSeq = Number(afterSeqParam);
      const { events, needsSnapshot } = store.getEventsAfter(afterSeq);
      if (needsSnapshot) {
        const snap = buildSnapshot();
        ws.send(JSON.stringify({ type: 'snapshot', snapshot: snap, seq: snap.seq, ts: now() }));
      } else {
        for (const ev of events) ws.send(JSON.stringify(ev));
      }
    }

    if (ws.readyState !== ws.OPEN) {
      return;
    }

    sockets.add(ws);
    wsSessionMap.set(ws, wsHuman.grantId);
    ws.on('close', () => {
      sockets.delete(ws);
      wsSessionMap.delete(ws);
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      wss.once('error', reject);
      server.listen(requestedPort, host, () => {
        wss.off('error', reject);
        resolve();
      });
    });
  } catch (err) {
    operationEngine.dispose();
    throw err;
  }

  // Only recover orphaned 'executing' approvals AFTER binding the port, and only for dead executors.
  operationEngine.recoverInterruptedApprovals();
  dispatchService.recover();
  store.expireRuntimeApprovals().forEach(broadcast);
  // Expire any approved tickets that crossed their 24h TTL while Daemon was offline.
  operationEngine.expireStaleApprovals();

  reports.recover();

  const heartbeatTimer = setInterval(() => {
    const hb: QuestEvent = { type: 'heartbeat', seq: store.getCurrentSeq(), ts: now() };
    broadcast(hb);
  }, 15_000);

  const approvalSweepIntervalMs =
    typeof opts.approvalSweepIntervalMs === 'number' && opts.approvalSweepIntervalMs > 0
      ? opts.approvalSweepIntervalMs
      : 30_000;
  const approvalSweepTimer = setInterval(() => {
    if (!serverClosed) {
      operationEngine.expireStaleApprovals();
    }
  }, approvalSweepIntervalMs);
  approvalSweepTimer.unref?.();
  changes?.start();

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : requestedPort;
  boundBaseUrl = `http://${host}:${actualPort}`;

  return {
    server,
    wss,
    port: actualPort,
    baseUrl: boundBaseUrl,
    wsUrl: `ws://${host}:${actualPort}/ws`,
    token,
    bootstrapCode: initialBootstrapCode,
    issueAgentToolContext,
    revokeAgentToolToken,
    async close() {
      serverClosed = true;
      changes?.close();
      reports.close();
      clearInterval(heartbeatTimer);
      clearInterval(approvalSweepTimer);
      toolTokens.clear();
      sessionToolTokenByKey.clear();
      wsSessionMap.clear();
      for (const handle of liveHandles.values()) handle.stop();
      liveHandles.clear();
      liveHandleCwds.clear();
      liveHandleGitIdentityFingerprints.clear();
      assistantService.stopAll();
      for (const ws of sockets) ws.close();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      operationEngine.dispose();
    },
  };
}
