import {
  LINUX_DEPLOYMENT_REQUIREMENTS,
  sendLinuxPeerCredRequest,
  type LinuxPeerCredClientResult,
} from './linux-peercred.js';
import {
  isValidAuthorizationAction,
  isValidCorrelationRequestId,
  parseBrokerIpcResponse,
  sanitizeAuthorizationResult,
  sanitizeGitHubAuthFlowStatus,
  serializeBrokerIpcMessage,
} from './protocol.js';
import type {
  BrokerIpcRequest,
  GitHubAuthFlowStatus,
  GitHubAuthStatus,
  GitHubAuthorizationAction,
  GitHubAuthorizationRequestResult,
  PlatformHostAdapter,
  PlatformHostBoundaryStatus,
} from './types.js';

export const WINDOWS_DEPLOYMENT_REQUIREMENTS: readonly string[] = Object.freeze([
  '部署独立 Windows Service（或 AppContainer/受限令牌服务）托管命名管道（如 \\\\.\\pipe\\quest-credential-broker），并配置显式 DACL 仅允许可信桌面主进程 SID 连接。',
  '通过 GetNamedPipeClientProcessId 与内核客户端令牌 SID / Integrity Level 双向校验对端，拒绝同用户普通进程与 Agent Shell。',
  '凭据存储隔离在服务专用 DPAPI/受限账号边界内，禁止依赖同用户文件权限或 Electron safeStorage 单独放行。',
  '高风险操作与真人核验需接入 Windows Hello（UserConsentVerifier）或 CredUI 系统验证，在真实 Windows 实机核验完成前保持禁用。',
]);

export const MACOS_DEPLOYMENT_REQUIREMENTS: readonly string[] = Object.freeze([
  '部署经代码签名的独立 XPC Service 或 LaunchAgent Mach Service，配置受限 Entitlements 与独立 Keychain Access Group。',
  '通过内核 audit_token_t 与代码签名 / Team ID 双向校验对端进程，拒绝未签名或同用户普通进程与 Agent Shell。',
  '凭据存储仅限已签名 broker 访问，禁止依赖同用户文件权限或 Electron safeStorage 单独放行。',
  '高风险操作与真人核验需绑定 LocalAuthentication（Touch ID / 系统密码），在真实 macOS 签名与实机核验完成前保持禁用。',
]);

