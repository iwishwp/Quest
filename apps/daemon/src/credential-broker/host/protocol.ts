import { containsSecretMaterial } from '../core/sanitize.js';
import type {
  BrokerIpcRequest,
  BrokerIpcResponse,
  GitHubAuthReason,
  GitHubAuthState,
  GitHubAuthStatus,
  GitHubAuthorizationAction,
  GitHubAuthorizationRequestResult,
  GitHubAuthorizationResultStatus,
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

const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strictly parses an incoming IPC request.
 * Rejects:
 * - oversized frames
 * - unknown methods (no generic command/secret/token/key IPC)
 * - unexpected or identity-spoofing fields (uid/pid/trustedHost/humanVerified/etc.)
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
    // Reject any extra keys (including forged uid/pid/actorKind/humanVerified/env claims).
    if (keys.length !== 2) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: {
        version: 1,
        method: 'github_auth.get_status',
      },
    };
  }

  if (parsed.method === 'github_auth.request_authorization') {
    if (keys.length !== 3 || typeof parsed.action !== 'string' || !VALID_ACTIONS.has(parsed.action as GitHubAuthorizationAction)) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: {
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
  const safeFallback: GitHubAuthStatus = {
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

  // Enforce consistency: only `ready` + `ok` may surface account and authorized repositories.
  if (state !== 'ready' || reason !== 'ok') {
    return {
      platform,
      state: state === 'locked' ? 'locked' : 'unavailable',
      reason: reason === 'ok' ? 'isolation_unverified' : reason,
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
      if (
        typeof entry === 'string'
        && GITHUB_REPO_PATTERN.test(entry)
        && !entry.includes('..')
        && !containsSecretMaterial(entry)
      ) {
        repositories.push(entry);
      }
    }
  }

  return account !== undefined
    ? { platform, state: 'ready', reason: 'ok', account, repositories }
    : { platform, state: 'ready', reason: 'ok', repositories };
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
      case 'invalid_request':
      case 'forbidden_method':
      case 'isolation_unverified':
      case 'peer_untrusted':
      case 'human_verification_required':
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
      status: sanitizeGitHubAuthStatus(parsed.status),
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
