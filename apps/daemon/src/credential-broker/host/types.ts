import type { SupportedPlatform } from '../core/isolation.js';

export type GitHubAuthState = 'unavailable' | 'locked' | 'ready';

export type GitHubAuthReason =
  | 'unsupported'
  | 'service_missing'
  | 'isolation_unverified'
  | 'human_verification_required'
  | 'unreachable'
  | 'ok';

/**
 * Sanitized GitHub personal authorization status shared with Track B/C
 * (`window.questDesktop.getGitHubAuthStatus()`).
 * Never contains tokens, short codes, PEMs, local paths, or raw errors.
 */
export interface GitHubAuthStatus {
  readonly platform: string;
  readonly state: GitHubAuthState;
  readonly reason: GitHubAuthReason;
  readonly account?: string;
  readonly repositories: string[];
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
 * Restricted client interface intended for import by Desktop main process (Track B).
 * Deliberately exposes ONLY sanitized status query and personal authorization actions —
 * never generic commands, key/token retrieval, or raw error text.
 */
export interface RestrictedGitHubAuthClient {
  getGitHubAuthStatus(): Promise<GitHubAuthStatus>;
  requestGitHubAuthorization(
    action: GitHubAuthorizationAction,
  ): Promise<GitHubAuthorizationRequestResult>;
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
  }
  | {
    readonly version: 1;
    readonly method: 'github_auth.request_authorization';
    readonly action: GitHubAuthorizationAction;
  };

export type BrokerIpcResponse =
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'github_auth.get_status';
    readonly status: GitHubAuthStatus;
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
  getGitHubAuthStatus(): Promise<GitHubAuthStatus>;
  requestGitHubAuthorization(
    action: GitHubAuthorizationAction,
  ): Promise<GitHubAuthorizationRequestResult>;
}
