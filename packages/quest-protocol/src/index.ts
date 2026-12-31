export type TaskStatus = 'todo' | 'in_progress' | 'waiting_human' | 'done';

export type TaskLinkRelation = 'spawns' | 'blocks' | 'relates';

export type AgentRuntimeKind = 'codex' | 'acp' | 'pi-rpc' | 'mock';

export type AgentProfileRuntimeKind = 'codex' | 'acp' | 'pi-rpc';

export interface AgentProfile {
  id: string;
  name: string;
  runtimeKind: AgentProfileRuntimeKind;
  revision: number;
}

export interface CreateAgentProfileInput {
  name: string;
  runtimeKind: AgentProfileRuntimeKind;
}

export interface UpdateAgentProfileInput {
  name: string;
  runtimeKind: AgentProfileRuntimeKind;
  expectedRevision: number;
}

export type AgentSessionStatus = 'idle' | 'working' | 'blocked' | 'done' | 'error';

export type TrustTier = 'read' | 'write' | 'external';

export interface ProviderBotIdentity {
  providerId: string;
  displayName: string;
  gitName: string;
  gitEmail: string;
}

export interface AgentRole {
  id: string;
  name: string;
  runtimeKind: AgentRuntimeKind;
  command: string;
  args: string[];
  modelVendor?: string;
  systemPrompt?: string;
  providerBot?: ProviderBotIdentity;
}

export interface AgentGroupMember {
  roleId: string;
  model?: string;
  reasoningEffort?: string;
  responsibility?: string;
}

export interface AgentGroup {
  id: string;
  name: string;
  description?: string;
  members: AgentGroupMember[];
  createdAt: number;
  updatedAt: number;
}

export interface TaskParticipant {
  type: 'human' | 'agent_role';
  id: string;
  name: string;
  badge?: string;
  responsibility?: string;
}

export interface TaskLink {
  id: string;
  fromTaskId: string;
  toTaskId: string;
  relation: TaskLinkRelation;
  createdAt: number;
}

export interface AgentReasoningEffortOption {
  id: string;
  label: string;
  description?: string;
}

export interface AgentModelOption {
  id: string;
  displayName: string;
  description?: string;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: AgentReasoningEffortOption[];
}

export interface AgentRoleModelsResponse {
  roleId: string;
  runtimeKind: AgentRuntimeKind;
  supported: boolean;
  models: AgentModelOption[];
  defaultModelId?: string;
  defaultReasoningEffort?: string;
}

export type AgentAvailabilityStatus = 'available' | 'unverified' | 'not_found' | 'unavailable';

export interface AgentAvailability {
  roleId: string;
  roleName: string;
  runtimeKind: AgentRuntimeKind;
  command: string;
  status: AgentAvailabilityStatus;
  reasonCode?: string;
  detail: string;
  resolvedPath?: string;
  version?: string;
  checkedAt: number;
}

export interface LegacyDemoTaskItem {
  taskId: string;
  code: string;
  title: string;
  reason?: string;
}

export interface LegacyDemoDataSummary {
  hasLegacyDemoData: boolean;
  removableTasks: LegacyDemoTaskItem[];
  retainedTasks: LegacyDemoTaskItem[];
  removableDemoRole: boolean;
  demoRolePresent: boolean;
  demoRoleRetainedReason?: string;
}

export interface LegacyDemoCleanupResult {
  removedTaskIds: string[];
  removedLinkIds: string[];
  removedSessionIds: string[];
  removedMessageIds: string[];
  removedDemoRole: boolean;
  retainedTasks: LegacyDemoTaskItem[];
  demoRoleRetainedReason?: string;
}

export interface AgentSession {
  id: string;
  taskId: string;
  roleId: string;
  roleName: string;
  runtimeKind: AgentRuntimeKind;
  model?: string;
  reasoningEffort?: string;
  responsibility?: string;
  activeTurnId?: string;
  externalSessionId?: string;
  recoveryError?: string;
  contextInitialized?: boolean;
  lastTaskContextHash?: string;
  status: AgentSessionStatus;
  statusDetail?: string;
  updatedAt: number;
}

export interface WorkItemRef {
  providerId: string;
  kind: 'issue' | 'mr' | 'pr';
  externalId: string;
  number: string;
  title: string;
  url?: string;
}

