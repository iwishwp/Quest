import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { github } from '../../change-providers/github.js';
import {
  createCredentialBrokerCore,
  createDefaultFailClosedIsolationGuard,
  type AuditSink,
  type CallerAttestationVerifier,
  type ChangeBroker,
  type CredentialBrokerCore,
  type CredentialBindingRef,
  type GitHubMergeMethod,
  type GrantJournal,
  type IndependentReviewVerificationContext,
  type IsolationGuard,
  type LiveBrokerStateProvider,
  type LiveSessionRecord,
  type LiveTaskRecord,
  type Scope,
  type Transport,
  type TrustedReviewReport,
} from '../core/index.js';
import type { GitHubUserCredentialService } from '../github-user/index.js';

export interface GitHubExecutorMergeAuthorizationInput {
  readonly bindingRefId: string;
  readonly bindingRevision: string;
  readonly grantId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly humanId: string;
  readonly executorProfileId: string;
  readonly executorId: string;
  readonly repository: string;
  readonly repositoryId: string;
  readonly number: number;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly githubMergeMethod: GitHubMergeMethod;
  readonly title: string;
  readonly review: string;
  readonly impact: string;
  readonly independentReview: 'passed';
  readonly assertSessionLive: () => void;
  readonly verifyBeforeSend?: () => Promise<void>;
}

/**
 * Integration seam for Track C (GitHub App / AgentProfile executor credential service).
 * Human credentials (Track B) are never allowed to fulfill this interface.
 */
export interface GitHubExecutorCredentialProvider {
  getExecutorBinding(input: {
    readonly profileId: string;
    readonly repository: string;
    readonly repositoryId: string;
  }): CredentialBindingRef | undefined;
  authorizePullRequestMerge(input: GitHubExecutorMergeAuthorizationInput): Transport | undefined;
}

export interface GitHubIntegratedBrokerOptions {
  readonly githubUserService: GitHubUserCredentialService;
  readonly resolveHumanInitiatorId: (sessionId: string) => string | undefined;
  readonly isolationGuard?: IsolationGuard;
  readonly callerVerifier: CallerAttestationVerifier;
  readonly sessionProvider: {
    getSession(sessionId: string): LiveSessionRecord | undefined;
  };
  readonly taskProvider: {
    getTask(projectId: string, taskId: string): LiveTaskRecord | undefined;
  };
  readonly reviewVerifier: {
    verifyIndependentReview(
      version: Scope,
      context?: IndependentReviewVerificationContext,
    ): Promise<TrustedReviewReport | undefined>;
    assertReviewerBindingLive?(
      context: IndependentReviewVerificationContext,
      repository: string,
      repositoryId: string,
    ): void;
  };
  readonly executorProvider?: GitHubExecutorCredentialProvider;
  readonly grantJournal: GrantJournal;
  readonly auditSink?: AuditSink;
  readonly brokerEpochId?: string;
  readonly grantTtlMs?: number;
  readonly pollMs?: number;
  readonly writeTimeoutMs?: number;
  readonly now?: () => number;
}

export interface GitHubIntegratedBroker {
  readonly core: CredentialBrokerCore;
  readonly changeBroker: ChangeBroker;
  revokeSession(sessionId: string): number;
  revokeBinding(bindingRefId: string): number;
  revokeTask(taskId: string): number;
  pruneApproveCache(): number;
  getPendingApproveCacheSize(): number;
  dispose(): void;
}

const DEFAULT_GRANT_TTL_MS = 30_000;

const DISABLED_EXECUTOR_PROVIDER: GitHubExecutorCredentialProvider = {
  getExecutorBinding: () => undefined,
  authorizePullRequestMerge: () => undefined,
};

/**
 * Integrates Track A (CredentialBrokerCore / ChangeBroker) with Track B
 * (GitHubUserCredentialService) and Track C (GitHubExecutorCredentialProvider /
 * GitHubAppsCredentialService). Defaults to fail-closed when isolation is unverified.
 */
