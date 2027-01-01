import {
  parseBotBrokerIpcResponse,
  sanitizeGitHubBotHumanVerificationResult,
  sanitizeGitHubBotOperationResult,
  sanitizeGitHubBotStatus,
  serializeBotBrokerIpcMessage,
  type BotBrokerIpcRequest,
  type GitHubBotHumanVerificationResult,
  type GitHubBotImportRequestPayload,
  type GitHubBotOperationResult,
  type GitHubBotRotateRequestPayload,
  type GitHubBotServiceStatus,
  type GitHubBotUnbindRequestPayload,
} from './bot-protocol.js';
import {
  sendLinuxPeerCredRequest,
  type LinuxPeerCredClientResult,
} from './linux-peercred.js';

export interface DesktopGitHubBotCallContext {
  readonly platform: string;
  readonly signal?: AbortSignal;
}

export interface DesktopIsolatedGitHubBotService {
  getStatus(context: DesktopGitHubBotCallContext): Promise<GitHubBotServiceStatus>;
  verifyHuman(context: DesktopGitHubBotCallContext): Promise<GitHubBotHumanVerificationResult>;
  importAndBind(
    payload: GitHubBotImportRequestPayload,
    context: DesktopGitHubBotCallContext,
  ): Promise<GitHubBotOperationResult>;
  rotateKey(
    payload: GitHubBotRotateRequestPayload,
    context: DesktopGitHubBotCallContext,
  ): Promise<GitHubBotOperationResult>;
  unbind(
    payload: GitHubBotUnbindRequestPayload,
    context: DesktopGitHubBotCallContext,
  ): Promise<GitHubBotOperationResult>;
}

export interface DesktopGitHubBotServiceAdapterOptions {
  readonly platform?: string;
  readonly linux?: {
    readonly socketPath?: string;
    readonly expectServerUid?: number;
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
  };
}

function mapLinuxClientFailureToStatus(code: LinuxPeerCredClientResult['code']): GitHubBotServiceStatus {
  switch (code) {
    case 'service_missing':
      return Object.freeze({ platform: 'linux', state: 'unavailable', reason: 'service_missing', bindings: Object.freeze([]) });
    case 'same_uid_not_isolated':
    case 'unexpected_server_uid':
    case 'missing_expected_server_uid':
    case 'helper_unavailable':
    case 'peercred_failed':
      return Object.freeze({ platform: 'linux', state: 'unavailable', reason: 'isolation_unverified', bindings: Object.freeze([]) });
    default:
      return Object.freeze({ platform: 'linux', state: 'unavailable', reason: 'unreachable', bindings: Object.freeze([]) });
  }
}

function mapLinuxClientFailureToOpResult(code: LinuxPeerCredClientResult['code']): GitHubBotOperationResult {
  if (
    code === 'service_missing'
    || code === 'same_uid_not_isolated'
    || code === 'unexpected_server_uid'
    || code === 'missing_expected_server_uid'
    || code === 'helper_unavailable'
    || code === 'peercred_failed'
  ) {
    return {
      status: 'unavailable',
      code,
      message: '受保护 GitHub Bot 凭据服务不可用或未通过隔离校验',
    };
  }
  return {
    status: 'failed',
    code,
    message: '暂时无法连接受保护 GitHub Bot 凭据服务',
  };
}

/**
 * Narrow client-only entrypoint for Electron Desktop main process (Line B).
 *
 * Zero dependency on Daemon server/store or broker host runtime.
 * Fails closed on all platforms (Linux/Windows/macOS) when no verified isolated
 * GitHub Bot broker service is configured or reachable.
 */
