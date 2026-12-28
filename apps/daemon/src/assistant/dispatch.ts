import fs from 'node:fs';
import type {
  AgentGroupMember, AgentRole, AssistantDispatch, AssistantDispatchInput, CallerIdentity,
  ChannelMessageDelivery, OperationApprovalTicket, QuestEvent, Task,
} from '@quest/protocol';
import { OperationError, type QuestOperationEngine } from '../operations/engine.js';
import { canonicalizeForHash, computeOperationFingerprint, hashSecret } from '../operations/registry.js';
import { canonicalPathKey } from '../projects.js';
import type { QuestStore } from '../store.js';
import { PERSONAL_ASSISTANT_PROFILE_ID } from './runtime-policy.js';

interface Dependencies {
  store: QuestStore;
  engine: QuestOperationEngine;
  broadcast(event: QuestEvent): void;
  now(): number;
  validateMembers(members: AgentGroupMember[]): { role: AgentRole }[];
  directoryBusy(path: string, exceptTaskId?: string): boolean;
  createTask(input: AssistantDispatchInput, emit: (event: QuestEvent) => void): Task;
  drain(taskId: string): void;
}

function reject(code: string, status = 409): never {
  throw new OperationError(status, code, code);
}

function validateInput(input: AssistantDispatchInput): void {
  const text = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim());
  const keys = ['clientMsgId', 'sourceMessageId', 'title', 'description', 'projectId', 'targetRoleId'];
  if (!input || Object.keys(input).some(k => !keys.includes(k) && k !== 'members') ||
      !keys.every(k => text(input[k as keyof AssistantDispatchInput])) ||
      !Array.isArray(input.members) || !input.members.length ||
      input.members.some(m => !m || !text(m.roleId) || m.roleId.trim() !== m.roleId ||
        m.roleId === PERSONAL_ASSISTANT_PROFILE_ID || Object.entries(m).some(([k, v]) =>
          !['roleId', 'model', 'reasoningEffort', 'responsibility'].includes(k) || typeof v !== 'string')) ||
      !input.members.some(m => m.roleId === input.targetRoleId)) {
    reject('invalid_dispatch_input', 400);
  }
}

// Only the authenticated human routes construct this operation. No token or grant is issued.
export class AssistantDispatchService {
  constructor(private readonly deps: Dependencies) {}

  private operation(id: string, conversationId: string, input: AssistantDispatchInput) {
    const { store } = this.deps;
    const config = store.getAssistantConfig();
    const conversation = store.getAssistantConversation(conversationId);
    if (!config || config.profileId !== PERSONAL_ASSISTANT_PROFILE_ID || !conversation) reject('assistant_not_found', 404);
    if (conversation.status !== 'active') reject('conversation_archived');
    const source = store.getAssistantMessage(conversationId, input.sourceMessageId);
    if (!source || !['user', 'agent'].includes(source.kind)) reject('invalid_source_message', 400);
    const project = store.getProject(input.projectId);
    if (!project) reject('project_not_found', 404);
    const roles = this.deps.validateMembers(input.members).map(m => m.role);
    let stats: fs.BigIntStats | undefined;
    try {
      stats = fs.statSync(project.rootPath, { bigint: true });
    } catch {
      reject('project_directory_unavailable');
    }
    if (!stats?.isDirectory()) reject('project_directory_unavailable');
    const binding = hashSecret(canonicalizeForHash({
      config, project, root: canonicalPathKey(project.rootPath), device: String(stats.dev), inode: String(stats.ino),
      roles, profiles: roles.map(role => store.getProfile(role.id)),
      source: hashSecret(source.content), conversationId, input,
    }));
    const caller: CallerIdentity = {
      kind: 'agent_session', principalId: `assistant:${config.profileId}:${conversationId}`,
      displayName: config.profile.name, entry: 'system', scope: { kind: 'project', projectId: project.id },
      allowedOperations: ['task.create'], isolationBoundary: 'controlled_tool',
    };
    return {
      caller, operationId: 'task.create' as const, targetId: project.id, idempotencyKey: id,
      params: {
        binding, conversationId, title: input.title, description: input.description,
        projectId: project.id, projectName: project.name, cwd: project.rootPath,
        members: input.members, targetRoleId: input.targetRoleId,
        recipient: roles.find(r => r.id === input.targetRoleId)!.name,
        impact: '在项目原目录创建任务并唤醒指定成员，成员可见任务内容，可能写入共享目录。',
      },
    };
  }

