import {
  isUsableHelperBinary,
  sendLinuxPeerCredRequest,
  type LinuxPeerCredClientResult,
} from '../host/linux-peercred.js';
import {
  parseChangeDecisionIpcResponse,
  sanitizeChangeDecisionStatus,
  serializeChangeDecisionIpcMessage,
  type ChangeDecisionIpcErrorCode,
  type ChangeDecisionIpcRequest,
  type ChangeDecisionServiceStatus,
  type RecordHumanDecisionPayload,
  type RecordedHumanDecisionReceipt,
  type RevokeHumanDecisionPayload,
} from './decision-protocol.js';

/**
 * Narrow client config for the trusted Desktop Main process ONLY.
 * NEVER wire this client into Daemon, web renderers, or Agent subprocesses.
 */
export interface IsolatedChangeDecisionClientConfig {
  readonly platform?: string;
  readonly decisionSocketPath?: string;
  readonly brokerUid?: number;
  readonly helperBinaryPath?: string;
  readonly timeoutMs?: number;
  /**
   * Internal test seam only; production callers always enforce forbidSameUid: true.
   */
  readonly forbidSameUid?: boolean;
  readonly transport?: (input: {
    readonly socketPath: string;
    readonly payload: string;
    readonly forbidSameUid: boolean;
    readonly expectServerUid?: number;
    readonly helperBinaryPath?: string;
    readonly timeoutMs?: number;
  }) => Promise<LinuxPeerCredClientResult>;
}

export type RecordHumanDecisionClientResult =
  | { readonly ok: true; readonly receipt: RecordedHumanDecisionReceipt }
  | { readonly ok: false; readonly code: ChangeDecisionIpcErrorCode; readonly message?: string };

export type RevokeHumanDecisionClientResult =
  | { readonly ok: true; readonly revokedCount: number }
  | { readonly ok: false; readonly code: ChangeDecisionIpcErrorCode; readonly message?: string };

export interface IsolatedChangeDecisionClient {
  readonly enabled: boolean;
  getStatus(): Promise<ChangeDecisionServiceStatus>;
  recordDecision(payload: RecordHumanDecisionPayload): Promise<RecordHumanDecisionClientResult>;
  revokeDecision(payload: RevokeHumanDecisionPayload): Promise<RevokeHumanDecisionClientResult>;
}

function isValidUid(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function mapTransportFailureToCode(code: LinuxPeerCredClientResult['code']): ChangeDecisionIpcErrorCode {
  switch (code) {
    case 'same_uid_not_isolated':
    case 'unexpected_server_uid':
    case 'missing_expected_server_uid':
    case 'helper_unavailable':
    case 'peercred_failed':
      return 'isolation_unverified';
    case 'service_missing':
      return 'service_unavailable';
    default:
      return 'failed';
  }
}

/**
 * Narrow Desktop-Main-only client for registering and revoking trusted human
 * approval decisions directly with the isolated Broker host.
 *
 * Fails closed on Windows/macOS, missing `decisionSocketPath`, missing/same-UID
 * `brokerUid`, or unavailable `linux-peercred-helper`.
 */
export function createIsolatedChangeDecisionClient(
  config: IsolatedChangeDecisionClientConfig = {},
): IsolatedChangeDecisionClient {
  const platform = config.platform ?? process.platform;
  const forbidSameUid = config.forbidSameUid ?? true;
  const send = config.transport ?? sendLinuxPeerCredRequest;

  const selfUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const socketReady =
    platform === 'linux'
    && typeof config.decisionSocketPath === 'string'
    && config.decisionSocketPath.trim().length > 0
    && isValidUid(config.brokerUid)
    && (!forbidSameUid || selfUid === undefined || config.brokerUid !== selfUid)
    && (config.transport !== undefined || isUsableHelperBinary(config.helperBinaryPath));

  async function invoke(request: ChangeDecisionIpcRequest): Promise<LinuxPeerCredClientResult> {
    if (!socketReady || !config.decisionSocketPath) {
      return { ok: false, code: 'service_missing' };
    }
    return send({
      socketPath: config.decisionSocketPath,
      payload: serializeChangeDecisionIpcMessage(request),
      forbidSameUid,
      expectServerUid: config.brokerUid,
      helperBinaryPath: config.helperBinaryPath,
      timeoutMs: config.timeoutMs,
    });
  }

  return Object.freeze({
    enabled: socketReady,

    async getStatus(): Promise<ChangeDecisionServiceStatus> {
      if (platform !== 'linux') {
        return Object.freeze({
          platform,
          state: 'unavailable',
          reason: 'unsupported_platform',
        });
      }
      if (!socketReady) {
        return Object.freeze({
          platform,
          state: 'unavailable',
          reason: 'service_missing',
        });
      }
      const raw = await invoke({ version: 1, method: 'change_decision.get_status' });
      if (!raw.ok || !raw.response) {
        return Object.freeze({
          platform,
          state: 'unavailable',
          reason: raw.code === 'service_missing' ? 'service_missing' : 'isolation_unverified',
        });
      }
      const parsed = parseChangeDecisionIpcResponse(raw.response);
      if (!parsed || !parsed.ok || parsed.method !== 'change_decision.get_status') {
        return Object.freeze({ platform, state: 'unavailable', reason: 'unreachable' });
      }
      return sanitizeChangeDecisionStatus(parsed.status, platform);
    },

    async recordDecision(
      payload: RecordHumanDecisionPayload,
    ): Promise<RecordHumanDecisionClientResult> {
      if (platform !== 'linux') {
        return { ok: false, code: 'unsupported_platform', message: '当前平台未启用受保护决定登记通道' };
      }
      if (!socketReady) {
        return { ok: false, code: 'isolation_unverified', message: '未配置受保护决定登记通道或隔离校验未满足' };
      }
      let raw: LinuxPeerCredClientResult;
      try {
        raw = await invoke({
          version: 1,
          method: 'change_decision.record',
          payload,
        });
      } catch {
        return { ok: false, code: 'invalid_request', message: '决定登记载荷超出安全限制' };
      }
      if (!raw.ok || !raw.response) {
        return { ok: false, code: mapTransportFailureToCode(raw.code) };
      }
      const parsed = parseChangeDecisionIpcResponse(raw.response);
      if (!parsed) {
        return { ok: false, code: 'failed' };
      }
      if (!parsed.ok) {
        return { ok: false, code: parsed.code, ...(parsed.message ? { message: parsed.message } : {}) };
      }
      if (parsed.method !== 'change_decision.record') {
        return { ok: false, code: 'failed' };
      }
      return { ok: true, receipt: parsed.receipt };
    },

    async revokeDecision(
      payload: RevokeHumanDecisionPayload,
    ): Promise<RevokeHumanDecisionClientResult> {
      if (platform !== 'linux') {
        return { ok: false, code: 'unsupported_platform' };
      }
      if (!socketReady) {
        return { ok: false, code: 'isolation_unverified' };
      }
      const raw = await invoke({
        version: 1,
        method: 'change_decision.revoke',
        payload,
      });
      if (!raw.ok || !raw.response) {
        return { ok: false, code: mapTransportFailureToCode(raw.code) };
      }
      const parsed = parseChangeDecisionIpcResponse(raw.response);
      if (!parsed) {
        return { ok: false, code: 'failed' };
      }
      if (!parsed.ok) {
        return { ok: false, code: parsed.code, ...(parsed.message ? { message: parsed.message } : {}) };
      }
      if (parsed.method !== 'change_decision.revoke') {
        return { ok: false, code: 'failed' };
      }
      return { ok: true, revokedCount: parsed.revokedCount };
    },
  });
}
