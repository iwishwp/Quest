import { AsyncLocalStorage } from 'node:async_hooks';
import {
  createGitHubUserCredentialService,
  createPlatformIsolationGuard,
  type GitHubHttpTransport,
  type GitHubUserCredentialService,
  type ProtectedPromptChannel,
  type TrustedHumanSession,
  type TrustedSessionVerifier,
} from '../github-user/index.js';
import {
  evaluateLinuxPeerIsolation,
  startLinuxPeerCredServer,
  type LinuxPeerCredServerHandle,
} from './linux-peercred.js';
import {
  parseBrokerIpcRequest,
  sanitizeGitHubAuthStatus,
  serializeBrokerIpcMessage,
} from './protocol.js';
import type {
  BrokerIpcResponse,
  GitHubAuthStatus,
  GitHubAuthorizationAction,
  KernelPeerCredentials,
  PeerIsolationDecision,
} from './types.js';

export interface TrustedPeerSessionIdentity {
  readonly sessionId: string;
  readonly initiatorId: string;
}

export interface IsolatedBrokerHostOptions {
  readonly socketPath: string;
  readonly socketModeOctal?: string;
  readonly helperBinaryPath: string;
  readonly appClientId: string;
  readonly httpTransport: GitHubHttpTransport;
  /**
   * Real protected prompt channel owned by the trusted host.
   * When omitted, connect/reauthenticate MUST fail closed with `unavailable`
   * and MUST NEVER falsely report `opened`.
   */
  readonly promptChannel?: ProtectedPromptChannel;
  readonly secretStoreDir?: string;
  readonly expectedBrokerUid?: number;
  readonly trustedClientUids?: readonly number[];
  readonly trustedClientExePaths?: readonly string[];
  readonly isTrustedHostAttested?: (peerCred: KernelPeerCredentials) => boolean;
  readonly isHumanVerificationVerified?: (peerCred: KernelPeerCredentials) => boolean;
  readonly resolvePeerSession?: (peerCred: KernelPeerCredentials) => TrustedPeerSessionIdentity | undefined;
  readonly isSessionLive?: (input: TrustedPeerSessionIdentity & { readonly peerCred: KernelPeerCredentials }) => boolean;
  readonly autoPollIntervalMs?: number;
  readonly clock?: () => number;
  /**
   * Programmatic test-only policy evaluator.
   * NEVER wired to environment variables, CLI flags, or IPC payload fields.
   */
  readonly evaluatePeerPolicy?: (input: {
    readonly selfCred: KernelPeerCredentials;
    readonly peerCred: KernelPeerCredentials;
  }) => PeerIsolationDecision;
}

export interface IsolatedBrokerHostHandle {
  readonly socketPath: string;
  readonly selfCred: KernelPeerCredentials;
  readonly activeFlowId: () => string | undefined;
  pollActiveFlowOnce(): Promise<void>;
  verifyRepositoryAccess(repository: string, session?: TrustedPeerSessionIdentity): Promise<boolean>;
  revokeSession(sessionId: string): void;
  close(): Promise<void>;
}

interface BoundPeerContext {
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly peerCred: KernelPeerCredentials;
}

interface ActiveFlowBinding extends BoundPeerContext {
  readonly flowId: string;
}

