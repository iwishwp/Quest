import crypto from 'node:crypto';
import { parseGitHubAuthAction, type GitHubAuthAction } from './ipc-guard.js';

export type { GitHubAuthAction };

export type SupportedDesktopPlatform = 'linux' | 'darwin' | 'win32';

export type GitHubAuthState = 'unavailable' | 'locked' | 'ready';

export type GitHubAuthReason =
  | 'unsupported'
  | 'service_missing'
  | 'isolation_unverified'
  | 'human_verification_required'
  | 'unreachable'
  | 'ok';

export interface GitHubAuthStatus {
  platform: string;
  state: GitHubAuthState;
  reason: GitHubAuthReason;
  account?: string;
  repositories: string[];
  authorizationPending?: boolean;
}

export type GitHubAuthActionStatus = 'opened' | 'cancelled' | 'unavailable' | 'failed';

export interface GitHubAuthActionResult {
  status: GitHubAuthActionStatus;
}

export type FlowCancelReason =
  | 'user_cancelled'
  | 'window_destroyed'
  | 'window_reloaded'
  | 'session_invalidated'
  | 'flow_timeout'
  | 'service_disconnected'
  | 'service_replaced'
  | 'shutdown';

export type IsolatedFlowLifecycleState =
  | 'pending'
  | 'completed'
  | 'cancelled'
  | 'expired'
  | 'failed';

export interface IsolatedGitHubAuthStatusContext {
  readonly platform: string;
  readonly sessionId?: string;
  readonly activeRequestId?: string;
  readonly signal: AbortSignal;
}

export interface IsolatedGitHubAuthActionContext {
  readonly platform: string;
  readonly requestId: string;
  readonly sessionId: string;
  readonly signal: AbortSignal;
}

/**
 * Narrow injectable service boundary for the OS-isolated GitHub human credential
 * service (Track A).
 *
 * Security invariants:
 * - The isolated service owns all secrets, device/user codes, tokens, and any
 *   protected OS-level verification prompt.
 * - The desktop main process never touches secrets or opens ordinary dialogs as
 *   system verification.
 * - All return values are treated as untrusted and strictly whitelisted before
 *   crossing back to the renderer.
 */
export interface IsolatedGitHubAuthService {
  getStatus(context: IsolatedGitHubAuthStatusContext): Promise<unknown>;
  requestAuthorization(
    action: GitHubAuthAction,
    context: IsolatedGitHubAuthActionContext,
  ): Promise<unknown>;
  cancelActiveFlow?(context: {
    readonly requestId: string;
    readonly sessionId: string;
    readonly reason: FlowCancelReason;
  }): Promise<void> | void;
}

export interface SessionVerificationResult {
  readonly valid: boolean;
  readonly sessionId?: string;
  readonly revoked?: boolean;
}

export interface DesktopGitHubAuthCoordinatorOptions {
  platform?: string;
  service?: IsolatedGitHubAuthService | null;
  isWindowAlive: () => boolean;
  getActiveSessionId: () => string | undefined;
  verifyActiveSession?: (signal: AbortSignal) => Promise<SessionVerificationResult>;
  requestTimeoutMs?: number;
  flowTimeoutMs?: number;
}

const ALLOWED_STATES = new Set<string>(['unavailable', 'locked', 'ready']);
const ALLOWED_REASONS = new Set<string>([
  'unsupported',
  'service_missing',
  'isolation_unverified',
  'human_verification_required',
  'unreachable',
  'ok',
]);
const ALLOWED_ACTION_STATUSES = new Set<string>(['opened', 'cancelled', 'unavailable', 'failed']);

const WEAK_ISOLATION_MODES = new Set<string>([
  'same-user-file-permissions',
  'safe-storage-only',
  'in-process-test-fixture',
  'process-only',
  'env-override',
  'frontend-flag',
  'unisolated',
  'mock',
  'simulated',
  'none',
]);

// Standard GitHub username pattern (1..39 alphanumeric or single-hyphen characters, no leading/trailing/consecutive hyphens).
const SAFE_GITHUB_ACCOUNT_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/;
// Standard repository name segment (1..100 chars of alphanumeric, dot, underscore, hyphen).
const SAFE_GITHUB_REPO_SEGMENT_RE = /^[a-zA-Z0-9._-]{1,100}$/;
// GitHub Device Flow user_code shape (e.g. ABCD-EFGH); requires verified_binding provenance to allow.
const DEVICE_USER_CODE_SHAPE_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
// Explicit secret/token patterns that must NEVER appear in account or repository names.
const EXPLICIT_SECRET_PATTERNS: readonly RegExp[] = [
  /(?:^|[^a-zA-Z0-9])(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9_]+/i,
  /(?:^|[^a-zA-Z0-9])github_pat_[a-zA-Z0-9_]+/i,
  /(?:^|[^a-zA-Z0-9])(?:qboot|qhs|qag|qat)_[a-zA-Z0-9_-]+/i,
  /-----BEGIN\b/i,
  /\bBearer\s+/i,
];
const MAX_REPOSITORIES = 200;