export interface WorktreeRef {
  instanceId?: string;
  path: string;
  branch: string;
  repoPath: string;
  archived: boolean;
}

export interface TaskStep {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'blocked';
  ownerRoleId?: string;
  collaboratorRoleIds?: string[];
  updatedAt: number;
}

export interface TaskCollaborationConfig {
  autoHandoffEnabled: boolean;
  maxAutoHandoffs: number;
  autoHandoffCount: number;
  paused: boolean;
  pauseSource?: 'user' | 'quota';
  pauseReason?: string;
}

export interface Artifact {
  id: string;
  taskId: string;
  toolViewKey?: string;
  kind: 'markdown' | 'diff' | 'tool-result' | 'file';
  label: string;
  path?: string;
  url?: string;
  payload?: unknown;
  createdAt: number;
}

export type GitHubMergeIdentityMode = 'human' | 'agent_profile';

export interface ProjectGitHubMergePolicy {
  mode: GitHubMergeIdentityMode;
  executorProfileId?: string;
}

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  isGitRepo: boolean;
  remoteUrl?: string;
  githubMergePolicy?: ProjectGitHubMergePolicy;
  /** Monotonic revision incremented only on substantive githubMergePolicy changes. */
  githubMergePolicyRevision?: number;
  createdAt: number;
  updatedAt: number;
}

export interface Task {
  id: string;
  code: string;
  projectId?: string;
  tags: string[];
  title: string;
  description: string;
  status: TaskStatus;
  cwd?: string;
  participants: TaskParticipant[];
  memberProfiles?: AgentProfile[];
  workItem?: WorkItemRef;
  worktree?: WorktreeRef;
  worktreeRequired?: boolean;
  worktreeError?: string;
  steps: TaskStep[];
  artifacts: Artifact[];
  collaboration?: TaskCollaborationConfig;
  createdAt: number;
  updatedAt: number;
}

export interface ApprovalRequest {
  id: string;
  title: string;
  description: string;
  trustTier: TrustTier;
  status: 'pending' | 'approved' | 'rejected';
  resolvedAt?: number;
  note?: string;
}

export interface ConsensusRound {
  round: number;
  roleId: string;
  roleName: string;
  modelVendor: string;
  verdict: 'approve' | 'revise';
  summary: string;
  createdAt: number;
}

export interface ConsensusRecord {
  id: string;
  topic: string;
  status: 'running' | 'reached' | 'escalated';
  participants: Array<{ roleId: string; roleName: string; modelVendor: string }>;
  rounds: ConsensusRound[];
  conclusion?: string;
  createdAt: number;
}

export type ChannelMessageKind = 'user' | 'agent' | 'process' | 'approval' | 'consensus' | 'system';

export type ChannelDeliveryStatus =
  | 'recorded'
  | 'queued'
  | 'delivering'
  | 'delivered'
  | 'failed'
  | 'pending_reconcile';

export type ChannelDeliveryMode = 'auto' | 'steer' | 'queue';

export type ChannelDeliveryMethod = 'turn' | 'steer';

export interface ChannelMessageQuote {
  messageId: string;
  authorId: string;
  authorName: string;
  kind: ChannelMessageKind;
  excerpt: string;
  createdAt: number;
}

export type DispatchReconciliation = 'confirm_delivered' | 'cancel';

export interface ChannelMessageDelivery {
  reconciliation?: DispatchReconciliation;
  id: string;
  messageId: string;
  taskId: string;
  roleId: string;
  roleName: string;
  origin?: 'human' | 'auto_handoff' | 'manual_trigger';
  status: ChannelDeliveryStatus;
  requestedMode?: ChannelDeliveryMode;
  deliveryMethod?: ChannelDeliveryMethod;
  statusDetail?: string;
  responseMessageId?: string;
  turnId?: string;
  createdAt: number;
  updatedAt: number;
  deliveredAt?: number;
}

export interface ChannelMessage {
  id: string;
  taskId: string;
  channelId: string;
  clientMsgId?: string;
  authorId: string;
  authorName: string;
  authorRole?: string;
  kind: ChannelMessageKind;
  content: string;
  targetRoleIds?: string[];
  quotes?: ChannelMessageQuote[];
  deliveryMode?: ChannelDeliveryMode;
  deliveries?: ChannelMessageDelivery[];
  processSummary?: string;
  approval?: ApprovalRequest;
  consensus?: ConsensusRecord;
  createdAt: number;
}

