import type { ChangeFacts, ChangeRef, GitHubMergeIdentityMode } from '@quest/protocol';
import { containsSecretMaterial } from '../core/sanitize.js';
import type { ChangeIpcPrerequisiteCode, ChangeIpcPrerequisiteGap } from './prerequisites.js';

/**
 * Keep Change IPC frames strictly below linux-peercred-helper's 16 KiB line buffer
 * (with headroom for the helper's outer JSON wrapper and escaping).
 */
export const MAX_CHANGE_IPC_FRAME_BYTES = 12 * 1024;

export type ChangeIpcAction = 'inspect' | 'approve' | 'merge';

export interface ChangeIpcScopePayload {
  readonly sessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly ref: ChangeRef;
  readonly action: ChangeIpcAction;
  readonly mergeIdentityMode?: GitHubMergeIdentityMode;
  readonly mergePolicyRevision?: number;
}

export interface ChangeIpcExpectedFactsPayload {
  readonly provider: 'github';
  readonly repository: string;
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly review: string;
  readonly impact: string;
  readonly checks: ChangeFacts['checks'];
  readonly independentReview: ChangeFacts['independentReview'];
  readonly approvedBy?: string;
  readonly mergeable: boolean;
}

export type ChangeIpcRequest =
  | {
    readonly version: 1;
    readonly method: 'change.get_status';
  }
  | {
    readonly version: 1;
    readonly method: 'change.resolve';
    readonly payload: ChangeIpcScopePayload;
  }
  | {
    readonly version: 1;
    readonly method: 'change.inspect';
    readonly payload: {
      readonly scope: ChangeIpcScopePayload;
      readonly expectedBindingId?: string;
    };
  }
  | {
    readonly version: 1;
    readonly method: 'change.approve';
    readonly payload: {
      readonly scope: ChangeIpcScopePayload;
      readonly expectedBindingId: string;
      readonly expectedFacts: ChangeIpcExpectedFactsPayload;
    };
  }
  | {
    readonly version: 1;
    readonly method: 'change.merge';
    readonly payload: {
      readonly scope: ChangeIpcScopePayload;
      readonly expectedBindingId: string;
      readonly expectedFacts: ChangeIpcExpectedFactsPayload;
    };
  };

export type ChangeIpcErrorCode =
  | 'invalid_request'
  | 'forbidden_method'
  | 'unsupported_platform'
  | 'isolation_unverified'
  | 'peer_untrusted'
  | 'trusted_decision_source_missing'
  | 'unauthorized'
  | 'write_rejected'
  | 'write_uncertain'
  | 'service_unavailable'
  | 'failed';

export interface ChangeIpcServiceStatus {
  readonly platform: string;
  readonly state: 'unavailable' | 'read_only' | 'ready';
  readonly readyForRead: boolean;
  readonly readyForWrite: boolean;
  readonly gaps: readonly ChangeIpcPrerequisiteGap[];
}

