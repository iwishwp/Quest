import type { HighRiskOperation } from '../core/isolation.js';
import {
  createTrustedPemImportFromHostSelectedFile,
  GitHubAppsCredentialService,
  GitHubAppSecurityError,
  sanitizeErrorMessage,
  type GitHubHttpClient,
  type TrustedPemSource,
} from '../github-apps/index.js';
import {
  GitHubBotSetupService,
  type GitHubBotBindingRef,
  type GitHubBotCommitIdentity,
} from '../github-apps/bot-setup.js';
import {
  parseBotBrokerIpcRequest,
  sanitizeGitHubBotBindingRef,
  sanitizeGitHubBotOperationResult,
  sanitizeGitHubBotStatus,
  serializeBotBrokerIpcMessage,
  type BotBrokerIpcErrorCode,
  type GitHubBotOperationResult,
} from './bot-protocol.js';
import type { BotGateLiveRecheckRequest, BotIsolationGate } from './linux-deploy-runtime.js';
import {
  evaluateLinuxPeerIsolation,
  startLinuxPeerCredServer,
  type LinuxPeerCredServerHandle,
} from './linux-peercred.js';
import type { KernelPeerCredentials, PeerIsolationDecision } from './types.js';

export interface TrustedBotPeerSession {
  readonly sessionId: string;
  readonly initiatorId: string;
}

export type HighRiskBotOperation = 'import_bind' | 'rotate_key' | 'unbind';

export interface HighRiskVerificationContext {
  readonly operation: HighRiskBotOperation;
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly profileId: string;
  readonly bindingId?: string;
}

export interface IsolatedGitHubBotHostOptions {
  readonly socketPath: string;
  readonly socketModeOctal?: string;
  readonly helperBinaryPath: string;
  readonly http: GitHubHttpClient;
  readonly appsService?: GitHubAppsCredentialService;
  /**
   * Optional strict PEM importer injected by the standalone broker host
   * for legacy/dev path-based fixtures.
   */
  readonly pemImporter?: (hostSelectedPemPath: string) => Promise<TrustedPemSource>;
  /**
   * Production controlled staging importer: resolves `github-app-<appId>.pem` strictly
   * inside the broker's dedicated `0700` staging directory using ONLY the confirmed
   * target `appId` (on import) or the server-side existing binding's `appId` (on rotate).
   * When set, `bot-host` NEVER accepts or falls back to arbitrary `hostSelectedPemPath`.
   */
  readonly stagedPemImporter?: (context: {
    readonly operation: 'import_bind' | 'rotate_key';
    readonly appId: number;
  }) => Promise<TrustedPemSource>;
  readonly secretStoreDir?: string;
  readonly expectedBrokerUid?: number;
  readonly trustedClientUids?: readonly number[];
  readonly trustedClientExePaths?: readonly string[];
  readonly isTrustedHostAttested?: (peerCred: KernelPeerCredentials) => boolean;
  readonly isHumanVerificationVerified?: (peerCred: KernelPeerCredentials) => boolean;
  /**
   * High-risk system verification check (e.g. Polkit / Touch ID / Windows Hello)
   * required for importing/replacing PEM, rotating keys, or unbinding a GitHub App.
   * MUST be explicitly provided and return true for each high-risk operation;
   * omitting it ALWAYS fails closed (`human_verification_required`) and NEVER
   * falls back to ordinary session/routine human verification.
   */
  readonly isHighRiskHumanVerified?: (
    peerCred: KernelPeerCredentials,
    context: HighRiskVerificationContext,
  ) => boolean;
  readonly resolvePeerSession?: (peerCred: KernelPeerCredentials) => TrustedBotPeerSession | undefined;
  readonly isSessionLive?: (input: TrustedBotPeerSession & { readonly peerCred: KernelPeerCredentials }) => boolean;
  /**
   * Track-D isolation & human-verification gate (`createBotIsolationGate`).
   * When provided, every Bot operation is verified through the real Track-D gate:
   * - `get_status` runs routine non-interactive verification (never prompts).
   * - High-risk operations (`import_bind`, `rotate_key`, `unbind`) invoke fresh
   *   per-operation OS-level verification (`highRiskOperation` set, never cached)
   *   and re-check session revocation before every write.
   */
  readonly isolationGate?: BotIsolationGate;
  /**
   * Optional peer policy for passive cross-process non-secret Bot identity projection
   * (`github_bot.get_identity_projection`), e.g. allowing the separate Quest Daemon
   * process to read only non-secret `GitHubBotBindingRef` / `commitIdentity` over
   * `SO_PEERCRED` without exposing private keys or popping up interactive OS auth.
   * When omitted, falls back to `isolationGate` (non-interactive) or `evaluatePeer`+`resolveLiveSession`.
   */
  readonly evaluateProjectionPeer?: (input: {
    readonly selfCred: KernelPeerCredentials;
    readonly peerCred: KernelPeerCredentials;
  }) => PeerIsolationDecision | Promise<PeerIsolationDecision>;
  readonly now?: () => number;
  /**
   * Programmatic test-only policy evaluator.
   * NEVER wired to environment variables, CLI flags, or IPC payload fields.
   */
  readonly evaluatePeerPolicy?: (input: {
    readonly selfCred: KernelPeerCredentials;
    readonly peerCred: KernelPeerCredentials;
  }) => PeerIsolationDecision;
}

