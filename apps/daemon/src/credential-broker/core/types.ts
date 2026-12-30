import type { ChangeBroker } from '../../change-providers/access.js';
import type {
  Binding,
  ChangeFacts,
  ChangeRef,
  GitHubMergeIdentityMode,
  GitHubMergeMethod,
  Request,
  Scope,
  Transport,
} from '../../change-providers/types.js';
import type { HighRiskOperation, IsolationGuard } from './isolation.js';

export type {
  Binding,
  ChangeBroker,
  ChangeFacts,
  ChangeRef,
  GitHubMergeIdentityMode,
  GitHubMergeMethod,
  Request,
  Scope,
  Transport,
};

export type ChangeScopeInput = Parameters<ChangeBroker['resolve']>[0];
export type BrokerOperation = 'read' | 'approve' | 'merge';
export type WriteOperation = 'approve' | 'merge';
export type PrincipalKind = 'human' | 'agent_profile';

/**
 * Opaque non-secret binding reference visible to Daemon / Host / UI.
 * Never carries PEMs, OAuth tokens, installation tokens, or refresh tokens.
 */
export interface CredentialBindingRef {
  readonly bindingRefId: string;
  readonly provider: ChangeRef['provider'];
  readonly origin: string;
  readonly principalKind: PrincipalKind;
  readonly profileId?: string;
  readonly principalId: string;
  readonly principalLogin: string;
  readonly repository: string;
  readonly repositoryId: string;
  readonly allowedOperations: readonly BrokerOperation[];
  readonly githubMergeMethod?: GitHubMergeMethod;
  readonly revision: string;
  readonly status: 'active' | 'revoked' | 'disabled';
}

export type AttestationSource =
  | 'kernel-peer-cred'
  | 'trusted-host-channel'
  | 'self-reported'
  | 'frontend-flag'
  | 'agent-text'
  | 'loopback-only'
  | 'unknown';

export type AttestedActorKind =
  | 'human'
  | 'daemon-executor'
  | 'ordinary-process'
  | 'agent-subprocess';

/**
 * Caller identity resolved by a trusted kernel/host attestation channel.
 * Ordinary processes, Agent subprocesses, frontend flags, and self-reported
 * claims are explicitly rejected by the broker core.
 */
export interface CallerAttestation {
  readonly source: AttestationSource;
  readonly actorKind: AttestedActorKind;
  readonly peerProcessId?: number;
  readonly sessionId?: string;
  readonly humanId?: string;
  readonly executorProfileId?: string;
  readonly humanInteractionVerified?: boolean;
  readonly highRiskOsAuthVerified?: boolean;
  readonly verifiedAtMs: number;
}

export interface CallerAttestationVerifier {
  verifyCaller(context: {
    readonly sessionId: string;
    readonly taskId: string;
    readonly operation: BrokerOperation;
    readonly executorProfileId: string;
    readonly mergeIdentityMode?: GitHubMergeIdentityMode;
  }): CallerAttestation | undefined;
}

export interface LiveSessionRecord {
  readonly sessionId: string;
  readonly humanId: string;
  readonly humanLogin: string;
  readonly active: boolean;
  readonly revokedAtMs?: number;
}

export interface LiveTaskRecord {
  readonly projectId: string;
  readonly taskId: string;
  readonly provider: ChangeRef['provider'];
  readonly repository: string;
  readonly repositoryId: string;
  readonly pinnedExecutorProfileId: string;
  /** Project-level GitHub merge identity policy. Missing defaults to agent_profile (no silent escalation). */
  readonly mergeIdentityMode?: GitHubMergeIdentityMode;
  /** Monotonic project merge policy revision (0 for legacy unconfigured projects). */
  readonly mergePolicyRevision?: number;
  readonly active: boolean;
  readonly humanDecisionApprovedHeadSha?: string;
  /**
   * Explicit "approve and merge" authorization headSha for human-merge policy.
   * Ordinary approval alone (humanDecisionApprovedHeadSha) never authorizes user-credential merge.
   */
  readonly humanMergeAuthorizedHeadSha?: string;
  readonly humanDecisionRevoked?: boolean;
}

export type TrustedReviewReport = Scope & Pick<ChangeFacts, 'independentReview' | 'review' | 'impact'> & {
  readonly assertVerifiedReviewerLive?: () => void;
};

export interface IndependentReviewVerificationContext {
  readonly sessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly executorId: string;
  readonly humanId: string;
}

