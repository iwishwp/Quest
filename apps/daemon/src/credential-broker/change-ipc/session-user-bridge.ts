import type { GitHubUserCredentialService } from '../github-user/index.js';
import type { BrokerTrustedChangeState } from './trusted-state.js';

/**
 * Wraps Track B's `GitHubUserCredentialService` (which keys bindings by the real OS
 * `linux-logind:*` session ID + `initiatorId`) so `createGitHubIntegratedBroker`
 * (which receives Daemon's `hsess-*` grantId as `sessionId` and compares `ref.sessionId`)
 * operates strictly through the verified 1:1 session link in `BrokerTrustedChangeState`.
 *
 * Security invariants:
 * - Never exposes raw OAuth tokens or bypasses Track B checks.
 * - Rejects or returns empty immediately if either the `hsess-*` link or the underlying
 *   OS session / initiator is missing, revoked, inactive, or mismatched.
 * - Never falls back to first binding or same-UID lookup.
 */
export function createSessionMappedGitHubUserService(options: {
  readonly rawUserService: GitHubUserCredentialService;
  readonly trustedState: BrokerTrustedChangeState;
}): GitHubUserCredentialService {
  const { rawUserService, trustedState } = options;

  function resolveLiveLink(questSessionId: string, initiatorId: string) {
    const link = trustedState.resolveOsSessionLink(questSessionId);
    if (!link || link.initiatorId !== initiatorId) {
      return undefined;
    }
    return link;
  }

  return {
    getIsolationStatus: () => rawUserService.getIsolationStatus(),
    startAuthorization: (req) => rawUserService.startAuthorization(req),
    pollAuthorization: (req) => rawUserService.pollAuthorization(req),
    cancelAuthorization: (req) => rawUserService.cancelAuthorization(req),
    getFlowStatus(flowId: string, sessionId: string, initiatorId: string) {
      const link = resolveLiveLink(sessionId, initiatorId);
      if (!link) return undefined;
      return rawUserService.getFlowStatus(flowId, link.osSessionId, link.initiatorId);
    },
    startReauthentication(req) {
      const link = resolveLiveLink(req.sessionId, req.initiatorId);
      if (!link) return Promise.reject(new Error('会话关联已失效或未建立'));
      return rawUserService.startReauthentication({
        ...req,
        sessionId: link.osSessionId,
        initiatorId: link.initiatorId,
      });
    },
    getBindingRef(bindingId: string, sessionId: string, initiatorId: string) {
      const link = resolveLiveLink(sessionId, initiatorId);
      if (!link) return undefined;
      const ref = rawUserService.getBindingRef(bindingId, link.osSessionId, link.initiatorId);
      if (
        !ref
        || ref.status !== 'active'
        || ref.sessionId !== link.osSessionId
        || ref.initiatorId !== link.initiatorId
        || ref.humanId !== link.humanId
      ) {
        return undefined;
      }
      return Object.freeze({
        ...ref,
        sessionId: link.questSessionId,
      });
    },
    verifyRepositoryAccess(req) {
      const link = resolveLiveLink(req.sessionId, req.initiatorId);
      if (!link) {
        return Promise.reject(new Error('会话关联已失效或未建立'));
      }
      return rawUserService.verifyRepositoryAccess({
        ...req,
        sessionId: link.osSessionId,
        initiatorId: link.initiatorId,
      });
    },
    listBindingRefs(sessionId: string, initiatorId: string) {
      const link = resolveLiveLink(sessionId, initiatorId);
      if (!link) return [];
      const rawRefs = rawUserService.listBindingRefs(link.osSessionId, link.initiatorId);
      return rawRefs
        .filter(
          (ref) =>
            ref.status === 'active'
            && ref.sessionId === link.osSessionId
            && ref.initiatorId === link.initiatorId
            && ref.humanId === link.humanId,
        )
        .map((ref) =>
          Object.freeze({
            ...ref,
            // Project sessionId to the correlated `hsess-*` only after exact OS-session match.
            sessionId: link.questSessionId,
          }),
        );
    },
    unbind(req) {
      const link = resolveLiveLink(req.sessionId, req.initiatorId);
      if (!link) return Promise.reject(new Error('会话关联已失效或未建立'));
      return rawUserService.unbind({
        ...req,
        sessionId: link.osSessionId,
        initiatorId: link.initiatorId,
      });
    },
    createScopedReadTransport(req) {
      const link = resolveLiveLink(req.sessionId, req.initiatorId);
      if (!link) {
        throw new Error('缺少有效的跨会话绑定，已拒绝受控读取');
      }
      const underlying = rawUserService.createScopedReadTransport({
        ...req,
        sessionId: link.osSessionId,
        initiatorId: link.initiatorId,
      });
      return async (httpReq) => {
        if (!resolveLiveLink(req.sessionId, req.initiatorId)) {
          throw new Error('会话关联已撤销，已阻止受控读取');
        }
        return underlying(httpReq);
      };
    },
    authorizePullRequestApproval(req) {
      const link = resolveLiveLink(req.sessionId, req.initiatorId);
      if (!link) return undefined;
      const underlying = rawUserService.authorizePullRequestApproval({
        ...req,
        sessionId: link.osSessionId,
        initiatorId: link.initiatorId,
      });
      if (!underlying) return undefined;
      return async (httpReq) => {
        if (!resolveLiveLink(req.sessionId, req.initiatorId)) {
          throw new Error('会话关联已撤销，已阻止审批');
        }
        return underlying(httpReq);
      };
    },
    authorizePullRequestUserMerge(req) {
      const link = resolveLiveLink(req.sessionId, req.initiatorId);
      if (!link) return undefined;
      const origAssertLive = req.assertSessionLive;
      return rawUserService.authorizePullRequestUserMerge({
        ...req,
        sessionId: link.osSessionId,
        initiatorId: link.initiatorId,
        assertSessionLive: () => {
          if (!resolveLiveLink(req.sessionId, req.initiatorId)) {
            throw new Error('session_link_revoked');
          }
          origAssertLive?.();
        },
      });
    },
  };
}
