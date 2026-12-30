import type {
  AddTaskMemberInput,
  AgentAvailability,
  AgentGroup,
  AgentOperationGrantView,
  AgentProfile,
  AgentRoleModelsResponse,
  AgentSession,
  ApproveMergeMrInput,
  AssignTaskProjectInput,
  AssistantConfig,
  AssistantDispatch,
  AssistantDispatchInput,
  AssistantConversation,
  AssistantState,
  ApproveChangeInput,
  ChangeApproval,
  TrackChangeInput,
  AssistantReport,
  ResolveAssistantReportInput,
  BindProjectInput,
  ChannelMessage,
  CloneProjectInput,
  CreateAgentGrantInput,
  CreateAgentGrantResponse,
  CreateAgentGroupInput,
  CreateAgentProfileInput,
  CreateAssistantTopicInput,
  CreateDraftMrInput,
  CreateTaskInput,
  CreateWorktreeInput,
  ExecuteOperationInput,
  ExecuteOperationResponse,
  FileContentResponse,
  FileTreeNode,
  GitLabProviderConfigView,
  LegacyDemoCleanupResult,
  LegacyDemoDataSummary,
  LocalBootstrapExchangeInput,
  LocalBootstrapExchangeResponse,
  OperationApprovalStatus,
  OperationApprovalTicket,
  OperationAuditRecord,
  OperationDefinition,
  PostReviewCommentInput,
  Project,
  QuestEvent,
  ReconcileDeliveryInput,
  RenameProjectInput,
  ReopenAssistantSessionInput,
  ReopenSessionInput,
  ResolveApprovalInput,
  ResolveOperationApprovalInput,
  RevokeOperationApprovalInput,
  SaveGitLabConfigInput,
  SendAssistantMessageInput,
  SendMessageInput,
  SetupAssistantInput,
  Snapshot,
  SpawnTaskInput,
  StartConsensusInput,
  Task,
  TaskLink,
  TaskListFilterInput,
  TaskWorktreeInfo,
  UpdateAgentGroupInput,
  UpdateAgentProfileInput,
  UpdateAssistantConversationInput,
  UpdateAssistantProfileInput,
  UpdateAssistantSessionConfigInput,
  UpdateProjectMergePolicyInput,
  UpdateSessionConfigInput,
  UpdateTaskCollaborationInput,
  UpdateTaskStatusInput,
  UpdateTaskStepsInput,
  WorkItemRef,
} from '@quest/protocol';

export type ConnectionState = 'disconnected' | 'connecting' | 'connected';

export interface QuestClientOptions {
  baseUrl: string;
  wsUrl?: string;
  token: string;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
}

export interface EventListener {
  (event: QuestEvent): void;
}

export interface ConnectionListener {
  (state: ConnectionState): void;
}

export interface UnauthorizedListener {
  (reason: string): void;
}

function makeClientMsgId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export class QuestApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * DOM-free Quest API & Event Stream client.
 * Shared across Web/PWA and future mobile or relay transports (ADR 0004).
 */
export class QuestClient {
  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: typeof WebSocket;

  private ws: WebSocket | null = null;
  private lastSeq = 0;
  private closedByUser = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectionState: ConnectionState = 'disconnected';

  private readonly eventListeners = new Set<EventListener>();
  private readonly stateListeners = new Set<ConnectionListener>();
  private readonly unauthorizedListeners = new Set<UnauthorizedListener>();

  constructor(opts: QuestClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.wsUrl = (opts.wsUrl ?? this.baseUrl.replace(/^http/, 'ws') + '/ws').replace(/\/+$/, '');
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.WebSocketImpl = opts.WebSocketImpl ?? globalThis.WebSocket;
  }

  getLastSeq(): number {
    return this.lastSeq;
  }

  getConnectionState(): ConnectionState {
    return this.connectionState;
  }

  onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onConnectionState(listener: ConnectionListener): () => void {
    this.stateListeners.add(listener);
    listener(this.connectionState);
    return () => this.stateListeners.delete(listener);
  }

  onUnauthorized(listener: UnauthorizedListener): () => void {
    this.unauthorizedListeners.add(listener);
    return () => this.unauthorizedListeners.delete(listener);
  }

  async getSnapshot(): Promise<Snapshot> {
    const snap = await this.request<Snapshot>('GET', '/api/snapshot');
    if (snap.seq > this.lastSeq) this.lastSeq = snap.seq;
    return snap;
  }

