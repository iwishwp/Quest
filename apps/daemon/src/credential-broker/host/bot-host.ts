import {
  createTrustedPemImportFromHostSelectedFile,
  GitHubAppsCredentialService,
  GitHubAppSecurityError,
  sanitizeErrorMessage,
  type GitHubHttpClient,
} from '../github-apps/index.js';
import {
  GitHubBotSetupService,
  type GitHubBotBindingRef,
  type GitHubBotCommitIdentity,
} from '../github-apps/bot-setup.js';
import {
  parseBotBrokerIpcRequest,
  sanitizeGitHubBotOperationResult,
  sanitizeGitHubBotStatus,
  serializeBotBrokerIpcMessage,
  type GitHubBotOperationResult,
} from './bot-protocol.js';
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

export interface IsolatedGitHubBotHostOptions {
  readonly socketPath: string;
  readonly socketModeOctal?: string;
  readonly helperBinaryPath: string;
  readonly http: GitHubHttpClient;
  readonly appsService?: GitHubAppsCredentialService;
  readonly secretStoreDir?: string;
  readonly expectedBrokerUid?: number;
  readonly trustedClientUids?: readonly number[];
  readonly trustedClientExePaths?: readonly string[];
  readonly isTrustedHostAttested?: (peerCred: KernelPeerCredentials) => boolean;
  readonly isHumanVerificationVerified?: (peerCred: KernelPeerCredentials) => boolean;
  /**
   * High-risk system verification check (e.g. Polkit / Touch ID / Windows Hello)
   * required for importing PEM, rotating keys, or unbinding a GitHub App.
   */
  readonly isHighRiskHumanVerified?: (peerCred: KernelPeerCredentials) => boolean;
  readonly resolvePeerSession?: (peerCred: KernelPeerCredentials) => TrustedBotPeerSession | undefined;
  readonly isSessionLive?: (input: TrustedBotPeerSession & { readonly peerCred: KernelPeerCredentials }) => boolean;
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
  const revokedSessions = new Set<string>();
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
      const status =
        error.code === 'ISOLATION_UNAVAILABLE'
          ? 'unavailable'
          : 'rejected';
      return sanitizeGitHubBotOperationResult({
        status,
        code: error.code,
        message: sanitizeErrorMessage(error),
      });
    }
    return { status: 'failed', message: '操作失败，请稍后重试' };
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

      const decision = evaluatePeer(selfCred, peerCred);
      if (!decision.allowed) {
        const code =
          decision.reason === 'human_verification_required'
            ? 'human_verification_required'
            : decision.reason === 'peer_untrusted'
              ? 'peer_untrusted'
              : 'isolation_unverified';
        return serializeBotBrokerIpcMessage({
          version: 1,
          ok: false,
          code,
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

      const req = parsed.request;
      if (req.method === 'github_bot.get_status') {
        const status = sanitizeGitHubBotStatus(
          {
            platform: process.platform,
            state: 'ready',
            reason: 'ok',
            bindings: setupService.listActiveBindingRefs(),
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

      // High-risk operations require explicit system-level human verification.
      const highRiskVerified = options.isHighRiskHumanVerified
        ? options.isHighRiskHumanVerified(peerCred) === true
        : decision.humanVerified;
      if (!highRiskVerified) {
        return serializeBotBrokerIpcMessage({
          version: 1,
          ok: false,
          code: 'human_verification_required',
        });
      }

      if (req.method === 'github_bot.import_bind') {
        try {
          const pemSource = await createTrustedPemImportFromHostSelectedFile(
            req.payload.hostSelectedPemPath,
          );
          const outcome = await setupService.importAndBindExistingApp({
            profileId: req.payload.profileId,
            role: req.payload.role,
            pemSource,
            expectedAppId: req.payload.appId,
            expectedClientId: req.payload.clientId,
            installationId: req.payload.installationId,
            repositories: req.payload.repositories.map((fullName) => ({ fullName })),
            userConfirmedReplace: req.payload.userConfirmedReplace,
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
        try {
          const existing = appsService.getBinding(req.payload.bindingId);
          if (!existing || existing.profileId !== req.payload.profileId) {
            return serializeBotBrokerIpcMessage({
              version: 1,
              ok: true,
              method: 'github_bot.rotate_key',
              result: {
                status: 'rejected',
                code: 'IDENTITY_MISMATCH',
                message: '绑定记录与目标 AgentProfile 不匹配',
              },
            });
          }
          const pemSource = await createTrustedPemImportFromHostSelectedFile(
            req.payload.hostSelectedPemPath,
          );
          const outcome = await setupService.rotateBindingKey({
            bindingId: req.payload.bindingId,
            pemSource,
            installationId: req.payload.installationId,
            repositories: req.payload.repositories?.map((fullName) => ({ fullName })),
            userConfirmedReplace: req.payload.userConfirmedReplace,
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
      try {
        const existing = appsService.getBinding(req.payload.bindingId);
        if (!existing || existing.profileId !== req.payload.profileId) {
          return serializeBotBrokerIpcMessage({
            version: 1,
            ok: true,
            method: 'github_bot.unbind',
            result: {
              status: 'rejected',
              code: 'IDENTITY_MISMATCH',
              message: '绑定记录与目标 AgentProfile 不匹配',
            },
          });
        }
        const outcome = setupService.unbindBinding(req.payload.bindingId);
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
