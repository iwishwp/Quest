import { ChangeWriteRejected } from '../../change-flow/contracts.js';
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
  type IsolationGuard,
  type LiveBrokerStateProvider,
  type LiveSessionRecord,
  type LiveTaskRecord,
  type Scope,
  type Transport,
  type TrustedReviewReport,
} from '../core/index.js';
import type { GitHubUserCredentialService } from '../github-user/index.js';

/**
 * Reserved integration seam for Track C (GitHub App / AgentProfile executor credential service).
 * Human credentials (Track B) are never allowed to fulfill this interface.
 */
export interface GitHubExecutorCredentialProvider {
  getExecutorBinding(input: {
    readonly profileId: string;
    readonly repository: string;
    readonly repositoryId: string;
  }): CredentialBindingRef | undefined;
  authorizePullRequestMerge(input: {
    readonly bindingRefId: string;
    readonly bindingRevision: string;
    readonly grantId: string;
    readonly taskId: string;
    readonly executorProfileId: string;
    readonly executorId: string;
    readonly repository: string;
    readonly repositoryId: string;
    readonly number: number;
    readonly headSha: string;
    readonly githubMergeMethod: GitHubMergeMethod;
  }): Transport | undefined;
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
    verifyIndependentReview(version: Scope): Promise<TrustedReviewReport | undefined>;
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
}

const DISABLED_EXECUTOR_PROVIDER: GitHubExecutorCredentialProvider = {
  getExecutorBinding: () => undefined,
  authorizePullRequestMerge: () => undefined,
};

/**
 * Integrates Track A (CredentialBrokerCore / ChangeBroker) with Track B
 * (GitHubUserCredentialService) and reserves the Track C seam for AgentProfile
 * executor credentials. Defaults to fail-closed when isolation is unverified.
 */
export function createGitHubIntegratedBroker(
  options: GitHubIntegratedBrokerOptions,
): GitHubIntegratedBroker {
  const isolationGuard = options.isolationGuard ?? createDefaultFailClosedIsolationGuard();
  const executorProvider = options.executorProvider ?? DISABLED_EXECUTOR_PROVIDER;

  // Per-grant single-use Track B approve transports so GET /user and POST /reviews
  // share the exact same single-use capability without exposing raw tokens.
  const approveTransports = new Map<string, {
    readonly sessionId: string;
    readonly bindingRefId: string;
    readonly taskId: string;
    readonly transport: Transport;
  }>();

  const stateProvider: LiveBrokerStateProvider = {
    getSession(sessionId) {
      return options.sessionProvider.getSession(sessionId);
    },
    getTask(projectId, taskId) {
      return options.taskProvider.getTask(projectId, taskId);
    },
    getHumanBinding({ sessionId, provider, repository, repositoryId }) {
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
        allowedOperations: ['read', 'approve'],
        revision: `${activeRef.bindingId}:${activeRef.boundAt}`,
        status: 'active',
      };
    },
    getExecutorBinding({ profileId, provider, repository, repositoryId }) {
      if (provider !== 'github') return undefined;
      return executorProvider.getExecutorBinding({ profileId, repository, repositoryId });
    },
    verifyIndependentReview(version) {
      return options.reviewVerifier.verifyIndependentReview(version);
    },
  };

  const core = createCredentialBrokerCore({
    isolationGuard,
    callerVerifier: options.callerVerifier,
    stateProvider,
    grantJournal: options.grantJournal,
    auditSink: options.auditSink,
    brokerEpochId: options.brokerEpochId,
    grantTtlMs: options.grantTtlMs,
    pollMs: options.pollMs,
    writeTimeoutMs: options.writeTimeoutMs,
    now: options.now,
    executor: {
      async execute(input) {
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
            entry = {
              sessionId: ctx.sessionId,
              bindingRefId: input.bindingRefId,
              taskId: ctx.taskId,
              transport: approveTransport,
            };
            approveTransports.set(input.grantId, entry);
          }

          const isWritePost = input.request.method === 'POST';
          try {
            return await entry.transport(input.request);
          } finally {
            if (isWritePost) {
              approveTransports.delete(input.grantId);
            }
          }
        }

        // Merge path: strictly delegated to reserved Track C executor seam, never Track B user credentials.
        if (!input.grantId || !ctx.headSha) {
          throw new ChangeWriteRejected('合入上下文不完整，已拒绝派发');
        }
        const mergeTransport = executorProvider.authorizePullRequestMerge({
          bindingRefId: input.bindingRefId,
          bindingRevision: input.bindingRevision,
          grantId: input.grantId,
          taskId: ctx.taskId,
          executorProfileId: ctx.executorProfileId,
          executorId: ctx.executorId,
          repository: ctx.repository,
          repositoryId: ctx.repositoryId,
          number: ctx.number,
          headSha: ctx.headSha,
          githubMergeMethod: ctx.githubMergeMethod ?? 'squash',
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
        approveTransports.delete(grantId);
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
  };
}
