import {
  createLinuxUnixSocketHostAdapter,
  createMacOsXpcHostAdapter,
  createUnsupportedPlatformHostAdapter,
  createWindowsNamedPipeHostAdapter,
  describePlatformHostBoundaries,
  type LinuxUnixSocketAdapterOptions,
  type MacOsXpcAdapterOptions,
  type WindowsNamedPipeAdapterOptions,
} from './platform-adapters.js';
import {
  isValidAuthorizationAction,
  isValidCorrelationRequestId,
  sanitizeAuthorizationResult,
  sanitizeGitHubAuthFlowStatus,
} from './protocol.js';
import {
  createRestrictedGitHubAuthClient,
  type RestrictedGitHubAuthClientOptions,
} from './restricted-client.js';
import type {
  DesktopGitHubAuthActionContext,
  DesktopGitHubAuthCancelContext,
  DesktopGitHubAuthStatusContext,
  DesktopIsolatedGitHubAuthService,
  FlowCancelReason,
  GitHubAuthFlowStatus,
  GitHubAuthReason,
  GitHubAuthState,
  GitHubAuthStatus,
  GitHubAuthorizationAction,
  GitHubAuthorizationRequestResult,
  GitHubAuthorizationResultStatus,
  IsolatedFlowLifecycleState,
  PlatformHostAdapter,
  PlatformHostBoundaryStatus,
  RestrictedGitHubAuthClient,
} from './types.js';

export type {
  DesktopGitHubAuthActionContext,
  DesktopGitHubAuthCancelContext,
  DesktopGitHubAuthStatusContext,
  DesktopIsolatedGitHubAuthService,
  FlowCancelReason,
  GitHubAuthFlowStatus,
  GitHubAuthReason,
  GitHubAuthState,
  GitHubAuthStatus,
  GitHubAuthorizationAction,
  GitHubAuthorizationRequestResult,
  GitHubAuthorizationResultStatus,
  IsolatedFlowLifecycleState,
  PlatformHostAdapter,
  PlatformHostBoundaryStatus,
  RestrictedGitHubAuthClient,
  RestrictedGitHubAuthClientOptions,
};

export {
  createRestrictedGitHubAuthClient,
  describePlatformHostBoundaries,
};

export interface DesktopGitHubAuthServiceAdapterOptions {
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

function selectDesktopPlatformAdapter(
  options: DesktopGitHubAuthServiceAdapterOptions,
): PlatformHostAdapter {
  if (options.adapter) {
    return options.adapter;
  }
  const platform = options.platform ?? process.platform;
  if (platform === 'linux') {
    // Production desktop adapter ALWAYS enforces forbidSameUid: true and pinned expectServerUid.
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
 * Narrow client-only entrypoint for Electron Desktop main process (Track B).
 *
 * Implements Track B's `IsolatedGitHubAuthService` contract (`getStatus`,
 * `requestAuthorization`, `cancelActiveFlow`) WITHOUT importing broker host
 * implementation, daemon server/store, or `@quest/desktop`.
 *
 * Security invariants:
 * - `requestId` is used strictly for flow correlation and exact cancellation;
 *   it NEVER carries or overrides trusted identity (the broker host resolves
 *   ownership exclusively via kernel peer credentials + trusted session resolver).
 * - Conservative fail-closed defaults on all three platforms when service is
 *   missing or unverified.
 * - Never returns tokens, device/user codes, internal flowIds, paths, or raw errors.
 */
export function createDesktopGitHubAuthServiceAdapter(
  options: DesktopGitHubAuthServiceAdapterOptions = {},
): DesktopIsolatedGitHubAuthService {
  const adapter = selectDesktopPlatformAdapter(options);
  const defaultPlatform = options.platform ?? adapter.platform ?? process.platform;

  return Object.freeze({
    async getStatus(context: DesktopGitHubAuthStatusContext): Promise<GitHubAuthFlowStatus> {
      const platform = context?.platform || defaultPlatform;
      if (context?.signal?.aborted) {
        return {
          platform,
          state: 'unavailable',
          reason: 'unreachable',
          repositories: [],
        };
      }
      const activeRequestId = isValidCorrelationRequestId(context?.activeRequestId)
        ? context.activeRequestId
        : undefined;
      try {
        const status = await adapter.getGitHubAuthStatus({
          activeRequestId,
          signal: context?.signal,
        });
        return sanitizeGitHubAuthFlowStatus(status, platform);
      } catch {
        return {
          platform,
          state: 'unavailable',
          reason: 'unreachable',
          repositories: [],
        };
      }
    },

    async requestAuthorization(
      action: GitHubAuthorizationAction,
      context: DesktopGitHubAuthActionContext,
    ): Promise<GitHubAuthorizationRequestResult> {
      if (!isValidAuthorizationAction(action)) {
        return { status: 'failed' };
      }
      if (context?.signal?.aborted) {
        return { status: 'failed' };
      }
      if (!isValidCorrelationRequestId(context?.requestId)) {
        return { status: 'failed' };
      }
      try {
        const result = await adapter.requestGitHubAuthorization(action, {
          requestId: context.requestId,
          signal: context?.signal,
        });
        return sanitizeAuthorizationResult(result);
      } catch {
        return { status: 'failed' };
      }
    },

    async cancelActiveFlow(context: DesktopGitHubAuthCancelContext): Promise<void> {
      if (!isValidCorrelationRequestId(context?.requestId)) {
        return;
      }
      try {
        await adapter.requestGitHubAuthorization('cancel', {
          requestId: context.requestId,
        });
      } catch {
        // Best-effort exact-requestId cancellation; never leak raw errors.
      }
    },
  });
}