export function isSupportedDesktopPlatform(platform: string): platform is SupportedDesktopPlatform {
  return platform === 'linux' || platform === 'darwin' || platform === 'win32';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function containsExplicitSecretPattern(value: string): boolean {
  for (const pattern of EXPLICIT_SECRET_PATTERNS) {
    if (pattern.test(value)) {
      return true;
    }
  }
  return false;
}

function hasUnverifiedIsolationSignal(raw: Record<string, unknown>): boolean {
  if (raw.isolationVerified === false || raw.isRealOsIsolation === false) {
    return true;
  }
  if (typeof raw.isolationMode === 'string') {
    const normalized = raw.isolationMode.trim().toLowerCase();
    if (normalized !== 'os-isolated' || WEAK_ISOLATION_MODES.has(normalized)) {
      return true;
    }
  }
  if (typeof raw.osVerificationStatus === 'string' && raw.osVerificationStatus !== 'verified') {
    return true;
  }
  return false;
}

function sanitizeAccountWithProvenance(
  raw: Record<string, unknown>,
): { valid: boolean; account?: string } {
  if (raw.identityVerified === false) {
    return { valid: false };
  }
  if (raw.accountSource === 'device_flow_prompt' || raw.accountSource === 'unverified') {
    return { valid: false };
  }
  if (raw.account === undefined) {
    return { valid: true, account: undefined };
  }
  if (typeof raw.account !== 'string') {
    return { valid: false };
  }
  const trimmed = raw.account.trim();
  if (!SAFE_GITHUB_ACCOUNT_RE.test(trimmed)) {
    return { valid: false };
  }
  if (containsExplicitSecretPattern(trimmed)) {
    return { valid: false };
  }
  if (typeof raw.userCode === 'string' && raw.userCode.trim() === trimmed) {
    return { valid: false };
  }
  // Short codes belong exclusively to the isolated protected prompt.
  // Because a real GitHub login could theoretically resemble 4-4 uppercase chars,
  // reject unverified user-code-shaped values unless provenance explicitly confirms
  // a verified bound GitHub identity (`accountSource === 'verified_binding'`).
  if (DEVICE_USER_CODE_SHAPE_RE.test(trimmed) && raw.accountSource !== 'verified_binding') {
    return { valid: false };
  }
  return { valid: true, account: trimmed };
}

function sanitizeRepositories(rawRepos: unknown): string[] {
  if (!Array.isArray(rawRepos)) {
    return [];
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of rawRepos) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed !== item || trimmed.includes(' ')) continue;
    if (containsExplicitSecretPattern(trimmed)) continue;
    const parts = trimmed.split('/');
    if (parts.length !== 2) continue;
    const [owner, repo] = parts;
    if (
      !owner
      || !repo
      || !SAFE_GITHUB_ACCOUNT_RE.test(owner)
      || repo === '.'
      || repo === '..'
      || !SAFE_GITHUB_REPO_SEGMENT_RE.test(repo)
    ) {
      continue;
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    deduped.push(trimmed);
    if (deduped.length >= MAX_REPOSITORIES) {
      break;
    }
  }
  return deduped;
}

