import type {
  Binding,
  ChangeFacts,
  ChangeRef,
  GitHubMergeIdentityMode,
  GitHubMergeMethod,
  Request as ChangeProviderRequest,
  Scope as ChangeProviderScope,
  Transport as ChangeProviderTransport,
  Version as ChangeProviderVersion,
} from '../../change-providers/types.js';
import type { ChangeBroker } from '../../change-providers/access.js';

export type {
  Binding,
  ChangeBroker,
  ChangeFacts,
  ChangeProviderRequest,
  ChangeProviderScope,
  ChangeProviderTransport,
  ChangeProviderVersion,
  ChangeRef,
  GitHubMergeIdentityMode,
  GitHubMergeMethod,
};

export type SupportedPlatform = 'linux' | 'darwin' | 'win32';

export type IsolationMechanism =
  | 'os-isolated-service'
  | 'windows-appcontainer-service'
  | 'macos-launchd-service'
  | 'linux-systemd-user-isolated'
  | 'safe-storage-only'
  | 'same-user-file-permissions'
  | 'none';

export interface PlatformIsolationReport {
  platform: NodeJS.Platform;
  mechanism: IsolationMechanism;
  verified: boolean;
  reason?: string;
}

export interface PlatformIsolationGuard {
  evaluate(): PlatformIsolationReport;
}

// Verified by a trusted host/daemon session registry, never by agent text,
// process self-reports, or unauthenticated frontend flags.
export interface TrustedHumanSession {
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly principalType: 'human';
  readonly authenticatedAt: number;
  readonly expiresAt?: number;
}

export interface TrustedSessionVerifier {
  verifyHumanSession(sessionId: string, initiatorId: string): TrustedHumanSession | undefined;
}

export interface ExpectedGitHubAccount {
  readonly login?: string;
  readonly humanId?: string;
}

export interface GitHubUserIdentity {
  readonly humanId: string;
  readonly login: string;
  readonly type: 'User';
}

export interface GitHubRepositoryAccess {
  readonly repository: string;
  readonly repositoryId: string;
  readonly canApprove: boolean;
  readonly permissions: {
    readonly admin: boolean;
    readonly maintain: boolean;
    readonly push: boolean;
    readonly triage: boolean;
    readonly pull: boolean;
  };
  readonly archived: boolean;
  readonly disabled: boolean;
}

export type DeviceFlowState =
  | 'pending'
  | 'completed'
  | 'denied'
  | 'expired'
  | 'cancelled'
  | 'failed';

export interface DeviceFlowPromptPayload {
  readonly flowId: string;
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresAt: number;
  readonly intervalSeconds: number;
  readonly expectedLogin?: string;
  readonly expectedHumanId?: string;
  readonly purpose: 'bind' | 'reauth';
  readonly targetBindingId?: string;
}

export interface DeviceFlowPromptUpdate {
  readonly flowId: string;
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly state: DeviceFlowState;
  readonly nextPollAt?: number;
  readonly intervalSeconds?: number;
  readonly reason?: string;
  readonly bindingRef?: GitHubUserBindingRef;
}

// Protected UI prompt channel owned by the trusted host. Never exposed to Agents.
export interface ProtectedPromptChannel {
  open(prompt: DeviceFlowPromptPayload): Promise<void> | void;
  update(update: DeviceFlowPromptUpdate): Promise<void> | void;
}

export interface StartDeviceFlowRequest {
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly expectedAccount?: ExpectedGitHubAccount;
  readonly repository?: string;
  readonly reauthBindingId?: string;
}

export interface PollDeviceFlowRequest {
  readonly flowId: string;
  readonly sessionId: string;
  readonly initiatorId: string;
}

export interface CancelDeviceFlowRequest {
  readonly flowId: string;
  readonly sessionId: string;
  readonly initiatorId: string;
}

export interface DeviceFlowStatusView {
  readonly flowId: string;
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly state: DeviceFlowState;
  readonly purpose: 'bind' | 'reauth';
  readonly userCode: string;
  readonly verificationUri: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly intervalSeconds: number;
  readonly nextPollAt?: number;
  readonly reason?: string;
  readonly bindingRef?: GitHubUserBindingRef;
}

export type BindingStatus = 'active' | 'reauth_required' | 'unbound';

// Public non-secret reference safe to return to the Daemon/UI.
// Never contains access_token, refresh_token, device_code, or PEM material.
export interface GitHubUserBindingRef {
  readonly bindingId: string;
  readonly provider: 'github';
  readonly appClientId: string;
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly humanId: string;
  readonly humanLogin: string;
  readonly status: BindingStatus;
  readonly authorizedRepositories: readonly string[];
  readonly boundAt: number;
  readonly expiresAt?: number;
  readonly reauthReason?: string;
}