export interface ChannelBridgeInfo {
  id: string;
  name: string;
  kind: 'runtime' | 'feishu' | 'slack';
  enabled: boolean;
  status: 'connected' | 'disconnected' | 'unconfigured';
  detail?: string;
}

export interface GitLabRoleBotView {
  roleId: string;
  roleName: string;
  displayName: string;
  gitName: string;
  gitEmail: string;
  configured: boolean;
}

export interface GitLabProviderConfigView {
  baseUrl: string;
  projectId: string;
  /** Read-only legacy compatibility indicator for pre-existing local personal PAT entries. */
  hasPersonalPat: boolean;
  roleBots: GitLabRoleBotView[];
}

export interface SaveGitLabConfigInput {
  baseUrl: string;
  projectId: string;
  /** @deprecated Retired: daemon rejects non-empty personal PAT writes; kept optional for legacy client compatibility. */
  personalPat?: string;
  roleBotTokens?: Record<string, string>;
}

export interface FileTreeNode {
  name: string;
  path: string;
  kind: 'file' | 'dir';
  gitStatus?: 'M' | 'A' | 'D' | '?';
  children?: FileTreeNode[];
}

export interface FileContentResponse {
  path: string;
  content: string;
  isMarkdown: boolean;
  diff?: string;
}

export interface Snapshot {
  seq: number;
  daemonVersion: string;
  projects: Project[];
  tasks: Task[];
  links: TaskLink[];
  roles: AgentRole[];
  profiles?: AgentProfile[];
  agentAvailability: AgentAvailability[];
  legacyDemoData?: LegacyDemoDataSummary;
  agentGroups: AgentGroup[];
  sessions: AgentSession[];
  bridges: ChannelBridgeInfo[];
  gitlabConfig: GitLabProviderConfigView;
  messagesByTask: Record<string, ChannelMessage[]>;
  operationApprovals?: OperationApprovalTicket[];
  assistant?: AssistantState;
}

export type QuestEventPayload =
  | { type: 'project.upserted'; project: Project }
  | { type: 'project.deleted'; projectId: string }
  | { type: 'task.upserted'; task: Task }
  | { type: 'link.created'; link: TaskLink }
  | { type: 'agent_group.upserted'; group: AgentGroup }
  | { type: 'agent_group.deleted'; groupId: string }
  | { type: 'profile.upserted'; profile: AgentProfile; role: AgentRole }
  | { type: 'agent_availability.updated'; availability: AgentAvailability[] }
  | { type: 'session.upserted'; session: AgentSession }
  | { type: 'message.appended'; message: ChannelMessage }
  | { type: 'message.updated'; message: ChannelMessage }
  | { type: 'message.delta'; taskId: string; messageId: string; delta: string; roleId?: string; authorName?: string }
  | { type: 'approval.updated'; taskId: string; messageId: string; approval: ApprovalRequest }
  | { type: 'operation_approval.updated'; approval: OperationApprovalTicket }
  | { type: 'assistant.change_approval_upserted'; change: ChangeApproval }
  | { type: 'assistant.report_upserted'; report: AssistantReport }
  | { type: 'assistant.dispatch_upserted'; dispatch: AssistantDispatch }
  | { type: 'assistant.config_updated'; config: AssistantConfig }
  | { type: 'assistant.conversation_upserted'; conversation: AssistantConversation }
  | { type: 'assistant.session_upserted'; session: AgentSession }
  | { type: 'assistant.message_appended'; message: ChannelMessage }
  | { type: 'assistant.message_updated'; message: ChannelMessage }
  | {
      type: 'assistant.message_delta';
      conversationId: string;
      messageId: string;
      delta: string;
      roleId?: string;
      authorName?: string;
    }
  | { type: 'snapshot'; snapshot: Snapshot }
  | { type: 'heartbeat' };

export type QuestEvent = QuestEventPayload & {
  seq: number;
  ts: number;
};

export interface BindProjectInput {
  clientMsgId: string;
  rootPath: string;
  name?: string;
  githubMergePolicy?: ProjectGitHubMergePolicy;
}