export function sanitizeGitHubAuthStatus(
  platform: string,
  raw: unknown,
  hasLiveSession: boolean,
): GitHubAuthStatus {
  if (!isSupportedDesktopPlatform(platform)) {
    return {
      platform,
      state: 'unavailable',
      reason: 'unsupported',
      repositories: [],
    };
  }

  if (!isPlainRecord(raw)) {
    return {
      platform,
      state: 'unavailable',
      reason: 'unreachable',
      repositories: [],
    };
  }

  // Reject platform mismatch or malformed platform field.
  if (raw.platform !== undefined && (typeof raw.platform !== 'string' || raw.platform !== platform)) {
    return {
      platform,
      state: 'unavailable',
      reason: 'unreachable',
      repositories: [],
    };
  }

  // Reject malformed structural fields.
  if (raw.repositories !== undefined && !Array.isArray(raw.repositories)) {
    return {
      platform,
      state: 'unavailable',
      reason: 'unreachable',
      repositories: [],
    };
  }
  if (raw.account !== undefined && typeof raw.account !== 'string') {
    return {
      platform,
      state: 'unavailable',
      reason: 'unreachable',
      repositories: [],
    };
  }

  if (hasUnverifiedIsolationSignal(raw)) {
    return {
      platform,
      state: 'unavailable',
      reason: 'isolation_unverified',
      repositories: [],
    };
  }

  const rawState = typeof raw.state === 'string' && ALLOWED_STATES.has(raw.state)
    ? (raw.state as GitHubAuthState)
    : null;
  const rawReason = typeof raw.reason === 'string' && ALLOWED_REASONS.has(raw.reason)
    ? (raw.reason as GitHubAuthReason)
    : null;

  if (!rawState || !rawReason) {
    return {
      platform,
      state: 'unavailable',
      reason: 'unreachable',
      repositories: [],
    };
  }

  if (rawState === 'unavailable') {
    return {
      platform,
      state: 'unavailable',
      reason: rawReason === 'ok' ? 'unreachable' : rawReason,
      repositories: [],
    };
  }

  if (rawState === 'locked') {
    if (rawReason !== 'human_verification_required') {
      return {
        platform,
        state: 'unavailable',
        reason: 'unreachable',
        repositories: [],
      };
    }
    return {
      platform,
      state: 'locked',
      reason: 'human_verification_required',
      repositories: [],
    };
  }

  // rawState === 'ready'
  if (rawReason !== 'ok') {
    return {
      platform,
      state: 'unavailable',
      reason: 'unreachable',
      repositories: [],
    };
  }

  if (!hasLiveSession) {
    return {
      platform,
      state: 'locked',
      reason: 'human_verification_required',
      repositories: [],
    };
  }

  const accountCheck = sanitizeAccountWithProvenance(raw);
  if (!accountCheck.valid) {
    return {
      platform,
      state: 'unavailable',
      reason: 'unreachable',
      repositories: [],
    };
  }
  const repositories = sanitizeRepositories(raw.repositories);

  const sanitized: GitHubAuthStatus = {
    platform,
    state: 'ready',
    reason: 'ok',
    repositories,
  };
  if (accountCheck.account !== undefined) {
    sanitized.account = accountCheck.account;
  }
  return sanitized;
}

export function sanitizeGitHubAuthActionResult(
  raw: unknown,
  action: GitHubAuthAction,
): GitHubAuthActionResult {
  if (!isPlainRecord(raw)) {
    return { status: 'failed' };
  }
  if (hasUnverifiedIsolationSignal(raw)) {
    return { status: 'unavailable' };
  }
  const rawStatus =
    typeof raw.status === 'string' && ALLOWED_ACTION_STATUSES.has(raw.status)
      ? (raw.status as GitHubAuthActionStatus)
      : 'failed';
  if (action === 'cancel' && rawStatus === 'opened') {
    return { status: 'failed' };
  }
  return { status: rawStatus };
}

function isServiceUnreachableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string') {
    const normalized = code.toUpperCase();
    if (
      normalized === 'ENOENT' ||
      normalized === 'ECONNREFUSED' ||
      normalized === 'ECONNRESET' ||
      normalized === 'EPIPE' ||
      normalized === 'ETIMEDOUT' ||
      normalized === 'SERVICE_UNREACHABLE' ||
      normalized === 'SERVICE_DISCONNECTED' ||
      normalized === 'SERVICE_MISSING'
    ) {
      return true;
    }
  }
  return false;
}

const TERMINAL_FLOW_STATES = new Set<string>(['completed', 'cancelled', 'expired', 'failed']);

function isTerminalFlowReported(raw: unknown, activeRequestId: string): boolean {
  if (!isPlainRecord(raw)) {
    return false;
  }
  // Strict A/B contract: release ONLY when BOTH activeFlowRequestId matches
  // the exact activeRequestId AND activeFlowState is an explicit terminal state.
  // null, missing, mismatched ID, or standalone state must NEVER release the flow.
  if (
    typeof raw.activeFlowRequestId !== 'string' ||
    raw.activeFlowRequestId.trim() !== activeRequestId
  ) {
    return false;
  }
  return (
    typeof raw.activeFlowState === 'string' &&
    TERMINAL_FLOW_STATES.has(raw.activeFlowState)
  );
}

interface ActiveAuthorizationFlow {
  readonly requestId: string;
  readonly action: 'connect' | 'reauthenticate';
  readonly epoch: number;
  readonly sessionId: string;
  readonly service: IsolatedGitHubAuthService;
  phase: 'starting' | 'opened';
  controller?: AbortController;
  cancelReason?: FlowCancelReason;
  timeoutTimer?: ReturnType<typeof setTimeout>;
}

function runWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  controller: AbortController,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      controller.abort();
      const err = new Error('Isolated service timed out') as Error & { code?: string };
      err.code = 'ETIMEDOUT';
      reject(err);
    }, Math.max(10, timeoutMs));
    timer.unref();

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Coordinates GitHub human authorization requests from the trusted Electron
 * main window against an injectable OS-isolated service (Track A).
 *
 * Guarantees:
 * - Fail-closed by default when no verified isolated service is attached.
 * - Status is always re-read from the isolated service (never cached as ready).
 * - Deduplicates concurrent start requests (connect/reauthenticate).
 * - Prevents late/stale responses after cancel, window destroy, session
 *   invalidation, service disconnect, or app shutdown.
 * - Strictly whitelists all outputs and never leaks secrets or raw errors.
 */
export class DesktopGitHubAuthCoordinator {
  private readonly platform: string;
  private service: IsolatedGitHubAuthService | null;
  private readonly isWindowAlive: () => boolean;
  private readonly getActiveSessionId: () => string | undefined;
  private readonly verifyActiveSession?: (signal: AbortSignal) => Promise<SessionVerificationResult>;
  private readonly requestTimeoutMs: number;
  private readonly flowTimeoutMs: number;

  private epoch = 0;
  private shuttingDown = false;
  private activeFlow: ActiveAuthorizationFlow | null = null;
  private readonly inFlightStatusCalls = new Set<{
    controller: AbortController;
    sessionId?: string;
  }>();
  private readonly inFlightCancelControllers = new Set<AbortController>();
  private lastCancelEventReason: FlowCancelReason | null = null;
  private readonly revokedSessionIds = new Set<string>();
  private lastObservedSessionId: string | undefined;

  constructor(options: DesktopGitHubAuthCoordinatorOptions) {
    this.platform = options.platform ?? process.platform;
    this.service = options.service ?? null;
    this.isWindowAlive = options.isWindowAlive;
    this.getActiveSessionId = options.getActiveSessionId;
    this.verifyActiveSession = options.verifyActiveSession;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5000;
    this.flowTimeoutMs = options.flowTimeoutMs ?? 15 * 60 * 1000;
  }

  /**
   * Allows Track A wiring to attach or replace the isolated service implementation.
   * Any service transition (including replacing service A with non-null service B)
   * invalidates all in-flight operations from the previous service to prevent stale writes.
   */
  setService(service: IsolatedGitHubAuthService | null): void {
    if (service === this.service) {
      return;
    }
    const reason: FlowCancelReason = service === null ? 'service_disconnected' : 'service_replaced';
    this.abortAllInFlight(reason);
    this.service = service;
  }

  private getRawSessionId(): string | undefined {
    try {
      const id = this.getActiveSessionId();
      if (typeof id !== 'string') return undefined;
      const trimmed = id.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    } catch {
      return undefined;
    }
  }

  private getLiveSessionId(): string | undefined {
    const id = this.getRawSessionId();
    if (!id || this.revokedSessionIds.has(id)) {
      return undefined;
    }
    this.lastObservedSessionId = id;
    return id;
  }

  private async resolveVerifiedSessionId(
    signal: AbortSignal,
    startEpoch: number,
  ): Promise<string | undefined> {
    if (!this.verifyActiveSession) {
      return this.getLiveSessionId();
    }
    try {
      const verification = await runWithTimeout(
        this.verifyActiveSession(signal),
        this.requestTimeoutMs,
        new AbortController(),
      );
      if (this.shuttingDown || signal.aborted || this.epoch !== startEpoch) {
        // Expired verification from an old epoch must never revoke or disturb a newer generation.
        return undefined;
      }
      const rawId =
        typeof verification?.sessionId === 'string' && verification.sessionId.trim().length > 0
          ? verification.sessionId.trim()
          : undefined;
      if (!verification || verification.valid !== true || !rawId) {
        if (verification?.revoked && rawId) {
          // Targeted revocation: only revoke the explicitly reported session ID,
          // never a newer/different active session.
          this.handleSessionInvalidated(rawId);
        }
        return undefined;
      }
      if (this.revokedSessionIds.has(rawId)) {
        return undefined;
      }
      this.lastObservedSessionId = rawId;
      return rawId;
    } catch {
      return undefined;
    }
  }

