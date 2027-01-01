import { randomUUID } from 'node:crypto';
import type { SessionVerificationResult } from './github-auth-coordinator.js';
import type {
  DesktopChangeDecisionStatus,
  IsolatedChangeDecisionClientLike,
} from './isolated-change-decision-bridge.js';

export type DesktopChangeApprovalRequestedAction =
  | 'approve_only'
  | 'approve_and_merge'
  | 'authorize';

export interface DesktopChangeApprovalRequest {
  readonly changeId: string;
  readonly expectedRevision: number;
  readonly requestedAction: DesktopChangeApprovalRequestedAction;
}

export interface DesktopRetryPendingRevocationRequest {
  readonly changeId: string;
  readonly expectedRevision: number;
}

export type DesktopRetryPendingRevocationResult = {
  readonly status: 'revoked' | 'already_resolved' | 'uncertain' | 'locked' | 'cancelled' | 'unavailable' | 'rejected' | 'failed';
  readonly code?: string;
  readonly pendingRevision?: number;
  readonly message: string;
};

export interface AuthoritativeChangeApprovalRecord {
  readonly id: string;
  readonly taskId: string;
  readonly provider: 'github' | 'gitlab';
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly review: string;
  readonly impact: string;
  readonly checks: 'pending' | 'passed' | 'failed' | 'unknown';
  readonly independentReview: 'passed' | 'failed' | 'unknown';
  readonly approvedBy?: string;
  readonly mergeable: boolean;
  readonly executorProfileId: string;
  readonly executorName: string;
  readonly mergeIdentityMode?: 'human' | 'agent_profile';
  readonly mergePolicyRevision?: number;
  readonly mergeActorLabel?: string;
  readonly status: string;
  readonly revision: number;
}

export interface AuthoritativeTaskRecord {
  readonly id: string;
  readonly code?: string;
  readonly projectId?: string;
  readonly memberProfiles?: readonly { readonly id: string; readonly name: string }[];
}

export interface AuthoritativeDaemonSnapshot {
  readonly tasks?: readonly AuthoritativeTaskRecord[];
  readonly assistantState?: {
    readonly changeApprovalEnabled?: boolean;
    readonly changeApprovals?: readonly AuthoritativeChangeApprovalRecord[];
  };
}

export interface NativeChangeConfirmationPrompt {
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly string[];
  readonly defaultId: number;
  readonly cancelId: number;
  readonly buttonDecisions: readonly ('cancel' | 'approve_only' | 'approve_and_merge')[];
}

export type DesktopChangeApprovalResult =
  | {
    readonly status: 'approved';
    readonly action: 'approve_only' | 'approve_and_merge';
    readonly change: AuthoritativeChangeApprovalRecord;
  }
  | {
    readonly status: 'cancelled' | 'unavailable' | 'locked' | 'drifted' | 'rejected' | 'uncertain' | 'failed';
    readonly code?: string;
    readonly pendingRevision?: number;
    readonly message: string;
  };

export type DaemonApproveSubmitResult =
  | { readonly ok: true; readonly change: AuthoritativeChangeApprovalRecord }
  | { readonly ok: false; readonly definitiveNonWrite: boolean; readonly statusCode?: number; readonly message?: string };

