import { randomUUID } from 'node:crypto';
import type { ChangeFacts, ChangeRef, GitHubMergeIdentityMode } from '@quest/protocol';
import {
  DEFAULT_DECISION_TTL_MS,
  MAX_DECISION_TTL_MS,
  MIN_DECISION_TTL_MS,
  type ChangeDecisionExpectedSnapshot,
  type RecordedHumanDecisionReceipt,
} from './decision-protocol.js';
import {
  isTrustedHumanDecisionRecordValidForOperation,
  type TrustedHumanDecisionAuthority,
  type TrustedHumanDecisionKind,
  type TrustedHumanDecisionQuery,
  type TrustedHumanDecisionRecord,
  type TrustedHumanDecisionSource,
} from './prerequisites.js';

export interface VerifiedOsHumanSessionContext {
  readonly sessionId: string;
  readonly desktopSessionId: string;
  readonly subjectPid: number;
  readonly subjectStartTimeTicks: string;
  readonly uid: number;
  readonly source: TrustedHumanDecisionSource;
  readonly verifiedAtMs: number;
}

export interface LiveDecisionTargetFacts {
  readonly humanId: string;
  readonly executorProfileId: string;
  readonly executorId: string;
  readonly bindingId: string;
  readonly mergeIdentityMode: GitHubMergeIdentityMode;
  readonly mergePolicyRevision: number;
  readonly facts: ChangeFacts;
}

export interface RegisterTrustedHumanDecisionInput {
  readonly osSession: VerifiedOsHumanSessionContext;
  readonly projectId: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly ref: ChangeRef;
  readonly mergeIdentityMode: GitHubMergeIdentityMode;
  readonly mergePolicyRevision: number;
  readonly decisionKind: TrustedHumanDecisionKind;
  readonly expectedSnapshot: ChangeDecisionExpectedSnapshot;
  readonly ttlMs?: number;
  /**
   * Optional revocation epoch captured by the host BEFORE awaiting interactive OS
   * verification so revocations arriving during the OS prompt also abort registration.
   */
  readonly startedAtRevocationEpoch?: number;
  /**
   * Server-side broker re-read of live PR facts, independent review, principals,
   * and bindingId. NEVER fulfilled from caller-supplied IPC payloads.
   */
  readonly inspectLiveTarget: () => Promise<LiveDecisionTargetFacts | undefined>;
  /**
   * Non-interactive OS liveness re-check invoked AFTER async platform inspect and
   * immediately BEFORE committing the frozen decision record.
   */
  readonly assertOsSessionLive: () => Promise<boolean> | boolean;
}

export type RegisterTrustedHumanDecisionResult =
  | {
    readonly ok: true;
    readonly record: TrustedHumanDecisionRecord;
    readonly receipt: RecordedHumanDecisionReceipt;
  }
  | {
    readonly ok: false;
    readonly code:
      | 'concurrent_registration'
      | 'unauthorized'
      | 'human_verification_required'
      | 'snapshot_mismatch'
      | 'review_or_checks_invalid'
      | 'failed';
    readonly message: string;
  };

export interface DecisionAuthorityStateChangeEvent {
  readonly kind: 'registered' | 'revoked';
  readonly sessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly repository: string;
  readonly number: number;
  readonly headSha?: string;
  readonly decisionKind?: TrustedHumanDecisionKind;
}

export interface DecisionRevocationFilter {
  readonly decisionId?: string;
  readonly sessionId?: string;
  readonly projectId?: string;
  readonly taskId?: string;
  readonly repository?: string;
  readonly number?: number;
  readonly bindingId?: string;
}

export interface BrokerTrustedHumanDecisionAuthorityOptions {
  /**
   * Monotonic broker process epoch ID. Decisions are strictly in-memory and pinned
   * to this epoch so a broker restart NEVER silently replays unconfirmed decisions.
   */
  readonly brokerEpochId: string;
  /**
   * Required live session validator consulted on registration and every `getLiveDecision()`
   * lookup. Omitting it ALWAYS fails closed; returning `false` permanently discards any
   * stored decisions for that session so a later `true` can NEVER resurrect them.
   */
  readonly isSessionLive: (sessionId: string) => boolean;
  readonly defaultTtlMs?: number;
  readonly now?: () => number;
  /**
   * Optional broker-internal hook invoked whenever a decision is registered or revoked,
   * allowing the host to mirror `humanDecisionApprovedHeadSha` / `humanMergeAuthorizedHeadSha`
   * / `humanDecisionRevoked` into its `taskProvider` without trusting Daemon payloads.
   */
  readonly onDecisionChanged?: (event: DecisionAuthorityStateChangeEvent) => void;
}

