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
  sanitizeGitHubAuthFlowStatus,
  serializeBrokerIpcMessage,
} from './protocol.js';
import type {
  BrokerIpcResponse,
  GitHubAuthFlowStatus,
  GitHubAuthorizationAction,
  IsolatedFlowLifecycleState,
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
  verifyRepositoryAccess(repository: string, session: TrustedPeerSessionIdentity): Promise<boolean>;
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
  readonly requestId?: string;
}

const MAX_TERMINAL_FLOWS_PER_SESSION = 32;

function mapDeviceFlowStateToLifecycle(
  state: 'pending' | 'completed' | 'denied' | 'expired' | 'cancelled' | 'failed',
): IsolatedFlowLifecycleState {
  switch (state) {
    case 'pending':
      return 'pending';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'expired':
      return 'expired';
    case 'denied':
    case 'failed':
      return 'failed';
  }
}

export async function startIsolatedBrokerHost(
  options: IsolatedBrokerHostOptions,
): Promise<IsolatedBrokerHostHandle> {
  const clock = options.clock ?? (() => Date.now());
  const sessionContextStorage = new AsyncLocalStorage<BoundPeerContext>();
  const boundSessions = new Map<string, BoundPeerContext>();
  const revokedSessions = new Set<string>();
  const terminalFlowStates = new Map<string, Map<string, IsolatedFlowLifecycleState>>();

  let serverSelfCred: KernelPeerCredentials | undefined;
  let activeFlow: ActiveFlowBinding | undefined;
  let startingFlow = false;
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let autoPollTimer: ReturnType<typeof setInterval> | undefined;

  function recordTerminalFlowState(
    sessionId: string,
    requestId: string | undefined,
    state: Exclude<IsolatedFlowLifecycleState, 'pending'>,
  ): void {
    if (!requestId) return;
    let perSession = terminalFlowStates.get(sessionId);
    if (!perSession) {
      perSession = new Map<string, IsolatedFlowLifecycleState>();
      terminalFlowStates.set(sessionId, perSession);
    }
    if (perSession.size >= MAX_TERMINAL_FLOWS_PER_SESSION && !perSession.has(requestId)) {
      const oldestKey = perSession.keys().next().value;
      if (oldestKey !== undefined) {
        perSession.delete(oldestKey);
      }
    }
    perSession.set(requestId, state);
  }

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

  // Never derive a Quest human session from OS UID alone.
  // Production must explicitly supply both a trusted session resolver and liveness verifier.
  function resolveSessionForPeer(peerCred: KernelPeerCredentials): TrustedPeerSessionIdentity | undefined {
    if (closed || !options.resolvePeerSession || !options.isSessionLive) {
      return undefined;
    }
    const resolved = options.resolvePeerSession(peerCred);
    if (
      !resolved
      || typeof resolved.sessionId !== 'string'
      || resolved.sessionId.trim().length === 0
      || typeof resolved.initiatorId !== 'string'
      || resolved.initiatorId.trim().length === 0
    ) {
      return undefined;
    }
    return {
      sessionId: resolved.sessionId,
      initiatorId: resolved.initiatorId,
    };
  }

  function isLiveBoundContext(ctx: BoundPeerContext | undefined): boolean {
    if (closed || !ctx || !serverSelfCred || !options.resolvePeerSession || !options.isSessionLive) {
      return false;
    }
    if (revokedSessions.has(ctx.sessionId)) {
      return false;
    }
    const bound = boundSessions.get(ctx.sessionId);
    if (!bound || bound.initiatorId !== ctx.initiatorId) {
      return false;
    }
    if (!options.isSessionLive(ctx)) {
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
          recordTerminalFlowState(target.sessionId, target.requestId, 'failed');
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
        if (view.state !== 'pending') {
          const terminalState = mapDeviceFlowStateToLifecycle(view.state);
          if (terminalState !== 'pending') {
            recordTerminalFlowState(target.sessionId, target.requestId, terminalState);
          }
          if (activeFlow?.flowId === target.flowId) {
            activeFlow = undefined;
            stopAutoPoll();
          }
        }
      } catch {
        // If isolation/session was revoked mid-await, drop only this exact flowId.
        if (!isLiveBoundContext(target) && activeFlow?.flowId === target.flowId) {
          recordTerminalFlowState(target.sessionId, target.requestId, 'failed');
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

  function readSanitizedStatusFromService(
    ctx: BoundPeerContext,
    activeRequestId?: string,
  ): GitHubAuthFlowStatus {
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

    // Compute per-session flow correlation state (never leaks another session's flow or internal flowId).
    const ownedActiveFlow =
      activeFlow && activeFlow.sessionId === ctx.sessionId && activeFlow.initiatorId === ctx.initiatorId
        ? activeFlow
        : undefined;

    let flowCorrelation: {
      activeFlowRequestId?: string | null;
      activeFlowState?: IsolatedFlowLifecycleState;
    } = {};

    if (ownedActiveFlow?.requestId !== undefined) {
      if (activeRequestId === undefined || ownedActiveFlow.requestId === activeRequestId) {
        flowCorrelation = {
          activeFlowRequestId: ownedActiveFlow.requestId,
          activeFlowState: 'pending',
        };
      } else {
        const queriedTerminal = terminalFlowStates.get(ctx.sessionId)?.get(activeRequestId);
        flowCorrelation = queriedTerminal
          ? {
            activeFlowRequestId: ownedActiveFlow.requestId,
            activeFlowState: queriedTerminal,
          }
          : {
            activeFlowRequestId: ownedActiveFlow.requestId,
            activeFlowState: 'pending',
          };
      }
    } else if (activeRequestId !== undefined) {
      const queriedTerminal = terminalFlowStates.get(ctx.sessionId)?.get(activeRequestId);
      flowCorrelation = queriedTerminal
        ? {
          activeFlowRequestId: null,
          activeFlowState: queriedTerminal,
        }
        : {
          activeFlowRequestId: null,
        };
    }

    if (!activeBinding) {
      // Verified isolation + verified human + no binding yet => ready/ok with no account and empty repos
      // so the desktop UI can initiate first-time connect and keep cancel controls available.
      return sanitizeGitHubAuthFlowStatus(
        {
          platform: process.platform,
          state: 'ready',
          reason: 'ok',
          repositories: [],
          ...flowCorrelation,
        },
        process.platform,
      );
    }

    return sanitizeGitHubAuthFlowStatus(
      {
        platform: process.platform,
        state: 'ready',
        reason: 'ok',
        account: activeBinding.humanLogin,
        accountSource: 'verified_binding',
        repositories: [...activeBinding.authorizedRepositories],
        ...flowCorrelation,
      },
      process.platform,
    );
  }

  async function handleAuthorizationAction(
    action: GitHubAuthorizationAction,
    ctx: BoundPeerContext,
    requestId?: string,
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
      // Exact requestId correlation guard: a late cancel for an older requestId MUST NOT cancel a newer flow.
      if (
        requestId !== undefined
        && activeFlow.requestId !== undefined
        && activeFlow.requestId !== requestId
      ) {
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
      recordTerminalFlowState(ctx.sessionId, flowToCancel.requestId, 'cancelled');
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
        recordTerminalFlowState(ctx.sessionId, requestId, 'failed');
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
        requestId,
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
      recordTerminalFlowState(ctx.sessionId, requestId, 'failed');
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
      if (closed) {
        return serializeBrokerIpcMessage({
          version: 1,
          ok: false,
          code: 'service_unavailable',
        });
      }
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
      if (!options.isSessionLive?.(ctx)) {
        return serializeBrokerIpcMessage({
          version: 1,
          ok: false,
          code: 'human_verification_required',
        });
      }
      boundSessions.set(ctx.sessionId, ctx);

      return sessionContextStorage.run(ctx, async () => {
        if (parsed.request.method === 'github_auth.get_status') {
          const status = readSanitizedStatusFromService(ctx, parsed.request.activeRequestId);
          return serializeBrokerIpcMessage({
            version: 1,
            ok: true,
            method: 'github_auth.get_status',
            status,
          });
        }

        const response = await handleAuthorizationAction(
          parsed.request.action,
          ctx,
          parsed.request.requestId,
        );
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
      session: TrustedPeerSessionIdentity,
    ): Promise<boolean> {
      if (
        closed
        || !session
        || typeof session.sessionId !== 'string'
        || session.sessionId.trim().length === 0
        || typeof session.initiatorId !== 'string'
        || session.initiatorId.trim().length === 0
      ) {
        return false;
      }
      const ctx = boundSessions.get(session.sessionId);
      if (!ctx || ctx.initiatorId !== session.initiatorId || !isLiveBoundContext(ctx)) {
        return false;
      }
      return sessionContextStorage.run(ctx, async () => {
        try {
          const refs = userService.listBindingRefs(ctx.sessionId, ctx.initiatorId);
          const activeBinding = refs.find((ref) => ref.status === 'active');
          if (!activeBinding) return false;
          const access = await userService.verifyRepositoryAccess({
            bindingId: activeBinding.bindingId,
            sessionId: ctx.sessionId,
            initiatorId: ctx.initiatorId,
            repository,
          });
          return !closed && isLiveBoundContext(ctx) && access.canApprove;
        } catch {
          return false;
        }
      });
    },
    revokeSession(sessionId: string): void {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      revokedSessions.add(sessionId);
      boundSessions.delete(sessionId);
      if (activeFlow?.sessionId === sessionId) {
        recordTerminalFlowState(sessionId, activeFlow.requestId, 'cancelled');
        activeFlow = undefined;
        stopAutoPoll();
      }
    },
    close(): Promise<void> {
      // Synchronously invalidate all bound contexts and in-flight flows before the first await
      // so late-resuming polls or repo verifications cannot write back.
      if (!closed) {
        closed = true;
        stopAutoPoll();
        if (activeFlow) {
          recordTerminalFlowState(activeFlow.sessionId, activeFlow.requestId, 'cancelled');
          activeFlow = undefined;
        }
        for (const sessionId of boundSessions.keys()) {
          revokedSessions.add(sessionId);
        }
        boundSessions.clear();
      }
      if (!closePromise) {
        closePromise = server.close();
      }
      return closePromise;
    },
  };
}