  async getRoleModels(
    roleId: string,
    refresh = false,
    taskId?: string,
  ): Promise<AgentRoleModelsResponse> {
    const params = new URLSearchParams();
    if (refresh) params.set('refresh', '1');
    if (taskId?.trim()) params.set('taskId', taskId.trim());
    const qs = params.toString();
    return this.request<AgentRoleModelsResponse>(
      'GET',
      `/api/roles/${encodeURIComponent(roleId)}/models${qs ? `?${qs}` : ''}`,
    );
  }

  async listProfiles(): Promise<AgentProfile[]> {
    const res = await this.executeOperation<AgentProfile[]>({
      operationId: 'profile.list',
    });
    return res.result ?? [];
  }

  async createProfile(
    input: CreateAgentProfileInput & { idempotencyKey?: string },
  ): Promise<AgentProfile> {
    const res = await this.executeOperation<AgentProfile>({
      operationId: 'profile.create',
      params: { name: input.name, runtimeKind: input.runtimeKind },
      idempotencyKey: input.idempotencyKey ?? makeClientMsgId(),
    });
    return res.result!;
  }

  async updateProfile(
    profileId: string,
    input: UpdateAgentProfileInput & { idempotencyKey?: string },
  ): Promise<AgentProfile> {
    const res = await this.executeOperation<AgentProfile>({
      operationId: 'profile.update',
      targetId: profileId,
      params: {
        name: input.name,
        runtimeKind: input.runtimeKind,
        expectedRevision: input.expectedRevision,
      },
      idempotencyKey: input.idempotencyKey ?? makeClientMsgId(),
    });
    return res.result!;
  }

  async getAgentAvailability(refresh = false): Promise<AgentAvailability[]> {
    const suffix = refresh ? '?refresh=1' : '';
    return this.request<AgentAvailability[]>('GET', `/api/agents/availability${suffix}`);
  }

  async recheckAgentAvailability(roleId?: string): Promise<AgentAvailability[]> {
    return this.request<AgentAvailability[]>(
      'POST',
      '/api/agents/availability/recheck',
      roleId ? { roleId } : {},
    );
  }

  async getLegacyDemoData(): Promise<LegacyDemoDataSummary> {
    return this.request<LegacyDemoDataSummary>('GET', '/api/maintenance/legacy-demo');
  }

  async cleanupLegacyDemoData(): Promise<LegacyDemoCleanupResult> {
    return this.request<LegacyDemoCleanupResult>('POST', '/api/maintenance/legacy-demo/cleanup', {
      confirm: true,
    });
  }

  async updateSessionConfig(taskId: string, input: UpdateSessionConfigInput): Promise<AgentSession> {
    return this.request<AgentSession>(
      'PATCH',
      `/api/tasks/${encodeURIComponent(taskId)}/session-config`,
      input,
    );
  }

