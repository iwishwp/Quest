import { createHash, randomUUID } from 'node:crypto';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { classifyAndValidateRequest } from './controlled-transport.js';
import { createDefaultFailClosedIsolationGuard, type IsolationCheckResult } from './isolation.js';
import { buildGrantScopeKey, hashReviewedContent, sanitizeAuditEvent } from './sanitize.js';
import type {
  AttestationSource,
  Binding,
  BrokerAuditEvent,
  BrokerCoreOptions,
  BrokerOperation,
  CallerAttestation,
  ChangeBroker,
  ChangeScopeInput,
  CredentialBindingRef,
  GitHubMergeIdentityMode,
  HighRiskCheckRequest,
  IndependentReviewVerificationContext,
  LiveSessionRecord,
  LiveTaskRecord,
  Request,
  Scope,
  Transport,
  TrustedReviewReport,
  WriteOperation,
} from './types.js';

const TRUSTED_ATTESTATION_SOURCES: ReadonlySet<AttestationSource> = new Set([
  'kernel-peer-cred',
  'trusted-host-channel',
]);

const DEFAULT_GRANT_TTL_MS = 30_000;

export interface CredentialBrokerCore {
  readonly brokerEpochId: string;
  readonly changeBroker: ChangeBroker;
  verifyHighRiskOperation(request: HighRiskCheckRequest): { readonly allowed: boolean; readonly reasonCode: string };
  revokeSession(sessionId: string): number;
  revokeBinding(bindingRefId: string): number;
  revokeTask(taskId: string): number;
}

interface VerifiedLiveContext {
  readonly session: LiveSessionRecord;
  readonly task: LiveTaskRecord;
  readonly humanBinding: CredentialBindingRef;
  readonly executorBinding?: CredentialBindingRef;
  readonly mergeIdentityMode: GitHubMergeIdentityMode;
  readonly mergePolicyRevision: number;
  readonly effectiveExecutorId: string;
  readonly origin: string;
}

function isBindingUsable(
  binding: CredentialBindingRef | undefined,
  expected: {
    readonly provider: ChangeScopeInput['ref']['provider'];
    readonly origin: string;
    readonly repository: string;
    readonly repositoryId: string;
    readonly principalKind: 'human' | 'agent_profile';
    readonly principalId?: string;
    readonly profileId?: string;
    readonly operation: BrokerOperation;
  },
): binding is CredentialBindingRef {
  if (!binding || binding.status !== 'active') return false;
  if (binding.provider !== expected.provider || binding.origin !== expected.origin) return false;
  if (binding.repository !== expected.repository || binding.repositoryId !== expected.repositoryId) return false;
  if (binding.principalKind !== expected.principalKind) return false;
  if (expected.principalId !== undefined && binding.principalId !== expected.principalId) return false;
  if (expected.profileId !== undefined && binding.profileId !== expected.profileId) return false;
  if (!binding.allowedOperations.includes(expected.operation)) return false;
  return true;
}

function verifyCallerForOperation(
  attestation: CallerAttestation | undefined,
  operation: BrokerOperation,
  expected: {
    readonly sessionId: string;
    readonly humanId: string;
    readonly executorProfileId: string;
  },
): { readonly ok: true } | { readonly ok: false; readonly reasonCode: string } {
  if (!attestation) {
    return { ok: false, reasonCode: 'missing_caller_attestation' };
  }
  if (!TRUSTED_ATTESTATION_SOURCES.has(attestation.source)) {
    return { ok: false, reasonCode: `untrusted_attestation_source:${attestation.source}` };
  }
  if (attestation.actorKind === 'ordinary-process' || attestation.actorKind === 'agent-subprocess') {
    return { ok: false, reasonCode: `unprivileged_actor_rejected:${attestation.actorKind}` };
  }

  if (operation === 'approve') {
    if (attestation.actorKind !== 'human') {
      return { ok: false, reasonCode: 'approve_requires_attested_human' };
    }
    if (attestation.sessionId !== expected.sessionId || attestation.humanId !== expected.humanId) {
      return { ok: false, reasonCode: 'human_session_identity_mismatch' };
    }
    if (attestation.humanInteractionVerified !== true) {
      return { ok: false, reasonCode: 'human_origin_not_verified' };
    }
    return { ok: true };
  }

  if (operation === 'merge') {
    if (attestation.actorKind !== 'daemon-executor') {
      return { ok: false, reasonCode: 'merge_requires_attested_executor' };
    }
    if (attestation.executorProfileId !== expected.executorProfileId) {
      return { ok: false, reasonCode: 'executor_profile_mismatch' };
    }
    return { ok: true };
  }

  // Read operation: allow attested human or attested daemon-executor for the scoped session/profile.
  if (attestation.actorKind === 'human') {
    if (attestation.sessionId !== expected.sessionId || attestation.humanId !== expected.humanId) {
      return { ok: false, reasonCode: 'read_human_mismatch' };
    }
    return { ok: true };
  }
  if (attestation.actorKind === 'daemon-executor') {
    if (attestation.executorProfileId !== expected.executorProfileId) {
      return { ok: false, reasonCode: 'read_executor_mismatch' };
    }
    return { ok: true };
  }
  return { ok: false, reasonCode: 'unsupported_actor_kind' };
}

function sameReviewScope(a: Scope, b: Scope): boolean {
  return a.provider === b.provider
    && a.origin === b.origin
    && a.repository === b.repository
    && a.repositoryId === b.repositoryId
    && a.number === b.number
    && a.baseRef === b.baseRef
    && a.baseSha === b.baseSha
    && a.headSha === b.headSha;
}