export function createDesktopGitHubBotServiceAdapter(
  options: DesktopGitHubBotServiceAdapterOptions = {},
): DesktopIsolatedGitHubBotService {
  const defaultPlatform = options.platform ?? process.platform;
  const linuxOpts = options.linux;
  const send = linuxOpts?.transport ?? sendLinuxPeerCredRequest;
  const forbidSameUid = linuxOpts?.forbidSameUid ?? true;

  async function invokeLinux(
    request: BotBrokerIpcRequest,
    signal?: AbortSignal,
  ): Promise<LinuxPeerCredClientResult> {
    if (signal?.aborted) {
      return { ok: false, code: 'unreachable' };
    }
    if (!linuxOpts?.socketPath || linuxOpts.socketPath.trim().length === 0) {
      return { ok: false, code: 'service_missing' };
    }
    return send({
      socketPath: linuxOpts.socketPath,
      payload: serializeBotBrokerIpcMessage(request),
      forbidSameUid,
      expectServerUid: linuxOpts.expectServerUid,
      helperBinaryPath: linuxOpts.helperBinaryPath,
      timeoutMs: linuxOpts.timeoutMs,
    });
  }

  function unavailableForNonLinux(platform: string): GitHubBotServiceStatus {
    if (platform === 'win32' || platform === 'darwin') {
      return Object.freeze({
        platform,
        state: 'unavailable',
        reason: 'service_missing',
        bindings: Object.freeze([]),
      });
    }
    return Object.freeze({
      platform,
      state: 'unavailable',
      reason: 'unsupported',
      bindings: Object.freeze([]),
    });
  }

  async function invokeMutation(
    request: Extract<
      BotBrokerIpcRequest,
      { method: 'github_bot.import_bind' | 'github_bot.rotate_key' | 'github_bot.unbind' }
    >,
    context: DesktopGitHubBotCallContext,
  ): Promise<GitHubBotOperationResult> {
    const platform = context?.platform || defaultPlatform;
    if (platform !== 'linux') {
      return {
        status: 'unavailable',
        code: platform === 'win32' || platform === 'darwin' ? 'service_missing' : 'unsupported',
        message: '当前平台尚未部署受保护 GitHub Bot 凭据服务，已默认禁用',
      };
    }

    const raw = await invokeLinux(request, context?.signal);
    if (!raw.ok || !raw.response) {
      return mapLinuxClientFailureToOpResult(raw.code);
    }

    const parsed = parseBotBrokerIpcResponse(raw.response);
    if (!parsed) {
      return { status: 'failed', message: '凭据服务返回了无法解析的响应' };
    }
    if (!parsed.ok) {
      if (parsed.code === 'human_verification_required') {
        return {
          status: 'locked',
          code: 'human_verification_required',
          message: '导入/轮换/解绑需要完成系统级真人核验',
        };
      }
      if (parsed.code === 'isolation_unverified' || parsed.code === 'peer_untrusted' || parsed.code === 'service_unavailable') {
        return {
          status: 'unavailable',
          code: parsed.code,
          message: '受保护隔离边界未通过核验，已拒绝操作',
        };
      }
      return { status: 'failed', code: parsed.code, message: '凭据服务拒绝了该请求' };
    }
    if (
      parsed.method === 'github_bot.get_status'
      || parsed.method === 'github_bot.verify_human'
      || parsed.method === 'github_bot.get_identity_projection'
      || parsed.method !== request.method
    ) {
      return { status: 'failed', message: '凭据服务响应方法不匹配' };
    }
    return sanitizeGitHubBotOperationResult(parsed.result);
  }

  return Object.freeze({
    async getStatus(context: DesktopGitHubBotCallContext): Promise<GitHubBotServiceStatus> {
      const platform = context?.platform || defaultPlatform;
      if (platform !== 'linux') {
        return unavailableForNonLinux(platform);
      }

      const raw = await invokeLinux({ version: 1, method: 'github_bot.get_status' }, context?.signal);
      if (!raw.ok || !raw.response) {
        return mapLinuxClientFailureToStatus(raw.code);
      }

      const parsed = parseBotBrokerIpcResponse(raw.response);
      if (!parsed) {
        return Object.freeze({ platform: 'linux', state: 'unavailable', reason: 'unreachable', bindings: Object.freeze([]) });
      }
      if (!parsed.ok) {
        if (parsed.code === 'human_verification_required') {
          return parsed.interactiveHumanVerificationAvailable === true
            ? Object.freeze({
              platform: 'linux',
              state: 'locked',
              reason: 'human_verification_required',
              bindings: Object.freeze([]),
              interactiveHumanVerificationAvailable: true,
            })
            : Object.freeze({
              platform: 'linux',
              state: 'locked',
              reason: 'human_verification_required',
              bindings: Object.freeze([]),
            });
        }
        if (parsed.code === 'isolation_unverified' || parsed.code === 'peer_untrusted') {
          return Object.freeze({ platform: 'linux', state: 'unavailable', reason: 'isolation_unverified', bindings: Object.freeze([]) });
        }
        if (parsed.code === 'service_unavailable') {
          return Object.freeze({ platform: 'linux', state: 'unavailable', reason: 'service_missing', bindings: Object.freeze([]) });
        }
        return Object.freeze({ platform: 'linux', state: 'unavailable', reason: 'unreachable', bindings: Object.freeze([]) });
      }
      if (parsed.method !== 'github_bot.get_status') {
        return Object.freeze({ platform: 'linux', state: 'unavailable', reason: 'unreachable', bindings: Object.freeze([]) });
      }
      return sanitizeGitHubBotStatus(parsed.status, 'linux');
    },

    async verifyHuman(context: DesktopGitHubBotCallContext): Promise<GitHubBotHumanVerificationResult> {
      const platform = context?.platform || defaultPlatform;
      if (platform !== 'linux') {
        return {
          status: 'unavailable',
          code: platform === 'win32' || platform === 'darwin' ? 'service_missing' : 'unsupported',
          message: '当前平台尚未部署受保护 GitHub Bot 凭据服务，已默认禁用',
        };
      }

      const raw = await invokeLinux({ version: 1, method: 'github_bot.verify_human' }, context?.signal);
      if (!raw.ok || !raw.response) {
        const mapped = mapLinuxClientFailureToOpResult(raw.code);
        return {
          status: mapped.status === 'unavailable' ? 'unavailable' : 'failed',
          code: 'code' in mapped ? mapped.code : undefined,
          message: 'message' in mapped ? mapped.message : undefined,
        };
      }

      const parsed = parseBotBrokerIpcResponse(raw.response);
      if (!parsed) {
        return { status: 'failed', message: '凭据服务返回了无法解析的核验响应' };
      }
      if (!parsed.ok) {
        if (parsed.code === 'human_verification_required') {
          return {
            status: 'locked',
            code: 'human_verification_required',
            message: '系统级真人核验未通过，请重试',
          };
        }
        if (
          parsed.code === 'isolation_unverified'
          || parsed.code === 'peer_untrusted'
          || parsed.code === 'service_unavailable'
        ) {
          return {
            status: 'unavailable',
            code: parsed.code,
            message: '受保护隔离边界未通过核验，已拒绝操作',
          };
        }
        return { status: 'failed', code: parsed.code, message: '系统级真人核验失败' };
      }
      if (parsed.method !== 'github_bot.verify_human') {
        return { status: 'failed', message: '凭据服务核验响应方法不匹配' };
      }
      return sanitizeGitHubBotHumanVerificationResult(parsed.result);
    },

    importAndBind(
      payload: GitHubBotImportRequestPayload,
      context: DesktopGitHubBotCallContext,
    ): Promise<GitHubBotOperationResult> {
      return invokeMutation(
        {
          version: 1,
          method: 'github_bot.import_bind',
          payload,
        },
        context,
      );
    },

    rotateKey(
      payload: GitHubBotRotateRequestPayload,
      context: DesktopGitHubBotCallContext,
    ): Promise<GitHubBotOperationResult> {
      return invokeMutation(
        {
          version: 1,
          method: 'github_bot.rotate_key',
          payload,
        },
        context,
      );
    },

    unbind(
      payload: GitHubBotUnbindRequestPayload,
      context: DesktopGitHubBotCallContext,
    ): Promise<GitHubBotOperationResult> {
      return invokeMutation(
        {
          version: 1,
          method: 'github_bot.unbind',
          payload,
        },
        context,
      );
    },
  });
}

export type {
  GitHubAppInstallGuidance,
  GitHubAppRegistrationGuide,
  GitHubBotBindingRef,
  GitHubBotCommitIdentity,
  GitHubBotHumanVerificationResult,
  GitHubBotImportRequestPayload,
  GitHubBotOperationResult,
  GitHubBotReason,
  GitHubBotRotateRequestPayload,
  GitHubBotServiceStatus,
  GitHubBotState,
  GitHubBotUnbindRequestPayload,
} from './bot-protocol.js';