export interface LinuxUnixSocketAdapterOptions {
  readonly socketPath?: string;
  readonly expectServerUid?: number;
  readonly helperBinaryPath?: string;
  readonly timeoutMs?: number;
  /**
   * Internal test seam only: defaults to true (forbid same-UID server).
   * Production callers MUST NEVER pass false.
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

function mapLinuxClientFailureToStatus(code: LinuxPeerCredClientResult['code']): GitHubAuthStatus {
  switch (code) {
    case 'service_missing':
      return { platform: 'linux', state: 'unavailable', reason: 'service_missing', repositories: [] };
    case 'same_uid_not_isolated':
    case 'unexpected_server_uid':
    case 'missing_expected_server_uid':
    case 'helper_unavailable':
    case 'peercred_failed':
      return { platform: 'linux', state: 'unavailable', reason: 'isolation_unverified', repositories: [] };
    default:
      return { platform: 'linux', state: 'unavailable', reason: 'unreachable', repositories: [] };
  }
}

export function createLinuxUnixSocketHostAdapter(
  options: LinuxUnixSocketAdapterOptions = {},
): PlatformHostAdapter {
  const send = options.transport ?? sendLinuxPeerCredRequest;
  const forbidSameUid = options.forbidSameUid ?? true;

  async function invoke(request: BrokerIpcRequest, signal?: AbortSignal): Promise<LinuxPeerCredClientResult> {
    if (signal?.aborted) {
      return { ok: false, code: 'unreachable' };
    }
    if (!options.socketPath || options.socketPath.trim().length === 0) {
      return { ok: false, code: 'service_missing' };
    }
    return send({
      socketPath: options.socketPath,
      payload: serializeBrokerIpcMessage(request),
      forbidSameUid,
      expectServerUid: options.expectServerUid,
      helperBinaryPath: options.helperBinaryPath,
      timeoutMs: options.timeoutMs,
    });
  }

  return {
    platform: 'linux',
    transportKind: 'linux-unix-peercred',
    deploymentRequirements: LINUX_DEPLOYMENT_REQUIREMENTS,

    async getGitHubAuthStatus(reqOptions?: {
      readonly activeRequestId?: string;
      readonly signal?: AbortSignal;
    }): Promise<GitHubAuthFlowStatus> {
      const request: BrokerIpcRequest =
        reqOptions?.activeRequestId !== undefined && isValidCorrelationRequestId(reqOptions.activeRequestId)
          ? {
            version: 1,
            method: 'github_auth.get_status',
            activeRequestId: reqOptions.activeRequestId,
          }
          : { version: 1, method: 'github_auth.get_status' };
      const raw = await invoke(request, reqOptions?.signal);
      if (!raw.ok || !raw.response) {
        return mapLinuxClientFailureToStatus(raw.code);
      }

      const parsed = parseBrokerIpcResponse(raw.response);
      if (!parsed) {
        return { platform: 'linux', state: 'unavailable', reason: 'unreachable', repositories: [] };
      }

      if (!parsed.ok) {
        if (parsed.code === 'human_verification_required') {
          return parsed.interactiveHumanVerificationAvailable === true
            ? {
              platform: 'linux',
              state: 'locked',
              reason: 'human_verification_required',
              repositories: [],
              interactiveHumanVerificationAvailable: true,
            }
            : {
              platform: 'linux',
              state: 'locked',
              reason: 'human_verification_required',
              repositories: [],
            };
        }
        if (parsed.code === 'isolation_unverified' || parsed.code === 'peer_untrusted') {
          return { platform: 'linux', state: 'unavailable', reason: 'isolation_unverified', repositories: [] };
        }
        if (parsed.code === 'service_unavailable') {
          return { platform: 'linux', state: 'unavailable', reason: 'service_missing', repositories: [] };
        }
        return { platform: 'linux', state: 'unavailable', reason: 'unreachable', repositories: [] };
      }

      if (parsed.method !== 'github_auth.get_status') {
        return { platform: 'linux', state: 'unavailable', reason: 'unreachable', repositories: [] };
      }

      return sanitizeGitHubAuthFlowStatus(parsed.status, 'linux');
    },

    async requestGitHubAuthorization(
      action: GitHubAuthorizationAction,
      reqOptions?: {
        readonly requestId?: string;
        readonly signal?: AbortSignal;
      },
    ): Promise<GitHubAuthorizationRequestResult> {
      if (!isValidAuthorizationAction(action)) {
        return { status: 'failed' };
      }
      if (reqOptions?.requestId !== undefined && !isValidCorrelationRequestId(reqOptions.requestId)) {
        return { status: 'failed' };
      }

      const request: BrokerIpcRequest =
        reqOptions?.requestId !== undefined
          ? {
            version: 1,
            method: 'github_auth.request_authorization',
            action,
            requestId: reqOptions.requestId,
          }
          : {
            version: 1,
            method: 'github_auth.request_authorization',
            action,
          };

      const raw = await invoke(request, reqOptions?.signal);
      if (!raw.ok || !raw.response) {
        return { status: 'unavailable' };
      }

      const parsed = parseBrokerIpcResponse(raw.response);
      if (!parsed) {
        return { status: 'failed' };
      }

      if (!parsed.ok) {
        if (
          parsed.code === 'isolation_unverified'
          || parsed.code === 'peer_untrusted'
          || parsed.code === 'human_verification_required'
          || parsed.code === 'service_unavailable'
        ) {
          return { status: 'unavailable' };
        }
        return { status: 'failed' };
      }

      if (parsed.method !== 'github_auth.request_authorization') {
        return { status: 'failed' };
      }

      return sanitizeAuthorizationResult(parsed.result);
    },
  };
}

export interface WindowsNamedPipeAdapterOptions {
  readonly pipeName?: string;
}

/**
 * Windows Named Pipe + DACL/SID platform boundary adapter.
 * Conservatively disabled (fail-closed) until a real isolated Windows Service
 * Named Pipe broker and Windows Hello verification are deployed and verified on Windows.
 */
export function createWindowsNamedPipeHostAdapter(
  options: WindowsNamedPipeAdapterOptions = {},
): PlatformHostAdapter {
  const hasEndpoint = typeof options.pipeName === 'string' && options.pipeName.trim().length > 0;
  return {
    platform: 'win32',
    transportKind: 'win32-named-pipe-dacl',
    deploymentRequirements: WINDOWS_DEPLOYMENT_REQUIREMENTS,

    async getGitHubAuthStatus(): Promise<GitHubAuthStatus> {
      return {
        platform: 'win32',
        state: 'unavailable',
        reason: hasEndpoint ? 'isolation_unverified' : 'service_missing',
        repositories: [],
      };
    },

    async requestGitHubAuthorization(
      action: GitHubAuthorizationAction,
    ): Promise<GitHubAuthorizationRequestResult> {
      if (!isValidAuthorizationAction(action)) {
        return { status: 'failed' };
      }
      return { status: 'unavailable' };
    },
  };
}

export interface MacOsXpcAdapterOptions {
  readonly machServiceName?: string;
}

/**
 * macOS XPC + audit_token_t/code-signing platform boundary adapter.
 * Conservatively disabled (fail-closed) until a signed XPC broker service,
 * Keychain Access Group isolation, and LocalAuthentication are verified on macOS.
 */
export function createMacOsXpcHostAdapter(
  options: MacOsXpcAdapterOptions = {},
): PlatformHostAdapter {
  const hasEndpoint = typeof options.machServiceName === 'string' && options.machServiceName.trim().length > 0;
  return {
    platform: 'darwin',
    transportKind: 'darwin-xpc-audit-token',
    deploymentRequirements: MACOS_DEPLOYMENT_REQUIREMENTS,

    async getGitHubAuthStatus(): Promise<GitHubAuthStatus> {
      return {
        platform: 'darwin',
        state: 'unavailable',
        reason: hasEndpoint ? 'isolation_unverified' : 'service_missing',
        repositories: [],
      };
    },

    async requestGitHubAuthorization(
      action: GitHubAuthorizationAction,
    ): Promise<GitHubAuthorizationRequestResult> {
      if (!isValidAuthorizationAction(action)) {
        return { status: 'failed' };
      }
      return { status: 'unavailable' };
    },
  };
}

export function createUnsupportedPlatformHostAdapter(platform: string): PlatformHostAdapter {
  return {
    platform,
    transportKind: 'unsupported',
    deploymentRequirements: Object.freeze([
      '仅支持经核验的 Linux、Windows 或 macOS 独立隔离凭据服务。',
    ]),
    async getGitHubAuthStatus(): Promise<GitHubAuthStatus> {
      return {
        platform,
        state: 'unavailable',
        reason: 'unsupported',
        repositories: [],
      };
    },
    async requestGitHubAuthorization(
      action: GitHubAuthorizationAction,
    ): Promise<GitHubAuthorizationRequestResult> {
      if (!isValidAuthorizationAction(action)) {
        return { status: 'failed' };
      }
      return { status: 'unavailable' };
    },
  };
}

export function describePlatformHostBoundaries(): readonly PlatformHostBoundaryStatus[] {
  return Object.freeze([
    Object.freeze({
      platform: 'linux',
      transportKind: 'linux-unix-peercred',
      realOsVerified: false,
      status: Object.freeze({
        platform: 'linux',
        state: 'unavailable',
        reason: 'isolation_unverified',
        repositories: [],
      }),
      deploymentRequirements: LINUX_DEPLOYMENT_REQUIREMENTS,
    }),
    Object.freeze({
      platform: 'win32',
      transportKind: 'win32-named-pipe-dacl',
      realOsVerified: false,
      status: Object.freeze({
        platform: 'win32',
        state: 'unavailable',
        reason: 'isolation_unverified',
        repositories: [],
      }),
      deploymentRequirements: WINDOWS_DEPLOYMENT_REQUIREMENTS,
    }),
    Object.freeze({
      platform: 'darwin',
      transportKind: 'darwin-xpc-audit-token',
      realOsVerified: false,
      status: Object.freeze({
        platform: 'darwin',
        state: 'unavailable',
        reason: 'isolation_unverified',
        repositories: [],
      }),
      deploymentRequirements: MACOS_DEPLOYMENT_REQUIREMENTS,
    }),
  ]);
}
