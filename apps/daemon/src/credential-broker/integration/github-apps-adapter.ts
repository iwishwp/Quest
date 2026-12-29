import type {
  CredentialBindingRef,
  GitHubMergeMethod,
  IndependentReviewVerificationContext,
  Scope,
  Transport,
  TrustedReviewReport,
} from '../core/index.js';
import {
  INDEPENDENT_REVIEW_CHECK_NAME,
  type GitHubAppsCredentialService,
  type ReviewerCheckPublishResult,
} from '../github-apps/index.js';
import type {
  GitHubExecutorCredentialProvider,
  GitHubExecutorMergeAuthorizationInput,
} from './github-broker.js';

export interface GitHubAppsAdapterOptions {
  readonly appsService: GitHubAppsCredentialService;
  readonly githubMergeMethod?: GitHubMergeMethod;
  readonly resolveReviewerProfileId: (input: {
    readonly projectId: string;
    readonly taskId: string;
  }) => string | undefined;
}

export interface ControlledReviewPublishInput {
  readonly sessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly version: Scope;
  readonly conclusion: 'success' | 'failure';
  readonly reviewSummary: string;
  readonly impactSummary: string;
  readonly assertSessionLive: () => void;
}

export interface GitHubAppsBrokerAdapter {
  readonly executorProvider: GitHubExecutorCredentialProvider;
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
  publishIndependentReview(input: ControlledReviewPublishInput): Promise<ReviewerCheckPublishResult>;
}