export interface LiveBrokerStateProvider {
  getSession(sessionId: string): LiveSessionRecord | undefined;
  getTask(projectId: string, taskId: string): LiveTaskRecord | undefined;
  getHumanBinding(input: {
    readonly sessionId: string;
    readonly provider: ChangeRef['provider'];
    readonly repository: string;
    readonly repositoryId: string;
  }): CredentialBindingRef | undefined;
  getExecutorBinding(input: {
    readonly profileId: string;
    readonly provider: ChangeRef['provider'];
    readonly repository: string;
    readonly repositoryId: string;
  }): CredentialBindingRef | undefined;
  verifyIndependentReview(
    version: Scope,
    context?: IndependentReviewVerificationContext,
  ): Promise<TrustedReviewReport | undefined>;
}

export type GrantState = 'active' | 'in_flight' | 'consumed' | 'revoked' | 'uncertain' | 'expired';

export interface OneTimeGrantRecord {
  readonly grantId: string;
  readonly scopeKey: string;
  readonly brokerEpochId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly provider: ChangeRef['provider'];
  readonly origin: string;
  readonly repository: string;
  readonly repositoryId: string;
  readonly number: number;
  readonly operation: WriteOperation;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly reviewedContentHash: string;
  readonly humanId: string;
  readonly humanBindingRefId?: string;
  readonly humanBindingRevision?: string;
  readonly executorId: string;
  readonly executorProfileId: string;
  readonly mergeIdentityMode?: GitHubMergeIdentityMode;
  readonly mergePolicyRevision?: number;
  readonly bindingRefId: string;
  readonly bindingRevision: string;
  readonly decisionTier: 'routine_one_click' | 'high_risk_os_verified';
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  state: GrantState;
  updatedAtMs: number;
  reasonCode?: string;
  revokeRequestedReason?: string;
}

export interface IsolatedExecutionGrantContext {
  readonly sessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly provider: ChangeRef['provider'];
  readonly origin: string;
  readonly repository: string;
  readonly repositoryId: string;
  readonly number: number;
  readonly humanId: string;
  readonly humanBindingRefId?: string;
  readonly humanBindingRevision?: string;
  readonly executorId: string;
  readonly executorProfileId: string;
  readonly mergeIdentityMode?: GitHubMergeIdentityMode;
  readonly mergePolicyRevision?: number;
  readonly githubMergeMethod?: GitHubMergeMethod;
  readonly baseRef?: string;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly title?: string;
  readonly review?: string;
  readonly impact?: string;
  readonly independentReview?: ChangeFacts['independentReview'];
  readonly assertVerifiedReviewerLive?: () => void;
}

export interface IsolatedExecutionRequest {
  readonly bindingRefId: string;
  readonly bindingRevision: string;
  readonly operation: BrokerOperation;
  readonly grantId?: string;
  readonly context?: IsolatedExecutionGrantContext;
  readonly request: Request;
}

export interface IsolatedExecutionResponse {
  readonly status: number;
  readonly redirected: boolean;
  json(): Promise<unknown>;
}

/**
 * Narrow internal executor living inside the isolated credential boundary.
 * Receives ONLY an opaque bindingRefId + allowlisted request; never returns
 * secrets, PEMs, raw tokens, or authorization headers.
 */
export interface IsolatedCredentialExecutor {
  execute(input: IsolatedExecutionRequest): Promise<IsolatedExecutionResponse>;
}

export interface BrokerAuditEvent {
  readonly timestampMs: number;
  readonly brokerEpochId: string;
  readonly action:
    | 'resolve'
    | 'read'
    | 'authorize'
    | 'write_dispatch'
    | 'write_confirmed'
    | 'write_rejected'
    | 'write_uncertain'
    | 'high_risk_check'
    | 'revoke';
  readonly outcome: 'allowed' | 'denied' | 'uncertain';
  readonly reasonCode: string;
  readonly sessionId?: string;
  readonly projectId?: string;
  readonly taskId?: string;
  readonly provider?: ChangeRef['provider'];
  readonly repository?: string;
  readonly number?: number;
  readonly operation?: BrokerOperation;
  readonly principalKind?: PrincipalKind;
  readonly executorProfileId?: string;
  readonly bindingRefId?: string;
  readonly grantId?: string;
}

export interface AuditSink {
  record(event: BrokerAuditEvent): void;
}

export interface HighRiskCheckRequest {
  readonly sessionId: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly operation: HighRiskOperation;
}

export interface BrokerCoreOptions {
  readonly isolationGuard?: IsolationGuard;
  readonly callerVerifier: CallerAttestationVerifier;
  readonly stateProvider: LiveBrokerStateProvider;
  readonly executor: IsolatedCredentialExecutor;
  readonly grantJournal: import('./grant-store.js').GrantJournal;
  readonly auditSink?: AuditSink;
  readonly brokerEpochId?: string;
  readonly grantTtlMs?: number;
  readonly pollMs?: number;
  readonly writeTimeoutMs?: number;
  readonly now?: () => number;
}
