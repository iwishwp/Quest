import type { ChangeFacts, GitHubMergeIdentityMode } from '@quest/protocol';
import { containsSecretMaterial } from '../core/sanitize.js';

/**
 * Human decision kinds recorded directly by a trusted host/OS authority
 * (NEVER accepted from Daemon IPC request payloads).
 */
export type TrustedHumanDecisionKind = 'approve_only' | 'approve_and_merge';

export type TrustedHumanDecisionSource = 'trusted-host-channel' | 'os-human-verification';

export interface TrustedHumanDecisionQuery {
  readonly sessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly repository: string;
  readonly number: number;
  readonly baseRef?: string;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly mergeIdentityMode: GitHubMergeIdentityMode;
  readonly mergePolicyRevision: number;
  readonly operation: 'approve' | 'merge';
}

/**
 * Immutable server-side human decision bound to canonical reviewed facts and principals.
 *
 * Deliberately excludes post-approval dynamic gate fields (`approvedBy`, `checks`,
 * `mergeable`) so normal approval -> checks-passed -> merge progression remains valid,
 * while any mutation to title, independent review report/impact, commit SHAs, principals,
 * or credential binding invalidates the decision before dispatch.
 */
export interface TrustedHumanDecisionRecord {
  readonly decisionId: string;
  readonly source: TrustedHumanDecisionSource;
  readonly sessionId: string;
  readonly humanId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly executorId: string;
  readonly bindingId: string;
  readonly repository: string;
  readonly number: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly title: string;
  readonly review: string;
  readonly impact: string;
  readonly independentReview: 'passed';
  readonly mergeIdentityMode: GitHubMergeIdentityMode;
  readonly mergePolicyRevision: number;
  readonly decisionKind: TrustedHumanDecisionKind;
  readonly decidedAtMs: number;
  readonly expiresAtMs?: number;
  readonly revoked?: boolean;
}

/**
 * Server-side authority for live human approval / merge decisions.
 *
 * Security invariant:
 * Daemon IPC callers can only attest Daemon execution identity (`daemon-executor`).
 * They MUST NEVER self-attest human clicks, approval intent, or explicit human-merge
 * consent. A production broker host must obtain live, revocable human decisions from
 * an independent trusted host / OS-verified channel.
 */
export interface TrustedHumanDecisionAuthority {
  getLiveDecision(query: TrustedHumanDecisionQuery): TrustedHumanDecisionRecord | undefined;
}

export type ChangeIpcPrerequisiteCode =
  | 'unsupported_platform'
  | 'change_socket_unconfigured'
  | 'broker_uid_unconfigured'
  | 'same_uid_not_isolated'
  | 'helper_binary_unavailable'
  | 'trusted_decision_source_missing'
  | 'isolation_guard_unverified'
  | 'independent_review_unconfigured';

export interface ChangeIpcPrerequisiteGap {
  readonly code: ChangeIpcPrerequisiteCode;
  readonly blocking: boolean;
  readonly summary: string;
}

export interface ChangeIpcReadinessReport {
  readonly platform: string;
  readonly readyForRead: boolean;
  readonly readyForWrite: boolean;
  readonly gaps: readonly ChangeIpcPrerequisiteGap[];
}

export interface EvaluateChangeIpcHostPrerequisitesInput {
  readonly platform?: string;
  readonly hasBroker: boolean;
  readonly isolationVerified: boolean;
  readonly hasTrustedDecisionAuthority: boolean;
  readonly hasIndependentReviewSource?: boolean;
}

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9._-]{1,100}$/;

function isSafeId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && SAFE_ID_RE.test(value)
    && !containsSecretMaterial(value)
  );
}

function isSafePrincipalId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length >= 1
    && value.length <= 128
    && !/[\s\r\n\0]/.test(value)
    && !containsSecretMaterial(value)
  );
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

function isFinitePositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function evaluateChangeIpcHostPrerequisites(
  input: EvaluateChangeIpcHostPrerequisitesInput,
): ChangeIpcReadinessReport {
  const platform = input.platform ?? process.platform;
  const gaps: ChangeIpcPrerequisiteGap[] = [];

  if (platform !== 'linux') {
    gaps.push(Object.freeze({
      code: 'unsupported_platform',
      blocking: true,
      summary: `当前平台 (${platform}) 尚未具备受保护 OS 隔离变更通道，已默认禁用`,
    }));
  }

  if (!input.hasBroker || !input.isolationVerified) {
    gaps.push(Object.freeze({
      code: 'isolation_guard_unverified',
      blocking: true,
      summary: '缺少已验证的跨用户 OS 隔离凭据边界，已拒绝启用变更读写能力',
    }));
  }

  if (!input.hasTrustedDecisionAuthority) {
    gaps.push(Object.freeze({
      code: 'trusted_decision_source_missing',
      blocking: true,
      summary: '缺少独立于 Daemon 的可信真人决定来源（Desktop/OS 核验通道），批准与合入默认拒绝',
    }));
  }

  if (input.hasIndependentReviewSource === false) {
    gaps.push(Object.freeze({
      code: 'independent_review_unconfigured',
      blocking: true,
      summary: '未配置独立审查者（Reviewer Bot）来源，写入操作无法通过独立审查核验',
    }));
  }

  const readBlocked = gaps.some(
    (g) => g.code === 'unsupported_platform' || g.code === 'isolation_guard_unverified',
  );
  const writeBlocked = gaps.some((g) => g.blocking);

  return Object.freeze({
    platform,
    readyForRead: !readBlocked,
    readyForWrite: !writeBlocked,
    gaps: Object.freeze(gaps),
  });
}