export interface DesktopChangeDecisionCoordinatorOptions {
  readonly platform?: string;
  readonly client?: IsolatedChangeDecisionClientLike | null;
  readonly isWindowAlive: () => boolean;
  readonly getActiveSessionId: () => string | undefined;
  readonly verifyActiveSession?: (signal: AbortSignal) => Promise<SessionVerificationResult>;
  readonly ensureSessionLinked?: (
    signal: AbortSignal,
  ) => Promise<
    | { readonly ok: true; readonly sessionId: string }
    | { readonly ok: false; readonly status: 'unavailable' | 'locked' | 'cancelled' | 'failed'; readonly code: string; readonly message: string }
  >;
  readonly readAuthoritativeSnapshot: (signal: AbortSignal) => Promise<AuthoritativeDaemonSnapshot | null>;
  readonly submitDaemonApproval: (input: {
    readonly changeId: string;
    readonly expectedRevision: number;
    readonly expectedHeadSha: string;
    readonly clientMsgId: string;
    readonly action: 'approve_only' | 'approve_and_merge';
    readonly expectedMergeIdentityMode: 'human' | 'agent_profile';
    readonly expectedMergePolicyRevision: number;
    readonly signal: AbortSignal;
  }) => Promise<DaemonApproveSubmitResult>;
  readonly confirmNative: (
    prompt: NativeChangeConfirmationPrompt,
  ) => Promise<'cancel' | 'approve_only' | 'approve_and_merge'>;
  readonly requestTimeoutMs?: number;
}

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const GITHUB_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9._-]{1,100}$/;
const ALLOWED_REQUESTED_ACTIONS = new Set<string>(['approve_only', 'approve_and_merge', 'authorize']);
const ALLOWED_STATUS_REASONS = new Set<string>([
  'ok',
  'unsupported_platform',
  'service_missing',
  'isolation_unverified',
  'human_verification_required',
  'unreachable',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeNonEmptyString(value: unknown, maxLen: number): value is string {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && value.length <= maxLen
    && !value.includes('\0')
  );
}

/**
 * Strict whitelist parser for renderer -> main change-approval confirmation requests.
 * Rejects any unexpected fields (e.g., record/revoke, snapshots, credentials, paths, or self-reported human claims).
 */
export function parseDesktopChangeApprovalRequest(raw: unknown): DesktopChangeApprovalRequest | null {
  if (!isPlainRecord(raw)) return null;
  const allowedKeys = new Set(['changeId', 'expectedRevision', 'requestedAction']);
  if (!Object.keys(raw).every((k) => allowedKeys.has(k))) return null;

  if (
    typeof raw.changeId !== 'string'
    || !SAFE_ID_RE.test(raw.changeId)
    || typeof raw.expectedRevision !== 'number'
    || !Number.isSafeInteger(raw.expectedRevision)
    || raw.expectedRevision < 0
    || typeof raw.requestedAction !== 'string'
    || !ALLOWED_REQUESTED_ACTIONS.has(raw.requestedAction)
  ) {
    return null;
  }

  return Object.freeze({
    changeId: raw.changeId,
    expectedRevision: raw.expectedRevision,
    requestedAction: raw.requestedAction as DesktopChangeApprovalRequestedAction,
  });
}

/**
 * Strict whitelist parser for renderer -> main revoke-only recovery requests.
 * Accepts ONLY `{ changeId, expectedRevision }` (Main resolves exact `decisionId`
 * from its internal pendingRevocations map; never accepts decisionId/action/record).
 */
export function parseRetryPendingRevocationRequest(
  raw: unknown,
): DesktopRetryPendingRevocationRequest | null {
  if (!isPlainRecord(raw)) return null;
  const allowedKeys = new Set(['changeId', 'expectedRevision']);
  if (!Object.keys(raw).every((k) => allowedKeys.has(k))) return null;
  if (
    typeof raw.changeId !== 'string'
    || !SAFE_ID_RE.test(raw.changeId)
    || typeof raw.expectedRevision !== 'number'
    || !Number.isSafeInteger(raw.expectedRevision)
    || raw.expectedRevision < 0
  ) {
    return null;
  }
  return Object.freeze({
    changeId: raw.changeId,
    expectedRevision: raw.expectedRevision,
  });
}

function validateAuthoritativeChange(
  snapshot: AuthoritativeDaemonSnapshot | null,
  changeId: string,
  expectedRevision: number,
  requestedAction: DesktopChangeApprovalRequestedAction,
): {
  readonly ok: true;
  readonly change: AuthoritativeChangeApprovalRecord;
  readonly task: AuthoritativeTaskRecord;
  readonly projectId: string;
  readonly mergeIdentityMode: 'human' | 'agent_profile';
  readonly mergePolicyRevision: number;
} | { readonly ok: false; readonly reason: 'drifted' | 'rejected'; readonly message: string } {
  if (!snapshot || !snapshot.assistantState || snapshot.assistantState.changeApprovalEnabled !== true) {
    return { ok: false, reason: 'rejected', message: 'Daemon 未启用变更审批或无法读取可信快照' };
  }
  const change = snapshot.assistantState.changeApprovals?.find((c) => c.id === changeId);
  if (!change) {
    return { ok: false, reason: 'drifted', message: '未在可信快照中找到目标变更，请刷新核对' };
  }
  if (change.provider !== 'github') {
    return { ok: false, reason: 'rejected', message: '受保护决定登记当前仅支持 GitHub PR' };
  }
  if (change.status !== 'pending' || change.revision !== expectedRevision) {
    return { ok: false, reason: 'drifted', message: '目标变更状态或修订号已变化，请刷新核对' };
  }
  if (
    !GITHUB_REPO_RE.test(change.repository)
    || !Number.isSafeInteger(change.number)
    || change.number <= 0
    || !isSafeNonEmptyString(change.url, 1024)
    || !isSafeNonEmptyString(change.title, 512)
    || !isSafeNonEmptyString(change.baseRef, 256)
    || !SHA_RE.test(change.baseSha)
    || !SHA_RE.test(change.headSha)
    || !isSafeNonEmptyString(change.review, 6000)
    || !isSafeNonEmptyString(change.impact, 2000)
    || change.independentReview !== 'passed'
    || (change.checks !== 'pending' && change.checks !== 'passed')
    || !isSafeNonEmptyString(change.executorProfileId, 128)
    || !SAFE_ID_RE.test(change.executorProfileId)
    || !isSafeNonEmptyString(change.executorName, 160)
  ) {
    return { ok: false, reason: 'rejected', message: '目标变更缺少完整版本、独立审查通过结论、有效检查状态或执行者身份' };
  }

  const hasExistingApproval = Boolean(change.approvedBy?.trim());
  if (requestedAction === 'authorize' && !hasExistingApproval) {
    return { ok: false, reason: 'drifted', message: '平台尚未确认本人批准，无法执行仅授权合入' };
  }
  if (requestedAction === 'approve_only' && hasExistingApproval) {
    return { ok: false, reason: 'drifted', message: '平台已存在本人批准，请刷新核对' };
  }

  const task = snapshot.tasks?.find((t) => t.id === change.taskId);
  if (!task || !isSafeNonEmptyString(task.projectId, 128) || !SAFE_ID_RE.test(task.projectId)) {
    return { ok: false, reason: 'rejected', message: '目标变更缺少关联任务或项目标识' };
  }
  if (Array.isArray(task.memberProfiles) && task.memberProfiles.length > 0) {
    const matchingMembers = task.memberProfiles.filter((m) => m.id === change.executorProfileId);
    if (matchingMembers.length !== 1) {
      return { ok: false, reason: 'rejected', message: '目标执行者身份在任务成员中不唯一或已失效' };
    }
  }

  const mergeIdentityMode: 'human' | 'agent_profile' =
    change.mergeIdentityMode === 'human' ? 'human' : 'agent_profile';
  if (mergeIdentityMode === 'human' && !isSafeNonEmptyString(change.mergeActorLabel, 160)) {
    return { ok: false, reason: 'rejected', message: '本人合入策略缺少可核对的本人账号标识，已拒绝静默回退' };
  }
  if (change.mergeActorLabel !== undefined && !isSafeNonEmptyString(change.mergeActorLabel, 160)) {
    return { ok: false, reason: 'rejected', message: '目标变更的合入账号标识不完整或无效' };
  }
  const mergePolicyRevision =
    typeof change.mergePolicyRevision === 'number'
    && Number.isSafeInteger(change.mergePolicyRevision)
    && change.mergePolicyRevision >= 0
      ? change.mergePolicyRevision
      : 0;

  return {
    ok: true,
    change,
    task,
    projectId: task.projectId,
    mergeIdentityMode,
    mergePolicyRevision,
  };
}

function sameAuthoritativeChange(
  a: AuthoritativeChangeApprovalRecord,
  b: AuthoritativeChangeApprovalRecord,
  projectA: string,
  projectB: string,
): boolean {
  return (
    projectA === projectB
    && a.id === b.id
    && a.taskId === b.taskId
    && a.provider === b.provider
    && a.repository === b.repository
    && a.number === b.number
    && a.status === b.status
    && a.revision === b.revision
    && a.baseRef === b.baseRef
    && a.baseSha === b.baseSha
    && a.headSha === b.headSha
    && a.title === b.title
    && a.review === b.review
    && a.impact === b.impact
    && a.independentReview === b.independentReview
    && a.executorProfileId === b.executorProfileId
    && (a.mergeIdentityMode ?? 'agent_profile') === (b.mergeIdentityMode ?? 'agent_profile')
    && (a.mergePolicyRevision ?? 0) === (b.mergePolicyRevision ?? 0)
    && (a.approvedBy ?? '') === (b.approvedBy ?? '')
  );
}

export function buildNativeChangeConfirmationPrompt(input: {
  readonly change: AuthoritativeChangeApprovalRecord;
  readonly task: AuthoritativeTaskRecord;
  readonly mergeIdentityMode: 'human' | 'agent_profile';
  readonly mergePolicyRevision: number;
  readonly requestedAction: DesktopChangeApprovalRequestedAction;
}): NativeChangeConfirmationPrompt {
  const { change, task, mergeIdentityMode, mergePolicyRevision, requestedAction } = input;
  const checksLabel = change.checks === 'passed' ? '通过' : '进行中';
  const mergeModeLabel = mergeIdentityMode === 'human' ? '本人合入' : '指定智能体合入';
  const mergeActor =
    mergeIdentityMode === 'human'
      ? change.mergeActorLabel!.trim()
      : (change.mergeActorLabel?.trim() || change.executorName.trim());
  const fullReview = change.review.trim();
  const reviewDisplay =
    fullReview.length > 1500
      ? `${fullReview.slice(0, 1500)}…\n[审查全文共 ${fullReview.length} 字，请先在审批卡片「核对原始报告与变更详情」查看完整原文后再确认]`
      : fullReview;
  const fullImpact = change.impact.trim();

  const detailLines = [
    `目标仓库：${change.repository} PR #${change.number}`,
    `链接：${change.url}`,
    `标题：${change.title}`,
    `任务：${task.code ? `${task.code} (${task.id})` : task.id}`,
    `目标分支：${change.baseRef}`,
    `完整版本：rev ${change.revision}`,
    `  headSha: ${change.headSha}`,
    `  baseSha: ${change.baseSha}`,
    `独立审查：通过 · 检查：${checksLabel}`,
    `审查结论：${reviewDisplay}`,
    `影响说明（全文）：${fullImpact}`,
    `身份与策略：${mergeModeLabel}（策略修订 ${mergePolicyRevision}）`,
    `合入账号：${mergeActor} · 执行者：${change.executorName} (${change.executorProfileId})`,
  ];

  if (requestedAction === 'authorize') {
    return Object.freeze({
      title: '受保护变更确认 · 本人授权自动合入',
      message: `确认授权自动合入 ${change.repository} PR #${change.number}？`,
      detail: `${detailLines.join('\n')}\n\n确认后将触发独立系统级真人核验并登记「批准并合入」决定，随后提交自动合入授权。`,
      buttons: Object.freeze(['取消', '确认：本人授权自动合入']),
      defaultId: 0,
      cancelId: 0,
      buttonDecisions: Object.freeze(['cancel', 'approve_and_merge'] as const),
    });
  }

  if (requestedAction === 'approve_only') {
    return Object.freeze({
      title: '受保护变更确认 · 仅批准（不自动合入）',
      message: `确认仅批准 ${change.repository} PR #${change.number}（不授予自动合入）？`,
      detail: `${detailLines.join('\n')}\n\n确认后将触发独立系统级真人核验并登记「仅批准」决定，绝不授予自动合入权限。`,
      buttons: Object.freeze(['取消', '确认：仅批准（不自动合入）']),
      defaultId: 0,
      cancelId: 0,
      buttonDecisions: Object.freeze(['cancel', 'approve_only'] as const),
    });
  }

  return Object.freeze({
    title: '受保护变更确认 · 批准或批准并合入',
    message: `请核对并确认对 ${change.repository} PR #${change.number} 的决定`,
    detail: `${detailLines.join('\n')}\n\n确认后将触发独立系统级真人核验并按你的实际选择登记不可变决定：仅批准不会授予自动合入权限；批准并合入将在门禁满足后按上述身份策略合入。`,
    buttons: Object.freeze(['取消', '仅批准（不自动合入）', '确认：批准并合入']),
    defaultId: 0,
    cancelId: 0,
    buttonDecisions: Object.freeze(['cancel', 'approve_only', 'approve_and_merge'] as const),
  });
}

function sanitizeStatus(
  platform: string,
  raw: unknown,
  hasLiveSession: boolean,
): DesktopChangeDecisionStatus {
  if (platform !== 'linux') {
    return Object.freeze({ platform, state: 'unavailable', reason: 'unsupported_platform' });
  }
  if (!isPlainRecord(raw)) {
    return Object.freeze({ platform, state: 'unavailable', reason: 'unreachable' });
  }
  const state =
    raw.state === 'ready' || raw.state === 'locked' || raw.state === 'unavailable'
      ? raw.state
      : 'unavailable';
  const reason =
    typeof raw.reason === 'string' && ALLOWED_STATUS_REASONS.has(raw.reason)
      ? (raw.reason as DesktopChangeDecisionStatus['reason'])
      : 'unreachable';
  if (state === 'ready' && !hasLiveSession) {
    return Object.freeze({ platform, state: 'locked', reason: 'human_verification_required' });
  }
  return Object.freeze({ platform, state, reason });
}

interface PendingDecisionRevocation {
  readonly changeId: string;
  readonly revision: number;
  readonly sessionId: string;
  readonly decisionId: string;
  readonly client: IsolatedChangeDecisionClientLike;
}

/**
 * Desktop Main exclusive coordinator for protected GitHub change-approval decisions.
 *
 * Security invariants:
 * - Exclusively owns `createIsolatedChangeDecisionClient` (never exposed to renderer or Daemon).
 * - Renderer can only pass `{ changeId, expectedRevision, requestedAction }`.
 * - Main process always re-reads authoritative change facts from trusted Daemon,
 *   displays a native confirmation dialog with Cancel as default, binds the user's
 *   actual choice, registers via independent OS verification on the broker, checks
 *   for drift/session switch/revocation, and only then submits to Daemon.
 * - Single-flight lock prevents duplicate submissions; uncertain outcomes never auto-replay.
 */
export class DesktopChangeDecisionCoordinator {
  private readonly platform: string;
  private client: IsolatedChangeDecisionClientLike | null;
  private readonly isWindowAlive: () => boolean;
  private readonly getActiveSessionId: () => string | undefined;
  private readonly verifyActiveSession?: (signal: AbortSignal) => Promise<SessionVerificationResult>;
  private readonly ensureSessionLinked?: DesktopChangeDecisionCoordinatorOptions['ensureSessionLinked'];
  private readonly readAuthoritativeSnapshot: DesktopChangeDecisionCoordinatorOptions['readAuthoritativeSnapshot'];
  private readonly submitDaemonApproval: DesktopChangeDecisionCoordinatorOptions['submitDaemonApproval'];
  private readonly confirmNative: DesktopChangeDecisionCoordinatorOptions['confirmNative'];
  private readonly requestTimeoutMs: number;
  private shuttingDown = false;
  private epoch = 0;
  private confirmInFlight = false;
  private readonly uncertainRevisions = new Map<string, number>();
  private readonly pendingRevocations = new Map<string, Map<number, PendingDecisionRevocation>>();

  constructor(options: DesktopChangeDecisionCoordinatorOptions) {
    this.platform = options.platform ?? process.platform;
    this.client = options.client ?? null;
    this.isWindowAlive = options.isWindowAlive;
    this.getActiveSessionId = options.getActiveSessionId;
    this.verifyActiveSession = options.verifyActiveSession;
    this.ensureSessionLinked = options.ensureSessionLinked;
    this.readAuthoritativeSnapshot = options.readAuthoritativeSnapshot;
    this.submitDaemonApproval = options.submitDaemonApproval;
    this.confirmNative = options.confirmNative;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  setClient(client: IsolatedChangeDecisionClientLike | null): void {
    if (client === this.client) return;
    this.epoch += 1;
    this.client = client;
  }

  handleWindowDestroyed(): void {
    this.epoch += 1;
  }

  handleMainDocumentReloaded(): void {
    this.epoch += 1;
  }

  handleSessionInvalidated(): void {
    this.epoch += 1;
    this.uncertainRevisions.clear();
    this.pendingRevocations.clear();
  }

  shutdown(): void {
    this.shuttingDown = true;
    this.epoch += 1;
  }

  private async verifyLiveSessionId(signal: AbortSignal): Promise<string | null> {
    if (this.shuttingDown || !this.isWindowAlive()) return null;
    if (!this.verifyActiveSession) {
      const id = this.getActiveSessionId();
      return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null;
    }
    try {
      const verified = await this.verifyActiveSession(signal);
      if (verified.valid === true && typeof verified.sessionId === 'string' && verified.sessionId.trim().length > 0) {
        return verified.sessionId.trim();
      }
      return null;
    } catch {
      return null;
    }
  }

  async getStatus(): Promise<DesktopChangeDecisionStatus> {
    if (this.platform !== 'linux') {
      return Object.freeze({ platform: this.platform, state: 'unavailable', reason: 'unsupported_platform' });
    }
    if (this.shuttingDown || !this.isWindowAlive()) {
      return Object.freeze({ platform: this.platform, state: 'unavailable', reason: 'unreachable' });
    }
    const client = this.client;
    if (!client) {
      return Object.freeze({ platform: this.platform, state: 'unavailable', reason: 'service_missing' });
    }
    const startEpoch = this.epoch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(this.requestTimeoutMs, 10_000));
    timer.unref();
    try {
      const liveSessionId = await this.verifyLiveSessionId(controller.signal);
      if (this.shuttingDown || this.epoch !== startEpoch || !this.isWindowAlive() || this.client !== client) {
        return Object.freeze({ platform: this.platform, state: 'unavailable', reason: 'unreachable' });
      }
      const raw = await client.getStatus();
      if (this.shuttingDown || this.epoch !== startEpoch || !this.isWindowAlive() || this.client !== client) {
        return Object.freeze({ platform: this.platform, state: 'unavailable', reason: 'unreachable' });
      }
      return sanitizeStatus(this.platform, raw, liveSessionId !== null);
    } catch {
      return Object.freeze({ platform: this.platform, state: 'unavailable', reason: 'unreachable' });
    } finally {
      clearTimeout(timer);
    }
  }

  async confirmAndApprove(rawInput: unknown): Promise<DesktopChangeApprovalResult> {
    const req = parseDesktopChangeApprovalRequest(rawInput);
    if (!req) {
      return {
        status: 'rejected',
        code: 'INVALID_REQUEST',
        message: '请求参数无效（禁止由渲染层直接传入决定载荷、凭据、路径或自报真人状态）',
      };
    }

    if (this.platform !== 'linux') {
      return {
        status: 'unavailable',
        code: 'unsupported_platform',
        message: '当前平台未启用受保护变更决定登记通道',
      };
    }
    if (this.shuttingDown || !this.isWindowAlive()) {
      return { status: 'cancelled', message: '窗口不可用，已取消变更审批' };
    }
    const client = this.client;
    if (!client || !client.enabled) {
      return {
        status: 'unavailable',
        code: 'service_missing',
        message: '未配置受保护变更决定登记通道，已禁用审批写入',
      };
    }
    if (this.confirmInFlight) {
      return {
        status: 'rejected',
        code: 'APPROVAL_IN_PROGRESS',
        message: '已有变更确认流程正在进行中，请勿重复提交',
      };
    }
    if (this.uncertainRevisions.get(req.changeId) === req.expectedRevision) {
      return {
        status: 'uncertain',
        code: 'UNCERTAIN_PENDING_RECONCILE',
        message: '该修订号的上次审批结果尚未确认，请先刷新核对，禁止重复提交',
      };
    }

    // Acquire single-flight lock and pin context synchronously BEFORE any await.
    this.confirmInFlight = true;
    const startEpoch = this.epoch;
    const initialSyncSessionId = this.getActiveSessionId()?.trim() || null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(this.requestTimeoutMs, 60_000));
    timer.unref();

    const isHostContextUnchanged = (): boolean =>
      !this.shuttingDown
      && this.epoch === startEpoch
      && this.isWindowAlive()
      && this.client === client;

    const isSyncSessionPinned = (pinnedSessionId: string): boolean => {
      const currentSyncId = this.getActiveSessionId()?.trim() || null;
      if (initialSyncSessionId !== null) {
        return currentSyncId === pinnedSessionId;
      }
      return currentSyncId === null || currentSyncId === pinnedSessionId;
    };

    const assertPinnedSessionLive = async (
      pinnedSessionId: string,
    ): Promise<DesktopChangeApprovalResult | null> => {
      if (!isHostContextUnchanged()) {
        return { status: 'cancelled', message: '窗口或会话状态已变化，已中止变更审批' };
      }
      if (!isSyncSessionPinned(pinnedSessionId)) {
        return { status: 'locked', code: 'SESSION_CHANGED', message: '人类会话已失效或切换，已禁止写入' };
      }
      const liveId = await this.verifyLiveSessionId(controller.signal);
      if (!isHostContextUnchanged()) {
        return { status: 'cancelled', message: '窗口或会话状态已变化，已中止变更审批' };
      }
      if (!liveId || liveId !== pinnedSessionId || !isSyncSessionPinned(pinnedSessionId)) {
        return { status: 'locked', code: 'SESSION_CHANGED', message: '人类会话已失效或切换，已禁止写入' };
      }
      return null;
    };

    const setPendingRevocationEntry = (entry: PendingDecisionRevocation): void => {
      let byRev = this.pendingRevocations.get(entry.changeId);
      if (!byRev) {
        byRev = new Map<number, PendingDecisionRevocation>();
        this.pendingRevocations.set(entry.changeId, byRev);
      }
      byRev.set(entry.revision, entry);
    };

    const deletePendingRevocationEntry = (
      changeId: string,
      revision: number,
      decisionId: string,
    ): void => {
      const byRev = this.pendingRevocations.get(changeId);
      if (!byRev) return;
      if (byRev.get(revision)?.decisionId === decisionId) {
        byRev.delete(revision);
        if (byRev.size === 0) {
          this.pendingRevocations.delete(changeId);
        }
      }
    };

    const revokeExactDecision = async (
      decisionId: string,
      pinnedSessionId: string,
      targetRevision: number = req.expectedRevision,
    ): Promise<'confirmed' | 'unconfirmed'> => {
      try {
        const res = await client.revokeDecision({ decisionId });
        if (res.ok === true && Number.isSafeInteger(res.revokedCount) && res.revokedCount >= 1) {
          deletePendingRevocationEntry(req.changeId, targetRevision, decisionId);
          return 'confirmed';
        }
      } catch {
        // Fall through to mark revocation as unconfirmed.
      }
      setPendingRevocationEntry(Object.freeze({
        changeId: req.changeId,
        revision: targetRevision,
        sessionId: pinnedSessionId,
        decisionId,
        client,
      }));
      return 'unconfirmed';
    };

    const unconfirmedRevokeResult = (
      contextMessage: string,
      pendingRevision: number = req.expectedRevision,
    ): DesktopChangeApprovalResult => ({
      status: 'uncertain',
      code: 'REVOKE_PENDING_RECONCILE',
      pendingRevision,
      message: `${contextMessage}，但原决定（r${pendingRevision}）撤销未能确认，已标记撤销待核对并阻止该变更任何新审批；服务恢复后可点击「重试精确撤销」`,
    });

    let recordedDecisionId: string | null = null;
    let daemonSubmitAttempted = false;
    let pinnedSessionForCatch: string | null = null;

    try {
      // 1. Verify live pinned human session before reading anything.
      const verifiedStartSession = await this.verifyLiveSessionId(controller.signal);
      if (!isHostContextUnchanged()) {
        return { status: 'cancelled', message: '窗口或会话状态已变化，已取消审批' };
      }
      // 1a. If Desktop Main provides an explicit `hsess-*` session link hook (Track D `decision.sock`),
      //     ensure the current live session is linked before checking status / recording decisions.
      let pinnedSessionId = initialSyncSessionId ?? verifiedStartSession;
      if (this.ensureSessionLinked) {
        const linkRes = await this.ensureSessionLinked(controller.signal);
        if (!isHostContextUnchanged()) {
          return { status: 'cancelled', message: '窗口或会话状态已变化，已取消本次变更审批' };
        }
        if (!linkRes.ok) {
          return { status: linkRes.status, code: linkRes.code, message: linkRes.message };
        }
        pinnedSessionId = linkRes.sessionId;
      }
      if (
        !pinnedSessionId
        || (!this.ensureSessionLinked && (!verifiedStartSession || verifiedStartSession !== pinnedSessionId))
        || !isSyncSessionPinned(pinnedSessionId)
      ) {
        return { status: 'locked', code: 'human_verification_required', message: '人类会话已失效，已拒绝审批' };
      }
      pinnedSessionForCatch = pinnedSessionId;

      // 1b. Cross-version guard: if ANY revision of this `changeId` still has an
      //     unconfirmed pending revocation, NEVER allow a new approval (even on a
      //     re-tracked newer revision like r7 while r5 is unrevoked) and NEVER overwrite
      //     the earlier pending decisionId.
      const pendingByRevision = this.pendingRevocations.get(req.changeId);
      if (pendingByRevision && pendingByRevision.size > 0) {
        const entries = [...pendingByRevision.values()];
        const foreignEntry = entries.find(
          (entry) => entry.sessionId !== pinnedSessionId || entry.client !== client,
        );
        if (foreignEntry) {
          return {
            status: 'uncertain',
            code: 'REVOKE_PENDING_OTHER_SESSION',
            message: '该变更存在其他会话未确认撤销的残留决定，已阻止当前会话新审批，请刷新核对',
          };
        }
        // Same session: return the exact earliest pending revision so the UI (even after
        // reload or re-track) can trigger the dedicated revoke-only action without auto-upgrading.
        const ownPending = entries.sort((a, b) => a.revision - b.revision)[0]!;
        return unconfirmedRevokeResult(
          `该变更在修订 r${ownPending.revision} 存在未确认撤销的残留决定`,
          ownPending.revision,
        );
      }

      // 2. Check decision service availability before showing native confirmation UI.
      const decisionStatus = sanitizeStatus(this.platform, await client.getStatus(), true);
      const afterStatusErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterStatusErr) return afterStatusErr;
      if (decisionStatus.state === 'unavailable') {
        return {
          status: 'unavailable',
          code: decisionStatus.reason,
          message: '受保护变更决定登记服务不可用，已禁用审批写入',
        };
      }

      // 3. Re-read authoritative change & task facts from trusted Daemon.
      const initialSnap = await this.readAuthoritativeSnapshot(controller.signal);
      const afterSnapErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterSnapErr) return afterSnapErr;

      const validatedInitial = validateAuthoritativeChange(
        initialSnap,
        req.changeId,
        req.expectedRevision,
        req.requestedAction,
      );
      if (!validatedInitial.ok) {
        return { status: validatedInitial.reason, message: validatedInitial.message };
      }

      // 4. Show protected native confirmation dialog displaying authoritative facts.
      const prompt = buildNativeChangeConfirmationPrompt({
        change: validatedInitial.change,
        task: validatedInitial.task,
        mergeIdentityMode: validatedInitial.mergeIdentityMode,
        mergePolicyRevision: validatedInitial.mergePolicyRevision,
        requestedAction: req.requestedAction,
      });
      const userChoice = await this.confirmNative(prompt);
      if (userChoice === 'cancel') {
        return { status: 'cancelled', message: '已取消本次变更审批' };
      }
      if (!prompt.buttonDecisions.includes(userChoice)) {
        return { status: 'rejected', code: 'INVALID_CONFIRMATION_CHOICE', message: '原生确认返回了无效选择' };
      }

      const afterConfirmErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterConfirmErr) return afterConfirmErr;

      // 5. Re-read authoritative Daemon snapshot to ensure zero drift during confirmation.
      const preRecordSnap = await this.readAuthoritativeSnapshot(controller.signal);
      const afterPreRecordErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterPreRecordErr) return afterPreRecordErr;

      const validatedPreRecord = validateAuthoritativeChange(
        preRecordSnap,
        req.changeId,
        req.expectedRevision,
        req.requestedAction,
      );
      if (
        !validatedPreRecord.ok
        || !sameAuthoritativeChange(
          validatedInitial.change,
          validatedPreRecord.change,
          validatedInitial.projectId,
          validatedPreRecord.projectId,
        )
      ) {
        return {
          status: 'drifted',
          code: 'CHANGE_DRIFTED',
          message: '确认期间变更内容、审查结论或策略已变化，已中止登记，请刷新核对',
        };
      }

      // 6. Register immutable human decision with isolated broker (triggers independent OS verification).
      const recordRes = await client.recordDecision({
        projectId: validatedPreRecord.projectId,
        taskId: validatedPreRecord.change.taskId,
        executorProfileId: validatedPreRecord.change.executorProfileId,
        ref: {
          provider: 'github',
          repository: validatedPreRecord.change.repository,
          number: validatedPreRecord.change.number,
        },
        mergeIdentityMode: validatedPreRecord.mergeIdentityMode,
        mergePolicyRevision: validatedPreRecord.mergePolicyRevision,
        decisionKind: userChoice,
        expectedSnapshot: {
          baseRef: validatedPreRecord.change.baseRef,
          baseSha: validatedPreRecord.change.baseSha,
          headSha: validatedPreRecord.change.headSha,
          title: validatedPreRecord.change.title,
          review: validatedPreRecord.change.review,
          impact: validatedPreRecord.change.impact,
          independentReview: 'passed',
        },
      });

      if (!recordRes.ok) {
        if (recordRes.code === 'human_verification_required') {
          return {
            status: 'locked',
            code: recordRes.code,
            message: recordRes.message ?? '系统级真人核验未通过或已取消，已禁止写入',
          };
        }
        if (recordRes.code === 'snapshot_mismatch' || recordRes.code === 'review_or_checks_invalid') {
          return {
            status: 'drifted',
            code: recordRes.code,
            message: recordRes.message ?? '实时变更状态与确认内容不一致，请刷新核对',
          };
        }
        if (
          recordRes.code === 'isolation_unverified'
          || recordRes.code === 'peer_untrusted'
          || recordRes.code === 'service_unavailable'
          || recordRes.code === 'unsupported_platform'
        ) {
          return {
            status: 'unavailable',
            code: recordRes.code,
            message: recordRes.message ?? '受保护决定登记通道不可用或未通过隔离校验',
          };
        }
        return {
          status: 'rejected',
          code: recordRes.code,
          message: recordRes.message ?? '受保护决定登记被拒绝，已禁止写入',
        };
      }

      const decisionId = recordRes.receipt.decisionId;
      recordedDecisionId = decisionId;
      const afterRecordErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterRecordErr) {
        const rev = await revokeExactDecision(decisionId, pinnedSessionId);
        recordedDecisionId = null;
        return rev === 'confirmed'
          ? afterRecordErr
          : unconfirmedRevokeResult('会话或窗口状态已变化，已中止提交');
      }

      // 7. Re-read authoritative snapshot once more before submitting to Daemon.
      const preSubmitSnap = await this.readAuthoritativeSnapshot(controller.signal);
      const afterPreSubmitErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterPreSubmitErr) {
        const rev = await revokeExactDecision(decisionId, pinnedSessionId);
        recordedDecisionId = null;
        return rev === 'confirmed'
          ? afterPreSubmitErr
          : unconfirmedRevokeResult('会话或窗口状态已变化，已中止提交');
      }

      const validatedPreSubmit = validateAuthoritativeChange(
        preSubmitSnap,
        req.changeId,
        req.expectedRevision,
        req.requestedAction,
      );
      if (
        !validatedPreSubmit.ok
        || !sameAuthoritativeChange(
          validatedInitial.change,
          validatedPreSubmit.change,
          validatedInitial.projectId,
          validatedPreSubmit.projectId,
        )
      ) {
        const rev = await revokeExactDecision(decisionId, pinnedSessionId);
        recordedDecisionId = null;
        if (rev !== 'confirmed') {
          return unconfirmedRevokeResult('系统核验期间目标变更已漂移并禁止写入');
        }
        return {
          status: 'drifted',
          code: 'CHANGE_DRIFTED',
          message: '系统核验期间目标变更已漂移，已确认撤销本次登记并禁止写入，请刷新核对',
        };
      }

      // 8. Submit existing Daemon approval flow bound to the user's actual choice.
      daemonSubmitAttempted = true;
      const submitRes = await this.submitDaemonApproval({
        changeId: validatedPreSubmit.change.id,
        expectedRevision: validatedPreSubmit.change.revision,
        expectedHeadSha: validatedPreSubmit.change.headSha,
        clientMsgId: randomUUID(),
        action: userChoice,
        expectedMergeIdentityMode: validatedPreSubmit.mergeIdentityMode,
        expectedMergePolicyRevision: validatedPreSubmit.mergePolicyRevision,
        signal: controller.signal,
      });

      // Re-verify session, window, and epoch IMMEDIATELY after Daemon returns so
      // an in-flight silent session switch or window close NEVER leaks old results.
      const afterSubmitErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterSubmitErr) {
        if (submitRes.ok && (submitRes.change.status === 'stale' || submitRes.change.status === 'blocked')) {
          await revokeExactDecision(decisionId, pinnedSessionId);
          recordedDecisionId = null;
        } else if (!submitRes.ok && submitRes.definitiveNonWrite) {
          await revokeExactDecision(decisionId, pinnedSessionId);
          recordedDecisionId = null;
        } else {
          this.uncertainRevisions.set(req.changeId, req.expectedRevision);
        }
        return afterSubmitErr.status === 'locked'
          ? {
              status: 'locked',
              code: 'SESSION_CHANGED_AFTER_SUBMIT',
              message: '审批请求已发出但期间人类会话已切换或失效，已阻止旧结果回写，请刷新核对',
            }
          : {
              status: 'cancelled',
              code: 'CONTEXT_CHANGED_AFTER_SUBMIT',
              message: '审批请求已发出但期间窗口或上下文已变化，已阻止旧结果回写，请刷新核对',
            };
      }

      if (!submitRes.ok) {
        if (submitRes.definitiveNonWrite) {
          const rev = await revokeExactDecision(decisionId, pinnedSessionId);
          recordedDecisionId = null;
          if (rev !== 'confirmed') {
            return unconfirmedRevokeResult('本次审批未获准');
          }
          return {
            status: 'rejected',
            code: submitRes.statusCode ? `HTTP_${submitRes.statusCode}` : 'DAEMON_REJECTED',
            message: submitRes.message ?? '本次审批未获准，已确认撤销本次登记，请刷新核对授权和版本后重试',
          };
        }
        // Uncertain outcome: DO NOT auto-replay and record uncertain revision to block blind re-submit.
        this.uncertainRevisions.set(req.changeId, req.expectedRevision);
        return {
          status: 'uncertain',
          code: 'DAEMON_OUTCOME_UNCERTAIN',
          message: '审批请求结果待核实，请刷新核对，切勿重复提交',
        };
      }

      // Align HTTP 200 ChangeFlow state machine outcomes:
      // - stale / blocked are terminal non-approvals -> revoke registered decision immediately.
      // - confirming / waiting_checks / merging / merged (and approve_only -> pending with approvedBy)
      //   preserve the valid registered decision (e.g. while waiting for CI).
      const returnedStatus = submitRes.change.status;
      if (returnedStatus === 'stale') {
        const rev = await revokeExactDecision(decisionId, pinnedSessionId);
        recordedDecisionId = null;
        if (rev !== 'confirmed') {
          return unconfirmedRevokeResult('目标变更版本已失效');
        }
        return {
          status: 'drifted',
          code: 'CHANGE_STALE',
          message: '目标变更版本已失效，已确认撤销本次登记，请重新追踪并核对',
        };
      }
      if (returnedStatus === 'blocked') {
        const rev = await revokeExactDecision(decisionId, pinnedSessionId);
        recordedDecisionId = null;
        if (rev !== 'confirmed') {
          return unconfirmedRevokeResult('审批或合入受阻');
        }
        return {
          status: 'rejected',
          code: 'CHANGE_BLOCKED',
          message: '审批或合入受阻，已确认撤销本次登记，请刷新核对后重新追踪',
        };
      }
      const isValidApprovedState =
        returnedStatus === 'confirming'
        || returnedStatus === 'waiting_checks'
        || returnedStatus === 'merging'
        || returnedStatus === 'merged'
        || (
          userChoice === 'approve_only'
          && returnedStatus === 'pending'
          && Boolean(submitRes.change.approvedBy?.trim())
        );
      if (!isValidApprovedState) {
        this.uncertainRevisions.set(req.changeId, req.expectedRevision);
        return {
          status: 'uncertain',
          code: 'UNEXPECTED_CHANGE_STATUS',
          message: '审批返回状态待核实，请刷新核对，切勿重复提交',
        };
      }

      this.uncertainRevisions.delete(req.changeId);
      return {
        status: 'approved',
        action: userChoice,
        change: submitRes.change,
      };
    } catch {
      if (!daemonSubmitAttempted) {
        if (recordedDecisionId !== null && pinnedSessionForCatch !== null) {
          const rev = await revokeExactDecision(recordedDecisionId, pinnedSessionForCatch);
          recordedDecisionId = null;
          if (rev !== 'confirmed') {
            return unconfirmedRevokeResult('受保护变更审批在提交前异常中断');
          }
          return { status: 'failed', message: '受保护变更审批在提交前异常中断，已确认撤销本次登记，请刷新核对' };
        }
        return { status: 'failed', message: '受保护变更审批在登记前异常中断，未登记决定，请刷新核对' };
      }
      // Exception occurred AFTER Daemon submission was initiated: outcome is unknown -> never claim non-write or replay.
      this.uncertainRevisions.set(req.changeId, req.expectedRevision);
      return {
        status: 'uncertain',
        code: 'DAEMON_SUBMIT_THREW',
        message: '审批请求已发出但连接中断，结果待核实，请刷新核对，切勿重复提交',
      };
    } finally {
      this.confirmInFlight = false;
      clearTimeout(timer);
    }
  }

  /**
   * Dedicated revoke-only recovery action for an unconfirmed decision revocation.
   *
   * Security invariants:
   * - Pins `(changeId, expectedRevision, sessionId, client)` and resolves the exact
   *   `decisionId` strictly from Main's `pendingRevocations` map.
   * - NEVER opens a native confirmation dialog, NEVER calls `recordDecision`, and
   *   NEVER calls `submitDaemonApproval` — even if the pending revocation was already
   *   cleared by another UI entry point (`already_resolved`).
   */
  async retryPendingRevocation(rawInput: unknown): Promise<DesktopRetryPendingRevocationResult> {
    const req = parseRetryPendingRevocationRequest(rawInput);
    if (!req) {
      return {
        status: 'rejected',
        code: 'INVALID_REQUEST',
        message: '撤销核对请求参数无效（仅接受原变更标识与原修订号）',
      };
    }

    if (this.platform !== 'linux') {
      return {
        status: 'unavailable',
        code: 'unsupported_platform',
        message: '当前平台未启用受保护变更决定通道',
      };
    }
    if (this.shuttingDown || !this.isWindowAlive()) {
      return { status: 'cancelled', message: '窗口不可用，已取消撤销核对' };
    }
    const client = this.client;
    if (!client || !client.enabled) {
      return {
        status: 'unavailable',
        code: 'service_missing',
        message: '未配置受保护变更决定通道',
      };
    }
    if (this.confirmInFlight) {
      return {
        status: 'rejected',
        code: 'APPROVAL_IN_PROGRESS',
        message: '已有变更确认或撤销流程正在进行中，请稍候',
      };
    }

    this.confirmInFlight = true;
    const startEpoch = this.epoch;
    const initialSyncSessionId = this.getActiveSessionId()?.trim() || null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(this.requestTimeoutMs, 15_000));
    timer.unref();

    const isHostContextUnchanged = (): boolean =>
      !this.shuttingDown
      && this.epoch === startEpoch
      && this.isWindowAlive()
      && this.client === client;

    try {
      const verifiedSessionId = await this.verifyLiveSessionId(controller.signal);
      if (!isHostContextUnchanged()) {
        return { status: 'cancelled', message: '窗口或会话状态已变化，已中止撤销核对' };
      }
      const pinnedSessionId = initialSyncSessionId ?? verifiedSessionId;
      const syncNow = this.getActiveSessionId()?.trim() || null;
      if (
        !pinnedSessionId
        || !verifiedSessionId
        || verifiedSessionId !== pinnedSessionId
        || (initialSyncSessionId !== null && syncNow !== pinnedSessionId)
      ) {
        return { status: 'locked', code: 'SESSION_CHANGED', message: '人类会话已失效或切换，已拒绝撤销核对' };
      }

      const byRev = this.pendingRevocations.get(req.changeId);
      if (!byRev || byRev.size === 0) {
        return {
          status: 'already_resolved',
          code: 'NO_PENDING_REVOKE',
          message: '该待撤销决定已由其他入口清理或不存在，无需重复撤销',
        };
      }
      // Check session ownership across the entire changeId BEFORE checking revision
      // so a foreign session cannot probe which revision has a pending revocation.
      const entries = [...byRev.values()];
      if (entries.some((entry) => entry.sessionId !== pinnedSessionId || entry.client !== client)) {
        return {
          status: 'uncertain',
          code: 'REVOKE_PENDING_OTHER_SESSION',
          message: '该变更存在其他会话的待核对撤销决定，已拒绝当前会话操作',
        };
      }
      const pending = byRev.get(req.expectedRevision);
      if (!pending) {
        const ownPending = entries.sort((a, b) => a.revision - b.revision)[0]!;
        return {
          status: 'uncertain',
          code: 'REVOKE_PENDING_RECONCILE',
          pendingRevision: ownPending.revision,
          message: `该变更在修订 r${ownPending.revision} 仍有未确认撤销的残留决定，请按原修订核对撤销`,
        };
      }

      const clearExactPending = () => {
        const map = this.pendingRevocations.get(req.changeId);
        if (map?.get(req.expectedRevision)?.decisionId === pending.decisionId) {
          map.delete(req.expectedRevision);
          if (map.size === 0) {
            this.pendingRevocations.delete(req.changeId);
          }
        }
      };

      let confirmed = false;
      try {
        const res = await client.revokeDecision({ decisionId: pending.decisionId });
        confirmed = res.ok === true && Number.isSafeInteger(res.revokedCount) && res.revokedCount >= 1;
      } catch {
        confirmed = false;
      }

      const postSessionId = await this.verifyLiveSessionId(controller.signal);
      const postSyncId = this.getActiveSessionId()?.trim() || null;
      if (!isHostContextUnchanged()) {
        if (confirmed) clearExactPending();
        return { status: 'cancelled', message: '窗口或会话状态已变化' };
      }
      if (!postSessionId || postSessionId !== pinnedSessionId || (initialSyncSessionId !== null && postSyncId !== pinnedSessionId)) {
        if (confirmed) clearExactPending();
        return { status: 'locked', code: 'SESSION_CHANGED', message: '人类会话已失效或切换' };
      }

      if (confirmed) {
        clearExactPending();
        return {
          status: 'revoked',
          code: 'PREVIOUS_DECISION_REVOKED',
          message: '已确认撤销上次残留决定，请刷新核对',
        };
      }

      return {
        status: 'uncertain',
        code: 'REVOKE_PENDING_RECONCILE',
        message: '上次残留决定仍未确认撤销，请待凭据服务恢复后再次点击「重试精确撤销」',
      };
    } catch {
      return {
        status: 'uncertain',
        code: 'REVOKE_PENDING_RECONCILE',
        message: '撤销核对过程异常中断，请待服务恢复后重试精确撤销',
      };
    } finally {
      this.confirmInFlight = false;
      clearTimeout(timer);
    }
  }
}
