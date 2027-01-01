import { AsyncLocalStorage } from 'node:async_hooks';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import {
  createGitHubUserCredentialService,
  createPlatformIsolationGuard,
  GitHubUserCredentialError,
  type ChangeProviderTransport,
  type GitHubHttpTransport,
  type GitHubUserCredentialService,
  type ProtectedPromptChannel,
  type ProtectedTokenStore,
  type TrustedHumanSession,
  type TrustedSessionVerifier,
} from '../github-user/index.js';
import type {
  LinuxHumanVerificationProvider,
} from './linux-human-verification.js';
import {
  evaluateLinuxPeerIsolation,
  startLinuxPeerCredServer,
  type LinuxPeerCredServerHandle,
  type SecretStoreDirStat,
} from './linux-peercred.js';
import type {
  LinuxDesktopSessionAttestor,
} from './linux-session-attestation.js';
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
  /**
   * Optional encrypted persistent token store (e.g. `createFileProtectedTokenStore`).
   * Falls back to in-memory store when omitted.
   */
  readonly tokenStore?: ProtectedTokenStore;
  readonly secretStoreDir?: string;
  readonly expectedBrokerUid?: number;
  readonly trustedClientUids?: readonly number[];
  readonly trustedClientExePaths?: readonly string[];
  /**
   * Optional Linux desktop session & same-UID spoofing attestor (`/proc` + `systemd-logind`).
   * When provided, peer session identity and `trustedHostAttested` are derived strictly
   * from kernel/OS attestation rather than static callbacks.
   */
  readonly sessionAttestor?: LinuxDesktopSessionAttestor;
  /**
   * Optional Linux OS-level human verification provider (Polkit / PAM).
   * Passive status queries use `allowUserInteraction: false`; interactive connect/reauth
   * actions use `allowUserInteraction: true`.
   */
  readonly humanVerificationProvider?: LinuxHumanVerificationProvider;
  /**
   * Optional explicit readiness flag for `connect`/`reauthenticate` prerequisites
   * (e.g. upstream GitHub transport enabled + protected prompt configured).
   * When `false`, passive `get_status` MUST NOT advertise `interactiveHumanVerificationAvailable: true`.
   */
  readonly interactiveAuthReady?: boolean;
  /**
   * Test-only directory stat hook forwarded to `evaluateLinuxPeerIsolation`.
   */
  readonly statSecretStoreDir?: (dir: string) => SecretStoreDirStat | undefined;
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

export interface ResolveVerifiedHumanBindingInput {
  readonly osSessionId: string;
  readonly desktopSessionId: string;
  readonly uid: number;
  readonly subjectPid: number;
  readonly subjectStartTimeTicks: string;
  readonly repository: string;
}

export type ResolveVerifiedHumanSessionInput = Omit<ResolveVerifiedHumanBindingInput, 'repository'>;

export interface VerifiedHumanSessionResolution {
  readonly osSessionId: string;
  readonly initiatorId: string;
  readonly humanId: string;
  readonly humanLogin: string;
  readonly bindingId: string;
  readonly authorizedRepositories: readonly string[];
}

export interface VerifiedHumanBindingResolution {
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly humanId: string;
  readonly humanLogin: string;
  readonly bindingId: string;
  readonly repository: string;
  readonly repositoryId: string;
  readonly canApprove: boolean;
}

export interface TrustedInProcessSessionVerifier {
  /**
   * Synchronously checks whether at least one verified, unrevoked, live bound
   * human session exists in this broker host (used by real-time `isolationGuard`).
   */
  hasAnyLiveBoundSession(): boolean;
  /**
   * Synchronously checks whether the exact `(sessionId, initiatorId)` pair is
   * currently bound, unrevoked, and passes live isolation checks.
   * Never guesses by OS UID or first bound session.
   */
  isSessionBoundAndLive(session: TrustedPeerSessionIdentity): boolean;
  /**
   * Asynchronously re-verifies the bound desktop subject (PID + startTime) and
   * OS `systemd-logind` active/unlocked state; fails closed on lock screen,
   * process exit, or session revocation.
   */
  verifySessionSubjectLive(session: TrustedPeerSessionIdentity): Promise<boolean>;
}