export type ChangeIpcResponse =
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'change.get_status';
    readonly status: ChangeIpcServiceStatus;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'change.resolve';
    readonly humanLogin: string;
    readonly bindingId: string;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'change.inspect';
    readonly humanLogin: string;
    readonly bindingId: string;
    readonly facts: ChangeFacts;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'change.approve' | 'change.merge';
  }
  | {
    readonly version: 1;
    readonly ok: false;
    readonly code: ChangeIpcErrorCode;
    readonly message?: string;
  };

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}(?:\[bot\])?$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9._-]{1,100}$/;
const GITHUB_PR_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9._-]{1,100}\/pull\/[1-9]\d*$/;
const VALID_ACTIONS = new Set<ChangeIpcAction>(['inspect', 'approve', 'merge']);
const VALID_MERGE_MODES = new Set<GitHubMergeIdentityMode>(['human', 'agent_profile']);
const VALID_CHECKS = new Set<ChangeFacts['checks']>(['pending', 'passed', 'failed', 'unknown']);
const VALID_REVIEWS = new Set<ChangeFacts['independentReview']>(['passed', 'failed', 'unknown']);
const VALID_ERROR_CODES = new Set<ChangeIpcErrorCode>([
  'invalid_request',
  'forbidden_method',
  'unsupported_platform',
  'isolation_unverified',
  'peer_untrusted',
  'trusted_decision_source_missing',
  'unauthorized',
  'write_rejected',
  'write_uncertain',
  'service_unavailable',
  'failed',
]);
const VALID_GAP_CODES = new Set<ChangeIpcPrerequisiteCode>([
  'unsupported_platform',
  'change_socket_unconfigured',
  'broker_uid_unconfigured',
  'same_uid_not_isolated',
  'helper_binary_unavailable',
  'trusted_decision_source_missing',
  'isolation_guard_unverified',
  'independent_review_unconfigured',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

function isSafeText(value: unknown, maxLen: number, allowEmpty = false): value is string {
  if (typeof value !== 'string' || value.length > maxLen) return false;
  if (!allowEmpty && value.trim().length === 0) return false;
  if (value.includes('\0')) return false;
  if (containsSecretMaterial(value)) return false;
  return true;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidGitHubRepo(value: unknown): value is string {
  if (typeof value !== 'string' || !GITHUB_REPO_RE.test(value)) return false;
  const [, repo] = value.split('/');
  return repo !== '.' && repo !== '..';
}

function parseRef(raw: unknown): ChangeRef | undefined {
  if (!isPlainObject(raw)) return undefined;
  const keys = Object.keys(raw);
  if (!keys.every((k) => k === 'provider' || k === 'repository' || k === 'number')) {
    return undefined;
  }
  // M3.6.8 Change IPC is scoped strictly to GitHub (github.com).
  if (raw.provider !== 'github' || !isValidGitHubRepo(raw.repository) || !isPositiveSafeInt(raw.number)) {
    return undefined;
  }
  return Object.freeze({
    provider: 'github',
    repository: raw.repository,
    number: raw.number,
  });
}

function parseScope(raw: unknown): ChangeIpcScopePayload | undefined {
  if (!isPlainObject(raw)) return undefined;
  const allowed = new Set([
    'sessionId',
    'projectId',
    'taskId',
    'executorProfileId',
    'ref',
    'action',
    'mergeIdentityMode',
    'mergePolicyRevision',
  ]);
  // Explicitly reject any extra/self-reported fields such as humanMergeAuthorized,
  // humanDecision, token, pem, headers, url, or callbacks.
  if (!Object.keys(raw).every((k) => allowed.has(k))) {
    return undefined;
  }
  if (
    !isSafeSingleLine(raw.sessionId, 128)
    || !SAFE_ID_RE.test(raw.sessionId)
    || !isSafeSingleLine(raw.projectId, 128)
    || !SAFE_ID_RE.test(raw.projectId)
    || !isSafeSingleLine(raw.taskId, 128)
    || !SAFE_ID_RE.test(raw.taskId)
    || !isSafeSingleLine(raw.executorProfileId, 128)
    || !SAFE_ID_RE.test(raw.executorProfileId)
    || typeof raw.action !== 'string'
    || !VALID_ACTIONS.has(raw.action as ChangeIpcAction)
  ) {
    return undefined;
  }
  const ref = parseRef(raw.ref);
  if (!ref) return undefined;

  if (
    raw.mergeIdentityMode !== undefined
    && (typeof raw.mergeIdentityMode !== 'string' || !VALID_MERGE_MODES.has(raw.mergeIdentityMode as GitHubMergeIdentityMode))
  ) {
    return undefined;
  }
  if (raw.mergePolicyRevision !== undefined && !isNonNegativeSafeInt(raw.mergePolicyRevision)) {
    return undefined;
  }

  return Object.freeze({
    sessionId: raw.sessionId,
    projectId: raw.projectId,
    taskId: raw.taskId,
    executorProfileId: raw.executorProfileId,
    ref,
    action: raw.action as ChangeIpcAction,
    ...(raw.mergeIdentityMode !== undefined ? { mergeIdentityMode: raw.mergeIdentityMode as GitHubMergeIdentityMode } : {}),
    ...(raw.mergePolicyRevision !== undefined ? { mergePolicyRevision: raw.mergePolicyRevision } : {}),
  });
}

function parseExpectedFacts(raw: unknown): ChangeIpcExpectedFactsPayload | undefined {
  if (!isPlainObject(raw)) return undefined;
  const allowed = new Set([
    'provider',
    'repository',
    'number',
    'url',
    'title',
    'baseRef',
    'baseSha',
    'headSha',
    'review',
    'impact',
    'checks',
    'independentReview',
    'approvedBy',
    'mergeable',
  ]);
  if (!Object.keys(raw).every((k) => allowed.has(k))) {
    return undefined;
  }
  if (
    raw.provider !== 'github'
    || !isValidGitHubRepo(raw.repository)
    || !isPositiveSafeInt(raw.number)
    || !isSafeSingleLine(raw.url, 300)
    || !GITHUB_PR_URL_RE.test(raw.url)
    || !isSafeSingleLine(raw.title, 512)
    || !isSafeSingleLine(raw.baseRef, 256)
    || typeof raw.baseSha !== 'string'
    || !SHA_RE.test(raw.baseSha)
    || typeof raw.headSha !== 'string'
    || !SHA_RE.test(raw.headSha)
    || !isSafeText(raw.review, 3072, false)
    || !isSafeText(raw.impact, 3072, false)
    || typeof raw.checks !== 'string'
    || !VALID_CHECKS.has(raw.checks as ChangeFacts['checks'])
    || typeof raw.independentReview !== 'string'
    || !VALID_REVIEWS.has(raw.independentReview as ChangeFacts['independentReview'])
    || typeof raw.mergeable !== 'boolean'
  ) {
    return undefined;
  }
  if (
    raw.approvedBy !== undefined
    && (!isSafeSingleLine(raw.approvedBy, 64) || !GITHUB_LOGIN_RE.test(raw.approvedBy))
  ) {
    return undefined;
  }
  const expectedUrl = `https://github.com/${raw.repository}/pull/${raw.number}`;
  if (raw.url !== expectedUrl) {
    return undefined;
  }
  return Object.freeze({
    provider: 'github',
    repository: raw.repository,
    number: raw.number,
    url: raw.url,
    title: raw.title,
    baseRef: raw.baseRef,
    baseSha: raw.baseSha,
    headSha: raw.headSha,
    review: raw.review,
    impact: raw.impact,
    checks: raw.checks as ChangeFacts['checks'],
    independentReview: raw.independentReview as ChangeFacts['independentReview'],
    ...(raw.approvedBy !== undefined ? { approvedBy: raw.approvedBy } : {}),
    mergeable: raw.mergeable,
  });
}

export function sanitizeChangeFacts(raw: unknown): ChangeFacts | undefined {
  if (!isPlainObject(raw)) return undefined;
  const allowed = new Set([
    'provider',
    'repository',
    'number',
    'url',
    'title',
    'baseRef',
    'baseSha',
    'headSha',
    'review',
    'impact',
    'checks',
    'independentReview',
    'approvedBy',
    'mergeable',
    'merged',
  ]);
  if (!Object.keys(raw).every((k) => allowed.has(k))) {
    return undefined;
  }
  if (
    raw.provider !== 'github'
    || !isValidGitHubRepo(raw.repository)
    || !isPositiveSafeInt(raw.number)
    || !isSafeSingleLine(raw.url, 300)
    || !GITHUB_PR_URL_RE.test(raw.url)
    || !isSafeSingleLine(raw.title, 512)
    || !isSafeSingleLine(raw.baseRef, 256)
    || typeof raw.baseSha !== 'string'
    || !SHA_RE.test(raw.baseSha)
    || typeof raw.headSha !== 'string'
    || !SHA_RE.test(raw.headSha)
    || !isSafeText(raw.review, 3072, true)
    || !isSafeText(raw.impact, 3072, true)
    || typeof raw.checks !== 'string'
    || !VALID_CHECKS.has(raw.checks as ChangeFacts['checks'])
    || typeof raw.independentReview !== 'string'
    || !VALID_REVIEWS.has(raw.independentReview as ChangeFacts['independentReview'])
    || typeof raw.mergeable !== 'boolean'
  ) {
    return undefined;
  }
  const expectedUrl = `https://github.com/${raw.repository}/pull/${raw.number}`;
  if (raw.url !== expectedUrl) {
    return undefined;
  }
  if (
    raw.approvedBy !== undefined
    && (!isSafeSingleLine(raw.approvedBy, 64) || !GITHUB_LOGIN_RE.test(raw.approvedBy))
  ) {
    return undefined;
  }

  let merged: ChangeFacts['merged'];
  if (raw.merged !== undefined) {
    if (!isPlainObject(raw.merged)) return undefined;
    const m = raw.merged;
    if (
      !Object.keys(m).every((k) => k === 'by' || k === 'at' || k === 'sha' || k === 'url')
      || !isSafeSingleLine(m.by, 64)
      || !GITHUB_LOGIN_RE.test(m.by)
      || !isPositiveSafeInt(m.at)
      || typeof m.sha !== 'string'
      || !SHA_RE.test(m.sha)
      || m.url !== expectedUrl
    ) {
      return undefined;
    }
    merged = Object.freeze({
      by: m.by,
      at: m.at,
      sha: m.sha,
      url: m.url,
    });
  }

  return Object.freeze({
    provider: 'github',
    repository: raw.repository,
    number: raw.number,
    url: raw.url,
    title: raw.title,
    baseRef: raw.baseRef,
    baseSha: raw.baseSha,
    headSha: raw.headSha,
    review: raw.review,
    impact: raw.impact,
    checks: raw.checks as ChangeFacts['checks'],
    independentReview: raw.independentReview as ChangeFacts['independentReview'],
    ...(raw.approvedBy !== undefined ? { approvedBy: raw.approvedBy } : {}),
    mergeable: raw.mergeable,
    ...(merged ? { merged } : {}),
  });
}

export function sanitizeChangeIpcStatus(
  raw: unknown,
  fallbackPlatform: string = process.platform,
): ChangeIpcServiceStatus {
  const unavailable: ChangeIpcServiceStatus = Object.freeze({
    platform: fallbackPlatform,
    state: 'unavailable',
    readyForRead: false,
    readyForWrite: false,
    gaps: Object.freeze([]),
  });
  if (!isPlainObject(raw)) return unavailable;
  const platform =
    typeof raw.platform === 'string' && raw.platform.length > 0 && raw.platform.length <= 32
      ? raw.platform
      : fallbackPlatform;
  const state =
    raw.state === 'ready' || raw.state === 'read_only' || raw.state === 'unavailable'
      ? raw.state
      : 'unavailable';
  const readyForRead = raw.readyForRead === true && state !== 'unavailable';
  const readyForWrite = raw.readyForWrite === true && state === 'ready';
  const gaps: ChangeIpcPrerequisiteGap[] = [];
  if (Array.isArray(raw.gaps)) {
    for (const item of raw.gaps) {
      if (
        isPlainObject(item)
        && typeof item.code === 'string'
        && VALID_GAP_CODES.has(item.code as ChangeIpcPrerequisiteCode)
        && typeof item.blocking === 'boolean'
        && isSafeSingleLine(item.summary, 300)
      ) {
        gaps.push(Object.freeze({
          code: item.code as ChangeIpcPrerequisiteCode,
          blocking: item.blocking,
          summary: item.summary,
        }));
      }
    }
  }
  return Object.freeze({
    platform,
    state,
    readyForRead,
    readyForWrite,
    gaps: Object.freeze(gaps),
  });
}

export function parseChangeIpcRequest(
  rawLine: string,
): { readonly ok: true; readonly request: ChangeIpcRequest }
  | { readonly ok: false; readonly code: 'invalid_request' | 'forbidden_method' } {
  if (
    typeof rawLine !== 'string'
    || rawLine.length === 0
    || Buffer.byteLength(rawLine, 'utf8') > MAX_CHANGE_IPC_FRAME_BYTES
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

  if (parsed.method === 'change.get_status') {
    if (!topKeys.every((k) => k === 'version' || k === 'method')) {
      return { ok: false, code: 'invalid_request' };
    }
    return { ok: true, request: { version: 1, method: 'change.get_status' } };
  }

  if (parsed.method === 'change.resolve') {
    if (!topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload')) {
      return { ok: false, code: 'invalid_request' };
    }
    const scope = parseScope(parsed.payload);
    if (!scope) {
      return { ok: false, code: 'invalid_request' };
    }
    return { ok: true, request: { version: 1, method: 'change.resolve', payload: scope } };
  }

  if (parsed.method === 'change.inspect') {
    if (
      !topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload')
      || !isPlainObject(parsed.payload)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    if (!Object.keys(p).every((k) => k === 'scope' || k === 'expectedBindingId')) {
      return { ok: false, code: 'invalid_request' };
    }
    const scope = parseScope(p.scope);
    if (!scope || scope.action !== 'inspect') {
      return { ok: false, code: 'invalid_request' };
    }
    if (
      p.expectedBindingId !== undefined
      && (typeof p.expectedBindingId !== 'string' || !HEX_64_RE.test(p.expectedBindingId))
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: {
        version: 1,
        method: 'change.inspect',
        payload: {
          scope,
          ...(p.expectedBindingId !== undefined ? { expectedBindingId: p.expectedBindingId } : {}),
        },
      },
    };
  }

  if (parsed.method === 'change.approve' || parsed.method === 'change.merge') {
    if (
      !topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload')
      || !isPlainObject(parsed.payload)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    if (
      !Object.keys(p).every(
        (k) => k === 'scope' || k === 'expectedBindingId' || k === 'expectedFacts',
      )
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    const scope = parseScope(p.scope);
    const expectedAction: ChangeIpcAction = parsed.method === 'change.approve' ? 'approve' : 'merge';
    if (!scope || scope.action !== expectedAction) {
      return { ok: false, code: 'invalid_request' };
    }
    if (typeof p.expectedBindingId !== 'string' || !HEX_64_RE.test(p.expectedBindingId)) {
      return { ok: false, code: 'invalid_request' };
    }
    const expectedFacts = parseExpectedFacts(p.expectedFacts);
    if (
      !expectedFacts
      || expectedFacts.provider !== scope.ref.provider
      || expectedFacts.repository !== scope.ref.repository
      || expectedFacts.number !== scope.ref.number
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: {
        version: 1,
        method: parsed.method,
        payload: {
          scope,
          expectedBindingId: p.expectedBindingId,
          expectedFacts,
        },
      },
    };
  }

  return { ok: false, code: 'forbidden_method' };
}

export function parseChangeIpcResponse(rawLine: string): ChangeIpcResponse | undefined {
  if (
    typeof rawLine !== 'string'
    || rawLine.length === 0
    || Buffer.byteLength(rawLine, 'utf8') > MAX_CHANGE_IPC_FRAME_BYTES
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
      typeof parsed.code === 'string' && VALID_ERROR_CODES.has(parsed.code as ChangeIpcErrorCode)
        ? (parsed.code as ChangeIpcErrorCode)
        : 'failed';
    const message = isSafeSingleLine(parsed.message, 300) ? parsed.message : undefined;
    return {
      version: 1,
      ok: false,
      code,
      ...(message ? { message } : {}),
    };
  }

  if (parsed.method === 'change.get_status') {
    return {
      version: 1,
      ok: true,
      method: 'change.get_status',
      status: sanitizeChangeIpcStatus(parsed.status),
    };
  }

  if (parsed.method === 'change.resolve') {
    if (
      !isSafeSingleLine(parsed.humanLogin, 64)
      || !GITHUB_LOGIN_RE.test(parsed.humanLogin)
      || typeof parsed.bindingId !== 'string'
      || !HEX_64_RE.test(parsed.bindingId)
    ) {
      return undefined;
    }
    return {
      version: 1,
      ok: true,
      method: 'change.resolve',
      humanLogin: parsed.humanLogin,
      bindingId: parsed.bindingId,
    };
  }

  if (parsed.method === 'change.inspect') {
    const facts = sanitizeChangeFacts(parsed.facts);
    if (
      !facts
      || !isSafeSingleLine(parsed.humanLogin, 64)
      || !GITHUB_LOGIN_RE.test(parsed.humanLogin)
      || typeof parsed.bindingId !== 'string'
      || !HEX_64_RE.test(parsed.bindingId)
    ) {
      return undefined;
    }
    return {
      version: 1,
      ok: true,
      method: 'change.inspect',
      humanLogin: parsed.humanLogin,
      bindingId: parsed.bindingId,
      facts,
    };
  }

  if (parsed.method === 'change.approve' || parsed.method === 'change.merge') {
    return {
      version: 1,
      ok: true,
      method: parsed.method,
    };
  }

  return undefined;
}

export function serializeChangeIpcMessage(message: ChangeIpcRequest | ChangeIpcResponse): string {
  const encoded = JSON.stringify(message);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_CHANGE_IPC_FRAME_BYTES) {
    throw new Error('change_ipc_frame_too_large');
  }
  return encoded;
}