export interface CloneProjectInput {
  clientMsgId: string;
  remoteUrl: string;
  targetPath: string;
  name?: string;
  githubMergePolicy?: ProjectGitHubMergePolicy;
}

export interface RenameProjectInput {
  name: string;
}

export interface UpdateProjectMergePolicyInput {
  githubMergePolicy: ProjectGitHubMergePolicy;
}

export interface AssignTaskProjectInput {
  projectId: string | null;
}

export interface CreateTaskInput {
  clientMsgId: string;
  projectId?: string;
  tags?: string[];
  title: string;
  description: string;
  roleId?: string;
  model?: string;
  reasoningEffort?: string;
  agentGroupId?: string;
  members?: AgentGroupMember[];
  cwd?: string;
  participants?: TaskParticipant[];
}

export interface SpawnTaskInput {
  clientMsgId: string;
  projectId?: string | null;
  tags?: string[];
  title: string;
  description?: string;
  roleId?: string;
  model?: string;
  reasoningEffort?: string;
  agentGroupId?: string;
  members?: AgentGroupMember[];
  relation?: TaskLinkRelation;
  createWorktree?: boolean;
}

export interface CreateAgentGroupInput {
  clientMsgId: string;
  name: string;
  description?: string;
  members: AgentGroupMember[];
}

export interface UpdateAgentGroupInput {
  name?: string;
  description?: string;
  members?: AgentGroupMember[];
}

export interface AddTaskMemberInput {
  roleId: string;
  model?: string;
  reasoningEffort?: string;
  responsibility?: string;
}

export interface CreateWorktreeInput {
  clientMsgId?: string;
  repoPath?: string;
  branch?: string;
  baseRef?: string;
}

export interface TaskListFilterInput {
  projectId?: string;
  status?: TaskStatus;
  tag?: string;
  query?: string;
}

export interface TaskWorktreeInfo {
  taskId: string;
  code: string;
  projectId?: string;
  baseCwd: string;
  effectiveCwd: string;
  isGitRepo: boolean;
  worktree: WorktreeRef | null;
  worktreeRequired: boolean;
  worktreeError?: string;
  hasSetupScript: boolean;
  dirty?: boolean;
  dirtyFiles?: string[];
  ignoredCount?: number;
}

export interface SendMessageInput {
  clientMsgId: string;
  content: string;
  targetRoleId?: string;
  targetRoleIds?: string[];
  quoteMessageIds?: string[];
  deliveryMode?: ChannelDeliveryMode;
  model?: string;
  reasoningEffort?: string;
  steerTurnId?: string;
}

export type ReconcileDeliveryAction = 'retry' | 'confirm_delivered' | 'cancel' | 'trigger';

export interface ReconcileDeliveryInput {
  clientMsgId: string;
  action: ReconcileDeliveryAction;
  note?: string;
}

export interface UpdateSessionConfigInput {
  roleId: string;
  model?: string;
  reasoningEffort?: string;
  responsibility?: string;
}

export interface ReopenSessionInput {
  expectedExternalSessionId: string;
}

export interface ResolveApprovalInput {
  clientMsgId: string;
  approved: boolean;
  note?: string;
}

export interface StartConsensusInput {
  clientMsgId: string;
  topic: string;
  roleIds: string[];
  maxRounds?: number;
}

export interface CreateDraftMrInput {
  clientMsgId: string;
  roleId: string;
  sourceBranch: string;
  targetBranch?: string;
  title?: string;
  description?: string;
}

export interface PostReviewCommentInput {
  clientMsgId: string;
  roleId: string;
  mrIid: string;
  body: string;
}

export interface ApproveMergeMrInput {
  clientMsgId: string;
  mrIid: string;
}

export interface UpdateTaskStatusInput {
  status: TaskStatus;
}

export interface TaskStepPatchItem {
  id?: string;
  title: string;
  status?: TaskStep['status'];
  ownerRoleId?: string | null;
  collaboratorRoleIds?: string[];
}

export interface UpdateTaskStepsInput {
  steps: TaskStepPatchItem[];
}

export interface UpdateTaskCollaborationInput {
  autoHandoffEnabled?: boolean;
  maxAutoHandoffs?: number;
  paused?: boolean;
  pauseReason?: string;
  resetCount?: boolean;
}

