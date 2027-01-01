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
