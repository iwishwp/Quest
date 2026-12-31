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

export interface BrokerTrustedHumanDecisionAuthorityOptions {
  /**
   * Monotonic broker process epoch ID. Decisions are strictly in-memory and pinned
   * to this epoch so a broker restart NEVER silently replays unconfirmed decisions.
   */
  readonly brokerEpochId: string;
  readonly defaultTtlMs?: number;
  readonly now?: () => number;
  /**
   * Optional live session check consulted on every `getLiveDecision()` lookup.
   */
  readonly isSessionLive?: (sessionId: string) => boolean;
  /**
   * Optional broker-internal hook invoked whenever a decision is registered or revoked,
   * allowing the host to mirror `humanDecisionApprovedHeadSha` / `humanMergeAuthorizedHeadSha`
   * / `humanDecisionRevoked` into its `taskProvider` without trusting Daemon payloads.
   */
  readonly onDecisionChanged?: (event: DecisionAuthorityStateChangeEvent) => void;
}

export interface BrokerTrustedHumanDecisionAuthority extends TrustedHumanDecisionAuthority {
  readonly brokerEpochId: string;
  registerDecision(input: RegisterTrustedHumanDecisionInput): Promise<RegisterTrustedHumanDecisionResult>;
  revokeDecisions(filter: {
    readonly decisionId?: string;
    readonly sessionId?: string;
    readonly projectId?: string;
    readonly taskId?: string;
    readonly repository?: string;
    readonly number?: number;
    readonly bindingId?: string;
  }): number;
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

function buildDecisionScopeKey(input: {
  readonly sessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly repository: string;
  readonly number: number;
}): string {
  return `${input.sessionId}\0${input.projectId}\0${input.taskId}\0${input.repository.toLowerCase()}\0${input.number}`;
}

/**
 * Broker-resident, in-memory, epoch-bound `TrustedHumanDecisionAuthority`.
 *
 * Security invariants:
 * - Every decision is created ONLY after broker-side re-read of live GitHub facts,
 *   live independent review, live principals, and live ChangeAccess bindingId.
 * - Callers' `expectedSnapshot` is strictly compared against broker-re-read facts;
 *   any mismatch fails closed with zero decision created.
 * - Concurrent registrations for the same `(session, project, task, repo, pr)` are
 *   serialized; a new registration revokes any prior decisionId (never reused).
 * - In-memory + pinned to `brokerEpochId`: broker restart starts empty, preventing
 *   ungrounded replay across restarts.
 * - Valid `approve_and_merge` decisions survive normal post-approval CI wait
 *   (`checks: pending -> passed`) within their TTL while remaining revocable at any time.
 */
export function createBrokerTrustedHumanDecisionAuthority(
  options: BrokerTrustedHumanDecisionAuthorityOptions,
): BrokerTrustedHumanDecisionAuthority {
  const now = options.now ?? (() => Date.now());
  const defaultTtlMs = Math.min(
    MAX_DECISION_TTL_MS,
    Math.max(MIN_DECISION_TTL_MS, options.defaultTtlMs ?? DEFAULT_DECISION_TTL_MS),
  );
  const activeByScope = new Map<string, StoredDecisionEntry>();
  const inFlightScopes = new Set<string>();
  const revokedSessions = new Set<string>();
  let disposed = false;

  function emitChange(event: DecisionAuthorityStateChangeEvent): void {
    try {
      options.onDecisionChanged?.(event);
    } catch {
      // Never let observer hooks compromise authority invariants.
    }
  }

  return {
    brokerEpochId: options.brokerEpochId,

    async registerDecision(
      input: RegisterTrustedHumanDecisionInput,
    ): Promise<RegisterTrustedHumanDecisionResult> {
      if (disposed) {
        return { ok: false, code: 'failed', message: '决定登记服务已关闭' };
      }

      const nowStart = now();
      if (!Number.isFinite(nowStart) || nowStart <= 0) {
        return { ok: false, code: 'failed', message: '系统时钟异常，已拒绝登记' };
      }

      const { osSession } = input;
      if (
        !osSession
        || !osSession.sessionId
        || revokedSessions.has(osSession.sessionId)
        || (options.isSessionLive && !options.isSessionLive(osSession.sessionId))
      ) {
        return { ok: false, code: 'human_verification_required', message: '桌面真人会话无效或已撤销' };
      }

      const scopeKey = buildDecisionScopeKey({
        sessionId: osSession.sessionId,
        projectId: input.projectId,
        taskId: input.taskId,
        repository: input.ref.repository,
        number: input.ref.number,
      });

      if (inFlightScopes.has(scopeKey)) {
        return {
          ok: false,
          code: 'concurrent_registration',
          message: '该变更已有进行中的决定登记，请等待完成后重试',
        };
      }

      const ttlMs = input.ttlMs ?? defaultTtlMs;
      if (!Number.isFinite(ttlMs) || ttlMs < MIN_DECISION_TTL_MS || ttlMs > MAX_DECISION_TTL_MS) {
        return { ok: false, code: 'failed', message: '决定有效期超出安全范围' };
      }

      inFlightScopes.add(scopeKey);
      try {
        // Step 1: Broker-side live re-read of target PR facts, independent review, principals, and bindingId.
        const live = await input.inspectLiveTarget();
        if (disposed) {
          return { ok: false, code: 'failed', message: '决定登记服务已关闭' };
        }
        if (!live) {
          return {
            ok: false,
            code: 'unauthorized',
            message: '无法核实实时任务、身份绑定或平台变更，已拒绝登记决定',
          };
        }

        // Step 2: Enforce live policy, principal, and gate invariants.
        if (
          live.executorProfileId !== input.executorProfileId
          || live.mergeIdentityMode !== input.mergeIdentityMode
          || live.mergePolicyRevision !== input.mergePolicyRevision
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
          || f.repository !== input.ref.repository
          || f.number !== input.ref.number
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

        // Step 3: Exact match between caller expectedSnapshot and broker-re-read canonical facts.
        const snap = input.expectedSnapshot;
        if (
          f.baseRef !== snap.baseRef
          || f.baseSha !== snap.baseSha
          || f.headSha !== snap.headSha
          || f.title !== snap.title
          || f.review !== snap.review
          || f.impact !== snap.impact
          || f.independentReview !== snap.independentReview
        ) {
          return {
            ok: false,
            code: 'snapshot_mismatch',
            message: '实际审批对象、版本、标题或独审内容已变化，请刷新后重新确认',
          };
        }

        // Step 4: Non-interactive OS liveness re-check right before committing the decision.
        const stillLive = await input.assertOsSessionLive();
        if (
          disposed
          || !stillLive
          || revokedSessions.has(osSession.sessionId)
          || (options.isSessionLive && !options.isSessionLive(osSession.sessionId))
        ) {
          return {
            ok: false,
            code: 'human_verification_required',
            message: '核验期间桌面会话已锁屏、失效或撤销，已阻止登记决定',
          };
        }

        const decidedAtMs = now();
        if (!Number.isFinite(decidedAtMs) || decidedAtMs <= 0) {
          return { ok: false, code: 'failed', message: '系统时钟异常，已拒绝登记' };
        }
        const expiresAtMs = decidedAtMs + ttlMs;
        const decisionId = `dec_${randomUUID()}`;

        const candidate: TrustedHumanDecisionRecord = Object.freeze({
          decisionId,
          source: osSession.source,
          sessionId: osSession.sessionId,
          humanId: live.humanId,
          projectId: input.projectId,
          taskId: input.taskId,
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
          decisionKind: input.decisionKind,
          decidedAtMs,
          expiresAtMs,
        });

        // Self-validate with the exact same validator used by Change IPC host.
        const check = isTrustedHumanDecisionRecordValidForOperation(candidate, {
          stage: 'write',
          sessionId: osSession.sessionId,
          projectId: input.projectId,
          taskId: input.taskId,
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
          operation: input.decisionKind === 'approve_and_merge' ? 'merge' : 'approve',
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
          sessionId: osSession.sessionId,
          projectId: input.projectId,
          taskId: input.taskId,
          repository: f.repository,
          number: f.number,
          headSha: f.headSha,
          decisionKind: input.decisionKind,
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
      if (disposed) return undefined;
      if (revokedSessions.has(query.sessionId)) return undefined;
      if (options.isSessionLive && !options.isSessionLive(query.sessionId)) return undefined;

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

    revokeDecisions(filter): number {
      let count = 0;
      const targetRepo = filter.repository?.toLowerCase();
      for (const [key, entry] of activeByScope.entries()) {
        const r = entry.record;
        if (filter.decisionId !== undefined && r.decisionId !== filter.decisionId) continue;
        if (filter.sessionId !== undefined && r.sessionId !== filter.sessionId) continue;
        if (filter.projectId !== undefined && r.projectId !== filter.projectId) continue;
        if (filter.taskId !== undefined && r.taskId !== filter.taskId) continue;
        if (targetRepo !== undefined && r.repository.toLowerCase() !== targetRepo) continue;
        if (filter.number !== undefined && r.number !== filter.number) continue;
        if (filter.bindingId !== undefined && r.bindingId !== filter.bindingId) continue;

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
    },

    revokeSession(sessionId: string): number {
      revokedSessions.add(sessionId);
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
    },
  };
}
