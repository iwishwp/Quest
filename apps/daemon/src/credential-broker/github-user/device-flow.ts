import { randomBytes } from 'node:crypto';
import { assertIsolationVerified } from './isolation.js';
import { toPublicBindingRef } from './store.js';
import { validateGitHubRepositoryName } from './transport.js';
import type { GitHubUserTransportClient } from './transport.js';
import type {
  AuditSink,
  CancelDeviceFlowRequest,
  Clock,
  DeviceFlowState,
  DeviceFlowStatusView,
  GitHubUserBindingRef,
  PlatformIsolationGuard,
  PollDeviceFlowRequest,
  ProtectedPromptChannel,
  ProtectedTokenStore,
  StartDeviceFlowRequest,
  StoredGitHubUserTokenRecord,
  TrustedHumanSession,
  TrustedSessionVerifier,
} from './types.js';
import { GitHubUserCredentialError } from './types.js';

interface InternalDeviceFlow {
  readonly flowId: string;
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly startEpoch: number;
  readonly purpose: 'bind' | 'reauth';
  readonly targetBindingId?: string;
  readonly expectedLogin?: string;
  readonly expectedHumanId?: string;
  readonly repository?: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  deviceCode: string;
  intervalSeconds: number;
  nextPollAt: number;
  state: DeviceFlowState;
  inFlight: boolean;
  reason?: string;
  bindingRef?: GitHubUserBindingRef;
}

export interface DeviceFlowManagerConfig {
  readonly appClientId: string;
  readonly isolationGuard: PlatformIsolationGuard;
  readonly sessionVerifier: TrustedSessionVerifier;
  readonly promptChannel: ProtectedPromptChannel;
  readonly transport: GitHubUserTransportClient;
  readonly tokenStore: ProtectedTokenStore;
  /**
   * Optional async liveness hook invoked after upstream HTTP awaits and before
   * committing a token binding (e.g. re-checking stable Linux desktop subject
   * and logind session state).
   */
  readonly verifyLiveSessionBeforeCommit?: (
    sessionId: string,
    initiatorId: string,
  ) => Promise<boolean>;
  readonly clock?: Clock;
  readonly audit?: AuditSink;
}

export interface DeviceFlowManager {
  start(request: StartDeviceFlowRequest): Promise<DeviceFlowStatusView>;
  poll(request: PollDeviceFlowRequest): Promise<DeviceFlowStatusView>;
  cancel(request: CancelDeviceFlowRequest): Promise<DeviceFlowStatusView>;
  getStatus(flowId: string, sessionId: string, initiatorId: string): DeviceFlowStatusView | undefined;
  cancelSessionFlows(sessionId: string, reason: string): Promise<number>;
}

function toStatusView(flow: InternalDeviceFlow): DeviceFlowStatusView {
  return Object.freeze({
    flowId: flow.flowId,
    sessionId: flow.sessionId,
    initiatorId: flow.initiatorId,
    state: flow.state,
    purpose: flow.purpose,
    userCode: flow.userCode,
    verificationUri: flow.verificationUri,
    createdAt: flow.createdAt,
    expiresAt: flow.expiresAt,
    intervalSeconds: flow.intervalSeconds,
    nextPollAt: flow.state === 'pending' ? flow.nextPollAt : undefined,
    reason: flow.reason,
    bindingRef: flow.bindingRef,
  });
}

