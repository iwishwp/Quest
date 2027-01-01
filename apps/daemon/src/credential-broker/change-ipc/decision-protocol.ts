import type { ChangeRef, GitHubMergeIdentityMode } from '@quest/protocol';
import { containsSecretMaterial } from '../core/sanitize.js';
import type { TrustedHumanDecisionKind } from './prerequisites.js';

/**
 * Keep Decision IPC frames strictly below linux-peercred-helper's 16 KiB line buffer.
 */
export const MAX_DECISION_IPC_FRAME_BYTES = 12 * 1024;

export interface ChangeDecisionExpectedSnapshot {
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly title: string;
  readonly review: string;
  readonly impact: string;
  readonly independentReview: 'passed';
}

/**
 * Narrow registration payload sent ONLY from the trusted Desktop Main process
 * over a dedicated OS-attested Unix socket (separate from Daemon's changeSocketPath).
 *
 * Security invariant:
 * - Never carries sessionId, humanId, executorId, bindingId, tokens, PEMs, or callbacks.
 * - `expectedSnapshot` is strictly an optimistic verification snapshot compared against
 *   live facts re-read inside the broker; it NEVER authorizes a decision on its own.
 */
export interface RecordHumanDecisionPayload {
  readonly projectId: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly ref: ChangeRef;
  readonly mergeIdentityMode: GitHubMergeIdentityMode;
  readonly mergePolicyRevision: number;
  readonly decisionKind: TrustedHumanDecisionKind;
  readonly expectedSnapshot: ChangeDecisionExpectedSnapshot;
  readonly ttlMs?: number;
}

export interface RevokeHumanDecisionPayload {
  readonly decisionId?: string;
  readonly projectId?: string;
  readonly taskId?: string;
  readonly ref?: ChangeRef;
}

/**
 * Narrow payload sent ONLY from the trusted Desktop Main process over `decision.sock`
 * to prepare a read-only PR pin before Daemon's first `track` / `inspect`.
 *
 * Security invariant:
 * - Never carries sessionId, humanId, humanLogin, repositoryId, tokens, PEMs, or write grants.
 * - Never creates a human approval decision or grants approve/merge permissions.
 */
/**
 * Explicit session correlation payload sent ONLY from the trusted Desktop Main process
 * over `decision.sock`. `questSessionId` (`hsess-*`) is strictly a non-secret correlation
 * handle independently verified by Desktop Main (`verifyHumanSession`) and NEVER grants
 * authority on its own.
 */
export interface LinkHumanSessionPayload {
  readonly questSessionId: string;
}

export interface UnlinkHumanSessionPayload {
  /** Exact `hsess-*` correlation ID to unlink so late requests NEVER harm a newer session. */
  readonly questSessionId: string;
}

export interface LinkedHumanSessionReceipt {
  readonly questSessionId: string;
  readonly humanLogin: string;
}

export interface GetTrackReviewerPayload {
  readonly projectId: string;
  readonly repository: string;
}

export type TrackReviewerUnavailableReason =
  | 'binding_missing_or_inactive'
  | 'binding_role_mismatch'
  | 'binding_rebound_confirmation_required'
  | 'repository_not_authorized'
  | 'reviewer_not_independent';

export interface TrackReviewerReceipt {
  readonly reviewerProfileId?: string;
  readonly revision: number;
  readonly requiresConfirmation?: true;
  readonly reason?: TrackReviewerUnavailableReason;
}

export interface ExpectedReviewerBindingPayload {
  readonly bindingId: string;
  readonly appId: number;
  readonly appNodeId: string;
  readonly botId: number;
  readonly botNodeId: string;
  readonly installationId: number;
}

export interface SetTrackReviewerPayload {
  readonly projectId: string;
  readonly repository: string;
  readonly reviewerProfileId: string;
  readonly expectedRevision: number;
  readonly executorProfileId?: string;
  /**
   * Optional immutable GitHub App/Bot binding identity confirmed by the user in Desktop UI.
   * Verified BEFORE OS high-risk prompt and again right before atomic commit so a concurrent
   * rebind of the same `reviewerProfileId` to another GitHub App can NEVER be silently confirmed.
   */
  readonly expectedReviewerBinding?: ExpectedReviewerBindingPayload;
}