  private async confirmSessionStillMatches(
    expectedSessionId: string | undefined,
    startEpoch: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (this.shuttingDown || signal.aborted || this.epoch !== startEpoch) {
      return false;
    }
    if (expectedSessionId !== undefined && this.revokedSessionIds.has(expectedSessionId)) {
      return false;
    }
    if (!this.verifyActiveSession) {
      return this.getLiveSessionId() === expectedSessionId;
    }
    // Check sync getter fast-path if it has already switched away from expectedSessionId.
    const rawSyncId = this.getRawSessionId();
    if (
      expectedSessionId !== undefined &&
      rawSyncId !== undefined &&
      rawSyncId !== expectedSessionId
    ) {
      return false;
    }
    if (expectedSessionId === undefined) {
      // For unauthenticated status reads, ensure we didn't switch into a different session state silently.
      const rechecked = await this.resolveVerifiedSessionId(signal, startEpoch);
      return rechecked === undefined;
    }
    const rechecked = await this.resolveVerifiedSessionId(signal, startEpoch);
    return rechecked === expectedSessionId && !this.revokedSessionIds.has(expectedSessionId);
  }

  private safeIsWindowAlive(): boolean {
    try {
      return this.isWindowAlive() === true;
    } catch {
      return false;
    }
  }

  private releaseActiveFlow(flow: ActiveAuthorizationFlow): void {
    if (flow.timeoutTimer) {
      clearTimeout(flow.timeoutTimer);
      flow.timeoutTimer = undefined;
    }
    if (this.activeFlow === flow) {
      this.activeFlow = null;
    }
  }

  private cancelFlowRecord(flow: ActiveAuthorizationFlow, reason: FlowCancelReason): void {
    this.releaseActiveFlow(flow);
    if (!flow.cancelReason) {
      flow.cancelReason = reason;
    }
    flow.controller?.abort();
    if (flow.service.cancelActiveFlow && reason !== 'service_disconnected') {
      try {
        void Promise.resolve(
          flow.service.cancelActiveFlow({
            requestId: flow.requestId,
            sessionId: flow.sessionId,
            reason,
          }),
        ).catch(() => {});
      } catch {
        // Swallow raw service errors.
      }
    }
  }

  private armFlowTimeout(flow: ActiveAuthorizationFlow): void {
    if (flow.timeoutTimer) {
      clearTimeout(flow.timeoutTimer);
    }
    flow.timeoutTimer = setTimeout(() => {
      if (this.activeFlow === flow) {
        this.cancelFlowRecord(flow, 'flow_timeout');
      }
    }, Math.max(10, this.flowTimeoutMs));
    flow.timeoutTimer.unref();
  }

  private abortAllInFlight(reason: FlowCancelReason): void {
    this.epoch += 1;
    this.lastCancelEventReason = reason;

    for (const entry of this.inFlightStatusCalls) {
      entry.controller.abort();
    }
    this.inFlightStatusCalls.clear();

    for (const controller of this.inFlightCancelControllers) {
      controller.abort();
    }
    this.inFlightCancelControllers.clear();

    const active = this.activeFlow;
    if (active) {
      this.cancelFlowRecord(active, reason);
    }
  }

  handleWindowDestroyed(): void {
    this.abortAllInFlight('window_destroyed');
  }

  handleMainDocumentReloaded(): void {
    this.abortAllInFlight('window_reloaded');
  }