export interface BrokerTrustedHumanDecisionAuthority extends TrustedHumanDecisionAuthority {
  readonly brokerEpochId: string;
  getRevocationEpoch(): number;
  registerDecision(input: RegisterTrustedHumanDecisionInput): Promise<RegisterTrustedHumanDecisionResult>;
  revokeDecisions(filter: DecisionRevocationFilter): number;
  revokeSession(sessionId: string): number;
  revokeTask(projectId: string, taskId: string): number;
  revokeBinding(bindingId: string): number;
  dispose(): void;
}

interface StoredDecisionEntry {
  readonly scopeKey: string;
  readonly brokerEpochId: string;
  readonly record: TrustedHumanDecisionRecord;
  revoked: boolean;
}

interface RevocationLogEntry {
  readonly seq: number;
  readonly filter: DecisionRevocationFilter;
}

const MAX_REVOCATION_LOG_ENTRIES = 2_048;

function buildDecisionScopeKey(input: {
  readonly sessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly repository: string;
  readonly number: number;
}): string {
  return `${input.sessionId}\0${input.projectId}\0${input.taskId}\0${input.repository.toLowerCase()}\0${input.number}`;
}

function hasAnyRevocationCriteria(filter: DecisionRevocationFilter): boolean {
  return (
    filter.decisionId !== undefined
    || filter.sessionId !== undefined
    || filter.projectId !== undefined
    || filter.taskId !== undefined
    || filter.repository !== undefined
    || filter.number !== undefined
    || filter.bindingId !== undefined
  );
}

function matchesRevocationFilter(
  filter: DecisionRevocationFilter,
  target: {
    readonly decisionId?: string;
    readonly sessionId: string;
    readonly projectId: string;
    readonly taskId: string;
    readonly repository: string;
    readonly number: number;
    readonly bindingId?: string;
  },
): boolean {
  if (!hasAnyRevocationCriteria(filter)) return false;
  if (filter.decisionId !== undefined && target.decisionId !== filter.decisionId) return false;
  if (filter.sessionId !== undefined && target.sessionId !== filter.sessionId) return false;
  if (filter.projectId !== undefined && target.projectId !== filter.projectId) return false;
  if (filter.taskId !== undefined && target.taskId !== filter.taskId) return false;
  if (
    filter.repository !== undefined
    && target.repository.toLowerCase() !== filter.repository.toLowerCase()
  ) {
    return false;
  }
  if (filter.number !== undefined && target.number !== filter.number) return false;
  if (filter.bindingId !== undefined && target.bindingId !== filter.bindingId) return false;
  return true;
}

function freezeLiveTargetFacts(
  raw: LiveDecisionTargetFacts | undefined,
): LiveDecisionTargetFacts | undefined {
  if (!raw || typeof raw !== 'object' || !raw.facts || typeof raw.facts !== 'object') {
    return undefined;
  }
  const f = raw.facts;
  const merged = f.merged
    ? Object.freeze({
      by: f.merged.by,
      at: f.merged.at,
      sha: f.merged.sha,
      url: f.merged.url,
    })
    : undefined;
  const frozenFacts: ChangeFacts = Object.freeze({
    provider: f.provider,
    repository: f.repository,
    number: f.number,
    url: f.url,
    title: f.title,
    baseRef: f.baseRef,
    baseSha: f.baseSha,
    headSha: f.headSha,
    review: f.review,
    impact: f.impact,
    checks: f.checks,
    independentReview: f.independentReview,
    ...(f.approvedBy !== undefined ? { approvedBy: f.approvedBy } : {}),
    mergeable: f.mergeable,
    ...(merged ? { merged } : {}),
  });
  return Object.freeze({
    humanId: raw.humanId,
    executorProfileId: raw.executorProfileId,
    executorId: raw.executorId,
    bindingId: raw.bindingId,
    mergeIdentityMode: raw.mergeIdentityMode,
    mergePolicyRevision: raw.mergePolicyRevision,
    facts: frozenFacts,
  });
}

