import type { SessionVerificationResult } from './github-auth-coordinator.js';
import type { GitHubBotBindingRef, GitHubBotStatus } from './github-bot-coordinator.js';
import type {
  DesktopExpectedReviewerBindingPayload,
  DesktopLinkedHumanSessionReceipt,
  DesktopPreparedTrackReceipt,
  DesktopPrepareTrackProjectPolicyPayload,
  DesktopSetTrackReviewerReceipt,
  DesktopTrackReviewerReceipt,
  DesktopTrackReviewerUnavailableReason,
  IsolatedChangeDecisionFullClient,
} from './isolated-change-decision-bridge.js';

export const QUEST_HUMAN_SESSION_ID_RE = /^hsess-[A-Za-z0-9._:-]{1,128}$/;

export function isValidQuestHumanSessionId(value: unknown): value is string {
  return typeof value === 'string' && QUEST_HUMAN_SESSION_ID_RE.test(value);
}

export type TrackProjectPolicyPayload = DesktopPrepareTrackProjectPolicyPayload;
export type TrackReviewerUnavailableReason = DesktopTrackReviewerUnavailableReason;
export type LinkedHumanSessionReceipt = DesktopLinkedHumanSessionReceipt;
export type TrackReviewerReceipt = DesktopTrackReviewerReceipt;
export type ExpectedReviewerBindingPayload = DesktopExpectedReviewerBindingPayload;
export type SetTrackReviewerReceipt = DesktopSetTrackReviewerReceipt;
export type PreparedTrackReceipt = DesktopPreparedTrackReceipt;
export type TrackDecisionClientExtension = Pick<
  IsolatedChangeDecisionFullClient,
  'enabled' | 'linkSession' | 'unlinkSession' | 'getTrackReviewer' | 'setTrackReviewer' | 'prepareTrack'
>;

export interface DesktopTrackChangeRequest {
  readonly taskId: string;
  readonly url: string;
  readonly executorProfileId: string;
  readonly clientMsgId: string;
  readonly changeReviewer?: boolean;
}

export interface TrackSnapshotProject {
  readonly id: string;
  readonly name?: string;
  readonly isGitRepo?: boolean;
  readonly remoteUrl?: string;
  readonly githubMergePolicy?: {
    readonly mode?: 'human' | 'agent_profile';
    readonly executorProfileId?: string;
  };
  readonly githubMergePolicyRevision?: number;
}

export interface TrackSnapshotTask {
  readonly id: string;
  readonly code?: string;
  readonly projectId?: string;
  readonly memberProfiles?: readonly { readonly id: string; readonly name: string }[];
}

export interface TrackAuthoritativeSnapshot {
  readonly tasks?: readonly TrackSnapshotTask[];
  readonly projects?: readonly TrackSnapshotProject[];
  readonly assistantState?: {
    readonly changeApprovalEnabled?: boolean;
  };
}

export interface NativeReviewerSelectionPrompt {
  readonly kind: 'confirm_single' | 'select_multiple';
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly string[];
  readonly defaultId: number;
  readonly cancelId: number;
  /**
   * Parallel to `buttons`: index 0 is always `'cancel'`; index >= 1 maps to exact `profileId`.
   */
  readonly buttonProfileIds: readonly ('cancel' | string)[];
}

export type DesktopTrackChangeResult =
  | {
    readonly status: 'tracked';
    readonly change: Record<string, unknown>;
    readonly reviewerProfileId: string;
  }
  | {
    readonly status: 'cancelled' | 'unavailable' | 'locked' | 'drifted' | 'rejected' | 'failed';
    readonly code?: string;
    readonly message: string;
  };

export interface DesktopChangeTrackCoordinatorOptions {
  readonly platform?: string;
  readonly client?: TrackDecisionClientExtension | null;
  readonly isManagedDaemon: () => boolean;
  readonly isWindowAlive: () => boolean;
  readonly getActiveSessionId: () => string | undefined;
  readonly verifyActiveSession: (signal: AbortSignal) => Promise<SessionVerificationResult>;
  /**
   * Optional trusted Daemon session rotation seam invoked ONLY when recovering from
   * a screen-lock/window-reopen where the previous `hsess-*` was permanently unlinked
   * (`session_id_revoked`). Never fabricates or resurrects an old `hsess-*`.
   */
  readonly rotateHumanSession?: (signal: AbortSignal) => Promise<SessionVerificationResult>;
  readonly getBotStatus: () => Promise<GitHubBotStatus>;
  readonly readAuthoritativeSnapshot: (signal: AbortSignal) => Promise<TrackAuthoritativeSnapshot | null>;
  readonly selectReviewerNative: (
    prompt: NativeReviewerSelectionPrompt,
  ) => Promise<'cancel' | string>;
  readonly submitDaemonTrack: (input: {
    readonly taskId: string;
    readonly url: string;
    readonly executorProfileId: string;
    readonly clientMsgId: string;
    readonly signal: AbortSignal;
  }) => Promise<
    | { readonly ok: true; readonly change: Record<string, unknown> }
    | { readonly ok: false; readonly statusCode?: number; readonly message?: string }
  >;
  readonly requestTimeoutMs?: number;
}

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const GITHUB_PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9._-]{1,100})\/pull\/([1-9]\d*)$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function parseGitHubPrUrl(rawUrl: string): { readonly repository: string; readonly number: number } | null {
  if (typeof rawUrl !== 'string' || rawUrl.length > 512) return null;
  const match = GITHUB_PR_URL_RE.exec(rawUrl);
  if (!match) return null;
  const repository = match[1]!;
  const [, repoSegment] = repository.split('/');
  if (!repoSegment || repoSegment === '.' || repoSegment === '..') return null;
  const num = Number(match[2]);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return Object.freeze({ repository, number: num });
}