  async request(conversationId: string, input: AssistantDispatchInput): Promise<AssistantDispatch> {
    validateInput(input);
    const { store, engine, now } = this.deps;
    const id = `delegate-${hashSecret(input.clientMsgId)}`;
    const previous = store.getAssistantDispatch(id);
    if (previous) {
      if (previous.conversationId !== conversationId ||
          canonicalizeForHash(previous.input) !== canonicalizeForHash(input)) reject('idempotency_conflict');
      return previous;
    }
    const key = `assistant:${input.clientMsgId}`;
    if (store.getIdempotentEntry(key)) reject('idempotency_conflict');
    const operation = this.operation(id, conversationId, input);
    await engine.execute({
      ...operation,
      persistApproval: insert => {
        let ticket!: OperationApprovalTicket;
        store.commitAssistantDispatch(emit => {
          if (store.getIdempotentEntry(key)) reject('idempotency_conflict');
          ticket = insert();
          const ts = now();
          emit(store.saveAssistantDispatch({
            id, conversationId, input, approvalId: ticket.id,
            status: 'pending_approval', createdAt: ts, updatedAt: ts,
          }));
          store.saveIdempotent(key, { id }, operation.params.binding);
        }).forEach(this.deps.broadcast);
        return ticket;
      },
    });
    return store.getAssistantDispatch(id) ?? reject('dispatch_approval_required');
  }

  private save(dispatch: AssistantDispatch): AssistantDispatch {
    const { store, broadcast, now } = this.deps;
    const next = { ...dispatch, updatedAt: now() };
    store.commitAssistantDispatch(emit => emit(store.saveAssistantDispatch(next))).forEach(broadcast);
    return next;
  }

  private verify(dispatch: AssistantDispatch) {
    const op = this.operation(dispatch.id, dispatch.conversationId, dispatch.input);
    const ticket = this.deps.store.getOperationApproval(dispatch.approvalId);
    if (ticket?.paramsFingerprint !== computeOperationFingerprint({ ...op, actorId: op.caller.principalId })) {
      reject('dispatch_binding_changed');
    }
    if (this.deps.directoryBusy(op.params.cwd, dispatch.taskId)) reject('project_directory_busy');
    return op;
  }

  async resume(id: string, human: CallerIdentity): Promise<AssistantDispatch> {
    const { store, engine } = this.deps;
    engine.expireStaleApprovals();
    const dispatch = store.getAssistantDispatch(id);
    if (!dispatch) reject('dispatch_not_found', 404);
    if (dispatch.status !== 'pending_approval') return dispatch;
    const ticket = store.getOperationApproval(dispatch.approvalId);
    const auditDenial = (reasonCode: string) => engine.auditExternalExecution({
      caller: human, operationId: 'task.create', targetId: dispatch.input.projectId,
      decision: 'deny', outcome: 'denied', approvalId: dispatch.approvalId, idempotencyKey: id, reasonCode,
    });
    if (ticket?.status !== 'approved') {
      auditDenial('dispatch_approval_required');
      reject('dispatch_approval_required');
    }
    try {
      await engine.execute({ ...this.verify(dispatch), approvalId: ticket.id });
    } catch (err) {
      const latest = store.getAssistantDispatch(id)!;
      if (latest.status !== 'pending_approval') return latest;
      const errorCode = err instanceof OperationError ? err.code : 'dispatch_binding_changed';
      auditDenial(errorCode);
      if (errorCode === 'project_directory_busy') throw err;
      return this.save({ ...latest, status: 'failed', errorCode });
    }
    return store.getAssistantDispatch(id)!;
  }

  // Called synchronously by task.create after the engine atomically consumes the ticket.
  create(id: string): Task {
    const { store, now, createTask, broadcast, drain } = this.deps;
    const dispatch = store.getAssistantDispatch(id);
    if (!dispatch || dispatch.status !== 'pending_approval' ||
        store.getOperationApproval(dispatch.approvalId)?.status !== 'executing') reject('dispatch_not_claimed');
    this.verify(dispatch);
    const { input } = dispatch;
    let task!: Task;
    store.commitAssistantDispatch(emit => {
      task = createTask(input, emit);
      const ts = now();
      const messageId = `msg-${id}`;
      const role = store.getRole(input.targetRoleId)!;
      emit(store.appendMessageWithDeliveries({
        id: messageId, taskId: task.id, channelId: `ch-${task.id}`, authorId: 'human', authorName: '你',
        kind: 'user', content: input.description.trim(), createdAt: ts,
        targetRoleIds: [role.id], deliveryMode: 'queue',
        deliveries: [{
          id, messageId, taskId: task.id, roleId: role.id, roleName: role.name, origin: 'human',
          status: 'queued', requestedMode: 'queue', createdAt: ts, updatedAt: ts,
        }],
      }));
      task = { ...task, status: 'in_progress' };
      emit(store.upsertTask(task));
      emit(store.saveAssistantDispatch({ ...dispatch, status: 'dispatching', taskId: task.id, updatedAt: ts }));
    }).forEach(broadcast);
    drain(task.id);
    return task;
  }

