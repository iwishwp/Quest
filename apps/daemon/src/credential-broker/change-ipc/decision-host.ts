import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { createChangeAccess } from '../../change-providers/access.js';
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
   * Maps an OS-attested desktop session to the active Quest human `sessionId`
   * owned by the broker host (NEVER accepted from client IPC payloads).
   * Defaults to `gateDecision.attestation.session.sessionId`.
   */
  readonly resolveQuestSessionId?: (
    gateDecision: BotOperationGateDecision,
  ) => string | undefined;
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

/**
 * Standalone OS-isolated Human Decision Registration Host for Track D.
 *
 * Listens on a dedicated Unix domain socket separate from Daemon's `changeSocketPath`.
 * Only the OS-attested Desktop Main process with fresh OS-level human verification
 * can register or revoke human approval decisions, and every registration re-reads
 * live PR facts, independent review, principals, and bindingId inside the broker.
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

      if (!options.isolationGate) {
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
          message: '缺少 OS 桌面会话证明与真人核验门禁，已禁用决定登记',
        });
      }

      const gate = options.isolationGate;
      const req = parsed.request;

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
        const questSessionId = options.resolveQuestSessionId
          ? options.resolveQuestSessionId(gateDecision)
          : gateDecision.attestation.session.sessionId;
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
        const questSessionId = options.resolveQuestSessionId
          ? options.resolveQuestSessionId(gateDecision)
          : gateDecision.attestation.session.sessionId;
        if (!questSessionId) {
          return respond({
            version: 1,
            ok: false,
            code: 'human_verification_required',
          });
        }
        const p = req.payload;
        const revokedCount = options.authority.revokeDecisions({
          sessionId: questSessionId,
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

      // change_decision.record: requires fresh OS-level high-risk human verification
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

      const attestedSession = gateDecision.attestation.session;
      const questSessionId = options.resolveQuestSessionId
        ? options.resolveQuestSessionId(gateDecision)
        : attestedSession.sessionId;
      if (!questSessionId) {
        return respond({
          version: 1,
          ok: false,
          code: 'human_verification_required',
          message: '当前桌面会话未绑定活跃 Quest 真人会话，已拒绝登记决定',
        });
      }

      const p = req.payload;
      const result = await options.authority.registerDecision({
        osSession: {
          sessionId: questSessionId,
          desktopSessionId: attestedSession.desktopSessionId,
          subjectPid: attestedSession.subjectPid,
          subjectStartTimeTicks: attestedSession.subjectStartTimeTicks,
          uid: gateDecision.attestation.desktopSession?.uid ?? peerCred.uid,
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
        inspectLiveTarget: () => runWithChangeIpcReadContext(peerCred, async () => {
          const rawBrokerGrant = options.broker.changeBroker.resolve({
            sessionId: questSessionId,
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
            sessionId: questSessionId,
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
          const live = await gate.reverifyLiveSubjectForBotWrite({
            selfCred,
            peerCred,
            subjectPid: attestedSession.subjectPid,
            subjectStartTimeTicks: attestedSession.subjectStartTimeTicks,
            uid: gateDecision.attestation.desktopSession?.uid ?? peerCred.uid,
            desktopSessionId: attestedSession.desktopSessionId,
            sessionId: attestedSession.sessionId,
            invalidationEpoch: gateDecision.invalidationEpoch,
          });
          return live.allowed === true;
        },
      });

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
