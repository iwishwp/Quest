import { execFileSync } from 'node:child_process';
import type { ChangeFacts, ChangeRef } from '@quest/protocol';
import { ChangeWriteRejected, type ChangeAccess, type ChangeProvider } from '../../change-flow/contracts.js';
import {
  isUsableHelperBinary,
  sendLinuxPeerCredRequest,
  type LinuxPeerCredClientResult,
} from '../host/linux-peercred.js';
import type { ChangeIpcPrerequisiteGap } from './prerequisites.js';
import {
  parseChangeIpcResponse,
  sanitizeChangeIpcStatus,
  serializeChangeIpcMessage,
  type ChangeIpcRequest,
  type ChangeIpcScopePayload,
  type ChangeIpcServiceStatus,
} from './protocol.js';

/**
 * Non-secret client configuration aligned with the shared Linux `/etc/quest/broker-client.json`
 * contract parsed by Track C (`version: 1`, `brokerUid`, `helperBinaryPath`, `changeSocketPath`).
 */
export interface IsolatedChangeClientConfig {
  readonly platform?: string;
  readonly changeSocketPath?: string;
  readonly brokerUid?: number;
  readonly helperBinaryPath?: string;
  readonly pollMs?: number;
  readonly resolveTimeoutMs?: number;
  readonly writeTimeoutMs?: number;
  /**
   * Internal test seam only; production callers always enforce forbidSameUid: true.
   */
  readonly forbidSameUid?: boolean;
  readonly transportSync?: (input: {
    readonly socketPath: string;
    readonly payload: string;
    readonly forbidSameUid: boolean;
    readonly expectServerUid?: number;
    readonly helperBinaryPath?: string;
    readonly timeoutMs?: number;
  }) => LinuxPeerCredClientResult;
  readonly transportAsync?: (input: {
    readonly socketPath: string;
    readonly payload: string;
    readonly forbidSameUid: boolean;
    readonly expectServerUid?: number;
    readonly helperBinaryPath?: string;
    readonly timeoutMs?: number;
  }) => Promise<LinuxPeerCredClientResult>;
}

export interface IsolatedChangeClientReadiness {
  readonly platform: string;
  readonly enabled: boolean;
  readonly gaps: readonly ChangeIpcPrerequisiteGap[];
}

export interface IsolatedChangeClient {
  readonly readiness: IsolatedChangeClientReadiness;
  /**
   * Concrete `ChangeAccess` implementation ready to be passed to Daemon `ChangeFlow`,
   * or `undefined` when platform/configuration prerequisites fail closed.
   */
  readonly changeAccess: ChangeAccess | undefined;
  getStatus(): Promise<ChangeIpcServiceStatus>;
}

const DEFAULT_RESOLVE_TIMEOUT_MS = 3_000;
const DEFAULT_WRITE_TIMEOUT_MS = 15_000;

