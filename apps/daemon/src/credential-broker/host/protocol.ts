import { containsSecretMaterial } from '../core/sanitize.js';
import type {
  BrokerIpcRequest,
  BrokerIpcResponse,
  GitHubAuthFlowStatus,
  GitHubAuthReason,
  GitHubAuthState,
  GitHubAuthStatus,
  GitHubAuthorizationAction,
  GitHubAuthorizationRequestResult,
  GitHubAuthorizationResultStatus,
  IsolatedFlowLifecycleState,
} from './types.js';

export const MAX_IPC_FRAME_BYTES = 8 * 1024;

const VALID_ACTIONS = new Set<GitHubAuthorizationAction>(['connect', 'reauthenticate', 'cancel']);
const VALID_STATES = new Set<GitHubAuthState>(['unavailable', 'locked', 'ready']);
const VALID_REASONS = new Set<GitHubAuthReason>([
  'unsupported',
  'service_missing',
  'isolation_unverified',
  'human_verification_required',
  'unreachable',
  'ok',
]);
const VALID_RESULT_STATUSES = new Set<GitHubAuthorizationResultStatus>([
  'opened',
  'cancelled',
  'unavailable',
  'failed',
]);
const VALID_FLOW_STATES = new Set<IsolatedFlowLifecycleState>([
  'pending',
  'completed',
  'cancelled',
  'expired',
  'failed',
]);

// Unified GitHub username/owner pattern (1-39 chars, alphanumeric or single hyphen, no leading/trailing/consecutive hyphens).
const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const GITHUB_REPO_SEGMENT_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function isValidGitHubRepo(value: string): boolean {
  if (!value || value.trim() !== value || value.includes(' ') || containsSecretMaterial(value)) {
    return false;
  }
  const parts = value.split('/');
  if (parts.length !== 2) return false;
  const [owner, repo] = parts;
  if (!owner || !repo || repo === '.' || repo === '..') return false;
  return GITHUB_LOGIN_PATTERN.test(owner) && GITHUB_REPO_SEGMENT_PATTERN.test(repo);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidCorrelationRequestId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && REQUEST_ID_PATTERN.test(value)
    && !containsSecretMaterial(value)
  );
}

/**
 * Strictly parses an incoming IPC request.
 * Rejects:
 * - oversized frames
 * - unknown methods (no generic command/secret/token/key IPC)
 * - unexpected or identity-spoofing fields (uid/pid/sessionId/trustedHost/humanVerified/etc.)
 *
 * `requestId` / `activeRequestId` are strictly optional correlation tokens and
 * NEVER carry or override trusted identity.
 */
export function parseBrokerIpcRequest(
  rawLine: string,
): { readonly ok: true; readonly request: BrokerIpcRequest }
  | { readonly ok: false; readonly code: 'invalid_request' | 'forbidden_method' } {
  if (typeof rawLine !== 'string' || rawLine.length === 0 || Buffer.byteLength(rawLine, 'utf8') > MAX_IPC_FRAME_BYTES) {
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

  const keys = Object.keys(parsed);

  if (parsed.method === 'github_auth.get_status') {
    const allowedKeys = new Set(['version', 'method', 'activeRequestId']);
    if (!keys.every((k) => allowedKeys.has(k))) {
      return { ok: false, code: 'invalid_request' };
    }
    if (parsed.activeRequestId !== undefined && !isValidCorrelationRequestId(parsed.activeRequestId)) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: parsed.activeRequestId !== undefined
        ? {
          version: 1,
          method: 'github_auth.get_status',
          activeRequestId: parsed.activeRequestId,
        }
        : {
          version: 1,
          method: 'github_auth.get_status',
        },
    };
  }

  if (parsed.method === 'github_auth.request_authorization') {
    const allowedKeys = new Set(['version', 'method', 'action', 'requestId']);
    if (
      !keys.every((k) => allowedKeys.has(k))
      || typeof parsed.action !== 'string'
      || !VALID_ACTIONS.has(parsed.action as GitHubAuthorizationAction)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    if (parsed.requestId !== undefined && !isValidCorrelationRequestId(parsed.requestId)) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: parsed.requestId !== undefined
        ? {
          version: 1,
          method: 'github_auth.request_authorization',
          action: parsed.action as GitHubAuthorizationAction,
          requestId: parsed.requestId,
        }
        : {
          version: 1,
          method: 'github_auth.request_authorization',
          action: parsed.action as GitHubAuthorizationAction,
        },
    };
  }

  return { ok: false, code: 'forbidden_method' };
}

export function isValidAuthorizationAction(value: unknown): value is GitHubAuthorizationAction {
  return typeof value === 'string' && VALID_ACTIONS.has(value as GitHubAuthorizationAction);
}

export function sanitizeGitHubAuthStatus(
  input: unknown,
  fallbackPlatform: string = process.platform,
): GitHubAuthStatus {
  const flowStatus = sanitizeGitHubAuthFlowStatus(input, fallbackPlatform);
  const base: {
    platform: string;
    state: GitHubAuthState;
    reason: GitHubAuthReason;
    account?: string;
    repositories: string[];
    interactiveHumanVerificationAvailable?: boolean;
  } = {
    platform: flowStatus.platform,
    state: flowStatus.state,
    reason: flowStatus.reason,
    repositories: flowStatus.repositories,
  };
  if (flowStatus.account !== undefined) {
    base.account = flowStatus.account;
  }
  if (
    flowStatus.state === 'locked'
    && flowStatus.reason === 'human_verification_required'
    && flowStatus.interactiveHumanVerificationAvailable === true
  ) {
    base.interactiveHumanVerificationAvailable = true;
  }
  return base;
}