/**
 * Broker-resident, in-memory, epoch-bound `TrustedHumanDecisionAuthority`.
 *
 * Security invariants:
 * - Requires a live `isSessionLive` validator; omitting it fails closed.
 * - Synchronously snapshots and freezes all inputs & callback references on entry,
 *   and freezes broker-re-read `live` facts before any subsequent await.
 * - Tracks revocation epochs so revocations arriving during OS verification or
 *   `inspectLiveTarget` abort matching in-flight registrations without harming
 *   unrelated tasks or bindings.
 * - When `isSessionLive(sessionId)` returns false, permanently discards all stored
 *   decisions for that session so a later `true` can NEVER resurrect old decisions.
 * - In-memory + pinned to `brokerEpochId`: broker restart starts empty, preventing
 *   ungrounded replay across restarts.
 */
export function createBrokerTrustedHumanDecisionAuthority(
  options: BrokerTrustedHumanDecisionAuthorityOptions,
): BrokerTrustedHumanDecisionAuthority {
  const now = options.now ?? (() => Date.now());
  const isSessionLiveFn = typeof options.isSessionLive === 'function' ? options.isSessionLive : undefined;
  const defaultTtlMs = Math.min(
    MAX_DECISION_TTL_MS,
    Math.max(MIN_DECISION_TTL_MS, options.defaultTtlMs ?? DEFAULT_DECISION_TTL_MS),
  );
  const activeByScope = new Map<string, StoredDecisionEntry>();
  const inFlightScopes = new Set<string>();
  const revocationLog: RevocationLogEntry[] = [];
  let revocationSeq = 0;
  let disposed = false;

  function emitChange(event: DecisionAuthorityStateChangeEvent): void {
    try {
      options.onDecisionChanged?.(event);
    } catch {
      // Never let observer hooks compromise authority invariants.
    }
  }

  function recordRevocation(filter: DecisionRevocationFilter): void {
    if (!hasAnyRevocationCriteria(filter)) return;
    revocationSeq += 1;
    revocationLog.push(Object.freeze({
      seq: revocationSeq,
      filter: Object.freeze({ ...filter }),
    }));
    if (revocationLog.length > MAX_REVOCATION_LOG_ENTRIES) {
      revocationLog.splice(0, revocationLog.length - MAX_REVOCATION_LOG_ENTRIES);
    }
  }

  function wasRevokedSince(
    sinceEpoch: number,
    target: {
      readonly sessionId: string;
      readonly projectId: string;
      readonly taskId: string;
      readonly repository: string;
      readonly number: number;
      readonly bindingId?: string;
    },
  ): boolean {
    if (revocationSeq <= sinceEpoch) return false;
    // Fail closed if the bounded log wrapped past `sinceEpoch`.
    const oldest = revocationLog[0];
    if (oldest && oldest.seq > sinceEpoch + 1) {
      return true;
    }
    for (let i = revocationLog.length - 1; i >= 0; i -= 1) {
      const entry = revocationLog[i]!;
      if (entry.seq <= sinceEpoch) break;
      if (matchesRevocationFilter(entry.filter, target)) {
        return true;
      }
    }
    return false;
  }

  function discardStoredMatching(filter: DecisionRevocationFilter): number {
    let count = 0;
    for (const [key, entry] of activeByScope.entries()) {
      const r = entry.record;
      if (!matchesRevocationFilter(filter, r)) continue;
      entry.revoked = true;
      activeByScope.delete(key);
      count += 1;
      emitChange({
        kind: 'revoked',
        sessionId: r.sessionId,
        projectId: r.projectId,
        taskId: r.taskId,
        repository: r.repository,
        number: r.number,
      });
    }
    return count;
  }

  function checkSessionLiveOrDiscard(sessionId: string): boolean {
    if (!isSessionLiveFn) return false;
    let alive = false;
    try {
      alive = isSessionLiveFn(sessionId) === true;
    } catch {
      alive = false;
    }
    if (!alive) {
      // Permanently discard any stored decisions for this session and record a session
      // revocation so a subsequent `isSessionLive(sessionId) === true` can NEVER resurrect them.
      recordRevocation({ sessionId });
      discardStoredMatching({ sessionId });
      return false;
    }
    return true;
  }

  return {
    brokerEpochId: options.brokerEpochId,

    getRevocationEpoch(): number {
      return revocationSeq;
    },

    async registerDecision(
      input: RegisterTrustedHumanDecisionInput,
    ): Promise<RegisterTrustedHumanDecisionResult> {
      // M1: Synchronously snapshot and freeze ALL input scalars, nested objects, and callbacks
      // BEFORE any await so caller mutations after invocation can NEVER alter intent or identity.
      if (disposed || !isSessionLiveFn) {
        return {
          ok: false,
          code: 'human_verification_required',
          message: '缺少实时会话校验或决定登记服务已关闭，已拒绝登记',
        };
      }
      if (
        !input
        || typeof input !== 'object'
        || !input.osSession
        || !input.ref
        || !input.expectedSnapshot
        || typeof input.inspectLiveTarget !== 'function'
        || typeof input.assertOsSessionLive !== 'function'
      ) {
        return { ok: false, code: 'failed', message: '决定登记参数无效' };
      }

      const snapOsSession = Object.freeze({
        sessionId: input.osSession.sessionId,
        desktopSessionId: input.osSession.desktopSessionId,
        subjectPid: input.osSession.subjectPid,
        subjectStartTimeTicks: input.osSession.subjectStartTimeTicks,
        uid: input.osSession.uid,
        source: input.osSession.source,
        verifiedAtMs: input.osSession.verifiedAtMs,
      });
      const snapProjectId = input.projectId;
      const snapTaskId = input.taskId;
      const snapExecutorProfileId = input.executorProfileId;
      const snapRef = Object.freeze({
        provider: input.ref.provider,
        repository: input.ref.repository,
        number: input.ref.number,
      });
      const snapMergeMode = input.mergeIdentityMode;
      const snapPolicyRevision = input.mergePolicyRevision;
      const snapDecisionKind = input.decisionKind;
      const snapExpected = Object.freeze({
        baseRef: input.expectedSnapshot.baseRef,
        baseSha: input.expectedSnapshot.baseSha,
        headSha: input.expectedSnapshot.headSha,
        title: input.expectedSnapshot.title,
        review: input.expectedSnapshot.review,
        impact: input.expectedSnapshot.impact,
        independentReview: input.expectedSnapshot.independentReview,
      });
      const snapTtlMs = input.ttlMs ?? defaultTtlMs;
      const snapInspectLiveTarget = input.inspectLiveTarget;
      const snapAssertOsSessionLive = input.assertOsSessionLive;
      const startEpoch =
        typeof input.startedAtRevocationEpoch === 'number'
        && Number.isSafeInteger(input.startedAtRevocationEpoch)
        && input.startedAtRevocationEpoch >= 0
          ? Math.min(input.startedAtRevocationEpoch, revocationSeq)
          : revocationSeq;

      const nowStart = now();
      if (!Number.isFinite(nowStart) || nowStart <= 0) {
        return { ok: false, code: 'failed', message: '系统时钟异常，已拒绝登记' };
      }

      if (
        !snapOsSession.sessionId
        || !checkSessionLiveOrDiscard(snapOsSession.sessionId)
      ) {
        return { ok: false, code: 'human_verification_required', message: '桌面真人会话无效或已撤销' };
      }

      if (
        snapDecisionKind !== 'approve_only'
        && snapDecisionKind !== 'approve_and_merge'
      ) {
        return { ok: false, code: 'failed', message: '无效的决定类型' };
      }

      if (!Number.isFinite(snapTtlMs) || snapTtlMs < MIN_DECISION_TTL_MS || snapTtlMs > MAX_DECISION_TTL_MS) {
        return { ok: false, code: 'failed', message: '决定有效期超出安全范围' };
      }

      const preTargetScope = {
        sessionId: snapOsSession.sessionId,
        projectId: snapProjectId,
        taskId: snapTaskId,
        repository: snapRef.repository,
        number: snapRef.number,
      };
      if (wasRevokedSince(startEpoch, preTargetScope)) {
        return {
          ok: false,
          code: 'human_verification_required',
          message: '系统核验等待期间目标会话或任务已被撤销，已阻止登记决定',
        };
      }

      const scopeKey = buildDecisionScopeKey(preTargetScope);
      if (inFlightScopes.has(scopeKey)) {
        return {
          ok: false,
          code: 'concurrent_registration',
          message: '该变更已有进行中的决定登记，请等待完成后重试',
        };
      }

      inFlightScopes.add(scopeKey);
      try {
        // Step 1: Broker-side live re-read of target PR facts, independent review, principals, and bindingId.
        const rawLive = await snapInspectLiveTarget();
        if (disposed) {
          return { ok: false, code: 'failed', message: '决定登记服务已关闭' };
        }
        // M1: Immediately freeze live result before any subsequent await.
        const live = freezeLiveTargetFacts(rawLive);
        if (!live) {
          return {
            ok: false,
            code: 'unauthorized',
            message: '无法核实实时任务、身份绑定或平台变更，已拒绝登记决定',
          };
        }

        // B1: Check if a revocation targeting this session/task/PR/binding arrived while inspect was pending.
        const fullTargetScope = {
          ...preTargetScope,
          bindingId: live.bindingId,
        };
        if (wasRevokedSince(startEpoch, fullTargetScope)) {
          return {
            ok: false,
            code: 'unauthorized',
            message: '在途核验期间目标任务、会话或绑定已被撤销，已阻止登记决定',
          };
        }

        // Step 2: Enforce live policy, principal, and gate invariants.
        if (
          live.executorProfileId !== snapExecutorProfileId
          || live.mergeIdentityMode !== snapMergeMode
          || live.mergePolicyRevision !== snapPolicyRevision
        ) {
          return {
            ok: false,
            code: 'snapshot_mismatch',
            message: '项目合入策略或执行者与实时状态不符，已拒绝登记决定',
          };
        }

        const f = live.facts;
        if (
          f.provider !== 'github'
          || f.repository !== snapRef.repository
          || f.number !== snapRef.number
          || f.merged !== undefined
        ) {
          return {
            ok: false,
            code: 'snapshot_mismatch',
            message: '目标变更已合入或与请求不符，已拒绝登记决定',
          };
        }

        if (
          f.independentReview !== 'passed'
          || !f.review.trim()
          || !f.impact.trim()
          || (f.checks !== 'pending' && f.checks !== 'passed')
        ) {
          return {
            ok: false,
            code: 'review_or_checks_invalid',
            message: '独立审查未通过或检查状态不允许批准，已拒绝登记决定',
          };
        }

        // Step 3: Exact match between frozen caller expectedSnapshot and frozen broker-re-read facts.
        if (
          f.baseRef !== snapExpected.baseRef
          || f.baseSha !== snapExpected.baseSha
          || f.headSha !== snapExpected.headSha
          || f.title !== snapExpected.title
          || f.review !== snapExpected.review
          || f.impact !== snapExpected.impact
          || f.independentReview !== snapExpected.independentReview
        ) {
          return {
            ok: false,
            code: 'snapshot_mismatch',
            message: '实际审批对象、版本、标题或独审内容已变化，请刷新后重新确认',
          };
        }

        // Step 4: Non-interactive OS liveness re-check right before committing the decision.
        const stillLive = await snapAssertOsSessionLive();
        if (
          disposed
          || !stillLive
          || !checkSessionLiveOrDiscard(snapOsSession.sessionId)
          || wasRevokedSince(startEpoch, fullTargetScope)
        ) {
          return {
            ok: false,
            code: 'human_verification_required',
            message: '核验期间桌面会话已锁屏、失效、关闭或撤销，已阻止登记决定',
          };
        }

        const decidedAtMs = now();
        if (!Number.isFinite(decidedAtMs) || decidedAtMs <= 0) {
          return { ok: false, code: 'failed', message: '系统时钟异常，已拒绝登记' };
        }
        const expiresAtMs = decidedAtMs + snapTtlMs;
        const decisionId = `dec_${randomUUID()}`;

        const candidate: TrustedHumanDecisionRecord = Object.freeze({
          decisionId,
          source: snapOsSession.source,
          sessionId: snapOsSession.sessionId,
          humanId: live.humanId,
          projectId: snapProjectId,
          taskId: snapTaskId,
          executorProfileId: live.executorProfileId,
          executorId: live.executorId,
          bindingId: live.bindingId,
          repository: f.repository,
          number: f.number,
          baseRef: f.baseRef,
          baseSha: f.baseSha,
          headSha: f.headSha,
          title: f.title,
          review: f.review,
          impact: f.impact,
          independentReview: 'passed',
          mergeIdentityMode: live.mergeIdentityMode,
          mergePolicyRevision: live.mergePolicyRevision,
          decisionKind: snapDecisionKind,
          decidedAtMs,
          expiresAtMs,
        });

        const check = isTrustedHumanDecisionRecordValidForOperation(candidate, {
          stage: 'write',
          sessionId: snapOsSession.sessionId,
          projectId: snapProjectId,
          taskId: snapTaskId,
          executorProfileId: live.executorProfileId,
          humanId: live.humanId,
          executorId: live.executorId,
          bindingId: live.bindingId,
          repository: f.repository,
          number: f.number,
          baseRef: f.baseRef,
          baseSha: f.baseSha,
          headSha: f.headSha,
          title: f.title,
          review: f.review,
          impact: f.impact,
          independentReview: 'passed',
          mergeIdentityMode: live.mergeIdentityMode,
          mergePolicyRevision: live.mergePolicyRevision,
          operation: snapDecisionKind === 'approve_and_merge' ? 'merge' : 'approve',
          nowMs: decidedAtMs,
        });
        if (!check.ok) {
          return {
            ok: false,
            code: 'failed',
            message: `决定记录自检未通过（${check.reasonCode}），已拒绝登记`,
          };
        }

        // Revoke any prior decision for the same scope so old decisionIds can NEVER be reused.
        const previous = activeByScope.get(scopeKey);
        if (previous) {
          previous.revoked = true;
        }

        activeByScope.set(scopeKey, {
          scopeKey,
          brokerEpochId: options.brokerEpochId,
          record: check.record,
          revoked: false,
        });

        emitChange({
          kind: 'registered',
          sessionId: snapOsSession.sessionId,
          projectId: snapProjectId,
          taskId: snapTaskId,
          repository: f.repository,
          number: f.number,
          headSha: f.headSha,
          decisionKind: snapDecisionKind,
        });

        return {
          ok: true,
          record: check.record,
          receipt: Object.freeze({
            decisionId: check.record.decisionId,
            bindingId: check.record.bindingId,
            decisionKind: check.record.decisionKind,
            headSha: check.record.headSha,
            decidedAtMs,
            expiresAtMs,
          }),
        };
      } finally {
        inFlightScopes.delete(scopeKey);
      }
    },

    getLiveDecision(query: TrustedHumanDecisionQuery): TrustedHumanDecisionRecord | undefined {
      if (disposed || !isSessionLiveFn) return undefined;
      if (!checkSessionLiveOrDiscard(query.sessionId)) return undefined;

      const scopeKey = buildDecisionScopeKey({
        sessionId: query.sessionId,
        projectId: query.projectId,
        taskId: query.taskId,
        repository: query.repository,
        number: query.number,
      });
      const entry = activeByScope.get(scopeKey);
      if (!entry || entry.revoked || entry.brokerEpochId !== options.brokerEpochId) {
        return undefined;
      }
      const nowMs = now();
      if (
        !Number.isFinite(nowMs)
        || nowMs <= 0
        || (entry.record.expiresAtMs !== undefined && nowMs >= entry.record.expiresAtMs)
      ) {
        entry.revoked = true;
        activeByScope.delete(scopeKey);
        return undefined;
      }
      return entry.record;
    },

    revokeDecisions(filter: DecisionRevocationFilter): number {
      recordRevocation(filter);
      return discardStoredMatching(filter);
    },

    revokeSession(sessionId: string): number {
      return this.revokeDecisions({ sessionId });
    },

    revokeTask(projectId: string, taskId: string): number {
      return this.revokeDecisions({ projectId, taskId });
    },

    revokeBinding(bindingId: string): number {
      return this.revokeDecisions({ bindingId });
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const entry of activeByScope.values()) {
        entry.revoked = true;
      }
      activeByScope.clear();
      revocationLog.length = 0;
    },
  };
}
