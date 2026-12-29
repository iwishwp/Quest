import {
  createLinuxUnixSocketHostAdapter,
  createMacOsXpcHostAdapter,
  createUnsupportedPlatformHostAdapter,
  createWindowsNamedPipeHostAdapter,
  type LinuxUnixSocketAdapterOptions,
  type MacOsXpcAdapterOptions,
  type WindowsNamedPipeAdapterOptions,
} from './platform-adapters.js';
import {
  isValidAuthorizationAction,
  sanitizeAuthorizationResult,
  sanitizeGitHubAuthStatus,
} from './protocol.js';
import type {
  GitHubAuthStatus,
  GitHubAuthorizationAction,
  GitHubAuthorizationRequestResult,
  PlatformHostAdapter,
  RestrictedGitHubAuthClient,
} from './types.js';

export interface RestrictedGitHubAuthClientOptions {
  readonly platform?: string;
  readonly linux?: Omit<LinuxUnixSocketAdapterOptions, 'forbidSameUid'>;
  readonly win32?: WindowsNamedPipeAdapterOptions;
  readonly darwin?: MacOsXpcAdapterOptions;
  /**
   * Optional custom adapter for controlled integration tests.
   * All responses are still strictly sanitized before returning to callers.
   */
  readonly adapter?: PlatformHostAdapter;
}

function selectPlatformAdapter(options: RestrictedGitHubAuthClientOptions): PlatformHostAdapter {
  if (options.adapter) {
    return options.adapter;
  }
  const platform = options.platform ?? process.platform;
  if (platform === 'linux') {
    // Always enforce forbidSameUid: true in the restricted client factory.
    return createLinuxUnixSocketHostAdapter({
      ...options.linux,
      forbidSameUid: true,
    });
  }
  if (platform === 'win32') {
    return createWindowsNamedPipeHostAdapter(options.win32);
  }
  if (platform === 'darwin') {
    return createMacOsXpcHostAdapter(options.darwin);
  }
  return createUnsupportedPlatformHostAdapter(platform);
}

/**
 * Restricted client factory intended for Desktop main process integration (Track B).
 *
 * Security guarantees:
 * - Exposes ONLY `getGitHubAuthStatus()` and `requestGitHubAuthorization(action)`.
 * - No generic command, token, PEM, short-code, or path IPC.
 * - Always re-reads status from the isolated broker service (never caches `opened` as `ready`).
 * - Fail-closed on missing bridge/service, unverified isolation, or invalid response.
 * - Never propagates raw error messages or exceptions to callers.
 */
export function createRestrictedGitHubAuthClient(
  options: RestrictedGitHubAuthClientOptions = {},
): RestrictedGitHubAuthClient {
  const adapter = selectPlatformAdapter(options);
  const platform = options.platform ?? adapter.platform ?? process.platform;

  return Object.freeze({
    async getGitHubAuthStatus(): Promise<GitHubAuthStatus> {
      try {
        const status = await adapter.getGitHubAuthStatus();
        return sanitizeGitHubAuthStatus(status, platform);
      } catch {
        return {
          platform,
          state: 'unavailable',
          reason: 'unreachable',
          repositories: [],
        };
      }
    },

    async requestGitHubAuthorization(
      action: GitHubAuthorizationAction,
    ): Promise<GitHubAuthorizationRequestResult> {
      if (!isValidAuthorizationAction(action)) {
        return { status: 'failed' };
      }
      try {
        const result = await adapter.requestGitHubAuthorization(action);
        return sanitizeAuthorizationResult(result);
      } catch {
        return { status: 'failed' };
      }
    },
  });
}
