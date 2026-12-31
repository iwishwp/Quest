import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { createDeviceFlowManager } from './device-flow.js';
import {
  assertIsolationVerified,
  createDefaultDisabledIsolationGuard,
} from './isolation.js';
import { createInMemoryProtectedTokenStore, toPublicBindingRef } from './store.js';
import {
  createGitHubUserTransportClient,
  GITHUB_WEB_ORIGIN,
  validateGitHubRepositoryName,
} from './transport.js';
import type {
  AuditSink,
  CancelDeviceFlowRequest,
  ChangeProviderTransport,
  Clock,
  DeviceFlowStatusView,
  GitHubHttpTransport,
  GitHubRepositoryAccess,
  GitHubUserBindingRef,
  PlatformIsolationGuard,
  PlatformIsolationReport,
  PollDeviceFlowRequest,
  ProtectedPromptChannel,
  ProtectedTokenStore,
  ScopedApprovalRequest,
  ScopedReadRequest,
  ScopedUserMergeRequest,
  StartDeviceFlowRequest,
  StoredGitHubUserTokenRecord,
  TrustedHumanSession,
  TrustedSessionVerifier,
  UnbindRequest,
  UnbindResult,
} from './types.js';
import { GitHubUserCredentialError } from './types.js';

const GITHUB_REVOCATION_HINT =
  '本地绑定与令牌已清除。如需撤销 GitHub 端授权，请在 GitHub Settings → Applications → Authorized GitHub Apps 中手动撤销对应 Quest App。';

export interface GitHubUserCredentialServiceConfig {
  readonly appClientId: string;
  readonly isolationGuard?: PlatformIsolationGuard;
  readonly sessionVerifier: TrustedSessionVerifier;
  readonly promptChannel: ProtectedPromptChannel;
  readonly httpTransport: GitHubHttpTransport;
  readonly tokenStore?: ProtectedTokenStore;
  /**
   * Optional async liveness hook invoked after upstream HTTP awaits and before
   * committing a token binding or expanding authorized repositories.
   */
  readonly verifyLiveSessionBeforeCommit?: (
    sessionId: string,
    initiatorId: string,
  ) => Promise<boolean>;
  readonly clock?: Clock;
  readonly audit?: AuditSink;
  readonly timeoutMs?: number;
}

export interface GitHubUserCredentialService {
  getIsolationStatus(): PlatformIsolationReport;
  startAuthorization(request: StartDeviceFlowRequest): Promise<DeviceFlowStatusView>;
  pollAuthorization(request: PollDeviceFlowRequest): Promise<DeviceFlowStatusView>;
  cancelAuthorization(request: CancelDeviceFlowRequest): Promise<DeviceFlowStatusView>;
  getFlowStatus(flowId: string, sessionId: string, initiatorId: string): DeviceFlowStatusView | undefined;
  startReauthentication(request: {
    readonly bindingId: string;
    readonly sessionId: string;
    readonly initiatorId: string;
    readonly repository?: string;
  }): Promise<DeviceFlowStatusView>;
  getBindingRef(bindingId: string, sessionId: string, initiatorId: string): GitHubUserBindingRef | undefined;
  listBindingRefs(sessionId: string, initiatorId: string): GitHubUserBindingRef[];
  verifyRepositoryAccess(request: {
    readonly bindingId: string;
    readonly sessionId: string;
    readonly initiatorId: string;
    readonly repository: string;
  }): Promise<GitHubRepositoryAccess>;
  unbind(request: UnbindRequest): Promise<UnbindResult>;
  createScopedReadTransport(request: ScopedReadRequest): ChangeProviderTransport;
  authorizePullRequestApproval(request: ScopedApprovalRequest): ChangeProviderTransport | undefined;
  authorizePullRequestUserMerge(request: ScopedUserMergeRequest): ChangeProviderTransport | undefined;
}

