import type { ChangeFacts, ChangeRef, GitHubMergeMethod, Request, Scope, Transport } from '../../change-providers/types.js';

export type { ChangeFacts, ChangeRef, GitHubMergeMethod, Request, Scope, Transport };

export type GitHubAppRole = 'executor' | 'reviewer';

export type GitHubPermissionLevel = 'read' | 'write' | 'admin';

export type GitHubPermissions = Readonly<Record<string, GitHubPermissionLevel>>;

export type SupportedPlatform = 'linux' | 'darwin' | 'win32';

export type TrustedIsolationMechanism =
  | 'separate-os-user'
  | 'os-sandbox'
  | 'container'
  | 'broker-process-verified';

export type UntrustedIsolationMechanism =
  | 'same-user-file-permissions'
  | 'safe-storage-only'
  | 'none';

export type PlatformIsolationMechanism =
  | TrustedIsolationMechanism
  | UntrustedIsolationMechanism;

export interface PlatformIsolationContext {
  readonly platform: NodeJS.Platform | string;
  readonly mechanism: PlatformIsolationMechanism;
  readonly verified: boolean;
  readonly detail?: string;
}

export interface GitHubOwnerIdentity {
  readonly id: number;
  readonly nodeId: string;
  readonly login: string;
  readonly type: 'User' | 'Organization';
}

export interface GitHubRepositoryBinding {
  readonly id: number;
  readonly nodeId: string;
  readonly fullName: string;
  readonly ownerNodeId: string;
  readonly ownerLogin: string;
}

export interface GitHubAppBindingMetadata {
  readonly bindingId: string;
  readonly version: number;
  readonly profileId: string;
  readonly role: GitHubAppRole;
  readonly status: 'active' | 'disabled' | 'unbound';
  readonly appId: number;
  readonly appNodeId: string;
  readonly clientId: string;
  readonly appSlug: string;
  readonly appName: string;
  readonly owner: GitHubOwnerIdentity;
  readonly botId: number;
  readonly botNodeId: string;
  readonly botLogin: string;
  readonly installationId: number;
  readonly installationAccount: GitHubOwnerIdentity;
  readonly repositorySelection: 'selected' | 'all';
  readonly repositories: readonly GitHubRepositoryBinding[];
  readonly permissions: GitHubPermissions;
  readonly publicKeyFingerprint: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly rotatedAt?: string;
  readonly disabledAt?: string;
  readonly unboundAt?: string;
  readonly originalFileHandling: {
    readonly originalDeleted: false;
    readonly shouldRemindUserToHandleDownload: boolean;
    readonly gitHubRevocationNote: string;
  };
}

export type PublicGitHubAppBinding = GitHubAppBindingMetadata;

export interface ExpectedGitHubAppTarget {
  readonly expectedAppId?: number;
  readonly expectedClientId?: string;
  readonly expectedOwnerNodeId?: string;
  readonly expectedOwnerLogin?: string;
  readonly installationId: number;
  readonly expectedInstallationAccountNodeId?: string;
  readonly expectedInstallationAccountLogin?: string;
  readonly repositories: readonly {
    readonly fullName: string;
    readonly id?: number;
    readonly nodeId?: string;
  }[];
  readonly allowAllRepositoriesSelection?: boolean;
}

export interface GitHubHttpRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST' | 'PUT';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly redirect: 'error';
  readonly cache: 'no-store';
  readonly signal: AbortSignal;
}

export interface GitHubHttpResponse {
  readonly status: number;
  readonly redirected: boolean;
  json(): Promise<unknown>;
}

export type GitHubHttpClient = (request: GitHubHttpRequest) => Promise<GitHubHttpResponse>;

export interface AuditEntry {
  readonly timestamp: string;
  readonly action:
    | 'import_bind'
    | 'rotate_key'
    | 'disable_binding'
    | 'unbind_binding'
    | 'issue_installation_token'
    | 'authorize_executor_merge'
    | 'execute_executor_merge'
    | 'verify_independent_review'
    | 'publish_reviewer_check';
  readonly outcome: 'allowed' | 'denied' | 'failed';
  readonly reasonCode: string;
  readonly profileId?: string;
  readonly role?: GitHubAppRole;
  readonly bindingId?: string;
  readonly repository?: string;
  readonly pullNumber?: number;
  readonly headSha?: string;
  readonly sessionId?: string;
  readonly taskId?: string;
}

export interface ExecutorMergeGrant extends Scope {
  readonly sessionId: string;
  readonly taskId: string;
  readonly bindingId: string;
  readonly bindingVersion?: number;
  readonly humanId: string;
  readonly executorId: string;
  readonly executorProfileId: string;
  readonly githubMergeMethod: GitHubMergeMethod;
  readonly title: string;
  readonly review: string;
  readonly impact: string;
  readonly independentReview: 'passed';
  readonly assertSessionLive: () => void;
  readonly verifyBeforeSend?: () => Promise<void>;
}

export interface IndependentReviewRequest {
  readonly version: Scope;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly executorId: string;
  readonly humanId: string;
  readonly reviewerProfileId: string;
  readonly reviewerBindingId: string;
  readonly checkName?: string;
  readonly assertReviewerLive?: () => void;
}

export interface IndependentReviewResult extends Scope {
  readonly independentReview: 'passed' | 'failed';
  readonly review: string;
  readonly impact: string;
  readonly reviewerProfileId: string;
  readonly reviewerBindingId: string;
  readonly reviewerAppId: number;
  readonly reviewerAppNodeId: string;
  readonly reviewerBotNodeId: string;
  readonly checkRunId: number;
}

export interface ReviewerCheckPublishRequest {
  readonly sessionId: string;
  readonly taskId: string;
  readonly reviewerProfileId: string;
  readonly reviewerBindingId: string;
  readonly executorProfileId: string;
  readonly version: Scope;
  readonly name: string;
  readonly conclusion: 'success' | 'failure';
  readonly reviewSummary: string;
  readonly impactSummary: string;
  readonly assertSessionLive: () => void;
}

export interface ReviewerCheckPublishResult {
  readonly checkRunId: number;
  readonly htmlUrl?: string;
  readonly headSha: string;
  readonly conclusion: 'success' | 'failure';
}

export type GitHubAppErrorCode =
  | 'ISOLATION_UNAVAILABLE'
  | 'UNTRUSTED_PEM_SOURCE'
  | 'INVALID_PEM'
  | 'CONFIRMATION_REQUIRED'
  | 'IDENTITY_MISMATCH'
  | 'PERMISSION_ESCALATION'
  | 'PERMISSION_MISSING'
  | 'INSTALLATION_SUSPENDED'
  | 'REPOSITORY_MISMATCH'
  | 'PROFILE_CONFLICT'
  | 'ROLE_VIOLATION'
  | 'SEPARATION_VIOLATION'
  | 'BINDING_NOT_ACTIVE'
  | 'SESSION_INVALID'
  | 'REQUEST_FORBIDDEN'
  | 'GRANT_CONSUMED'
  | 'VERSION_CONFLICT'
  | 'STORE_CORRUPTED'
  | 'STORE_PERSIST_FAILED'
  | 'UPSTREAM_ERROR';

export class GitHubAppSecurityError extends Error {
  readonly code: GitHubAppErrorCode;

  constructor(code: GitHubAppErrorCode, message: string) {
    super(message);
    this.name = 'GitHubAppSecurityError';
    this.code = code;
  }
}
