import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FileGrantJournal, type AuditSink, type IsolationGuard } from '../core/index.js';
import type { GitHubAppsCredentialService } from '../github-apps/index.js';
import type { GitHubUserCredentialService } from '../github-user/index.js';
import type { BotIsolationGate } from '../host/linux-deploy-runtime.js';
import type { SecretStoreDirStat } from '../host/linux-peercred.js';
import type { KernelPeerCredentials, PeerIsolationDecision } from '../host/types.js';
import {
  createGitHubAppsBrokerAdapter,
  createGitHubIntegratedBroker,
  type GitHubIntegratedBroker,
} from '../integration/index.js';
import {
  createBrokerTrustedHumanDecisionAuthority,
  type BrokerTrustedHumanDecisionAuthority,
} from './decision-authority.js';
import {
  startIsolatedChangeDecisionHost,
  type ChangeDecisionPrepareTrackDeps,
  type IsolatedChangeDecisionHostHandle,
  type ProtectedReviewerStore,
} from './decision-host.js';
import {
  createChangeIpcCallerVerifier,
  startIsolatedChangeIpcHost,
  type IsolatedChangeIpcHostHandle,
} from './host.js';
import { createSessionMappedGitHubUserService } from './session-user-bridge.js';
import {
  createBrokerTrustedChangeState,
  type BrokerTrustedChangeState,
} from './trusted-state.js';

/**
 * Structural context compatible with Track A's `ChangeHostFactoryContext` on
 * `dev/m368-host-vault`, extended with optional `decisionSocketPath` and
 * `daemonPeerEvaluator` fields so both branches integrate cleanly without type conflicts.
 */
export interface LinuxChangeHostFactoryContext {
  readonly socketPath: string;
  readonly socketModeOctal: string;
  readonly decisionSocketPath?: string;
  readonly decisionSocketModeOctal?: string;
  readonly helperBinaryPath: string;
  readonly expectedBrokerUid: number;
  readonly trustedClientUids: readonly number[];
  readonly trustedClientExePaths: readonly string[];
  readonly secretStoreDir: string;
  readonly isolationGuard?: IsolationGuard;
  readonly isolationGate?: BotIsolationGate;
  readonly daemonPeerEvaluator?: (input: {
    readonly selfCred: KernelPeerCredentials;
    readonly peerCred: KernelPeerCredentials;
  }) => PeerIsolationDecision;
  readonly botHost?: {
    readonly appsService?: GitHubAppsCredentialService;
  };
  readonly authHost?: {
    readonly githubUserService?: GitHubUserCredentialService;
    readonly resolveVerifiedHumanSession?: ChangeDecisionPrepareTrackDeps['resolveVerifiedHumanSession'];
    readonly resolveVerifiedHumanBinding?: ChangeDecisionPrepareTrackDeps['resolveVerifiedHumanBinding'];
  };
  readonly protectedReviewerStore?: ProtectedReviewerStore;
  readonly clock?: () => number;
}

/**
 * Structural handle compatible with Track A's `StandaloneSubHostHandle`.
 */
export interface LinuxChangeHostHandle {
  readonly socketPath: string;
  readonly decisionSocketPath: string;
  readonly brokerEpochId: string;
  readonly grantJournalPath: string;
  readonly authority: BrokerTrustedHumanDecisionAuthority;
  readonly broker: GitHubIntegratedBroker;
  revokeSession(sessionId: string): void;
  close(): Promise<void>;
}

export type LinuxChangeHostFactory = (
  ctx: LinuxChangeHostFactoryContext,
) => Promise<LinuxChangeHostHandle | undefined>;

/**
 * Explicit trusted dependencies injected by the standalone broker host entrypoint.
 *
 * Fail-closed invariant:
 * Missing ANY required trusted source (`githubUserService`, `appsService`, `trustedState`,
 * `decisionSocketPath`, `daemonPeerEvaluator`, `isolationGate`, or verified `secretStoreDir`)
 * causes the factory to return `undefined` (disabled) rather than substituting test data
 * or falling back to same-UID/Daemon self-reported state.
 */