  handleSessionInvalidated(invalidatedSessionId?: string): void {
    const explicitId =
      typeof invalidatedSessionId === 'string' && invalidatedSessionId.trim().length > 0
        ? invalidatedSessionId.trim()
        : undefined;

    if (explicitId) {
      // Targeted revocation: ONLY revoke and cancel state belonging to `explicitId`.
      // Never revoke or cancel a different/newer active session (e.g. session B).
      this.revokedSessionIds.add(explicitId);
      if (this.lastObservedSessionId === explicitId) {
        this.lastObservedSessionId = undefined;
      }
      for (const entry of this.inFlightStatusCalls) {
        if (entry.sessionId === explicitId) {
          entry.controller.abort();
        }
      }
      if (this.activeFlow && this.activeFlow.sessionId === explicitId) {
        this.lastCancelEventReason = 'session_invalidated';
        this.cancelFlowRecord(this.activeFlow, 'session_invalidated');
      }
      if (this.getRawSessionId() === explicitId) {
        this.epoch += 1;
        this.lastCancelEventReason = 'session_invalidated';
      }
      return;
    }

    const candidates = [
      this.activeFlow?.sessionId,
      this.lastObservedSessionId,
      this.getRawSessionId(),
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        this.revokedSessionIds.add(candidate.trim());
      }
    }
    this.lastObservedSessionId = undefined;
    this.abortAllInFlight('session_invalidated');
  }

  handleServiceDisconnected(): void {
    this.abortAllInFlight('service_disconnected');
  }

  shutdown(): void {
    this.shuttingDown = true;
    this.abortAllInFlight('shutdown');
  }

  async getGitHubAuthStatus(): Promise<GitHubAuthStatus> {
    if (!isSupportedDesktopPlatform(this.platform)) {
      return {
        platform: this.platform,
        state: 'unavailable',
        reason: 'unsupported',
        repositories: [],
      };
    }

    const service = this.service;
    if (!service || this.shuttingDown) {
      return {
        platform: this.platform,
        state: 'unavailable',
        reason: 'service_missing',
        repositories: [],
      };
    }

    if (!this.safeIsWindowAlive()) {
      return {
        platform: this.platform,
        state: 'unavailable',
        reason: 'unreachable',
        repositories: [],
      };
    }

    const startEpoch = this.epoch;
    const controller = new AbortController();
    const statusEntry: { controller: AbortController; sessionId?: string } = { controller };
    this.inFlightStatusCalls.add(statusEntry);

    try {
      const startSessionId = this.verifyActiveSession
        ? await this.resolveVerifiedSessionId(controller.signal, startEpoch)
        : this.getLiveSessionId();
      statusEntry.sessionId = startSessionId;
      if (
        this.shuttingDown ||
        this.service !== service ||
        this.epoch !== startEpoch ||
        controller.signal.aborted ||
        !this.safeIsWindowAlive()
      ) {
        if (this.lastCancelEventReason === 'session_invalidated' && !this.getLiveSessionId()) {
          return {
            platform: this.platform,
            state: 'locked',
            reason: 'human_verification_required',
            repositories: [],
          };
        }
        return {
          platform: this.platform,
          state: 'unavailable',
          reason: 'unreachable',
          repositories: [],
        };
      }

      const trackedFlow =
        this.activeFlow &&
        this.activeFlow.phase === 'opened' &&
        this.activeFlow.service === service &&
        this.activeFlow.sessionId === startSessionId
          ? this.activeFlow
          : null;

      const raw = await runWithTimeout(
        service.getStatus({
          platform: this.platform,
          sessionId: startSessionId,
          activeRequestId: trackedFlow?.requestId,
          signal: controller.signal,
        }),
        this.requestTimeoutMs,
        controller,
      );

      // Guard against late responses arriving after window destroy, session
      // invalidation/switch, service disconnect/replacement, or shutdown.
      const sessionStillValid = await this.confirmSessionStillMatches(
        startSessionId,
        startEpoch,
        controller.signal,
      );
      if (
        !sessionStillValid ||
        this.shuttingDown ||
        this.service !== service ||
        this.epoch !== startEpoch ||
        controller.signal.aborted ||
        !this.safeIsWindowAlive()
      ) {
        if (
          (this.lastCancelEventReason === 'session_invalidated' ||
            (startSessionId !== undefined && this.revokedSessionIds.has(startSessionId))) &&
          !this.getLiveSessionId()
        ) {
          return {
            platform: this.platform,
            state: 'locked',
            reason: 'human_verification_required',
            repositories: [],
          };
        }
        return {
          platform: this.platform,
          state: 'unavailable',
          reason: 'unreachable',
          repositories: [],
        };
      }

      // Release owned opened flow only when the isolated service explicitly
      // reports a terminal flow state (works for same-account reauthentication).
      if (trackedFlow && this.activeFlow === trackedFlow && isTerminalFlowReported(raw, trackedFlow.requestId)) {
        this.releaseActiveFlow(trackedFlow);
      }

      const sanitized = sanitizeGitHubAuthStatus(this.platform, raw, Boolean(startSessionId));
      // Surface only a non-secret boolean when the isolated service explicitly confirms
      // this session's owned flow is still `pending`, so renderer UI preserves the cancel
      // control across early refreshes and SettingsModal reopen without leaking requestId/flowId/codes.
      const serviceConfirmedPending =
        isPlainRecord(raw)
        && trackedFlow !== null
        && raw.activeFlowRequestId === trackedFlow.requestId
        && raw.activeFlowState === 'pending';
      if (
        sanitized.state === 'ready'
        && sanitized.reason === 'ok'
        && serviceConfirmedPending
        && this.activeFlow === trackedFlow
        && this.activeFlow.phase === 'opened'
        && this.activeFlow.sessionId === startSessionId
      ) {
        return {
          ...sanitized,
          authorizationPending: true,
        };
      }
      return sanitized;
    } catch {
      // Never propagate raw error text or stack traces.
      return {
        platform: this.platform,
        state: 'unavailable',
        reason: 'unreachable',
        repositories: [],
      };
    } finally {
      this.inFlightStatusCalls.delete(statusEntry);
    }
  }

  async requestGitHubAuthorization(rawAction: unknown): Promise<GitHubAuthActionResult> {
    const action = parseGitHubAuthAction(rawAction);
    if (!action) {
      return { status: 'failed' };
    }

    if (!isSupportedDesktopPlatform(this.platform)) {
      return { status: 'unavailable' };
    }

    const service = this.service;
    if (!service || this.shuttingDown) {
      return { status: 'unavailable' };
    }

    if (!this.safeIsWindowAlive()) {
      return { status: 'failed' };
    }

    if (action === 'cancel') {
      return this.handleCancelRequest(service);
    }

    // Prevent duplicate concurrent or sequential start requests while a flow
    // is starting OR already opened and awaiting completion/cancellation.
    if (this.activeFlow !== null) {
      return { status: 'failed' };
    }

    const startEpoch = this.epoch;
    const controller = new AbortController();
    let sessionId: string | undefined;
    if (this.verifyActiveSession) {
      sessionId = await this.resolveVerifiedSessionId(controller.signal, startEpoch);
      if (
        !sessionId ||
        this.shuttingDown ||
        this.service !== service ||
        this.epoch !== startEpoch ||
        controller.signal.aborted ||
        !this.safeIsWindowAlive() ||
        this.activeFlow !== null
      ) {
        if (
          this.lastCancelEventReason === 'service_disconnected' ||
          this.lastCancelEventReason === 'service_replaced'
        ) {
          return { status: 'unavailable' };
        }
        return { status: 'failed' };
      }
    } else {
      sessionId = this.getLiveSessionId();
      if (!sessionId) {
        return { status: 'failed' };
      }
    }

    const requestId = crypto.randomUUID();
    const flow: ActiveAuthorizationFlow = {
      requestId,
      action,
      epoch: startEpoch,
      sessionId,
      service,
      phase: 'starting',
      controller,
    };
    this.activeFlow = flow;

    let keepOpenedFlow = false;
    try {
      const raw = await runWithTimeout(
        service.requestAuthorization(action, {
          platform: this.platform,
          requestId,
          sessionId,
          signal: controller.signal,
        }),
        this.requestTimeoutMs,
        controller,
      );

      // Anti-late-write / stale-response guard.
      if (flow.cancelReason === 'user_cancelled') {
        return { status: 'cancelled' };
      }
      if (
        flow.cancelReason === 'service_disconnected' ||
        flow.cancelReason === 'service_replaced'
      ) {
        return { status: 'unavailable' };
      }
      if (
        flow.cancelReason === 'window_destroyed' ||
        flow.cancelReason === 'window_reloaded' ||
        flow.cancelReason === 'session_invalidated' ||
        flow.cancelReason === 'flow_timeout' ||
        flow.cancelReason === 'shutdown'
      ) {
        return { status: 'failed' };
      }

      const sessionStillValid = await this.confirmSessionStillMatches(
        sessionId,
        startEpoch,
        controller.signal,
      );
      if (
        !sessionStillValid ||
        this.shuttingDown ||
        this.service !== service ||
        this.epoch !== startEpoch ||
        controller.signal.aborted ||
        !this.safeIsWindowAlive()
      ) {
        // If the isolated service started a flow under the old session before we
        // detected the switch/invalidation, cancel that exact old session+requestId.
        const sanitizedLate = sanitizeGitHubAuthActionResult(raw, action);
        if (sanitizedLate.status === 'opened' && !flow.cancelReason) {
          this.cancelFlowRecord(flow, 'session_invalidated');
        }
        return { status: 'failed' };
      }

      const result = sanitizeGitHubAuthActionResult(raw, action);
      if (result.status === 'opened' && this.activeFlow === flow) {
        flow.phase = 'opened';
        flow.controller = undefined;
        this.armFlowTimeout(flow);
        keepOpenedFlow = true;
      }
      return result;
    } catch (err) {
      if (flow.cancelReason === 'user_cancelled') {
        return { status: 'cancelled' };
      }
      if (
        flow.cancelReason === 'service_disconnected' ||
        flow.cancelReason === 'service_replaced'
      ) {
        return { status: 'unavailable' };
      }
      if (flow.cancelReason !== undefined) {
        return { status: 'failed' };
      }
      if (
        err &&
        typeof err === 'object' &&
        (err as { code?: unknown }).code === 'ETIMEDOUT'
      ) {
        // Bounded exact cleanup for timed-out start request (e.g. service ignored AbortSignal):
        // cancel ONLY the original flow's sessionId+requestId without misreporting 'cancelled'.
        this.cancelFlowRecord(flow, 'flow_timeout');
        return { status: 'unavailable' };
      }
      if (isServiceUnreachableError(err)) {
        return { status: 'unavailable' };
      }
      return { status: 'failed' };
    } finally {
      if (!keepOpenedFlow && this.activeFlow === flow) {
        this.releaseActiveFlow(flow);
      }
    }
  }

  private async handleCancelRequest(
    service: IsolatedGitHubAuthService,
  ): Promise<GitHubAuthActionResult> {
    // Pin target flow, epoch, and service BEFORE any async await so a stale
    // cancel can never cancel a newer flow or fire duplicate cancellations.
    const startEpoch = this.epoch;
    const pinnedFlow =
      this.activeFlow && this.activeFlow.service === service ? this.activeFlow : null;
    const controller = new AbortController();
    this.inFlightCancelControllers.add(controller);

    try {
      const currentSessionId = this.verifyActiveSession
        ? await this.resolveVerifiedSessionId(controller.signal, startEpoch)
        : this.getLiveSessionId();

      // Re-verify invariants before performing ANY side effect.
      if (
        this.shuttingDown ||
        this.service !== service ||
        this.epoch !== startEpoch ||
        controller.signal.aborted ||
        !this.safeIsWindowAlive()
      ) {
        if (
          this.lastCancelEventReason === 'service_disconnected' ||
          this.lastCancelEventReason === 'service_replaced'
        ) {
          return { status: 'unavailable' };
        }
        return { status: 'failed' };
      }

      if (!currentSessionId) {
        return { status: 'failed' };
      }

      let cancelledFlow: ActiveAuthorizationFlow | null = null;
      if (pinnedFlow !== null) {
        // Ensure the pinned flow is still the live uncancelled flow for this exact session.
        if (
          this.activeFlow !== pinnedFlow ||
          pinnedFlow.cancelReason !== undefined ||
          pinnedFlow.sessionId !== currentSessionId
        ) {
          return { status: 'failed' };
        }
        cancelledFlow = pinnedFlow;
        this.releaseActiveFlow(pinnedFlow);
        pinnedFlow.cancelReason = 'user_cancelled';
        pinnedFlow.controller?.abort();
        if (service.cancelActiveFlow) {
          try {
            await Promise.resolve(
              service.cancelActiveFlow({
                requestId: pinnedFlow.requestId,
                sessionId: pinnedFlow.sessionId,
                reason: 'user_cancelled',
              }),
            );
          } catch {
            // Continue to explicit cancel request below or fall back cleanly.
          }
        }
        // Re-check invariants after awaiting cancelActiveFlow before invoking requestAuthorization('cancel').
        if (
          this.shuttingDown ||
          this.service !== service ||
          this.epoch !== startEpoch ||
          controller.signal.aborted ||
          !this.safeIsWindowAlive() ||
          this.revokedSessionIds.has(pinnedFlow.sessionId)
        ) {
          return { status: 'cancelled' };
        }
      } else if (this.activeFlow !== null) {
        // A newer flow started while this unpinned cancel was awaiting verification;
        // never cancel a flow that did not exist when cancel was requested.
        return { status: 'failed' };
      }

      const requestId = cancelledFlow?.requestId ?? crypto.randomUUID();
      const targetSessionId = cancelledFlow?.sessionId ?? currentSessionId;

      const raw = await runWithTimeout(
        service.requestAuthorization('cancel', {
          platform: this.platform,
          requestId,
          sessionId: targetSessionId,
          signal: controller.signal,
        }),
        this.requestTimeoutMs,
        controller,
      );

      if (
        this.shuttingDown ||
        this.service !== service ||
        this.epoch !== startEpoch ||
        controller.signal.aborted ||
        !this.safeIsWindowAlive() ||
        this.revokedSessionIds.has(targetSessionId)
      ) {
        if (
          this.lastCancelEventReason === 'service_disconnected' ||
          this.lastCancelEventReason === 'service_replaced'
        ) {
          return { status: 'unavailable' };
        }
        return cancelledFlow ? { status: 'cancelled' } : { status: 'failed' };
      }

      return sanitizeGitHubAuthActionResult(raw, 'cancel');
    } catch (err) {
      if (isServiceUnreachableError(err)) {
        return { status: 'unavailable' };
      }
      return { status: 'failed' };
    } finally {
      this.inFlightCancelControllers.delete(controller);
    }
  }
}