function parseBindingVersion(revision: string): number | undefined {
  const match = /^v([1-9]\d*):/.exec(revision);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Adapts Track C's GitHubAppsCredentialService to Track A's CredentialBrokerCore:
 * - Gongshu (executor) binding lookup & scoped one-time merge authorization with
 *   full pinned semantics and live pre-send revocation checks.
 * - Mingjian (reviewer) independent review verification & controlled check-run publishing.
 */
export function createGitHubAppsBrokerAdapter(
  options: GitHubAppsAdapterOptions,
): GitHubAppsBrokerAdapter {
  const defaultMergeMethod = options.githubMergeMethod ?? 'squash';

  const executorProvider: GitHubExecutorCredentialProvider = {
    getExecutorBinding({ profileId, repository, repositoryId }): CredentialBindingRef | undefined {
      const binding = options.appsService.getActiveBindingByProfile(profileId);
      if (!binding || binding.status !== 'active' || binding.role !== 'executor') {
        return undefined;
      }
      const repoMatch = binding.repositories.find(
        repo => repo.fullName === repository && repo.nodeId === repositoryId,
      );
      if (!repoMatch) return undefined;

      return {
        bindingRefId: binding.bindingId,
        provider: 'github',
        origin: 'https://github.com',
        principalKind: 'agent_profile',
        profileId: binding.profileId,
        principalId: binding.botNodeId,
        principalLogin: binding.botLogin,
        repository: repoMatch.fullName,
        repositoryId: repoMatch.nodeId,
        allowedOperations: ['read', 'merge'],
        githubMergeMethod: defaultMergeMethod,
        revision: `v${binding.version}:${binding.publicKeyFingerprint}`,
        status: 'active',
      };
    },

    authorizePullRequestMerge(input: GitHubExecutorMergeAuthorizationInput): Transport | undefined {
      const bindingVersion = parseBindingVersion(input.bindingRevision);
      try {
        return options.appsService.createExecutorMergeTransport({
          provider: 'github',
          origin: 'https://github.com',
          repository: input.repository,
          repositoryId: input.repositoryId,
          number: input.number,
          baseRef: input.baseRef,
          baseSha: input.baseSha,
          headSha: input.headSha,
          sessionId: input.sessionId,
          taskId: input.taskId,
          bindingId: input.bindingRefId,
          bindingVersion,
          humanId: input.humanId,
          executorId: input.executorId,
          executorProfileId: input.executorProfileId,
          githubMergeMethod: input.githubMergeMethod,
          title: input.title,
          review: input.review,
          impact: input.impact,
          independentReview: 'passed',
          assertSessionLive: input.assertSessionLive,
          verifyBeforeSend: input.verifyBeforeSend,
        });
      } catch {
        return undefined;
      }
    },
  };

  const reviewVerifier = {
    async verifyIndependentReview(
      version: Scope,
      context?: IndependentReviewVerificationContext,
    ): Promise<TrustedReviewReport | undefined> {
      if (!context || version.provider !== 'github' || version.origin !== 'https://github.com') {
        return undefined;
      }
      const reviewerProfileId = options.resolveReviewerProfileId({
        projectId: context.projectId,
        taskId: context.taskId,
      });
      if (!reviewerProfileId) return undefined;

      const reviewerBinding = options.appsService.getActiveBindingByProfile(reviewerProfileId);
      if (!reviewerBinding || reviewerBinding.status !== 'active' || reviewerBinding.role !== 'reviewer') {
        return undefined;
      }
      const pinnedBindingId = reviewerBinding.bindingId;
      const pinnedVersion = reviewerBinding.version;
      const pinnedFingerprint = reviewerBinding.publicKeyFingerprint;

      const assertReviewerLive = () => {
        const currentReviewerProfileId = options.resolveReviewerProfileId({
          projectId: context.projectId,
          taskId: context.taskId,
        });
        if (currentReviewerProfileId !== reviewerProfileId) {
          throw new Error('reviewer_profile_changed');
        }
        const live = options.appsService.getActiveBindingByProfile(reviewerProfileId);
        const repoStillOk = live?.repositories.some(
          repo => repo.fullName === version.repository && repo.nodeId === version.repositoryId,
        );
        if (
          !live
          || live.status !== 'active'
          || live.role !== 'reviewer'
          || live.bindingId !== pinnedBindingId
          || live.version !== pinnedVersion
          || live.publicKeyFingerprint !== pinnedFingerprint
          || !repoStillOk
        ) {
          throw new Error('reviewer_binding_changed');
        }
      };

      try {
        const result = await options.appsService.verifyIndependentReview({
          version,
          taskId: context.taskId,
          executorProfileId: context.executorProfileId,
          executorId: context.executorId,
          humanId: context.humanId,
          reviewerProfileId,
          reviewerBindingId: pinnedBindingId,
          checkName: INDEPENDENT_REVIEW_CHECK_NAME,
          assertReviewerLive,
        });
        if (!result) return undefined;
        assertReviewerLive();
        return {
          provider: result.provider,
          origin: result.origin,
          repository: result.repository,
          repositoryId: result.repositoryId,
          number: result.number,
          baseRef: result.baseRef,
          baseSha: result.baseSha,
          headSha: result.headSha,
          independentReview: result.independentReview,
          review: result.review,
          impact: result.impact,
        };
      } catch {
        return undefined;
      }
    },

    assertReviewerBindingLive(
      context: IndependentReviewVerificationContext,
      repository: string,
      repositoryId: string,
    ): void {
      const reviewerProfileId = options.resolveReviewerProfileId({
        projectId: context.projectId,
        taskId: context.taskId,
      });
      if (!reviewerProfileId || reviewerProfileId === context.executorProfileId) {
        throw new Error('reviewer_profile_invalid');
      }
      const live = options.appsService.getActiveBindingByProfile(reviewerProfileId);
      const repoStillOk = live?.repositories.some(
        repo => repo.fullName === repository && repo.nodeId === repositoryId,
      );
      if (
        !live
        || live.status !== 'active'
        || live.role !== 'reviewer'
        || live.botNodeId === context.executorId
        || live.botNodeId === context.humanId
        || !repoStillOk
      ) {
        throw new Error('reviewer_binding_inactive');
      }
    },
  };

  async function publishIndependentReview(
    input: ControlledReviewPublishInput,
  ): Promise<ReviewerCheckPublishResult> {
    const reviewerProfileId = options.resolveReviewerProfileId({
      projectId: input.projectId,
      taskId: input.taskId,
    });
    if (!reviewerProfileId) {
      throw new Error('未为当前任务配置独立审查者 Profile');
    }
    const reviewerBinding = options.appsService.getActiveBindingByProfile(reviewerProfileId);
    if (!reviewerBinding || reviewerBinding.status !== 'active' || reviewerBinding.role !== 'reviewer') {
      throw new Error('独立审查者 GitHub App 绑定未启用');
    }
    const pinnedBindingId = reviewerBinding.bindingId;
    const pinnedVersion = reviewerBinding.version;
    const pinnedFingerprint = reviewerBinding.publicKeyFingerprint;

    return options.appsService.publishReviewerCheckRun({
      sessionId: input.sessionId,
      taskId: input.taskId,
      reviewerProfileId,
      reviewerBindingId: pinnedBindingId,
      executorProfileId: input.executorProfileId,
      version: input.version,
      name: INDEPENDENT_REVIEW_CHECK_NAME,
      conclusion: input.conclusion,
      reviewSummary: input.reviewSummary,
      impactSummary: input.impactSummary,
      assertSessionLive: () => {
        input.assertSessionLive();
        const currentReviewerProfileId = options.resolveReviewerProfileId({
          projectId: input.projectId,
          taskId: input.taskId,
        });
        if (currentReviewerProfileId !== reviewerProfileId) {
          throw new Error('reviewer_profile_changed_during_publish');
        }
        const live = options.appsService.getActiveBindingByProfile(reviewerProfileId);
        if (
          !live
          || live.status !== 'active'
          || live.role !== 'reviewer'
          || live.bindingId !== pinnedBindingId
          || live.version !== pinnedVersion
          || live.publicKeyFingerprint !== pinnedFingerprint
        ) {
          throw new Error('reviewer_binding_changed_during_publish');
        }
      },
    });
  }

  return {
    executorProvider,
    reviewVerifier,
    publishIndependentReview,
  };
}