export interface IsolatedGitHubBotHostHandle {
  readonly socketPath: string;
  readonly selfCred: KernelPeerCredentials;
  readonly appsService: GitHubAppsCredentialService;
  getBindingRefForProfile(profileId: string): GitHubBotBindingRef | undefined;
  getCommitIdentityForProfile(profileId: string): GitHubBotCommitIdentity | undefined;
  listActiveBindingRefs(): readonly GitHubBotBindingRef[];
  revokeSession(sessionId: string): void;
  close(): Promise<void>;
}

/**
 * Independent OS-isolated GitHub Bot Broker Host (Line B).
 *
 * Reuses `GitHubAppsCredentialService` and Linux kernel `SO_PEERCRED` IPC without
 * altering the human Device Flow host or merge flow.
 *
 * Security invariants:
 * - Private keys (PEM) are read exclusively inside the broker from a host-selected regular file
 *   (symlinks rejected) and never returned in responses, errors, or logs.
 * - High-risk operations (import/bind, rotate key, unbind) require verified isolation,
 *   live human session, and high-risk system-level human verification.
 * - Outputs only non-secret GitHubBotBindingRef and GitHubBotCommitIdentity.
 */
export async function startIsolatedGitHubBotHost(
  options: IsolatedGitHubBotHostOptions,
): Promise<IsolatedGitHubBotHostHandle> {
  const now = options.now ?? (() => Date.now());
  const importPemFromPath = options.pemImporter ?? createTrustedPemImportFromHostSelectedFile;
  const revokedSessions = new Set<string>();
  const inFlightProfiles = new Set<string>();
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const appsService =
    options.appsService
    ?? new GitHubAppsCredentialService({
      isolation: {
        platform: process.platform,
        mechanism: 'broker-process-verified',
        verified: true,
        detail: 'isolated-github-bot-host',
      },
      http: options.http,
      now,
    });

  const setupService = new GitHubBotSetupService({
    appsService,
    http: options.http,
    now,
  });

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

  function resolveLiveSession(peerCred: KernelPeerCredentials): TrustedBotPeerSession | undefined {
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
    if (revokedSessions.has(resolved.sessionId)) {
      return undefined;
    }
    if (!options.isSessionLive({ ...resolved, peerCred })) {
      return undefined;
    }
    return resolved;
  }

  function mapSecurityErrorToResult(error: unknown): GitHubBotOperationResult {
    if (error instanceof GitHubAppSecurityError) {
      if (error.code === 'ISOLATION_UNAVAILABLE') {
        return sanitizeGitHubBotOperationResult({
          status: 'unavailable',
          code: error.code,
          message: sanitizeErrorMessage(error),
        });
      }
      if (error.code === 'SESSION_INVALID') {
        return sanitizeGitHubBotOperationResult({
          status: 'locked',
          code: 'human_verification_required',
          message: sanitizeErrorMessage(error),
        });
      }
      return sanitizeGitHubBotOperationResult({
        status: 'rejected',
        code: error.code,
        message: sanitizeErrorMessage(error),
      });
    }
    return { status: 'failed', message: '操作失败，请稍后重试' };
  }

  function mapDecisionToIpcError(decision: PeerIsolationDecision): BotBrokerIpcErrorCode {
    if (decision.reason === 'human_verification_required') {
      return 'human_verification_required';
    }
    if (decision.reason === 'peer_untrusted') {
      return 'peer_untrusted';
    }
    return 'isolation_unverified';
  }

  async function verifyGateSessionForRead(
    selfCred: KernelPeerCredentials,
    peerCred: KernelPeerCredentials,
    action: 'bot.get_status' | 'bot.get_identity_projection',
  ): Promise<
    | { readonly ok: true }
    | {
      readonly ok: false;
      readonly code: BotBrokerIpcErrorCode;
      readonly interactiveHumanVerificationAvailable?: boolean;
    }
  > {
    const gateDecision = await options.isolationGate!.verifyPeerForBotOperation({
      selfCred,
      peerCred,
      tier: 'routine',
      action,
      allowUserInteraction: false,
    });
    if (closed) {
      return { ok: false, code: 'service_unavailable' };
    }
    const attestedSession = gateDecision.attestation.session;
    const validSessionId =
      attestedSession && typeof attestedSession.sessionId === 'string' && attestedSession.sessionId.trim().length > 0
        ? attestedSession.sessionId
        : undefined;
    if (!gateDecision.allowed) {
      const code = mapDecisionToIpcError(gateDecision.decision);
      const canAdvertiseInteractive =
        action === 'bot.get_status'
        && code === 'human_verification_required'
        && gateDecision.attestation.attested === true
        && Boolean(validSessionId)
        && !revokedSessions.has(validSessionId!)
        && gateDecision.humanVerification?.reason === 'interaction_required';
      return canAdvertiseInteractive
        ? { ok: false, code: 'human_verification_required', interactiveHumanVerificationAvailable: true }
        : { ok: false, code };
    }
    if (!validSessionId) {
      return { ok: false, code: 'human_verification_required' };
    }
    if (revokedSessions.has(validSessionId)) {
      return { ok: false, code: 'human_verification_required' };
    }
    return { ok: true };
  }

  function mapHighRiskBotOpToCore(op: HighRiskBotOperation): HighRiskOperation {
    if (op === 'import_bind') return 'import_key';
    if (op === 'rotate_key') return 'rotate_key';
    return 'revoke_binding';
  }

  function assertHighRiskWriteLive(params: {
    readonly selfCred: KernelPeerCredentials;
    readonly peerCred: KernelPeerCredentials;
    readonly pinnedSession: TrustedBotPeerSession;
    readonly context: HighRiskVerificationContext;
    readonly verifiedByIsolationGate?: boolean;
    readonly expectedTargetBinding?: {
      readonly bindingId: string;
      readonly version: number;
      readonly profileId: string;
    };
  }): void {
    if (closed) {
      throw new GitHubAppSecurityError('ISOLATION_UNAVAILABLE', '凭据宿主已关闭，已阻止写入');
    }
    if (revokedSessions.has(params.pinnedSession.sessionId)) {
      throw new GitHubAppSecurityError('SESSION_INVALID', '原人类会话已撤销，已阻止写入');
    }

    if (!params.verifiedByIsolationGate) {
      const liveDecision = evaluatePeer(params.selfCred, params.peerCred);
      if (!liveDecision.allowed) {
        if (liveDecision.reason === 'human_verification_required') {
          throw new GitHubAppSecurityError('SESSION_INVALID', '缺少系统级真人核验，已阻止写入');
        }
        throw new GitHubAppSecurityError('ISOLATION_UNAVAILABLE', '隔离边界已失效，已阻止写入');
      }

      const liveSession = resolveLiveSession(params.peerCred);
      if (
        !liveSession
        || liveSession.sessionId !== params.pinnedSession.sessionId
        || liveSession.initiatorId !== params.pinnedSession.initiatorId
      ) {
        throw new GitHubAppSecurityError('SESSION_INVALID', '人类会话已失效或主体已变更，已阻止写入');
      }

      // B1: High-risk operations MUST have explicit positive high-risk verification.
      // NEVER fall back to routine `decision.humanVerified`, ordinary session, or renderer flags.
      const highRiskOk =
        typeof options.isHighRiskHumanVerified === 'function'
        && options.isHighRiskHumanVerified(params.peerCred, params.context) === true;
      if (!highRiskOk) {
        throw new GitHubAppSecurityError(
          'SESSION_INVALID',
          '缺少本次高风险操作的独立系统级核验，已拒绝执行',
        );
      }
    }

    if (params.expectedTargetBinding) {
      const liveBinding = appsService.getBinding(params.expectedTargetBinding.bindingId);
      if (
        !liveBinding
        || liveBinding.status !== 'active'
        || liveBinding.version !== params.expectedTargetBinding.version
        || liveBinding.profileId !== params.expectedTargetBinding.profileId
      ) {
        throw new GitHubAppSecurityError(
          'BINDING_NOT_ACTIVE',
          '目标绑定在核验期间已变更或失效，已阻止写入',
        );
      }
    }
  }

  const server: LinuxPeerCredServerHandle = await startLinuxPeerCredServer({
    socketPath: options.socketPath,
    socketModeOctal: options.socketModeOctal ?? '0600',
    helperBinaryPath: options.helperBinaryPath,
    async onRequest({ payload, peerCred, selfCred }) {
      if (closed) {
        return serializeBotBrokerIpcMessage({
          version: 1,
          ok: false,
          code: 'service_unavailable',
        });
      }

      const parsed = parseBotBrokerIpcRequest(payload);
      if (!parsed.ok) {
        return serializeBotBrokerIpcMessage({
          version: 1,
          ok: false,
          code: parsed.code,
        });
      }

      const req = parsed.request;

      if (req.method === 'github_bot.get_identity_projection') {
        if (options.evaluateProjectionPeer) {
          // Separate standalone Daemon projection policy (distinct from desktop human session).
          const projDecision = await options.evaluateProjectionPeer({ selfCred, peerCred });
          if (closed) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: false,
              code: 'service_unavailable',
            });
          }
          if (!projDecision.allowed) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: false,
              code: mapDecisionToIpcError(projDecision),
            });
          }
        } else if (options.isolationGate) {
          const readCheck = await verifyGateSessionForRead(
            selfCred,
            peerCred,
            'bot.get_identity_projection',
          );
          if (!readCheck.ok) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: false,
              code: readCheck.code,
            });
          }
        } else {
          const decision = evaluatePeer(selfCred, peerCred);
          if (!decision.allowed) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: false,
              code: mapDecisionToIpcError(decision),
            });
          }
          const session = resolveLiveSession(peerCred);
          if (!session) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: false,
              code: 'human_verification_required',
            });
          }
        }

        const activeRef = setupService.getActiveBindingRefByProfile(req.payload.profileId);
        const binding = activeRef ? sanitizeGitHubBotBindingRef(activeRef) ?? null : null;
        return serializeBotBrokerIpcMessage({
          version: 1,
          ok: true,
          method: 'github_bot.get_identity_projection',
          binding,
        });
      }

      if (req.method === 'github_bot.get_status') {
        if (options.isolationGate) {
          const readCheck = await verifyGateSessionForRead(
            selfCred,
            peerCred,
            'bot.get_status',
          );
          if (!readCheck.ok) {
            return serializeBotBrokerIpcMessage(
              readCheck.code === 'human_verification_required'
                && readCheck.interactiveHumanVerificationAvailable === true
                ? {
                  version: 1,
                  ok: false,
                  code: 'human_verification_required',
                  interactiveHumanVerificationAvailable: true,
                }
                : {
                  version: 1,
                  ok: false,
                  code: readCheck.code,
                },
            );
          }
        } else {
          const decision = evaluatePeer(selfCred, peerCred);
          if (!decision.allowed) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: false,
              code: mapDecisionToIpcError(decision),
            });
          }
          const session = resolveLiveSession(peerCred);
          if (!session) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: false,
              code: 'human_verification_required',
            });
          }
        }

        const status = sanitizeGitHubBotStatus(
          {
            platform: process.platform,
            state: 'ready',
            reason: 'ok',
            bindings: setupService.listActiveBindingRefs(),
            ...(options.stagedPemImporter ? { pemHandoffMode: 'broker_staged_app_id' as const } : {}),
          },
          process.platform,
        );
        return serializeBotBrokerIpcMessage({
          version: 1,
          ok: true,
          method: 'github_bot.get_status',
          status,
        });
      }

      if (req.method === 'github_bot.verify_human') {
        // Explicit user-triggered routine verification ONLY (never satisfies high-risk
        // import_bind / rotate_key / unbind, which always perform independent high_risk checks).
        if (!options.isolationGate) {
          return serializeBotBrokerIpcMessage({
            version: 1,
            ok: false,
            code: 'human_verification_required',
          });
        }

        const gateDecision = await options.isolationGate.verifyPeerForBotOperation({
          selfCred,
          peerCred,
          tier: 'routine',
          action: 'bot.get_status',
          allowUserInteraction: true,
        });
        if (closed) {
          return serializeBotBrokerIpcMessage({
            version: 1,
            ok: false,
            code: 'service_unavailable',
          });
        }
        if (!gateDecision.allowed) {
          if (gateDecision.humanVerification?.reason === 'cancelled') {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: true,
              method: 'github_bot.verify_human',
              result: {
                status: 'cancelled',
                code: 'cancelled',
                message: '已取消系统级真人核验',
              },
            });
          }
          return serializeBotBrokerIpcMessage({
            version: 1,
            ok: false,
            code: mapDecisionToIpcError(gateDecision.decision),
          });
        }

        const attestedSession = gateDecision.attestation.session;
        if (
          !attestedSession
          || typeof attestedSession.sessionId !== 'string'
          || attestedSession.sessionId.trim().length === 0
          || revokedSessions.has(attestedSession.sessionId)
        ) {
          return serializeBotBrokerIpcMessage({
            version: 1,
            ok: false,
            code: 'human_verification_required',
          });
        }

        // Confirm routine verification is actually readable non-interactively (prevents
        // fake success or infinite prompt loops when routine cache TTL is 0 or revoked).
        const liveReadRecheck = await verifyGateSessionForRead(
          selfCred,
          peerCred,
          'bot.get_status',
        );
        if (!liveReadRecheck.ok) {
          if (liveReadRecheck.code === 'human_verification_required') {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: true,
              method: 'github_bot.verify_human',
              result: {
                status: 'locked',
                code: 'routine_verification_not_cached',
                message: '系统核验已完成但未保持会话有效状态，请检查例行核验缓存策略后重试',
              },
            });
          }
          return serializeBotBrokerIpcMessage({
            version: 1,
            ok: false,
            code: liveReadRecheck.code,
          });
        }

        return serializeBotBrokerIpcMessage({
          version: 1,
          ok: true,
          method: 'github_bot.verify_human',
          result: { status: 'verified' },
        });
      }

      const operation: HighRiskBotOperation =
        req.method === 'github_bot.import_bind'
          ? 'import_bind'
          : req.method === 'github_bot.rotate_key'
            ? 'rotate_key'
            : 'unbind';
      const targetProfileId = req.payload.profileId;
      const targetBindingId =
        req.method === 'github_bot.import_bind' ? undefined : req.payload.bindingId;

      // Serialize mutations per profile BEFORE awaiting high-risk OS verification
      // so concurrent operations cannot mutate or replace the target while waiting on Polkit/PAM.
      if (inFlightProfiles.has(targetProfileId)) {
        return serializeBotBrokerIpcMessage({
          version: 1,
          ok: true,
          method: req.method,
          result: {
            status: 'rejected',
            code: 'PROFILE_CONFLICT',
            message: '该 AgentProfile 有正在进行的凭据变更，请等待完成后重试',
          },
        });
      }

      inFlightProfiles.add(targetProfileId);
      try {
        // Snapshot target binding and version BEFORE awaiting OS verification.
        let expectedExistingImport:
          | { readonly bindingId: string; readonly version: number; readonly profileId: string }
          | undefined;
        let expectedExistingTarget:
          | { readonly bindingId: string; readonly version: number; readonly profileId: string; readonly appId: number }
          | undefined;

        if (req.method === 'github_bot.import_bind') {
          const initialActive = appsService.getActiveBindingByProfile(targetProfileId);
          expectedExistingImport = initialActive
            ? {
              bindingId: initialActive.bindingId,
              version: initialActive.version,
              profileId: initialActive.profileId,
            }
            : undefined;
        } else {
          const existing = appsService.getBinding(req.payload.bindingId);
          expectedExistingTarget =
            existing && existing.status === 'active' && existing.profileId === targetProfileId
              ? {
                bindingId: existing.bindingId,
                version: existing.version,
                profileId: existing.profileId,
                appId: existing.appId,
              }
              : undefined;
        }

        let pinnedSession: TrustedBotPeerSession;
        let verifiedByIsolationGate = false;
        let pinnedGateRecheck: Omit<BotGateLiveRecheckRequest, 'selfCred' | 'peerCred'> | undefined;

        if (options.isolationGate) {
          const gateDecision = await options.isolationGate.verifyPeerForBotOperation({
            selfCred,
            peerCred,
            tier: 'high_risk',
            action: `bot.${operation}`,
            highRiskOperation: mapHighRiskBotOpToCore(operation),
            allowUserInteraction: true,
          });
          if (
            !gateDecision.allowed
            || !gateDecision.coreCheck.allowed
            || !gateDecision.coreCheck.highRiskVerified
            || !gateDecision.attestation.session
          ) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: false,
              code: mapDecisionToIpcError(gateDecision.decision),
            });
          }
          if (revokedSessions.has(gateDecision.attestation.session.sessionId)) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: false,
              code: 'human_verification_required',
            });
          }
          pinnedSession = Object.freeze({
            sessionId: gateDecision.attestation.session.sessionId,
            initiatorId: gateDecision.attestation.session.initiatorId,
          });
          pinnedGateRecheck = Object.freeze({
            subjectPid: gateDecision.attestation.session.subjectPid,
            subjectStartTimeTicks: gateDecision.attestation.session.subjectStartTimeTicks,
            uid: gateDecision.attestation.desktopSession?.uid ?? peerCred.uid,
            desktopSessionId: gateDecision.attestation.session.desktopSessionId,
            sessionId: gateDecision.attestation.session.sessionId,
            invalidationEpoch: gateDecision.invalidationEpoch,
          });
          verifiedByIsolationGate = true;
        } else {
          const decision = evaluatePeer(selfCred, peerCred);
          if (!decision.allowed) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: false,
              code: mapDecisionToIpcError(decision),
            });
          }
          const session = resolveLiveSession(peerCred);
          if (!session) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: false,
              code: 'human_verification_required',
            });
          }
          pinnedSession = Object.freeze({
            sessionId: session.sessionId,
            initiatorId: session.initiatorId,
          });
        }

        const highRiskContext: HighRiskVerificationContext = Object.freeze({
          operation,
          sessionId: pinnedSession.sessionId,
          initiatorId: pinnedSession.initiatorId,
          profileId: targetProfileId,
          ...(targetBindingId ? { bindingId: targetBindingId } : {}),
        });

        // B1: High-risk operations require explicit positive per-operation system verification.
        // When Track-D `isolationGate` is not attached, omitting `isHighRiskHumanVerified`
        // ALWAYS fails closed (`human_verification_required`).
        if (!verifiedByIsolationGate) {
          const highRiskVerified =
            typeof options.isHighRiskHumanVerified === 'function'
            && options.isHighRiskHumanVerified(peerCred, highRiskContext) === true;
          if (!highRiskVerified) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: false,
              code: 'human_verification_required',
            });
          }
        }

        const reverifyGateNonInteractive = async (): Promise<void> => {
          if (!verifiedByIsolationGate) return;
          if (
            !options.isolationGate
            || typeof options.isolationGate.reverifyLiveSubjectForBotWrite !== 'function'
            || !pinnedGateRecheck
          ) {
            throw new GitHubAppSecurityError(
              'ISOLATION_UNAVAILABLE',
              '隔离核验复查接口不可用，已阻止写入',
            );
          }
          const liveCheck = await options.isolationGate.reverifyLiveSubjectForBotWrite({
            selfCred,
            peerCred,
            ...pinnedGateRecheck,
          });
          if (!liveCheck.allowed) {
            if (liveCheck.reason === 'human_verification_required') {
              throw new GitHubAppSecurityError(
                'SESSION_INVALID',
                '桌面会话已锁屏、失活或已撤销，已阻止写入',
              );
            }
            throw new GitHubAppSecurityError(
              'ISOLATION_UNAVAILABLE',
              '隔离边界在写前复查中失效，已阻止写入',
            );
          }
        };

        if (req.method === 'github_bot.import_bind') {
          const assertLiveSync = () => {
            assertHighRiskWriteLive({
              selfCred,
              peerCred,
              pinnedSession,
              context: highRiskContext,
              verifiedByIsolationGate,
              expectedTargetBinding: expectedExistingImport,
            });
            const liveActive = appsService.getActiveBindingByProfile(targetProfileId);
            // If there was no active binding at start, ensure none was created concurrently.
            if (!expectedExistingImport && liveActive) {
              throw new GitHubAppSecurityError(
                'PROFILE_CONFLICT',
                '该 AgentProfile 在核验期间产生了新绑定，已阻止覆盖且未触碰暂存文件',
              );
            }
            // B2: Enforce caller-confirmed expected existing binding snapshot (empty vs exact bindingId+version)
            // BEFORE reading or deleting any staged PEM file.
            if (req.payload.expectedExistingBinding === null) {
              if (liveActive) {
                throw new GitHubAppSecurityError(
                  'PROFILE_CONFLICT',
                  '确认期间该 AgentProfile 已存在活跃绑定，禁止将首次导入降级为覆盖替换（未触碰暂存文件）',
                );
              }
            } else if (req.payload.expectedExistingBinding !== undefined) {
              if (
                !liveActive
                || liveActive.bindingId !== req.payload.expectedExistingBinding.bindingId
                || liveActive.version !== req.payload.expectedExistingBinding.version
              ) {
                throw new GitHubAppSecurityError(
                  'BINDING_NOT_ACTIVE',
                  '确认期间原有绑定已变更或版本漂移，已拒绝替换且未触碰暂存文件',
                );
              }
              if (req.payload.userConfirmedReplace !== true) {
                throw new GitHubAppSecurityError(
                  'CONFIRMATION_REQUIRED',
                  '替换已有绑定必须先完成受保护确认',
                );
              }
            } else if (options.stagedPemImporter) {
              throw new GitHubAppSecurityError(
                'CONFIRMATION_REQUIRED',
                '受控暂存导入必须显式声明确认时的原绑定状态（为空或绑定 ID 与版本）',
              );
            }
          };
          const assertLiveAsync = async () => {
            await reverifyGateNonInteractive();
            assertLiveSync();
          };

          try {
            // Re-verify non-interactively BEFORE reading sensitive PEM file.
            await assertLiveAsync();
            let pemSource: TrustedPemSource;
            if (options.stagedPemImporter) {
              if (req.payload.hostSelectedPemPath !== undefined) {
                throw new GitHubAppSecurityError(
                  'UNTRUSTED_PEM_SOURCE',
                  '生产隔离模式禁止传入任意本地 PEM 路径，请使用受控暂存副本 github-app-<AppID>.pem',
                );
              }
              if (req.payload.appId === undefined) {
                throw new GitHubAppSecurityError(
                  'IDENTITY_MISMATCH',
                  '受控暂存导入必须提供明确的 GitHub App ID，以便核对 github-app-<AppID>.pem',
                );
              }
              pemSource = await options.stagedPemImporter({
                operation: 'import_bind',
                appId: req.payload.appId,
              });
            } else {
              if (req.payload.pemSourceMode === 'broker_staged' || !req.payload.hostSelectedPemPath) {
                throw new GitHubAppSecurityError(
                  'ISOLATION_UNAVAILABLE',
                  '当前凭据服务未配置受控暂存导入目录，无法执行受控暂存导入',
                );
              }
              pemSource = await importPemFromPath(req.payload.hostSelectedPemPath);
            }
            // Re-verify non-interactively after PEM read and again right before saveBinding.
            await assertLiveAsync();
            const outcome = await setupService.importAndBindExistingApp({
              profileId: targetProfileId,
              role: req.payload.role,
              pemSource,
              expectedAppId: req.payload.appId,
              expectedClientId: req.payload.clientId,
              installationId: req.payload.installationId,
              repositories: req.payload.repositories.map((fullName) => ({ fullName })),
              userConfirmedReplace: req.payload.userConfirmedReplace,
              assertBeforeCommit: assertLiveAsync,
            });
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: true,
              method: 'github_bot.import_bind',
              result: sanitizeGitHubBotOperationResult(outcome),
            });
          } catch (error) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: true,
              method: 'github_bot.import_bind',
              result: mapSecurityErrorToResult(error),
            });
          }
        }

        if (req.method === 'github_bot.rotate_key') {
          if (!expectedExistingTarget) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: true,
              method: 'github_bot.rotate_key',
              result: {
                status: 'rejected',
                code: 'IDENTITY_MISMATCH',
                message: '绑定记录与目标 AgentProfile 不匹配或未启用',
              },
            });
          }
          try {
            const assertLiveSync = () => {
              assertHighRiskWriteLive({
                selfCred,
                peerCred,
                pinnedSession,
                context: highRiskContext,
                verifiedByIsolationGate,
                expectedTargetBinding: expectedExistingTarget,
              });
              if (
                req.payload.expectedBindingVersion !== undefined
                && expectedExistingTarget.version !== req.payload.expectedBindingVersion
              ) {
                throw new GitHubAppSecurityError(
                  'BINDING_NOT_ACTIVE',
                  '确认期间绑定版本已漂移，已拒绝轮换且未触碰暂存文件',
                );
              }
              if (options.stagedPemImporter && req.payload.expectedBindingVersion === undefined) {
                throw new GitHubAppSecurityError(
                  'CONFIRMATION_REQUIRED',
                  '受控暂存轮换必须显式声明确认时的原绑定版本',
                );
              }
            };
            const assertLiveAsync = async () => {
              await reverifyGateNonInteractive();
              assertLiveSync();
            };

            await assertLiveAsync();
            let pemSource: TrustedPemSource;
            if (options.stagedPemImporter) {
              if (req.payload.hostSelectedPemPath !== undefined) {
                throw new GitHubAppSecurityError(
                  'UNTRUSTED_PEM_SOURCE',
                  '生产隔离模式禁止传入任意本地 PEM 路径，轮换仅按服务端既有绑定读取 github-app-<AppID>.pem',
                );
              }
              pemSource = await options.stagedPemImporter({
                operation: 'rotate_key',
                appId: expectedExistingTarget.appId,
              });
            } else {
              if (req.payload.pemSourceMode === 'broker_staged' || !req.payload.hostSelectedPemPath) {
                throw new GitHubAppSecurityError(
                  'ISOLATION_UNAVAILABLE',
                  '当前凭据服务未配置受控暂存导入目录，无法执行受控暂存轮换',
                );
              }
              pemSource = await importPemFromPath(req.payload.hostSelectedPemPath);
            }
            await assertLiveAsync();
            const outcome = await setupService.rotateBindingKey({
              bindingId: req.payload.bindingId,
              pemSource,
              installationId: req.payload.installationId,
              repositories: req.payload.repositories?.map((fullName) => ({ fullName })),
              userConfirmedReplace: req.payload.userConfirmedReplace,
              assertBeforeCommit: assertLiveAsync,
            });
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: true,
              method: 'github_bot.rotate_key',
              result: sanitizeGitHubBotOperationResult(outcome),
            });
          } catch (error) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: true,
              method: 'github_bot.rotate_key',
              result: mapSecurityErrorToResult(error),
            });
          }
        }

        // github_bot.unbind
        if (!expectedExistingTarget) {
          return serializeBotBrokerIpcMessage({
            version: 1,
            ok: true,
            method: 'github_bot.unbind',
            result: {
              status: 'rejected',
              code: 'IDENTITY_MISMATCH',
              message: '绑定记录与目标 AgentProfile 不匹配或未启用',
            },
          });
        }
        try {
          const assertLiveSync = () =>
            assertHighRiskWriteLive({
              selfCred,
              peerCred,
              pinnedSession,
              context: highRiskContext,
              verifiedByIsolationGate,
              expectedTargetBinding: expectedExistingTarget,
            });
          await reverifyGateNonInteractive();
          assertLiveSync();
          const outcome = setupService.unbindBinding(req.payload.bindingId, {
            assertBeforeCommit: assertLiveSync,
          });
          return serializeBotBrokerIpcMessage({
            version: 1,
            ok: true,
            method: 'github_bot.unbind',
            result: sanitizeGitHubBotOperationResult(outcome),
          });
        } catch (error) {
          return serializeBotBrokerIpcMessage({
            version: 1,
            ok: true,
            method: 'github_bot.unbind',
            result: mapSecurityErrorToResult(error),
          });
        }
      } finally {
        inFlightProfiles.delete(targetProfileId);
      }
    },
  });

  return {
    socketPath: server.socketPath,
    selfCred: server.selfCred,
    appsService,
    getBindingRefForProfile: (profileId) => setupService.getActiveBindingRefByProfile(profileId),
    getCommitIdentityForProfile: (profileId) => setupService.getCommitIdentityByProfile(profileId),
    listActiveBindingRefs: () => setupService.listActiveBindingRefs(),
    revokeSession(sessionId: string): void {
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        revokedSessions.add(sessionId);
        options.isolationGate?.invalidateSession(sessionId);
      }
    },
    close(): Promise<void> {
      closed = true;
      if (!closePromise) {
        closePromise = server.close();
      }
      return closePromise;
    },
  };
}