  beforeTurn(delivery: ChannelMessageDelivery): void {
    if (!delivery.id.startsWith('delegate-')) return;
    const dispatch = this.deps.store.getAssistantDispatch(delivery.id);
    if (!dispatch || dispatch.status !== 'dispatching' || dispatch.taskId !== delivery.taskId ||
        dispatch.input.targetRoleId !== delivery.roleId) reject('dispatch_not_active');
    const task = this.deps.store.getTask(delivery.taskId);
    const { input } = dispatch;
    const operation = this.verify(dispatch);
    const sessions = this.deps.store.getTaskSessions(delivery.taskId);
    const membersChanged = input.members.some(member => {
      const session = sessions.find(s => s.roleId === member.roleId);
      return !session || session.model !== (member.model?.trim() || undefined) ||
        session.reasoningEffort !== (member.reasoningEffort?.trim() || undefined) ||
        session.responsibility !== (member.responsibility?.trim() || undefined);
    });
    if (membersChanged || task?.projectId !== input.projectId || task.cwd !== operation.params.cwd ||
        task.title !== input.title.trim() || task.description !== input.description.trim() ||
        task.worktree || task.participants.filter(p => p.type === 'agent_role').length !== input.members.length) {
      reject('dispatch_binding_changed');
    }
  }

  deliveryChanged(delivery: ChannelMessageDelivery): void {
    if (!delivery.id.startsWith('delegate-')) return;
    const dispatch = this.deps.store.getAssistantDispatch(delivery.id);
    if (!dispatch || dispatch.taskId !== delivery.taskId || dispatch.input.targetRoleId !== delivery.roleId) return;
    const uncertain = dispatch.status === 'interrupted' && dispatch.errorCode === 'delivery_uncertain';
    if (!uncertain && dispatch.status !== 'dispatching') return;
    // Older pending_reconcile dispatches can only reach a terminal delivery by human
    // decision (retry is forbidden). Never interpret a free-form note as a decision.
    if (uncertain || delivery.reconciliation) {
      const reconciliation = delivery.status === 'delivered' ? 'confirm_delivered'
        : delivery.status === 'failed' ? 'cancel' : undefined;
      if (!reconciliation || (delivery.reconciliation && delivery.reconciliation !== reconciliation)) return;
      this.save({ ...dispatch, reconciliation, errorCode: undefined,
        status: reconciliation === 'confirm_delivered' ? 'dispatched' : 'failed' });
      return;
    }
    if (delivery.status === 'delivered') this.save({ ...dispatch, status: 'dispatched' });
    if (delivery.status === 'failed') {
      const code = /^(EXECUTION_[A-Z_]+|conversation_archived|dispatch_binding_changed|project_directory_busy):/
        .exec(delivery.statusDetail ?? '')?.[1];
      this.save({ ...dispatch, status: 'failed', errorCode: code ?? 'delivery_failed' });
    }
    if (delivery.status === 'pending_reconcile') {
      this.save({ ...dispatch, status: 'interrupted', errorCode: 'delivery_uncertain' });
    }
  }

  approvalChanged(ticket: OperationApprovalTicket): void {
    if (!ticket.requesterId.startsWith('assistant:') || ticket.status === 'pending') return;
    const dispatch = this.deps.store.getDispatchForApproval(ticket.id);
    if (!dispatch || dispatch.status !== 'pending_approval') return;
    const { status } = ticket;
    if (status === 'expired' || status === 'revoked' || status === 'rejected' ||
        status === 'failed' || status === 'interrupted') {
      this.save({ ...dispatch, status, errorCode: `approval_${status}` });
    }
  }

  recover(): void {
    const { store } = this.deps;
    for (const dispatch of store.getAssistantDispatches()) {
      if (dispatch.status === 'dispatching' ||
          (dispatch.status === 'interrupted' && dispatch.errorCode === 'delivery_uncertain')) {
        const delivery = store.getDelivery(dispatch.id);
        if (delivery) this.deliveryChanged(delivery);
        else if (dispatch.status === 'dispatching') {
          this.save({ ...dispatch, status: 'interrupted', errorCode: 'delivery_uncertain' });
        }
      } else if (dispatch.status === 'pending_approval') {
        const ticket = store.getOperationApproval(dispatch.approvalId);
        if (ticket) this.approvalChanged(ticket);
      }
    }
  }
}