  async addTaskMember(taskId: string, input: AddTaskMemberInput): Promise<{ task: Task; session: AgentSession }> {
    return this.request<{ task: Task; session: AgentSession }>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/members`,
      input,
    );
  }

  async reopenSession(
    taskId: string,
    roleId: string,
    input: ReopenSessionInput,
  ): Promise<AgentSession> {
    return this.request<AgentSession>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/sessions/${encodeURIComponent(roleId)}/reopen`,
      input,
    );
  }

  async retrySessionResume(taskId: string, roleId: string): Promise<AgentSession> {
    return this.request<AgentSession>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/sessions/${encodeURIComponent(roleId)}/retry-resume`,
    );
  }

  async listAgentGroups(): Promise<AgentGroup[]> {
    return this.request<AgentGroup[]>('GET', '/api/agent-groups');
  }

  async createAgentGroup(
    input: Omit<CreateAgentGroupInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<AgentGroup> {
    const payload: CreateAgentGroupInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<AgentGroup>('POST', '/api/agent-groups', payload);
  }

  async updateAgentGroup(groupId: string, input: UpdateAgentGroupInput): Promise<AgentGroup> {
    return this.request<AgentGroup>('PATCH', `/api/agent-groups/${encodeURIComponent(groupId)}`, input);
  }

  async deleteAgentGroup(groupId: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>('DELETE', `/api/agent-groups/${encodeURIComponent(groupId)}`);
  }

  async listProjects(): Promise<Project[]> {
    return this.request<Project[]>('GET', '/api/projects');
  }

  async getProject(projectId: string): Promise<Project> {
    return this.request<Project>('GET', `/api/projects/${encodeURIComponent(projectId)}`);
  }

  async bindProject(
    input: Omit<BindProjectInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<Project> {
    const payload: BindProjectInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<Project>('POST', '/api/projects', payload);
  }

  async cloneProject(
    input: Omit<CloneProjectInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<Project> {
    const payload: CloneProjectInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<Project>('POST', '/api/projects/clone', payload);
  }

  async renameProject(projectId: string, input: RenameProjectInput): Promise<Project> {
    return this.request<Project>('PATCH', `/api/projects/${encodeURIComponent(projectId)}`, input);
  }

  async updateProjectMergePolicy(
    projectId: string,
    input: UpdateProjectMergePolicyInput,
  ): Promise<Project> {
    return this.request<Project>(
      'PATCH',
      `/api/projects/${encodeURIComponent(projectId)}/merge-policy`,
      input,
    );
  }

  async removeProject(projectId: string, clientMsgId?: string): Promise<{ removed: boolean; projectId: string; detachedTaskIds: string[] }> {
    const key = clientMsgId ?? makeClientMsgId();
    return this.request<{ removed: boolean; projectId: string; detachedTaskIds: string[] }>(
      'DELETE',
      `/api/projects/${encodeURIComponent(projectId)}?clientMsgId=${encodeURIComponent(key)}`,
    );
  }

  async assignTaskProject(taskId: string, input: AssignTaskProjectInput): Promise<Task> {
    return this.request<Task>('PATCH', `/api/tasks/${encodeURIComponent(taskId)}/project`, input);
  }

  async listTasks(filters?: TaskListFilterInput): Promise<Task[]> {
    const params = new URLSearchParams();
    if (filters?.projectId) params.set('projectId', filters.projectId);
    if (filters?.status) params.set('status', filters.status);
    if (filters?.tag) params.set('tag', filters.tag);
    if (filters?.query) params.set('query', filters.query);
    const qs = params.toString();
    return this.request<Task[]>('GET', `/api/tasks${qs ? `?${qs}` : ''}`);
  }

  async createTask(input: Omit<CreateTaskInput, 'clientMsgId'> & { clientMsgId?: string }): Promise<Task> {
    const payload: CreateTaskInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<Task>('POST', '/api/tasks', payload);
  }

  async spawnDownstreamTask(
    fromTaskId: string,
    input: Omit<SpawnTaskInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<{ task: Task; link: TaskLink }> {
    const payload: SpawnTaskInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<{ task: Task; link: TaskLink }>(
      'POST',
      `/api/tasks/${encodeURIComponent(fromTaskId)}/spawn`,
      payload,
    );
  }

  async updateTaskStatus(taskId: string, input: UpdateTaskStatusInput): Promise<Task> {
    return this.request<Task>('PATCH', `/api/tasks/${encodeURIComponent(taskId)}/status`, input);
  }

  async updateTaskSteps(taskId: string, input: UpdateTaskStepsInput): Promise<Task> {
    return this.request<Task>('PATCH', `/api/tasks/${encodeURIComponent(taskId)}/steps`, input);
  }

  async updateTaskCollaboration(
    taskId: string,
    input: UpdateTaskCollaborationInput,
  ): Promise<Task> {
    return this.request<Task>(
      'PATCH',
      `/api/tasks/${encodeURIComponent(taskId)}/collaboration`,
      input,
    );
  }

  async getWorktree(taskId: string): Promise<TaskWorktreeInfo> {
    return this.request<TaskWorktreeInfo>(
      'GET',
      `/api/tasks/${encodeURIComponent(taskId)}/worktree`,
    );
  }

  async createWorktree(taskId: string, input: CreateWorktreeInput = {}): Promise<Task> {
    return this.request<Task>('POST', `/api/tasks/${encodeURIComponent(taskId)}/worktree`, input);
  }

  async archiveWorktree(taskId: string, clientMsgId?: string): Promise<Task> {
    const qs = clientMsgId ? `?clientMsgId=${encodeURIComponent(clientMsgId)}` : '';
    return this.request<Task>('DELETE', `/api/tasks/${encodeURIComponent(taskId)}/worktree${qs}`);
  }

  async getFileTree(taskId: string): Promise<{ root: string; tree: FileTreeNode[] }> {
    return this.request<{ root: string; tree: FileTreeNode[] }>(
      'GET',
      `/api/tasks/${encodeURIComponent(taskId)}/files`,
    );
  }

  async readFile(taskId: string, filePath: string): Promise<FileContentResponse> {
    return this.request<FileContentResponse>(
      'GET',
      `/api/tasks/${encodeURIComponent(taskId)}/file?path=${encodeURIComponent(filePath)}`,
    );
  }

  async getGitDiff(taskId: string): Promise<{ diff: string }> {
    return this.request<{ diff: string }>('GET', `/api/tasks/${encodeURIComponent(taskId)}/diff`);
  }

  async interrupt(taskId: string, roleId: string, turnId: string) {
    return this.request<{ accepted: boolean }>('POST', `/api/tasks/${encodeURIComponent(taskId)}/interrupt`, { roleId, turnId });
  }

  async sendMessage(
    taskId: string,
    input: Omit<SendMessageInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<ChannelMessage> {
    const payload: SendMessageInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<ChannelMessage>('POST', `/api/tasks/${encodeURIComponent(taskId)}/messages`, payload);
  }

  async reconcileDelivery(
    taskId: string,
    deliveryId: string,
    input: Omit<ReconcileDeliveryInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<ChannelMessage> {
    const payload: ReconcileDeliveryInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<ChannelMessage>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/deliveries/${encodeURIComponent(deliveryId)}/reconcile`,
      payload,
    );
  }

  async startConsensus(
    taskId: string,
    input: Omit<StartConsensusInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<ChannelMessage> {
    const payload: StartConsensusInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<ChannelMessage>('POST', `/api/tasks/${encodeURIComponent(taskId)}/consensus`, payload);
  }

  async resolveApproval(
    taskId: string,
    messageId: string,
    input: Omit<ResolveApprovalInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<ChannelMessage> {
    const payload: ResolveApprovalInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<ChannelMessage>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/approvals/${encodeURIComponent(messageId)}`,
      payload,
    );
  }

  async getGitLabConfig(): Promise<GitLabProviderConfigView> {
    return this.request<GitLabProviderConfigView>('GET', '/api/providers/gitlab/config');
  }

  async saveGitLabConfig(input: SaveGitLabConfigInput): Promise<GitLabProviderConfigView> {
    return this.request<GitLabProviderConfigView>('PUT', '/api/providers/gitlab/config', input);
  }

  async openDraftMr(
    taskId: string,
    input: Omit<CreateDraftMrInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<{ workItem: WorkItemRef }> {
    const payload: CreateDraftMrInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<{ workItem: WorkItemRef }>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/gitlab/draft-mr`,
      payload,
    );
  }

  async postReviewComment(
    taskId: string,
    input: Omit<PostReviewCommentInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<{ noteId: number }> {
    const payload: PostReviewCommentInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<{ noteId: number }>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/gitlab/review-comment`,
      payload,
    );
  }

  async approveAndMergeMr(
    taskId: string,
    input: Omit<ApproveMergeMrInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<{ merged: boolean; mrIid: string }> {
    const payload: ApproveMergeMrInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<{ merged: boolean; mrIid: string }>(
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/gitlab/approve-merge`,
      payload,
    );
  }

  static async exchangeLocalBootstrap(
    baseUrl: string,
    input: LocalBootstrapExchangeInput,
    fetchImpl?: typeof fetch,
  ): Promise<LocalBootstrapExchangeResponse> {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    const doFetch = fetchImpl ?? globalThis.fetch.bind(globalThis);
    const res = await doFetch(`${cleanBase}/api/local-bootstrap/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(`Quest bootstrap exchange failed (${res.status}): ${errText}`);
    }
    return (await res.json()) as LocalBootstrapExchangeResponse;
  }

  async listOperations(): Promise<OperationDefinition[]> {
    return this.request<OperationDefinition[]>('GET', '/api/operations');
  }

  async executeOperation<T = unknown>(
    input: ExecuteOperationInput,
  ): Promise<ExecuteOperationResponse<T>> {
    return this.request<ExecuteOperationResponse<T>>('POST', '/api/operations/execute', input);
  }

  async listOperationAudit(opts?: {
    operationId?: string;
    targetId?: string;
    limit?: number;
  }): Promise<OperationAuditRecord[]> {
    const params = new URLSearchParams();
    if (opts?.operationId) params.set('operationId', opts.operationId);
    if (opts?.targetId) params.set('targetId', opts.targetId);
    if (typeof opts?.limit === 'number') params.set('limit', String(Math.trunc(opts.limit)));
    const qs = params.toString();
    return this.request<OperationAuditRecord[]>(
      'GET',
      `/api/operations/audit${qs ? `?${qs}` : ''}`,
    );
  }

  async listOperationApprovals(status?: OperationApprovalStatus): Promise<OperationApprovalTicket[]> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return this.request<OperationApprovalTicket[]>('GET', `/api/operation-approvals${qs}`);
  }

  async resolveOperationApproval(
    approvalId: string,
    input: ResolveOperationApprovalInput,
  ): Promise<OperationApprovalTicket> {
    return this.request<OperationApprovalTicket>(
      'POST',
      `/api/operation-approvals/${encodeURIComponent(approvalId)}/resolve`,
      input,
    );
  }

  async revokeOperationApproval(
    approvalId: string,
    input: RevokeOperationApprovalInput = {},
  ): Promise<OperationApprovalTicket> {
    return this.request<OperationApprovalTicket>(
      'POST',
      `/api/operation-approvals/${encodeURIComponent(approvalId)}/revoke`,
      input,
    );
  }

  async listAgentGrants(): Promise<AgentOperationGrantView[]> {
    return this.request<AgentOperationGrantView[]>('GET', '/api/auth/grants');
  }

  async createAgentGrant(input: CreateAgentGrantInput): Promise<CreateAgentGrantResponse> {
    return this.request<CreateAgentGrantResponse>('POST', '/api/auth/grants', input);
  }

  async revokeAgentGrant(grantId: string): Promise<{ revoked: boolean }> {
    return this.request<{ revoked: boolean }>(
      'DELETE',
      `/api/auth/grants/${encodeURIComponent(grantId)}`,
    );
  }

  async revokeCurrentSession(): Promise<{ revoked: boolean }> {
    return this.request<{ revoked: boolean }>('POST', '/api/auth/sessions/revoke');
  }

  // ============================================================================
  // M3.6.2 Personal Assistant & Topic Conversations
  // ============================================================================

  async getAssistantState(): Promise<AssistantState> {
    return this.request<AssistantState>('GET', '/api/assistant');
  }

  async setupAssistant(
    input: SetupAssistantInput,
  ): Promise<{ config: AssistantConfig; conversation: AssistantConversation }> {
    const payload: SetupAssistantInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<{ config: AssistantConfig; conversation: AssistantConversation }>(
      'POST',
      '/api/assistant/setup',
      payload,
    );
  }

  async updateAssistantProfile(input: UpdateAssistantProfileInput): Promise<AssistantConfig> {
    return this.request<AssistantConfig>('PATCH', '/api/assistant/profile', input);
  }

  async createAssistantTopic(
    input: Omit<CreateAssistantTopicInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<AssistantConversation> {
    const payload: CreateAssistantTopicInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<AssistantConversation>('POST', '/api/assistant/conversations', payload);
  }

  async updateAssistantConversation(
    conversationId: string,
    input: UpdateAssistantConversationInput,
  ): Promise<AssistantConversation> {
    return this.request<AssistantConversation>(
      'PATCH',
      `/api/assistant/conversations/${encodeURIComponent(conversationId)}`,
      input,
    );
  }

  async archiveAssistantConversation(conversationId: string): Promise<AssistantConversation> {
    return this.request<AssistantConversation>(
      'POST',
      `/api/assistant/conversations/${encodeURIComponent(conversationId)}/archive`,
      {},
    );
  }

  async requestAssistantDispatch(conversationId: string, input: AssistantDispatchInput): Promise<AssistantDispatch> {
    return this.request<AssistantDispatch>(
      'POST',
      `/api/assistant/conversations/${encodeURIComponent(conversationId)}/dispatches`,
      input,
    );
  }

  async resumeAssistantDispatch(dispatchId: string): Promise<AssistantDispatch> {
    return this.request<AssistantDispatch>('POST', `/api/assistant/dispatches/${encodeURIComponent(dispatchId)}/resume`, {});
  }

  async trackChange(input: TrackChangeInput): Promise<ChangeApproval> {
    return this.request<ChangeApproval>('POST', '/api/assistant/changes', input);
  }

  async approveChange(id: string, input: ApproveChangeInput): Promise<ChangeApproval> {
    return this.request<ChangeApproval>('POST', `/api/assistant/changes/${encodeURIComponent(id)}/approve`, input);
  }

  async refreshChange(id: string): Promise<ChangeApproval> {
    return this.request<ChangeApproval>('POST', `/api/assistant/changes/${encodeURIComponent(id)}/refresh`, {});
  }

  async resolveAssistantReport(reportId: string, input: ResolveAssistantReportInput): Promise<AssistantReport> {
    return this.request<AssistantReport>(
      'POST', `/api/assistant/reports/${encodeURIComponent(reportId)}/resolve`, input,
    );
  }

  async sendAssistantMessage(
    conversationId: string,
    input: Omit<SendAssistantMessageInput, 'clientMsgId'> & { clientMsgId?: string },
  ): Promise<ChannelMessage> {
    const payload: SendAssistantMessageInput = {
      ...input,
      clientMsgId: input.clientMsgId ?? makeClientMsgId(),
    };
    return this.request<ChannelMessage>(
      'POST',
      `/api/assistant/conversations/${encodeURIComponent(conversationId)}/messages`,
      payload,
    );
  }

  async updateAssistantSessionConfig(
    conversationId: string,
    input: UpdateAssistantSessionConfigInput,
  ): Promise<AgentSession> {
    return this.request<AgentSession>(
      'PATCH',
      `/api/assistant/conversations/${encodeURIComponent(conversationId)}/session-config`,
      input,
    );
  }

  async interruptAssistant(conversationId: string, turnId: string): Promise<{ accepted: boolean }> {
    return this.request<{ accepted: boolean }>(
      'POST',
      `/api/assistant/conversations/${encodeURIComponent(conversationId)}/interrupt`,
      { turnId },
    );
  }

  async retryAssistantResume(conversationId: string): Promise<AgentSession> {
    return this.request<AgentSession>(
      'POST',
      `/api/assistant/conversations/${encodeURIComponent(conversationId)}/retry-resume`,
      {},
    );
  }

  async reopenAssistantSession(
    conversationId: string,
    input: ReopenAssistantSessionInput,
  ): Promise<AgentSession> {
    return this.request<AgentSession>(
      'POST',
      `/api/assistant/conversations/${encodeURIComponent(conversationId)}/reopen`,
      input,
    );
  }

  async getAssistantModels(refresh = false): Promise<AgentRoleModelsResponse> {
    const qs = refresh ? '?refresh=1' : '';
    return this.request<AgentRoleModelsResponse>('GET', `/api/assistant/models${qs}`);
  }

  connect(): void {
    this.closedByUser = false;
    this.openSocket();
  }

  disconnect(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.setState('disconnected');
  }

  private openSocket(): void {
    if (this.ws) return;
    this.setState('connecting');
    const sep = this.wsUrl.includes('?') ? '&' : '?';
    const url = `${this.wsUrl}${sep}token=${encodeURIComponent(this.token)}&afterSeq=${this.lastSeq}`;
    const ws = new this.WebSocketImpl(url);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.reconnectAttempt = 0;
      this.setState('connected');
    });

    ws.addEventListener('message', (ev) => {
      try {
        const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
        const event = JSON.parse(raw) as QuestEvent;
        if (typeof event.seq === 'number' && event.seq > this.lastSeq) {
          this.lastSeq = event.seq;
        }
        for (const listener of this.eventListeners) listener(event);
      } catch {
        // Ignore malformed frame
      }
    });

    ws.addEventListener('close', (ev) => {
      this.ws = null;
      const closeCode = typeof (ev as CloseEvent)?.code === 'number' ? (ev as CloseEvent).code : 0;
      const closeReason = typeof (ev as CloseEvent)?.reason === 'string' ? (ev as CloseEvent).reason : '';
      if (closeCode === 4001) {
        this.closedByUser = true;
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        this.setState('disconnected');
        this.notifyUnauthorized(closeReason || 'unauthorized');
        return;
      }
      this.setState('disconnected');
      if (!this.closedByUser) this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // close event handles reconnect
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = Math.min(1000 * 2 ** this.reconnectAttempt, 15000);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByUser) this.openSocket();
    }, delay);
  }

  private setState(next: ConnectionState): void {
    if (this.connectionState === next) return;
    this.connectionState = next;
    for (const listener of this.stateListeners) listener(next);
  }

  private notifyUnauthorized(reason: string): void {
    for (const listener of this.unauthorizedListeners) {
      listener(reason);
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      if (res.status === 401) {
        this.disconnect();
        this.notifyUnauthorized('unauthorized');
      }
      throw new QuestApiError(res.status, `Quest API ${method} ${path} failed (${res.status}): ${errText}`);
    }
    return (await res.json()) as T;
  }
}