export async function startIsolatedBrokerHost(
  options: IsolatedBrokerHostOptions,
): Promise<IsolatedBrokerHostHandle> {
  const clock = options.clock ?? (() => Date.now());
  const sessionContextStorage = new AsyncLocalStorage<BoundPeerContext>();
  const boundSessions = new Map<string, BoundPeerContext>();
  const revokedSessions = new Set<string>();

  let serverSelfCred: KernelPeerCredentials | undefined;
  let activeFlow: ActiveFlowBinding | undefined;
  let startingFlow = false;
  let autoPollTimer: ReturnType<typeof setInterval> | undefined;

  function evaluatePeer(
    selfCred: KernelPeerCredentials,
    peerCred: KernelPeerCredentials,
  ): PeerIsolationDecision {
    if (options.evaluatePeerPolicy) {
      return options.evaluatePeerPolicy({ selfCred, peerCred });
    }
    const trustedHostAttested = options.isTrustedHostAttested
      ? options.isTrustedHostAttested(peerCred) === true
      : false;
    const humanVerified = options.isHumanVerificationVerified
      ? options.isHumanVerificationVerified(peerCred) === true
      : false;
    return evaluateLinuxPeerIsolation({
      platform: process.platform,
      selfCred,
      peerCred,
      expectedBrokerUid: options.expectedBrokerUid,
      trustedClientUids: options.trustedClientUids,
      trustedClientExePaths: options.trustedClientExePaths,
      secretStoreDir: options.secretStoreDir,
      trustedHostAttested,
      humanVerificationVerified: humanVerified,
    }).decision;
  }

  function resolveSessionForPeer(peerCred: KernelPeerCredentials): TrustedPeerSessionIdentity | undefined {
    if (options.resolvePeerSession) {
      return options.resolvePeerSession(peerCred);
    }
    return {
      sessionId: `linux-peer-uid-${peerCred.uid}`,
      initiatorId: `linux-initiator-uid-${peerCred.uid}`,
    };
  }

  function isLiveBoundContext(ctx: BoundPeerContext | undefined): boolean {
    if (!ctx || !serverSelfCred) {
      return false;
    }
    if (revokedSessions.has(ctx.sessionId)) {
      return false;
    }
    if (options.isSessionLive && !options.isSessionLive(ctx)) {
      return false;
    }
    const decision = evaluatePeer(serverSelfCred, ctx.peerCred);
    return decision.allowed && decision.humanVerified;
  }

  // Dynamically re-evaluates live isolation & revocation on every check (including after awaits).
  const isolationGuard = {
    evaluate() {
      const ctx = sessionContextStorage.getStore();
      const verified = isLiveBoundContext(ctx);
      return createPlatformIsolationGuard({
        platform: process.platform,
        mechanism: verified ? 'os-isolated-service' : 'none',
        verified,
        reason: verified
          ? undefined
          : '未通过真实系统级隔离核验或会话已失效，已禁用 GitHub 用户凭据托管',
      }).evaluate();
    },
  };

  // Dynamically re-evaluates live human verification & session ownership on every check.
  const sessionVerifier: TrustedSessionVerifier = {
    verifyHumanSession(reqSessionId: string, reqInitiatorId: string): TrustedHumanSession | undefined {
      const ctx = sessionContextStorage.getStore();
      if (!ctx || ctx.sessionId !== reqSessionId || ctx.initiatorId !== reqInitiatorId) {
        return undefined;
      }
      if (!isLiveBoundContext(ctx)) {
        return undefined;
      }
      return {
        sessionId: ctx.sessionId,
        initiatorId: ctx.initiatorId,
        principalType: 'human',
        authenticatedAt: clock(),
      };
    },
  };

  // Internal guarded channel that fails closed if no real promptChannel was configured.
  const guardedPromptChannel: ProtectedPromptChannel = {
    async open(prompt) {
      if (!options.promptChannel) {
        throw new Error('protected_prompt_channel_missing');
      }
      await options.promptChannel.open(prompt);
    },
    async update(update) {
      if (!options.promptChannel) {
        return;
      }
      await options.promptChannel.update(update);
    },
  };

  const userService: GitHubUserCredentialService = createGitHubUserCredentialService({
    appClientId: options.appClientId,
    isolationGuard,
    sessionVerifier,
    promptChannel: guardedPromptChannel,
    httpTransport: options.httpTransport,
    clock,
  });

  function stopAutoPoll(): void {
    if (autoPollTimer) {
      clearInterval(autoPollTimer);
      autoPollTimer = undefined;
    }
  }

  async function pollActiveFlowOnce(): Promise<void> {
    const target = activeFlow;
    if (!target) return;

    await sessionContextStorage.run(target, async () => {
      // Re-verify live session, isolation, and human verification before polling.
      if (!isLiveBoundContext(target)) {
        if (activeFlow?.flowId === target.flowId) {
          activeFlow = undefined;
          stopAutoPoll();
        }
        return;
      }

      try {
        const view = await userService.pollAuthorization({
          flowId: target.flowId,
          sessionId: target.sessionId,
          initiatorId: target.initiatorId,
        });
        // Only clear activeFlow if it still points to this exact flowId (never clear a newer flow).
        if (view.state !== 'pending' && activeFlow?.flowId === target.flowId) {
          activeFlow = undefined;
          stopAutoPoll();
        }
      } catch {
        // If isolation/session was revoked mid-await, drop only this exact flowId.
        if (!isLiveBoundContext(target) && activeFlow?.flowId === target.flowId) {
          activeFlow = undefined;
          stopAutoPoll();
        }
      }
    });
  }

  function startAutoPollIfConfigured(): void {
    stopAutoPoll();
    if (!options.autoPollIntervalMs || options.autoPollIntervalMs <= 0) return;
    autoPollTimer = setInterval(() => {
      void pollActiveFlowOnce();
    }, options.autoPollIntervalMs);
    autoPollTimer.unref?.();
  }

  function readSanitizedStatusFromService(ctx: BoundPeerContext): GitHubAuthStatus {
    let refs;
    try {
      refs = userService.listBindingRefs(ctx.sessionId, ctx.initiatorId);
    } catch {
      return {
        platform: process.platform,
        state: 'unavailable',
        reason: 'isolation_unverified',
        repositories: [],
      };
    }

    const activeBinding = refs.find((ref) => ref.status === 'active');
    if (!activeBinding) {
      // Verified isolation + verified human + no binding yet => ready/ok with no account and empty repos
      // so the desktop UI can initiate first-time connect and keep cancel controls available.
      return {
        platform: process.platform,
        state: 'ready',
        reason: 'ok',
        repositories: [],
      };
    }

    return sanitizeGitHubAuthStatus(
      {
        platform: process.platform,
        state: 'ready',
        reason: 'ok',
        account: activeBinding.humanLogin,
        repositories: [...activeBinding.authorizedRepositories],
      },
      process.platform,
    );
  }

  async function handleAuthorizationAction(
    action: GitHubAuthorizationAction,
    ctx: BoundPeerContext,
  ): Promise<BrokerIpcResponse> {
    if (action === 'cancel') {
      if (!activeFlow) {
        return {
          version: 1,
          ok: true,
          method: 'github_auth.request_authorization',
          result: { status: 'cancelled' },
        };
      }
      // Enforce session ownership: another session MUST NOT cancel this session's active flow.
      if (activeFlow.sessionId !== ctx.sessionId || activeFlow.initiatorId !== ctx.initiatorId) {
        return {
          version: 1,
          ok: true,
          method: 'github_auth.request_authorization',
          result: { status: 'failed' },
        };
      }
      const flowToCancel = activeFlow;
      activeFlow = undefined;
      stopAutoPoll();
      try {
        await userService.cancelAuthorization({
          flowId: flowToCancel.flowId,
          sessionId: ctx.sessionId,
          initiatorId: ctx.initiatorId,
        });
      } catch {
        // Even if already terminal, report sanitized cancelled state.
      }
      return {
        version: 1,
        ok: true,
        method: 'github_auth.request_authorization',
        result: { status: 'cancelled' },
      };
    }

    // Fail closed if no real protected promptChannel is configured (never falsely report `opened`).
    if (!options.promptChannel) {
      return {
        version: 1,
        ok: true,
        method: 'github_auth.request_authorization',
        result: { status: 'unavailable' },
      };
    }

    // Single active flow protection: reject duplicate connect/reauthenticate without overwriting activeFlow.
    if (startingFlow || activeFlow !== undefined) {
      return {
        version: 1,
        ok: true,
        method: 'github_auth.request_authorization',
        result: { status: 'failed' },
      };
    }

    startingFlow = true;
    try {
      let flow;
      if (action === 'reauthenticate') {
        const refs = userService.listBindingRefs(ctx.sessionId, ctx.initiatorId);
        const existing = refs.find((ref) => ref.status === 'active' || ref.status === 'reauth_required');
        if (existing) {
          flow = await userService.startReauthentication({
            bindingId: existing.bindingId,
            sessionId: ctx.sessionId,
            initiatorId: ctx.initiatorId,
          });
        } else {
          flow = await userService.startAuthorization({
            sessionId: ctx.sessionId,
            initiatorId: ctx.initiatorId,
          });
        }
      } else {
        flow = await userService.startAuthorization({
          sessionId: ctx.sessionId,
          initiatorId: ctx.initiatorId,
        });
      }

      // Re-check live session & isolation after await before activating flow.
      if (!isLiveBoundContext(ctx)) {
        try {
          await userService.cancelAuthorization({
            flowId: flow.flowId,
            sessionId: ctx.sessionId,
            initiatorId: ctx.initiatorId,
          });
        } catch {
          // best effort
        }
        return {
          version: 1,
          ok: true,
          method: 'github_auth.request_authorization',
          result: { status: 'unavailable' },
        };
      }

      activeFlow = {
        flowId: flow.flowId,
        sessionId: ctx.sessionId,
        initiatorId: ctx.initiatorId,
        peerCred: ctx.peerCred,
      };
      startAutoPollIfConfigured();
      return {
        version: 1,
        ok: true,
        method: 'github_auth.request_authorization',
        result: { status: 'opened' },
      };
    } catch {
      return {
        version: 1,
        ok: true,
        method: 'github_auth.request_authorization',
        result: { status: 'failed' },
      };
    } finally {
      startingFlow = false;
    }
  }

  const server: LinuxPeerCredServerHandle = await startLinuxPeerCredServer({
    socketPath: options.socketPath,
    socketModeOctal: options.socketModeOctal ?? '0600',
    helperBinaryPath: options.helperBinaryPath,
    async onRequest({ payload, peerCred, selfCred }) {
      serverSelfCred = selfCred;
      const parsed = parseBrokerIpcRequest(payload);
      if (!parsed.ok) {
        return serializeBrokerIpcMessage({
          version: 1,
          ok: false,
          code: parsed.code,
        });
      }

      const decision = evaluatePeer(selfCred, peerCred);
      if (!decision.allowed) {
        const code =
          decision.reason === 'human_verification_required'
            ? 'human_verification_required'
            : decision.reason === 'peer_untrusted'
              ? 'peer_untrusted'
              : 'isolation_unverified';
        return serializeBrokerIpcMessage({
          version: 1,
          ok: false,
          code,
        });
      }

      const sessionIdentity = resolveSessionForPeer(peerCred);
      if (!sessionIdentity || revokedSessions.has(sessionIdentity.sessionId)) {
        return serializeBrokerIpcMessage({
          version: 1,
          ok: false,
          code: 'human_verification_required',
        });
      }

      const ctx: BoundPeerContext = {
        sessionId: sessionIdentity.sessionId,
        initiatorId: sessionIdentity.initiatorId,
        peerCred,
      };
      if (options.isSessionLive && !options.isSessionLive(ctx)) {
        return serializeBrokerIpcMessage({
          version: 1,
          ok: false,
          code: 'human_verification_required',
        });
      }
      boundSessions.set(ctx.sessionId, ctx);

      return sessionContextStorage.run(ctx, async () => {
        if (parsed.request.method === 'github_auth.get_status') {
          const status = readSanitizedStatusFromService(ctx);
          return serializeBrokerIpcMessage({
            version: 1,
            ok: true,
            method: 'github_auth.get_status',
            status,
          });
        }

        const response = await handleAuthorizationAction(parsed.request.action, ctx);
        return serializeBrokerIpcMessage(response);
      });
    },
  });
  serverSelfCred = server.selfCred;

  return {
    socketPath: server.socketPath,
    selfCred: server.selfCred,
    activeFlowId: () => activeFlow?.flowId,
    pollActiveFlowOnce,
    async verifyRepositoryAccess(
      repository: string,
      session?: TrustedPeerSessionIdentity,
    ): Promise<boolean> {
      const ctx = session
        ? boundSessions.get(session.sessionId)
        : Array.from(boundSessions.values()).find((entry) => !revokedSessions.has(entry.sessionId));
      if (!ctx || !isLiveBoundContext(ctx)) {
        return false;
      }
      return sessionContextStorage.run(ctx, async () => {
        const refs = userService.listBindingRefs(ctx.sessionId, ctx.initiatorId);
        const activeBinding = refs.find((ref) => ref.status === 'active');
        if (!activeBinding) return false;
        const access = await userService.verifyRepositoryAccess({
          bindingId: activeBinding.bindingId,
          sessionId: ctx.sessionId,
          initiatorId: ctx.initiatorId,
          repository,
        });
        return access.canApprove;
      });
    },
    revokeSession(sessionId: string): void {
      revokedSessions.add(sessionId);
      if (activeFlow?.sessionId === sessionId) {
        activeFlow = undefined;
        stopAutoPoll();
      }
    },
    async close(): Promise<void> {
      stopAutoPoll();
      activeFlow = undefined;
      await server.close();
    },
  };
}