export interface IsolatedBrokerHostHandle {
  readonly socketPath: string;
  readonly selfCred: KernelPeerCredentials;
  readonly activeFlowId: () => string | undefined;
  /**
   * Minimal in-process `GitHubUserCredentialService` adapter exclusively for the
   * trusted in-process `changeHost`. Enforces exact `(sessionId, initiatorId)`
   * binding, runtime isolation, revocation, and async OS desktop subject /
   * lock-screen re-verification on every scoped transport call; forbids device
   * enrollment and unbind from the change context.
   */
  readonly githubUserService: GitHubUserCredentialService;
  /**
   * Explicit live session & OS desktop subject verifier for the trusted in-process `changeHost`.
   */
  readonly sessionVerifier: TrustedInProcessSessionVerifier;
  /**
   * Synchronous read-only session & unique active binding resolver for trusted
   * in-process `changeHost` (`linkSession` and binding snapshot checks).
   * Strictly matches the verified live OS desktop subject without making any
   * network request; allows linking when `authorizedRepositories` is empty
   * without granting any repository permissions. Caller (Track D) remains
   * responsible for active OS liveness re-verification.
   */
  resolveVerifiedHumanSession(
    input: ResolveVerifiedHumanSessionInput,
  ): VerifiedHumanSessionResolution | undefined;
  /**
   * Minimal in-process binding resolver exclusively for the trusted in-process `changeHost`.
   * Matches the exact OS desktop subject (`osSessionId`, `desktopSessionId`, `uid`,
   * `subjectPid`, `subjectStartTimeTicks`), re-verifies live unlocked desktop subject,
   * verifies exact repository access via controlled `GET /repos/<owner>/<name>`, and
   * returns strictly non-secret binding + immutable GitHub `repositoryId`.
   * Never guesses first entry, never trusts client claims, never exposes tokens.
   */
  resolveVerifiedHumanBinding(
    input: ResolveVerifiedHumanBindingInput,
  ): Promise<VerifiedHumanBindingResolution | undefined>;
  pollActiveFlowOnce(): Promise<void>;
  verifyRepositoryAccess(repository: string, session: TrustedPeerSessionIdentity): Promise<boolean>;
  revokeSession(sessionId: string): void;
  close(): Promise<void>;
}

interface BoundPeerContext {
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly peerCred: KernelPeerCredentials;
  readonly attestedByOs?: boolean;
  readonly startTimeTicks?: string;
  readonly subjectPid?: number;
  readonly subjectStartTimeTicks?: string;
  readonly desktopSessionId?: string;
  readonly sessionUid?: number;
  readonly requiresOsHumanVerification?: boolean;
  readonly humanVerifiedAtRequest?: boolean;
}

interface ActiveFlowBinding extends BoundPeerContext {
  readonly flowId: string;
  readonly requestId?: string;
}

const MAX_TERMINAL_FLOWS_PER_SESSION = 32;
const PLACEHOLDER_CLIENT_IDS = new Set([
  '',
  'quest-unconfigured-client',
  'changeme',
  'placeholder',
]);