export interface CreateLinuxChangeHostFactoryDeps {
  readonly platform?: string;
  readonly decisionSocketPath?: string;
  readonly decisionSocketModeOctal?: string;
  readonly githubUserService?: GitHubUserCredentialService;
  readonly appsService?: GitHubAppsCredentialService;
  readonly trustedState?: BrokerTrustedChangeState;
  /**
   * Track B sync session resolver (`authHost.resolveVerifiedHumanSession`) for `link_session`.
   */
  readonly resolveVerifiedHumanSession?: ChangeDecisionPrepareTrackDeps['resolveVerifiedHumanSession'];
  /**
   * Track B async repository-scoped binding resolver (`authHost.resolveVerifiedHumanBinding`)
   * for `prepare_track` and `set_track_reviewer`.
   */
  readonly resolveVerifiedHumanBinding?: ChangeDecisionPrepareTrackDeps['resolveVerifiedHumanBinding'];
  /**
   * Track A protected `(projectId, repository)` reviewer store.
   */
  readonly protectedReviewerStore?: ProtectedReviewerStore;
  readonly daemonPeerEvaluator?: (input: {
    readonly selfCred: KernelPeerCredentials;
    readonly peerCred: KernelPeerCredentials;
  }) => PeerIsolationDecision;
  readonly isolationGuard?: IsolationGuard;
  readonly auditSink?: AuditSink;
  readonly brokerEpochId?: string;
  readonly grantTtlMs?: number;
  readonly writeTimeoutMs?: number;
  readonly decisionDefaultTtlMs?: number;
  readonly statSecretStoreDir?: (dir: string) => SecretStoreDirStat | undefined;
}

function defaultStatSecretStoreDir(dir: string): SecretStoreDirStat | undefined {
  try {
    const st = fs.lstatSync(dir);
    return {
      isDirectory: st.isDirectory(),
      isSymbolicLink: st.isSymbolicLink(),
      mode: st.mode,
      uid: st.uid,
    };
  } catch {
    return undefined;
  }
}

function isVerifiedSecretStoreDir(
  dir: string | undefined,
  expectedBrokerUid: number,
  statFn: (d: string) => SecretStoreDirStat | undefined,
): dir is string {
  if (!dir || !path.isAbsolute(dir)) return false;
  if (!Number.isInteger(expectedBrokerUid) || expectedBrokerUid < 0) return false;
  const st = statFn(dir);
  if (!st || !st.isDirectory || st.isSymbolicLink) return false;
  const ownerOnly = (st.mode & 0o077) === 0;
  return ownerOnly && st.uid === expectedBrokerUid;
}

/**
 * Creates a fail-closed `ChangeHostFactory` compatible with Track A's
 * `startStandaloneLinuxBrokerService` (`dev/m368-host-vault`).
 *
 * Composes:
 * - Protected `FileGrantJournal` inside `secretStoreDir` (0700, brokerUid-owned)
 * - Per-process monotonic `brokerEpochId`
 * - `createGitHubAppsBrokerAdapter` (project-fixed Mingjian reviewer + Gongshu executor)
 * - `createGitHubIntegratedBroker`
 * - `createBrokerTrustedHumanDecisionAuthority`
 * - Dual Unix sockets: `changeSocketPath` (Daemon) + `decisionSocketPath` (Desktop Main)
 * - Partial startup rollback and idempotent shutdown + revocation cleanup
 */
