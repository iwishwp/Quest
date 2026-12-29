import {
  createGitHubUserCredentialService,
  createPlatformIsolationGuard,
  type DeviceFlowPromptPayload,
  type DeviceFlowPromptUpdate,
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

export interface IsolatedBrokerHostOptions {
  readonly socketPath: string;
  readonly socketModeOctal?: string;
  readonly helperBinaryPath?: string;
  readonly appClientId: string;
  readonly httpTransport: GitHubHttpTransport;
  readonly promptChannel?: ProtectedPromptChannel;
  readonly secretStoreDir?: string;
  readonly expectedBrokerUid?: number;
  readonly trustedClientUids?: readonly number[];
  readonly trustedClientExePaths?: readonly string[];
  readonly isHumanVerificationVerified?: (peerCred: KernelPeerCredentials) => boolean;
  readonly sessionId?: string;
  readonly initiatorId?: string;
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
  verifyRepositoryAccess(repository: string): Promise<boolean>;
  close(): Promise<void>;
}

const NOOP_PROTECTED_PROMPT_CHANNEL: ProtectedPromptChannel = {
  open(_prompt: DeviceFlowPromptPayload) {
    // Protected prompt stays strictly inside the isolated broker/trusted host boundary.
  },
  update(_update: DeviceFlowPromptUpdate) {
    // Protected prompt updates never leak over generic IPC.
  },
};

export async function startIsolatedBrokerHost(
  options: IsolatedBrokerHostOptions,
): Promise<IsolatedBrokerHostHandle> {
  const clock = options.clock ?? (() => Date.now());
  const sessionId = options.sessionId ?? 'host-human-session';
  const initiatorId = options.initiatorId ?? 'host-human-initiator';

  // Live isolation state updated per verified kernel peer request.
  // Defaults to fail-closed (verified: false) until a peer satisfies real OS isolation.
  let currentIsolationVerified = false;
  let currentHumanVerified = false;
  let activeFlowId: string | undefined;
  let autoPollTimer: ReturnType<typeof setInterval> | undefined;

  const isolationGuard = {
    evaluate() {
      return createPlatformIsolationGuard({
        platform: process.platform,
        mechanism: currentIsolationVerified ? 'os-isolated-service' : 'none',
        verified: currentIsolationVerified,
        reason: currentIsolationVerified
          ? undefined
          : '未通过真实系统级隔离核验，已禁用 GitHub 用户凭据托管',
      }).evaluate();
    },
  };

  const sessionVerifier: TrustedSessionVerifier = {
    verifyHumanSession(reqSessionId: string, reqInitiatorId: string): TrustedHumanSession | undefined {
      if (!currentIsolationVerified || !currentHumanVerified) {
        return undefined;
      }
      if (reqSessionId !== sessionId || reqInitiatorId !== initiatorId) {
        return undefined;
      }
      return {
        sessionId,
        initiatorId,
        principalType: 'human',
        authenticatedAt: clock(),
      };
    },
  };

  const userService: GitHubUserCredentialService = createGitHubUserCredentialService({
    appClientId: options.appClientId,
    isolationGuard,
    sessionVerifier,
    promptChannel: options.promptChannel ?? NOOP_PROTECTED_PROMPT_CHANNEL,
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
    if (!activeFlowId) return;
    const flowId = activeFlowId;
    try {
      const view = await userService.pollAuthorization({
        flowId,
        sessionId,
        initiatorId,
      });
      if (view.state !== 'pending') {
        activeFlowId = undefined;
        stopAutoPoll();
      }
    } catch {
      // Never surface raw errors outside the isolated host.
    }
  }

  function startAutoPollIfConfigured(): void {
    stopAutoPoll();
    if (!options.autoPollIntervalMs || options.autoPollIntervalMs <= 0) return;
    autoPollTimer = setInterval(() => {
      void pollActiveFlowOnce();
    }, options.autoPollIntervalMs);
    autoPollTimer.unref?.();
  }

  function evaluatePeer(
    selfCred: KernelPeerCredentials,
    peerCred: KernelPeerCredentials,
  ): PeerIsolationDecision {
    if (options.evaluatePeerPolicy) {
      return options.evaluatePeerPolicy({ selfCred, peerCred });
    }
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
      humanVerificationVerified: humanVerified,
    }).decision;
  }

  function readSanitizedStatusFromService(): GitHubAuthStatus {
    let refs;
    try {
      refs = userService.listBindingRefs(sessionId, initiatorId);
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
      return {
        platform: process.platform,
        state: 'locked',
        reason: 'human_verification_required',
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

  async function handleAuthorizationAction(action: GitHubAuthorizationAction): Promise<BrokerIpcResponse> {
    if (action === 'cancel') {
      stopAutoPoll();
      if (activeFlowId) {
        const flowToCancel = activeFlowId;
        activeFlowId = undefined;
        try {
          await userService.cancelAuthorization({
            flowId: flowToCancel,
            sessionId,
            initiatorId,
          });
        } catch {
          // Even if already terminal, report sanitized cancelled state.
        }
      }
      return {
        version: 1,
        ok: true,
        method: 'github_auth.request_authorization',
        result: { status: 'cancelled' },
      };
    }

    try {
      let flow;
      if (action === 'reauthenticate') {
        const refs = userService.listBindingRefs(sessionId, initiatorId);
        const existing = refs.find((ref) => ref.status === 'active' || ref.status === 'reauth_required');
        if (existing) {
          flow = await userService.startReauthentication({
            bindingId: existing.bindingId,
            sessionId,
            initiatorId,
          });
        } else {
          flow = await userService.startAuthorization({
            sessionId,
            initiatorId,
          });
        }
      } else {
        flow = await userService.startAuthorization({
          sessionId,
          initiatorId,
        });
      }

      activeFlowId = flow.flowId;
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
    }
  }

  const server: LinuxPeerCredServerHandle = await startLinuxPeerCredServer({
    socketPath: options.socketPath,
    socketModeOctal: options.socketModeOctal ?? '0600',
    helperBinaryPath: options.helperBinaryPath,
    async onRequest({ payload, peerCred, selfCred }) {
      const parsed = parseBrokerIpcRequest(payload);
      if (!parsed.ok) {
        return serializeBrokerIpcMessage({
          version: 1,
          ok: false,
          code: parsed.code,
        });
      }

      const decision = evaluatePeer(selfCred, peerCred);
      currentIsolationVerified = decision.allowed;
      currentHumanVerified = decision.allowed && decision.humanVerified;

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

      if (parsed.request.method === 'github_auth.get_status') {
        const status = readSanitizedStatusFromService();
        return serializeBrokerIpcMessage({
          version: 1,
          ok: true,
          method: 'github_auth.get_status',
          status,
        });
      }

      const response = await handleAuthorizationAction(parsed.request.action);
      return serializeBrokerIpcMessage(response);
    },
  });

  return {
    socketPath: server.socketPath,
    selfCred: server.selfCred,
    activeFlowId: () => activeFlowId,
    pollActiveFlowOnce,
    async verifyRepositoryAccess(repository: string): Promise<boolean> {
      const refs = userService.listBindingRefs(sessionId, initiatorId);
      const activeBinding = refs.find((ref) => ref.status === 'active');
      if (!activeBinding) return false;
      const access = await userService.verifyRepositoryAccess({
        bindingId: activeBinding.bindingId,
        sessionId,
        initiatorId,
        repository,
      });
      return access.canApprove;
    },
    async close(): Promise<void> {
      stopAutoPoll();
      await server.close();
    },
  };
}