export function parseGitHubRepoFromRemoteUrl(remoteUrl: string | undefined): string | null {
  if (typeof remoteUrl !== 'string' || remoteUrl.trim().length === 0) return null;
  const trimmed = remoteUrl.trim().replace(/\.git$/i, '');
  const httpsMatch = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9._-]{1,100})$/i.exec(trimmed);
  if (httpsMatch) return httpsMatch[1]!;
  const sshMatch = /^git@github\.com:([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9._-]{1,100})$/i.exec(trimmed);
  if (sshMatch) return sshMatch[1]!;
  return null;
}

/**
 * Strict whitelist parser for renderer -> main PR tracking requests.
 * Rejects sessionId, reviewerProfileId, projectId, tokens, PEMs, or paths.
 */
export function parseDesktopTrackChangeRequest(raw: unknown): DesktopTrackChangeRequest | null {
  if (!isPlainRecord(raw)) return null;
  const allowed = new Set(['taskId', 'url', 'executorProfileId', 'clientMsgId', 'changeReviewer']);
  if (!Object.keys(raw).every((k) => allowed.has(k))) return null;

  if (
    typeof raw.taskId !== 'string'
    || !SAFE_ID_RE.test(raw.taskId)
    || typeof raw.url !== 'string'
    || !parseGitHubPrUrl(raw.url)
    || typeof raw.executorProfileId !== 'string'
    || !SAFE_ID_RE.test(raw.executorProfileId)
    || typeof raw.clientMsgId !== 'string'
    || !SAFE_ID_RE.test(raw.clientMsgId)
  ) {
    return null;
  }
  if (raw.changeReviewer !== undefined && typeof raw.changeReviewer !== 'boolean') {
    return null;
  }

  return Object.freeze({
    taskId: raw.taskId,
    url: raw.url,
    executorProfileId: raw.executorProfileId,
    clientMsgId: raw.clientMsgId,
    ...(raw.changeReviewer === true ? { changeReviewer: true } : {}),
  });
}

export function filterEligibleBoundReviewers(
  bindings: readonly GitHubBotBindingRef[],
  repository: string,
): readonly GitHubBotBindingRef[] {
  const targetRepo = repository.toLowerCase();
  return Object.freeze(
    bindings.filter(
      (b) =>
        b.role === 'reviewer'
        && b.status === 'active'
        && b.repositories.some((r) => r.fullName.toLowerCase() === targetRepo),
    ),
  );
}

export function buildNativeReviewerSelectionPrompt(input: {
  readonly projectId: string;
  readonly projectName?: string;
  readonly repository: string;
  readonly candidates: readonly GitHubBotBindingRef[];
  readonly previousReviewerProfileId?: string;
  readonly reconfirmationRequired?: boolean;
  readonly reconfirmationReason?: TrackReviewerUnavailableReason;
}): NativeReviewerSelectionPrompt {
  const {
    projectId,
    projectName,
    repository,
    candidates,
    previousReviewerProfileId,
    reconfirmationRequired,
    reconfirmationReason,
  } = input;
  const projectLabel = projectName ? `${projectName} (${projectId})` : projectId;
  const reconfirmNotice = reconfirmationRequired
    ? reconfirmationReason === 'binding_rebound_confirmation_required'
      ? '原固定审查者已更换 GitHub App 或安装绑定，不能沿用旧授权，请核对当前 App、安装身份与目标仓库后重新明确确认。'
      : '原固定审查者配置已失效或变更，请核对当前 App、安装身份与目标仓库后重新明确确认。'
    : undefined;

  if (candidates.length === 1) {
    const only = candidates[0]!;
    return Object.freeze({
      kind: 'confirm_single',
      title: reconfirmationRequired
        ? '受保护重新确认 · 固定项目独立审查者'
        : '受保护确认 · 固定项目独立审查者',
      message: reconfirmationRequired
        ? `原审查者绑定已变化，确认将当前「${only.appName}」(${only.profileId}) 重新固定为 ${repository} 的独立审查者？`
        : `确认将「${only.appName}」(${only.profileId}) 固定为 ${repository} 的独立审查者？`,
      detail: [
        ...(reconfirmNotice ? [reconfirmNotice, ''] : []),
        `项目：${projectLabel}`,
        `目标仓库：${repository}`,
        `当前 GitHub App：${only.appName} (appId=${only.appId}, profile=${only.profileId})`,
        `安装身份：${only.installationAccountLogin} (installationId=${only.installationId})`,
        `Bot 提交/审查身份：${only.commitIdentity.name}`,
        ...(previousReviewerProfileId ? [`原固定审查者：${previousReviewerProfileId}`] : []),
        '',
        '确认后将触发独立系统级高风险核验，并由隔离 Broker 按项目固定该独立审查者；后续追踪将直接复用。',
      ].join('\n'),
      buttons: Object.freeze(['取消', `确认固定：${only.appName} (${only.profileId})`]),
      defaultId: 0,
      cancelId: 0,
      buttonProfileIds: Object.freeze(['cancel', only.profileId]),
    });
  }

  const candidateLines = candidates.map(
    (c, idx) =>
      `${idx + 1}. ${c.appName} (appId=${c.appId}, profile=${c.profileId}) · 安装 ${c.installationAccountLogin}#${c.installationId} · ${c.commitIdentity.name}`,
  );
  return Object.freeze({
    kind: 'select_multiple',
    title: reconfirmationRequired
      ? '受保护重新选择 · 指定项目独立审查者'
      : '受保护选择 · 指定项目独立审查者',
    message: reconfirmationRequired
      ? `原审查者绑定已变化，请为 ${repository} 重新明确选择一个已绑定的独立审查者`
      : `请为 ${repository} 明确选择一个已绑定的独立审查者`,
    detail: [
      ...(reconfirmNotice ? [reconfirmNotice, ''] : []),
      `项目：${projectLabel}`,
      `目标仓库：${repository}`,
      ...(previousReviewerProfileId ? [`原固定审查者：${previousReviewerProfileId}`] : []),
      '可选的已绑定独立审查者：',
      ...candidateLines,
      '',
      '系统不会自动猜测或默认选取首个审查者。选择后将触发独立系统级高风险核验并由 Broker 按项目固定。',
    ].join('\n'),
    buttons: Object.freeze([
      '取消',
      ...candidates.map((c) => `${c.appName} (${c.profileId})`),
    ]),
    defaultId: 0,
    cancelId: 0,
    buttonProfileIds: Object.freeze(['cancel', ...candidates.map((c) => c.profileId)]),
  });
}

