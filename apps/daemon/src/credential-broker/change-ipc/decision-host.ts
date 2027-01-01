import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { createChangeAccess } from '../../change-providers/access.js';
import type { IsolationGuard } from '../core/isolation.js';
import type { BotIsolationGate, BotOperationGateDecision } from '../host/linux-deploy-runtime.js';
import {
  startLinuxPeerCredServer,
  type LinuxPeerCredServerHandle,
} from '../host/linux-peercred.js';
import type { KernelPeerCredentials } from '../host/types.js';
import type { GitHubIntegratedBroker } from '../integration/github-broker.js';
import type { BrokerTrustedHumanDecisionAuthority } from './decision-authority.js';
import {
  parseChangeDecisionIpcRequest,
  sanitizeChangeDecisionStatus,
  serializeChangeDecisionIpcMessage,
  type ChangeDecisionIpcErrorCode,
  type ChangeDecisionIpcResponse,
} from './decision-protocol.js';
import { runWithChangeIpcReadContext } from './host.js';
import type { BrokerTrustedChangeState, TrustedOsDesktopSubject } from './trusted-state.js';

/**
 * Synchronous Track B human session snapshot returned by
 * `authHost.resolveVerifiedHumanSession(subject)` (used for `link_session` without
 * requiring a repository; NEVER grants repository read/write permissions by itself).
 */
export interface VerifiedHumanSessionSnapshot {
  readonly osSessionId: string;
  readonly initiatorId: string;
  readonly humanId: string;
  readonly humanLogin: string;
  readonly bindingId: string;
  readonly authorizedRepositories: readonly string[];
}

/**
 * Asynchronous Track B repository-scoped human binding returned by
 * `authHost.resolveVerifiedHumanBinding({ ...subject, repository })` (used for
 * `prepare_track` and `set_track_reviewer` to verify exact OS subject, repository,
 * immutable `repositoryId`, and `canApprove`).
 */
export interface VerifiedHumanRepositoryBinding {
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly humanId: string;
  readonly humanLogin: string;
  readonly bindingId: string;
  readonly repository: string;
  readonly repositoryId: string;
  readonly canApprove: boolean;
}

/**
 * Track A protected project+repository reviewer store contract (aligned with `0ad0c51`).
 * All lookups and updates are keyed strictly by `(projectId, repository)` (NEVER `projectId` alone).
 */
export interface PinnedReviewerBindingIdentity {
  readonly bindingId: string;
  readonly appId: number;
  readonly appNodeId: string;
  readonly botId: number;
  readonly botNodeId: string;
  readonly installationId: number;
}

export interface ProtectedProjectReviewerState {
  readonly projectId: string;
  readonly repository: string;
  readonly reviewerProfileId?: string;
  readonly pinnedBinding?: PinnedReviewerBindingIdentity;
  readonly revision: number;
  readonly updatedAt?: string;
}

export type VerifiedProjectReviewerResolution =
  | {
    readonly ok: true;
    readonly projectId: string;
    readonly repository: string;
    readonly reviewerProfileId: string;
    readonly pinnedBinding: PinnedReviewerBindingIdentity;
    readonly revision: number;
  }
  | {
    readonly ok: false;
    readonly projectId: string;
    readonly repository: string;
    readonly reviewerProfileId?: string;
    readonly pinnedBinding?: PinnedReviewerBindingIdentity;
    readonly revision: number;
    readonly reason:
      | 'not_configured'
      | 'binding_missing_or_inactive'
      | 'binding_role_mismatch'
      | 'binding_rebound_confirmation_required'
      | 'repository_not_authorized'
      | 'reviewer_not_independent';
  };

export interface ProtectedReviewerStore {
  readonly enabled?: boolean;
  getProjectReviewer(input: {
    readonly projectId: string;
    readonly repository: string;
  }): Promise<ProtectedProjectReviewerState> | ProtectedProjectReviewerState;
  setProjectReviewer(input: {
    readonly projectId: string;
    readonly repository: string;
    readonly reviewerProfileId: string | null;
    readonly expectedRevision: number;
    readonly executorProfileId?: string;
    readonly assertBeforeCommit: () => Promise<void> | void;
  }): Promise<ProtectedProjectReviewerState>;
  resolveVerifiedProjectReviewer(input: {
    readonly projectId: string;
    readonly repository: string;
    readonly executorProfileId?: string;
  }): VerifiedProjectReviewerResolution;
}

function pinnedBindingsEqual(
  a: PinnedReviewerBindingIdentity,
  b: PinnedReviewerBindingIdentity,
): boolean {
  return (
    a.bindingId === b.bindingId
    && a.appId === b.appId
    && a.appNodeId === b.appNodeId
    && a.botId === b.botId
    && a.botNodeId === b.botNodeId
    && a.installationId === b.installationId
  );
}

export interface ChangeDecisionPrepareTrackDeps {
  readonly trustedState: BrokerTrustedChangeState;
  /**
   * Track B sync session lookup (`authHost.resolveVerifiedHumanSession`) for `link_session`.
   */
  readonly resolveVerifiedHumanSession: (
    subject: TrustedOsDesktopSubject,
  ) => VerifiedHumanSessionSnapshot | undefined;
  /**
   * Track B async repository-scoped binding lookup (`authHost.resolveVerifiedHumanBinding`)
   * for `prepare_track` and `set_track_reviewer`.
   */
  readonly resolveVerifiedHumanBinding: (
    input: TrustedOsDesktopSubject & { readonly repository: string },
  ) => Promise<VerifiedHumanRepositoryBinding | undefined> | VerifiedHumanRepositoryBinding | undefined;
  /**
   * Track A protected `(projectId, repository)` reviewer store.
   */
  readonly protectedReviewerStore: ProtectedReviewerStore;
  /**
   * Cross-verifies immutable `repositoryId` and active Bot bindings inside the broker.
   */
  readonly verifyRepositoryBindings: (input: {
    readonly binding: VerifiedHumanRepositoryBinding;
    readonly repository: string;
    readonly repositoryId: string;
    readonly mergeIdentityMode: 'human' | 'agent_profile';
    readonly executorProfileId: string;
    readonly reviewerProfileId: string;
  }) => Promise<boolean> | boolean;
  /**
   * Synchronously resolves the current active reviewer Bot's immutable binding identity
   * for `(reviewerProfileId, repository)` inside the broker (used before OS prompt and
   * synchronously before final commit to block mid-flight App rebinds while preserving
   * pure same-App PEM key rotation).
   */
  readonly resolveActiveReviewerBindingIdentity?: (input: {
    readonly reviewerProfileId: string;
    readonly repository: string;
    readonly repositoryId?: string;
    readonly humanId?: string;
  }) => PinnedReviewerBindingIdentity | undefined;
  /**
   * Verifies that `reviewerProfileId` currently has an active reviewer Bot binding for `repository`
   * and does not collide with `humanId`.
   */
  readonly verifyActiveReviewerBinding?: (input: {
    readonly reviewerProfileId: string;
    readonly repository: string;
    readonly repositoryId: string;
    readonly humanId: string;
  }) => boolean;
}

export interface IsolatedChangeDecisionHostOptions {
  readonly socketPath: string;
  readonly socketModeOctal?: string;
  readonly helperBinaryPath: string;
  readonly broker: GitHubIntegratedBroker;
  readonly authority: BrokerTrustedHumanDecisionAuthority;
  /**
   * Required OS desktop-session attestation & Polkit/PAM human verification gate
   * (e.g. `createBotIsolationGate`).
   *
   * Security invariant:
   * - Omitting `isolationGate` ALWAYS fails closed (`isolation_unverified`).
   * - Daemon processes, web renderers, and ordinary shells MUST NEVER pass this gate;
   *   only the trusted Desktop Main process with a live graphical OS session and fresh
   *   OS-level human verification may register decisions.
   */
  readonly isolationGate?: BotIsolationGate;
  /**
   * Required server-side mapping from an OS-attested desktop session to the active
   * Quest human `sessionId` owned by the broker host (NEVER falls back to raw OS
   * session IDs and NEVER accepts client-supplied session IDs).
   * Omitting it ALWAYS fails closed (`isolation_unverified`).
   */
  readonly resolveQuestSessionId?: (
    gateDecision: BotOperationGateDecision,
  ) => string | undefined;
  /**
   * Optional trusted sources enabling `change_decision.prepare_track` to establish
   * read-only PR pinning before Daemon's first `inspect`. Omitting it keeps
   * `prepare_track` fail-closed disabled without affecting existing methods.
   */
  readonly prepareTrack?: ChangeDecisionPrepareTrackDeps;
  /**
   * Optional exact PR-pin guard (B2) enforced BEFORE any upstream platform inspect
   * and again before committing the decision record.
   */
  readonly isPullRequestPinned?: (input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly repository: string;
    readonly number: number;
  }) => boolean;
  /**
   * Optional live isolation guard (B3) verified on every request and before commit.
   */
  readonly isolationGuard?: IsolationGuard;
  readonly now?: () => number;
}