export interface SetTrackReviewerReceipt {
  readonly reviewerProfileId: string;
  readonly revision: number;
}

export interface PrepareTrackProjectPolicyPayload {
  readonly mergeIdentityMode: GitHubMergeIdentityMode;
  readonly mergePolicyRevision: number;
  readonly defaultExecutorProfileId?: string;
}

export interface PrepareTrackPayload {
  readonly projectId: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly ref: ChangeRef;
  readonly projectPolicy: PrepareTrackProjectPolicyPayload;
}

export interface PreparedTrackReceipt {
  readonly questSessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly repository: string;
  readonly repositoryId: string;
  readonly number: number;
  readonly pinnedExecutorProfileId: string;
  readonly reviewerProfileId: string;
  readonly mergeIdentityMode: GitHubMergeIdentityMode;
  readonly mergePolicyRevision: number;
  readonly policyConfirmed: boolean;
}

export type ChangeDecisionIpcRequest =
  | {
    readonly version: 1;
    readonly method: 'change_decision.get_status';
  }
  | {
    readonly version: 1;
    readonly method: 'change_decision.link_session';
    readonly payload: LinkHumanSessionPayload;
  }
  | {
    readonly version: 1;
    readonly method: 'change_decision.unlink_session';
    readonly payload: UnlinkHumanSessionPayload;
  }
  | {
    readonly version: 1;
    readonly method: 'change_decision.get_track_reviewer';
    readonly payload: GetTrackReviewerPayload;
  }
  | {
    readonly version: 1;
    readonly method: 'change_decision.set_track_reviewer';
    readonly payload: SetTrackReviewerPayload;
  }
  | {
    readonly version: 1;
    readonly method: 'change_decision.prepare_track';
    readonly payload: PrepareTrackPayload;
  }
  | {
    readonly version: 1;
    readonly method: 'change_decision.record';
    readonly payload: RecordHumanDecisionPayload;
  }
  | {
    readonly version: 1;
    readonly method: 'change_decision.revoke';
    readonly payload: RevokeHumanDecisionPayload;
  };

export type ChangeDecisionIpcErrorCode =
  | 'invalid_request'
  | 'forbidden_method'
  | 'unsupported_platform'
  | 'isolation_unverified'
  | 'peer_untrusted'
  | 'human_verification_required'
  | 'session_id_revoked'
  | 'snapshot_mismatch'
  | 'review_or_checks_invalid'
  | 'concurrent_registration'
  | 'policy_conflict'
  | 'task_pin_conflict'
  | 'unauthorized'
  | 'service_unavailable'
  | 'failed';

export interface ChangeDecisionServiceStatus {
  readonly platform: string;
  readonly state: 'unavailable' | 'locked' | 'ready';
  readonly reason:
    | 'ok'
    | 'unsupported_platform'
    | 'service_missing'
    | 'isolation_unverified'
    | 'human_verification_required'
    | 'unreachable';
}

export interface RecordedHumanDecisionReceipt {
  readonly decisionId: string;
  readonly bindingId: string;
  readonly decisionKind: TrustedHumanDecisionKind;
  readonly headSha: string;
  readonly decidedAtMs: number;
  readonly expiresAtMs: number;
}