export function sanitizeGitHubAuthFlowStatus(
  input: unknown,
  fallbackPlatform: string = process.platform,
): GitHubAuthFlowStatus {
  const safeFallback: GitHubAuthFlowStatus = {
    platform: fallbackPlatform,
    state: 'unavailable',
    reason: 'unreachable',
    repositories: [],
  };

  if (!isPlainObject(input)) {
    return safeFallback;
  }

  const platform = typeof input.platform === 'string' && input.platform.length > 0 && input.platform.length <= 32
    ? input.platform
    : fallbackPlatform;

  const state = typeof input.state === 'string' && VALID_STATES.has(input.state as GitHubAuthState)
    ? (input.state as GitHubAuthState)
    : 'unavailable';

  const reason = typeof input.reason === 'string' && VALID_REASONS.has(input.reason as GitHubAuthReason)
    ? (input.reason as GitHubAuthReason)
    : 'unreachable';

  // Enforce consistency: only `ready` + `ok` may surface account, repositories, and flow correlation.
  // Only `locked` + `human_verification_required` may surface `interactiveHumanVerificationAvailable: true`.
  if (state !== 'ready' || reason !== 'ok') {
    const nextState: 'locked' | 'unavailable' = state === 'locked' ? 'locked' : 'unavailable';
    const nextReason: GitHubAuthReason = reason === 'ok' ? 'isolation_unverified' : reason;
    if (
      nextState === 'locked'
      && nextReason === 'human_verification_required'
      && input.interactiveHumanVerificationAvailable === true
    ) {
      return {
        platform,
        state: 'locked',
        reason: 'human_verification_required',
        repositories: [],
        interactiveHumanVerificationAvailable: true,
      };
    }
    return {
      platform,
      state: nextState,
      reason: nextReason,
      repositories: [],
    };
  }

  let account: string | undefined;
  if (
    typeof input.account === 'string'
    && GITHUB_LOGIN_PATTERN.test(input.account)
    && !containsSecretMaterial(input.account)
  ) {
    account = input.account;
  }

  const repositories: string[] = [];
  if (Array.isArray(input.repositories)) {
    for (const entry of input.repositories) {
      if (typeof entry === 'string' && isValidGitHubRepo(entry)) {
        repositories.push(entry);
      }
    }
  }

  let activeFlowRequestId: string | null | undefined;
  if (input.activeFlowRequestId === null) {
    activeFlowRequestId = null;
  } else if (isValidCorrelationRequestId(input.activeFlowRequestId)) {
    activeFlowRequestId = input.activeFlowRequestId;
  }

  const activeFlowState =
    typeof input.activeFlowState === 'string'
    && VALID_FLOW_STATES.has(input.activeFlowState as IsolatedFlowLifecycleState)
      ? (input.activeFlowState as IsolatedFlowLifecycleState)
      : undefined;

  const sanitized: {
    platform: string;
    state: 'ready';
    reason: 'ok';
    account?: string;
    accountSource?: 'verified_binding';
    repositories: string[];
    activeFlowRequestId?: string | null;
    activeFlowState?: IsolatedFlowLifecycleState;
  } = {
    platform,
    state: 'ready',
    reason: 'ok',
    repositories,
  };

  if (account !== undefined) {
    sanitized.account = account;
    if (input.accountSource === 'verified_binding') {
      sanitized.accountSource = 'verified_binding';
    }
  }
  if (activeFlowRequestId !== undefined) {
    sanitized.activeFlowRequestId = activeFlowRequestId;
  }
  if (activeFlowState !== undefined) {
    sanitized.activeFlowState = activeFlowState;
  }
  return sanitized;
}

export function sanitizeAuthorizationResult(input: unknown): GitHubAuthorizationRequestResult {
  if (
    isPlainObject(input)
    && typeof input.status === 'string'
    && VALID_RESULT_STATUSES.has(input.status as GitHubAuthorizationResultStatus)
  ) {
    return { status: input.status as GitHubAuthorizationResultStatus };
  }
  return { status: 'failed' };
}

export function parseBrokerIpcResponse(rawLine: string): BrokerIpcResponse | undefined {
  if (typeof rawLine !== 'string' || rawLine.length === 0 || Buffer.byteLength(rawLine, 'utf8') > MAX_IPC_FRAME_BYTES) {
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
    const code = typeof parsed.code === 'string' ? parsed.code : 'failed';
    switch (code) {
      case 'human_verification_required':
        return parsed.interactiveHumanVerificationAvailable === true
          ? {
            version: 1,
            ok: false,
            code: 'human_verification_required',
            interactiveHumanVerificationAvailable: true,
          }
          : { version: 1, ok: false, code: 'human_verification_required' };
      case 'invalid_request':
      case 'forbidden_method':
      case 'isolation_unverified':
      case 'peer_untrusted':
      case 'service_unavailable':
      case 'failed':
        return { version: 1, ok: false, code };
      default:
        return { version: 1, ok: false, code: 'failed' };
    }
  }

  if (parsed.method === 'github_auth.get_status') {
    return {
      version: 1,
      ok: true,
      method: 'github_auth.get_status',
      status: sanitizeGitHubAuthFlowStatus(parsed.status),
    };
  }

  if (parsed.method === 'github_auth.request_authorization') {
    return {
      version: 1,
      ok: true,
      method: 'github_auth.request_authorization',
      result: sanitizeAuthorizationResult(parsed.result),
    };
  }

  return undefined;
}

export function serializeBrokerIpcMessage(message: BrokerIpcRequest | BrokerIpcResponse): string {
  return JSON.stringify(message);
}