export function createGitHubUserCredentialService(
  config: GitHubUserCredentialServiceConfig,
): GitHubUserCredentialService {
  const clock: Clock = config.clock ?? (() => Date.now());
  const isolationGuard = config.isolationGuard ?? createDefaultDisabledIsolationGuard();
  const tokenStore = config.tokenStore ?? createInMemoryProtectedTokenStore();
  const transport = createGitHubUserTransportClient(config.httpTransport, {
    timeoutMs: config.timeoutMs,
  });
  const repoVerifySeq = new Map<string, number>();

  function repoVerifyKey(bindingId: string, canonicalRepo: string): string {
    return `${bindingId}\0${canonicalRepo.toLowerCase()}`;
  }

  function nextRepoVerifySeq(bindingId: string, canonicalRepo: string): number {
    const key = repoVerifyKey(bindingId, canonicalRepo);
    const next = (repoVerifySeq.get(key) ?? 0) + 1;
    repoVerifySeq.set(key, next);
    return next;
  }

  function isLatestRepoVerifySeq(bindingId: string, canonicalRepo: string, seq: number): boolean {
    return repoVerifySeq.get(repoVerifyKey(bindingId, canonicalRepo)) === seq;
  }

  function clearBindingRepoVerifySeq(bindingId: string): void {
    const prefix = `${bindingId}\0`;
    for (const key of repoVerifySeq.keys()) {
      if (key.startsWith(prefix)) {
        repoVerifySeq.delete(key);
      }
    }
  }

  function emitAudit(event: Parameters<AuditSink>[0]): void {
    try {
      config.audit?.(event);
    } catch {
      // Never allow audit sink errors to disrupt security checks or leak secrets.
    }
  }

  function verifyLiveHumanSession(sessionId: string, initiatorId: string): TrustedHumanSession {
    const session = config.sessionVerifier.verifyHumanSession(sessionId, initiatorId);
    if (
      !session ||
      session.principalType !== 'human' ||
      session.sessionId !== sessionId ||
      session.initiatorId !== initiatorId ||
      (session.expiresAt !== undefined && clock() >= session.expiresAt)
    ) {
      throw new GitHubUserCredentialError('untrusted_session', '当前会话未通过可信人类身份核验');
    }
    return session;
  }

  function requireOwnedActiveBinding(
    bindingId: string,
    sessionId: string,
    initiatorId: string,
  ): StoredGitHubUserTokenRecord {
    const record = tokenStore.get(bindingId);
    if (!record || record.sessionId !== sessionId || record.initiatorId !== initiatorId) {
      throw new GitHubUserCredentialError('binding_not_found', '未找到属于当前会话的 GitHub 用户绑定');
    }
    if (record.status === 'unbound') {
      throw new GitHubUserCredentialError('binding_unbound', '该 GitHub 用户绑定已解绑');
    }
    if (record.status === 'reauth_required') {
      throw new GitHubUserCredentialError('reauth_required', record.reauthReason ?? 'GitHub 用户授权需要重新认证');
    }
    if (record.expiresAt !== undefined && clock() >= record.expiresAt) {
      tokenStore.markReauthRequired(bindingId, 'GitHub 用户访问令牌已过期，请重新认证');
      emitAudit({
        at: clock(),
        action: 'binding.reauth_required',
        outcome: 'denied',
        sessionId,
        initiatorId,
        bindingId,
        reasonCode: 'token_expired',
      });
      throw new GitHubUserCredentialError('reauth_required', 'GitHub 用户访问令牌已过期，请重新认证');
    }
    return record;
  }

  function isRepositoryAuthorized(record: StoredGitHubUserTokenRecord, repository: string): boolean {
    const normalized = repository.toLowerCase();
    return record.authorizedRepositories.some((repo) => repo.toLowerCase() === normalized);
  }

  function handleAuthRejected(bindingId: string, sessionId: string, initiatorId: string, status: number): void {
    if (status === 401) {
      tokenStore.markReauthRequired(bindingId, 'GitHub 拒绝了当前用户令牌，请重新认证');
      emitAudit({
        at: clock(),
        action: 'binding.reauth_required',
        outcome: 'denied',
        sessionId,
        initiatorId,
        bindingId,
        reasonCode: 'platform_401',
      });
    }
  }

  const deviceFlow = createDeviceFlowManager({
    appClientId: config.appClientId,
    isolationGuard,
    sessionVerifier: config.sessionVerifier,
    promptChannel: config.promptChannel,
    transport,
    tokenStore,
    verifyLiveSessionBeforeCommit: config.verifyLiveSessionBeforeCommit,
    clock,
    audit: config.audit,
  });

  return {
    getIsolationStatus(): PlatformIsolationReport {
      return isolationGuard.evaluate();
    },

    startAuthorization(request: StartDeviceFlowRequest): Promise<DeviceFlowStatusView> {
      return deviceFlow.start(request);
    },

    pollAuthorization(request: PollDeviceFlowRequest): Promise<DeviceFlowStatusView> {
      return deviceFlow.poll(request);
    },

    cancelAuthorization(request: CancelDeviceFlowRequest): Promise<DeviceFlowStatusView> {
      return deviceFlow.cancel(request);
    },

    getFlowStatus(flowId: string, sessionId: string, initiatorId: string): DeviceFlowStatusView | undefined {
      return deviceFlow.getStatus(flowId, sessionId, initiatorId);
    },

    startReauthentication({ bindingId, sessionId, initiatorId, repository }) {
      return deviceFlow.start({
        sessionId,
        initiatorId,
        reauthBindingId: bindingId,
        repository,
      });
    },

    getBindingRef(bindingId: string, sessionId: string, initiatorId: string): GitHubUserBindingRef | undefined {
      assertIsolationVerified(isolationGuard);
      verifyLiveHumanSession(sessionId, initiatorId);
      const record = tokenStore.get(bindingId);
      if (!record || record.sessionId !== sessionId || record.initiatorId !== initiatorId) {
        return undefined;
      }
      return toPublicBindingRef(record);
    },

    listBindingRefs(sessionId: string, initiatorId: string): GitHubUserBindingRef[] {
      assertIsolationVerified(isolationGuard);
      verifyLiveHumanSession(sessionId, initiatorId);
      return tokenStore.listRefs().filter(
        (ref) => ref.sessionId === sessionId && ref.initiatorId === initiatorId,
      );
    },

    async verifyRepositoryAccess({ bindingId, sessionId, initiatorId, repository }): Promise<GitHubRepositoryAccess> {
      assertIsolationVerified(isolationGuard);
      verifyLiveHumanSession(sessionId, initiatorId);
      const { canonical } = validateGitHubRepositoryName(repository);
      const record = requireOwnedActiveBinding(bindingId, sessionId, initiatorId);
      const seq = nextRepoVerifySeq(bindingId, canonical);

      try {
        const access = await transport.fetchRepositoryAccess(record.accessToken, canonical);

        // Re-verify isolation, live session, OS desktop liveness, active binding, and per-(binding, repo) sequence before committing.
        assertIsolationVerified(isolationGuard);
        verifyLiveHumanSession(sessionId, initiatorId);
        if (config.verifyLiveSessionBeforeCommit) {
          let live = false;
          try {
            live = await config.verifyLiveSessionBeforeCommit(sessionId, initiatorId);
          } catch {
            live = false;
          }
          if (!live) {
            throw new GitHubUserCredentialError(
              'untrusted_session',
              '桌面会话或隔离边界已失效，已拒绝写入仓库授权',
            );
          }
        }
        assertIsolationVerified(isolationGuard);
        verifyLiveHumanSession(sessionId, initiatorId);
        requireOwnedActiveBinding(bindingId, sessionId, initiatorId);
        if (!isLatestRepoVerifySeq(bindingId, canonical, seq)) {
          throw new GitHubUserCredentialError(
            'stale_repository_verification',
            '仓库权限复核结果已过期，请以最新复核结果为准',
          );
        }

        if (access.canApprove) {
          tokenStore.addAuthorizedRepository(bindingId, access.repository);
        } else {
          tokenStore.removeAuthorizedRepository(bindingId, canonical);
        }
        emitAudit({
          at: clock(),
          action: 'repository.verify',
          outcome: access.canApprove ? 'allowed' : 'denied',
          sessionId,
          initiatorId,
          bindingId,
          repository: access.repository,
          reasonCode: access.canApprove ? undefined : 'repository_permission_insufficient',
        });
        return access;
      } catch (error) {
        if (error instanceof GitHubUserCredentialError) {
          if (error.code === 'reauth_required') {
            const current = tokenStore.get(bindingId);
            if (current && current.sessionId === sessionId && current.initiatorId === initiatorId) {
              tokenStore.markReauthRequired(bindingId, error.message);
            }
          } else if (
            (error.code === 'repository_access_denied' || error.code === 'repository_mismatch') &&
            isLatestRepoVerifySeq(bindingId, canonical, seq)
          ) {
            const current = tokenStore.get(bindingId);
            if (current && current.sessionId === sessionId && current.initiatorId === initiatorId) {
              tokenStore.removeAuthorizedRepository(bindingId, canonical);
            }
          }
        }
        emitAudit({
          at: clock(),
          action: 'repository.verify',
          outcome: 'denied',
          sessionId,
          initiatorId,
          bindingId,
          repository: canonical,
          reasonCode: error instanceof GitHubUserCredentialError ? error.code : 'repository_verification_failed',
        });
        throw error;
      }
    },

    async unbind({ bindingId, sessionId, initiatorId }: UnbindRequest): Promise<UnbindResult> {
      assertIsolationVerified(isolationGuard);
      verifyLiveHumanSession(sessionId, initiatorId);
      const record = tokenStore.get(bindingId);
      if (!record || record.sessionId !== sessionId || record.initiatorId !== initiatorId) {
        emitAudit({
          at: clock(),
          action: 'binding.unbind',
          outcome: 'denied',
          sessionId,
          initiatorId,
          bindingId,
          reasonCode: 'binding_not_found',
        });
        throw new GitHubUserCredentialError('binding_not_found', '未找到属于当前会话的 GitHub 用户绑定');
      }

      clearBindingRepoVerifySeq(bindingId);
      await deviceFlow.cancelSessionFlows(sessionId, '用户绑定已解绑，进行中的授权流程已取消');
      const deleted = tokenStore.delete(bindingId);
      emitAudit({
        at: clock(),
        action: 'binding.unbind',
        outcome: 'allowed',
        sessionId,
        initiatorId,
        bindingId,
      });
      return {
        unbound: deleted,
        bindingId,
        githubRevocationHint: GITHUB_REVOCATION_HINT,
      };
    },

    createScopedReadTransport({ bindingId, sessionId, initiatorId, repository, number }: ScopedReadRequest): ChangeProviderTransport {
      assertIsolationVerified(isolationGuard);
      verifyLiveHumanSession(sessionId, initiatorId);
      const { canonical } = validateGitHubRepositoryName(repository);
      if (!Number.isSafeInteger(number) || number <= 0) {
        throw new GitHubUserCredentialError('invalid_pull_number', '无效的 PR 编号');
      }
      const initial = requireOwnedActiveBinding(bindingId, sessionId, initiatorId);
      if (!isRepositoryAuthorized(initial, canonical)) {
        emitAudit({
          at: clock(),
          action: 'read.authorize',
          outcome: 'denied',
          sessionId,
          initiatorId,
          bindingId,
          repository: canonical,
          pullNumber: number,
          reasonCode: 'repository_not_authorized',
        });
        throw new GitHubUserCredentialError('repository_not_authorized', '目标仓库尚未完成权限核验');
      }

      emitAudit({
        at: clock(),
        action: 'read.authorize',
        outcome: 'allowed',
        sessionId,
        initiatorId,
        bindingId,
        repository: canonical,
        pullNumber: number,
      });

      return transport.createScopedReadTransport({
        repository: canonical,
        pullNumber: number,
        getAccessToken: () => {
          assertIsolationVerified(isolationGuard);
          verifyLiveHumanSession(sessionId, initiatorId);
          const live = requireOwnedActiveBinding(bindingId, sessionId, initiatorId);
          if (!isRepositoryAuthorized(live, canonical)) {
            throw new GitHubUserCredentialError('repository_not_authorized', '目标仓库权限已失效');
          }
          return live.accessToken;
        },
        onAuthRejected: (status) => handleAuthRejected(bindingId, sessionId, initiatorId, status),
      });
    },

    authorizePullRequestApproval({ bindingId, sessionId, initiatorId, grant }: ScopedApprovalRequest): ChangeProviderTransport | undefined {
      if (!isolationGuard.evaluate().verified) {
        emitAudit({
          at: clock(),
          action: 'approval.authorize',
          outcome: 'denied',
          sessionId,
          initiatorId,
          bindingId,
          repository: grant.repository,
          pullNumber: grant.number,
          reasonCode: 'isolation_disabled',
        });
        return undefined;
      }

      // Hard boundary: user credentials can ONLY approve PRs, never merge on behalf of an executor.
      if (grant.operation !== 'approve') {
        emitAudit({
          at: clock(),
          action: 'approval.authorize',
          outcome: 'denied',
          sessionId,
          initiatorId,
          bindingId,
          repository: grant.repository,
          pullNumber: grant.number,
          reasonCode: 'merge_forbidden_for_user_credential',
        });
        return undefined;
      }

      let record: StoredGitHubUserTokenRecord;
      try {
        verifyLiveHumanSession(sessionId, initiatorId);
        record = requireOwnedActiveBinding(bindingId, sessionId, initiatorId);
      } catch (error) {
        emitAudit({
          at: clock(),
          action: 'approval.authorize',
          outcome: 'denied',
          sessionId,
          initiatorId,
          bindingId,
          repository: grant.repository,
          pullNumber: grant.number,
          reasonCode: error instanceof GitHubUserCredentialError ? error.code : 'authorization_denied',
        });
        return undefined;
      }

      let canonicalRepo: string;
      try {
        canonicalRepo = validateGitHubRepositoryName(grant.repository).canonical;
      } catch {
        return undefined;
      }

      if (
        grant.provider !== 'github' ||
        grant.origin !== GITHUB_WEB_ORIGIN ||
        grant.humanId !== record.humanId ||
        grant.independentReview !== 'passed' ||
        !grant.review.trim() ||
        !grant.impact.trim() ||
        !isRepositoryAuthorized(record, canonicalRepo)
      ) {
        emitAudit({
          at: clock(),
          action: 'approval.authorize',
          outcome: 'denied',
          sessionId,
          initiatorId,
          bindingId,
          repository: canonicalRepo,
          pullNumber: grant.number,
          reasonCode: 'approval_scope_mismatch',
        });
        return undefined;
      }

      emitAudit({
        at: clock(),
        action: 'approval.authorize',
        outcome: 'allowed',
        sessionId,
        initiatorId,
        bindingId,
        repository: canonicalRepo,
        pullNumber: grant.number,
      });

      let consumed = false;
      const getLiveTokenForWrite = (): string => {
        try {
          assertIsolationVerified(isolationGuard);
          verifyLiveHumanSession(sessionId, initiatorId);
          const live = requireOwnedActiveBinding(bindingId, sessionId, initiatorId);
          if (live.humanId !== grant.humanId || !isRepositoryAuthorized(live, canonicalRepo)) {
            throw new ChangeWriteRejected('用户绑定或仓库权限已变更');
          }
          return live.accessToken;
        } catch (error) {
          if (error instanceof ChangeWriteRejected) throw error;
          throw new ChangeWriteRejected('用户会话或凭据授权已失效，请重新认证');
        }
      };

      return transport.createScopedApproveTransport({
        repository: canonicalRepo,
        pullNumber: grant.number,
        expectedHeadSha: grant.headSha,
        getReadToken: getLiveTokenForWrite,
        consumeApproveToken: () => {
          if (consumed) {
            throw new ChangeWriteRejected('一次性 PR 批准授权已被消费');
          }
          const token = getLiveTokenForWrite();
          consumed = true;
          emitAudit({
            at: clock(),
            action: 'approval.execute',
            outcome: 'allowed',
            sessionId,
            initiatorId,
            bindingId,
            repository: canonicalRepo,
            pullNumber: grant.number,
          });
          return token;
        },
        onAuthRejected: (status) => handleAuthRejected(bindingId, sessionId, initiatorId, status),
      });
    },

    authorizePullRequestUserMerge({
      bindingId,
      sessionId,
      initiatorId,
      policyMode,
      explicitHumanApproveAndMerge,
      grant,
      assertSessionLive,
      verifyBeforeSend,
    }: ScopedUserMergeRequest): ChangeProviderTransport | undefined {
      if (!isolationGuard.evaluate().verified) {
        emitAudit({
          at: clock(),
          action: 'user_merge.authorize',
          outcome: 'denied',
          sessionId,
          initiatorId,
          bindingId,
          repository: grant.repository,
          pullNumber: grant.number,
          reasonCode: 'isolation_disabled',
        });
        return undefined;
      }

      if (policyMode !== 'human' || explicitHumanApproveAndMerge !== true || grant.operation !== 'merge') {
        emitAudit({
          at: clock(),
          action: 'user_merge.authorize',
          outcome: 'denied',
          sessionId,
          initiatorId,
          bindingId,
          repository: grant.repository,
          pullNumber: grant.number,
          reasonCode: policyMode !== 'human'
            ? 'policy_not_human_merge'
            : !explicitHumanApproveAndMerge
              ? 'explicit_approve_and_merge_required'
              : 'invalid_operation',
        });
        return undefined;
      }

      let record: StoredGitHubUserTokenRecord;
      try {
        verifyLiveHumanSession(sessionId, initiatorId);
        record = requireOwnedActiveBinding(bindingId, sessionId, initiatorId);
      } catch (error) {
        emitAudit({
          at: clock(),
          action: 'user_merge.authorize',
          outcome: 'denied',
          sessionId,
          initiatorId,
          bindingId,
          repository: grant.repository,
          pullNumber: grant.number,
          reasonCode: error instanceof GitHubUserCredentialError ? error.code : 'authorization_denied',
        });
        return undefined;
      }

      let canonicalRepo: string;
      try {
        canonicalRepo = validateGitHubRepositoryName(grant.repository).canonical;
      } catch {
        return undefined;
      }

      if (
        grant.provider !== 'github'
        || grant.origin !== GITHUB_WEB_ORIGIN
        || grant.humanId !== record.humanId
        || grant.independentReview !== 'passed'
        || !grant.review.trim()
        || !grant.impact.trim()
        || !isRepositoryAuthorized(record, canonicalRepo)
      ) {
        emitAudit({
          at: clock(),
          action: 'user_merge.authorize',
          outcome: 'denied',
          sessionId,
          initiatorId,
          bindingId,
          repository: canonicalRepo,
          pullNumber: grant.number,
          reasonCode: 'user_merge_scope_mismatch',
        });
        return undefined;
      }

      emitAudit({
        at: clock(),
        action: 'user_merge.authorize',
        outcome: 'allowed',
        sessionId,
        initiatorId,
        bindingId,
        repository: canonicalRepo,
        pullNumber: grant.number,
      });

      let consumed = false;
      const getLiveTokenForUserMerge = (): string => {
        try {
          assertIsolationVerified(isolationGuard);
          verifyLiveHumanSession(sessionId, initiatorId);
          const live = requireOwnedActiveBinding(bindingId, sessionId, initiatorId);
          if (live.humanId !== grant.humanId || !isRepositoryAuthorized(live, canonicalRepo)) {
            throw new ChangeWriteRejected('用户绑定或仓库权限已变更');
          }
          return live.accessToken;
        } catch (error) {
          if (error instanceof ChangeWriteRejected) throw error;
          throw new ChangeWriteRejected('用户会话或凭据授权已失效，请重新认证');
        }
      };

      return transport.createScopedUserMergeTransport({
        repository: canonicalRepo,
        pullNumber: grant.number,
        expectedHeadSha: grant.headSha,
        expectedMergeMethod: grant.githubMergeMethod,
        getReadToken: getLiveTokenForUserMerge,
        assertSessionLive,
        verifyBeforeSend,
        consumeMergeToken: () => {
          if (consumed) {
            throw new ChangeWriteRejected('一次性本人合入授权已被消费');
          }
          const token = getLiveTokenForUserMerge();
          consumed = true;
          emitAudit({
            at: clock(),
            action: 'user_merge.execute',
            outcome: 'allowed',
            sessionId,
            initiatorId,
            bindingId,
            repository: canonicalRepo,
            pullNumber: grant.number,
          });
          return token;
        },
        onAuthRejected: (status) => handleAuthRejected(bindingId, sessionId, initiatorId, status),
      });
    },
  };
}