export interface ChannelToolStepOwnerInfo {
  stepId: string;
  title: string;
  status: TaskStep['status'];
  owner: { roleId: string; name: string; responsibility?: string } | null;
  collaborators: Array<{ roleId: string; name: string; responsibility?: string }>;
  needsHumanHandling: boolean;
  guidance?: string;
}

export interface ChannelToolContextResponse {
  task: {
    id: string;
    code: string;
    title: string;
    description: string;
    status: TaskStatus;
  };
  caller: {
    roleId: string;
    roleName: string;
    responsibility?: string;
  };
  members: Array<{
    roleId: string;
    name: string;
    runtimeKind: AgentRuntimeKind;
    responsibility?: string;
    status: AgentSessionStatus;
  }>;
  steps: ChannelToolStepOwnerInfo[];
  collaboration: TaskCollaborationConfig;
  artifacts: Array<{
    id: string;
    kind: Artifact['kind'];
    label: string;
    path?: string;
    url?: string;
  }>;
}

export interface ChannelToolReadMessagesResponse {
  taskId: string;
  messages: Array<{
    id: string;
    authorId: string;
    authorName: string;
    kind: ChannelMessageKind;
    content: string;
    targetRoleIds?: string[];
    quotes?: ChannelMessageQuote[];
    deliveries?: Array<{
      id: string;
      roleId: string;
      roleName: string;
      status: ChannelDeliveryStatus;
      statusDetail?: string;
    }>;
    createdAt: number;
  }>;
  hasMore: boolean;
}

export interface ChannelToolSendMessageInput {
  reportKind?: 'progress' | 'decision' | 'acceptance';
  content: string;
  targetRoleIds?: string[];
  quoteMessageIds?: string[];
  idempotencyKey: string;
}

export type ChannelToolHandoffReason =
  | 'record_only'
  | 'queued'
  | 'auto_handoff_disabled'
  | 'auto_handoff_paused'
  | 'auto_handoff_quota_exceeded'
  | 'partial_quota_exceeded';

export interface ChannelToolSendMessageResponse {
  messageId: string;
  taskId: string;
  senderRoleId: string;
  deliveries: ChannelMessageDelivery[];
  autoWakeTriggered: boolean;
  remainingAutoHandoffs: number;
  reason: ChannelToolHandoffReason;
  notice?: string;
  deduplicated?: boolean;
}

// ============================================================================
// M3.5.0 Unified Operations, Trusted Caller Identity, Approval & Redacted Audit
// ============================================================================

export type OperationScopeKind = 'quest' | 'project' | 'task';

export type OperationDecision = 'allow' | 'require_approval' | 'deny';

export type CallerKind = 'human' | 'agent_session' | 'external_agent';

export type CallerEntry = 'web' | 'mcp' | 'agent_adapter' | 'agent_api' | 'system';

export type IsolationBoundary =
  | 'controlled_tool'
  | 'same_os_user_unisolated'
  | 'isolated_runtime';

export type OperationId =
  | 'project.list'
  | 'project.read'
  | 'project.bind'
  | 'project.clone'
  | 'project.rename'
  | 'project.update_merge_policy'
  | 'project.remove'
  | 'task.list'
  | 'task.read_context'
  | 'task.read_steps'
  | 'task.read_messages'
  | 'task.send_message'
  | 'task.update_status'
  | 'task.update_steps'
  | 'task.assign_project'
  | 'task.create'
  | 'task.resolve_approval'
  | 'worktree.read'
  | 'worktree.create'
  | 'worktree.archive'
  | 'agent.list_availability'
  | 'agent.recheck_availability'
  | 'profile.list'
  | 'profile.create'
  | 'profile.update'
  | 'maintenance.cleanup_legacy_demo'
  | 'provider.gitlab.save_config'
  | 'auth.manage_grants';

export interface CallerScope {
  kind: OperationScopeKind;
  taskId?: string;
  projectId?: string;
}

export interface CallerIdentity {
  kind: CallerKind;
  principalId: string;
  displayName: string;
  entry: CallerEntry;
  grantId?: string;
  scope: CallerScope;
  allowedOperations?: OperationId[];
  isolationBoundary: IsolationBoundary;
}

