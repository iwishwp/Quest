import { AsyncLocalStorage } from 'node:async_hooks';
import type { GitHubMergeIdentityMode } from '@quest/protocol';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { createChangeAccess } from '../../change-providers/access.js';
import type { IsolationGuard } from '../core/isolation.js';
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
  type ChangeIpcScopePayload,
} from './protocol.js';

interface ChangeIpcRequestContext {
  readonly peerCred: KernelPeerCredentials;
  readonly decision?: TrustedHumanDecisionRecord;
}

const requestContextStorage = new AsyncLocalStorage<ChangeIpcRequestContext>();

/**
 * Runs a broker-internal read-only inspection bound to an attested kernel peer
 * without attaching any human approval decision (cannot satisfy `approve` caller checks).
 */
export function runWithChangeIpcReadContext<T>(
  peerCred: KernelPeerCredentials,
  fn: () => T,
): T {
  return requestContextStorage.run({ peerCred }, fn);
}

/**
 * Creates a `CallerAttestationVerifier` bound to the active Change IPC request's
 * kernel `SO_PEERCRED` peer and server-side frozen `TrustedHumanDecisionRecord`.
 *
 * Designed to be passed into `createGitHubIntegratedBroker({ callerVerifier, ... })`
 * by Track A when composing the standalone isolated broker host.
 *
 * Security invariants:
 * - Never trusts client IPC payload claims for human identity or approval clicks.
 * - For `approve`, returns an attested human caller ONLY when the host has verified
 *   a live, frozen, non-revoked, non-expired `TrustedHumanDecisionRecord` for the
 *   exact session, task, and executor profile.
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
      const nowMs = now();
      if (!Number.isFinite(nowMs) || nowMs <= 0) return undefined;

      if (context.operation === 'approve') {
        const decision = active.decision;
        if (
          !decision
          || decision.revoked === true
          || decision.sessionId !== context.sessionId
          || decision.taskId !== context.taskId
          || decision.executorProfileId !== context.executorProfileId
          || !Number.isFinite(decision.decidedAtMs)
          || decision.decidedAtMs <= 0
          || decision.decidedAtMs > nowMs
          || (decision.expiresAtMs !== undefined && (!Number.isFinite(decision.expiresAtMs) || nowMs >= decision.expiresAtMs))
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
        verifiedAtMs: nowMs,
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
  /**
   * Optional exact PR-pin guard enforcing Decision 4 (read-only inspect and write
   * operations are limited strictly to the exact PR pinned for `(projectId, taskId)`).
   */
  readonly isPullRequestPinned?: (input: {
    readonly projectId: string;
    readonly taskId: string;
    readonly repository: string;
    readonly number: number;
  }) => boolean;
  /**
   * Optional live isolation guard (B3) checked on every request and before dispatch.
   */
  readonly isolationGuard?: IsolationGuard;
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

  function resolveLivePrincipals(
    scope: ChangeIpcScopePayload,
    action: 'inspect' | 'approve' | 'merge',
    humanMergeAuthorized: boolean,
  ): { readonly humanId: string; readonly executorId: string; readonly executorProfileId: string } | undefined {
    const rawGrant = options.broker.changeBroker.resolve({
      sessionId: scope.sessionId,
      projectId: scope.projectId,
      taskId: scope.taskId,
      executorProfileId: scope.executorProfileId,
      ref: scope.ref,
      action,
      mergeIdentityMode: scope.mergeIdentityMode,
      mergePolicyRevision: scope.mergePolicyRevision,
      humanMergeAuthorized,
    });
    if (!rawGrant) return undefined;
    return Object.freeze({
      humanId: rawGrant.binding.humanId,
      executorId: rawGrant.binding.executorId,
      executorProfileId: rawGrant.binding.executorProfileId,
    });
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
      const liveIsolationOk = !options.isolationGuard || options.isolationGuard.verify().allowed;

      if (req.method === 'change.get_status') {
        const readiness = computeReadiness(liveIsolationOk);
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

      if (!liveIsolationOk) {
        return respond({
          version: 1,
          ok: false,
          code: 'isolation_unverified',
          message: '隔离边界实时核验未通过，已拒绝操作',
        });
      }

      if (req.method === 'change.resolve') {
        const scope = req.payload;
        if (
          options.isPullRequestPinned
          && !options.isPullRequestPinned({
            projectId: scope.projectId,
            taskId: scope.taskId,
            repository: scope.ref.repository,
            number: scope.ref.number,
          })
        ) {
          return respond({ version: 1, ok: false, code: 'unauthorized' });
        }
        if (scope.action !== 'inspect' && !options.decisionAuthority) {
          return respond({
            version: 1,
            ok: false,
            code: 'trusted_decision_source_missing',
            message: '缺少独立于 Daemon 的可信真人决定来源，已拒绝写入授权',
          });
        }

        const mergeMode: GitHubMergeIdentityMode = scope.mergeIdentityMode ?? 'agent_profile';
        const mergePolicyRevision = scope.mergePolicyRevision ?? 0;

        let resolveDecision: TrustedHumanDecisionRecord | undefined;
        if (scope.action === 'approve' || scope.action === 'merge') {
          const rawDecision = options.decisionAuthority!.getLiveDecision({
            sessionId: scope.sessionId,
            projectId: scope.projectId,
            taskId: scope.taskId,
            executorProfileId: scope.executorProfileId,
            repository: scope.ref.repository,
            number: scope.ref.number,
            mergeIdentityMode: mergeMode,
            mergePolicyRevision,
            operation: scope.action,
          });
          const preCheck = isTrustedHumanDecisionRecordValidForOperation(rawDecision, {
            stage: 'resolve',
            sessionId: scope.sessionId,
            projectId: scope.projectId,
            taskId: scope.taskId,
            executorProfileId: scope.executorProfileId,
            repository: scope.ref.repository,
            number: scope.ref.number,
            mergeIdentityMode: mergeMode,
            mergePolicyRevision,
            operation: scope.action,
            nowMs: now(),
          });
          if (!preCheck.ok) {
            return respond({ version: 1, ok: false, code: 'unauthorized' });
          }
          resolveDecision = preCheck.record;
        }

        const resolvedOutcome = requestContextStorage.run({ peerCred, decision: resolveDecision }, () => {
          const principals = resolveLivePrincipals(scope, scope.action, false);
          if (!principals) return undefined;
          const resolved = changeAccess.authorize({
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
          });
          if (!resolved) return undefined;
          if (scope.action === 'approve' || scope.action === 'merge') {
            const boundCheck = isTrustedHumanDecisionRecordValidForOperation(resolveDecision, {
              stage: 'resolve',
              sessionId: scope.sessionId,
              projectId: scope.projectId,
              taskId: scope.taskId,
              executorProfileId: principals.executorProfileId,
              humanId: principals.humanId,
              executorId: principals.executorId,
              bindingId: resolved.bindingId,
              repository: scope.ref.repository,
              number: scope.ref.number,
              mergeIdentityMode: mergeMode,
              mergePolicyRevision,
              operation: scope.action,
              nowMs: now(),
            });
            if (!boundCheck.ok) return undefined;
          }
          return resolved;
        });

        if (!resolvedOutcome) {
          return respond({ version: 1, ok: false, code: 'unauthorized' });
        }
        return respond({
          version: 1,
          ok: true,
          method: 'change.resolve',
          humanLogin: resolvedOutcome.humanLogin,
          bindingId: resolvedOutcome.bindingId,
        });
      }

      if (req.method === 'change.inspect') {
        const { scope, expectedBindingId } = req.payload;
        if (
          options.isPullRequestPinned
          && !options.isPullRequestPinned({
            projectId: scope.projectId,
            taskId: scope.taskId,
            repository: scope.ref.repository,
            number: scope.ref.number,
          })
        ) {
          return respond({ version: 1, ok: false, code: 'unauthorized' });
        }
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
      if (
        options.isPullRequestPinned
        && !options.isPullRequestPinned({
          projectId: scope.projectId,
          taskId: scope.taskId,
          repository: scope.ref.repository,
          number: scope.ref.number,
        })
      ) {
        return respond({
          version: 1,
          ok: false,
          code: 'write_rejected',
          message: '目标 PR 未与该任务固定绑定，已拒绝写入',
        });
      }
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

      const fetchAndValidateDecision = (
        stage: 'resolve' | 'write',
        liveBound?: {
          readonly humanId: string;
          readonly executorId: string;
          readonly executorProfileId: string;
          readonly bindingId: string;
        },
      ):
        | { readonly ok: true; readonly record: TrustedHumanDecisionRecord }
        | { readonly ok: false; readonly reasonCode: string } => {
        const raw = options.decisionAuthority!.getLiveDecision({
          sessionId: scope.sessionId,
          projectId: scope.projectId,
          taskId: scope.taskId,
          executorProfileId: scope.executorProfileId,
          repository: scope.ref.repository,
          number: scope.ref.number,
          baseRef: expectedFacts.baseRef,
          baseSha: expectedFacts.baseSha,
          headSha: expectedFacts.headSha,
          mergeIdentityMode: mergeMode,
          mergePolicyRevision,
          operation,
        });
        return isTrustedHumanDecisionRecordValidForOperation(raw, {
          stage,
          sessionId: scope.sessionId,
          projectId: scope.projectId,
          taskId: scope.taskId,
          executorProfileId: liveBound?.executorProfileId ?? scope.executorProfileId,
          ...(liveBound ? {
            humanId: liveBound.humanId,
            executorId: liveBound.executorId,
            bindingId: liveBound.bindingId,
          } : {}),
          repository: scope.ref.repository,
          number: scope.ref.number,
          baseRef: expectedFacts.baseRef,
          baseSha: expectedFacts.baseSha,
          headSha: expectedFacts.headSha,
          title: expectedFacts.title,
          review: expectedFacts.review,
          impact: expectedFacts.impact,
          independentReview: expectedFacts.independentReview,
          mergeIdentityMode: mergeMode,
          mergePolicyRevision,
          operation,
          nowMs: now(),
        });
      };

      // Stage 1: Snapshot & freeze initial decision before resolving broker principals.
      const preDecision = fetchAndValidateDecision('resolve');
      if (!preDecision.ok) {
        return respond({
          version: 1,
          ok: false,
          code: 'write_rejected',
          message: `可信真人决定核验未通过（${preDecision.reasonCode}），已拒绝写入`,
        });
      }

      const deadlineMs = now() + writeTimeoutMs;
      inFlightWrites.add(writeLockKey);
      try {
        return await requestContextStorage.run(
          { peerCred, decision: preDecision.record },
          async () => {
            const humanMergeAuthorized = operation === 'merge' && mergeMode === 'human';
            const initialPrincipals = resolveLivePrincipals(scope, operation, humanMergeAuthorized);
            if (!initialPrincipals) {
              return respond({
                version: 1,
                ok: false,
                code: 'write_rejected',
                message: '无法核实实时真人或执行者身份绑定，已拒绝写入',
              });
            }

            let pinnedDecision: TrustedHumanDecisionRecord | undefined;

            const assertCurrent = () => {
              const nowMs = now();
              if (closed || !Number.isFinite(nowMs) || nowMs >= deadlineMs) {
                throw new ChangeWriteRejected('写入已超时或服务已关闭，已阻止派发');
              }
              if (options.isolationGuard && !options.isolationGuard.verify().allowed) {
                throw new ChangeWriteRejected('隔离边界已降级，已阻止派发');
              }
              const livePeer = evaluatePeer(selfCred, peerCred);
              if (!livePeer.allowed) {
                throw new ChangeWriteRejected('隔离对端边界已失效，已阻止派发');
              }
              const livePrincipals = resolveLivePrincipals(scope, operation, humanMergeAuthorized);
              if (
                !livePrincipals
                || livePrincipals.humanId !== initialPrincipals.humanId
                || livePrincipals.executorId !== initialPrincipals.executorId
                || livePrincipals.executorProfileId !== initialPrincipals.executorProfileId
              ) {
                throw new ChangeWriteRejected('实时真人或执行者身份已变化，已阻止派发');
              }
              const liveResolved = changeAccess.authorize({
                sessionId: scope.sessionId,
                projectId: scope.projectId,
                taskId: scope.taskId,
                executorProfileId: scope.executorProfileId,
                ref: scope.ref,
                action: operation,
                mergeIdentityMode: scope.mergeIdentityMode,
                mergePolicyRevision: scope.mergePolicyRevision,
                humanMergeAuthorized,
                assertCurrent: () => {
                  throw new ChangeWriteRejected('recheck 阶段禁止触发写入');
                },
              });
              if (!liveResolved || liveResolved.bindingId !== expectedBindingId) {
                throw new ChangeWriteRejected('实时授权绑定已失效或变化，已阻止派发');
              }
              const liveDecision = fetchAndValidateDecision('write', {
                ...livePrincipals,
                bindingId: liveResolved.bindingId,
              });
              if (
                !liveDecision.ok
                || !pinnedDecision
                || liveDecision.record.decisionId !== pinnedDecision.decisionId
              ) {
                throw new ChangeWriteRejected('可信真人决定已撤销、过期、替换或内容不匹配，已阻止派发');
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
              humanMergeAuthorized,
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

            // Stage 2: Bind and strictly verify full canonical facts + live principals + bindingId.
            const fullCheck = fetchAndValidateDecision('write', {
              ...initialPrincipals,
              bindingId: resolved.bindingId,
            });
            if (!fullCheck.ok || fullCheck.record.decisionId !== preDecision.record.decisionId) {
              return respond({
                version: 1,
                ok: false,
                code: 'write_rejected',
                message: `可信真人决定与实时身份或审批内容不匹配（${fullCheck.ok ? 'decision_replaced' : fullCheck.reasonCode}），已拒绝写入`,
              });
            }
            pinnedDecision = fullCheck.record;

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