export interface IsolatedChangeDecisionHostHandle {
  readonly socketPath: string;
  readonly selfCred: KernelPeerCredentials;
  close(): Promise<void>;
}

function mapGateErrorToDecisionCode(gateDecision: BotOperationGateDecision): ChangeDecisionIpcErrorCode {
  if (gateDecision.decision.reason === 'human_verification_required') {
    return 'human_verification_required';
  }
  if (gateDecision.decision.reason === 'peer_untrusted') {
    return 'peer_untrusted';
  }
  if (gateDecision.decision.reason === 'unsupported') {
    return 'unsupported_platform';
  }
  return 'isolation_unverified';
}

function resolveMappedSessionId(
  resolver: (gateDecision: BotOperationGateDecision) => string | undefined,
  gateDecision: BotOperationGateDecision,
): string | undefined {
  let mapped: string | undefined;
  try {
    mapped = resolver(gateDecision);
  } catch {
    return undefined;
  }
  if (typeof mapped !== 'string' || mapped.trim().length === 0) {
    return undefined;
  }
  return mapped;
}

/**
 * Standalone OS-isolated Human Decision Registration Host for Track D.
 *
 * Listens on a dedicated Unix domain socket separate from Daemon's `changeSocketPath`.
 * Requires BOTH `isolationGate` AND `resolveQuestSessionId`; omitting either fails
 * closed. Re-verifies OS liveness, `closed` state, invalidation epoch, and unchanged
 * Quest session mapping before committing any decision.
 */