export interface OperationDefinition {
  id: OperationId;
  description: string;
  scopeKind: OperationScopeKind;
  mutatesState: boolean;
  requiresIdempotency: boolean;
  humanOnly?: boolean;
  requiresIsolatedManagementBoundary?: boolean;
  agentPolicy: 'allow_if_granted' | 'require_approval' | 'deny';
  entries: {
    human: string;
    agent?: string;
  };
  sensitiveFields?: string[];
}

export type OperationAuditOutcome =
  | 'succeeded'
  | 'deduplicated'
  | 'pending_approval'
  | 'denied'
  | 'failed';

export interface OperationAuditRecord {
  id: string;
  ts: number;
  operationId: OperationId;
  actorKind: CallerKind;
  actorId: string;
  entry: CallerEntry;
  scopeKind: OperationScopeKind;
  targetId?: string;
  decision: OperationDecision;
  outcome: OperationAuditOutcome;
  reasonCode?: string;
  approvalId?: string;
  idempotencyKey?: string;
  paramsSummary?: Record<string, unknown>;
}

export type OperationApprovalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'revoked'
  | 'expired'
  | 'executing'
  | 'succeeded'
  | 'interrupted'
  | 'consumed'
  | 'failed';

export interface OperationApprovalTicket {
  id: string;
  operationId: OperationId;
  requesterKind: CallerKind;
  requesterId: string;
  requesterName: string;
  scopeKind: OperationScopeKind;
  targetId?: string;
  paramsFingerprint: string;
  paramsSummary?: Record<string, unknown>;
  status: OperationApprovalStatus;
  createdAt: number;
  resolvedAt?: number;
  resolvedBy?: string;
  expiresAt?: number;
  revokedAt?: number;
  revokedBy?: string;
  expiredAt?: number;
  note?: string;
}

export interface AgentOperationGrantView {
  id: string;
  label: string;
  scopeKind: OperationScopeKind;
  projectId?: string;
  taskId?: string;
  allowedOperations: OperationId[];
  isolationBoundary: IsolationBoundary;
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
}

export interface CreateAgentGrantInput {
  label: string;
  scopeKind: 'quest' | 'project' | 'task';
  projectId?: string;
  taskId?: string;
  allowedOperations: OperationId[];
  expiresAt?: number;
  isolationBoundary?: 'controlled_tool' | 'same_os_user_unisolated';
}

export interface CreateAgentGrantResponse {
  grant: AgentOperationGrantView;
  token: string;
}

export interface ExecuteOperationInput {
  operationId: OperationId;
  targetId?: string;
  params?: Record<string, unknown>;
  idempotencyKey?: string;
  approvalId?: string;
}

export interface ExecuteOperationResponse<T = unknown> {
  operationId: OperationId;
  decision: OperationDecision;
  outcome: OperationAuditOutcome;
  result?: T;
  deduplicated?: boolean;
  approval?: OperationApprovalTicket;
  auditId: string;
}

export interface ResolveOperationApprovalInput {
  approved: boolean;
  note?: string;
}

export interface RevokeOperationApprovalInput {
  note?: string;
}

export interface LocalBootstrapExchangeInput {
  code: string;
  label?: string;
}

export interface LocalBootstrapExchangeResponse {
  sessionId: string;
  token: string;
}

// ============================================================================
// M3.6.2 Personal Assistant & Topic Conversations
// ============================================================================

export type AssistantConversationKind = 'default' | 'topic';

export type AssistantConversationStatus = 'active' | 'archived';

export interface AssistantRuntimeCapability {
  runtimeKind: AgentProfileRuntimeKind;
  supported: boolean;
  enforcedRestrictions: string[];
  disabledReason?: string;
}

export interface AssistantConfig {
  profileId: string;
  profile: AgentProfile;
  configuredAt: number;
  updatedAt: number;
}