function resolveAuthoritativeTrackScope(
  snapshot: TrackAuthoritativeSnapshot | null,
  req: DesktopTrackChangeRequest,
  parsedPr: { readonly repository: string; readonly number: number },
):
  | {
    readonly ok: true;
    readonly projectId: string;
    readonly projectName?: string;
    readonly executorName: string;
    readonly projectPolicy: TrackProjectPolicyPayload;
  }
  | { readonly ok: false; readonly reason: 'drifted' | 'rejected'; readonly message: string } {
  if (!snapshot || snapshot.assistantState?.changeApprovalEnabled !== true) {
    return { ok: false, reason: 'rejected', message: 'Daemon 未启用变更审批或无法读取可信快照' };
  }
  const task = snapshot.tasks?.find((t) => t.id === req.taskId);
  if (!task || typeof task.projectId !== 'string' || !SAFE_ID_RE.test(task.projectId)) {
    return { ok: false, reason: 'rejected', message: '未找到目标任务或任务缺少关联项目' };
  }
  // Strictly require non-empty pinned memberProfiles (never skip when missing/empty).
  if (!Array.isArray(task.memberProfiles) || task.memberProfiles.length === 0) {
    return { ok: false, reason: 'rejected', message: '目标任务缺少固定成员身份（memberProfiles），已拒绝追踪' };
  }
  const matches = task.memberProfiles.filter((m) => m.id === req.executorProfileId);
  if (matches.length !== 1 || typeof matches[0]!.name !== 'string' || matches[0]!.name.trim().length === 0) {
    return { ok: false, reason: 'rejected', message: '所选执行者不在任务固定成员列表中或不唯一' };
  }
  const project = snapshot.projects?.find((p) => p.id === task.projectId);
  if (!project || !project.isGitRepo) {
    return { ok: false, reason: 'rejected', message: '关联项目不存在或不是 Git 仓库' };
  }
  const projectRepo = parseGitHubRepoFromRemoteUrl(project.remoteUrl);
  if (!projectRepo || projectRepo.toLowerCase() !== parsedPr.repository.toLowerCase()) {
    return { ok: false, reason: 'rejected', message: 'PR 仓库与项目 GitHub 远端地址不匹配' };
  }

  const mergeIdentityMode: 'human' | 'agent_profile' =
    project.githubMergePolicy?.mode === 'human' ? 'human' : 'agent_profile';
  const mergePolicyRevision =
    typeof project.githubMergePolicyRevision === 'number'
    && Number.isSafeInteger(project.githubMergePolicyRevision)
    && project.githubMergePolicyRevision >= 0
      ? project.githubMergePolicyRevision
      : 0;

  const rawDefaultExec = project.githubMergePolicy?.executorProfileId?.trim();
  const defaultExecutorProfileId =
    rawDefaultExec && SAFE_ID_RE.test(rawDefaultExec) ? rawDefaultExec : undefined;

  if (
    mergeIdentityMode === 'agent_profile'
    && defaultExecutorProfileId !== undefined
    && req.executorProfileId !== defaultExecutorProfileId
  ) {
    return {
      ok: false,
      reason: 'rejected',
      message: `所选执行者 (${req.executorProfileId}) 与项目指定合入执行者 (${defaultExecutorProfileId}) 不一致`,
    };
  }

  const projectPolicy: TrackProjectPolicyPayload = Object.freeze({
    mergeIdentityMode,
    mergePolicyRevision,
    ...(defaultExecutorProfileId !== undefined ? { defaultExecutorProfileId } : {}),
  });

  return {
    ok: true,
    projectId: project.id,
    projectName: project.name,
    executorName: matches[0]!.name,
    projectPolicy,
  };
}

function matchesPrepareTrackReceipt(
  receipt: PreparedTrackReceipt | undefined,
  expected: {
    readonly questSessionId: string;
    readonly projectId: string;
    readonly taskId: string;
    readonly repository: string;
    readonly number: number;
    readonly executorProfileId: string;
    readonly reviewerProfileId: string;
    readonly projectPolicy: TrackProjectPolicyPayload;
  },
): boolean {
  if (!receipt || !isPlainRecord(receipt)) {
    return false;
  }
  return (
    receipt.questSessionId === expected.questSessionId
    && receipt.projectId === expected.projectId
    && receipt.taskId === expected.taskId
    && typeof receipt.repository === 'string'
    && receipt.repository.toLowerCase() === expected.repository.toLowerCase()
    && typeof receipt.repositoryId === 'string'
    && receipt.repositoryId.trim().length > 0
    && receipt.number === expected.number
    && receipt.pinnedExecutorProfileId === expected.executorProfileId
    && receipt.reviewerProfileId === expected.reviewerProfileId
    && receipt.mergeIdentityMode === expected.projectPolicy.mergeIdentityMode
    && receipt.mergePolicyRevision === expected.projectPolicy.mergePolicyRevision
    && typeof receipt.policyConfirmed === 'boolean'
  );
}

/**
 * Standalone Desktop Main coordinator for:
 * 1. Explicit Quest `hsess-*` session linking & exact unlinking on `decision.sock`
 *    (non-interactive, managed Daemon only, late-response safe).
 * 2. Protected PR track preparation (`getTrackReviewer` -> explicit native reviewer
 *    confirm/select -> `setTrackReviewer` -> `prepareTrack` without session/reviewer -> Daemon `trackChange`).
 */
