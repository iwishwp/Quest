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
}

export type GitHubAuthActionStatus = 'opened' | 'cancelled' | 'unavailable' | 'failed';

export interface GitHubAuthActionResult {
  status: GitHubAuthActionStatus;
}

export type FlowCancelReason =
  | 'user_cancelled'
  | 'window_destroyed'
  | 'session_invalidated'
  | 'service_disconnected'
  | 'service_replaced'
  | 'shutdown';

export interface IsolatedGitHubAuthStatusContext {
  readonly platform: string;
  readonly sessionId?: string;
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

// Standard GitHub username pattern (1..39 alphanumeric or single-hyphen characters).
const SAFE_GITHUB_ACCOUNT_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/;
// Standard owner/repo pattern, forbidding whitespace, URL schemes, and path traversal.
const SAFE_GITHUB_REPO_RE = /^[a-zA-Z0-9._-]{1,100}\/[a-zA-Z0-9._-]{1,100}$/;
const MAX_REPOSITORIES = 200;

export function isSupportedDesktopPlatform(platform: string): platform is SupportedDesktopPlatform {
  return platform === 'linux' || platform === 'darwin' || platform === 'win32';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function sanitizeAccount(rawAccount: unknown): string | undefined {
  if (typeof rawAccount !== 'string') {
    return undefined;
  }
  const trimmed = rawAccount.trim();
  if (!SAFE_GITHUB_ACCOUNT_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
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
    if (!SAFE_GITHUB_REPO_RE.test(trimmed)) continue;
    const [owner, repo] = trimmed.split('/');
    if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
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

  const account = sanitizeAccount(raw.account);
  const repositories = sanitizeRepositories(raw.repositories);

  const sanitized: GitHubAuthStatus = {
    platform,
    state: 'ready',
    reason: 'ok',
    repositories,
  };
  if (account !== undefined) {
    sanitized.account = account;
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

interface InFlightStart {
  readonly requestId: string;
  readonly action: 'connect' | 'reauthenticate';
  readonly epoch: number;
  readonly sessionId: string;
  readonly controller: AbortController;
  cancelReason?: FlowCancelReason;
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

  private epoch = 0;
  private shuttingDown = false;
  private inFlightStart: InFlightStart | null = null;
  private readonly inFlightStatusControllers = new Set<AbortController>();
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

  private async resolveVerifiedSessionId(signal: AbortSignal): Promise<string | undefined> {
    if (!this.verifyActiveSession) {
      return this.getLiveSessionId();
    }
    try {
      const verification = await this.verifyActiveSession(signal);
      const rawId =
        typeof verification?.sessionId === 'string' && verification.sessionId.trim().length > 0
          ? verification.sessionId.trim()
          : undefined;
      if (!verification || verification.valid !== true || !rawId) {
        if (verification?.revoked) {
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

  private safeIsWindowAlive(): boolean {
    try {
      return this.isWindowAlive() === true;
    } catch {
      return false;
    }
  }

  private abortAllInFlight(reason: FlowCancelReason): void {
    this.epoch += 1;
    this.lastCancelEventReason = reason;

    for (const controller of this.inFlightStatusControllers) {
      controller.abort();
    }
    this.inFlightStatusControllers.clear();

    const active = this.inFlightStart;
    if (active) {
      active.cancelReason = reason;
      this.inFlightStart = null;
      active.controller.abort();
      if (this.service?.cancelActiveFlow && reason !== 'service_disconnected') {
        try {
          void Promise.resolve(
            this.service.cancelActiveFlow({
              requestId: active.requestId,
              sessionId: active.sessionId,
              reason,
            }),
          ).catch(() => {});
        } catch {
          // Swallow raw service errors.
        }
      }
    }
  }

  handleWindowDestroyed(): void {
    this.abortAllInFlight('window_destroyed');
  }

  handleSessionInvalidated(invalidatedSessionId?: string): void {
    const candidates = [
      invalidatedSessionId,
      this.inFlightStart?.sessionId,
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
    this.inFlightStatusControllers.add(controller);

    try {
      const startSessionId = this.verifyActiveSession
        ? await this.resolveVerifiedSessionId(controller.signal)
        : this.getLiveSessionId();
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

      const raw = await runWithTimeout(
        service.getStatus({
          platform: this.platform,
          sessionId: startSessionId,
          signal: controller.signal,
        }),
        this.requestTimeoutMs,
        controller,
      );

      // Guard against late responses arriving after window destroy, session
      // invalidation, service disconnect/replacement, or shutdown.
      if (
        this.shuttingDown ||
        this.service !== service ||
        this.epoch !== startEpoch ||
        controller.signal.aborted ||
        !this.safeIsWindowAlive() ||
        (startSessionId !== undefined && this.revokedSessionIds.has(startSessionId)) ||
        (!this.verifyActiveSession && this.getLiveSessionId() !== startSessionId)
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

      return sanitizeGitHubAuthStatus(this.platform, raw, Boolean(startSessionId));
    } catch {
      // Never propagate raw error text or stack traces.
      return {
        platform: this.platform,
        state: 'unavailable',
        reason: 'unreachable',
        repositories: [],
      };
    } finally {
      this.inFlightStatusControllers.delete(controller);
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

    // Prevent duplicate concurrent start requests (connect / reauthenticate).
    if (this.inFlightStart !== null) {
      return { status: 'failed' };
    }

    const startEpoch = this.epoch;
    const controller = new AbortController();
    let sessionId: string | undefined;
    if (this.verifyActiveSession) {
      sessionId = await this.resolveVerifiedSessionId(controller.signal);
      if (
        !sessionId ||
        this.shuttingDown ||
        this.service !== service ||
        this.epoch !== startEpoch ||
        controller.signal.aborted ||
        !this.safeIsWindowAlive() ||
        this.inFlightStart !== null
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
    const inFlight: InFlightStart = {
      requestId,
      action,
      epoch: startEpoch,
      sessionId,
      controller,
    };
    this.inFlightStart = inFlight;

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
      if (inFlight.cancelReason === 'user_cancelled') {
        return { status: 'cancelled' };
      }
      if (
        inFlight.cancelReason === 'service_disconnected' ||
        inFlight.cancelReason === 'service_replaced'
      ) {
        return { status: 'unavailable' };
      }
      if (
        inFlight.cancelReason === 'window_destroyed' ||
        inFlight.cancelReason === 'session_invalidated' ||
        inFlight.cancelReason === 'shutdown'
      ) {
        return { status: 'failed' };
      }
      if (
        this.shuttingDown ||
        this.service !== service ||
        this.epoch !== startEpoch ||
        controller.signal.aborted ||
        !this.safeIsWindowAlive() ||
        this.revokedSessionIds.has(sessionId) ||
        (!this.verifyActiveSession && this.getLiveSessionId() !== sessionId)
      ) {
        return { status: 'failed' };
      }

      return sanitizeGitHubAuthActionResult(raw, action);
    } catch (err) {
      if (inFlight.cancelReason === 'user_cancelled') {
        return { status: 'cancelled' };
      }
      if (
        inFlight.cancelReason === 'service_disconnected' ||
        inFlight.cancelReason === 'service_replaced'
      ) {
        return { status: 'unavailable' };
      }
      if (inFlight.cancelReason !== undefined) {
        return { status: 'failed' };
      }
      if (isServiceUnreachableError(err)) {
        return { status: 'unavailable' };
      }
      return { status: 'failed' };
    } finally {
      if (this.inFlightStart === inFlight) {
        this.inFlightStart = null;
      }
    }
  }

  private async handleCancelRequest(
    service: IsolatedGitHubAuthService,
  ): Promise<GitHubAuthActionResult> {
    const active = this.inFlightStart;
    if (active) {
      active.cancelReason = 'user_cancelled';
      this.inFlightStart = null;
      active.controller.abort();
      if (service.cancelActiveFlow) {
        try {
          await Promise.resolve(
            service.cancelActiveFlow({
              requestId: active.requestId,
              sessionId: active.sessionId,
              reason: 'user_cancelled',
            }),
          );
        } catch {
          // Continue to explicit cancel request below or fall back cleanly.
        }
      }
    }

    const sessionId = this.getLiveSessionId();
    if (!sessionId) {
      return active ? { status: 'cancelled' } : { status: 'failed' };
    }

    const startEpoch = this.epoch;
    const controller = new AbortController();
    const requestId = active?.requestId ?? crypto.randomUUID();

    try {
      const raw = await runWithTimeout(
        service.requestAuthorization('cancel', {
          platform: this.platform,
          requestId,
          sessionId,
          signal: controller.signal,
        }),
        this.requestTimeoutMs,
        controller,
      );

      if (this.shuttingDown || this.epoch !== startEpoch || !this.safeIsWindowAlive()) {
        if (this.lastCancelEventReason === 'service_disconnected') {
          return { status: 'unavailable' };
        }
        return active ? { status: 'cancelled' } : { status: 'failed' };
      }

      return sanitizeGitHubAuthActionResult(raw, 'cancel');
    } catch (err) {
      if (isServiceUnreachableError(err)) {
        return { status: 'unavailable' };
      }
      return active ? { status: 'cancelled' } : { status: 'failed' };
    }
  }
}