export function createLinuxChangeHostFactory(
  deps: CreateLinuxChangeHostFactoryDeps,
): LinuxChangeHostFactory {
  return async (ctx: LinuxChangeHostFactoryContext): Promise<LinuxChangeHostHandle | undefined> => {
    const platform = deps.platform ?? process.platform;
    if (platform !== 'linux') {
      return undefined;
    }

    const changeSocketPath = ctx.socketPath?.trim();
    const decisionSocketPath = (deps.decisionSocketPath ?? ctx.decisionSocketPath)?.trim();
    const helperBinaryPath = ctx.helperBinaryPath?.trim();
    if (
      !changeSocketPath
      || !decisionSocketPath
      || !helperBinaryPath
      || changeSocketPath === decisionSocketPath
    ) {
      return undefined;
    }

    const githubUserService = deps.githubUserService ?? ctx.authHost?.githubUserService;
    const appsService = deps.appsService ?? ctx.botHost?.appsService;
    const now = ctx.clock ?? (() => Date.now());
    const trustedState = deps.trustedState ?? createBrokerTrustedChangeState({ now });
    const isolationGate = ctx.isolationGate;
    const daemonPeerEvaluator = deps.daemonPeerEvaluator ?? ctx.daemonPeerEvaluator;
    // B3: Require a real live IsolationGuard; NEVER default to `allowed: true`.
    const rawIsolationGuard = deps.isolationGuard ?? ctx.isolationGuard;

    // Strictly fail closed if any real trusted source is missing.
    if (
      !githubUserService
      || !appsService
      || !isolationGate
      || !daemonPeerEvaluator
      || !rawIsolationGuard
    ) {
      return undefined;
    }

    const statFn = deps.statSecretStoreDir ?? defaultStatSecretStoreDir;
    if (!isVerifiedSecretStoreDir(ctx.secretStoreDir, ctx.expectedBrokerUid, statFn)) {
      return undefined;
    }

    const brokerEpochId = deps.brokerEpochId ?? `epoch_${randomUUID()}`;
    const grantJournalPath = path.join(ctx.secretStoreDir, 'change-grants.journal.json');
    const grantJournal = new FileGrantJournal(grantJournalPath, brokerEpochId, now());

    let closing = false;
    const effectiveIsolationGuard: IsolationGuard = {
      verify(opts) {
        if (closing) {
          return {
            allowed: false,
            code: 'missing_os_isolation',
            reason: 'change_host_closing',
            remediation: 'Restart isolated broker host',
          };
        }
        return rawIsolationGuard.verify(opts);
      },
    };

    const callerVerifier = createChangeIpcCallerVerifier({ now });
    const appsAdapter = createGitHubAppsBrokerAdapter({
      appsService,
      githubMergeMethod: 'squash',
      resolveReviewerProfileId: (input) => trustedState.resolveReviewerProfileId(input),
    });

    const mappedGitHubUserService = createSessionMappedGitHubUserService({
      rawUserService: githubUserService,
      trustedState,
    });

    const broker = createGitHubIntegratedBroker({
      githubUserService: mappedGitHubUserService,
      resolveHumanInitiatorId: (sid) => trustedState.resolveHumanInitiatorId(sid),
      isolationGuard: effectiveIsolationGuard,
      callerVerifier,
      sessionProvider: {
        getSession: (sid) => trustedState.getSession(sid),
      },
      taskProvider: {
        getTask: (pid, tid) => trustedState.getTask(pid, tid),
      },
      reviewVerifier: appsAdapter.reviewVerifier,
      executorProvider: appsAdapter.executorProvider,
      grantJournal,
      auditSink: deps.auditSink,
      brokerEpochId,
      grantTtlMs: deps.grantTtlMs,
      writeTimeoutMs: deps.writeTimeoutMs,
      now,
    });

    const authority = createBrokerTrustedHumanDecisionAuthority({
      brokerEpochId,
      isSessionLive: (sid) => !closing && trustedState.isSessionLive(sid),
      defaultTtlMs: deps.decisionDefaultTtlMs,
      now,
      onDecisionChanged: (event) => {
        trustedState.applyDecisionStateChange(event);
      },
    });

    // Wire Decision 2 & 3 invalidation: any policy change, task unpin, or session revocation
    // immediately invalidates prior decisions and broker grants.
    trustedState.setInvalidationListeners({
      onProjectPolicyInvalidated: ({ projectId, affectedTaskIds }) => {
        authority.revokeDecisions({ projectId });
        for (const taskId of affectedTaskIds) {
          broker.revokeTask(taskId);
        }
      },
      onTaskInvalidated: ({ projectId, taskId }) => {
        authority.revokeTask(projectId, taskId);
        broker.revokeTask(taskId);
      },
      onSessionInvalidated: (questSessionId) => {
        authority.revokeSession(questSessionId);
        broker.revokeSession(questSessionId);
      },
    });

    let changeHost: IsolatedChangeIpcHostHandle | undefined;
    let decisionHost: IsolatedChangeDecisionHostHandle | undefined;

    const isPullRequestPinned = (input: {
      readonly projectId: string;
      readonly taskId: string;
      readonly repository: string;
      readonly number: number;
    }) => !closing && trustedState.isPullRequestPinned(input);

    try {
      changeHost = await startIsolatedChangeIpcHost({
        socketPath: changeSocketPath,
        socketModeOctal: ctx.socketModeOctal ?? '0600',
        helperBinaryPath,
        broker,
        decisionAuthority: authority,
        hasIndependentReviewSource: true,
        expectedBrokerUid: ctx.expectedBrokerUid,
        trustedClientUids: ctx.trustedClientUids,
        trustedClientExePaths: ctx.trustedClientExePaths,
        secretStoreDir: ctx.secretStoreDir,
        statSecretStoreDir: deps.statSecretStoreDir,
        isPullRequestPinned,
        isolationGuard: effectiveIsolationGuard,
        evaluatePeerPolicy: daemonPeerEvaluator,
        writeTimeoutMs: deps.writeTimeoutMs,
        now,
      });

      const resolveVerifiedHumanSession =
        deps.resolveVerifiedHumanSession ?? ctx.authHost?.resolveVerifiedHumanSession;
      const resolveVerifiedHumanBinding =
        deps.resolveVerifiedHumanBinding ?? ctx.authHost?.resolveVerifiedHumanBinding;
      const protectedReviewerStore =
        deps.protectedReviewerStore ?? ctx.protectedReviewerStore;

      const resolveActiveReviewerBindingIdentity: NonNullable<ChangeDecisionPrepareTrackDeps['resolveActiveReviewerBindingIdentity']> =
        ({ reviewerProfileId, repository, repositoryId, humanId }) => {
          const reviewerBinding = appsService.getActiveBindingByProfile(reviewerProfileId);
          if (!reviewerBinding || reviewerBinding.status !== 'active' || reviewerBinding.role !== 'reviewer') {
            return undefined;
          }
          if (humanId !== undefined && reviewerBinding.botNodeId === humanId) {
            return undefined;
          }
          const repoMatched = reviewerBinding.repositories.some(
            (r) =>
              r.fullName.toLowerCase() === repository.toLowerCase()
              && (repositoryId === undefined || r.nodeId === repositoryId),
          );
          if (!repoMatched) return undefined;
          return Object.freeze({
            bindingId: reviewerBinding.bindingId,
            appId: reviewerBinding.appId,
            appNodeId: reviewerBinding.appNodeId,
            botId: reviewerBinding.botId,
            botNodeId: reviewerBinding.botNodeId,
            installationId: reviewerBinding.installationId,
          });
        };

      const verifyActiveReviewerBinding: NonNullable<ChangeDecisionPrepareTrackDeps['verifyActiveReviewerBinding']> =
        ({ reviewerProfileId, repository, repositoryId, humanId }) =>
          resolveActiveReviewerBindingIdentity({
            reviewerProfileId,
            repository,
            repositoryId,
            humanId,
          }) !== undefined;

      const verifyRepositoryBindings: ChangeDecisionPrepareTrackDeps['verifyRepositoryBindings'] =
        ({ binding, repository, repositoryId, mergeIdentityMode, executorProfileId, reviewerProfileId }) => {
          if (reviewerProfileId === executorProfileId) return false;
          if (!verifyActiveReviewerBinding({ reviewerProfileId, repository, repositoryId, humanId: binding.humanId })) {
            return false;
          }
          if (mergeIdentityMode === 'agent_profile') {
            const reviewerBinding = appsService.getActiveBindingByProfile(reviewerProfileId);
            const executorBinding = appsService.getActiveBindingByProfile(executorProfileId);
            if (!reviewerBinding || !executorBinding || executorBinding.status !== 'active' || executorBinding.role !== 'executor') {
              return false;
            }
            if (
              executorBinding.botNodeId === binding.humanId
              || executorBinding.botNodeId === reviewerBinding.botNodeId
            ) {
              return false;
            }
            const executorRepo = executorBinding.repositories.find(
              (r) => r.fullName.toLowerCase() === repository.toLowerCase() && r.nodeId === repositoryId,
            );
            if (!executorRepo) return false;
          }
          return true;
        };

      const prepareTrackDeps: ChangeDecisionPrepareTrackDeps | undefined =
        resolveVerifiedHumanSession && resolveVerifiedHumanBinding && protectedReviewerStore
          ? {
            trustedState,
            resolveVerifiedHumanSession: (subject) =>
              closing ? undefined : resolveVerifiedHumanSession(subject),
            resolveVerifiedHumanBinding: (input) =>
              closing ? undefined : resolveVerifiedHumanBinding(input),
            protectedReviewerStore,
            verifyRepositoryBindings,
            resolveActiveReviewerBindingIdentity,
            verifyActiveReviewerBinding,
          }
          : undefined;

      decisionHost = await startIsolatedChangeDecisionHost({
        socketPath: decisionSocketPath,
        socketModeOctal: deps.decisionSocketModeOctal ?? ctx.decisionSocketModeOctal ?? '0600',
        helperBinaryPath,
        broker,
        authority,
        isolationGate,
        resolveQuestSessionId: (gateDecision) =>
          closing ? undefined : trustedState.resolveQuestSessionId(gateDecision),
        prepareTrack: prepareTrackDeps,
        isPullRequestPinned,
        isolationGuard: effectiveIsolationGuard,
        now,
      });
    } catch (error) {
      // Partial startup rollback: close any already-bound host and dispose state cleanly.
      closing = true;
      authority.dispose();
      broker.dispose();
      try {
        await decisionHost?.close();
      } catch {
        // ignore rollback cleanup error
      }
      try {
        await changeHost?.close();
      } catch {
        // ignore rollback cleanup error
      }
      throw error;
    }

    let closePromise: Promise<void> | undefined;

    return Object.freeze({
      socketPath: changeHost.socketPath,
      decisionSocketPath: decisionHost.socketPath,
      brokerEpochId,
      grantJournalPath,
      authority,
      broker,
      revokeSession(sessionId: string): void {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return;
        trustedState.revokeSession(sessionId);
        // Also revoke any hsess-* links bound to an OS session ID (e.g., linux-logind:*)
        // when `startStandaloneLinuxBrokerService.revokeSession(osSessionId)` is called.
        trustedState.revokeOsDesktopSession(sessionId);
        authority.revokeSession(sessionId);
        broker.revokeSession(sessionId);
      },
      close(): Promise<void> {
        if (!closePromise) {
          // B3: Synchronously block all new requests and in-flight writes BEFORE the first await.
          closing = true;
          authority.dispose();
          broker.dispose();
          closePromise = (async () => {
            try {
              await decisionHost?.close();
            } catch {
              // best-effort shutdown
            }
            try {
              await changeHost?.close();
            } catch {
              // best-effort shutdown
            }
          })();
        }
        return closePromise;
      },
    });
  };
}