export interface AssistantConversation {
  id: string;
  kind: AssistantConversationKind;
  title: string;
  projectIds: string[];
  status: AssistantConversationStatus;
  archivedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export type DispatchWorkspaceMode = 'worktree' | 'shared';

export interface AssistantDispatchWorkspace {
  version: 2;
  mode: DispatchWorkspaceMode;
  targetPath: string;
  sourcePath: string;
  repoRoot?: string;
  branch?: string;
  baseRef?: string;
  baseCommit?: string;
  riskSummary: string;
}

export interface AssistantDispatchInput {
  clientMsgId: string;
  sourceMessageId: string;
  title: string;
  description: string;
  projectId: string;
  members: AgentGroupMember[];
  targetRoleId: string;
  workspaceMode?: DispatchWorkspaceMode;
}

export interface AssistantDispatch {
  /** Human decision on the initial delivery only, independent of task progress. */
  reconciliation?: DispatchReconciliation;
  id: string;
  conversationId: string;
  input: AssistantDispatchInput;
  /** Resolved workspace binding (v2). Absent on legacy v1 shared-directory dispatches. */
  workspace?: AssistantDispatchWorkspace;
  status: 'pending_approval' | 'dispatching' | 'dispatched' | 'failed' | 'rejected' | 'expired' | 'revoked' | 'interrupted';
  approvalId: string;
  taskId?: string;
  errorCode?: string;
  createdAt: number;
  updatedAt: number;
}

export interface AssistantReport {
  id: string;
  kind: 'progress' | 'approval' | 'decision' | 'acceptance';
  status: 'open' | 'resolved' | 'superseded';
  taskId?: string;
  conversationId?: string;
  sourceMessageId?: string;
  approvalId?: string;
  summary: string;
  createdAt: number;
  updatedAt: number;
  revision: number;
  resolution?: string;
}

export interface ResolveAssistantReportInput {
  clientMsgId: string;
  expectedRevision: number;
  action: 'decide' | 'accept' | 'request_changes';
  note?: string;
}

export interface ChangeRef {
  provider: 'github' | 'gitlab';
  repository: string;
  number: number;
}

export interface ChangeFacts extends ChangeRef {
  url: string;
  title: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  review: string;
  impact: string;
  checks: 'pending' | 'passed' | 'failed' | 'unknown';
  independentReview: 'passed' | 'failed' | 'unknown';
  approvedBy?: string;
  mergeable: boolean;
  merged?: { by: string; at: number; sha: string; url: string };
}

export type ChangeApprovalAction = 'approve_and_merge' | 'approve_only';

export interface ChangeApproval extends ChangeFacts {
  id: string;
  taskId: string;
  executorProfileId: string;
  executorName: string;
  mergeIdentityMode?: GitHubMergeIdentityMode;
  mergePolicyRevision?: number;
  mergeActorLabel?: string;
  status: 'pending' | 'confirming' | 'waiting_checks' | 'blocked' | 'merging' | 'merged' | 'stale';
  revision: number;
  reason?: string;
}

export interface TrackChangeInput {
  taskId: string;
  url: string;
  executorProfileId: string;
  clientMsgId: string;
}

export interface ApproveChangeInput {
  expectedRevision: number;
  expectedHeadSha: string;
  clientMsgId: string;
  action?: ChangeApprovalAction;
  expectedMergeIdentityMode?: GitHubMergeIdentityMode;
  expectedMergePolicyRevision?: number;
}

export interface AssistantState {
  changeApprovalEnabled?: boolean;
  changeApprovals?: ChangeApproval[];
  reports?: AssistantReport[];
  dispatches?: AssistantDispatch[];
  config: AssistantConfig | null;
  capabilities: AssistantRuntimeCapability[];
  conversations: AssistantConversation[];
  sessions: AgentSession[];
  messagesByConversation: Record<string, ChannelMessage[]>;
}

export interface SetupAssistantInput {
  clientMsgId?: string;
  name?: string;
  runtimeKind: AgentProfileRuntimeKind;
}

export interface UpdateAssistantProfileInput {
  name: string;
  runtimeKind: AgentProfileRuntimeKind;
  expectedRevision: number;
}

export interface CreateAssistantTopicInput {
  clientMsgId: string;
  title: string;
  projectIds?: string[];
}

export interface UpdateAssistantConversationInput {
  title?: string;
  projectIds?: string[];
}

export interface SendAssistantMessageInput {
  reportId?: string;
  clientMsgId: string;
  content: string;
  quoteMessageIds?: string[];
  model?: string;
  reasoningEffort?: string;
}

export interface UpdateAssistantSessionConfigInput {
  model?: string;
  reasoningEffort?: string;
}

export interface ReopenAssistantSessionInput {
  expectedExternalSessionId: string;
}
