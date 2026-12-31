import { AsyncLocalStorage } from 'node:async_hooks';
import type { GitHubMergeIdentityMode } from '@quest/protocol';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { createChangeAccess } from '../../change-providers/access.js';
import { redactSensitiveText } from '../core/sanitize.js';
import type { CallerAttestation, CallerAttestationVerifier } from '../core/types.js';
import {
  evaluateLinuxPeerIsolation,
  startLinuxPeerCredServer,
  type LinuxPeerCredServerHandle,
  type SecretStoreDirStat,
} from '../host/linux-peercred.js';
import type { KernelPeerCredentials, PeerIsolationDecision } from '../host/types.js';
import type { GitHubIntegratedBroker } from '../integration/github-broker.js';
import {
  evaluateChangeIpcHostPrerequisites,
  isTrustedHumanDecisionRecordValidForOperation,
  type ChangeIpcReadinessReport,
  type TrustedHumanDecisionAuthority,
  type TrustedHumanDecisionRecord,
} from './prerequisites.js';
import {
  parseChangeIpcRequest,
  sanitizeChangeFacts,
  sanitizeChangeIpcStatus,
  serializeChangeIpcMessage,
  type ChangeIpcErrorCode,
  type ChangeIpcResponse,
} from './protocol.js';

interface ChangeIpcRequestContext {
  readonly peerCred: KernelPeerCredentials;
  readonly decision?: TrustedHumanDecisionRecord;
}

const requestContextStorage = new AsyncLocalStorage<ChangeIpcRequestContext>();

/**
 * Creates a `CallerAttestationVerifier` bound to the active Change IPC request's
 * kernel `SO_PEERCRED` peer and server-side `TrustedHumanDecisionAuthority` record.
 *
 * Designed to be passed into `createGitHubIntegratedBroker({ callerVerifier, ... })`
 * by Track A when composing the standalone isolated broker host.
 *
 * Security invariants:
 * - Never trusts client IPC payload claims for human identity or approval clicks.
 * - For `approve`, returns an attested human caller ONLY when the host has verified
 *   a live, non-revoked, non-expired `TrustedHumanDecisionRecord` for the exact session.
 * - For `read` and `merge`, attests `daemon-executor` from kernel `SO_PEERCRED`.
 */
export function createChangeIpcCallerVerifier(
  options?: { readonly now?: () => number },
): CallerAttestationVerifier {
  const now = options?.now ?? (() => Date.now());
  return {
    verifyCaller(context): CallerAttestation | undefined {
      const active = requestContextStorage.getStore();
      if (!active) return undefined;

      if (context.operation === 'approve') {
        const decision = active.decision;
        if (
          !decision
          || decision.revoked === true
          || decision.sessionId !== context.sessionId
          || decision.taskId !== context.taskId
          || (decision.expiresAtMs !== undefined && now() > decision.expiresAtMs)
        ) {
          return undefined;
        }
        return Object.freeze({
          source: 'trusted-host-channel',
          actorKind: 'human',
          peerProcessId: active.peerCred.pid,
          sessionId: decision.sessionId,
          humanId: decision.humanId,
          humanInteractionVerified: true,
          verifiedAtMs: decision.decidedAtMs,
        });
      }

      // `read` and `merge` are executed by the authenticated Daemon process via SO_PEERCRED.
      return Object.freeze({
        source: 'kernel-peer-cred',
        actorKind: 'daemon-executor',
        peerProcessId: active.peerCred.pid,
        executorProfileId: context.executorProfileId,
        verifiedAtMs: now(),
      });
    },
  };
}

export interface IsolatedChangeIpcHostOptions {
  readonly socketPath: string;
  readonly socketModeOctal?: string;
  readonly helperBinaryPath: string;
  readonly broker: GitHubIntegratedBroker;
  /**
   * Independent server-side source of live human decisions (e.g. Desktop Main -> Broker
   * over an OS-attested channel). When omitted, read status reports
   * `trusted_decision_source_missing` and all write operations fail closed.
   */
  readonly decisionAuthority?: TrustedHumanDecisionAuthority;
  /**
   * Optional explicit readiness hint for independent reviewer configuration.
   * Defaults to true when omitted (actual review verification is still enforced live by broker).
   */
  readonly hasIndependentReviewSource?: boolean;
  readonly expectedBrokerUid?: number;
  readonly trustedClientUids?: readonly number[];
  readonly trustedClientExePaths?: readonly string[];
  readonly secretStoreDir?: string;
  readonly isTrustedDaemonAttested?: (peerCred: KernelPeerCredentials) => boolean;
  readonly statSecretStoreDir?: (dir: string) => SecretStoreDirStat | undefined;
  readonly writeTimeoutMs?: number;
  readonly now?: () => number;
  /**
   * Programmatic test-only peer policy evaluator.
   * NEVER wired to environment variables, CLI flags, or IPC payload fields.
   */
  readonly evaluatePeerPolicy?: (input: {
    readonly selfCred: KernelPeerCredentials;
    readonly peerCred: KernelPeerCredentials;
  }) => PeerIsolationDecision;
}

