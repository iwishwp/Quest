export type TaskStatus = 'todo' | 'in_progress' | 'waiting_human' | 'done';

export type TaskLinkRelation = 'spawns' | 'blocks' | 'relates';

export type AgentRuntimeKind = 'codex' | 'acp' | 'pi-rpc' | 'mock';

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

export interface Task {
  id: string;
  code: string;
  tags: string[];
  title: string;
  description: string;
  status: TaskStatus;
  cwd?: string;
  participants: TaskParticipant[];
  workItem?: WorkItemRef;
  worktree?: WorktreeRef;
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

export interface ChannelMessageDelivery {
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
  hasPersonalPat: boolean;
  roleBots: GitLabRoleBotView[];
}

export interface SaveGitLabConfigInput {
  baseUrl: string;
  projectId: string;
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
  tasks: Task[];
  links: TaskLink[];
  roles: AgentRole[];
  agentGroups: AgentGroup[];
  sessions: AgentSession[];
  bridges: ChannelBridgeInfo[];
  gitlabConfig: GitLabProviderConfigView;
  messagesByTask: Record<string, ChannelMessage[]>;
}

export type QuestEventPayload =
  | { type: 'task.upserted'; task: Task }
  | { type: 'link.created'; link: TaskLink }
  | { type: 'agent_group.upserted'; group: AgentGroup }
  | { type: 'agent_group.deleted'; groupId: string }
  | { type: 'session.upserted'; session: AgentSession }
  | { type: 'message.appended'; message: ChannelMessage }
  | { type: 'message.updated'; message: ChannelMessage }
  | { type: 'message.delta'; taskId: string; messageId: string; delta: string; roleId?: string; authorName?: string }
  | { type: 'approval.updated'; taskId: string; messageId: string; approval: ApprovalRequest }
  | { type: 'snapshot'; snapshot: Snapshot }
  | { type: 'heartbeat' };

export type QuestEvent = QuestEventPayload & {
  seq: number;
  ts: number;
};

export interface CreateTaskInput {
  clientMsgId: string;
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
  repoPath?: string;
  branch?: string;
  baseRef?: string;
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