/**
 * Extracts and deeply freezes all scalar fields of a decision record immediately upon
 * receipt so external callers cannot mutate the record in-flight across async awaits.
 */
export function snapshotTrustedHumanDecisionRecord(
  record: TrustedHumanDecisionRecord | undefined,
): TrustedHumanDecisionRecord | undefined {
  if (!record || typeof record !== 'object') return undefined;
  return Object.freeze({
    decisionId: record.decisionId,
    source: record.source,
    sessionId: record.sessionId,
    humanId: record.humanId,
    projectId: record.projectId,
    taskId: record.taskId,
    executorProfileId: record.executorProfileId,
    executorId: record.executorId,
    bindingId: record.bindingId,
    repository: record.repository,
    number: record.number,
    baseRef: record.baseRef,
    baseSha: record.baseSha,
    headSha: record.headSha,
    title: record.title,
    review: record.review,
    impact: record.impact,
    independentReview: record.independentReview,
    mergeIdentityMode: record.mergeIdentityMode,
    mergePolicyRevision: record.mergePolicyRevision,
    decisionKind: record.decisionKind,
    decidedAtMs: record.decidedAtMs,
    ...(record.expiresAtMs !== undefined ? { expiresAtMs: record.expiresAtMs } : {}),
    ...(record.revoked !== undefined ? { revoked: record.revoked } : {}),
  });
}

export interface ValidateTrustedHumanDecisionExpected {
  readonly stage?: 'resolve' | 'write';
  readonly sessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly repository: string;
  readonly number: number;
  readonly mergeIdentityMode: GitHubMergeIdentityMode;
  readonly mergePolicyRevision: number;
  readonly operation: 'approve' | 'merge';
  readonly nowMs: number;
  /** Live broker-resolved human platform ID (checked whenever provided; mandatory at write & post-resolve). */
  readonly humanId?: string;
  /** Live broker-resolved executor platform ID (checked whenever provided; mandatory at write & post-resolve). */
  readonly executorId?: string;
  /** Live broker-resolved ChangeAccess bindingId (checked whenever provided; mandatory at write & post-resolve). */
  readonly bindingId?: string;
  /** Canonical facts required for `stage: 'write'` (default). */
  readonly baseRef?: string;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly title?: string;
  readonly review?: string;
  readonly impact?: string;
  readonly independentReview?: ChangeFacts['independentReview'];
}