export interface IsolatedChangeIpcHostHandle {
  readonly socketPath: string;
  readonly selfCred: KernelPeerCredentials;
  readonly readiness: ChangeIpcReadinessReport;
  close(): Promise<void>;
}

const DEFAULT_WRITE_TIMEOUT_MS = 15_000;

function mapPeerDecisionToIpcError(decision: PeerIsolationDecision): ChangeIpcErrorCode {
  if (decision.reason === 'unsupported') return 'unsupported_platform';
  if (decision.reason === 'peer_untrusted') return 'peer_untrusted';
  return 'isolation_unverified';
}

function sanitizePublicRejectMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    const cleaned = redactSensitiveText(error.message).replace(/[\r\n\0]+/g, ' ').trim();
    if (cleaned.length > 0 && cleaned.length <= 280) {
      return cleaned;
    }
  }
  return fallback;
}

/**
 * Starts the standalone OS-isolated Change IPC host for Track D.
 *
 * Bridges Daemon <-> isolated Broker host over Linux Unix domain socket + `SO_PEERCRED`,
 * executing every inspect/approve/merge exclusively inside the broker through the real
 * `createChangeAccess(broker.changeBroker)` and GitHub provider without ever crossing
 * JS callbacks, raw tokens, private keys, or generic HTTP over IPC.
 */