export class DesktopChangeTrackCoordinator {
  private readonly platform: string;
  private client: TrackDecisionClientExtension | null;
  private readonly isManagedDaemon: () => boolean;
  private readonly isWindowAlive: () => boolean;
  private readonly getActiveSessionId: () => string | undefined;
  private readonly verifyActiveSession: (signal: AbortSignal) => Promise<SessionVerificationResult>;
  private readonly rotateHumanSession?: (signal: AbortSignal) => Promise<SessionVerificationResult>;
  private readonly getBotStatus: () => Promise<GitHubBotStatus>;
  private readonly readAuthoritativeSnapshot: DesktopChangeTrackCoordinatorOptions['readAuthoritativeSnapshot'];
  private readonly selectReviewerNative: DesktopChangeTrackCoordinatorOptions['selectReviewerNative'];
  private readonly submitDaemonTrack: DesktopChangeTrackCoordinatorOptions['submitDaemonTrack'];
  private readonly requestTimeoutMs: number;

  private shuttingDown = false;
  private epoch = 0;
  private trackInFlight = false;
  private linkedSession: { readonly sessionId: string; readonly client: TrackDecisionClientExtension } | null = null;
  /**
   * Locally recorded `hsess-*` IDs that were invalidated by screen lock, window destroy,
   * client swap, shutdown, or broker `session_id_revoked`. NEVER reuse an ID in this set.
   */
  private readonly invalidatedSessionIds = new Set<string>();
  /**
   * Invalidated `hsess-*` IDs whose broker `unlinkSession` has NOT yet been confirmed
   * (e.g., broker was disconnected during screen lock). On reconnect, EVERY pending unlink
   * MUST be confirmed by the broker BEFORE any rotation or new `linkSession` is attempted.
   */
  private readonly pendingUnlinkSessions = new Map<string, TrackDecisionClientExtension>();