export function isTrustedHumanDecisionRecordValidForOperation(
  rawRecord: TrustedHumanDecisionRecord | undefined,
  expected: ValidateTrustedHumanDecisionExpected,
): { readonly ok: true; readonly record: TrustedHumanDecisionRecord } | { readonly ok: false; readonly reasonCode: string } {
  if (!isFinitePositiveNumber(expected.nowMs)) {
    return { ok: false, reasonCode: 'invalid_clock_now' };
  }

  const record = snapshotTrustedHumanDecisionRecord(rawRecord);
  if (!record) {
    return { ok: false, reasonCode: 'trusted_human_decision_missing' };
  }

  // 1. Validate decision metadata, source, and revocation strictly.
  if (!isSafeId(record.decisionId)) {
    return { ok: false, reasonCode: 'invalid_decision_id' };
  }
  if (record.source !== 'trusted-host-channel' && record.source !== 'os-human-verification') {
    return { ok: false, reasonCode: 'untrusted_decision_source' };
  }
  if (record.revoked !== undefined && typeof record.revoked !== 'boolean') {
    return { ok: false, reasonCode: 'invalid_revoked_flag' };
  }
  if (record.revoked === true) {
    return { ok: false, reasonCode: 'human_decision_revoked' };
  }

  // 2. Validate timestamps strictly: reject NaN/Infinity/non-positive, future decidedAtMs,
  //    expiresAtMs <= decidedAtMs, and nowMs >= expiresAtMs (exact boundary is expired).
  if (!isFinitePositiveNumber(record.decidedAtMs) || record.decidedAtMs > expected.nowMs) {
    return { ok: false, reasonCode: 'invalid_or_future_decision_timestamp' };
  }
  if (record.expiresAtMs !== undefined) {
    if (!isFinitePositiveNumber(record.expiresAtMs) || record.expiresAtMs <= record.decidedAtMs) {
      return { ok: false, reasonCode: 'invalid_decision_expiry' };
    }
    if (expected.nowMs >= record.expiresAtMs) {
      return { ok: false, reasonCode: 'human_decision_expired' };
    }
  }

  // 3. Validate principal, binding, version, and canonical reviewed content shapes.
  if (
    !isSafeId(record.sessionId)
    || !isSafeId(record.projectId)
    || !isSafeId(record.taskId)
    || !isSafeId(record.executorProfileId)
    || !isSafePrincipalId(record.humanId)
    || !isSafePrincipalId(record.executorId)
    || typeof record.bindingId !== 'string'
    || !HEX_64_RE.test(record.bindingId)
    || !isValidGitHubRepo(record.repository)
    || !Number.isSafeInteger(record.number)
    || record.number <= 0
    || !isSafeSingleLine(record.baseRef, 256)
    || typeof record.baseSha !== 'string'
    || !SHA_RE.test(record.baseSha)
    || typeof record.headSha !== 'string'
    || !SHA_RE.test(record.headSha)
    || !isSafeSingleLine(record.title, 512)
    || !isSafeNonEmptyText(record.review, 3072)
    || !isSafeNonEmptyText(record.impact, 3072)
    || record.independentReview !== 'passed'
    || (record.mergeIdentityMode !== 'human' && record.mergeIdentityMode !== 'agent_profile')
    || !Number.isSafeInteger(record.mergePolicyRevision)
    || record.mergePolicyRevision < 0
  ) {
    return { ok: false, reasonCode: 'malformed_decision_record' };
  }

  // Enforce strict principal separation invariant inside the decision record itself.
  if (record.mergeIdentityMode === 'human') {
    if (record.humanId !== record.executorId) {
      return { ok: false, reasonCode: 'human_mode_principal_mismatch' };
    }
  } else if (record.humanId === record.executorId) {
    return { ok: false, reasonCode: 'agent_mode_principal_collision' };
  }

  // 4. Match scope, policy, and live principals/binding.
  if (
    record.sessionId !== expected.sessionId
    || record.projectId !== expected.projectId
    || record.taskId !== expected.taskId
    || record.executorProfileId !== expected.executorProfileId
    || record.repository !== expected.repository
    || record.number !== expected.number
    || record.mergeIdentityMode !== expected.mergeIdentityMode
    || record.mergePolicyRevision !== expected.mergePolicyRevision
  ) {
    return { ok: false, reasonCode: 'human_decision_scope_or_policy_mismatch' };
  }

  if (expected.humanId !== undefined && record.humanId !== expected.humanId) {
    return { ok: false, reasonCode: 'human_decision_principal_mismatch' };
  }
  if (expected.executorId !== undefined && record.executorId !== expected.executorId) {
    return { ok: false, reasonCode: 'human_decision_executor_mismatch' };
  }
  if (expected.bindingId !== undefined && record.bindingId !== expected.bindingId) {
    return { ok: false, reasonCode: 'human_decision_binding_mismatch' };
  }

  // 5. At write stage (default), enforce exact canonical facts (version + title + review + impact + independentReview).
  const stage = expected.stage ?? 'write';
  if (stage === 'write') {
    if (
      expected.humanId === undefined
      || expected.executorId === undefined
      || expected.bindingId === undefined
    ) {
      return { ok: false, reasonCode: 'missing_live_principal_or_binding_expectation' };
    }
    if (
      expected.baseRef === undefined
      || expected.baseSha === undefined
      || expected.headSha === undefined
      || expected.title === undefined
      || expected.review === undefined
      || expected.impact === undefined
      || expected.independentReview !== 'passed'
    ) {
      return { ok: false, reasonCode: 'incomplete_expected_facts' };
    }
    if (
      record.baseRef !== expected.baseRef
      || record.baseSha !== expected.baseSha
      || record.headSha !== expected.headSha
    ) {
      return { ok: false, reasonCode: 'human_decision_version_mismatch' };
    }
    if (
      record.title !== expected.title
      || record.review !== expected.review
      || record.impact !== expected.impact
      || record.independentReview !== expected.independentReview
    ) {
      return { ok: false, reasonCode: 'human_decision_content_mismatch' };
    }
  }

  // 6. Enforce operation-specific consent separation.
  if (expected.operation === 'approve') {
    if (record.decisionKind !== 'approve_only' && record.decisionKind !== 'approve_and_merge') {
      return { ok: false, reasonCode: 'invalid_decision_kind' };
    }
    return { ok: true, record };
  }

  // Merge strictly requires explicit approve_and_merge consent.
  // Ordinary approve_only NEVER authorizes merge (in either agent_profile or human mode).
  if (record.decisionKind !== 'approve_and_merge') {
    return { ok: false, reasonCode: 'approve_only_cannot_merge' };
  }
  return { ok: true, record };
}