export function createGitHubIntegratedBroker(
  options: GitHubIntegratedBrokerOptions,
): GitHubIntegratedBroker {
  const isolationGuard = options.isolationGuard ?? createDefaultFailClosedIsolationGuard();
  const executorProvider = options.executorProvider ?? DISABLED_EXECUTOR_PROVIDER;
  const grantTtlMs = options.grantTtlMs ?? DEFAULT_GRANT_TTL_MS;
  const now = options.now ?? (() => Date.now());

  // Per-grant single-use Track B approve transports so GET /user (identify) and POST /reviews
  // share the exact same single-use capability without exposing raw tokens.
  // Entries are bounded by grant TTL + unref'd timer + grantJournal state pruning so an
  // identify call without a subsequent POST never retains temporary approval capabilities.
  const approveTransports = new Map<string, {
    readonly sessionId: string;
    readonly bindingRefId: string;
    readonly taskId: string;
    readonly expiresAtMs: number;
    readonly timer?: ReturnType<typeof setTimeout>;
    readonly transport: Transport;
  }>();

  // Per-grant single-use Track B user-merge transports (human-merge policy only) so
  // GET /user (identify) and PUT /merge share the exact same single-use capability.
  const userMergeTransports = new Map<string, {
    readonly sessionId: string;
    readonly bindingRefId: string;
    readonly taskId: string;
    readonly expiresAtMs: number;
    readonly timer?: ReturnType<typeof setTimeout>;
    readonly transport: Transport;
  }>();

  function deleteApproveTransport(grantId: string): boolean {
    const entry = approveTransports.get(grantId);
    if (!entry) return false;
    if (entry.timer) clearTimeout(entry.timer);
    approveTransports.delete(grantId);
    return true;
  }

  function deleteUserMergeTransport(grantId: string): boolean {
    const entry = userMergeTransports.get(grantId);
    if (!entry) return false;
    if (entry.timer) clearTimeout(entry.timer);
    userMergeTransports.delete(grantId);
    return true;
  }

  function pruneApproveCache(): number {
    const currentMs = now();
    let pruned = 0;
    for (const [grantId, entry] of approveTransports.entries()) {
      const record = options.grantJournal.get(grantId);
      if (currentMs > entry.expiresAtMs || !record || record.state !== 'active') {
        if (deleteApproveTransport(grantId)) pruned += 1;
      }
    }
    for (const [grantId, entry] of userMergeTransports.entries()) {
      const record = options.grantJournal.get(grantId);
      if (currentMs > entry.expiresAtMs || !record || record.state !== 'active') {
        if (deleteUserMergeTransport(grantId)) pruned += 1;
      }
    }
    return pruned;
  }

  const stateProvider: LiveBrokerStateProvider = {
    getSession(sessionId) {
      return options.sessionProvider.getSession(sessionId);
    },
    getTask(projectId, taskId) {
      return options.taskProvider.getTask(projectId, taskId);
    },
    getHumanBinding({ sessionId, provider, repository, repositoryId }) {
      pruneApproveCache();
      if (provider !== 'github') return undefined;
      const initiatorId = options.resolveHumanInitiatorId(sessionId);
      if (!initiatorId) return undefined;

      let refs;
      try {
        refs = options.githubUserService.listBindingRefs(sessionId, initiatorId);
      } catch {
        return undefined;
      }

      const normalizedRepo = repository.toLowerCase();
      const activeRef = refs.find(
        ref =>
          ref.status === 'active'
          && ref.sessionId === sessionId
          && ref.initiatorId === initiatorId
          && ref.authorizedRepositories.some(repo => repo.toLowerCase() === normalizedRepo),
      );
      if (!activeRef) return undefined;

      return {
        bindingRefId: activeRef.bindingId,
        provider: 'github',
        origin: 'https://github.com',
        principalKind: 'human',
        principalId: activeRef.humanId,
        principalLogin: activeRef.humanLogin,
        repository,
        repositoryId,
        // User-merge is strictly gated by task mergeIdentityMode === 'human' AND
        // explicit humanMergeAuthorizedHeadSha in broker core + githubUserService.
        allowedOperations: ['read', 'approve', 'merge'],
        revision: `${activeRef.bindingId}:${activeRef.boundAt}`,
        status: 'active',
      };
    },
    getExecutorBinding({ profileId, provider, repository, repositoryId }) {
      if (provider !== 'github') return undefined;
      return executorProvider.getExecutorBinding({ profileId, repository, repositoryId });
    },
    verifyIndependentReview(version, context) {
      return options.reviewVerifier.verifyIndependentReview(version, context);
    },
  };

  const core = createCredentialBrokerCore({
    isolationGuard,
    callerVerifier: options.callerVerifier,
    stateProvider,
    grantJournal: options.grantJournal,
    auditSink: options.auditSink,
    brokerEpochId: options.brokerEpochId,
    grantTtlMs,
    pollMs: options.pollMs,
    writeTimeoutMs: options.writeTimeoutMs,
    now,
    executor: {
      async execute(input) {
        pruneApproveCache();
        const ctx = input.context;
        if (!ctx || ctx.provider !== 'github') {
          if (input.operation !== 'read') {
            throw new ChangeWriteRejected('缺少受控执行上下文');
          }
          throw new Error('缺少受控执行上下文');
        }

        if (input.operation === 'read') {
          const initiatorId = options.resolveHumanInitiatorId(ctx.sessionId);
          if (!initiatorId) {
            throw new Error('缺少可信人类会话');
          }
          const readTransport = options.githubUserService.createScopedReadTransport({
            bindingId: input.bindingRefId,
            sessionId: ctx.sessionId,
            initiatorId,
            repository: ctx.repository,
            number: ctx.number,
          });
          return readTransport(input.request);
        }

        if (input.operation === 'approve') {
          if (
            !input.grantId
            || !ctx.baseRef
            || !ctx.baseSha
            || !ctx.headSha
            || !ctx.title
            || !ctx.review
            || !ctx.impact
            || ctx.independentReview !== 'passed'
          ) {
            throw new ChangeWriteRejected('审批上下文不完整，已拒绝派发');
          }

          const initiatorId = options.resolveHumanInitiatorId(ctx.sessionId);
          if (!initiatorId) {
            throw new ChangeWriteRejected('缺少可信人类会话');
          }

          let entry = approveTransports.get(input.grantId);
          if (!entry) {
            const approveTransport = options.githubUserService.authorizePullRequestApproval({
              bindingId: input.bindingRefId,
              sessionId: ctx.sessionId,
              initiatorId,
              grant: {
                provider: 'github',
                origin: 'https://github.com',
                repository: ctx.repository,
                repositoryId: ctx.repositoryId,
                number: ctx.number,
                baseRef: ctx.baseRef,
                baseSha: ctx.baseSha,
                headSha: ctx.headSha,
                githubMergeMethod: ctx.githubMergeMethod,
                title: ctx.title,
                review: ctx.review,
                impact: ctx.impact,
                independentReview: 'passed',
                operation: 'approve',
                humanId: ctx.humanId,
              },
            });
            if (!approveTransport) {
              throw new ChangeWriteRejected('GitHub 用户凭据服务拒绝签发审批能力');
            }
            const grantRecord = options.grantJournal.get(input.grantId);
            const expiresAtMs = grantRecord?.expiresAtMs ?? (now() + grantTtlMs);
            const remainingMs = Math.max(1, expiresAtMs - now());
            const timer = setTimeout(() => {
              deleteApproveTransport(input.grantId!);
            }, remainingMs);
            timer.unref?.();
            entry = {
              sessionId: ctx.sessionId,
              bindingRefId: input.bindingRefId,
              taskId: ctx.taskId,
              expiresAtMs,
              timer,
              transport: approveTransport,
            };
            approveTransports.set(input.grantId, entry);
          }

          const isWritePost = input.request.method === 'POST';
          if (isWritePost) {
            options.grantJournal.assertInFlightNotRevokedOrExpired(input.grantId, core.brokerEpochId, now());
            const verifyReviewerSnapshot = ctx.assertVerifiedReviewerLive ?? (
              options.reviewVerifier.assertReviewerBindingLive
                ? () => options.reviewVerifier.assertReviewerBindingLive!(
                  {
                    sessionId: ctx.sessionId,
                    projectId: ctx.projectId,
                    taskId: ctx.taskId,
                    executorProfileId: ctx.executorProfileId,
                    executorId: ctx.executorId,
                    humanId: ctx.humanId,
                  },
                  ctx.repository,
                  ctx.repositoryId,
                )
                : undefined
            );
            if (verifyReviewerSnapshot) {
              try {
                verifyReviewerSnapshot();
              } catch {
                deleteApproveTransport(input.grantId);
                throw new ChangeWriteRejected('独立审查者绑定或任务配置已变更，已阻止批准');
              }
            }
          }
          try {
            const response = await entry.transport(input.request);
            // If identify (GET /user) itself failed (non-200/redirected), release immediately.
            if (!isWritePost && (response.redirected || response.status !== 200)) {
              deleteApproveTransport(input.grantId);
            }
            return response;
          } catch (error) {
            // Release cached capability on any identify or write error so nothing lingers.
            deleteApproveTransport(input.grantId);
            throw error;
          } finally {
            if (isWritePost) {
              deleteApproveTransport(input.grantId);
            }
          }
        }

        // Merge path: strictly routed by project/task mergeIdentityMode.
        // Never fall back between human credentials and Bot credentials.
        if (
          !input.grantId
          || !ctx.baseRef
          || !ctx.baseSha
          || !ctx.headSha
          || !ctx.title
          || !ctx.review
          || !ctx.impact
          || ctx.independentReview !== 'passed'
        ) {
          throw new ChangeWriteRejected('合入上下文不完整，已拒绝派发');
        }

        const mergeMode = ctx.mergeIdentityMode ?? 'agent_profile';

        // Per-merge-invocation immutable reviewer verification closure (never globally shared).
        let verifiedReviewerCheck: (() => void) | undefined = ctx.assertVerifiedReviewerLive;

        // Live pre-send assertion invoked immediately before dispatching PUT /merge.
        const assertSessionLive = () => {
          options.grantJournal.assertInFlightNotRevokedOrExpired(input.grantId!, core.brokerEpochId, now());
          const iso = isolationGuard.verify();
          if (!iso.allowed) {
            throw new Error('isolation_revoked');
          }
          const liveSession = options.sessionProvider.getSession(ctx.sessionId);
          if (!liveSession || !liveSession.active || liveSession.revokedAtMs !== undefined || liveSession.humanId !== ctx.humanId) {
            throw new Error('session_revoked');
          }
          const liveTask = options.taskProvider.getTask(ctx.projectId, ctx.taskId);
          const liveTaskMergeMode = liveTask?.mergeIdentityMode ?? 'agent_profile';
          const liveTaskPolicyRevision = liveTask?.mergePolicyRevision ?? 0;
          if (
            !liveTask
            || !liveTask.active
            || liveTask.repository !== ctx.repository
            || liveTask.repositoryId !== ctx.repositoryId
            || liveTask.pinnedExecutorProfileId !== ctx.executorProfileId
            || liveTaskMergeMode !== mergeMode
            || liveTaskPolicyRevision !== (ctx.mergePolicyRevision ?? 0)
            || liveTask.humanDecisionRevoked === true
            || liveTask.humanDecisionApprovedHeadSha !== ctx.headSha
            || (mergeMode === 'human' && liveTask.humanMergeAuthorizedHeadSha !== ctx.headSha)
          ) {
            throw new Error('task_or_decision_revoked');
          }
          const liveHumanBinding = stateProvider.getHumanBinding({
            sessionId: ctx.sessionId,
            provider: 'github',
            repository: ctx.repository,
            repositoryId: ctx.repositoryId,
          });
          if (
            !liveHumanBinding
            || liveHumanBinding.status !== 'active'
            || liveHumanBinding.principalId !== ctx.humanId
            || (ctx.humanBindingRefId !== undefined && liveHumanBinding.bindingRefId !== ctx.humanBindingRefId)
            || (ctx.humanBindingRevision !== undefined && liveHumanBinding.revision !== ctx.humanBindingRevision)
          ) {
            throw new Error('human_binding_revoked');
          }
          if (mergeMode === 'human') {
            if (liveHumanBinding.bindingRefId !== input.bindingRefId || liveHumanBinding.revision !== input.bindingRevision) {
              throw new Error('human_merge_binding_revoked');
            }
          } else {
            const liveExecutorBinding = executorProvider.getExecutorBinding({
              profileId: ctx.executorProfileId,
              repository: ctx.repository,
              repositoryId: ctx.repositoryId,
            });
            if (
              !liveExecutorBinding
              || liveExecutorBinding.status !== 'active'
              || liveExecutorBinding.bindingRefId !== input.bindingRefId
              || liveExecutorBinding.revision !== input.bindingRevision
              || liveExecutorBinding.principalId !== ctx.executorId
            ) {
              throw new Error('executor_binding_revoked');
            }
          }
          const caller = options.callerVerifier.verifyCaller({
            sessionId: ctx.sessionId,
            taskId: ctx.taskId,
            operation: 'merge',
            executorProfileId: ctx.executorProfileId,
            mergeIdentityMode: mergeMode,
          });
          if (
            !caller
            || (caller.source !== 'kernel-peer-cred' && caller.source !== 'trusted-host-channel')
            || caller.actorKind !== 'daemon-executor'
            || caller.executorProfileId !== ctx.executorProfileId
          ) {
            throw new Error('caller_attestation_revoked');
          }
          if (verifiedReviewerCheck) {
            verifiedReviewerCheck();
          } else {
            options.reviewVerifier.assertReviewerBindingLive?.(
              {
                sessionId: ctx.sessionId,
                projectId: ctx.projectId,
                taskId: ctx.taskId,
                executorProfileId: ctx.executorProfileId,
                executorId: ctx.executorId,
                humanId: ctx.humanId,
              },
              ctx.repository,
              ctx.repositoryId,
            );
          }
        };

        // Re-verify live platform facts (approval, checks, mergeable, version, title) and live
        // independent review (including active reviewer binding) BEFORE dispatching PUT /merge.
        const verifyBeforeSend = async () => {
          const initiatorId = options.resolveHumanInitiatorId(ctx.sessionId);
          if (!initiatorId) {
            throw new ChangeWriteRejected('缺少可信人类会话，已阻止合入');
          }
          const liveHumanBinding = stateProvider.getHumanBinding({
            sessionId: ctx.sessionId,
            provider: 'github',
            repository: ctx.repository,
            repositoryId: ctx.repositoryId,
          });
          if (!liveHumanBinding || liveHumanBinding.status !== 'active') {
            throw new ChangeWriteRejected('人类凭据绑定已失效，已阻止合入');
          }
          const controlledRead = options.githubUserService.createScopedReadTransport({
            bindingId: liveHumanBinding.bindingRefId,
            sessionId: ctx.sessionId,
            initiatorId,
            repository: ctx.repository,
            number: ctx.number,
          });
          const reader = github({
            provider: 'github',
            repository: ctx.repository,
            number: ctx.number,
            repositoryId: ctx.repositoryId,
            githubMergeMethod: ctx.githubMergeMethod ?? 'squash',
            mergeIdentityMode: mergeMode,
            humanId: ctx.humanId,
            executorId: ctx.executorId,
            executorProfileId: ctx.executorProfileId,
            read: controlledRead,
            authorize: async () => undefined,
            review: async () => undefined,
          });
          const latestFacts = await reader.inspect();
          if (
            latestFacts.merged
            || latestFacts.title !== ctx.title
            || latestFacts.baseRef !== ctx.baseRef
            || latestFacts.baseSha !== ctx.baseSha
            || latestFacts.headSha !== ctx.headSha
            || !latestFacts.approvedBy
            || latestFacts.checks !== 'passed'
            || !latestFacts.mergeable
          ) {
            throw new ChangeWriteRejected('发包前平台事实、本人审批、检查或可合入状态已变化，已阻止合入');
          }

          const latestReview = await options.reviewVerifier.verifyIndependentReview(
            {
              provider: 'github',
              origin: 'https://github.com',
              repository: ctx.repository,
              repositoryId: ctx.repositoryId,
              number: ctx.number,
              baseRef: ctx.baseRef!,
              baseSha: ctx.baseSha!,
              headSha: ctx.headSha!,
            },
            {
              sessionId: ctx.sessionId,
              projectId: ctx.projectId,
              taskId: ctx.taskId,
              executorProfileId: ctx.executorProfileId,
              executorId: ctx.executorId,
              humanId: ctx.humanId,
            },
          );
          if (
            !latestReview
            || latestReview.independentReview !== 'passed'
            || latestReview.review !== ctx.review
            || latestReview.impact !== ctx.impact
          ) {
            throw new ChangeWriteRejected('发包前独立审查绑定或结论已失效，已阻止合入');
          }
          if (latestReview.assertVerifiedReviewerLive) {
            verifiedReviewerCheck = latestReview.assertVerifiedReviewerLive;
          }
        };

        if (mergeMode === 'human') {
          const initiatorId = options.resolveHumanInitiatorId(ctx.sessionId);
          if (!initiatorId) {
            throw new ChangeWriteRejected('缺少可信人类会话');
          }
          let entry = userMergeTransports.get(input.grantId);
          if (!entry) {
            const userMergeTransport = options.githubUserService.authorizePullRequestUserMerge({
              bindingId: input.bindingRefId,
              sessionId: ctx.sessionId,
              initiatorId,
              policyMode: 'human',
              explicitHumanApproveAndMerge: true,
              grant: {
                provider: 'github',
                origin: 'https://github.com',
                repository: ctx.repository,
                repositoryId: ctx.repositoryId,
                number: ctx.number,
                baseRef: ctx.baseRef,
                baseSha: ctx.baseSha,
                headSha: ctx.headSha,
                githubMergeMethod: ctx.githubMergeMethod ?? 'squash',
                title: ctx.title,
                review: ctx.review,
                impact: ctx.impact,
                independentReview: 'passed',
                operation: 'merge',
                humanId: ctx.humanId,
              },
              assertSessionLive,
              verifyBeforeSend,
            });
            if (!userMergeTransport) {
              throw new ChangeWriteRejected('GitHub 用户凭据服务拒绝签发本人合入能力');
            }
            const grantRecord = options.grantJournal.get(input.grantId);
            const expiresAtMs = grantRecord?.expiresAtMs ?? (now() + grantTtlMs);
            const remainingMs = Math.max(1, expiresAtMs - now());
            const timer = setTimeout(() => {
              deleteUserMergeTransport(input.grantId!);
            }, remainingMs);
            timer.unref?.();
            entry = {
              sessionId: ctx.sessionId,
              bindingRefId: input.bindingRefId,
              taskId: ctx.taskId,
              expiresAtMs,
              timer,
              transport: userMergeTransport,
            };
            userMergeTransports.set(input.grantId, entry);
          }
          const isWritePut = input.request.method === 'PUT';
          try {
            const response = await entry.transport(input.request);
            if (!isWritePut && (response.redirected || response.status !== 200)) {
              deleteUserMergeTransport(input.grantId);
            }
            return response;
          } catch (error) {
            deleteUserMergeTransport(input.grantId);
            throw error;
          } finally {
            if (isWritePut) {
              deleteUserMergeTransport(input.grantId);
            }
          }
        }

        const mergeTransport = executorProvider.authorizePullRequestMerge({
          bindingRefId: input.bindingRefId,
          bindingRevision: input.bindingRevision,
          grantId: input.grantId,
          sessionId: ctx.sessionId,
          projectId: ctx.projectId,
          taskId: ctx.taskId,
          humanId: ctx.humanId,
          executorProfileId: ctx.executorProfileId,
          executorId: ctx.executorId,
          repository: ctx.repository,
          repositoryId: ctx.repositoryId,
          number: ctx.number,
          baseRef: ctx.baseRef,
          baseSha: ctx.baseSha,
          headSha: ctx.headSha,
          githubMergeMethod: ctx.githubMergeMethod ?? 'squash',
          title: ctx.title,
          review: ctx.review,
          impact: ctx.impact,
          independentReview: 'passed',
          assertSessionLive,
          verifyBeforeSend,
        });
        if (!mergeTransport) {
          throw new ChangeWriteRejected('执行者凭据服务未接入或拒绝签发合入能力');
        }
        return mergeTransport(input.request);
      },
    },
  });

  function purgeApproveTransports(predicate: (entry: { sessionId: string; bindingRefId: string; taskId: string }) => boolean): void {
    for (const [grantId, entry] of approveTransports.entries()) {
      if (predicate(entry)) {
        deleteApproveTransport(grantId);
      }
    }
    for (const [grantId, entry] of userMergeTransports.entries()) {
      if (predicate(entry)) {
        deleteUserMergeTransport(grantId);
      }
    }
  }

  return {
    core,
    changeBroker: core.changeBroker,
    revokeSession(sessionId: string): number {
      purgeApproveTransports(entry => entry.sessionId === sessionId);
      return core.revokeSession(sessionId);
    },
    revokeBinding(bindingRefId: string): number {
      purgeApproveTransports(entry => entry.bindingRefId === bindingRefId);
      return core.revokeBinding(bindingRefId);
    },
    revokeTask(taskId: string): number {
      purgeApproveTransports(entry => entry.taskId === taskId);
      return core.revokeTask(taskId);
    },
    pruneApproveCache,
    getPendingApproveCacheSize(): number {
      return approveTransports.size;
    },
    dispose(): void {
      for (const grantId of Array.from(approveTransports.keys())) {
        deleteApproveTransport(grantId);
      }
      for (const grantId of Array.from(userMergeTransports.keys())) {
        deleteUserMergeTransport(grantId);
      }
    },
  };
}