function isConfiguredAppClientId(clientId: string | undefined): boolean {
  const trimmed = clientId?.trim() ?? '';
  return trimmed.length >= 6 && !PLACEHOLDER_CLIENT_IDS.has(trimmed.toLowerCase());
}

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
  // Keyed by `${sessionId}\0${initiatorId}` -> requestId -> terminal state.
  const terminalFlowStates = new Map<string, Map<string, Exclude<IsolatedFlowLifecycleState, 'pending'>>>();
  // Keyed by `${sessionId}\0${initiatorId}` -> set of one-shot requestIds already used (forbids reuse).
  const usedRequestIds = new Map<string, Set<string>>();

  let serverSelfCred: KernelPeerCredentials | undefined;
  let activeFlow: ActiveFlowBinding | undefined;
  let startingFlow = false;
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let autoPollTimer: ReturnType<typeof setInterval> | undefined;

  function toFlowOwnerKey(sessionId: string, initiatorId: string): string {
    return `${sessionId}\0${initiatorId}`;
  }

  function hasUsedRequestId(sessionId: string, initiatorId: string, requestId: string): boolean {
    const ownerKey = toFlowOwnerKey(sessionId, initiatorId);
    return usedRequestIds.get(ownerKey)?.has(requestId) === true
      || terminalFlowStates.get(ownerKey)?.has(requestId) === true;
  }

  function markRequestIdUsed(sessionId: string, initiatorId: string, requestId: string | undefined): void {
    if (!requestId) return;
    const ownerKey = toFlowOwnerKey(sessionId, initiatorId);
    let set = usedRequestIds.get(ownerKey);
    if (!set) {
      set = new Set<string>();
      usedRequestIds.set(ownerKey, set);
    }
    set.add(requestId);
  }

  function recordTerminalFlowState(
    sessionId: string,
    initiatorId: string,
    requestId: string | undefined,
    state: Exclude<IsolatedFlowLifecycleState, 'pending'>,
  ): void {
    if (!requestId) return;
    markRequestIdUsed(sessionId, initiatorId, requestId);
    const ownerKey = toFlowOwnerKey(sessionId, initiatorId);
    let perOwner = terminalFlowStates.get(ownerKey);
    if (!perOwner) {
      perOwner = new Map<string, Exclude<IsolatedFlowLifecycleState, 'pending'>>();
      terminalFlowStates.set(ownerKey, perOwner);
    }
    if (perOwner.size >= MAX_TERMINAL_FLOWS_PER_SESSION && !perOwner.has(requestId)) {
      const oldestKey = perOwner.keys().next().value;
      if (oldestKey !== undefined) {
        perOwner.delete(oldestKey);
      }
    }
    perOwner.set(requestId, state);
  }

  function evaluatePeer(
    selfCred: KernelPeerCredentials,
    peerCred: KernelPeerCredentials,
    overrides?: {
      readonly trustedHostAttested?: boolean;
      readonly humanVerified?: boolean;
    },
  ): PeerIsolationDecision {
    if (options.evaluatePeerPolicy) {
      return options.evaluatePeerPolicy({ selfCred, peerCred });
    }
    const trustedHostAttested = overrides?.trustedHostAttested !== undefined
      ? overrides.trustedHostAttested
      : options.isTrustedHostAttested
        ? options.isTrustedHostAttested(peerCred) === true
        : false;
    const humanVerified = overrides?.humanVerified !== undefined
      ? overrides.humanVerified
      : options.isHumanVerificationVerified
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
      statSecretStoreDir: options.statSecretStoreDir,
    }).decision;
  }

  // Never derive a Quest human session from OS UID alone.
  // Production must explicitly supply either `sessionAttestor` or both a trusted
  // session resolver and liveness verifier.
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
    if (closed || !ctx || !serverSelfCred) {
      return false;
    }
    if (revokedSessions.has(ctx.sessionId)) {
      return false;
    }
    const bound = boundSessions.get(ctx.sessionId);
    if (!bound || bound.initiatorId !== ctx.initiatorId) {
      return false;
    }
    if (ctx.attestedByOs) {
      if (options.isSessionLive && !options.isSessionLive(ctx)) {
        return false;
      }
      const decision = evaluatePeer(serverSelfCred, ctx.peerCred, {
        trustedHostAttested: true,
        humanVerified: ctx.humanVerifiedAtRequest === true,
      });
      return decision.allowed && decision.humanVerified;
    }
    if (!options.resolvePeerSession || !options.isSessionLive) {
      return false;
    }
    if (!options.isSessionLive(ctx)) {
      return false;
    }
    const decision = evaluatePeer(serverSelfCred, ctx.peerCred);
    return decision.allowed && decision.humanVerified;
  }

  async function reverifyAttestedContextIfConfigured(ctx: BoundPeerContext): Promise<boolean> {
    if (!isLiveBoundContext(ctx)) return false;
    if (!ctx.attestedByOs || !options.sessionAttestor) return true;
    if (
      ctx.subjectPid === undefined
      || ctx.subjectStartTimeTicks === undefined
      || ctx.desktopSessionId === undefined
      || ctx.sessionUid === undefined
    ) {
      return false;
    }
    // The per-request client helper has already exited; re-verify the stable desktop
    // subject (PID+start time) and the logind session instead of the helper PID.
    const live = await options.sessionAttestor.verifySubjectLive({
      subjectPid: ctx.subjectPid,
      subjectStartTimeTicks: ctx.subjectStartTimeTicks,
      uid: ctx.sessionUid,
      desktopSessionId: ctx.desktopSessionId,
    });
    return live && !closed && !revokedSessions.has(ctx.sessionId);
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

  // Internal guarded channel that fails closed if no real promptChannel was configured
  // or if the desktop session became inactive/locked/revoked during upstream HTTP awaits.
  const guardedPromptChannel: ProtectedPromptChannel = {
    async open(prompt) {
      if (!options.promptChannel) {
        throw new Error('protected_prompt_channel_missing');
      }
      const ctx = sessionContextStorage.getStore();
      if (!ctx || !(await reverifyAttestedContextIfConfigured(ctx))) {
        throw new Error('session_no_longer_live');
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
    tokenStore: options.tokenStore,
    verifyLiveSessionBeforeCommit: async (sessionId, initiatorId) => {
      const ctx = sessionContextStorage.getStore();
      if (!ctx || ctx.sessionId !== sessionId || ctx.initiatorId !== initiatorId) {
        return false;
      }
      return reverifyAttestedContextIfConfigured(ctx);
    },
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
      // Re-verify live session, OS desktop attestation, isolation, and revocation before polling.
      if (!(await reverifyAttestedContextIfConfigured(target))) {
        if (activeFlow?.flowId === target.flowId) {
          recordTerminalFlowState(target.sessionId, target.initiatorId, target.requestId, 'failed');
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
            recordTerminalFlowState(target.sessionId, target.initiatorId, target.requestId, terminalState);
          }
          if (activeFlow?.flowId === target.flowId) {
            activeFlow = undefined;
            stopAutoPoll();
          }
        }
      } catch {
        // If isolation/session was revoked mid-await, drop only this exact flowId.
        if (!isLiveBoundContext(target) && activeFlow?.flowId === target.flowId) {
          recordTerminalFlowState(target.sessionId, target.initiatorId, target.requestId, 'failed');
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

    // Compute per-(sessionId, initiatorId) flow correlation state:
    // - When activeRequestId is explicitly queried: ONLY report the state bound to that exact ID
    //   (pending if currently active, or original ID + terminal state if finished). Unknown IDs
    //   return neither activeFlowRequestId nor activeFlowState (never leak another active ID or null).
    // - When activeRequestId is omitted: report the calling session's real active flow if any.
    const ownedActiveFlow =
      activeFlow && activeFlow.sessionId === ctx.sessionId && activeFlow.initiatorId === ctx.initiatorId
        ? activeFlow
        : undefined;
    const ownerKey = toFlowOwnerKey(ctx.sessionId, ctx.initiatorId);

    let flowCorrelation: {
      activeFlowRequestId?: string;
      activeFlowState?: IsolatedFlowLifecycleState;
    } = {};

    if (activeRequestId !== undefined) {
      if (ownedActiveFlow?.requestId === activeRequestId) {
        flowCorrelation = {
          activeFlowRequestId: activeRequestId,
          activeFlowState: 'pending',
        };
      } else {
        const queriedTerminal = terminalFlowStates.get(ownerKey)?.get(activeRequestId);
        if (queriedTerminal) {
          flowCorrelation = {
            activeFlowRequestId: activeRequestId,
            activeFlowState: queriedTerminal,
          };
        }
      }
    } else if (ownedActiveFlow?.requestId !== undefined) {
      flowCorrelation = {
        activeFlowRequestId: ownedActiveFlow.requestId,
        activeFlowState: 'pending',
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
      // Strict requestId correlation guard:
      // - Both undefined -> legacy-to-legacy cancel allowed.
      // - Both defined and equal -> exact requestId cancel allowed.
      // - One missing ID or IDs unequal -> MUST NOT cancel the active flow.
      if (activeFlow.requestId !== requestId) {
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
      recordTerminalFlowState(ctx.sessionId, ctx.initiatorId, flowToCancel.requestId, 'cancelled');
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

    // One-shot requestId semantics: forbid reusing any previously used/terminal requestId.
    if (requestId !== undefined && hasUsedRequestId(ctx.sessionId, ctx.initiatorId, requestId)) {
      return {
        version: 1,
        ok: true,
        method: 'github_auth.request_authorization',
        result: { status: 'failed' },
      };
    }

    markRequestIdUsed(ctx.sessionId, ctx.initiatorId, requestId);
    startingFlow = true;
    try {
      // Inspect existing active/reauth_required bindings owned by this verified principal.
      // When locked, UI hides account and sends `connect`; if a single binding already exists,
      // route safely through `startReauthentication` (pinning expectedHumanId/expectedLogin and
      // atomically replacing on match; rejecting account switches and preserving the old binding).
      // Multiple bindings for one principal are ambiguous -> fail closed.
      const refs = userService.listBindingRefs(ctx.sessionId, ctx.initiatorId);
      const existingBindings = refs.filter(
        (ref) => ref.status === 'active' || ref.status === 'reauth_required',
      );
      if (existingBindings.length > 1) {
        recordTerminalFlowState(ctx.sessionId, ctx.initiatorId, requestId, 'failed');
        return {
          version: 1,
          ok: true,
          method: 'github_auth.request_authorization',
          result: { status: 'failed' },
        };
      }

      let flow;
      if (existingBindings.length === 1) {
        flow = await userService.startReauthentication({
          bindingId: existingBindings[0]!.bindingId,
          sessionId: ctx.sessionId,
          initiatorId: ctx.initiatorId,
        });
      } else {
        flow = await userService.startAuthorization({
          sessionId: ctx.sessionId,
          initiatorId: ctx.initiatorId,
        });
      }

      // Re-check live session, OS desktop subject & logind, and isolation after await before activating flow.
      if (!(await reverifyAttestedContextIfConfigured(ctx))) {
        recordTerminalFlowState(ctx.sessionId, ctx.initiatorId, requestId, 'failed');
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
        ...ctx,
        flowId: flow.flowId,
        requestId,
      };
      startAutoPollIfConfigured();
      return {
        version: 1,
        ok: true,
        method: 'github_auth.request_authorization',
        result: { status: 'opened' },
      };
    } catch {
      recordTerminalFlowState(ctx.sessionId, ctx.initiatorId, requestId, 'failed');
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

      let ctx: BoundPeerContext;
      if (options.sessionAttestor) {
        const attestation = await options.sessionAttestor.attestPeer({ selfCred, peerCred });
        if (!attestation.attested || !attestation.session) {
          const findings = attestation.assessment.findings;
          const isPeerUntrusted =
            !findings.includes('same_uid_as_broker')
            && !findings.includes('proc_unreadable')
            && (
              findings.includes('untrusted_peer_exe')
              || findings.includes('untrusted_parent_exe')
              || findings.includes('shell_parent_detected')
              || findings.includes('process_traced')
              || findings.includes('forbidden_cgroup_slice')
            );
          return serializeBrokerIpcMessage({
            version: 1,
            ok: false,
            code: isPeerUntrusted ? 'peer_untrusted' : 'isolation_unverified',
          });
        }

        if (revokedSessions.has(attestation.session.sessionId)) {
          return serializeBrokerIpcMessage({
            version: 1,
            ok: false,
            code: 'human_verification_required',
          });
        }

        const isInteractiveAuthRequest =
          parsed.request.method === 'github_auth.request_authorization'
          && (parsed.request.action === 'connect' || parsed.request.action === 'reauthenticate');
        const verifyActionName =
          parsed.request.method === 'github_auth.get_status'
            ? 'github_auth.get_status'
            : `github_auth.${parsed.request.action}`;

        let humanVerified = false;
        let interactiveHumanVerificationNeededOnly = false;
        if (options.humanVerificationProvider) {
          const hvResult = await options.humanVerificationProvider.verify({
            tier: 'routine',
            action: verifyActionName,
            // Bind OS verification to the stable trusted desktop parent, never the ephemeral helper.
            peerCred: { ...peerCred, pid: attestation.session.subjectPid },
            startTimeTicks: attestation.session.subjectStartTimeTicks,
            sessionId: attestation.session.sessionId,
            allowUserInteraction: isInteractiveAuthRequest,
          });
          humanVerified = hvResult.verified === true;
          interactiveHumanVerificationNeededOnly =
            !humanVerified
            && parsed.request.method === 'github_auth.get_status'
            && options.humanVerificationProvider.backend !== 'disabled'
            && hvResult.reason === 'interaction_required';
          // Re-verify stable desktop subject, logind session, and revocation after OS auth await.
          if (humanVerified || interactiveHumanVerificationNeededOnly) {
            if (closed || revokedSessions.has(attestation.session.sessionId)) {
              return serializeBrokerIpcMessage({
                version: 1,
                ok: false,
                code: 'human_verification_required',
              });
            }
            const subjectStillLive = await options.sessionAttestor.verifySubjectLive({
              subjectPid: attestation.session.subjectPid,
              subjectStartTimeTicks: attestation.session.subjectStartTimeTicks,
              uid: attestation.desktopSession?.uid ?? peerCred.uid,
              desktopSessionId: attestation.session.desktopSessionId,
            });
            if (!subjectStillLive) {
              return serializeBrokerIpcMessage({
                version: 1,
                ok: false,
                code: 'isolation_unverified',
              });
            }
            if (closed || revokedSessions.has(attestation.session.sessionId)) {
              return serializeBrokerIpcMessage({
                version: 1,
                ok: false,
                code: 'human_verification_required',
              });
            }
          }
        } else if (attestation.assessment.requiresOsHumanVerification) {
          // Same-UID agent residual risk requires OS-level Polkit/PAM verification; fail closed.
          humanVerified = false;
        } else if (options.isHumanVerificationVerified) {
          humanVerified = options.isHumanVerificationVerified(peerCred) === true;
        }

        const candidateCtx: BoundPeerContext = {
          sessionId: attestation.session.sessionId,
          initiatorId: attestation.session.initiatorId,
          peerCred,
          attestedByOs: true,
          startTimeTicks: attestation.session.startTimeTicks,
          subjectPid: attestation.session.subjectPid,
          subjectStartTimeTicks: attestation.session.subjectStartTimeTicks,
          desktopSessionId: attestation.session.desktopSessionId,
          sessionUid: attestation.desktopSession?.uid,
          requiresOsHumanVerification: attestation.assessment.requiresOsHumanVerification,
          humanVerifiedAtRequest: humanVerified,
        };
        const sessionLiveForHint = !options.isSessionLive || options.isSessionLive(candidateCtx);
        const canAdvertiseInteractiveHint =
          interactiveHumanVerificationNeededOnly
          && sessionLiveForHint
          && Boolean(options.promptChannel)
          && isConfiguredAppClientId(options.appClientId)
          && options.interactiveAuthReady !== false;

        const decision = evaluatePeer(selfCred, peerCred, {
          trustedHostAttested: true,
          humanVerified,
        });
        if (!decision.allowed) {
          const code =
            decision.reason === 'human_verification_required'
              ? 'human_verification_required'
              : decision.reason === 'peer_untrusted'
                ? 'peer_untrusted'
                : 'isolation_unverified';
          return serializeBrokerIpcMessage(
            code === 'human_verification_required' && canAdvertiseInteractiveHint
              ? {
                version: 1,
                ok: false,
                code: 'human_verification_required',
                interactiveHumanVerificationAvailable: true,
              }
              : {
                version: 1,
                ok: false,
                code,
              },
          );
        }
        if (!humanVerified || !decision.humanVerified) {
          return serializeBrokerIpcMessage(
            canAdvertiseInteractiveHint
              ? {
                version: 1,
                ok: false,
                code: 'human_verification_required',
                interactiveHumanVerificationAvailable: true,
              }
              : {
                version: 1,
                ok: false,
                code: 'human_verification_required',
              },
          );
        }

        ctx = candidateCtx;
        if (options.isSessionLive && !options.isSessionLive(ctx)) {
          return serializeBrokerIpcMessage({
            version: 1,
            ok: false,
            code: 'human_verification_required',
          });
        }
      } else {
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

        ctx = {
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

  function resolveExactBoundContext(
    sessionId: string,
    initiatorId: string,
  ): BoundPeerContext | undefined {
    if (
      closed
      || typeof sessionId !== 'string'
      || sessionId.trim().length === 0
      || typeof initiatorId !== 'string'
      || initiatorId.trim().length === 0
      || revokedSessions.has(sessionId)
    ) {
      return undefined;
    }
    const ctx = boundSessions.get(sessionId);
    if (!ctx || ctx.initiatorId !== initiatorId) {
      return undefined;
    }
    if (!isLiveBoundContext(ctx)) {
      return undefined;
    }
    return ctx;
  }

  function requireExactBoundContext(sessionId: string, initiatorId: string): BoundPeerContext {
    const ctx = resolveExactBoundContext(sessionId, initiatorId);
    if (!ctx) {
      throw new GitHubUserCredentialError(
        'untrusted_session',
        '当前会话未通过受信任人类身份核验或已失效',
      );
    }
    return ctx;
  }

  function wrapScopedTransportForInProcessChange(
    sessionId: string,
    initiatorId: string,
    inner: ChangeProviderTransport,
    kind: 'read' | 'write',
  ): ChangeProviderTransport {
    return async (request) => {
      const rejectClosed = (message: string): never => {
        if (kind === 'write') {
          throw new ChangeWriteRejected(message);
        }
        throw new GitHubUserCredentialError('untrusted_session', message);
      };

      const ctx = resolveExactBoundContext(sessionId, initiatorId);
      if (!ctx) {
        rejectClosed('人类会话未绑定或已撤销，已阻止操作');
      }
      const subjectLive = await reverifyAttestedContextIfConfigured(ctx!);
      if (!subjectLive) {
        rejectClosed('OS 桌面会话已锁屏、退出或撤销，已阻止操作');
      }
      const liveCtx = resolveExactBoundContext(sessionId, initiatorId);
      if (!liveCtx) {
        rejectClosed('人类会话在复验后已失效，已阻止操作');
      }
      return sessionContextStorage.run(liveCtx!, () => inner(request));
    };
  }

  const inProcessSessionVerifier: TrustedInProcessSessionVerifier = Object.freeze({
    hasAnyLiveBoundSession(): boolean {
      if (closed) return false;
      for (const ctx of boundSessions.values()) {
        if (isLiveBoundContext(ctx)) {
          return true;
        }
      }
      return false;
    },
    isSessionBoundAndLive(session: TrustedPeerSessionIdentity): boolean {
      if (!session) return false;
      return resolveExactBoundContext(session.sessionId, session.initiatorId) !== undefined;
    },
    async verifySessionSubjectLive(session: TrustedPeerSessionIdentity): Promise<boolean> {
      if (!session) return false;
      const ctx = resolveExactBoundContext(session.sessionId, session.initiatorId);
      if (!ctx) return false;
      return reverifyAttestedContextIfConfigured(ctx);
    },
  });

  const rejectForbiddenInChangeContext = (): never => {
    throw new GitHubUserCredentialError(
      'operation_forbidden_in_change_context',
      '同进程变更凭据适配仅允许受限只读与授权操作，禁止设备注册或解绑',
    );
  };

  const inProcessChangeUserServiceImpl: GitHubUserCredentialService = {
    getIsolationStatus() {
      return userService.getIsolationStatus();
    },
    async startAuthorization() {
      return rejectForbiddenInChangeContext();
    },
    async pollAuthorization() {
      return rejectForbiddenInChangeContext();
    },
    async cancelAuthorization() {
      return rejectForbiddenInChangeContext();
    },
    getFlowStatus() {
      return undefined;
    },
    async startReauthentication() {
      return rejectForbiddenInChangeContext();
    },
    async unbind() {
      return rejectForbiddenInChangeContext();
    },
    getBindingRef(bindingId, sessionId, initiatorId) {
      const ctx = requireExactBoundContext(sessionId, initiatorId);
      return sessionContextStorage.run(ctx, () =>
        userService.getBindingRef(bindingId, sessionId, initiatorId),
      );
    },
    listBindingRefs(sessionId, initiatorId) {
      const ctx = requireExactBoundContext(sessionId, initiatorId);
      return sessionContextStorage.run(ctx, () =>
        userService.listBindingRefs(sessionId, initiatorId),
      );
    },
    async verifyRepositoryAccess(request) {
      const ctx = requireExactBoundContext(request.sessionId, request.initiatorId);
      if (!(await reverifyAttestedContextIfConfigured(ctx))) {
        throw new GitHubUserCredentialError('untrusted_session', 'OS 桌面会话已锁屏、退出或撤销');
      }
      const liveCtx = requireExactBoundContext(request.sessionId, request.initiatorId);
      return sessionContextStorage.run(liveCtx, () => userService.verifyRepositoryAccess(request));
    },
    createScopedReadTransport(request) {
      const ctx = requireExactBoundContext(request.sessionId, request.initiatorId);
      const inner = sessionContextStorage.run(ctx, () =>
        userService.createScopedReadTransport(request),
      );
      return wrapScopedTransportForInProcessChange(
        request.sessionId,
        request.initiatorId,
        inner,
        'read',
      );
    },
    authorizePullRequestApproval(request) {
      const ctx = requireExactBoundContext(request.sessionId, request.initiatorId);
      const inner = sessionContextStorage.run(ctx, () =>
        userService.authorizePullRequestApproval(request),
      );
      if (!inner) return undefined;
      return wrapScopedTransportForInProcessChange(
        request.sessionId,
        request.initiatorId,
        inner,
        'write',
      );
    },
    authorizePullRequestUserMerge(request) {
      const ctx = requireExactBoundContext(request.sessionId, request.initiatorId);
      const inner = sessionContextStorage.run(ctx, () =>
        userService.authorizePullRequestUserMerge(request),
      );
      if (!inner) return undefined;
      return wrapScopedTransportForInProcessChange(
        request.sessionId,
        request.initiatorId,
        inner,
        'write',
      );
    },
  };
  const inProcessChangeUserService: GitHubUserCredentialService = Object.freeze(
    inProcessChangeUserServiceImpl,
  );

  function resolveExactAttestedOsContext(
    input: ResolveVerifiedHumanSessionInput | undefined,
  ): BoundPeerContext | undefined {
    if (
      closed
      || !input
      || typeof input.osSessionId !== 'string'
      || input.osSessionId.trim().length === 0
      || typeof input.desktopSessionId !== 'string'
      || input.desktopSessionId.trim().length === 0
      || typeof input.uid !== 'number'
      || !Number.isSafeInteger(input.uid)
      || input.uid < 0
      || typeof input.subjectPid !== 'number'
      || !Number.isSafeInteger(input.subjectPid)
      || input.subjectPid <= 0
      || typeof input.subjectStartTimeTicks !== 'string'
      || input.subjectStartTimeTicks.trim().length === 0
      || revokedSessions.has(input.osSessionId)
    ) {
      return undefined;
    }

    // Exact OS session lookup only — NEVER guess first entry or scan by UID.
    const ctx = boundSessions.get(input.osSessionId);
    if (
      !ctx
      || ctx.attestedByOs !== true
      || ctx.desktopSessionId !== input.desktopSessionId
      || ctx.sessionUid !== input.uid
      || ctx.subjectPid !== input.subjectPid
      || ctx.subjectStartTimeTicks !== input.subjectStartTimeTicks
    ) {
      return undefined;
    }

    if (!isLiveBoundContext(ctx)) {
      return undefined;
    }
    return ctx;
  }

  function resolveVerifiedHumanSession(
    input: ResolveVerifiedHumanSessionInput,
  ): VerifiedHumanSessionResolution | undefined {
    const ctx = resolveExactAttestedOsContext(input);
    if (!ctx) return undefined;

    return sessionContextStorage.run(ctx, () => {
      try {
        const refs = userService.listBindingRefs(ctx.sessionId, ctx.initiatorId);
        const activeRefs = refs.filter((ref) => ref.status === 'active');
        // Strictly require a unique active binding; never guess when 0 or >1.
        if (activeRefs.length !== 1) {
          return undefined;
        }
        const activeBinding = activeRefs[0]!;
        return Object.freeze({
          osSessionId: ctx.sessionId,
          initiatorId: ctx.initiatorId,
          humanId: activeBinding.humanId,
          humanLogin: activeBinding.humanLogin,
          bindingId: activeBinding.bindingId,
          authorizedRepositories: Object.freeze([...activeBinding.authorizedRepositories]),
        });
      } catch {
        return undefined;
      }
    });
  }

  async function resolveVerifiedHumanBinding(
    input: ResolveVerifiedHumanBindingInput,
  ): Promise<VerifiedHumanBindingResolution | undefined> {
    if (
      !input
      || typeof input.repository !== 'string'
      || input.repository.trim().length === 0
    ) {
      return undefined;
    }

    const ctx = resolveExactAttestedOsContext(input);
    if (!ctx) {
      return undefined;
    }

    if (!(await reverifyAttestedContextIfConfigured(ctx))) {
      return undefined;
    }
    const liveCtx = resolveExactBoundContext(ctx.sessionId, ctx.initiatorId);
    if (!liveCtx) {
      return undefined;
    }

    return sessionContextStorage.run(liveCtx, async () => {
      try {
        const refs = userService.listBindingRefs(liveCtx.sessionId, liveCtx.initiatorId);
        const activeRefs = refs.filter((ref) => ref.status === 'active');
        // Never guess when there is no unique active binding for this exact OS session.
        if (activeRefs.length !== 1) {
          return undefined;
        }
        const activeBinding = activeRefs[0]!;
        const access = await userService.verifyRepositoryAccess({
          bindingId: activeBinding.bindingId,
          sessionId: liveCtx.sessionId,
          initiatorId: liveCtx.initiatorId,
          repository: input.repository,
        });
        // Re-verify live context after async controlled GET /repos/<owner>/<name>.
        if (
          closed
          || revokedSessions.has(liveCtx.sessionId)
          || !isLiveBoundContext(liveCtx)
          || !access.canApprove
          || access.archived
          || access.disabled
          || typeof access.repositoryId !== 'string'
          || access.repositoryId.trim().length === 0
        ) {
          return undefined;
        }
        return Object.freeze({
          sessionId: liveCtx.sessionId,
          initiatorId: liveCtx.initiatorId,
          humanId: activeBinding.humanId,
          humanLogin: activeBinding.humanLogin,
          bindingId: activeBinding.bindingId,
          repository: access.repository,
          repositoryId: access.repositoryId,
          canApprove: access.canApprove,
        });
      } catch {
        return undefined;
      }
    });
  }

  return {
    socketPath: server.socketPath,
    selfCred: server.selfCred,
    activeFlowId: () => activeFlow?.flowId,
    githubUserService: inProcessChangeUserService,
    sessionVerifier: inProcessSessionVerifier,
    resolveVerifiedHumanSession,
    resolveVerifiedHumanBinding,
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
      if (!ctx || ctx.initiatorId !== session.initiatorId || !(await reverifyAttestedContextIfConfigured(ctx))) {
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
      options.humanVerificationProvider?.invalidateSession(sessionId);
      if (activeFlow?.sessionId === sessionId) {
        recordTerminalFlowState(sessionId, activeFlow.initiatorId, activeFlow.requestId, 'cancelled');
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
        options.humanVerificationProvider?.clear();
        if (activeFlow) {
          recordTerminalFlowState(activeFlow.sessionId, activeFlow.initiatorId, activeFlow.requestId, 'cancelled');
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