export type ChangeDecisionIpcResponse =
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'change_decision.get_status';
    readonly status: ChangeDecisionServiceStatus;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'change_decision.link_session';
    readonly receipt: LinkedHumanSessionReceipt;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'change_decision.unlink_session';
    readonly unlinked: boolean;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'change_decision.get_track_reviewer';
    readonly receipt: TrackReviewerReceipt;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'change_decision.set_track_reviewer';
    readonly receipt: SetTrackReviewerReceipt;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'change_decision.prepare_track';
    readonly receipt: PreparedTrackReceipt;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'change_decision.record';
    readonly receipt: RecordedHumanDecisionReceipt;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'change_decision.revoke';
    readonly revokedCount: number;
  }
  | {
    readonly version: 1;
    readonly ok: false;
    readonly code: ChangeDecisionIpcErrorCode;
    readonly message?: string;
  };

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const QUEST_HUMAN_SESSION_ID_RE = /^hsess-[A-Za-z0-9._:-]{1,120}$/;
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9._-]{1,100}$/;
const VALID_ERROR_CODES = new Set<ChangeDecisionIpcErrorCode>([
  'invalid_request',
  'forbidden_method',
  'unsupported_platform',
  'isolation_unverified',
  'peer_untrusted',
  'human_verification_required',
  'session_id_revoked',
  'snapshot_mismatch',
  'review_or_checks_invalid',
  'concurrent_registration',
  'policy_conflict',
  'task_pin_conflict',
  'unauthorized',
  'service_unavailable',
  'failed',
]);
const VALID_TRACK_REVIEWER_UNAVAILABLE_REASONS = new Set<TrackReviewerUnavailableReason>([
  'binding_missing_or_inactive',
  'binding_role_mismatch',
  'binding_rebound_confirmation_required',
  'repository_not_authorized',
  'reviewer_not_independent',
]);
const VALID_STATUS_REASONS = new Set<ChangeDecisionServiceStatus['reason']>([
  'ok',
  'unsupported_platform',
  'service_missing',
  'isolation_unverified',
  'human_verification_required',
  'unreachable',
]);

export const MIN_DECISION_TTL_MS = 1_000;
export const DEFAULT_DECISION_TTL_MS = 30 * 60_000;
export const MAX_DECISION_TTL_MS = 2 * 60 * 60_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID_RE.test(value) && !containsSecretMaterial(value);
}

function isSafeSingleLine(value: unknown, maxLen: number): value is string {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && value.length <= maxLen
    && !/[\r\n\0]/.test(value)
    && !containsSecretMaterial(value)
  );
}

function isSafeNonEmptyText(value: unknown, maxLen: number): value is string {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && value.length <= maxLen
    && !value.includes('\0')
    && !containsSecretMaterial(value)
  );
}

function isValidGitHubRepo(value: unknown): value is string {
  if (typeof value !== 'string' || !GITHUB_REPO_RE.test(value)) return false;
  const [, repo] = value.split('/');
  return repo !== '.' && repo !== '..';
}

function parseRef(raw: unknown): ChangeRef | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (!Object.keys(raw).every((k) => k === 'provider' || k === 'repository' || k === 'number')) {
    return undefined;
  }
  if (
    raw.provider !== 'github'
    || !isValidGitHubRepo(raw.repository)
    || typeof raw.number !== 'number'
    || !Number.isSafeInteger(raw.number)
    || raw.number <= 0
  ) {
    return undefined;
  }
  return Object.freeze({
    provider: 'github',
    repository: raw.repository,
    number: raw.number,
  });
}

function parseExpectedSnapshot(raw: unknown): ChangeDecisionExpectedSnapshot | undefined {
  if (!isPlainObject(raw)) return undefined;
  const allowed = new Set([
    'baseRef',
    'baseSha',
    'headSha',
    'title',
    'review',
    'impact',
    'independentReview',
  ]);
  if (!Object.keys(raw).every((k) => allowed.has(k))) {
    return undefined;
  }
  if (
    !isSafeSingleLine(raw.baseRef, 256)
    || typeof raw.baseSha !== 'string'
    || !SHA_RE.test(raw.baseSha)
    || typeof raw.headSha !== 'string'
    || !SHA_RE.test(raw.headSha)
    || !isSafeSingleLine(raw.title, 512)
    || !isSafeNonEmptyText(raw.review, 3072)
    || !isSafeNonEmptyText(raw.impact, 3072)
    || raw.independentReview !== 'passed'
  ) {
    return undefined;
  }
  return Object.freeze({
    baseRef: raw.baseRef,
    baseSha: raw.baseSha,
    headSha: raw.headSha,
    title: raw.title,
    review: raw.review,
    impact: raw.impact,
    independentReview: 'passed',
  });
}