export interface StoredGitHubUserTokenRecord {
  readonly bindingId: string;
  readonly appClientId: string;
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly humanId: string;
  readonly humanLogin: string;
  readonly accessToken: string;
  readonly tokenType: string;
  readonly scope: string;
  readonly refreshToken?: string;
  readonly boundAt: number;
  readonly expiresAt?: number;
  readonly refreshTokenExpiresAt?: number;
  readonly status: BindingStatus;
  readonly authorizedRepositories: readonly string[];
  readonly reauthReason?: string;
}

export interface ProtectedTokenStore {
  put(record: StoredGitHubUserTokenRecord): void;
  replace(oldBindingId: string, nextRecord: StoredGitHubUserTokenRecord): boolean;
  get(bindingId: string): StoredGitHubUserTokenRecord | undefined;
  findBySession(sessionId: string): StoredGitHubUserTokenRecord | undefined;
  markReauthRequired(bindingId: string, reason: string): GitHubUserBindingRef | undefined;
  addAuthorizedRepository(bindingId: string, repository: string): GitHubUserBindingRef | undefined;
  removeAuthorizedRepository(bindingId: string, repository: string): GitHubUserBindingRef | undefined;
  delete(bindingId: string): boolean;
  listRefs(): GitHubUserBindingRef[];
}

export interface GitHubHttpResponse {
  readonly status: number;
  readonly redirected: boolean;
  json(): Promise<unknown>;
}

export interface GitHubHttpRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST' | 'PUT';
  readonly headers: Readonly<Record<string, string>>;
  readonly redirect: 'error';
  readonly cache: 'no-store';
  readonly signal: AbortSignal;
  readonly body?: string;
}

// Injectable low-level GitHub-only HTTP transport.
export type GitHubHttpTransport = (request: GitHubHttpRequest) => Promise<GitHubHttpResponse>;

export type GitHubUserApprovalGrant = ChangeProviderScope
  & { githubMergeMethod?: GitHubMergeMethod }
  & Pick<ChangeFacts, 'title' | 'review' | 'impact' | 'independentReview'>
  & {
    readonly operation: 'approve';
    readonly humanId: string;
  };

export interface ScopedApprovalRequest {
  readonly bindingId: string;
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly grant: GitHubUserApprovalGrant | (ChangeProviderScope & {
    readonly operation: 'merge';
    readonly executorId: string;
    readonly executorProfileId: string;
  });
}

export type GitHubUserMergeGrant = ChangeProviderScope
  & { githubMergeMethod: GitHubMergeMethod }
  & Pick<ChangeFacts, 'title' | 'review' | 'impact' | 'independentReview'>
  & {
    readonly operation: 'merge';
    readonly humanId: string;
  };

export interface ScopedUserMergeRequest {
  readonly bindingId: string;
  readonly sessionId: string;
  readonly initiatorId: string;
  /** Must be explicitly 'human' — Bot-policy merges never fall back to user credentials. */
  readonly policyMode: GitHubMergeIdentityMode;
  /** Must be explicitly true — ordinary approval never grants user-authorized merge. */
  readonly explicitHumanApproveAndMerge: boolean;
  readonly grant: GitHubUserMergeGrant;
  readonly assertSessionLive?: () => void;
  readonly verifyBeforeSend?: () => Promise<void>;
}

export interface ScopedReadRequest {
  readonly bindingId: string;
  readonly sessionId: string;
  readonly initiatorId: string;
  readonly repository: string;
  readonly number: number;
}

export interface UnbindRequest {
  readonly bindingId: string;
  readonly sessionId: string;
  readonly initiatorId: string;
}

export interface UnbindResult {
  readonly unbound: boolean;
  readonly bindingId: string;
  readonly githubRevocationHint: string;
}

export interface GitHubUserAuditEvent {
  readonly at: number;
  readonly action:
    | 'device_flow.start'
    | 'device_flow.poll'
    | 'device_flow.complete'
    | 'device_flow.cancel'
    | 'repository.verify'
    | 'binding.reauth_required'
    | 'binding.unbind'
    | 'approval.authorize'
    | 'approval.execute'
    | 'user_merge.authorize'
    | 'user_merge.execute'
    | 'read.authorize';
  readonly outcome: 'allowed' | 'denied' | 'pending' | 'failed';
  readonly sessionId?: string;
  readonly initiatorId?: string;
  readonly flowId?: string;
  readonly bindingId?: string;
  readonly repository?: string;
  readonly pullNumber?: number;
  readonly reasonCode?: string;
}

export type AuditSink = (event: GitHubUserAuditEvent) => void;

export type Clock = () => number;

export class GitHubUserCredentialError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'GitHubUserCredentialError';
    this.code = code;
  }
}
