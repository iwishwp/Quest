import type { SupportedPlatform } from '../core/isolation.js';

export type GitHubAuthState = 'unavailable' | 'locked' | 'ready';

export type GitHubAuthReason =
  | 'unsupported'
  | 'service_missing'
  | 'isolation_unverified'
  | 'human_verification_required'
  | 'unreachable'
  | 'ok';

export type IsolatedFlowLifecycleState =
  | 'pending'
  | 'completed'
  | 'cancelled'
  | 'expired'
  | 'failed';

export type FlowCancelReason =
  | 'user_cancelled'
  | 'window_destroyed'
  | 'window_reloaded'
  | 'session_invalidated'
  | 'flow_timeout'
  | 'service_disconnected'
  | 'service_replaced'
  | 'shutdown';

/**
 * Sanitized GitHub personal authorization status shared with Track B/C
 * (`window.questDesktop.getGitHubAuthStatus()`).
 * Never contains tokens, short codes, PEMs, local paths, internal flowIds, or raw errors.
 */
export interface GitHubAuthStatus {
  readonly platform: string;
  readonly state: GitHubAuthState;
  readonly reason: GitHubAuthReason;
  readonly account?: string;
  readonly repositories: string[];
  /**
   * Non-secret hint surfaced ONLY when `state === 'locked' && reason === 'human_verification_required'`
   * AND trusted OS isolation, active desktop session, interactive OS verification backend,
   * and connect/reauthenticate runtime prerequisites are all verified ready.
   * Never grants authorization; active clicks still require live OS verification.
   */
  readonly interactiveHumanVerificationAvailable?: boolean;
}

/**
 * Extended sanitized status returned to Desktop main process coordinator
 * (`IsolatedGitHubAuthService.getStatus`). Carries optional request-correlation
 * lifecycle fields for active/terminal flow tracking (including same-account reauth),
 * never secrets, device/user codes, internal flowIds, or raw errors.
 */
export interface GitHubAuthFlowStatus extends GitHubAuthStatus {
  readonly accountSource?: 'verified_binding';
  readonly activeFlowRequestId?: string | null;
  readonly activeFlowState?: IsolatedFlowLifecycleState;
}

export type GitHubAuthorizationAction = 'connect' | 'reauthenticate' | 'cancel';

export type GitHubAuthorizationResultStatus = 'opened' | 'cancelled' | 'unavailable' | 'failed';

/**
 * Sanitized result for `window.questDesktop.requestGitHubAuthorization(action)`.
 * `opened` ONLY means protected guidance was started inside the broker/trusted host;
 * callers must re-read status from the broker service.
 */
export interface GitHubAuthorizationRequestResult {
  readonly status: GitHubAuthorizationResultStatus;
}

/**
 * Restricted client interface intended for simple status/action consumers.
 * Deliberately exposes ONLY sanitized status query and personal authorization actions —
 * never generic commands, key/token retrieval, or raw error text.
 */
export interface RestrictedGitHubAuthClient {
  getGitHubAuthStatus(): Promise<GitHubAuthStatus>;
  requestGitHubAuthorization(
    action: GitHubAuthorizationAction,
  ): Promise<GitHubAuthorizationRequestResult>;
}

/**
 * Narrow Desktop main-process service contract compatible with Track B's
 * `IsolatedGitHubAuthService` without depending on `@quest/desktop`.
 */
export interface DesktopGitHubAuthStatusContext {
  readonly platform: string;
  readonly sessionId?: string;
  readonly activeRequestId?: string;
  readonly signal: AbortSignal;
}

export interface DesktopGitHubAuthActionContext {
  readonly platform: string;
  readonly requestId: string;
  readonly sessionId: string;
  readonly signal: AbortSignal;
}

export interface DesktopGitHubAuthCancelContext {
  readonly requestId: string;
  readonly sessionId: string;
  readonly reason: FlowCancelReason;
}

export interface DesktopIsolatedGitHubAuthService {
  getStatus(context: DesktopGitHubAuthStatusContext): Promise<GitHubAuthFlowStatus>;
  requestAuthorization(
    action: GitHubAuthorizationAction,
    context: DesktopGitHubAuthActionContext,
  ): Promise<GitHubAuthorizationRequestResult>;
  cancelActiveFlow(context: DesktopGitHubAuthCancelContext): Promise<void>;
}

export interface KernelPeerCredentials {
  readonly pid: number;
  readonly uid: number;
  readonly gid: number;
  readonly exe?: string | null;
}

export type BrokerIpcMethod =
  | 'github_auth.get_status'
  | 'github_auth.request_authorization';

export type BrokerIpcRequest =
  | {
    readonly version: 1;
    readonly method: 'github_auth.get_status';
    readonly activeRequestId?: string;
  }
  | {
    readonly version: 1;
    readonly method: 'github_auth.request_authorization';
    readonly action: GitHubAuthorizationAction;
    readonly requestId?: string;
  };

export type BrokerIpcResponse =
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'github_auth.get_status';
    readonly status: GitHubAuthFlowStatus;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'github_auth.request_authorization';
    readonly result: GitHubAuthorizationRequestResult;
  }
  | {
    readonly version: 1;
    readonly ok: false;
    readonly code:
      | 'invalid_request'
      | 'forbidden_method'
      | 'isolation_unverified'
      | 'peer_untrusted'
      | 'human_verification_required'
      | 'service_unavailable'
      | 'failed';
    readonly interactiveHumanVerificationAvailable?: boolean;
  };

export interface PeerIsolationDecision {
  readonly allowed: boolean;
  readonly reason:
    | 'ok'
    | 'unsupported'
    | 'service_missing'
    | 'isolation_unverified'
    | 'human_verification_required'
    | 'peer_untrusted';
  readonly humanVerified: boolean;
}

export interface PlatformHostBoundaryStatus {
  readonly platform: SupportedPlatform | string;
  readonly transportKind: 'linux-unix-peercred' | 'win32-named-pipe-dacl' | 'darwin-xpc-audit-token' | 'unsupported';
  readonly realOsVerified: boolean;
  readonly status: GitHubAuthStatus;
  readonly deploymentRequirements: readonly string[];
}

export interface PlatformHostAdapter {
  readonly platform: string;
  readonly transportKind: PlatformHostBoundaryStatus['transportKind'];
  readonly deploymentRequirements: readonly string[];
  getGitHubAuthStatus(options?: {
    readonly activeRequestId?: string;
    readonly signal?: AbortSignal;
  }): Promise<GitHubAuthFlowStatus>;
  requestGitHubAuthorization(
    action: GitHubAuthorizationAction,
    options?: {
      readonly requestId?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<GitHubAuthorizationRequestResult>;
}