export function createDeviceFlowManager(config: DeviceFlowManagerConfig): DeviceFlowManager {
  const clock: Clock = config.clock ?? (() => Date.now());
  const flows = new Map<string, InternalDeviceFlow>();
  const sessionRevocationEpoch = new Map<string, number>();

  function getSessionEpoch(sessionId: string): number {
    return sessionRevocationEpoch.get(sessionId) ?? 0;
  }

  function bumpSessionEpoch(sessionId: string): number {
    const next = getSessionEpoch(sessionId) + 1;
    sessionRevocationEpoch.set(sessionId, next);
    return next;
  }

  function emitAudit(event: Parameters<AuditSink>[0]): void {
    try {
      config.audit?.(event);
    } catch {
      // Audit sink failures must not leak secrets or crash state transitions.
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

  async function notifyPromptUpdate(flow: InternalDeviceFlow): Promise<void> {
    try {
      await config.promptChannel.update({
        flowId: flow.flowId,
        sessionId: flow.sessionId,
        initiatorId: flow.initiatorId,
        state: flow.state,
        nextPollAt: flow.state === 'pending' ? flow.nextPollAt : undefined,
        intervalSeconds: flow.intervalSeconds,
        reason: flow.reason,
        bindingRef: flow.bindingRef,
      });
    } catch {
      // Prompt channel update failure should not leave deviceCode uncleared.
    }
  }

  async function finalizeFlow(
    flow: InternalDeviceFlow,
    state: Exclude<DeviceFlowState, 'pending'>,
    reason?: string,
    bindingRef?: GitHubUserBindingRef,
  ): Promise<DeviceFlowStatusView> {
    // Terminal states are immutable: never let a late failure or race overwrite an existing terminal state.
    if (flow.state !== 'pending') {
      return toStatusView(flow);
    }
    flow.state = state;
    flow.deviceCode = '';
    flow.reason = reason;
    flow.bindingRef = bindingRef;
    await notifyPromptUpdate(flow);
    return toStatusView(flow);
  }

  function isReauthTargetStillValid(flow: InternalDeviceFlow): boolean {
    if (!flow.targetBindingId) return true;
    const target = config.tokenStore.get(flow.targetBindingId);
    return Boolean(
      target &&
      target.sessionId === flow.sessionId &&
      target.initiatorId === flow.initiatorId &&
      (!flow.expectedHumanId || target.humanId === flow.expectedHumanId),
    );
  }

  // Re-checks terminal state, isolation, session epoch, live human session,
  // flow deadline, and reauth target across every async boundary.
  async function checkLivePollGuards(
    flow: InternalDeviceFlow,
    auditAction: 'device_flow.poll' | 'device_flow.complete',
  ): Promise<DeviceFlowStatusView | undefined> {
    if (flow.state !== 'pending') {
      return toStatusView(flow);
    }
    if (!config.isolationGuard.evaluate().verified) {
      emitAudit({
        at: clock(),
        action: auditAction,
        outcome: 'denied',
        sessionId: flow.sessionId,
        initiatorId: flow.initiatorId,
        flowId: flow.flowId,
        reasonCode: 'isolation_disabled',
      });
      return finalizeFlow(flow, 'failed', '隔离边界已失效，授权结果已丢弃');
    }
    if (getSessionEpoch(flow.sessionId) !== flow.startEpoch) {
      emitAudit({
        at: clock(),
        action: auditAction,
        outcome: 'denied',
        sessionId: flow.sessionId,
        initiatorId: flow.initiatorId,
        flowId: flow.flowId,
        reasonCode: 'session_unbound',
      });
      return finalizeFlow(flow, 'cancelled', '原绑定已解绑，授权结果已丢弃');
    }
    try {
      verifyLiveHumanSession(flow.sessionId, flow.initiatorId);
    } catch {
      emitAudit({
        at: clock(),
        action: auditAction,
        outcome: 'denied',
        sessionId: flow.sessionId,
        initiatorId: flow.initiatorId,
        flowId: flow.flowId,
        reasonCode: 'session_revoked',
      });
      return finalizeFlow(flow, 'cancelled', '原人类会话已失效，授权结果已丢弃');
    }
    if (config.verifyLiveSessionBeforeCommit) {
      let live = false;
      try {
        live = await config.verifyLiveSessionBeforeCommit(flow.sessionId, flow.initiatorId);
      } catch {
        live = false;
      }
      if (flow.state !== 'pending') {
        return toStatusView(flow);
      }
      if (!live) {
        emitAudit({
          at: clock(),
          action: auditAction,
          outcome: 'denied',
          sessionId: flow.sessionId,
          initiatorId: flow.initiatorId,
          flowId: flow.flowId,
          reasonCode: 'session_revoked',
        });
        return finalizeFlow(flow, 'cancelled', '桌面会话或隔离边界已失效，授权结果已丢弃');
      }
    }
    if (clock() >= flow.expiresAt) {
      emitAudit({
        at: clock(),
        action: auditAction,
        outcome: 'denied',
        sessionId: flow.sessionId,
        initiatorId: flow.initiatorId,
        flowId: flow.flowId,
        reasonCode: 'expired_token',
      });
      return finalizeFlow(flow, 'expired', '设备授权码已过期，请重新发起授权');
    }
    if (!isReauthTargetStillValid(flow)) {
      emitAudit({
        at: clock(),
        action: auditAction,
        outcome: 'denied',
        sessionId: flow.sessionId,
        initiatorId: flow.initiatorId,
        flowId: flow.flowId,
        bindingId: flow.targetBindingId,
        reasonCode: 'reauth_target_consumed',
      });
      return finalizeFlow(flow, 'cancelled', '重认证目标绑定已失效或已被替换，授权结果已丢弃');
    }
    return undefined;
  }

  async function cancelSiblingReauthFlows(targetBindingId: string, winningFlowId: string): Promise<void> {
    for (const other of flows.values()) {
      if (other.flowId !== winningFlowId && other.targetBindingId === targetBindingId && other.state === 'pending') {
        await finalizeFlow(other, 'cancelled', '目标绑定已由另一重认证流程完成替换');
      }
    }
  }

  return {
    async start(request: StartDeviceFlowRequest): Promise<DeviceFlowStatusView> {
      assertIsolationVerified(config.isolationGuard);
      const now = clock();
      try {
        verifyLiveHumanSession(request.sessionId, request.initiatorId);
      } catch (error) {
        emitAudit({
          at: now,
          action: 'device_flow.start',
          outcome: 'denied',
          sessionId: request.sessionId,
          initiatorId: request.initiatorId,
          reasonCode: 'untrusted_session',
        });
        throw error;
      }

      const startEpoch = getSessionEpoch(request.sessionId);
      let expectedHumanId = request.expectedAccount?.humanId?.trim() || undefined;
      const expectedLogin = request.expectedAccount?.login?.trim() || undefined;
      let purpose: 'bind' | 'reauth' = 'bind';
      let targetBindingId: string | undefined;

      if (request.reauthBindingId) {
        const existing = config.tokenStore.get(request.reauthBindingId);
        if (
          !existing ||
          existing.sessionId !== request.sessionId ||
          existing.initiatorId !== request.initiatorId
        ) {
          emitAudit({
            at: now,
            action: 'device_flow.start',
            outcome: 'denied',
            sessionId: request.sessionId,
            initiatorId: request.initiatorId,
            bindingId: request.reauthBindingId,
            reasonCode: 'reauth_binding_mismatch',
          });
          throw new GitHubUserCredentialError('reauth_binding_mismatch', '重认证目标绑定不存在或不属于当前会话');
        }
        if (expectedHumanId && expectedHumanId !== existing.humanId) {
          throw new GitHubUserCredentialError('account_mismatch', '重认证预期账号与已绑定账号不一致');
        }
        expectedHumanId = existing.humanId;
        purpose = 'reauth';
        targetBindingId = existing.bindingId;
      }

      let canonicalRepo: string | undefined;
      if (request.repository !== undefined) {
        canonicalRepo = validateGitHubRepositoryName(request.repository).canonical;
      }

      const grant = await config.transport.requestDeviceCode(config.appClientId);

      // Re-verify isolation, session, unbind epoch, and reauth target after awaiting requestDeviceCode.
      assertIsolationVerified(config.isolationGuard);
      verifyLiveHumanSession(request.sessionId, request.initiatorId);
      if (getSessionEpoch(request.sessionId) !== startEpoch) {
        emitAudit({
          at: clock(),
          action: 'device_flow.start',
          outcome: 'denied',
          sessionId: request.sessionId,
          initiatorId: request.initiatorId,
          bindingId: targetBindingId,
          reasonCode: 'session_unbound',
        });
        throw new GitHubUserCredentialError('flow_cancelled_by_unbind', '会话绑定已解绑，本次授权已取消');
      }
      if (targetBindingId) {
        const stillThere = config.tokenStore.get(targetBindingId);
        if (
          !stillThere ||
          stillThere.sessionId !== request.sessionId ||
          stillThere.initiatorId !== request.initiatorId ||
          stillThere.humanId !== expectedHumanId
        ) {
          emitAudit({
            at: clock(),
            action: 'device_flow.start',
            outcome: 'denied',
            sessionId: request.sessionId,
            initiatorId: request.initiatorId,
            bindingId: targetBindingId,
            reasonCode: 'reauth_target_consumed',
          });
          throw new GitHubUserCredentialError('reauth_binding_mismatch', '重认证目标绑定已失效或已解绑');
        }
      }

      const startedAt = clock();
      const flowId = `ghu_flow_${randomBytes(16).toString('hex')}`;
      const flow: InternalDeviceFlow = {
        flowId,
        sessionId: request.sessionId,
        initiatorId: request.initiatorId,
        startEpoch,
        purpose,
        targetBindingId,
        expectedLogin,
        expectedHumanId,
        repository: canonicalRepo,
        userCode: grant.userCode,
        verificationUri: grant.verificationUri,
        createdAt: startedAt,
        expiresAt: startedAt + grant.expiresInSeconds * 1000,
        deviceCode: grant.deviceCode,
        intervalSeconds: grant.intervalSeconds,
        nextPollAt: startedAt + grant.intervalSeconds * 1000,
        state: 'pending',
        inFlight: false,
      };
      flows.set(flowId, flow);

      try {
        await config.promptChannel.open({
          flowId: flow.flowId,
          sessionId: flow.sessionId,
          initiatorId: flow.initiatorId,
          userCode: flow.userCode,
          verificationUri: flow.verificationUri,
          expiresAt: flow.expiresAt,
          intervalSeconds: flow.intervalSeconds,
          expectedLogin: flow.expectedLogin,
          expectedHumanId: flow.expectedHumanId,
          purpose: flow.purpose,
          targetBindingId: flow.targetBindingId,
        });
      } catch {
        if (flow.state === 'pending') {
          flow.state = 'failed';
          flow.deviceCode = '';
          flow.reason = '受保护提示通道不可用，已中止设备授权';
        }
        emitAudit({
          at: clock(),
          action: 'device_flow.start',
          outcome: 'failed',
          sessionId: flow.sessionId,
          initiatorId: flow.initiatorId,
          flowId: flow.flowId,
          reasonCode: 'prompt_channel_failed',
        });
        throw new GitHubUserCredentialError('prompt_channel_failed', '受保护提示通道不可用，已中止设备授权');
      }

      // If unbind/cancellation happened while promptChannel.open was awaiting, do not leave flow pending.
      if (getSessionEpoch(request.sessionId) !== startEpoch || !isReauthTargetStillValid(flow)) {
        await finalizeFlow(flow, 'cancelled', '会话绑定已解绑或变更，本次授权已取消');
        throw new GitHubUserCredentialError('flow_cancelled_by_unbind', '会话绑定已解绑或变更，本次授权已取消');
      }

      emitAudit({
        at: startedAt,
        action: 'device_flow.start',
        outcome: 'pending',
        sessionId: flow.sessionId,
        initiatorId: flow.initiatorId,
        flowId: flow.flowId,
        bindingId: flow.targetBindingId,
        repository: flow.repository,
      });
      return toStatusView(flow);
    },

    async poll(request: PollDeviceFlowRequest): Promise<DeviceFlowStatusView> {
      assertIsolationVerified(config.isolationGuard);
      verifyLiveHumanSession(request.sessionId, request.initiatorId);

      const flow = flows.get(request.flowId);
      if (!flow) {
        throw new GitHubUserCredentialError('flow_not_found', '授权流程不存在');
      }
      if (flow.sessionId !== request.sessionId || flow.initiatorId !== request.initiatorId) {
        emitAudit({
          at: clock(),
          action: 'device_flow.poll',
          outcome: 'denied',
          sessionId: request.sessionId,
          initiatorId: request.initiatorId,
          flowId: flow.flowId,
          reasonCode: 'flow_session_mismatch',
        });
        throw new GitHubUserCredentialError('flow_session_mismatch', '无权轮询其他会话发起的授权流程');
      }
      if (flow.state !== 'pending') {
        throw new GitHubUserCredentialError('flow_not_active', '一次性授权流程已结束，不能重复使用');
      }
      if (flow.inFlight) {
        throw new GitHubUserCredentialError('poll_in_flight', '当前授权流程已有轮询在进行中');
      }

      const preCheck = await checkLivePollGuards(flow, 'device_flow.poll');
      if (preCheck) return preCheck;

      if (clock() < flow.nextPollAt) {
        return toStatusView(flow);
      }

      flow.inFlight = true;
      try {
        const deviceCode = flow.deviceCode;
        const pollResult = await config.transport.pollDeviceToken(config.appClientId, deviceCode);

        const afterPollGuard = await checkLivePollGuards(flow, 'device_flow.poll');
        if (afterPollGuard) return afterPollGuard;

        const afterPoll = clock();
        switch (pollResult.kind) {
          case 'pending': {
            flow.nextPollAt = afterPoll + flow.intervalSeconds * 1000;
            emitAudit({
              at: afterPoll,
              action: 'device_flow.poll',
              outcome: 'pending',
              sessionId: flow.sessionId,
              initiatorId: flow.initiatorId,
              flowId: flow.flowId,
              reasonCode: 'authorization_pending',
            });
            await notifyPromptUpdate(flow);
            return toStatusView(flow);
          }
          case 'slow_down': {
            const nextInterval = Math.max(flow.intervalSeconds + 5, pollResult.intervalSeconds ?? 0);
            flow.intervalSeconds = nextInterval;
            flow.nextPollAt = afterPoll + nextInterval * 1000;
            emitAudit({
              at: afterPoll,
              action: 'device_flow.poll',
              outcome: 'pending',
              sessionId: flow.sessionId,
              initiatorId: flow.initiatorId,
              flowId: flow.flowId,
              reasonCode: 'slow_down',
            });
            await notifyPromptUpdate(flow);
            return toStatusView(flow);
          }
          case 'denied': {
            emitAudit({
              at: afterPoll,
              action: 'device_flow.poll',
              outcome: 'denied',
              sessionId: flow.sessionId,
              initiatorId: flow.initiatorId,
              flowId: flow.flowId,
              reasonCode: 'access_denied',
            });
            return finalizeFlow(flow, 'denied', '用户已拒绝本次 GitHub 授权');
          }
          case 'expired': {
            emitAudit({
              at: afterPoll,
              action: 'device_flow.poll',
              outcome: 'denied',
              sessionId: flow.sessionId,
              initiatorId: flow.initiatorId,
              flowId: flow.flowId,
              reasonCode: 'expired_token',
            });
            return finalizeFlow(flow, 'expired', '设备授权码已过期，请重新发起授权');
          }
          case 'error': {
            emitAudit({
              at: afterPoll,
              action: 'device_flow.poll',
              outcome: 'failed',
              sessionId: flow.sessionId,
              initiatorId: flow.initiatorId,
              flowId: flow.flowId,
              reasonCode: pollResult.errorCode,
            });
            return finalizeFlow(flow, 'failed', 'GitHub 设备授权失败，请检查应用配置后重试');
          }
          case 'token': {
            let identity;
            try {
              identity = await config.transport.fetchAuthenticatedUser(pollResult.accessToken);
            } catch (error) {
              const lateGuard = await checkLivePollGuards(flow, 'device_flow.complete');
              if (lateGuard) return lateGuard;
              const reasonCode = error instanceof GitHubUserCredentialError ? error.code : 'identity_verification_failed';
              emitAudit({
                at: clock(),
                action: 'device_flow.complete',
                outcome: 'failed',
                sessionId: flow.sessionId,
                initiatorId: flow.initiatorId,
                flowId: flow.flowId,
                reasonCode,
              });
              return finalizeFlow(flow, 'failed', '无法核验授权账号身份，已丢弃令牌');
            }

            const afterIdentityGuard = await checkLivePollGuards(flow, 'device_flow.complete');
            if (afterIdentityGuard) return afterIdentityGuard;

            if (flow.expectedHumanId && identity.humanId !== flow.expectedHumanId) {
              emitAudit({
                at: clock(),
                action: 'device_flow.complete',
                outcome: 'denied',
                sessionId: flow.sessionId,
                initiatorId: flow.initiatorId,
                flowId: flow.flowId,
                reasonCode: 'account_mismatch',
              });
              return finalizeFlow(flow, 'failed', '实际授权的 GitHub 账号与预期账号不符，已丢弃令牌');
            }
            if (flow.expectedLogin && identity.login.toLowerCase() !== flow.expectedLogin.toLowerCase()) {
              emitAudit({
                at: clock(),
                action: 'device_flow.complete',
                outcome: 'denied',
                sessionId: flow.sessionId,
                initiatorId: flow.initiatorId,
                flowId: flow.flowId,
                reasonCode: 'account_mismatch',
              });
              return finalizeFlow(flow, 'failed', '实际授权的 GitHub 登录名与预期账号不符，已丢弃令牌');
            }

            const authorizedRepositories: string[] = [];
            if (flow.repository) {
              let repoAccess;
              try {
                repoAccess = await config.transport.fetchRepositoryAccess(pollResult.accessToken, flow.repository);
              } catch (error) {
                const lateGuard = await checkLivePollGuards(flow, 'device_flow.complete');
                if (lateGuard) return lateGuard;
                const reasonCode = error instanceof GitHubUserCredentialError ? error.code : 'repository_verification_failed';
                emitAudit({
                  at: clock(),
                  action: 'device_flow.complete',
                  outcome: 'denied',
                  sessionId: flow.sessionId,
                  initiatorId: flow.initiatorId,
                  flowId: flow.flowId,
                  repository: flow.repository,
                  reasonCode,
                });
                return finalizeFlow(flow, 'failed', '当前 GitHub 账号无权访问或审批目标仓库，已丢弃令牌');
              }

              const afterRepoGuard = await checkLivePollGuards(flow, 'device_flow.complete');
              if (afterRepoGuard) return afterRepoGuard;

              if (!repoAccess.canApprove) {
                emitAudit({
                  at: clock(),
                  action: 'device_flow.complete',
                  outcome: 'denied',
                  sessionId: flow.sessionId,
                  initiatorId: flow.initiatorId,
                  flowId: flow.flowId,
                  repository: repoAccess.repository,
                  reasonCode: 'repository_permission_insufficient',
                });
                return finalizeFlow(flow, 'failed', '当前 GitHub 账号在目标仓库缺少 PR 审批权限，已丢弃令牌');
              }
              authorizedRepositories.push(repoAccess.repository);
            }

            const preCommitGuard = await checkLivePollGuards(flow, 'device_flow.complete');
            if (preCommitGuard) return preCommitGuard;

            const boundAt = clock();
            const bindingId = `ghu_bind_${randomBytes(16).toString('hex')}`;
            const record: StoredGitHubUserTokenRecord = {
              bindingId,
              appClientId: config.appClientId,
              sessionId: flow.sessionId,
              initiatorId: flow.initiatorId,
              humanId: identity.humanId,
              humanLogin: identity.login,
              accessToken: pollResult.accessToken,
              tokenType: pollResult.tokenType,
              scope: pollResult.scope,
              refreshToken: pollResult.refreshToken,
              boundAt,
              expiresAt: pollResult.expiresInSeconds !== undefined ? boundAt + pollResult.expiresInSeconds * 1000 : undefined,
              refreshTokenExpiresAt: pollResult.refreshTokenExpiresInSeconds !== undefined
                ? boundAt + pollResult.refreshTokenExpiresInSeconds * 1000
                : undefined,
              status: 'active',
              authorizedRepositories,
            };

            if (flow.targetBindingId) {
              const replaced = config.tokenStore.replace(flow.targetBindingId, record);
              if (!replaced) {
                emitAudit({
                  at: boundAt,
                  action: 'device_flow.complete',
                  outcome: 'denied',
                  sessionId: flow.sessionId,
                  initiatorId: flow.initiatorId,
                  flowId: flow.flowId,
                  bindingId: flow.targetBindingId,
                  reasonCode: 'reauth_target_consumed',
                });
                return finalizeFlow(flow, 'cancelled', '重认证目标绑定已失效或已被替换，授权结果已丢弃');
              }
              await cancelSiblingReauthFlows(flow.targetBindingId, flow.flowId);
            } else {
              config.tokenStore.put(record);
            }

            const bindingRef = toPublicBindingRef(record);
            emitAudit({
              at: boundAt,
              action: 'device_flow.complete',
              outcome: 'allowed',
              sessionId: flow.sessionId,
              initiatorId: flow.initiatorId,
              flowId: flow.flowId,
              bindingId,
              repository: flow.repository,
            });
            return finalizeFlow(flow, 'completed', undefined, bindingRef);
          }
        }
      } finally {
        flow.inFlight = false;
      }
    },

    async cancel(request: CancelDeviceFlowRequest): Promise<DeviceFlowStatusView> {
      assertIsolationVerified(config.isolationGuard);
      verifyLiveHumanSession(request.sessionId, request.initiatorId);

      const flow = flows.get(request.flowId);
      if (!flow) {
        throw new GitHubUserCredentialError('flow_not_found', '授权流程不存在');
      }
      if (flow.sessionId !== request.sessionId || flow.initiatorId !== request.initiatorId) {
        emitAudit({
          at: clock(),
          action: 'device_flow.cancel',
          outcome: 'denied',
          sessionId: request.sessionId,
          initiatorId: request.initiatorId,
          flowId: flow.flowId,
          reasonCode: 'flow_session_mismatch',
        });
        throw new GitHubUserCredentialError('flow_session_mismatch', '无权取消其他会话发起的授权流程');
      }
      if (flow.state === 'completed') {
        throw new GitHubUserCredentialError('flow_already_completed', '授权流程已完成，请使用解绑操作');
      }
      if (flow.state !== 'pending') {
        return toStatusView(flow);
      }

      emitAudit({
        at: clock(),
        action: 'device_flow.cancel',
        outcome: 'allowed',
        sessionId: flow.sessionId,
        initiatorId: flow.initiatorId,
        flowId: flow.flowId,
        reasonCode: 'user_cancelled',
      });
      return finalizeFlow(flow, 'cancelled', '用户已取消设备授权流程');
    },

    getStatus(flowId: string, sessionId: string, initiatorId: string): DeviceFlowStatusView | undefined {
      assertIsolationVerified(config.isolationGuard);
      verifyLiveHumanSession(sessionId, initiatorId);
      const flow = flows.get(flowId);
      if (!flow) return undefined;
      if (flow.sessionId !== sessionId || flow.initiatorId !== initiatorId) {
        throw new GitHubUserCredentialError('flow_session_mismatch', '无权读取其他会话的授权流程');
      }
      return toStatusView(flow);
    },

    async cancelSessionFlows(sessionId: string, reason: string): Promise<number> {
      bumpSessionEpoch(sessionId);
      let count = 0;
      for (const flow of flows.values()) {
        if (flow.sessionId === sessionId && flow.state === 'pending') {
          await finalizeFlow(flow, 'cancelled', reason);
          count += 1;
        }
      }
      return count;
    },
  };
}