function isValidUid(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function sendLinuxPeerCredRequestSync(options: {
  readonly socketPath: string;
  readonly payload: string;
  readonly forbidSameUid?: boolean;
  readonly expectServerUid?: number;
  readonly helperBinaryPath?: string;
  readonly timeoutMs?: number;
}): LinuxPeerCredClientResult {
  if (!isUsableHelperBinary(options.helperBinaryPath)) {
    return { ok: false, code: 'helper_unavailable' };
  }
  const forbidSameUid = options.forbidSameUid ?? true;
  if (forbidSameUid) {
    const selfUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (!isValidUid(options.expectServerUid) || (selfUid !== undefined && options.expectServerUid === selfUid)) {
      return { ok: false, code: 'missing_expected_server_uid' };
    }
  }

  const args = ['client', options.socketPath];
  if (forbidSameUid) {
    args.push('--forbid-same-uid');
  }
  if (isValidUid(options.expectServerUid)) {
    args.push('--expect-server-uid', String(options.expectServerUid));
  }

  try {
    const stdout = execFileSync(options.helperBinaryPath, args, {
      input: `${options.payload.replace(/\r?\n/g, '')}\n`,
      encoding: 'utf8',
      timeout: options.timeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const firstLine = stdout.split('\n')[0]?.trim();
    if (!firstLine) {
      return { ok: false, code: 'unreachable' };
    }
    const parsed = JSON.parse(firstLine) as {
      ok?: boolean;
      code?: LinuxPeerCredClientResult['code'];
      response?: unknown;
    };
    return {
      ok: parsed.ok === true,
      code: parsed.code,
      response: typeof parsed.response === 'string' ? parsed.response : undefined,
    };
  } catch {
    return { ok: false, code: 'unreachable' };
  }
}

function evaluateClientReadiness(
  config: IsolatedChangeClientConfig,
  forbidSameUid: boolean,
): IsolatedChangeClientReadiness {
  const platform = config.platform ?? process.platform;
  const gaps: ChangeIpcPrerequisiteGap[] = [];

  if (platform !== 'linux') {
    gaps.push(Object.freeze({
      code: 'unsupported_platform',
      blocking: true,
      summary: `当前平台 (${platform}) 尚未具备受保护 OS 隔离变更通道，已默认禁用`,
    }));
    return Object.freeze({ platform, enabled: false, gaps: Object.freeze(gaps) });
  }

  if (!config.changeSocketPath || config.changeSocketPath.trim().length === 0) {
    gaps.push(Object.freeze({
      code: 'change_socket_unconfigured',
      blocking: true,
      summary: '未配置 changeSocketPath，变更审批与合入通道保持禁用',
    }));
  }

  if (!isValidUid(config.brokerUid)) {
    gaps.push(Object.freeze({
      code: 'broker_uid_unconfigured',
      blocking: true,
      summary: '未配置有效的 brokerUid，无法校验对端隔离服务账号',
    }));
  } else if (forbidSameUid) {
    const selfUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (selfUid !== undefined && config.brokerUid === selfUid) {
      gaps.push(Object.freeze({
        code: 'same_uid_not_isolated',
        blocking: true,
        summary: 'brokerUid 与当前 Daemon 运行用户相同，不满足跨用户隔离要求',
      }));
    }
  }

  if (!config.transportSync && !config.transportAsync && !isUsableHelperBinary(config.helperBinaryPath)) {
    gaps.push(Object.freeze({
      code: 'helper_binary_unavailable',
      blocking: true,
      summary: '受信任的原生 SO_PEERCRED helper 二进制不可用，已禁用变更通道',
    }));
  }

  return Object.freeze({
    platform,
    enabled: gaps.length === 0,
    gaps: Object.freeze(gaps),
  });
}

function toExpectedFactsPayload(facts: ChangeFacts) {
  if (facts.provider !== 'github') {
    throw new ChangeWriteRejected('仅支持 GitHub 变更隔离通道');
  }
  return {
    provider: 'github' as const,
    repository: facts.repository,
    number: facts.number,
    url: facts.url,
    title: facts.title,
    baseRef: facts.baseRef,
    baseSha: facts.baseSha,
    headSha: facts.headSha,
    review: facts.review,
    impact: facts.impact,
    checks: facts.checks,
    independentReview: facts.independentReview,
    ...(facts.approvedBy !== undefined ? { approvedBy: facts.approvedBy } : {}),
    mergeable: facts.mergeable,
  };
}

/**
 * Narrow Daemon-side Change IPC client factory for Track C composition.
 *
 * - Consumes only non-secret configuration matching `/etc/quest/broker-client.json`.
 * - Fails closed on Windows/macOS or when Linux isolation prerequisites are missing.
 * - Exposes a drop-in `ChangeAccess` implementation that NEVER sends callbacks,
 *   raw tokens, private keys, generic HTTP requests, or self-reported human decisions.
 */
export function createIsolatedChangeClient(
  config: IsolatedChangeClientConfig = {},
): IsolatedChangeClient {
  const forbidSameUid = config.forbidSameUid ?? true;
  const readiness = evaluateClientReadiness(config, forbidSameUid);
  const sendSync = config.transportSync ?? sendLinuxPeerCredRequestSync;
  const sendAsync = config.transportAsync ?? sendLinuxPeerCredRequest;
  const resolveTimeoutMs = config.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
  const writeTimeoutMs = config.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;

  async function getStatus(): Promise<ChangeIpcServiceStatus> {
    if (!readiness.enabled || !config.changeSocketPath) {
      return Object.freeze({
        platform: readiness.platform,
        state: 'unavailable',
        readyForRead: false,
        readyForWrite: false,
        gaps: readiness.gaps,
      });
    }

    const raw = await sendAsync({
      socketPath: config.changeSocketPath,
      payload: serializeChangeIpcMessage({ version: 1, method: 'change.get_status' }),
      forbidSameUid,
      expectServerUid: config.brokerUid,
      helperBinaryPath: config.helperBinaryPath,
      timeoutMs: resolveTimeoutMs,
    });
    if (!raw.ok || !raw.response) {
      return Object.freeze({
        platform: readiness.platform,
        state: 'unavailable',
        readyForRead: false,
        readyForWrite: false,
        gaps: Object.freeze([
          ...readiness.gaps,
          Object.freeze({
            code: 'isolation_guard_unverified',
            blocking: true,
            summary: '无法通过内核对端校验连接独立变更凭据宿主',
          }),
        ]),
      });
    }
    const parsed = parseChangeIpcResponse(raw.response);
    if (!parsed || !parsed.ok || parsed.method !== 'change.get_status') {
      return Object.freeze({
        platform: readiness.platform,
        state: 'unavailable',
        readyForRead: false,
        readyForWrite: false,
        gaps: Object.freeze([
          Object.freeze({
            code: 'isolation_guard_unverified',
            blocking: true,
            summary: '变更凭据宿主返回了无效状态响应',
          }),
        ]),
      });
    }
    return sanitizeChangeIpcStatus(parsed.status, readiness.platform);
  }

  if (!readiness.enabled || !config.changeSocketPath) {
    return Object.freeze({
      readiness,
      changeAccess: undefined,
      getStatus,
    });
  }

  const socketPath = config.changeSocketPath;

  const changeAccess: ChangeAccess = {
    pollMs: config.pollMs,
    writeTimeoutMs,
    authorize(scope) {
      if (scope.ref.provider !== 'github') {
        return undefined;
      }

      // Explicitly omit `assertCurrent` (JS callback) and `humanMergeAuthorized`
      // (client self-report) from the IPC payload.
      const ipcScope: ChangeIpcScopePayload = {
        sessionId: scope.sessionId,
        projectId: scope.projectId,
        taskId: scope.taskId,
        executorProfileId: scope.executorProfileId,
        ref: {
          provider: 'github',
          repository: scope.ref.repository,
          number: scope.ref.number,
        },
        action: scope.action,
        ...(scope.mergeIdentityMode !== undefined ? { mergeIdentityMode: scope.mergeIdentityMode } : {}),
        ...(scope.mergePolicyRevision !== undefined ? { mergePolicyRevision: scope.mergePolicyRevision } : {}),
      };

      let resolvePayload: string;
      try {
        resolvePayload = serializeChangeIpcMessage({
          version: 1,
          method: 'change.resolve',
          payload: ipcScope,
        });
      } catch {
        return undefined;
      }

      const rawResolve = sendSync({
        socketPath,
        payload: resolvePayload,
        forbidSameUid,
        expectServerUid: config.brokerUid,
        helperBinaryPath: config.helperBinaryPath,
        timeoutMs: resolveTimeoutMs,
      });
      if (!rawResolve.ok || !rawResolve.response) {
        return undefined;
      }
      const parsedResolve = parseChangeIpcResponse(rawResolve.response);
      if (!parsedResolve || !parsedResolve.ok || parsedResolve.method !== 'change.resolve') {
        return undefined;
      }

      const resolvedHumanLogin = parsedResolve.humanLogin;
      const resolvedBindingId = parsedResolve.bindingId;

      const provider: ChangeProvider = {
        async inspect(ref: ChangeRef): Promise<ChangeFacts> {
          if (
            scope.action !== 'inspect'
            || ref.provider !== 'github'
            || ref.repository !== scope.ref.repository
            || ref.number !== scope.ref.number
          ) {
            throw new Error('变更不在当前授权范围内');
          }
          const request: ChangeIpcRequest = {
            version: 1,
            method: 'change.inspect',
            payload: {
              scope: ipcScope,
              expectedBindingId: resolvedBindingId,
            },
          };
          const raw = await sendAsync({
            socketPath,
            payload: serializeChangeIpcMessage(request),
            forbidSameUid,
            expectServerUid: config.brokerUid,
            helperBinaryPath: config.helperBinaryPath,
            timeoutMs: writeTimeoutMs,
          });
          if (!raw.ok || !raw.response) {
            throw new Error('无法连接独立变更凭据宿主');
          }
          const parsed = parseChangeIpcResponse(raw.response);
          if (!parsed || !parsed.ok || parsed.method !== 'change.inspect') {
            throw new Error('无法核实平台变更事实');
          }
          if (parsed.bindingId !== resolvedBindingId || parsed.humanLogin !== resolvedHumanLogin) {
            throw new Error('授权绑定已变化，请刷新核实');
          }
          return parsed.facts;
        },

        async approve(change: ChangeFacts): Promise<void> {
          if (scope.action !== 'approve') {
            throw new ChangeWriteRejected('当前授权不允许执行批准');
          }
          // Enforce Daemon-side local liveness/revision/deadline guard BEFORE sending IPC.
          try {
            scope.assertCurrent();
          } catch (error) {
            if (error instanceof ChangeWriteRejected) throw error;
            throw new ChangeWriteRejected('本地授权已失效，已阻止批准');
          }

          let encoded: string;
          try {
            encoded = serializeChangeIpcMessage({
              version: 1,
              method: 'change.approve',
              payload: {
                scope: ipcScope,
                expectedBindingId: resolvedBindingId,
                expectedFacts: toExpectedFactsPayload(change),
              },
            });
          } catch (error) {
            if (error instanceof ChangeWriteRejected) throw error;
            throw new ChangeWriteRejected('审批载荷无效或超出安全限制');
          }

          const raw = await sendAsync({
            socketPath,
            payload: encoded,
            forbidSameUid,
            expectServerUid: config.brokerUid,
            helperBinaryPath: config.helperBinaryPath,
            timeoutMs: writeTimeoutMs,
          });
          // Transport timeout/disconnect: outcome is UNKNOWN; throw plain Error (NEVER ChangeWriteRejected).
          if (!raw.ok || !raw.response) {
            throw new Error('平台结果未确认，请先刷新核实');
          }
          const parsed = parseChangeIpcResponse(raw.response);
          if (!parsed) {
            throw new Error('平台结果未确认，请先刷新核实');
          }
          if (parsed.ok) {
            if (parsed.method !== 'change.approve') {
              throw new Error('平台结果未确认，请先刷新核实');
            }
            return;
          }
          if (
            parsed.code === 'write_rejected'
            || parsed.code === 'trusted_decision_source_missing'
            || parsed.code === 'unauthorized'
            || parsed.code === 'isolation_unverified'
            || parsed.code === 'peer_untrusted'
            || parsed.code === 'unsupported_platform'
          ) {
            throw new ChangeWriteRejected(parsed.message ?? '凭据宿主拒绝批准，请核对权限后重新追踪');
          }
          throw new Error(parsed.message ?? '平台结果未确认，请先刷新核实');
        },

        async merge(change: ChangeFacts, executorProfileId: string): Promise<void> {
          if (scope.action !== 'merge' || executorProfileId !== scope.executorProfileId) {
            throw new ChangeWriteRejected('当前授权不允许执行合入或执行者不匹配');
          }
          // Enforce Daemon-side local liveness/revision/deadline guard BEFORE sending IPC.
          try {
            scope.assertCurrent();
          } catch (error) {
            if (error instanceof ChangeWriteRejected) throw error;
            throw new ChangeWriteRejected('本地授权已失效，已阻止合入');
          }

          let encoded: string;
          try {
            encoded = serializeChangeIpcMessage({
              version: 1,
              method: 'change.merge',
              payload: {
                scope: ipcScope,
                expectedBindingId: resolvedBindingId,
                expectedFacts: toExpectedFactsPayload(change),
              },
            });
          } catch (error) {
            if (error instanceof ChangeWriteRejected) throw error;
            throw new ChangeWriteRejected('合入载荷无效或超出安全限制');
          }

          const raw = await sendAsync({
            socketPath,
            payload: encoded,
            forbidSameUid,
            expectServerUid: config.brokerUid,
            helperBinaryPath: config.helperBinaryPath,
            timeoutMs: writeTimeoutMs,
          });
          // Transport timeout/disconnect: outcome is UNKNOWN; throw plain Error (NEVER ChangeWriteRejected).
          if (!raw.ok || !raw.response) {
            throw new Error('平台结果未确认，请先刷新核实');
          }
          const parsed = parseChangeIpcResponse(raw.response);
          if (!parsed) {
            throw new Error('平台结果未确认，请先刷新核实');
          }
          if (parsed.ok) {
            if (parsed.method !== 'change.merge') {
              throw new Error('平台结果未确认，请先刷新核实');
            }
            return;
          }
          if (
            parsed.code === 'write_rejected'
            || parsed.code === 'trusted_decision_source_missing'
            || parsed.code === 'unauthorized'
            || parsed.code === 'isolation_unverified'
            || parsed.code === 'peer_untrusted'
            || parsed.code === 'unsupported_platform'
          ) {
            throw new ChangeWriteRejected(parsed.message ?? '凭据宿主拒绝合入，请核对权限后重新追踪');
          }
          throw new Error(parsed.message ?? '平台结果未确认，请先刷新核实');
        },
      };

      return {
        humanLogin: resolvedHumanLogin,
        bindingId: resolvedBindingId,
        provider,
      };
    },
  };

  return Object.freeze({
    readiness,
    changeAccess,
    getStatus,
  });
}

/**
 * Convenience factory returning `ChangeAccess | undefined` directly for Daemon wiring.
 */
export function createIsolatedChangeAccess(
  config: IsolatedChangeClientConfig = {},
): ChangeAccess | undefined {
  return createIsolatedChangeClient(config).changeAccess;
}