export async function startIsolatedChangeDecisionHost(
  options: IsolatedChangeDecisionHostOptions,
): Promise<IsolatedChangeDecisionHostHandle> {
  if (process.platform !== 'linux') {
    throw new Error(`change_decision_unsupported_platform:${process.platform}`);
  }

  const now = options.now ?? (() => Date.now());
  const changeAccess = createChangeAccess(options.broker.changeBroker);
  const inFlightPrepareKeys = new Set<string>();
  let closed = false;

  function respond(message: ChangeDecisionIpcResponse): string {
    return serializeChangeDecisionIpcMessage(message);
  }

  const server: LinuxPeerCredServerHandle = await startLinuxPeerCredServer({
    socketPath: options.socketPath,
    socketModeOctal: options.socketModeOctal ?? '0600',
    helperBinaryPath: options.helperBinaryPath,
    async onRequest({ payload, peerCred, selfCred }) {
      if (closed) {
        return respond({ version: 1, ok: false, code: 'service_unavailable' });
      }

      const parsed = parseChangeDecisionIpcRequest(payload);
      if (!parsed.ok) {
        return respond({ version: 1, ok: false, code: parsed.code });
      }

      // B2: Both OS isolation gate AND trusted Quest session mapping are mandatory.
      // Never fall back to raw OS session IDs when resolveQuestSessionId is missing.
      if (!options.isolationGate || typeof options.resolveQuestSessionId !== 'function') {
        if (parsed.request.method === 'change_decision.get_status') {
          return respond({
            version: 1,
            ok: true,
            method: 'change_decision.get_status',
            status: sanitizeChangeDecisionStatus({
              platform: process.platform,
              state: 'unavailable',
              reason: 'isolation_unverified',
            }),
          });
        }
        return respond({
          version: 1,
          ok: false,
          code: 'isolation_unverified',
          message: '缺少 OS 桌面会话门禁或可信 Quest 会话映射，已禁用决定登记',
        });
      }

      const gate = options.isolationGate;
      const resolveQuestSession = options.resolveQuestSessionId;
      const req = parsed.request;

      // B3: Live isolation guard check on every request (degradation immediately blocks).
      if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
        if (req.method === 'change_decision.get_status') {
          return respond({
            version: 1,
            ok: true,
            method: 'change_decision.get_status',
            status: sanitizeChangeDecisionStatus({
              platform: process.platform,
              state: 'unavailable',
              reason: 'isolation_unverified',
            }),
          });
        }
        return respond({
          version: 1,
          ok: false,
          code: 'isolation_unverified',
          message: '隔离边界实时核验未通过，已拒绝操作',
        });
      }

      if (req.method === 'change_decision.get_status') {
        const gateDecision = await gate.verifyPeerForBotOperation({
          selfCred,
          peerCred,
          tier: 'routine',
          action: 'change_decision.get_status',
          allowUserInteraction: false,
        });
        if (closed) {
          return respond({ version: 1, ok: false, code: 'service_unavailable' });
        }
        if (!gateDecision.allowed || !gateDecision.attestation.session) {
          const isLocked = gateDecision.decision.reason === 'human_verification_required';
          return respond({
            version: 1,
            ok: true,
            method: 'change_decision.get_status',
            status: sanitizeChangeDecisionStatus({
              platform: process.platform,
              state: isLocked ? 'locked' : 'unavailable',
              reason: isLocked ? 'human_verification_required' : 'isolation_unverified',
            }),
          });
        }
        const questSessionId = resolveMappedSessionId(resolveQuestSession, gateDecision);
        if (!questSessionId) {
          return respond({
            version: 1,
            ok: true,
            method: 'change_decision.get_status',
            status: sanitizeChangeDecisionStatus({
              platform: process.platform,
              state: 'locked',
              reason: 'human_verification_required',
            }),
          });
        }
        return respond({
          version: 1,
          ok: true,
          method: 'change_decision.get_status',
          status: sanitizeChangeDecisionStatus({
            platform: process.platform,
            state: 'ready',
            reason: 'ok',
          }),
        });
      }

      if (req.method === 'change_decision.link_session') {
        const prep = options.prepareTrack;
        if (!prep) {
          return respond({
            version: 1,
            ok: false,
            code: 'service_unavailable',
            message: '缺少可信会话关联来源，已禁用会话关联入口',
          });
        }

        const preAttest = await gate.verifyPeerForBotOperation({
          selfCred,
          peerCred,
          tier: 'routine',
          action: 'change_decision.link_session.pre_attest',
          allowUserInteraction: false,
        });
        if (closed) {
          return respond({ version: 1, ok: false, code: 'service_unavailable' });
        }
        if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
          return respond({ version: 1, ok: false, code: 'isolation_unverified' });
        }
        if (
          !preAttest.attestation.attested
          || !preAttest.attestation.session
          || typeof preAttest.attestation.desktopSession?.uid !== 'number'
        ) {
          return respond({
            version: 1,
            ok: false,
            code: mapGateErrorToDecisionCode(preAttest),
            message: '缺少桌面主进程 OS 会话证明，已拒绝关联会话',
          });
        }

        const verified = await gate.verifyPeerForBotOperation({
          selfCred,
          peerCred,
          tier: 'high_risk',
          action: 'change_decision.link_session',
          allowUserInteraction: true,
        });
        if (closed) {
          return respond({ version: 1, ok: false, code: 'service_unavailable' });
        }
        if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
          return respond({ version: 1, ok: false, code: 'isolation_unverified' });
        }
        if (
          !verified.allowed
          || !verified.coreCheck.allowed
          || !verified.coreCheck.highRiskVerified
          || !verified.attestation.session
          || verified.invalidationEpoch !== preAttest.invalidationEpoch
          || verified.attestation.session.sessionId !== preAttest.attestation.session.sessionId
          || verified.attestation.session.desktopSessionId !== preAttest.attestation.session.desktopSessionId
          || verified.attestation.session.subjectPid !== preAttest.attestation.session.subjectPid
          || verified.attestation.session.subjectStartTimeTicks !== preAttest.attestation.session.subjectStartTimeTicks
          || verified.attestation.desktopSession?.uid !== preAttest.attestation.desktopSession.uid
        ) {
          return respond({
            version: 1,
            ok: false,
            code: 'human_verification_required',
            message: '会话关联需要受保护 OS 主体与真人核验确认',
          });
        }

        const verifiedSubject: TrustedOsDesktopSubject = Object.freeze({
          osSessionId: verified.attestation.session.sessionId,
          desktopSessionId: verified.attestation.session.desktopSessionId,
          subjectPid: verified.attestation.session.subjectPid,
          subjectStartTimeTicks: verified.attestation.session.subjectStartTimeTicks,
          uid: verified.attestation.desktopSession.uid,
        });

        const humanSession = prep.resolveVerifiedHumanSession(verifiedSubject);
        if (
          !humanSession
          || humanSession.osSessionId !== verifiedSubject.osSessionId
        ) {
          return respond({
            version: 1,
            ok: false,
            code: 'unauthorized',
            message: '无法核实当前 OS 桌面主体对应的活跃本人 GitHub 会话',
          });
        }

        const bound = prep.trustedState.bindOpaqueSession({
          questSessionId: req.payload.questSessionId,
          desktopSubject: verifiedSubject,
          initiatorId: humanSession.initiatorId,
          humanId: humanSession.humanId,
          humanLogin: humanSession.humanLogin,
        });
        if (!bound.ok) {
          // Explicitly surface `session_id_revoked` ONLY after OS + human verification passed
          // AND the revoked ID belonged to this exact verified desktop subject & human identity.
          return respond({
            version: 1,
            ok: false,
            code: bound.code === 'session_id_revoked' ? 'session_id_revoked' : 'unauthorized',
            message: bound.message,
          });
        }

        return respond({
          version: 1,
          ok: true,
          method: 'change_decision.link_session',
          receipt: Object.freeze({
            questSessionId: bound.record.questSessionId,
            humanLogin: bound.record.humanLogin,
          }),
        });
      }

      if (req.method === 'change_decision.unlink_session') {
        const prep = options.prepareTrack;
        if (!prep) {
          return respond({
            version: 1,
            ok: false,
            code: 'service_unavailable',
          });
        }
        const preAttest = await gate.verifyPeerForBotOperation({
          selfCred,
          peerCred,
          tier: 'routine',
          action: 'change_decision.unlink_session.pre_attest',
          allowUserInteraction: false,
        });
        if (closed) {
          return respond({ version: 1, ok: false, code: 'service_unavailable' });
        }
        let outcome: 'unlinked' | 'already_inactive' | 'not_owned';
        if (
          preAttest.attestation.attested
          && preAttest.attestation.session
          && typeof preAttest.attestation.desktopSession?.uid === 'number'
        ) {
          const subject: TrustedOsDesktopSubject = Object.freeze({
            osSessionId: preAttest.attestation.session.sessionId,
            desktopSessionId: preAttest.attestation.session.desktopSessionId,
            subjectPid: preAttest.attestation.session.subjectPid,
            subjectStartTimeTicks: preAttest.attestation.session.subjectStartTimeTicks,
            uid: preAttest.attestation.desktopSession.uid,
          });
          // Exact questSessionId unlink: late requests for an old ID NEVER harm a newer active session.
          outcome = prep.trustedState.revokeSessionOwnedBySubject(
            req.payload.questSessionId,
            subject,
          );
        } else if (preAttest.decision.reason === 'human_verification_required') {
          // Lock-screen resilience: revocation is strictly privilege-reducing. When the desktop
          // session is already locked (`human_verification_required`, NOT `peer_untrusted` or
          // `isolation_unverified`), allow the exact owning Desktop Main peer to revoke its old ID.
          if (preAttest.attestation.session) {
            const subject: TrustedOsDesktopSubject = Object.freeze({
              osSessionId: preAttest.attestation.session.sessionId,
              desktopSessionId: preAttest.attestation.session.desktopSessionId,
              subjectPid: preAttest.attestation.session.subjectPid,
              subjectStartTimeTicks: preAttest.attestation.session.subjectStartTimeTicks,
              uid: preAttest.attestation.desktopSession?.uid ?? peerCred.uid,
            });
            outcome = prep.trustedState.revokeSessionOwnedBySubject(
              req.payload.questSessionId,
              subject,
            );
          } else {
            outcome = prep.trustedState.revokeSessionOwnedByLockedPeer(
              req.payload.questSessionId,
              { uid: peerCred.uid },
            );
          }
        } else {
          return respond({
            version: 1,
            ok: false,
            code: mapGateErrorToDecisionCode(preAttest),
          });
        }
        if (outcome === 'not_owned') {
          return respond({
            version: 1,
            ok: false,
            code: 'unauthorized',
            message: '不能撤销其他桌面主体的会话关联',
          });
        }
        return respond({
          version: 1,
          ok: true,
          method: 'change_decision.unlink_session',
          unlinked: outcome === 'unlinked',
        });
      }

      if (req.method === 'change_decision.get_track_reviewer') {
        const prep = options.prepareTrack;
        if (!prep || prep.protectedReviewerStore.enabled === false) {
          return respond({
            version: 1,
            ok: false,
            code: 'service_unavailable',
            message: '缺少受保护审查者配置存储，已禁用查询',
          });
        }
        const preAttest = await gate.verifyPeerForBotOperation({
          selfCred,
          peerCred,
          tier: 'routine',
          action: 'change_decision.get_track_reviewer.pre_attest',
          allowUserInteraction: false,
        });
        if (closed) {
          return respond({ version: 1, ok: false, code: 'service_unavailable' });
        }
        if (!preAttest.attestation.attested || !preAttest.attestation.session) {
          return respond({
            version: 1,
            ok: false,
            code: mapGateErrorToDecisionCode(preAttest),
          });
        }
        try {
          // NEVER forward raw stored reviewerProfileId as valid when verification fails!
          const verified = prep.protectedReviewerStore.resolveVerifiedProjectReviewer({
            projectId: req.payload.projectId,
            repository: req.payload.repository,
          });
          if (verified.ok === true) {
            return respond({
              version: 1,
              ok: true,
              method: 'change_decision.get_track_reviewer',
              receipt: Object.freeze({
                reviewerProfileId: verified.reviewerProfileId,
                revision: verified.revision,
              }),
            });
          }
          if (verified.reason === 'not_configured') {
            return respond({
              version: 1,
              ok: true,
              method: 'change_decision.get_track_reviewer',
              receipt: Object.freeze({
                revision: verified.revision,
              }),
            });
          }
          // Verification failed (e.g., binding_rebound_confirmation_required): return ONLY real revision +
          // requiresConfirmation:true + safe reason, NEVER returning reusable reviewerProfileId or internal fields.
          return respond({
            version: 1,
            ok: true,
            method: 'change_decision.get_track_reviewer',
            receipt: Object.freeze({
              revision: verified.revision,
              requiresConfirmation: true,
              reason: verified.reason,
            }),
          });
        } catch {
          return respond({ version: 1, ok: false, code: 'failed', message: '无法读取受保护审查者配置' });
        }
      }

      if (req.method === 'change_decision.set_track_reviewer') {
        const prep = options.prepareTrack;
        if (!prep || prep.protectedReviewerStore.enabled === false) {
          return respond({
            version: 1,
            ok: false,
            code: 'service_unavailable',
            message: '缺少受保护审查者配置存储，已禁用修改',
          });
        }
        const p = req.payload;
        const projLock = `proj:${p.projectId}`;
        if (inFlightPrepareKeys.has(projLock)) {
          return respond({
            version: 1,
            ok: false,
            code: 'concurrent_registration',
            message: '该项目已有进行中的策略或审查者变更，请等待完成后重试',
          });
        }

        inFlightPrepareKeys.add(projLock);
        try {
          const startedAtRevocationEpoch = options.authority.getRevocationEpoch();
          const preAttest = await gate.verifyPeerForBotOperation({
            selfCred,
            peerCred,
            tier: 'routine',
            action: 'change_decision.set_track_reviewer.pre_attest',
            allowUserInteraction: false,
          });
          if (closed) {
            return respond({ version: 1, ok: false, code: 'service_unavailable' });
          }
          if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
            return respond({ version: 1, ok: false, code: 'isolation_unverified' });
          }
          if (
            !preAttest.attestation.attested
            || !preAttest.attestation.session
            || typeof preAttest.attestation.desktopSession?.uid !== 'number'
          ) {
            return respond({
              version: 1,
              ok: false,
              code: mapGateErrorToDecisionCode(preAttest),
            });
          }

          const preSubject: TrustedOsDesktopSubject = Object.freeze({
            osSessionId: preAttest.attestation.session.sessionId,
            desktopSessionId: preAttest.attestation.session.desktopSessionId,
            subjectPid: preAttest.attestation.session.subjectPid,
            subjectStartTimeTicks: preAttest.attestation.session.subjectStartTimeTicks,
            uid: preAttest.attestation.desktopSession.uid,
          });
          const preInvalidationEpoch = preAttest.invalidationEpoch;
          const preLinkedQuestSessionId = prep.trustedState.resolveQuestSessionId(preAttest);

          // B1: Strictly require `resolveActiveReviewerBindingIdentity` and `expectedReviewerBinding`
          // BEFORE the high-risk OS prompt so a missing/mismatched or concurrently rebound App can
          // NEVER be silently confirmed! Pure PEM key rotation on the same App keeps the same
          // immutable identity and remains allowed.
          if (!prep.resolveActiveReviewerBindingIdentity) {
            return respond({
              version: 1,
              ok: false,
              code: 'service_unavailable',
              message: '缺少审查者不可变绑定身份核验来源，已拒绝修改',
            });
          }
          const prePromptReviewerBinding = prep.resolveActiveReviewerBindingIdentity({
            reviewerProfileId: p.reviewerProfileId,
            repository: p.repository,
          });
          if (!prePromptReviewerBinding) {
            return respond({
              version: 1,
              ok: false,
              code: 'unauthorized',
              message: '所选审查者当前未绑定该仓库的活跃 Reviewer Bot，请重新选择',
            });
          }
          if (
            !p.expectedReviewerBinding
            || !pinnedBindingsEqual(prePromptReviewerBinding, p.expectedReviewerBinding)
          ) {
            return respond({
              version: 1,
              ok: false,
              code: 'policy_conflict',
              message: '所选审查者的不可变绑定身份缺失或与当前活跃绑定不一致，请刷新并重新选择确认',
            });
          }

          // High-risk OS human verification required for setting/changing project reviewer.
          const verified = await gate.verifyPeerForBotOperation({
            selfCred,
            peerCred,
            tier: 'high_risk',
            action: 'change_decision.set_track_reviewer',
            allowUserInteraction: true,
          });
          if (closed) {
            return respond({ version: 1, ok: false, code: 'service_unavailable' });
          }
          if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
            return respond({ version: 1, ok: false, code: 'isolation_unverified' });
          }
          if (
            !verified.allowed
            || !verified.coreCheck.allowed
            || !verified.coreCheck.highRiskVerified
            || !verified.attestation.session
            || verified.invalidationEpoch !== preInvalidationEpoch
            || verified.attestation.session.sessionId !== preSubject.osSessionId
            || verified.attestation.session.desktopSessionId !== preSubject.desktopSessionId
            || verified.attestation.session.subjectPid !== preSubject.subjectPid
            || verified.attestation.session.subjectStartTimeTicks !== preSubject.subjectStartTimeTicks
            || verified.attestation.desktopSession?.uid !== preSubject.uid
            || (
              preLinkedQuestSessionId !== undefined
              && (
                !prep.trustedState.isSessionLive(preLinkedQuestSessionId)
                || prep.trustedState.resolveQuestSessionId(verified) !== preLinkedQuestSessionId
              )
            )
          ) {
            return respond({
              version: 1,
              ok: false,
              code: 'human_verification_required',
              message: '修改受保护明鉴审查者需要受保护 OS 真人核验',
            });
          }

          // Re-verify human session & repository binding via Track B async API.
          const repoBinding = await prep.resolveVerifiedHumanBinding({
            ...preSubject,
            repository: p.repository,
          });
          if (
            closed
            || !repoBinding
            || repoBinding.sessionId !== preSubject.osSessionId
            || repoBinding.repository.toLowerCase() !== p.repository.toLowerCase()
            || !repoBinding.repositoryId
            || !repoBinding.canApprove
          ) {
            return respond({
              version: 1,
              ok: false,
              code: 'unauthorized',
              message: '无法核实当前会话对目标仓库的本人绑定与权限，已拒绝修改审查者',
            });
          }

          // B1: Verify the reviewer's immutable binding identity did NOT change during the OS prompt
          // or human binding lookup (blocks App rebind while allowing same-App PEM key rotation).
          if (prep.resolveActiveReviewerBindingIdentity && prePromptReviewerBinding) {
            const postPromptReviewerBinding = prep.resolveActiveReviewerBindingIdentity({
              reviewerProfileId: p.reviewerProfileId,
              repository: p.repository,
              repositoryId: repoBinding.repositoryId,
              humanId: repoBinding.humanId,
            });
            if (!postPromptReviewerBinding) {
              return respond({
                version: 1,
                ok: false,
                code: 'unauthorized',
                message: '所选审查者当前未绑定该仓库的活跃 Reviewer Bot 或与本人账号冲突',
              });
            }
            if (!pinnedBindingsEqual(postPromptReviewerBinding, prePromptReviewerBinding)) {
              return respond({
                version: 1,
                ok: false,
                code: 'policy_conflict',
                message: 'OS 核验期间所选审查者已换绑至其他 GitHub App，请重新明确确认',
              });
            }
          } else if (
            prep.verifyActiveReviewerBinding
            && !prep.verifyActiveReviewerBinding({
              reviewerProfileId: p.reviewerProfileId,
              repository: p.repository,
              repositoryId: repoBinding.repositoryId,
              humanId: repoBinding.humanId,
            })
          ) {
            return respond({
              version: 1,
              ok: false,
              code: 'unauthorized',
              message: '所选审查者当前未绑定该仓库的活跃 Reviewer Bot 或与本人账号冲突',
            });
          }

          const prevProject = prep.trustedState.getProjectPolicy(p.projectId);
          const effectiveExecutorProfileId =
            p.executorProfileId ?? prevProject?.defaultExecutorProfileId;
          if (
            effectiveExecutorProfileId !== undefined
            && effectiveExecutorProfileId === p.reviewerProfileId
          ) {
            return respond({
              version: 1,
              ok: false,
              code: 'policy_conflict',
              message: '明鉴独立审查者不可与执行者为同一 Profile',
            });
          }

          const updated = await prep.protectedReviewerStore.setProjectReviewer({
            projectId: p.projectId,
            repository: p.repository,
            reviewerProfileId: p.reviewerProfileId,
            expectedRevision: p.expectedRevision,
            ...(effectiveExecutorProfileId !== undefined
              ? { executorProfileId: effectiveExecutorProfileId }
              : {}),
            assertBeforeCommit: async () => {
              if (closed || typeof gate.reverifyLiveSubjectForBotWrite !== 'function') {
                throw new Error('host_closed_or_unverified');
              }
              if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
                throw new Error('isolation_degraded');
              }
              if (options.authority.getRevocationEpoch() !== startedAtRevocationEpoch) {
                throw new Error('revoked_during_set_reviewer');
              }
              const live = await gate.reverifyLiveSubjectForBotWrite({
                selfCred,
                peerCred,
                subjectPid: preSubject.subjectPid,
                subjectStartTimeTicks: preSubject.subjectStartTimeTicks,
                uid: preSubject.uid,
                desktopSessionId: preSubject.desktopSessionId,
                sessionId: preSubject.osSessionId,
                invalidationEpoch: preInvalidationEpoch,
              });
              // B1 & B2: Final synchronous checks AFTER the last await inside assertBeforeCommit
              // (ZERO awaits between these checks and Track A's atomic disk write):
              if (closed || live.allowed !== true) {
                throw new Error('desktop_session_lost');
              }
              if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
                throw new Error('isolation_degraded');
              }
              if (options.authority.getRevocationEpoch() !== startedAtRevocationEpoch) {
                throw new Error('revoked_during_set_reviewer');
              }
              if (
                preLinkedQuestSessionId !== undefined
                && (
                  !prep.trustedState.isSessionLive(preLinkedQuestSessionId)
                  || prep.trustedState.resolveQuestSessionId(verified) !== preLinkedQuestSessionId
                )
              ) {
                throw new Error('session_revoked_during_set_reviewer');
              }
              if (prep.resolveActiveReviewerBindingIdentity && prePromptReviewerBinding) {
                const finalBinding = prep.resolveActiveReviewerBindingIdentity({
                  reviewerProfileId: p.reviewerProfileId,
                  repository: p.repository,
                  repositoryId: repoBinding.repositoryId,
                  humanId: repoBinding.humanId,
                });
                if (!finalBinding || !pinnedBindingsEqual(finalBinding, prePromptReviewerBinding)) {
                  const err = new Error('reviewer_binding_changed') as Error & { code: string };
                  err.code = 'REVIEWER_BINDING_CHANGED';
                  throw err;
                }
              }
            },
          });

          // Changing or re-confirming reviewer (including same profileId after App rebind)
          // invalidates prior decisions & active project policy in trustedState!
          if (
            prevProject
            && prevProject.repository.toLowerCase() === p.repository.toLowerCase()
          ) {
            prep.trustedState.deactivateProjectPolicy(p.projectId);
          }

          if (!updated.reviewerProfileId) {
            return respond({ version: 1, ok: false, code: 'failed', message: '受保护审查者配置写入结果异常' });
          }

          return respond({
            version: 1,
            ok: true,
            method: 'change_decision.set_track_reviewer',
            receipt: Object.freeze({
              reviewerProfileId: updated.reviewerProfileId,
              revision: updated.revision,
            }),
          });
        } catch (error) {
          const errCode =
            error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
              ? (error as { code: string }).code
              : '';
          const msg = error instanceof Error ? error.message : '';
          if (
            errCode === 'REVISION_CONFLICT'
            || errCode === 'REVIEWER_BINDING_CHANGED'
            || errCode === 'REVIEWER_NOT_INDEPENDENT'
            || msg.includes('revision')
            || msg.includes('conflict')
          ) {
            return respond({ version: 1, ok: false, code: 'policy_conflict', message: '审查者配置版本或绑定冲突，请刷新后重试' });
          }
          return respond({ version: 1, ok: false, code: 'unauthorized', message: '受保护审查者配置更新被拒绝' });
        } finally {
          inFlightPrepareKeys.delete(projLock);
        }
      }

      if (req.method === 'change_decision.prepare_track') {
        const prep = options.prepareTrack;
        if (!prep || prep.protectedReviewerStore.enabled === false) {
          return respond({
            version: 1,
            ok: false,
            code: 'service_unavailable',
            message: '缺少可信状态准备来源，已禁用首次追踪准备入口',
          });
        }

        const p = req.payload;
        const projLock = `proj:${p.projectId}`;
        const taskLock = `task:${p.taskId}`;
        if (inFlightPrepareKeys.has(projLock) || inFlightPrepareKeys.has(taskLock)) {
          return respond({
            version: 1,
            ok: false,
            code: 'concurrent_registration',
            message: '该项目或任务已有进行中的追踪准备操作，请等待完成后重试',
          });
        }

        inFlightPrepareKeys.add(projLock);
        inFlightPrepareKeys.add(taskLock);
        try {
          const startedAtRevocationEpoch = options.authority.getRevocationEpoch();
          // Non-interactive OS desktop subject pre-attestation (no routine cache required).
          const preAttest = await gate.verifyPeerForBotOperation({
            selfCred,
            peerCred,
            tier: 'routine',
            action: 'change_decision.prepare_track.pre_attest',
            allowUserInteraction: false,
          });
          if (closed) {
            return respond({ version: 1, ok: false, code: 'service_unavailable' });
          }
          if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
            return respond({ version: 1, ok: false, code: 'isolation_unverified' });
          }
          if (
            !preAttest.attestation.attested
            || !preAttest.attestation.session
            || typeof preAttest.attestation.desktopSession?.uid !== 'number'
          ) {
            return respond({
              version: 1,
              ok: false,
              code: mapGateErrorToDecisionCode(preAttest),
              message: '缺少桌面主进程 OS 会话证明，已拒绝追踪准备',
            });
          }

          const preSubject = Object.freeze({
            osSessionId: preAttest.attestation.session.sessionId,
            desktopSessionId: preAttest.attestation.session.desktopSessionId,
            subjectPid: preAttest.attestation.session.subjectPid,
            subjectStartTimeTicks: preAttest.attestation.session.subjectStartTimeTicks,
            uid: preAttest.attestation.desktopSession.uid,
            invalidationEpoch: preAttest.invalidationEpoch,
          });

          // Require an explicit prior `link_session` (`hsess-*`) for this exact OS desktop subject.
          const linkedQuestSessionId = prep.trustedState.resolveQuestSessionId(preAttest);
          if (!linkedQuestSessionId) {
            return respond({
              version: 1,
              ok: false,
              code: 'human_verification_required',
              message: '请先通过桌面主进程完成显式会话关联，再准备追踪变更',
            });
          }
          const linkedOsInfo = prep.trustedState.resolveOsSessionLink(linkedQuestSessionId);
          if (!linkedOsInfo) {
            return respond({
              version: 1,
              ok: false,
              code: 'human_verification_required',
              message: '关联的 Quest 会话已失效，请重新关联',
            });
          }

          // Call Track B's async repository-scoped `resolveVerifiedHumanBinding`.
          const humanBinding = await prep.resolveVerifiedHumanBinding({
            osSessionId: preSubject.osSessionId,
            desktopSessionId: preSubject.desktopSessionId,
            subjectPid: preSubject.subjectPid,
            subjectStartTimeTicks: preSubject.subjectStartTimeTicks,
            uid: preSubject.uid,
            repository: p.ref.repository,
          });
          if (closed) {
            return respond({ version: 1, ok: false, code: 'service_unavailable' });
          }
          if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
            return respond({ version: 1, ok: false, code: 'isolation_unverified' });
          }
          if (
            !humanBinding
            || humanBinding.sessionId !== preSubject.osSessionId
            || humanBinding.initiatorId !== linkedOsInfo.initiatorId
            || humanBinding.humanId !== linkedOsInfo.humanId
            || humanBinding.repository.toLowerCase() !== p.ref.repository.toLowerCase()
            || !humanBinding.repositoryId
            || !humanBinding.canApprove
          ) {
            return respond({
              version: 1,
              ok: false,
              code: 'unauthorized',
              message: '缺少已核验的本人 GitHub 仓库绑定或审批权限，已拒绝追踪准备',
            });
          }

          // Resolve protected `(projectId, repository)` Mingjian reviewer from Track A store.
          // MUST check strict discriminated `ok === true` (NEVER accept `ok: false` even if `reviewerProfileId` is present!).
          const protectedReviewer = prep.protectedReviewerStore.resolveVerifiedProjectReviewer({
            projectId: p.projectId,
            repository: p.ref.repository,
            executorProfileId: p.executorProfileId,
          });
          if (closed) {
            return respond({ version: 1, ok: false, code: 'service_unavailable' });
          }
          if (protectedReviewer.ok !== true) {
            return respond({
              version: 1,
              ok: false,
              code:
                protectedReviewer.reason === 'binding_rebound_confirmation_required'
                || protectedReviewer.reason === 'reviewer_not_independent'
                  ? 'policy_conflict'
                  : 'unauthorized',
              message: '项目仓库受保护明鉴审查者未配置、已换绑待重新确认或核验失败，已拒绝追踪准备',
            });
          }
          const protectedReviewerProfileId = protectedReviewer.reviewerProfileId;
          const protectedReviewerRevision = protectedReviewer.revision;
          const protectedReviewerPinnedBinding = protectedReviewer.pinnedBinding;
          const verifiedRepoId = humanBinding.repositoryId;

          // Cross-verify immutable repositoryId and active Bot bindings inside the broker.
          const bindingsOk = await prep.verifyRepositoryBindings({
            binding: humanBinding,
            repository: p.ref.repository,
            repositoryId: verifiedRepoId,
            mergeIdentityMode: p.projectPolicy.mergeIdentityMode,
            executorProfileId: p.executorProfileId,
            reviewerProfileId: protectedReviewerProfileId,
          });
          if (closed) {
            return respond({ version: 1, ok: false, code: 'service_unavailable' });
          }
          if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
            return respond({ version: 1, ok: false, code: 'isolation_unverified' });
          }
          if (!bindingsOk) {
            return respond({
              version: 1,
              ok: false,
              code: 'unauthorized',
              message: '无法核实目标仓库不可变标识或角色绑定，已拒绝追踪准备',
            });
          }

          const targetPolicy = {
            projectId: p.projectId,
            repository: p.ref.repository,
            repositoryId: verifiedRepoId,
            mergeIdentityMode: p.projectPolicy.mergeIdentityMode,
            mergePolicyRevision: p.projectPolicy.mergePolicyRevision,
            reviewerProfileId: protectedReviewerProfileId,
            ...(p.projectPolicy.defaultExecutorProfileId !== undefined
              ? { defaultExecutorProfileId: p.projectPolicy.defaultExecutorProfileId }
              : {}),
          };

          const needsPolicyConfirm = prep.trustedState.requiresPolicyConfirmation(targetPolicy);
          let policyConfirmedByOs = false;
          let activeGateDecision = preAttest;

          if (needsPolicyConfirm) {
            const confirmDecision = await gate.verifyPeerForBotOperation({
              selfCred,
              peerCred,
              tier: 'high_risk',
              action: 'change_decision.confirm_policy',
              allowUserInteraction: true,
            });
            if (closed) {
              return respond({ version: 1, ok: false, code: 'service_unavailable' });
            }
            if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
              return respond({ version: 1, ok: false, code: 'isolation_unverified' });
            }
            if (
              !confirmDecision.allowed
              || !confirmDecision.coreCheck.allowed
              || !confirmDecision.coreCheck.highRiskVerified
              || !confirmDecision.attestation.session
            ) {
              return respond({
                version: 1,
                ok: false,
                code: mapGateErrorToDecisionCode(confirmDecision),
                message: '项目策略建立或变更需要 OS 真人核验确认，已拒绝追踪准备',
              });
            }
            if (
              confirmDecision.invalidationEpoch !== preSubject.invalidationEpoch
              || confirmDecision.attestation.session.sessionId !== preSubject.osSessionId
              || confirmDecision.attestation.session.desktopSessionId !== preSubject.desktopSessionId
              || confirmDecision.attestation.session.subjectPid !== preSubject.subjectPid
              || confirmDecision.attestation.session.subjectStartTimeTicks !== preSubject.subjectStartTimeTicks
              || confirmDecision.attestation.desktopSession?.uid !== preSubject.uid
            ) {
              return respond({
                version: 1,
                ok: false,
                code: 'human_verification_required',
                message: '策略确认期间桌面主体已变更，已阻止追踪准备',
              });
            }
            policyConfirmedByOs = true;
            activeGateDecision = confirmDecision;
          }

          // Post-confirmation async re-reads FIRST, then final OS liveness + sync state checks
          // immediately before `prepareTrackAtomic` (zero awaits between final check and commit).
          const postBinding = await prep.resolveVerifiedHumanBinding({
            osSessionId: preSubject.osSessionId,
            desktopSessionId: preSubject.desktopSessionId,
            subjectPid: preSubject.subjectPid,
            subjectStartTimeTicks: preSubject.subjectStartTimeTicks,
            uid: preSubject.uid,
            repository: p.ref.repository,
          });
          if (
            closed
            || !postBinding
            || postBinding.sessionId !== humanBinding.sessionId
            || postBinding.initiatorId !== humanBinding.initiatorId
            || postBinding.humanId !== humanBinding.humanId
            || postBinding.humanLogin !== humanBinding.humanLogin
            || postBinding.bindingId !== humanBinding.bindingId
            || postBinding.repository.toLowerCase() !== p.ref.repository.toLowerCase()
            || postBinding.repositoryId !== humanBinding.repositoryId
            || !postBinding.canApprove
          ) {
            return respond({
              version: 1,
              ok: false,
              code: 'human_verification_required',
              message: '追踪准备期间本人 GitHub 绑定或会话已变更，已中止',
            });
          }

          // Re-verify protected reviewer strict `ok === true`, identity, revision, AND pinnedBinding
          // did NOT change during async awaits (allows same-App PEM key rotation, blocks App rebind).
          const postReviewer = prep.protectedReviewerStore.resolveVerifiedProjectReviewer({
            projectId: p.projectId,
            repository: p.ref.repository,
            executorProfileId: p.executorProfileId,
          });
          if (
            closed
            || postReviewer.ok !== true
            || postReviewer.reviewerProfileId !== protectedReviewerProfileId
            || postReviewer.revision !== protectedReviewerRevision
            || !pinnedBindingsEqual(postReviewer.pinnedBinding, protectedReviewerPinnedBinding)
          ) {
            return respond({
              version: 1,
              ok: false,
              code: 'policy_conflict',
              message: '追踪准备期间受保护明鉴审查者配置或绑定已变更，已中止且无半成品状态',
            });
          }

          // Re-verify active repository & Bot bindings after async awaits.
          const postBindingsOk = await prep.verifyRepositoryBindings({
            binding: postBinding,
            repository: p.ref.repository,
            repositoryId: verifiedRepoId,
            mergeIdentityMode: p.projectPolicy.mergeIdentityMode,
            executorProfileId: p.executorProfileId,
            reviewerProfileId: protectedReviewerProfileId,
          });
          if (closed || !postBindingsOk) {
            return respond({
              version: 1,
              ok: false,
              code: 'unauthorized',
              message: '追踪准备期间目标仓库或角色绑定已失效，已中止且无半成品状态',
            });
          }

          // Final non-interactive OS liveness re-check right before atomic commit.
          if (typeof gate.reverifyLiveSubjectForBotWrite !== 'function') {
            return respond({ version: 1, ok: false, code: 'isolation_unverified' });
          }
          const reverify = await gate.reverifyLiveSubjectForBotWrite({
            selfCred,
            peerCred,
            subjectPid: preSubject.subjectPid,
            subjectStartTimeTicks: preSubject.subjectStartTimeTicks,
            uid: preSubject.uid,
            desktopSessionId: preSubject.desktopSessionId,
            sessionId: preSubject.osSessionId,
            invalidationEpoch: preSubject.invalidationEpoch,
          });
          // B2: Final SYNCHRONOUS checks AFTER the last await with ZERO awaits before `prepareTrackAtomic`!
          if (
            closed
            || reverify.allowed !== true
            || (options.isolationGuard && !options.isolationGuard.verify().allowed)
            || options.authority.getRevocationEpoch() !== startedAtRevocationEpoch
            || !prep.trustedState.isSessionLive(linkedQuestSessionId)
            || prep.trustedState.resolveQuestSessionId(activeGateDecision) !== linkedQuestSessionId
          ) {
            return respond({
              version: 1,
              ok: false,
              code: 'human_verification_required',
              message: '追踪准备期间会话已撤销、锁屏、关闭或隔离降级，已中止且无半成品状态',
            });
          }

          const finalReviewer = prep.protectedReviewerStore.resolveVerifiedProjectReviewer({
            projectId: p.projectId,
            repository: p.ref.repository,
            executorProfileId: p.executorProfileId,
          });
          if (
            finalReviewer.ok !== true
            || finalReviewer.reviewerProfileId !== protectedReviewerProfileId
            || finalReviewer.revision !== protectedReviewerRevision
            || !pinnedBindingsEqual(finalReviewer.pinnedBinding, protectedReviewerPinnedBinding)
          ) {
            return respond({
              version: 1,
              ok: false,
              code: 'policy_conflict',
              message: '最终写前核验期间受保护明鉴审查者配置或绑定已变更，已中止且无半成品状态',
            });
          }

          if (prep.resolveActiveReviewerBindingIdentity) {
            const finalActiveBinding = prep.resolveActiveReviewerBindingIdentity({
              reviewerProfileId: protectedReviewerProfileId,
              repository: p.ref.repository,
              repositoryId: verifiedRepoId,
              humanId: postBinding.humanId,
            });
            if (
              !finalActiveBinding
              || !pinnedBindingsEqual(finalActiveBinding, protectedReviewerPinnedBinding)
            ) {
              return respond({
                version: 1,
                ok: false,
                code: 'policy_conflict',
                message: '最终写前核验期间审查者 Bot 绑定已变更或失效，已中止且无半成品状态',
              });
            }
          } else if (
            prep.verifyActiveReviewerBinding
            && !prep.verifyActiveReviewerBinding({
              reviewerProfileId: protectedReviewerProfileId,
              repository: p.ref.repository,
              repositoryId: verifiedRepoId,
              humanId: postBinding.humanId,
            })
          ) {
            return respond({
              version: 1,
              ok: false,
              code: 'policy_conflict',
              message: '最终写前核验期间审查者 Bot 绑定已失效，已中止且无半成品状态',
            });
          }

          const committed = prep.trustedState.prepareTrackAtomic({
            desktopSubject: {
              osSessionId: preSubject.osSessionId,
              desktopSessionId: preSubject.desktopSessionId,
              subjectPid: preSubject.subjectPid,
              subjectStartTimeTicks: preSubject.subjectStartTimeTicks,
              uid: preSubject.uid,
            },
            questSessionId: linkedQuestSessionId,
            initiatorId: postBinding.initiatorId,
            humanId: postBinding.humanId,
            humanLogin: postBinding.humanLogin,
            projectPolicy: targetPolicy,
            taskPin: {
              projectId: p.projectId,
              taskId: p.taskId,
              repository: p.ref.repository,
              repositoryId: verifiedRepoId,
              number: p.ref.number,
              pinnedExecutorProfileId: p.executorProfileId,
            },
            policyConfirmedByOs,
          });
          if (!committed.ok) {
            const mappedCode: ChangeDecisionIpcErrorCode =
              committed.code === 'task_pin_drift_rejected' || committed.code === 'task_project_conflict'
                ? 'task_pin_conflict'
                : committed.code === 'policy_confirmation_required'
                  ? 'human_verification_required'
                  : 'policy_conflict';
            return respond({
              version: 1,
              ok: false,
              code: mappedCode,
              message: committed.message,
            });
          }

          return respond({
            version: 1,
            ok: true,
            method: 'change_decision.prepare_track',
            receipt: Object.freeze({
              questSessionId: committed.record.session.questSessionId,
              projectId: committed.record.project.projectId,
              taskId: committed.record.taskPin.taskId,
              repository: committed.record.taskPin.repository,
              repositoryId: committed.record.taskPin.repositoryId,
              number: committed.record.taskPin.number,
              pinnedExecutorProfileId: committed.record.taskPin.pinnedExecutorProfileId,
              reviewerProfileId: committed.record.project.reviewerProfileId,
              mergeIdentityMode: committed.record.project.mergeIdentityMode,
              mergePolicyRevision: committed.record.project.mergePolicyRevision,
              policyConfirmed: committed.record.policyChanged,
            }),
          });
        } finally {
          inFlightPrepareKeys.delete(projLock);
          inFlightPrepareKeys.delete(taskLock);
        }
      }

      if (req.method === 'change_decision.revoke') {
        // Pre-attest desktop subject & Quest session mapping BEFORE awaiting routine verification
        // so a session switch A -> B while awaiting can NEVER revoke B's decisions.
        const preAttest = await gate.verifyPeerForBotOperation({
          selfCred,
          peerCred,
          tier: 'routine',
          action: 'change_decision.pre_attest',
          allowUserInteraction: false,
        });
        if (closed) {
          return respond({ version: 1, ok: false, code: 'service_unavailable' });
        }
        if (!preAttest.attestation.attested || !preAttest.attestation.session) {
          return respond({
            version: 1,
            ok: false,
            code: mapGateErrorToDecisionCode(preAttest),
          });
        }
        const preQuestSessionId = resolveMappedSessionId(resolveQuestSession, preAttest);
        if (!preQuestSessionId) {
          return respond({
            version: 1,
            ok: false,
            code: 'human_verification_required',
          });
        }

        const gateDecision = await gate.verifyPeerForBotOperation({
          selfCred,
          peerCred,
          tier: 'routine',
          action: 'change_decision.revoke',
          allowUserInteraction: false,
        });
        if (closed) {
          return respond({ version: 1, ok: false, code: 'service_unavailable' });
        }
        if (!gateDecision.allowed || !gateDecision.attestation.session) {
          return respond({
            version: 1,
            ok: false,
            code: mapGateErrorToDecisionCode(gateDecision),
          });
        }
        const postQuestSessionId = resolveMappedSessionId(resolveQuestSession, gateDecision);
        if (
          !postQuestSessionId
          || postQuestSessionId !== preQuestSessionId
          || gateDecision.invalidationEpoch !== preAttest.invalidationEpoch
          || gateDecision.attestation.session.sessionId !== preAttest.attestation.session.sessionId
          || gateDecision.attestation.session.desktopSessionId !== preAttest.attestation.session.desktopSessionId
          || gateDecision.attestation.session.subjectPid !== preAttest.attestation.session.subjectPid
          || gateDecision.attestation.session.subjectStartTimeTicks !== preAttest.attestation.session.subjectStartTimeTicks
        ) {
          return respond({
            version: 1,
            ok: false,
            code: 'human_verification_required',
            message: '撤销核验期间桌面主体或 Quest 会话已切换，已阻止误撤其他会话决定',
          });
        }
        const p = req.payload;
        const revokedCount = options.authority.revokeDecisions({
          sessionId: preQuestSessionId,
          ...(p.decisionId !== undefined ? { decisionId: p.decisionId } : {}),
          ...(p.projectId !== undefined ? { projectId: p.projectId } : {}),
          ...(p.taskId !== undefined ? { taskId: p.taskId } : {}),
          ...(p.ref !== undefined ? { repository: p.ref.repository, number: p.ref.number } : {}),
        });
        return respond({
          version: 1,
          ok: true,
          method: 'change_decision.revoke',
          revokedCount,
        });
      }

      // B1 & B2: Non-interactive pre-attestation BEFORE prompting for high-risk OS verification.
      // Does NOT require a pre-existing routine grant (`preAttest.allowed` may be false when OS
      // auth hasn't run yet); we only require OS desktop subject attestation (`attested: true`)
      // so we pin the original desktop subject, invalidationEpoch, revocationEpoch, and Quest
      // session mapping BEFORE the interactive prompt. High-risk OS verification still prompts
      // strictly once.
      const startedAtRevocationEpoch = options.authority.getRevocationEpoch();
      const preAttest = await gate.verifyPeerForBotOperation({
        selfCred,
        peerCred,
        tier: 'routine',
        action: 'change_decision.pre_attest',
        allowUserInteraction: false,
      });
      if (closed) {
        return respond({ version: 1, ok: false, code: 'service_unavailable' });
      }
      if (!preAttest.attestation.attested || !preAttest.attestation.session) {
        return respond({
          version: 1,
          ok: false,
          code: mapGateErrorToDecisionCode(preAttest),
          message: '缺少桌面主进程 OS 会话证明，已拒绝登记决定',
        });
      }
      const preSession = Object.freeze({
        sessionId: preAttest.attestation.session.sessionId,
        desktopSessionId: preAttest.attestation.session.desktopSessionId,
        subjectPid: preAttest.attestation.session.subjectPid,
        subjectStartTimeTicks: preAttest.attestation.session.subjectStartTimeTicks,
        invalidationEpoch: preAttest.invalidationEpoch,
      });
      const preQuestSessionId = resolveMappedSessionId(resolveQuestSession, preAttest);
      if (!preQuestSessionId) {
        return respond({
          version: 1,
          ok: false,
          code: 'human_verification_required',
          message: '当前桌面会话未绑定活跃 Quest 真人会话，已拒绝登记决定',
        });
      }

      // change_decision.record: single fresh OS-level high-risk human verification
      // (never reuses routine cache; rejects Daemon, renderer, and ordinary processes).
      const gateDecision = await gate.verifyPeerForBotOperation({
        selfCred,
        peerCred,
        tier: 'high_risk',
        action: 'change_decision.record',
        allowUserInteraction: true,
      });
      if (closed) {
        return respond({ version: 1, ok: false, code: 'service_unavailable' });
      }
      if (
        !gateDecision.allowed
        || !gateDecision.coreCheck.allowed
        || !gateDecision.coreCheck.highRiskVerified
        || !gateDecision.attestation.session
      ) {
        return respond({
          version: 1,
          ok: false,
          code: mapGateErrorToDecisionCode(gateDecision),
          message: '缺少桌面主进程 OS 核验或真人确认，已拒绝登记决定',
        });
      }

      const attestedSession = Object.freeze({
        sessionId: gateDecision.attestation.session.sessionId,
        desktopSessionId: gateDecision.attestation.session.desktopSessionId,
        subjectPid: gateDecision.attestation.session.subjectPid,
        subjectStartTimeTicks: gateDecision.attestation.session.subjectStartTimeTicks,
        uid: gateDecision.attestation.desktopSession?.uid ?? peerCred.uid,
        invalidationEpoch: gateDecision.invalidationEpoch,
      });

      const pinnedQuestSessionId = resolveMappedSessionId(resolveQuestSession, gateDecision);
      if (
        !pinnedQuestSessionId
        || pinnedQuestSessionId !== preQuestSessionId
        || attestedSession.invalidationEpoch !== preSession.invalidationEpoch
        || attestedSession.sessionId !== preSession.sessionId
        || attestedSession.desktopSessionId !== preSession.desktopSessionId
        || attestedSession.subjectPid !== preSession.subjectPid
        || attestedSession.subjectStartTimeTicks !== preSession.subjectStartTimeTicks
      ) {
        return respond({
          version: 1,
          ok: false,
          code: 'human_verification_required',
          message: 'OS 核验期间桌面主体或 Quest 真人会话已切换，已阻止登记决定',
        });
      }

      const p = req.payload;
      // B2: Enforce exact PR pin BEFORE any broker/upstream platform inspect (zero platform requests on wrong PR).
      if (
        options.isPullRequestPinned
        && !options.isPullRequestPinned({
          projectId: p.projectId,
          taskId: p.taskId,
          repository: p.ref.repository,
          number: p.ref.number,
        })
      ) {
        return respond({
          version: 1,
          ok: false,
          code: 'unauthorized',
          message: '目标 PR 未与该任务固定绑定，已拒绝登记决定',
        });
      }

      const result = await options.authority.registerDecision({
        osSession: {
          sessionId: pinnedQuestSessionId,
          desktopSessionId: attestedSession.desktopSessionId,
          subjectPid: attestedSession.subjectPid,
          subjectStartTimeTicks: attestedSession.subjectStartTimeTicks,
          uid: attestedSession.uid,
          source: 'os-human-verification',
          verifiedAtMs: gateDecision.humanVerification?.verifiedAt ?? now(),
        },
        projectId: p.projectId,
        taskId: p.taskId,
        executorProfileId: p.executorProfileId,
        ref: p.ref,
        mergeIdentityMode: p.mergeIdentityMode,
        mergePolicyRevision: p.mergePolicyRevision,
        decisionKind: p.decisionKind,
        expectedSnapshot: p.expectedSnapshot,
        ttlMs: p.ttlMs,
        startedAtRevocationEpoch,
        inspectLiveTarget: () => runWithChangeIpcReadContext(peerCred, async () => {
          if (closed) return undefined;
          if (options.isolationGuard && !options.isolationGuard.verify().allowed) return undefined;
          if (
            options.isPullRequestPinned
            && !options.isPullRequestPinned({
              projectId: p.projectId,
              taskId: p.taskId,
              repository: p.ref.repository,
              number: p.ref.number,
            })
          ) {
            return undefined;
          }
          // B2: Confirm Quest session mapping has not switched before issuing broker inspect.
          const currentMapped = resolveMappedSessionId(resolveQuestSession, gateDecision);
          if (currentMapped !== pinnedQuestSessionId) return undefined;

          const rawBrokerGrant = options.broker.changeBroker.resolve({
            sessionId: pinnedQuestSessionId,
            projectId: p.projectId,
            taskId: p.taskId,
            executorProfileId: p.executorProfileId,
            ref: p.ref,
            action: 'inspect',
            mergeIdentityMode: p.mergeIdentityMode,
            mergePolicyRevision: p.mergePolicyRevision,
            humanMergeAuthorized: false,
          });
          if (!rawBrokerGrant) return undefined;

          const resolvedAccess = changeAccess.authorize({
            sessionId: pinnedQuestSessionId,
            projectId: p.projectId,
            taskId: p.taskId,
            executorProfileId: p.executorProfileId,
            ref: p.ref,
            action: 'inspect',
            mergeIdentityMode: p.mergeIdentityMode,
            mergePolicyRevision: p.mergePolicyRevision,
            humanMergeAuthorized: false,
            assertCurrent: () => {
              throw new ChangeWriteRejected('decision_register_inspect_only');
            },
          });
          if (!resolvedAccess) return undefined;

          const facts = await resolvedAccess.provider.inspect(p.ref);
          if (closed) return undefined;
          if (options.isolationGuard && !options.isolationGuard.verify().allowed) return undefined;
          if (
            options.isPullRequestPinned
            && !options.isPullRequestPinned({
              projectId: p.projectId,
              taskId: p.taskId,
              repository: p.ref.repository,
              number: p.ref.number,
            })
          ) {
            return undefined;
          }
          const resolvedMode = rawBrokerGrant.binding.mergeIdentityMode ?? 'agent_profile';
          return {
            humanId: rawBrokerGrant.binding.humanId,
            executorProfileId: rawBrokerGrant.binding.executorProfileId,
            executorId: rawBrokerGrant.binding.executorId,
            bindingId: resolvedAccess.bindingId,
            mergeIdentityMode: resolvedMode,
            mergePolicyRevision: p.mergePolicyRevision,
            facts,
          };
        }),
        assertOsSessionLive: async () => {
          if (closed || typeof gate.reverifyLiveSubjectForBotWrite !== 'function') {
            return false;
          }
          if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
            return false;
          }
          const live = await gate.reverifyLiveSubjectForBotWrite({
            selfCred,
            peerCred,
            subjectPid: attestedSession.subjectPid,
            subjectStartTimeTicks: attestedSession.subjectStartTimeTicks,
            uid: attestedSession.uid,
            desktopSessionId: attestedSession.desktopSessionId,
            sessionId: attestedSession.sessionId,
            invalidationEpoch: attestedSession.invalidationEpoch,
          });
          // B2 & B3: Re-check closed, live isolationGuard, exact PR pin, and unchanged Quest session mapping AFTER async reverify.
          if (closed || live.allowed !== true) {
            return false;
          }
          if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
            return false;
          }
          if (
            options.isPullRequestPinned
            && !options.isPullRequestPinned({
              projectId: p.projectId,
              taskId: p.taskId,
              repository: p.ref.repository,
              number: p.ref.number,
            })
          ) {
            return false;
          }
          const postReverifyMapped = resolveMappedSessionId(resolveQuestSession, gateDecision);
          if (postReverifyMapped !== pinnedQuestSessionId) {
            return false;
          }
          return true;
        },
      });

      if (closed) {
        return respond({ version: 1, ok: false, code: 'service_unavailable' });
      }
      if (!result.ok) {
        return respond({
          version: 1,
          ok: false,
          code: result.code,
          message: result.message,
        });
      }

      return respond({
        version: 1,
        ok: true,
        method: 'change_decision.record',
        receipt: result.receipt,
      });
    },
  });

  return {
    socketPath: server.socketPath,
    selfCred: server.selfCred,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await server.close();
    },
  };
}