  constructor(options: DesktopChangeTrackCoordinatorOptions) {
    this.platform = options.platform ?? process.platform;
    this.client = options.client ?? null;
    this.isManagedDaemon = options.isManagedDaemon;
    this.isWindowAlive = options.isWindowAlive;
    this.getActiveSessionId = options.getActiveSessionId;
    this.verifyActiveSession = options.verifyActiveSession;
    this.rotateHumanSession = options.rotateHumanSession;
    this.getBotStatus = options.getBotStatus;
    this.readAuthoritativeSnapshot = options.readAuthoritativeSnapshot;
    this.selectReviewerNative = options.selectReviewerNative;
    this.submitDaemonTrack = options.submitDaemonTrack;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  setClient(client: TrackDecisionClientExtension | null): void {
    if (client === this.client) return;
    const prev = this.linkedSession;
    this.epoch += 1;
    this.linkedSession = null;
    this.client = client;
    if (prev) {
      this.invalidatedSessionIds.add(prev.sessionId);
      this.pendingUnlinkSessions.set(prev.sessionId, prev.client);
      void this.unlinkExact(prev.client, prev.sessionId);
    }
  }

  getLinkedSessionId(): string | undefined {
    return this.linkedSession?.sessionId;
  }

  getPendingUnlinkSessionIds(): readonly string[] {
    return Object.freeze([...this.pendingUnlinkSessions.keys()]);
  }

  private async unlinkExact(
    client: TrackDecisionClientExtension,
    sessionId: string,
  ): Promise<boolean> {
    if (!isValidQuestHumanSessionId(sessionId)) return true;
    try {
      const res = await client.unlinkSession({ questSessionId: sessionId });
      if (res && res.ok === true && typeof res.unlinked === 'boolean') {
        if (this.pendingUnlinkSessions.get(sessionId) === client) {
          this.pendingUnlinkSessions.delete(sessionId);
        }
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async handleSessionInvalidated(exactSessionId?: string): Promise<void> {
    this.epoch += 1;
    const currentLinked = this.linkedSession;
    const activeSyncId = this.getActiveSessionId()?.trim();
    const targetId = isValidQuestHumanSessionId(exactSessionId)
      ? exactSessionId
      : currentLinked?.sessionId
        ?? (isValidQuestHumanSessionId(activeSyncId) ? activeSyncId : undefined);
    if (currentLinked && (!targetId || currentLinked.sessionId === targetId)) {
      this.linkedSession = null;
    }
    const targetClient = currentLinked?.client ?? this.client;
    if (targetId) {
      this.invalidatedSessionIds.add(targetId);
      if (targetClient) {
        this.pendingUnlinkSessions.set(targetId, targetClient);
        await this.unlinkExact(targetClient, targetId);
      }
    }
  }

  async handleScreenLocked(): Promise<void> {
    await this.handleSessionInvalidated();
  }

  async handleWindowDestroyed(): Promise<void> {
    await this.handleSessionInvalidated();
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.handleSessionInvalidated();
  }

  private async verifyLiveQuestSessionId(signal: AbortSignal): Promise<string | null> {
    if (this.shuttingDown || !this.isWindowAlive() || !this.isManagedDaemon()) return null;
    try {
      const verified = await this.verifyActiveSession(signal);
      if (verified.valid === true && isValidQuestHumanSessionId(verified.sessionId)) {
        return verified.sessionId;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Ensures the current live managed `hsess-*` session is linked on `decision.sock`
   * (non-interactive). Safe against late/stale responses on session switch or invalidation.
   */
  async ensureSessionLinked(
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly sessionId: string }
    | { readonly ok: false; readonly status: 'unavailable' | 'locked' | 'cancelled' | 'failed'; readonly code: string; readonly message: string }
  > {
    if (this.platform !== 'linux') {
      return { ok: false, status: 'unavailable', code: 'unsupported_platform', message: '当前平台未启用受保护决定通道' };
    }
    if (!this.isManagedDaemon()) {
      return { ok: false, status: 'unavailable', code: 'EXTERNAL_DAEMON_UNSUPPORTED', message: '外接 Daemon 无可信主进程会话，已禁用受保护追踪与决定路径' };
    }
    if (this.shuttingDown || !this.isWindowAlive()) {
      return { ok: false, status: 'cancelled', code: 'WINDOW_UNAVAILABLE', message: '窗口不可用' };
    }
    const client = this.client;
    if (!client || !client.enabled) {
      return { ok: false, status: 'unavailable', code: 'service_missing', message: '未配置受保护决定通道' };
    }

    const startEpoch = this.epoch;
    const initialSyncId = this.getActiveSessionId()?.trim() || null;
    if (initialSyncId !== null && !isValidQuestHumanSessionId(initialSyncId)) {
      return { ok: false, status: 'locked', code: 'INVALID_SESSION_ID', message: '仅允许使用受信任的 hsess-* 会话标识' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(this.requestTimeoutMs, 10_000));
    timer.unref();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      // 0. Drain ANY pending unconfirmed unlinks (e.g. broker was disconnected during screen lock)
      //    BEFORE reusing or linking any session. Never proceed until broker confirms exact unlink.
      if (this.pendingUnlinkSessions.size > 0) {
        for (const [staleId, staleClient] of [...this.pendingUnlinkSessions.entries()]) {
          const confirmed = await this.unlinkExact(staleClient, staleId);
          if (this.shuttingDown || this.epoch !== startEpoch || !this.isWindowAlive() || this.client !== client) {
            return { ok: false, status: 'cancelled', code: 'CONTEXT_CHANGED', message: '会话或窗口状态已变化' };
          }
          if (!confirmed) {
            return {
              ok: false,
              status: 'unavailable',
              code: 'PENDING_UNLINK_UNCONFIRMED',
              message: '锁屏或切换前的旧会话核销尚未获 Broker 确认，已禁止复用旧会话与旧决定，请待服务恢复后重试',
            };
          }
        }
      }

      const verifiedId = await this.verifyLiveQuestSessionId(controller.signal);
      if (this.shuttingDown || this.epoch !== startEpoch || !this.isWindowAlive() || this.client !== client) {
        return { ok: false, status: 'cancelled', code: 'CONTEXT_CHANGED', message: '会话或窗口状态已变化' };
      }
      const syncNow = this.getActiveSessionId()?.trim() || null;
      if (!verifiedId || (initialSyncId !== null && verifiedId !== initialSyncId) || (syncNow !== null && syncNow !== verifiedId)) {
        return { ok: false, status: 'locked', code: 'SESSION_INVALID', message: '人类会话已失效或切换' };
      }

      const isValidLinkReceipt = (
        res: Awaited<ReturnType<TrackDecisionClientExtension['linkSession']>>,
        expectedSessionId: string,
      ): boolean =>
        res.ok === true
        && isPlainRecord(res.receipt)
        && res.receipt.questSessionId === expectedSessionId
        && typeof res.receipt.humanLogin === 'string'
        && res.receipt.humanLogin.trim().length > 0;

      const rotateAndLinkFreshSession = async (
        staleSessionId: string,
      ): Promise<
        | { readonly ok: true; readonly sessionId: string }
        | { readonly ok: false; readonly status: 'unavailable' | 'locked' | 'cancelled' | 'failed'; readonly code: string; readonly message: string }
      > => {
        if (!this.rotateHumanSession) {
          return {
            ok: false,
            status: 'locked',
            code: 'SESSION_ROTATION_REQUIRED',
            message: '原桌面会话已在锁屏或关闭后失效，需由可信 Daemon 签发新会话后方可继续',
          };
        }
        const rotated = await this.rotateHumanSession(controller.signal);
        if (this.shuttingDown || this.epoch !== startEpoch || !this.isWindowAlive() || this.client !== client) {
          return { ok: false, status: 'cancelled', code: 'CONTEXT_CHANGED', message: '会话或窗口状态已变化' };
        }
        if (
          rotated.valid !== true
          || !isValidQuestHumanSessionId(rotated.sessionId)
          || rotated.sessionId === staleSessionId
          || this.invalidatedSessionIds.has(rotated.sessionId)
        ) {
          return {
            ok: false,
            status: 'locked',
            code: 'SESSION_ROTATION_REQUIRED',
            message: '未能获取全新的受信任桌面会话，已拒绝复活旧会话',
          };
        }
        const rotatedLink = await client.linkSession({ questSessionId: rotated.sessionId });
        const postRotSync = this.getActiveSessionId()?.trim() || null;
        if (
          this.shuttingDown
          || this.epoch !== startEpoch
          || !this.isWindowAlive()
          || this.client !== client
          || (postRotSync !== null && postRotSync !== rotated.sessionId)
        ) {
          if (rotatedLink.ok) {
            this.invalidatedSessionIds.add(rotated.sessionId);
            this.pendingUnlinkSessions.set(rotated.sessionId, client);
            await this.unlinkExact(client, rotated.sessionId);
          }
          return { ok: false, status: 'cancelled', code: 'LATE_LINK_DISCARDED', message: '新会话关联期间状态已变化，已撤销迟到关联' };
        }
        if (!rotatedLink.ok) {
          if (rotatedLink.code === 'human_verification_required') {
            return { ok: false, status: 'locked', code: rotatedLink.code, message: rotatedLink.message ?? '需要系统级例行核验后才可关联新会话' };
          }
          if (rotatedLink.code === 'isolation_unverified' || rotatedLink.code === 'peer_untrusted' || rotatedLink.code === 'service_unavailable') {
            return { ok: false, status: 'unavailable', code: rotatedLink.code, message: rotatedLink.message ?? '隔离边界未通过校验' };
          }
          return { ok: false, status: 'failed', code: rotatedLink.code, message: rotatedLink.message ?? '新会话关联失败' };
        }
        if (!isValidLinkReceipt(rotatedLink, rotated.sessionId)) {
          this.invalidatedSessionIds.add(rotated.sessionId);
          this.pendingUnlinkSessions.set(rotated.sessionId, client);
          await this.unlinkExact(client, rotated.sessionId);
          return { ok: false, status: 'failed', code: 'LINK_RECEIPT_INVALID', message: '会话关联回执无效，已撤销' };
        }
        this.linkedSession = Object.freeze({ sessionId: rotated.sessionId, client });
        return { ok: true, sessionId: rotated.sessionId };
      };

      // If this hsess-* was locally invalidated (e.g. screen lock / window destroy), NEVER try
      // to reuse it or rely on broker error codes; immediately rotate to a fresh trusted hsess-*.
      if (this.invalidatedSessionIds.has(verifiedId)) {
        return await rotateAndLinkFreshSession(verifiedId);
      }

      if (this.linkedSession && this.linkedSession.client === client && this.linkedSession.sessionId === verifiedId) {
        return { ok: true, sessionId: verifiedId };
      }

      // If switching from an older linked session on the same client, unlink the exact old ID first.
      const previous = this.linkedSession;
      if (previous && previous.sessionId !== verifiedId) {
        this.linkedSession = null;
        this.invalidatedSessionIds.add(previous.sessionId);
        this.pendingUnlinkSessions.set(previous.sessionId, previous.client);
        const prevUnlinked = await this.unlinkExact(previous.client, previous.sessionId);
        if (!prevUnlinked) {
          return {
            ok: false,
            status: 'unavailable',
            code: 'PENDING_UNLINK_UNCONFIRMED',
            message: '旧会话核销尚未获 Broker 确认，已阻止建立新会话关联',
          };
        }
      }

      const linkRes = await client.linkSession({ questSessionId: verifiedId });
      // Guard against late linkSession completion after invalidation, switch, or shutdown.
      const postSyncId = this.getActiveSessionId()?.trim() || null;
      if (
        this.shuttingDown
        || this.epoch !== startEpoch
        || !this.isWindowAlive()
        || this.client !== client
        || (postSyncId !== null && postSyncId !== verifiedId)
      ) {
        if (linkRes.ok) {
          this.invalidatedSessionIds.add(verifiedId);
          this.pendingUnlinkSessions.set(verifiedId, client);
          await this.unlinkExact(client, verifiedId);
        }
        return { ok: false, status: 'cancelled', code: 'LATE_LINK_DISCARDED', message: '会话关联期间状态已变化，已撤销迟到关联' };
      }

      if (!linkRes.ok) {
        // Strictly rotate ONLY on explicit `session_id_revoked` (NEVER treat generic `unauthorized` as rotatable).
        if (linkRes.code === 'session_id_revoked') {
          this.invalidatedSessionIds.add(verifiedId);
          return await rotateAndLinkFreshSession(verifiedId);
        }
        if (linkRes.code === 'human_verification_required') {
          return { ok: false, status: 'locked', code: linkRes.code, message: linkRes.message ?? '需要系统级例行核验后才可关联会话' };
        }
        if (linkRes.code === 'isolation_unverified' || linkRes.code === 'peer_untrusted' || linkRes.code === 'service_unavailable') {
          return { ok: false, status: 'unavailable', code: linkRes.code, message: linkRes.message ?? '隔离边界未通过校验' };
        }
        return { ok: false, status: 'failed', code: linkRes.code, message: linkRes.message ?? '会话关联失败' };
      }

      if (!isValidLinkReceipt(linkRes, verifiedId)) {
        this.invalidatedSessionIds.add(verifiedId);
        this.pendingUnlinkSessions.set(verifiedId, client);
        await this.unlinkExact(client, verifiedId);
        return { ok: false, status: 'failed', code: 'LINK_RECEIPT_INVALID', message: '会话关联回执无效，已撤销' };
      }

      this.linkedSession = Object.freeze({ sessionId: verifiedId, client });
      return { ok: true, sessionId: verifiedId };
    } catch {
      return { ok: false, status: 'failed', code: 'LINK_FAILED', message: '会话关联异常中断' };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async prepareAndTrack(rawInput: unknown): Promise<DesktopTrackChangeResult> {
    const req = parseDesktopTrackChangeRequest(rawInput);
    if (!req) {
      return {
        status: 'rejected',
        code: 'INVALID_REQUEST',
        message: '追踪请求参数无效（禁止由渲染层传入会话、审查者、凭据或路径）',
      };
    }
    const parsedPr = parseGitHubPrUrl(req.url)!;

    if (this.platform !== 'linux') {
      return { status: 'unavailable', code: 'unsupported_platform', message: '当前平台未启用受保护追踪通道' };
    }
    if (!this.isManagedDaemon()) {
      return {
        status: 'unavailable',
        code: 'EXTERNAL_DAEMON_UNSUPPORTED',
        message: '外接 Daemon 无可信主进程会话，已禁用受保护追踪路径',
      };
    }
    if (this.shuttingDown || !this.isWindowAlive()) {
      return { status: 'cancelled', message: '窗口不可用，已取消追踪' };
    }
    const client = this.client;
    if (!client || !client.enabled) {
      return { status: 'unavailable', code: 'service_missing', message: '未配置受保护决定与追踪通道' };
    }
    if (this.trackInFlight) {
      return { status: 'rejected', code: 'TRACK_IN_PROGRESS', message: '已有 PR 追踪流程正在进行中，请勿重复提交' };
    }

    this.trackInFlight = true;
    const startEpoch = this.epoch;
    const initialSyncSessionId = this.getActiveSessionId()?.trim() || null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(this.requestTimeoutMs, 60_000));
    timer.unref();

    const isHostContextUnchanged = (): boolean =>
      !this.shuttingDown
      && this.epoch === startEpoch
      && this.isWindowAlive()
      && this.isManagedDaemon()
      && this.client === client;

    const assertPinnedSessionLive = async (
      pinnedSessionId: string,
    ): Promise<DesktopTrackChangeResult | null> => {
      if (!isHostContextUnchanged()) {
        return { status: 'cancelled', message: '窗口或会话状态已变化，已中止追踪' };
      }
      const syncId = this.getActiveSessionId()?.trim() || null;
      if ((initialSyncSessionId !== null && syncId !== pinnedSessionId) || (syncId !== null && syncId !== pinnedSessionId)) {
        return { status: 'locked', code: 'SESSION_CHANGED', message: '人类会话已失效或切换，已禁止追踪' };
      }
      const liveId = await this.verifyLiveQuestSessionId(controller.signal);
      if (!isHostContextUnchanged()) {
        return { status: 'cancelled', message: '窗口或会话状态已变化，已中止追踪' };
      }
      const syncAfter = this.getActiveSessionId()?.trim() || null;
      if (!liveId || liveId !== pinnedSessionId || (syncAfter !== null && syncAfter !== pinnedSessionId)) {
        return { status: 'locked', code: 'SESSION_CHANGED', message: '人类会话已失效或切换，已禁止追踪' };
      }
      return null;
    };

    try {
      // 1. Verify live hsess-* session and link on decision.sock (non-interactive).
      const linked = await this.ensureSessionLinked(controller.signal);
      if (!linked.ok) {
        return { status: linked.status, code: linked.code, message: linked.message };
      }
      const pinnedSessionId = linked.sessionId;

      // 2. Read authoritative Daemon snapshot and verify task/project/policy/repo match.
      const initialSnap = await this.readAuthoritativeSnapshot(controller.signal);
      const afterSnapErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterSnapErr) return afterSnapErr;

      const scope = resolveAuthoritativeTrackScope(initialSnap, req, parsedPr);
      if (!scope.ok) {
        return { status: scope.reason, message: scope.message };
      }

      // 3. Query Broker's pinned project reviewer AND passive Bot binding status (never pops up!).
      const [pinnedReviewerRes, botStatus] = await Promise.all([
        client.getTrackReviewer({ projectId: scope.projectId, repository: parsedPr.repository }),
        this.getBotStatus(),
      ]);
      const afterQueryErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterQueryErr) return afterQueryErr;

      if (!pinnedReviewerRes.ok) {
        if (pinnedReviewerRes.code === 'human_verification_required') {
          return {
            status: 'locked',
            code: pinnedReviewerRes.code,
            message: pinnedReviewerRes.message ?? '请先完成例行系统核验后再追踪 PR',
          };
        }
        return {
          status: 'unavailable',
          code: pinnedReviewerRes.code,
          message: pinnedReviewerRes.message ?? '无法读取项目固定独立审查者配置',
        };
      }

      if (botStatus.state === 'locked') {
        return {
          status: 'locked',
          code: 'BOT_VERIFICATION_REQUIRED',
          message: '受保护 Bot 状态已锁定，请先在「智能体管理」点击「系统核验解锁」后重读状态再追踪 PR',
        };
      }
      if (botStatus.state !== 'ready' || botStatus.reason !== 'ok') {
        return {
          status: 'unavailable',
          code: botStatus.reason,
          message: '受保护 GitHub Bot 服务不可用，无法核验已绑定的独立审查者',
        };
      }

      const reviewerReceipt = pinnedReviewerRes.receipt;
      if (
        !isPlainRecord(reviewerReceipt)
        || typeof reviewerReceipt.revision !== 'number'
        || !Number.isSafeInteger(reviewerReceipt.revision)
        || reviewerReceipt.revision < 0
        || (reviewerReceipt.requiresConfirmation === true && reviewerReceipt.reviewerProfileId !== undefined)
      ) {
        return {
          status: 'rejected',
          code: 'REVIEWER_RECEIPT_INVALID',
          message: '项目固定独立审查者回执格式无效，已拒绝追踪',
        };
      }

      const eligibleReviewers = filterEligibleBoundReviewers(botStatus.bindings, parsedPr.repository);
      const reconfirmationRequired = reviewerReceipt.requiresConfirmation === true;
      const currentPinnedId = reconfirmationRequired ? undefined : reviewerReceipt.reviewerProfileId;
      const pinnedStillValid =
        !req.changeReviewer
        && !reconfirmationRequired
        && typeof currentPinnedId === 'string'
        && eligibleReviewers.some((b) => b.profileId === currentPinnedId);

      let resolvedReviewerProfileId: string;
      if (pinnedStillValid) {
        resolvedReviewerProfileId = currentPinnedId!;
      } else {
        if (eligibleReviewers.length === 0) {
          return {
            status: 'unavailable',
            code: 'NO_BOUND_REVIEWER',
            message: `未找到针对仓库 ${parsedPr.repository} 的已绑定独立审查者（明鉴），请先在「智能体管理」绑定 reviewer 角色 GitHub App`,
          };
        }

        const prompt = buildNativeReviewerSelectionPrompt({
          projectId: scope.projectId,
          projectName: scope.projectName,
          repository: parsedPr.repository,
          candidates: eligibleReviewers,
          previousReviewerProfileId: currentPinnedId,
          reconfirmationRequired,
          reconfirmationReason: reviewerReceipt.reason,
        });
        const chosen = await this.selectReviewerNative(prompt);
        if (chosen === 'cancel') {
          return { status: 'cancelled', message: '已取消选择项目独立审查者' };
        }
        const chosenBinding = eligibleReviewers.find((c) => c.profileId === chosen);
        if (!chosenBinding) {
          return { status: 'rejected', code: 'INVALID_REVIEWER_CHOICE', message: '所选独立审查者不在受信任候选列表中' };
        }

        const afterSelectErr = await assertPinnedSessionLive(pinnedSessionId);
        if (afterSelectErr) return afterSelectErr;

        const setRes = await client.setTrackReviewer({
          projectId: scope.projectId,
          repository: parsedPr.repository,
          reviewerProfileId: chosen,
          expectedRevision: reviewerReceipt.revision,
          executorProfileId: req.executorProfileId,
          expectedReviewerBinding: Object.freeze({
            bindingId: chosenBinding.bindingId,
            appId: chosenBinding.appId,
            appNodeId: chosenBinding.appNodeId,
            botId: chosenBinding.commitIdentity.botId,
            botNodeId: chosenBinding.commitIdentity.botNodeId,
            installationId: chosenBinding.installationId,
          }),
        });
        const afterSetErr = await assertPinnedSessionLive(pinnedSessionId);
        if (afterSetErr) return afterSetErr;

        if (!setRes.ok) {
          if (setRes.code === 'human_verification_required') {
            return { status: 'locked', code: setRes.code, message: setRes.message ?? '固定独立审查者需要高风险系统核验，已中止' };
          }
          return { status: 'rejected', code: setRes.code, message: setRes.message ?? '固定项目独立审查者失败，请刷新核对' };
        }
        if (
          !isPlainRecord(setRes.receipt)
          || setRes.receipt.reviewerProfileId !== chosen
          || typeof setRes.receipt.revision !== 'number'
          || !Number.isSafeInteger(setRes.receipt.revision)
          || setRes.receipt.revision <= 0
        ) {
          return { status: 'rejected', code: 'SET_REVIEWER_RECEIPT_INVALID', message: '固定独立审查者回执无效，已拒绝追踪' };
        }
        resolvedReviewerProfileId = setRes.receipt.reviewerProfileId;
      }

      // 4. Re-read authoritative Daemon snapshot to verify task/project/policy did not drift.
      const prePrepSnap = await this.readAuthoritativeSnapshot(controller.signal);
      const afterPrePrepErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterPrePrepErr) return afterPrePrepErr;

      const latestScope = resolveAuthoritativeTrackScope(prePrepSnap, req, parsedPr);
      if (
        !latestScope.ok
        || latestScope.projectId !== scope.projectId
        || latestScope.executorName !== scope.executorName
        || latestScope.projectPolicy.mergeIdentityMode !== scope.projectPolicy.mergeIdentityMode
        || latestScope.projectPolicy.mergePolicyRevision !== scope.projectPolicy.mergePolicyRevision
        || latestScope.projectPolicy.defaultExecutorProfileId !== scope.projectPolicy.defaultExecutorProfileId
      ) {
        return { status: 'drifted', code: 'TRACK_SCOPE_DRIFTED', message: '任务成员、项目或合入策略已变化，已中止追踪，请刷新核对' };
      }

      // 5. Call prepareTrack with nested `projectPolicy` and strictly WITHOUT sessionId or reviewerProfileId.
      const prepRes = await client.prepareTrack({
        projectId: latestScope.projectId,
        taskId: req.taskId,
        executorProfileId: req.executorProfileId,
        ref: {
          provider: 'github',
          repository: parsedPr.repository,
          number: parsedPr.number,
        },
        projectPolicy: latestScope.projectPolicy,
      });
      const afterPrepErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterPrepErr) return afterPrepErr;

      if (!prepRes.ok) {
        if (prepRes.code === 'human_verification_required') {
          return { status: 'locked', code: prepRes.code, message: prepRes.message ?? '需要系统核验后才可追踪' };
        }
        return { status: 'rejected', code: prepRes.code, message: prepRes.message ?? '隔离追踪前置准备被拒绝' };
      }

      // Strictly verify EVERY field of prepareTrack receipt before submitting to Daemon.
      if (
        !matchesPrepareTrackReceipt(prepRes.receipt, {
          questSessionId: pinnedSessionId,
          projectId: latestScope.projectId,
          taskId: req.taskId,
          repository: parsedPr.repository,
          number: parsedPr.number,
          executorProfileId: req.executorProfileId,
          reviewerProfileId: resolvedReviewerProfileId,
          projectPolicy: latestScope.projectPolicy,
        })
      ) {
        return {
          status: 'rejected',
          code: 'PREPARE_RECEIPT_MISMATCH',
          message: '隔离追踪回执字段不完整或与当前目标/策略不匹配，已禁止提交',
        };
      }

      // 5b. Re-read authoritative Daemon snapshot AFTER prepareTrack awaits to catch
      //     any project/member/policy drift that happened while prepareTrack was in flight.
      const postPrepSnap = await this.readAuthoritativeSnapshot(controller.signal);
      const afterPostPrepErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterPostPrepErr) return afterPostPrepErr;

      const postPrepScope = resolveAuthoritativeTrackScope(postPrepSnap, req, parsedPr);
      if (
        !postPrepScope.ok
        || postPrepScope.projectId !== latestScope.projectId
        || postPrepScope.executorName !== latestScope.executorName
        || postPrepScope.projectPolicy.mergeIdentityMode !== latestScope.projectPolicy.mergeIdentityMode
        || postPrepScope.projectPolicy.mergePolicyRevision !== latestScope.projectPolicy.mergePolicyRevision
        || postPrepScope.projectPolicy.defaultExecutorProfileId !== latestScope.projectPolicy.defaultExecutorProfileId
      ) {
        return {
          status: 'drifted',
          code: 'TRACK_SCOPE_DRIFTED',
          message: '追踪准备期间任务成员、项目或合入策略已变化，已中止提交，请刷新核对',
        };
      }

      // 6. Trigger existing Daemon trackChange flow.
      const trackRes = await this.submitDaemonTrack({
        taskId: req.taskId,
        url: req.url,
        executorProfileId: req.executorProfileId,
        clientMsgId: req.clientMsgId,
        signal: controller.signal,
      });
      const afterTrackErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterTrackErr) return afterTrackErr;

      if (!trackRes.ok) {
        return {
          status: 'rejected',
          code: trackRes.statusCode ? `HTTP_${trackRes.statusCode}` : 'DAEMON_TRACK_FAILED',
          message: trackRes.message ?? '追踪 PR 失败，请核对地址与权限后重试',
        };
      }

      return {
        status: 'tracked',
        change: trackRes.change,
        reviewerProfileId: resolvedReviewerProfileId,
      };
    } catch {
      return { status: 'failed', message: '受保护 PR 追踪流程异常中断，请刷新核对' };
    } finally {
      this.trackInFlight = false;
      clearTimeout(timer);
    }
  }
}