export async function startIsolatedChangeIpcHost(
  options: IsolatedChangeIpcHostOptions,
): Promise<IsolatedChangeIpcHostHandle> {
  if (process.platform !== 'linux') {
    throw new Error(`change_ipc_unsupported_platform:${process.platform}`);
  }

  const now = options.now ?? (() => Date.now());
  const writeTimeoutMs = options.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
  const changeAccess = createChangeAccess(options.broker.changeBroker);
  const inFlightWrites = new Set<string>();
  let closed = false;

  function evaluatePeer(
    selfCred: KernelPeerCredentials,
    peerCred: KernelPeerCredentials,
  ): PeerIsolationDecision {
    if (options.evaluatePeerPolicy) {
      return options.evaluatePeerPolicy({ selfCred, peerCred });
    }
    const trustedHostAttested = options.isTrustedDaemonAttested
      ? options.isTrustedDaemonAttested(peerCred) === true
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
      // Daemon-to-broker peer transport verification is separate from human approval;
      // human approval intent is enforced independently via `decisionAuthority`.
      humanVerificationVerified: trustedHostAttested,
      statSecretStoreDir: options.statSecretStoreDir,
    }).decision;
  }

  function computeReadiness(isolationVerified: boolean): ChangeIpcReadinessReport {
    return evaluateChangeIpcHostPrerequisites({
      platform: process.platform,
      hasBroker: true,
      isolationVerified,
      hasTrustedDecisionAuthority: options.decisionAuthority !== undefined,
      hasIndependentReviewSource: options.hasIndependentReviewSource,
    });
  }

  function respond(message: ChangeIpcResponse): string {
    return serializeChangeIpcMessage(message);
  }

  const server: LinuxPeerCredServerHandle = await startLinuxPeerCredServer({
    socketPath: options.socketPath,
    socketModeOctal: options.socketModeOctal ?? '0600',
    helperBinaryPath: options.helperBinaryPath,
    async onRequest({ payload, peerCred, selfCred }) {
      if (closed) {
        return respond({ version: 1, ok: false, code: 'service_unavailable' });
      }

      const parsed = parseChangeIpcRequest(payload);
      if (!parsed.ok) {
        return respond({ version: 1, ok: false, code: parsed.code });
      }

      const peerDecision = evaluatePeer(selfCred, peerCred);
      if (!peerDecision.allowed) {
        return respond({
          version: 1,
          ok: false,
          code: mapPeerDecisionToIpcError(peerDecision),
        });
      }

      const req = parsed.request;

      if (req.method === 'change.get_status') {
        const readiness = computeReadiness(true);
        const state = readiness.readyForWrite
          ? 'ready'
          : readiness.readyForRead
            ? 'read_only'
            : 'unavailable';
        return respond({
          version: 1,
          ok: true,
          method: 'change.get_status',
          status: sanitizeChangeIpcStatus({
            platform: readiness.platform,
            state,
            readyForRead: readiness.readyForRead,
            readyForWrite: readiness.readyForWrite,
            gaps: readiness.gaps,
          }),
        });
      }

      if (req.method === 'change.resolve') {
        const scope = req.payload;
        if (scope.action !== 'inspect' && !options.decisionAuthority) {
          return respond({
            version: 1,
            ok: false,
            code: 'trusted_decision_source_missing',
            message: '缺少独立于 Daemon 的可信真人决定来源，已拒绝写入授权',
          });
        }

        let resolveDecision: TrustedHumanDecisionRecord | undefined;
        if (scope.action === 'approve') {
          const mergeMode: GitHubMergeIdentityMode = scope.mergeIdentityMode ?? 'agent_profile';
          const mergePolicyRevision = scope.mergePolicyRevision ?? 0;
          const liveDecision = options.decisionAuthority!.getLiveDecision({
            sessionId: scope.sessionId,
            projectId: scope.projectId,
            taskId: scope.taskId,
            repository: scope.ref.repository,
            number: scope.ref.number,
            mergeIdentityMode: mergeMode,
            mergePolicyRevision,
            operation: 'approve',
          });
          if (
            !liveDecision
            || (liveDecision.source !== 'trusted-host-channel' && liveDecision.source !== 'os-human-verification')
            || liveDecision.revoked === true
            || (liveDecision.expiresAtMs !== undefined && now() > liveDecision.expiresAtMs)
            || liveDecision.sessionId !== scope.sessionId
            || liveDecision.projectId !== scope.projectId
            || liveDecision.taskId !== scope.taskId
            || liveDecision.repository !== scope.ref.repository
            || liveDecision.number !== scope.ref.number
            || liveDecision.mergeIdentityMode !== mergeMode
            || liveDecision.mergePolicyRevision !== mergePolicyRevision
          ) {
            return respond({ version: 1, ok: false, code: 'unauthorized' });
          }
          resolveDecision = liveDecision;
        }

        const resolved = requestContextStorage.run({ peerCred, decision: resolveDecision }, () =>
          changeAccess.authorize({
            sessionId: scope.sessionId,
            projectId: scope.projectId,
            taskId: scope.taskId,
            executorProfileId: scope.executorProfileId,
            ref: scope.ref,
            action: scope.action,
            mergeIdentityMode: scope.mergeIdentityMode,
            mergePolicyRevision: scope.mergePolicyRevision,
            // Never trust client-supplied humanMergeAuthorized during resolve.
            humanMergeAuthorized: false,
            assertCurrent: () => {
              throw new ChangeWriteRejected('resolve 阶段禁止触发写入');
            },
          }),
        );
        if (!resolved) {
          return respond({ version: 1, ok: false, code: 'unauthorized' });
        }
        return respond({
          version: 1,
          ok: true,
          method: 'change.resolve',
          humanLogin: resolved.humanLogin,
          bindingId: resolved.bindingId,
        });
      }

      if (req.method === 'change.inspect') {
        const { scope, expectedBindingId } = req.payload;
        return requestContextStorage.run({ peerCred }, async () => {
          const resolved = changeAccess.authorize({
            sessionId: scope.sessionId,
            projectId: scope.projectId,
            taskId: scope.taskId,
            executorProfileId: scope.executorProfileId,
            ref: scope.ref,
            action: 'inspect',
            mergeIdentityMode: scope.mergeIdentityMode,
            mergePolicyRevision: scope.mergePolicyRevision,
            assertCurrent: () => {
              throw new ChangeWriteRejected('inspect 阶段禁止触发写入');
            },
          });
          if (!resolved) {
            return respond({ version: 1, ok: false, code: 'unauthorized' });
          }
          if (expectedBindingId !== undefined && resolved.bindingId !== expectedBindingId) {
            return respond({ version: 1, ok: false, code: 'unauthorized' });
          }
          try {
            const rawFacts = await resolved.provider.inspect(scope.ref);
            const sanitized = sanitizeChangeFacts(rawFacts);
            if (!sanitized) {
              return respond({
                version: 1,
                ok: false,
                code: 'failed',
                message: '平台返回了无效或受限的变更事实',
              });
            }
            return respond({
              version: 1,
              ok: true,
              method: 'change.inspect',
              humanLogin: resolved.humanLogin,
              bindingId: resolved.bindingId,
              facts: sanitized,
            });
          } catch {
            return respond({
              version: 1,
              ok: false,
              code: 'failed',
              message: '无法核对平台变更状态',
            });
          }
        });
      }

      // Write paths: change.approve / change.merge
      if (!options.decisionAuthority) {
        return respond({
          version: 1,
          ok: false,
          code: 'trusted_decision_source_missing',
          message: '缺少独立于 Daemon 的可信真人决定来源，已拒绝写入',
        });
      }

      const { scope, expectedBindingId, expectedFacts } = req.payload;
      const operation: 'approve' | 'merge' = req.method === 'change.approve' ? 'approve' : 'merge';
      const mergeMode: GitHubMergeIdentityMode = scope.mergeIdentityMode ?? 'agent_profile';
      const mergePolicyRevision = scope.mergePolicyRevision ?? 0;
      const writeLockKey = `${scope.ref.repository.toLowerCase()}#${scope.ref.number}`;

      if (inFlightWrites.has(writeLockKey)) {
        return respond({
          version: 1,
          ok: false,
          code: 'write_rejected',
          message: '该变更已有进行中的写入操作，已拒绝并发写入',
        });
      }

      const verifyLiveDecision = ():
        | { readonly ok: true; readonly record: TrustedHumanDecisionRecord }
        | { readonly ok: false; readonly reasonCode: string } => {
        const record = options.decisionAuthority!.getLiveDecision({
          sessionId: scope.sessionId,
          projectId: scope.projectId,
          taskId: scope.taskId,
          repository: scope.ref.repository,
          number: scope.ref.number,
          baseRef: expectedFacts.baseRef,
          baseSha: expectedFacts.baseSha,
          headSha: expectedFacts.headSha,
          mergeIdentityMode: mergeMode,
          mergePolicyRevision,
          operation,
        });
        return isTrustedHumanDecisionRecordValidForOperation(record, {
          sessionId: scope.sessionId,
          projectId: scope.projectId,
          taskId: scope.taskId,
          repository: scope.ref.repository,
          number: scope.ref.number,
          baseRef: expectedFacts.baseRef,
          baseSha: expectedFacts.baseSha,
          headSha: expectedFacts.headSha,
          mergeIdentityMode: mergeMode,
          mergePolicyRevision,
          operation,
          nowMs: now(),
        });
      };

      const initialDecision = verifyLiveDecision();
      if (!initialDecision.ok) {
        return respond({
          version: 1,
          ok: false,
          code: 'write_rejected',
          message: `可信真人决定核验未通过（${initialDecision.reasonCode}），已拒绝写入`,
        });
      }

      const deadlineMs = now() + writeTimeoutMs;
      inFlightWrites.add(writeLockKey);
      try {
        return await requestContextStorage.run(
          { peerCred, decision: initialDecision.record },
          async () => {
            const assertCurrent = () => {
              if (closed || now() >= deadlineMs) {
                throw new ChangeWriteRejected('写入已超时或服务已关闭，已阻止派发');
              }
              const livePeer = evaluatePeer(selfCred, peerCred);
              if (!livePeer.allowed) {
                throw new ChangeWriteRejected('隔离对端边界已失效，已阻止派发');
              }
              const liveDecision = verifyLiveDecision();
              if (!liveDecision.ok || liveDecision.record.decisionId !== initialDecision.record.decisionId) {
                throw new ChangeWriteRejected('可信真人决定已撤销、过期或变更，已阻止派发');
              }
            };

            const resolved = changeAccess.authorize({
              sessionId: scope.sessionId,
              projectId: scope.projectId,
              taskId: scope.taskId,
              executorProfileId: scope.executorProfileId,
              ref: scope.ref,
              action: operation,
              mergeIdentityMode: scope.mergeIdentityMode,
              mergePolicyRevision: scope.mergePolicyRevision,
              humanMergeAuthorized: operation === 'merge' && mergeMode === 'human',
              assertCurrent,
            });
            if (!resolved || resolved.bindingId !== expectedBindingId) {
              return respond({
                version: 1,
                ok: false,
                code: 'write_rejected',
                message: '授权绑定已失效或策略不匹配，已拒绝写入',
              });
            }

            try {
              if (operation === 'approve') {
                await resolved.provider.approve(expectedFacts);
                return respond({ version: 1, ok: true, method: 'change.approve' });
              }
              await resolved.provider.merge(expectedFacts, scope.executorProfileId);
              return respond({ version: 1, ok: true, method: 'change.merge' });
            } catch (error) {
              if (error instanceof ChangeWriteRejected) {
                return respond({
                  version: 1,
                  ok: false,
                  code: 'write_rejected',
                  message: sanitizePublicRejectMessage(error, '平台或策略拒绝写入，请刷新核实'),
                });
              }
              // Unknown/timeout/transport errors MUST stay uncertain so Daemon reconciles read-only.
              return respond({
                version: 1,
                ok: false,
                code: 'write_uncertain',
                message: '平台结果未确认，请先刷新核实',
              });
            }
          },
        );
      } finally {
        inFlightWrites.delete(writeLockKey);
      }
    },
  });

  const initialReadiness = computeReadiness(true);

  return {
    socketPath: server.socketPath,
    selfCred: server.selfCred,
    readiness: initialReadiness,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await server.close();
    },
  };
}
