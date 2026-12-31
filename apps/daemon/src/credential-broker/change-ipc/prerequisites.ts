import type { GitHubMergeIdentityMode } from '@quest/protocol';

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
  readonly repository: string;
  readonly number: number;
  readonly baseRef?: string;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly mergeIdentityMode: GitHubMergeIdentityMode;
  readonly mergePolicyRevision: number;
  readonly operation: 'approve' | 'merge';
}

export interface TrustedHumanDecisionRecord {
  readonly decisionId: string;
  readonly source: TrustedHumanDecisionSource;
  readonly sessionId: string;
  readonly humanId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly repository: string;
  readonly number: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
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

export function isTrustedHumanDecisionRecordValidForOperation(
  record: TrustedHumanDecisionRecord | undefined,
  expected: {
    readonly sessionId: string;
    readonly projectId: string;
    readonly taskId: string;
    readonly repository: string;
    readonly number: number;
    readonly baseRef: string;
    readonly baseSha: string;
    readonly headSha: string;
    readonly mergeIdentityMode: GitHubMergeIdentityMode;
    readonly mergePolicyRevision: number;
    readonly operation: 'approve' | 'merge';
    readonly nowMs: number;
  },
): { readonly ok: true; readonly record: TrustedHumanDecisionRecord } | { readonly ok: false; readonly reasonCode: string } {
  if (!record) {
    return { ok: false, reasonCode: 'trusted_human_decision_missing' };
  }
  if (record.source !== 'trusted-host-channel' && record.source !== 'os-human-verification') {
    return { ok: false, reasonCode: 'untrusted_decision_source' };
  }
  if (record.revoked === true) {
    return { ok: false, reasonCode: 'human_decision_revoked' };
  }
  if (record.expiresAtMs !== undefined && expected.nowMs > record.expiresAtMs) {
    return { ok: false, reasonCode: 'human_decision_expired' };
  }
  if (
    record.sessionId !== expected.sessionId
    || record.projectId !== expected.projectId
    || record.taskId !== expected.taskId
    || record.repository !== expected.repository
    || record.number !== expected.number
    || record.baseRef !== expected.baseRef
    || record.baseSha !== expected.baseSha
    || record.headSha !== expected.headSha
    || record.mergeIdentityMode !== expected.mergeIdentityMode
    || record.mergePolicyRevision !== expected.mergePolicyRevision
  ) {
    return { ok: false, reasonCode: 'human_decision_scope_or_version_mismatch' };
  }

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