export function sanitizeChangeDecisionStatus(
  raw: unknown,
  fallbackPlatform: string = process.platform,
): ChangeDecisionServiceStatus {
  const unavailable: ChangeDecisionServiceStatus = Object.freeze({
    platform: fallbackPlatform,
    state: 'unavailable',
    reason: 'unreachable',
  });
  if (!isPlainObject(raw)) return unavailable;
  const platform =
    typeof raw.platform === 'string' && raw.platform.length > 0 && raw.platform.length <= 32
      ? raw.platform
      : fallbackPlatform;
  const state =
    raw.state === 'ready' || raw.state === 'locked' || raw.state === 'unavailable'
      ? raw.state
      : 'unavailable';
  const reason =
    typeof raw.reason === 'string' && VALID_STATUS_REASONS.has(raw.reason as ChangeDecisionServiceStatus['reason'])
      ? (raw.reason as ChangeDecisionServiceStatus['reason'])
      : 'unreachable';
  if (state !== 'ready' && reason === 'ok') {
    return Object.freeze({ platform, state, reason: 'isolation_unverified' });
  }
  return Object.freeze({ platform, state, reason });
}

export function parseChangeDecisionIpcRequest(
  rawLine: string,
): { readonly ok: true; readonly request: ChangeDecisionIpcRequest }
  | { readonly ok: false; readonly code: 'invalid_request' | 'forbidden_method' } {
  if (
    typeof rawLine !== 'string'
    || rawLine.length === 0
    || Buffer.byteLength(rawLine, 'utf8') > MAX_DECISION_IPC_FRAME_BYTES
  ) {
    return { ok: false, code: 'invalid_request' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return { ok: false, code: 'invalid_request' };
  }

  if (!isPlainObject(parsed) || parsed.version !== 1 || typeof parsed.method !== 'string') {
    return { ok: false, code: 'invalid_request' };
  }

  const topKeys = Object.keys(parsed);

  if (parsed.method === 'change_decision.get_status') {
    if (!topKeys.every((k) => k === 'version' || k === 'method')) {
      return { ok: false, code: 'invalid_request' };
    }
    return { ok: true, request: { version: 1, method: 'change_decision.get_status' } };
  }

  if (parsed.method === 'change_decision.link_session') {
    if (
      !topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload')
      || !isPlainObject(parsed.payload)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    if (!Object.keys(p).every((k) => k === 'questSessionId')) {
      return { ok: false, code: 'invalid_request' };
    }
    if (
      typeof p.questSessionId !== 'string'
      || !QUEST_HUMAN_SESSION_ID_RE.test(p.questSessionId)
      || containsSecretMaterial(p.questSessionId)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: {
        version: 1,
        method: 'change_decision.link_session',
        payload: { questSessionId: p.questSessionId },
      },
    };
  }

  if (parsed.method === 'change_decision.unlink_session') {
    if (
      !topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload')
      || !isPlainObject(parsed.payload)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    if (!Object.keys(p).every((k) => k === 'questSessionId')) {
      return { ok: false, code: 'invalid_request' };
    }
    // Exact questSessionId is MANDATORY so late unlink requests NEVER affect a newer session.
    if (
      typeof p.questSessionId !== 'string'
      || !QUEST_HUMAN_SESSION_ID_RE.test(p.questSessionId)
      || containsSecretMaterial(p.questSessionId)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: {
        version: 1,
        method: 'change_decision.unlink_session',
        payload: { questSessionId: p.questSessionId },
      },
    };
  }

  if (parsed.method === 'change_decision.get_track_reviewer') {
    if (
      !topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload')
      || !isPlainObject(parsed.payload)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    if (!Object.keys(p).every((k) => k === 'projectId' || k === 'repository')) {
      return { ok: false, code: 'invalid_request' };
    }
    if (!isSafeId(p.projectId) || !isValidGitHubRepo(p.repository)) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: {
        version: 1,
        method: 'change_decision.get_track_reviewer',
        payload: {
          projectId: p.projectId,
          repository: p.repository,
        },
      },
    };
  }

  if (parsed.method === 'change_decision.set_track_reviewer') {
    if (
      !topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload')
      || !isPlainObject(parsed.payload)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    const allowed = new Set([
      'projectId',
      'repository',
      'reviewerProfileId',
      'expectedRevision',
      'executorProfileId',
      'expectedReviewerBinding',
    ]);
    if (!Object.keys(p).every((k) => allowed.has(k))) {
      return { ok: false, code: 'invalid_request' };
    }
    let expectedReviewerBinding: ExpectedReviewerBindingPayload | undefined;
    if (p.expectedReviewerBinding !== undefined) {
      const eb = p.expectedReviewerBinding;
      if (!isPlainObject(eb)) {
        return { ok: false, code: 'invalid_request' };
      }
      const allowedEb = new Set([
        'bindingId',
        'appId',
        'appNodeId',
        'botId',
        'botNodeId',
        'installationId',
      ]);
      if (
        !Object.keys(eb).every((k) => allowedEb.has(k))
        || !isSafeId(eb.bindingId)
        || typeof eb.appId !== 'number'
        || !Number.isSafeInteger(eb.appId)
        || eb.appId <= 0
        || !isSafeSingleLine(eb.appNodeId, 128)
        || typeof eb.botId !== 'number'
        || !Number.isSafeInteger(eb.botId)
        || eb.botId <= 0
        || !isSafeSingleLine(eb.botNodeId, 128)
        || typeof eb.installationId !== 'number'
        || !Number.isSafeInteger(eb.installationId)
        || eb.installationId <= 0
      ) {
        return { ok: false, code: 'invalid_request' };
      }
      expectedReviewerBinding = Object.freeze({
        bindingId: eb.bindingId,
        appId: eb.appId,
        appNodeId: eb.appNodeId,
        botId: eb.botId,
        botNodeId: eb.botNodeId,
        installationId: eb.installationId,
      });
    }
    if (
      !isSafeId(p.projectId)
      || !isValidGitHubRepo(p.repository)
      || !isSafeId(p.reviewerProfileId)
      || typeof p.expectedRevision !== 'number'
      || !Number.isSafeInteger(p.expectedRevision)
      || p.expectedRevision < 0
      || (p.executorProfileId !== undefined && !isSafeId(p.executorProfileId))
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: {
        version: 1,
        method: 'change_decision.set_track_reviewer',
        payload: {
          projectId: p.projectId,
          repository: p.repository,
          reviewerProfileId: p.reviewerProfileId,
          expectedRevision: p.expectedRevision,
          ...(p.executorProfileId !== undefined ? { executorProfileId: p.executorProfileId } : {}),
          ...(expectedReviewerBinding !== undefined ? { expectedReviewerBinding } : {}),
        },
      },
    };
  }

  if (parsed.method === 'change_decision.prepare_track') {
    if (
      !topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload')
      || !isPlainObject(parsed.payload)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    const allowedTop = new Set([
      'projectId',
      'taskId',
      'executorProfileId',
      'ref',
      'projectPolicy',
    ]);
    // Explicitly reject sessionId, humanId, repositoryId, tokens, or extra self-reported fields.
    if (!Object.keys(p).every((k) => allowedTop.has(k))) {
      return { ok: false, code: 'invalid_request' };
    }
    const ref = parseRef(p.ref);
    if (
      !isSafeId(p.projectId)
      || !isSafeId(p.taskId)
      || !isSafeId(p.executorProfileId)
      || !ref
      || !isPlainObject(p.projectPolicy)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    const pol = p.projectPolicy;
    // Reviewer profile MUST NOT be self-reported by callers/renderers; resolved from Broker protected config.
    const allowedPol = new Set([
      'mergeIdentityMode',
      'mergePolicyRevision',
      'defaultExecutorProfileId',
    ]);
    if (!Object.keys(pol).every((k) => allowedPol.has(k))) {
      return { ok: false, code: 'invalid_request' };
    }
    if (
      (pol.mergeIdentityMode !== 'human' && pol.mergeIdentityMode !== 'agent_profile')
      || typeof pol.mergePolicyRevision !== 'number'
      || !Number.isSafeInteger(pol.mergePolicyRevision)
      || pol.mergePolicyRevision < 0
      || (pol.defaultExecutorProfileId !== undefined && !isSafeId(pol.defaultExecutorProfileId))
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: {
        version: 1,
        method: 'change_decision.prepare_track',
        payload: {
          projectId: p.projectId,
          taskId: p.taskId,
          executorProfileId: p.executorProfileId,
          ref,
          projectPolicy: {
            mergeIdentityMode: pol.mergeIdentityMode,
            mergePolicyRevision: pol.mergePolicyRevision,
            ...(pol.defaultExecutorProfileId !== undefined
              ? { defaultExecutorProfileId: pol.defaultExecutorProfileId }
              : {}),
          },
        },
      },
    };
  }

  if (parsed.method === 'change_decision.record') {
    if (
      !topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload')
      || !isPlainObject(parsed.payload)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    const allowed = new Set([
      'projectId',
      'taskId',
      'executorProfileId',
      'ref',
      'mergeIdentityMode',
      'mergePolicyRevision',
      'decisionKind',
      'expectedSnapshot',
      'ttlMs',
    ]);
    // Explicitly reject any caller-supplied sessionId, humanId, executorId, bindingId, source, or secrets.
    if (!Object.keys(p).every((k) => allowed.has(k))) {
      return { ok: false, code: 'invalid_request' };
    }
    const ref = parseRef(p.ref);
    const expectedSnapshot = parseExpectedSnapshot(p.expectedSnapshot);
    if (
      !isSafeId(p.projectId)
      || !isSafeId(p.taskId)
      || !isSafeId(p.executorProfileId)
      || !ref
      || (p.mergeIdentityMode !== 'human' && p.mergeIdentityMode !== 'agent_profile')
      || typeof p.mergePolicyRevision !== 'number'
      || !Number.isSafeInteger(p.mergePolicyRevision)
      || p.mergePolicyRevision < 0
      || (p.decisionKind !== 'approve_only' && p.decisionKind !== 'approve_and_merge')
      || !expectedSnapshot
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    if (p.ttlMs !== undefined) {
      if (
        typeof p.ttlMs !== 'number'
        || !Number.isFinite(p.ttlMs)
        || !Number.isSafeInteger(p.ttlMs)
        || p.ttlMs < MIN_DECISION_TTL_MS
        || p.ttlMs > MAX_DECISION_TTL_MS
      ) {
        return { ok: false, code: 'invalid_request' };
      }
    }
    return {
      ok: true,
      request: {
        version: 1,
        method: 'change_decision.record',
        payload: {
          projectId: p.projectId,
          taskId: p.taskId,
          executorProfileId: p.executorProfileId,
          ref,
          mergeIdentityMode: p.mergeIdentityMode,
          mergePolicyRevision: p.mergePolicyRevision,
          decisionKind: p.decisionKind,
          expectedSnapshot,
          ...(p.ttlMs !== undefined ? { ttlMs: p.ttlMs } : {}),
        },
      },
    };
  }

  if (parsed.method === 'change_decision.revoke') {
    if (
      !topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload')
      || !isPlainObject(parsed.payload)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    const allowed = new Set(['decisionId', 'projectId', 'taskId', 'ref']);
    if (!Object.keys(p).every((k) => allowed.has(k))) {
      return { ok: false, code: 'invalid_request' };
    }
    if (p.decisionId !== undefined && !isSafeId(p.decisionId)) {
      return { ok: false, code: 'invalid_request' };
    }
    if (p.projectId !== undefined && !isSafeId(p.projectId)) {
      return { ok: false, code: 'invalid_request' };
    }
    if (p.taskId !== undefined && !isSafeId(p.taskId)) {
      return { ok: false, code: 'invalid_request' };
    }
    let ref: ChangeRef | undefined;
    if (p.ref !== undefined) {
      ref = parseRef(p.ref);
      if (!ref) return { ok: false, code: 'invalid_request' };
    }
    if (p.decisionId === undefined && p.taskId === undefined && ref === undefined) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: {
        version: 1,
        method: 'change_decision.revoke',
        payload: {
          ...(p.decisionId !== undefined ? { decisionId: p.decisionId } : {}),
          ...(p.projectId !== undefined ? { projectId: p.projectId } : {}),
          ...(p.taskId !== undefined ? { taskId: p.taskId } : {}),
          ...(ref !== undefined ? { ref } : {}),
        },
      },
    };
  }

  return { ok: false, code: 'forbidden_method' };
}

export function parseChangeDecisionIpcResponse(rawLine: string): ChangeDecisionIpcResponse | undefined {
  if (
    typeof rawLine !== 'string'
    || rawLine.length === 0
    || Buffer.byteLength(rawLine, 'utf8') > MAX_DECISION_IPC_FRAME_BYTES
  ) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || typeof parsed.ok !== 'boolean') {
    return undefined;
  }

  if (parsed.ok === false) {
    const code =
      typeof parsed.code === 'string' && VALID_ERROR_CODES.has(parsed.code as ChangeDecisionIpcErrorCode)
        ? (parsed.code as ChangeDecisionIpcErrorCode)
        : 'failed';
    const message = isSafeSingleLine(parsed.message, 300) ? parsed.message : undefined;
    return {
      version: 1,
      ok: false,
      code,
      ...(message ? { message } : {}),
    };
  }

  if (parsed.method === 'change_decision.get_status') {
    return {
      version: 1,
      ok: true,
      method: 'change_decision.get_status',
      status: sanitizeChangeDecisionStatus(parsed.status),
    };
  }

  if (parsed.method === 'change_decision.link_session') {
    const r = parsed.receipt;
    if (
      !isPlainObject(r)
      || typeof r.questSessionId !== 'string'
      || !QUEST_HUMAN_SESSION_ID_RE.test(r.questSessionId)
      || typeof r.humanLogin !== 'string'
      || !GITHUB_LOGIN_RE.test(r.humanLogin)
    ) {
      return undefined;
    }
    return {
      version: 1,
      ok: true,
      method: 'change_decision.link_session',
      receipt: Object.freeze({
        questSessionId: r.questSessionId,
        humanLogin: r.humanLogin,
      }),
    };
  }

  if (parsed.method === 'change_decision.unlink_session') {
    if (typeof parsed.unlinked !== 'boolean') {
      return undefined;
    }
    return {
      version: 1,
      ok: true,
      method: 'change_decision.unlink_session',
      unlinked: parsed.unlinked,
    };
  }

  if (parsed.method === 'change_decision.get_track_reviewer') {
    const r = parsed.receipt;
    if (!isPlainObject(r)) {
      return undefined;
    }
    const allowedKeys = new Set(['reviewerProfileId', 'revision', 'requiresConfirmation', 'reason']);
    if (!Object.keys(r).every((k) => allowedKeys.has(k))) {
      return undefined;
    }
    if (
      typeof r.revision !== 'number'
      || !Number.isSafeInteger(r.revision)
      || r.revision < 0
    ) {
      return undefined;
    }
    if (r.requiresConfirmation !== undefined && r.requiresConfirmation !== true) {
      return undefined;
    }
    if (
      r.reason !== undefined
      && (typeof r.reason !== 'string' || !VALID_TRACK_REVIEWER_UNAVAILABLE_REASONS.has(r.reason as TrackReviewerUnavailableReason))
    ) {
      return undefined;
    }
    // Fail-safe invariant: when requiresConfirmation is true, reviewerProfileId MUST NOT be forwarded as valid.
    if (r.requiresConfirmation === true) {
      if (r.reviewerProfileId !== undefined) return undefined;
      return {
        version: 1,
        ok: true,
        method: 'change_decision.get_track_reviewer',
        receipt: Object.freeze({
          revision: r.revision,
          requiresConfirmation: true,
          ...(r.reason !== undefined ? { reason: r.reason as TrackReviewerUnavailableReason } : {}),
        }),
      };
    }
    if (r.reason !== undefined) {
      return undefined;
    }
    if (r.reviewerProfileId !== undefined && !isSafeId(r.reviewerProfileId)) {
      return undefined;
    }
    return {
      version: 1,
      ok: true,
      method: 'change_decision.get_track_reviewer',
      receipt: Object.freeze({
        ...(r.reviewerProfileId !== undefined ? { reviewerProfileId: r.reviewerProfileId } : {}),
        revision: r.revision,
      }),
    };
  }

  if (parsed.method === 'change_decision.set_track_reviewer') {
    const r = parsed.receipt;
    if (
      !isPlainObject(r)
      || !isSafeId(r.reviewerProfileId)
      || typeof r.revision !== 'number'
      || !Number.isSafeInteger(r.revision)
      || r.revision <= 0
    ) {
      return undefined;
    }
    return {
      version: 1,
      ok: true,
      method: 'change_decision.set_track_reviewer',
      receipt: Object.freeze({
        reviewerProfileId: r.reviewerProfileId,
        revision: r.revision,
      }),
    };
  }

  if (parsed.method === 'change_decision.prepare_track') {
    const r = parsed.receipt;
    if (
      !isPlainObject(r)
      || !isSafeId(r.questSessionId)
      || !isSafeId(r.projectId)
      || !isSafeId(r.taskId)
      || !isValidGitHubRepo(r.repository)
      || !isSafeSingleLine(r.repositoryId, 128)
      || typeof r.number !== 'number'
      || !Number.isSafeInteger(r.number)
      || r.number <= 0
      || !isSafeId(r.pinnedExecutorProfileId)
      || !isSafeId(r.reviewerProfileId)
      || (r.mergeIdentityMode !== 'human' && r.mergeIdentityMode !== 'agent_profile')
      || typeof r.mergePolicyRevision !== 'number'
      || !Number.isSafeInteger(r.mergePolicyRevision)
      || r.mergePolicyRevision < 0
      || typeof r.policyConfirmed !== 'boolean'
    ) {
      return undefined;
    }
    return {
      version: 1,
      ok: true,
      method: 'change_decision.prepare_track',
      receipt: Object.freeze({
        questSessionId: r.questSessionId,
        projectId: r.projectId,
        taskId: r.taskId,
        repository: r.repository,
        repositoryId: r.repositoryId,
        number: r.number,
        pinnedExecutorProfileId: r.pinnedExecutorProfileId,
        reviewerProfileId: r.reviewerProfileId,
        mergeIdentityMode: r.mergeIdentityMode,
        mergePolicyRevision: r.mergePolicyRevision,
        policyConfirmed: r.policyConfirmed,
      }),
    };
  }

  if (parsed.method === 'change_decision.record') {
    const r = parsed.receipt;
    if (
      !isPlainObject(r)
      || !isSafeId(r.decisionId)
      || typeof r.bindingId !== 'string'
      || !HEX_64_RE.test(r.bindingId)
      || (r.decisionKind !== 'approve_only' && r.decisionKind !== 'approve_and_merge')
      || typeof r.headSha !== 'string'
      || !SHA_RE.test(r.headSha)
      || typeof r.decidedAtMs !== 'number'
      || !Number.isFinite(r.decidedAtMs)
      || r.decidedAtMs <= 0
      || typeof r.expiresAtMs !== 'number'
      || !Number.isFinite(r.expiresAtMs)
      || r.expiresAtMs <= r.decidedAtMs
    ) {
      return undefined;
    }
    return {
      version: 1,
      ok: true,
      method: 'change_decision.record',
      receipt: Object.freeze({
        decisionId: r.decisionId,
        bindingId: r.bindingId,
        decisionKind: r.decisionKind,
        headSha: r.headSha,
        decidedAtMs: r.decidedAtMs,
        expiresAtMs: r.expiresAtMs,
      }),
    };
  }

  if (parsed.method === 'change_decision.revoke') {
    if (
      typeof parsed.revokedCount !== 'number'
      || !Number.isSafeInteger(parsed.revokedCount)
      || parsed.revokedCount < 0
    ) {
      return undefined;
    }
    return {
      version: 1,
      ok: true,
      method: 'change_decision.revoke',
      revokedCount: parsed.revokedCount,
    };
  }

  return undefined;
}

export function serializeChangeDecisionIpcMessage(
  message: ChangeDecisionIpcRequest | ChangeDecisionIpcResponse,
): string {
  const encoded = JSON.stringify(message);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_DECISION_IPC_FRAME_BYTES) {
    throw new Error('decision_ipc_frame_too_large');
  }
  return encoded;
}