export function createCredentialBrokerCore(options: BrokerCoreOptions): CredentialBrokerCore {
  const brokerEpochId = options.brokerEpochId ?? `epoch_${randomUUID()}`;
  const isolationGuard = options.isolationGuard ?? createDefaultFailClosedIsolationGuard();
  const grantTtlMs = options.grantTtlMs ?? DEFAULT_GRANT_TTL_MS;
  const now = options.now ?? (() => Date.now());

  options.grantJournal.reconcileOnStartup(brokerEpochId, now());

  function audit(event: Omit<BrokerAuditEvent, 'timestampMs' | 'brokerEpochId'>): void {
    if (!options.auditSink) return;
    options.auditSink.record(sanitizeAuditEvent({
      ...event,
      timestampMs: now(),
      brokerEpochId,
    }));
  }

  function checkIsolation(
    action: BrokerAuditEvent['action'],
    meta: Partial<BrokerAuditEvent>,
    highRiskOperation?: HighRiskCheckRequest['operation'],
  ): IsolationCheckResult {
    const result = isolationGuard.verify(highRiskOperation ? { highRiskOperation } : undefined);
    if (!result.allowed) {
      audit({
        ...meta,
        action,
        outcome: 'denied',
        reasonCode: `isolation:${result.code}`,
      });
    }
    return result;
  }

  function resolveLiveContext(
    scope: ChangeScopeInput,
    requiredOp: BrokerOperation,
  ): VerifiedLiveContext | undefined {
    const session = options.stateProvider.getSession(scope.sessionId);
    if (!session || !session.active || session.revokedAtMs !== undefined) return undefined;

    const task = options.stateProvider.getTask(scope.projectId, scope.taskId);
    if (
      !task
      || !task.active
      || task.provider !== scope.ref.provider
      || task.repository !== scope.ref.repository
      || task.pinnedExecutorProfileId !== scope.executorProfileId
    ) {
      return undefined;
    }

    const origin = scope.ref.provider === 'github' ? 'https://github.com' : 'https://gitlab.com';
    const mergeIdentityMode: GitHubMergeIdentityMode =
      scope.ref.provider === 'github' ? (task.mergeIdentityMode ?? 'agent_profile') : 'agent_profile';
    const mergePolicyRevision = scope.ref.provider === 'github' ? (task.mergePolicyRevision ?? 0) : 0;
    if (scope.mergeIdentityMode !== undefined && scope.mergeIdentityMode !== mergeIdentityMode) {
      return undefined;
    }
    if (scope.mergePolicyRevision !== undefined && scope.mergePolicyRevision !== mergePolicyRevision) {
      return undefined;
    }

    const humanBinding = options.stateProvider.getHumanBinding({
      sessionId: scope.sessionId,
      provider: scope.ref.provider,
      repository: scope.ref.repository,
      repositoryId: task.repositoryId,
    });

    if (mergeIdentityMode === 'human') {
      if (scope.ref.provider !== 'github') return undefined;
      if (
        !isBindingUsable(humanBinding, {
          provider: scope.ref.provider,
          origin,
          repository: scope.ref.repository,
          repositoryId: task.repositoryId,
          principalKind: 'human',
          principalId: session.humanId,
          operation: requiredOp,
        })
      ) {
        return undefined;
      }
      return {
        session,
        task,
        humanBinding,
        executorBinding: undefined,
        mergeIdentityMode: 'human',
        mergePolicyRevision,
        effectiveExecutorId: session.humanId,
        origin,
      };
    }

    const executorBinding = options.stateProvider.getExecutorBinding({
      profileId: scope.executorProfileId,
      provider: scope.ref.provider,
      repository: scope.ref.repository,
      repositoryId: task.repositoryId,
    });

    const humanOp: BrokerOperation = requiredOp === 'approve' ? 'approve' : 'read';
    const executorOp: BrokerOperation = requiredOp === 'merge' ? 'merge' : 'read';

    if (
      !isBindingUsable(humanBinding, {
        provider: scope.ref.provider,
        origin,
        repository: scope.ref.repository,
        repositoryId: task.repositoryId,
        principalKind: 'human',
        principalId: session.humanId,
        operation: humanOp,
      })
    ) {
      return undefined;
    }

    if (
      !isBindingUsable(executorBinding, {
        provider: scope.ref.provider,
        origin,
        repository: scope.ref.repository,
        repositoryId: task.repositoryId,
        principalKind: 'agent_profile',
        profileId: scope.executorProfileId,
        operation: executorOp,
      })
    ) {
      return undefined;
    }

    // Strict principal separation: in agent_profile mode, human account can NEVER act as executor.
    if (humanBinding.principalId === executorBinding.principalId) {
      return undefined;
    }

    return {
      session,
      task,
      humanBinding,
      executorBinding,
      mergeIdentityMode: 'agent_profile',
      mergePolicyRevision,
      effectiveExecutorId: executorBinding.principalId,
      origin,
    };
  }

  async function verifyLiveReview(
    version: Scope,
    _expectedContentHash: string,
    reviewContext: IndependentReviewVerificationContext,
  ): Promise<TrustedReviewReport | undefined> {
    let report: TrustedReviewReport | undefined;
    try {
      report = await options.stateProvider.verifyIndependentReview(version, reviewContext);
    } catch {
      return undefined;
    }
    if (!report || !sameReviewScope(report, version)) return undefined;
    if (report.independentReview !== 'passed') return undefined;
    if (!report.review.trim() || !report.impact.trim()) return undefined;
    return report;
  }

  function createScopedReadTransport(
    scope: ChangeScopeInput,
    pinned: {
      readonly origin: string;
      readonly repositoryId: string;
      readonly humanBindingRefId: string;
      readonly humanBindingRevision: string;
      readonly humanId: string;
    },
  ): Transport {
    return async (request: Request) => {
      const iso = checkIsolation('read', {
        sessionId: scope.sessionId,
        projectId: scope.projectId,
        taskId: scope.taskId,
        provider: scope.ref.provider,
        repository: scope.ref.repository,
        number: scope.ref.number,
        operation: 'read',
        executorProfileId: scope.executorProfileId,
      });
      if (!iso.allowed) throw new Error('凭据隔离未就绪，已拒绝读取');

      const live = resolveLiveContext(scope, 'read');
      if (
        !live
        || live.task.repositoryId !== pinned.repositoryId
        || live.humanBinding.bindingRefId !== pinned.humanBindingRefId
        || live.humanBinding.revision !== pinned.humanBindingRevision
      ) {
        audit({
          action: 'read',
          outcome: 'denied',
          reasonCode: 'live_context_or_binding_changed',
          sessionId: scope.sessionId,
          projectId: scope.projectId,
          taskId: scope.taskId,
          provider: scope.ref.provider,
          repository: scope.ref.repository,
          number: scope.ref.number,
          operation: 'read',
          executorProfileId: scope.executorProfileId,
        });
        throw new Error('实时会话或凭据绑定已失效，请重新核实');
      }

      const caller = options.callerVerifier.verifyCaller({
        sessionId: scope.sessionId,
        taskId: scope.taskId,
        operation: 'read',
        executorProfileId: scope.executorProfileId,
        mergeIdentityMode: live.mergeIdentityMode,
      });
      const callerCheck = verifyCallerForOperation(caller, 'read', {
        sessionId: scope.sessionId,
        humanId: pinned.humanId,
        executorProfileId: scope.executorProfileId,
      });
      if (!callerCheck.ok) {
        audit({
          action: 'read',
          outcome: 'denied',
          reasonCode: callerCheck.reasonCode,
          sessionId: scope.sessionId,
          projectId: scope.projectId,
          taskId: scope.taskId,
          provider: scope.ref.provider,
          repository: scope.ref.repository,
          number: scope.ref.number,
          operation: 'read',
          executorProfileId: scope.executorProfileId,
        });
        throw new Error('调用方身份未通过核验');
      }

      const classified = classifyAndValidateRequest(request, {
        provider: scope.ref.provider,
        origin: pinned.origin,
        repository: scope.ref.repository,
        number: scope.ref.number,
        operation: 'read',
      });
      if (classified.isWriteDispatch) {
        throw new Error('只读通道禁止写入');
      }

      return options.executor.execute({
        bindingRefId: pinned.humanBindingRefId,
        bindingRevision: pinned.humanBindingRevision,
        operation: 'read',
        context: {
          sessionId: scope.sessionId,
          projectId: scope.projectId,
          taskId: scope.taskId,
          provider: scope.ref.provider,
          origin: pinned.origin,
          repository: scope.ref.repository,
          repositoryId: pinned.repositoryId,
          number: scope.ref.number,
          humanId: pinned.humanId,
          executorId: live.effectiveExecutorId,
          executorProfileId: scope.executorProfileId,
          mergeIdentityMode: live.mergeIdentityMode,
          mergePolicyRevision: live.mergePolicyRevision,
          githubMergeMethod: live.executorBinding?.githubMergeMethod ?? live.humanBinding.githubMergeMethod,
        },
        request,
      });
    };
  }

  const changeBroker: ChangeBroker = {
    pollMs: options.pollMs,
    writeTimeoutMs: options.writeTimeoutMs,
    resolve(scope) {
      const iso = checkIsolation('resolve', {
        sessionId: scope.sessionId,
        projectId: scope.projectId,
        taskId: scope.taskId,
        provider: scope.ref.provider,
        repository: scope.ref.repository,
        number: scope.ref.number,
        executorProfileId: scope.executorProfileId,
      });
      if (!iso.allowed) return undefined;

      const requiredOp: BrokerOperation = scope.action === 'inspect' ? 'read' : scope.action;
      const live = resolveLiveContext(scope, requiredOp);
      if (!live) {
        audit({
          action: 'resolve',
          outcome: 'denied',
          reasonCode: 'live_scope_or_binding_invalid',
          sessionId: scope.sessionId,
          projectId: scope.projectId,
          taskId: scope.taskId,
          provider: scope.ref.provider,
          repository: scope.ref.repository,
          number: scope.ref.number,
          operation: requiredOp,
          executorProfileId: scope.executorProfileId,
        });
        return undefined;
      }

      const caller = options.callerVerifier.verifyCaller({
        sessionId: scope.sessionId,
        taskId: scope.taskId,
        operation: requiredOp,
        executorProfileId: scope.executorProfileId,
        mergeIdentityMode: live.mergeIdentityMode,
      });
      const callerCheck = verifyCallerForOperation(caller, requiredOp, {
        sessionId: scope.sessionId,
        humanId: live.session.humanId,
        executorProfileId: scope.executorProfileId,
      });
      if (!callerCheck.ok) {
        audit({
          action: 'resolve',
          outcome: 'denied',
          reasonCode: callerCheck.reasonCode,
          sessionId: scope.sessionId,
          projectId: scope.projectId,
          taskId: scope.taskId,
          provider: scope.ref.provider,
          repository: scope.ref.repository,
          number: scope.ref.number,
          operation: requiredOp,
          executorProfileId: scope.executorProfileId,
        });
        return undefined;
      }

      const {
        session, task, humanBinding, executorBinding, mergeIdentityMode, mergePolicyRevision, effectiveExecutorId, origin,
      } = live;
      const githubMergeMethod = scope.ref.provider === 'github'
        ? (executorBinding?.githubMergeMethod ?? humanBinding.githubMergeMethod ?? 'squash')
        : undefined;

      // Non-secret bindingId changes whenever either principal binding or merge identity policy changes.
      const bindingId = createHash('sha256')
        .update(JSON.stringify([
          humanBinding.bindingRefId,
          humanBinding.revision,
          executorBinding?.bindingRefId ?? null,
          executorBinding?.revision ?? null,
          task.repositoryId,
          session.humanId,
          effectiveExecutorId,
          githubMergeMethod,
          mergeIdentityMode,
          mergePolicyRevision,
        ]))
        .digest('hex');

      const readTransport = createScopedReadTransport(scope, {
        origin,
        repositoryId: task.repositoryId,
        humanBindingRefId: humanBinding.bindingRefId,
        humanBindingRevision: humanBinding.revision,
        humanId: session.humanId,
      });

      const binding: Binding = {
        provider: scope.ref.provider,
        repository: scope.ref.repository,
        number: scope.ref.number,
        repositoryId: task.repositoryId,
        gitlabOrigin: scope.ref.provider === 'gitlab' ? origin : undefined,
        githubMergeMethod,
        mergeIdentityMode,
        humanId: session.humanId,
        executorId: effectiveExecutorId,
        executorProfileId: scope.executorProfileId,
        read: readTransport,
        review: async version => {
          const reviewIso = checkIsolation('read', {
            sessionId: scope.sessionId,
            projectId: scope.projectId,
            taskId: scope.taskId,
            provider: scope.ref.provider,
            repository: scope.ref.repository,
            number: scope.ref.number,
            operation: 'read',
            executorProfileId: scope.executorProfileId,
          });
          if (!reviewIso.allowed) return undefined;
          if (
            version.provider !== scope.ref.provider
            || version.origin !== origin
            || version.repository !== scope.ref.repository
            || version.repositoryId !== task.repositoryId
            || version.number !== scope.ref.number
          ) {
            return undefined;
          }
          const report = await options.stateProvider.verifyIndependentReview(version, {
            sessionId: scope.sessionId,
            projectId: scope.projectId,
            taskId: scope.taskId,
            executorProfileId: scope.executorProfileId,
            executorId: effectiveExecutorId,
            humanId: session.humanId,
          });
          if (!report || !sameReviewScope(report, version)) return undefined;
          return report;
        },
        authorize: async grant => {
          const operation: WriteOperation = grant.operation;
          const authIso = checkIsolation('authorize', {
            sessionId: scope.sessionId,
            projectId: scope.projectId,
            taskId: scope.taskId,
            provider: scope.ref.provider,
            repository: scope.ref.repository,
            number: scope.ref.number,
            operation,
            executorProfileId: scope.executorProfileId,
          });
          if (!authIso.allowed) return undefined;

          // Verify exact scope, merge policy & version match against pinned task binding.
          if (
            grant.provider !== scope.ref.provider
            || grant.origin !== origin
            || grant.repository !== scope.ref.repository
            || grant.repositoryId !== task.repositoryId
            || grant.number !== scope.ref.number
            || (grant.mergeIdentityMode !== undefined && grant.mergeIdentityMode !== mergeIdentityMode)
            || grant.independentReview !== 'passed'
            || !grant.title.trim()
            || !grant.review.trim()
            || !grant.impact.trim()
          ) {
            audit({
              action: 'authorize',
              outcome: 'denied',
              reasonCode: 'invalid_grant_scope_or_review',
              sessionId: scope.sessionId,
              projectId: scope.projectId,
              taskId: scope.taskId,
              provider: scope.ref.provider,
              repository: scope.ref.repository,
              number: scope.ref.number,
              operation,
              executorProfileId: scope.executorProfileId,
            });
            return undefined;
          }

          if (grant.operation === 'approve' && grant.humanId !== session.humanId) {
            return undefined;
          }
          if (
            grant.operation === 'merge'
            && (grant.executorId !== effectiveExecutorId || grant.executorProfileId !== scope.executorProfileId)
          ) {
            return undefined;
          }

          const reverifyLiveBoundarySync = (
            action: 'authorize' | 'write_dispatch',
            grantId?: string,
          ): { readonly ok: true; readonly live: VerifiedLiveContext } | { readonly ok: false; readonly reasonCode: string; readonly message: string } => {
            const iso = checkIsolation(action, {
              sessionId: scope.sessionId,
              projectId: scope.projectId,
              taskId: scope.taskId,
              provider: grant.provider,
              repository: grant.repository,
              number: grant.number,
              operation,
              executorProfileId: scope.executorProfileId,
              grantId,
            });
            if (!iso.allowed) {
              return {
                ok: false,
                reasonCode: `isolation:${iso.code}`,
                message: '隔离凭据边界已失效，已拒绝写入',
              };
            }

            const liveNow = resolveLiveContext(scope, operation);
            const executorStillValid = mergeIdentityMode === 'human'
              ? liveNow?.mergeIdentityMode === 'human'
              : (liveNow?.mergeIdentityMode === 'agent_profile'
                && liveNow.executorBinding !== undefined
                && executorBinding !== undefined
                && liveNow.executorBinding.bindingRefId === executorBinding.bindingRefId
                && liveNow.executorBinding.revision === executorBinding.revision);
            const bindingStillValid = liveNow !== undefined
              && liveNow.session.humanId === session.humanId
              && liveNow.task.repositoryId === task.repositoryId
              && liveNow.mergePolicyRevision === mergePolicyRevision
              && liveNow.humanBinding.bindingRefId === humanBinding.bindingRefId
              && liveNow.humanBinding.revision === humanBinding.revision
              && executorStillValid;
            if (!bindingStillValid) {
              return {
                ok: false,
                reasonCode: 'live_state_invalidated',
                message: '会话、任务或授权状态已变更，请重新核实',
              };
            }

            if (
              operation === 'merge'
              && (liveNow.task.humanDecisionRevoked === true
                || liveNow.task.humanDecisionApprovedHeadSha !== grant.headSha)
            ) {
              return {
                ok: false,
                reasonCode: 'missing_or_revoked_human_decision',
                message: '本人审批决定已撤销或版本不匹配，已拒绝合入',
              };
            }

            if (
              operation === 'merge'
              && mergeIdentityMode === 'human'
              && liveNow.task.humanMergeAuthorizedHeadSha !== grant.headSha
            ) {
              return {
                ok: false,
                reasonCode: 'missing_explicit_human_merge_authorization',
                message: '缺少本人「批准并合入」明确授权，普通批准不扩大合入权限',
              };
            }

            const callerNow = options.callerVerifier.verifyCaller({
              sessionId: scope.sessionId,
              taskId: scope.taskId,
              operation,
              executorProfileId: scope.executorProfileId,
              mergeIdentityMode,
            });
            const callerStillOk = verifyCallerForOperation(callerNow, operation, {
              sessionId: scope.sessionId,
              humanId: liveNow.session.humanId,
              executorProfileId: scope.executorProfileId,
            });
            if (!callerStillOk.ok) {
              return {
                ok: false,
                reasonCode: callerStillOk.reasonCode,
                message: '调用方身份核验未通过，已拒绝写入',
              };
            }

            return { ok: true, live: liveNow };
          };

          // Re-verify live context, bindings, human decision, and caller attestation before async review check.
          const preAuthCheck = reverifyLiveBoundarySync('authorize');
          if (!preAuthCheck.ok) {
            audit({
              action: 'authorize',
              outcome: 'denied',
              reasonCode: preAuthCheck.reasonCode,
              sessionId: scope.sessionId,
              projectId: scope.projectId,
              taskId: scope.taskId,
              provider: scope.ref.provider,
              repository: scope.ref.repository,
              number: scope.ref.number,
              operation,
              executorProfileId: scope.executorProfileId,
            });
            return undefined;
          }

          // Re-verify independent review live against the exact version & reviewed content.
          const reviewedContentHash = hashReviewedContent(grant);
          const versionScope: Scope = {
            provider: grant.provider,
            origin: grant.origin,
            repository: grant.repository,
            repositoryId: grant.repositoryId,
            number: grant.number,
            baseRef: grant.baseRef,
            baseSha: grant.baseSha,
            headSha: grant.headSha,
          };
          const reviewContext: IndependentReviewVerificationContext = {
            sessionId: scope.sessionId,
            projectId: scope.projectId,
            taskId: scope.taskId,
            executorProfileId: scope.executorProfileId,
            executorId: effectiveExecutorId,
            humanId: session.humanId,
          };
          const liveReview = await verifyLiveReview(versionScope, reviewedContentHash, reviewContext);
          if (
            !liveReview
            || liveReview.review !== grant.review
            || liveReview.impact !== grant.impact
            || liveReview.independentReview !== 'passed'
          ) {
            audit({
              action: 'authorize',
              outcome: 'denied',
              reasonCode: 'independent_review_drift',
              sessionId: scope.sessionId,
              projectId: scope.projectId,
              taskId: scope.taskId,
              provider: scope.ref.provider,
              repository: scope.ref.repository,
              number: scope.ref.number,
              operation,
              executorProfileId: scope.executorProfileId,
            });
            return undefined;
          }

          // Synchronously re-verify live boundary AFTER await verifyLiveReview before minting the grant.
          const postAuthCheck = reverifyLiveBoundarySync('authorize');
          if (!postAuthCheck.ok) {
            audit({
              action: 'authorize',
              outcome: 'denied',
              reasonCode: postAuthCheck.reasonCode,
              sessionId: scope.sessionId,
              projectId: scope.projectId,
              taskId: scope.taskId,
              provider: scope.ref.provider,
              repository: scope.ref.repository,
              number: scope.ref.number,
              operation,
              executorProfileId: scope.executorProfileId,
            });
            return undefined;
          }
          const currentLive = postAuthCheck.live;

          const targetBinding =
            operation === 'approve' || mergeIdentityMode === 'human'
              ? currentLive.humanBinding
              : currentLive.executorBinding!;
          const scopeKey = buildGrantScopeKey({
            taskId: scope.taskId,
            provider: grant.provider,
            origin: grant.origin,
            repositoryId: grant.repositoryId,
            number: grant.number,
            baseRef: grant.baseRef,
            baseSha: grant.baseSha,
            headSha: grant.headSha,
            operation,
            mergeIdentityMode,
            mergePolicyRevision,
          });

          const createdAt = now();
          let oneTimeGrant;
          try {
            oneTimeGrant = options.grantJournal.mint({
              scopeKey,
              brokerEpochId,
              sessionId: scope.sessionId,
              projectId: scope.projectId,
              taskId: scope.taskId,
              provider: grant.provider,
              origin: grant.origin,
              repository: grant.repository,
              repositoryId: grant.repositoryId,
              number: grant.number,
              operation,
              baseRef: grant.baseRef,
              baseSha: grant.baseSha,
              headSha: grant.headSha,
              reviewedContentHash,
              humanId: currentLive.session.humanId,
              executorId: currentLive.effectiveExecutorId,
              executorProfileId: scope.executorProfileId,
              mergeIdentityMode,
              mergePolicyRevision,
              bindingRefId: targetBinding.bindingRefId,
              bindingRevision: targetBinding.revision,
              decisionTier: 'routine_one_click',
              expiresAtMs: createdAt + grantTtlMs,
            }, createdAt);
          } catch {
            audit({
              action: 'authorize',
              outcome: 'denied',
              reasonCode: 'grant_already_consumed_or_uncertain',
              sessionId: scope.sessionId,
              projectId: scope.projectId,
              taskId: scope.taskId,
              provider: scope.ref.provider,
              repository: scope.ref.repository,
              number: scope.ref.number,
              operation,
              principalKind: targetBinding.principalKind,
              executorProfileId: scope.executorProfileId,
              bindingRefId: targetBinding.bindingRefId,
            });
            return undefined;
          }

          audit({
            action: 'authorize',
            outcome: 'allowed',
            reasonCode: 'one_time_grant_minted',
            sessionId: scope.sessionId,
            projectId: scope.projectId,
            taskId: scope.taskId,
            provider: scope.ref.provider,
            repository: scope.ref.repository,
            number: scope.ref.number,
            operation,
            principalKind: targetBinding.principalKind,
            executorProfileId: scope.executorProfileId,
            bindingRefId: targetBinding.bindingRefId,
            grantId: oneTimeGrant.grantId,
          });

          const scopedWriteTransport: Transport = async (request: Request) => {
            const allowlistCtx = {
              provider: grant.provider,
              origin: grant.origin,
              repository: grant.repository,
              number: grant.number,
              operation,
              headSha: grant.headSha,
              githubMergeMethod,
              mergeIdentityMode,
            };
            const classified = classifyAndValidateRequest(request, allowlistCtx);
            const initialBodyJson = request.body !== undefined ? JSON.stringify(request.body) : undefined;
            const snapshotRequest: Request = Object.freeze({
              url: request.url,
              method: request.method,
              redirect: request.redirect,
              cache: request.cache,
              signal: request.signal,
              body: request.body !== undefined ? Object.freeze({ ...request.body }) : undefined,
            });

            if (snapshotRequest.signal.aborted) {
              if (classified.isWriteDispatch) {
                options.grantJournal.markRejectedBeforeDispatch(oneTimeGrant.grantId, 'deadline_aborted_before_dispatch', now());
              }
              throw new ChangeWriteRejected('写入准备超时，已取消发送');
            }

            const preWriteCheck = reverifyLiveBoundarySync('write_dispatch', oneTimeGrant.grantId);
            if (!preWriteCheck.ok) {
              if (classified.isWriteDispatch) {
                options.grantJournal.markRejectedBeforeDispatch(oneTimeGrant.grantId, preWriteCheck.reasonCode, now());
              }
              audit({
                action: 'write_rejected',
                outcome: 'denied',
                reasonCode: preWriteCheck.reasonCode,
                sessionId: scope.sessionId,
                projectId: scope.projectId,
                taskId: scope.taskId,
                provider: grant.provider,
                repository: grant.repository,
                number: grant.number,
                operation,
                principalKind: targetBinding.principalKind,
                executorProfileId: scope.executorProfileId,
                bindingRefId: targetBinding.bindingRefId,
                grantId: oneTimeGrant.grantId,
              });
              throw new ChangeWriteRejected(preWriteCheck.message);
            }

            // Identity-check GET (non-write) validates grant is still active & unexpired without consuming it.
            if (!classified.isWriteDispatch) {
              const currentRecord = options.grantJournal.get(oneTimeGrant.grantId);
              if (
                !currentRecord
                || currentRecord.state !== 'active'
                || currentRecord.brokerEpochId !== brokerEpochId
                || now() > currentRecord.expiresAtMs
              ) {
                throw new ChangeWriteRejected('一次性写入授权已失效，请重新核实');
              }
              const writeContext = {
                sessionId: scope.sessionId,
                projectId: scope.projectId,
                taskId: scope.taskId,
                provider: grant.provider,
                origin: grant.origin,
                repository: grant.repository,
                repositoryId: grant.repositoryId,
                number: grant.number,
                humanId: currentLive.session.humanId,
                executorId: currentLive.effectiveExecutorId,
                executorProfileId: scope.executorProfileId,
                mergeIdentityMode,
                mergePolicyRevision,
                githubMergeMethod,
                baseRef: grant.baseRef,
                baseSha: grant.baseSha,
                headSha: grant.headSha,
                title: grant.title,
                review: grant.review,
                impact: grant.impact,
                independentReview: grant.independentReview,
              };
              return options.executor.execute({
                bindingRefId: targetBinding.bindingRefId,
                bindingRevision: targetBinding.revision,
                operation,
                grantId: oneTimeGrant.grantId,
                context: writeContext,
                request: snapshotRequest,
              });
            }

            // Live independent review check immediately before consuming & dispatching the write.
            const reviewNow = await verifyLiveReview(versionScope, reviewedContentHash, reviewContext);
            if (
              !reviewNow
              || reviewNow.review !== grant.review
              || reviewNow.impact !== grant.impact
              || reviewNow.independentReview !== 'passed'
            ) {
              options.grantJournal.markRejectedBeforeDispatch(oneTimeGrant.grantId, 'review_invalidated_before_write', now());
              audit({
                action: 'write_rejected',
                outcome: 'denied',
                reasonCode: 'review_invalidated_before_write',
                sessionId: scope.sessionId,
                projectId: scope.projectId,
                taskId: scope.taskId,
                provider: grant.provider,
                repository: grant.repository,
                number: grant.number,
                operation,
                principalKind: targetBinding.principalKind,
                executorProfileId: scope.executorProfileId,
                bindingRefId: targetBinding.bindingRefId,
                grantId: oneTimeGrant.grantId,
              });
              throw new ChangeWriteRejected('独立审查已变更或失效，已拒绝写入');
            }

            // Synchronous post-await re-verification BEFORE consuming & dispatching:
            // guards against revocation, drift, or request mutation during await verifyLiveReview().
            const currentBodyJson = request.body !== undefined ? JSON.stringify(request.body) : undefined;
            const requestMutated = request.url !== snapshotRequest.url
              || request.method !== snapshotRequest.method
              || request.redirect !== snapshotRequest.redirect
              || request.cache !== snapshotRequest.cache
              || request.signal !== snapshotRequest.signal
              || currentBodyJson !== initialBodyJson;
            if (requestMutated) {
              options.grantJournal.markRejectedBeforeDispatch(oneTimeGrant.grantId, 'request_mutated_during_verify', now());
              audit({
                action: 'write_rejected',
                outcome: 'denied',
                reasonCode: 'request_mutated_during_verify',
                sessionId: scope.sessionId,
                projectId: scope.projectId,
                taskId: scope.taskId,
                provider: grant.provider,
                repository: grant.repository,
                number: grant.number,
                operation,
                principalKind: targetBinding.principalKind,
                executorProfileId: scope.executorProfileId,
                bindingRefId: targetBinding.bindingRefId,
                grantId: oneTimeGrant.grantId,
              });
              throw new ChangeWriteRejected('写入请求在核验期间被篡改，已拒绝发送');
            }
            classifyAndValidateRequest(snapshotRequest, allowlistCtx);

            if (snapshotRequest.signal.aborted) {
              options.grantJournal.markRejectedBeforeDispatch(oneTimeGrant.grantId, 'deadline_aborted_before_consume', now());
              throw new ChangeWriteRejected('写入准备超时，已取消发送');
            }

            const postWriteCheck = reverifyLiveBoundarySync('write_dispatch', oneTimeGrant.grantId);
            if (!postWriteCheck.ok) {
              options.grantJournal.markRejectedBeforeDispatch(oneTimeGrant.grantId, postWriteCheck.reasonCode, now());
              audit({
                action: 'write_rejected',
                outcome: 'denied',
                reasonCode: postWriteCheck.reasonCode,
                sessionId: scope.sessionId,
                projectId: scope.projectId,
                taskId: scope.taskId,
                provider: grant.provider,
                repository: grant.repository,
                number: grant.number,
                operation,
                principalKind: targetBinding.principalKind,
                executorProfileId: scope.executorProfileId,
                bindingRefId: targetBinding.bindingRefId,
                grantId: oneTimeGrant.grantId,
              });
              throw new ChangeWriteRejected(postWriteCheck.message);
            }

            if (reviewNow.assertVerifiedReviewerLive) {
              try {
                reviewNow.assertVerifiedReviewerLive();
              } catch {
                options.grantJournal.markRejectedBeforeDispatch(oneTimeGrant.grantId, 'verified_reviewer_snapshot_changed', now());
                audit({
                  action: 'write_rejected',
                  outcome: 'denied',
                  reasonCode: 'verified_reviewer_snapshot_changed',
                  sessionId: scope.sessionId,
                  projectId: scope.projectId,
                  taskId: scope.taskId,
                  provider: grant.provider,
                  repository: grant.repository,
                  number: grant.number,
                  operation,
                  principalKind: targetBinding.principalKind,
                  executorProfileId: scope.executorProfileId,
                  bindingRefId: targetBinding.bindingRefId,
                  grantId: oneTimeGrant.grantId,
                });
                throw new ChangeWriteRejected('独立审查者身份或绑定快照已变更，已阻止写入');
              }
            }

            // Atomic one-time consumption BEFORE network dispatch leaves the broker.
            options.grantJournal.beginConsume(oneTimeGrant.grantId, brokerEpochId, now());
            audit({
              action: 'write_dispatch',
              outcome: 'allowed',
              reasonCode: 'one_time_grant_consumed_in_flight',
              sessionId: scope.sessionId,
              projectId: scope.projectId,
              taskId: scope.taskId,
              provider: grant.provider,
              repository: grant.repository,
              number: grant.number,
              operation,
              principalKind: targetBinding.principalKind,
              executorProfileId: scope.executorProfileId,
              bindingRefId: targetBinding.bindingRefId,
              grantId: oneTimeGrant.grantId,
            });

            try {
              const response = await options.executor.execute({
                bindingRefId: targetBinding.bindingRefId,
                bindingRevision: targetBinding.revision,
                operation,
                grantId: oneTimeGrant.grantId,
                context: {
                  sessionId: scope.sessionId,
                  projectId: scope.projectId,
                  taskId: scope.taskId,
                  provider: grant.provider,
                  origin: grant.origin,
                  repository: grant.repository,
                  repositoryId: grant.repositoryId,
                  number: grant.number,
                  humanId: currentLive.session.humanId,
                  humanBindingRefId: currentLive.humanBinding.bindingRefId,
                  humanBindingRevision: currentLive.humanBinding.revision,
                  executorId: currentLive.effectiveExecutorId,
                  executorProfileId: scope.executorProfileId,
                  mergeIdentityMode,
                  mergePolicyRevision,
                  githubMergeMethod,
                  baseRef: grant.baseRef,
                  baseSha: grant.baseSha,
                  headSha: grant.headSha,
                  title: grant.title,
                  review: grant.review,
                  impact: grant.impact,
                  independentReview: grant.independentReview,
                  assertVerifiedReviewerLive: reviewNow.assertVerifiedReviewerLive,
                },
                request: snapshotRequest,
              });
              if (response.redirected === false && (response.status === 200 || response.status === 201)) {
                options.grantJournal.markConfirmed(oneTimeGrant.grantId, now());
                audit({
                  action: 'write_confirmed',
                  outcome: 'allowed',
                  reasonCode: `http_${response.status}`,
                  sessionId: scope.sessionId,
                  projectId: scope.projectId,
                  taskId: scope.taskId,
                  provider: grant.provider,
                  repository: grant.repository,
                  number: grant.number,
                  operation,
                  principalKind: targetBinding.principalKind,
                  executorProfileId: scope.executorProfileId,
                  bindingRefId: targetBinding.bindingRefId,
                  grantId: oneTimeGrant.grantId,
                });
              } else {
                // Non-200/201 or redirected: treat as uncertain in journal so grant can never be replayed.
                options.grantJournal.markUncertain(oneTimeGrant.grantId, `http_${response.status}_or_redirect`, now());
                audit({
                  action: 'write_uncertain',
                  outcome: 'uncertain',
                  reasonCode: `http_${response.status}_or_redirect`,
                  sessionId: scope.sessionId,
                  projectId: scope.projectId,
                  taskId: scope.taskId,
                  provider: grant.provider,
                  repository: grant.repository,
                  number: grant.number,
                  operation,
                  principalKind: targetBinding.principalKind,
                  executorProfileId: scope.executorProfileId,
                  bindingRefId: targetBinding.bindingRefId,
                  grantId: oneTimeGrant.grantId,
                });
              }
              return response;
            } catch (error) {
              if (error instanceof ChangeWriteRejected) {
                options.grantJournal.markRejectedBeforeDispatch(oneTimeGrant.grantId, 'executor_pre_dispatch_rejected', now());
                audit({
                  action: 'write_rejected',
                  outcome: 'denied',
                  reasonCode: 'executor_pre_dispatch_rejected',
                  sessionId: scope.sessionId,
                  projectId: scope.projectId,
                  taskId: scope.taskId,
                  provider: grant.provider,
                  repository: grant.repository,
                  number: grant.number,
                  operation,
                  principalKind: targetBinding.principalKind,
                  executorProfileId: scope.executorProfileId,
                  bindingRefId: targetBinding.bindingRefId,
                  grantId: oneTimeGrant.grantId,
                });
                throw error;
              }
              // Network/timeout/unknown error: mark uncertain durably, NEVER rollback to active, and never leak raw error text.
              options.grantJournal.markUncertain(oneTimeGrant.grantId, 'transport_uncertain_outcome', now());
              audit({
                action: 'write_uncertain',
                outcome: 'uncertain',
                reasonCode: 'transport_uncertain_outcome',
                sessionId: scope.sessionId,
                projectId: scope.projectId,
                taskId: scope.taskId,
                provider: grant.provider,
                repository: grant.repository,
                number: grant.number,
                operation,
                principalKind: targetBinding.principalKind,
                executorProfileId: scope.executorProfileId,
                bindingRefId: targetBinding.bindingRefId,
                grantId: oneTimeGrant.grantId,
              });
              throw new Error('平台结果未确认，请先刷新核实');
            }
          };

          return scopedWriteTransport;
        },
      };

      audit({
        action: 'resolve',
        outcome: 'allowed',
        reasonCode: 'resolved_scoped_binding',
        sessionId: scope.sessionId,
        projectId: scope.projectId,
        taskId: scope.taskId,
        provider: scope.ref.provider,
        repository: scope.ref.repository,
        number: scope.ref.number,
        operation: requiredOp,
        executorProfileId: scope.executorProfileId,
        bindingRefId:
          requiredOp === 'merge' && mergeIdentityMode === 'agent_profile'
            ? executorBinding!.bindingRefId
            : humanBinding.bindingRefId,
      });

      return {
        bindingId,
        humanLogin: session.humanLogin,
        binding,
      };
    },
  };

  function verifyHighRiskOperation(request: HighRiskCheckRequest): { readonly allowed: boolean; readonly reasonCode: string } {
    const iso = checkIsolation('high_risk_check', {
      sessionId: request.sessionId,
      taskId: request.taskId,
      executorProfileId: request.executorProfileId,
    }, request.operation);
    if (!iso.allowed) {
      return { allowed: false, reasonCode: `isolation:${iso.code}` };
    }

    const session = options.stateProvider.getSession(request.sessionId);
    if (!session || !session.active || session.revokedAtMs !== undefined) {
      audit({
        action: 'high_risk_check',
        outcome: 'denied',
        reasonCode: 'inactive_human_session',
        sessionId: request.sessionId,
        taskId: request.taskId,
        executorProfileId: request.executorProfileId,
      });
      return { allowed: false, reasonCode: 'inactive_human_session' };
    }

    const caller = options.callerVerifier.verifyCaller({
      sessionId: request.sessionId,
      taskId: request.taskId,
      operation: 'approve',
      executorProfileId: request.executorProfileId,
    });
    const callerCheck = verifyCallerForOperation(caller, 'approve', {
      sessionId: request.sessionId,
      humanId: session.humanId,
      executorProfileId: request.executorProfileId,
    });
    if (!callerCheck.ok || caller?.highRiskOsAuthVerified !== true) {
      const reasonCode = !callerCheck.ok ? callerCheck.reasonCode : 'high_risk_caller_os_auth_missing';
      audit({
        action: 'high_risk_check',
        outcome: 'denied',
        reasonCode,
        sessionId: request.sessionId,
        taskId: request.taskId,
        executorProfileId: request.executorProfileId,
      });
      return { allowed: false, reasonCode };
    }

    audit({
      action: 'high_risk_check',
      outcome: 'allowed',
      reasonCode: `high_risk_verified:${request.operation}`,
      sessionId: request.sessionId,
      taskId: request.taskId,
      executorProfileId: request.executorProfileId,
    });
    return { allowed: true, reasonCode: `high_risk_verified:${request.operation}` };
  }

  function revokeSession(sessionId: string): number {
    const count = options.grantJournal.revokeByFilter(r => r.sessionId === sessionId, 'session_revoked', now());
    audit({
      action: 'revoke',
      outcome: 'allowed',
      reasonCode: `session_revoked:${count}`,
      sessionId,
    });
    return count;
  }

  function revokeBinding(bindingRefId: string): number {
    const count = options.grantJournal.revokeByFilter(r => r.bindingRefId === bindingRefId, 'binding_revoked', now());
    audit({
      action: 'revoke',
      outcome: 'allowed',
      reasonCode: `binding_revoked:${count}`,
      bindingRefId,
    });
    return count;
  }

  function revokeTask(taskId: string): number {
    const count = options.grantJournal.revokeByFilter(r => r.taskId === taskId, 'task_revoked', now());
    audit({
      action: 'revoke',
      outcome: 'allowed',
      reasonCode: `task_revoked:${count}`,
      taskId,
    });
    return count;
  }

  return {
    brokerEpochId,
    changeBroker,
    verifyHighRiskOperation,
    revokeSession,
    revokeBinding,
    revokeTask,
  };
}
