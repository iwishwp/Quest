import fs from 'node:fs';
import type {
  AgentGroupMember, AgentRole, AssistantDispatch, AssistantDispatchInput,
  AssistantDispatchWorkspace, CallerIdentity, ChannelMessageDelivery,
  DispatchWorkspaceMode, OperationApprovalTicket, QuestEvent, Task, WorktreeRef,
} from '@quest/protocol';
import { OperationError, type QuestOperationEngine } from '../operations/engine.js';
import { canonicalizeForHash, computeOperationFingerprint, hashSecret } from '../operations/registry.js';
import { canonicalPathKey } from '../projects.js';
import type { QuestStore } from '../store.js';
import type { WorktreeRuntimeState } from '../worktree.js';
import { PERSONAL_ASSISTANT_PROFILE_ID } from './runtime-policy.js';

export const LEGACY_SHARED_IMPACT =
  '在项目原目录创建任务并唤醒指定成员，成员可见任务内容，可能写入共享目录。';
export const WORKTREE_IMPACT =
  '在独立 Git Worktree 创建任务并唤醒指定成员，隔离项目主目录写入；创建失败不会回落主目录。';
export const SHARED_GIT_IMPACT =
  '在项目原目录创建任务并唤醒指定成员，成员可见任务内容，可能直接写入共享主目录（已显式选择共享目录，不使用独立 Worktree）。';
export const SHARED_NONGIT_IMPACT =
  '非 Git 项目，将在项目原目录创建任务并唤醒指定成员，成员可见任务内容，可能写入共享目录。';

export interface ResolvedDispatchWorktreeTarget {
  repoRoot: string;
  wtPath: string;
  branch: string;
  baseRef: string;
  baseCommit: string;
}

interface Dependencies {
  store: QuestStore;
  engine: QuestOperationEngine;
  broadcast(event: QuestEvent): void;
  now(): number;
  validateMembers(members: AgentGroupMember[]): { role: AgentRole }[];
  directoryBusy(path: string, exceptTaskId?: string): boolean;
  createTask(input: AssistantDispatchInput, emit: (event: QuestEvent) => void): Task;
  drain(taskId: string): void;
  detectGitRepo(rootPath: string): Promise<{ isGitRepo: boolean }>;
  resolveGitRepoRoot(rootPath: string): Promise<string | undefined>;
  resolveWorktreeTarget(opts: {
    worktreeKey: string;
    title: string;
    repoPath: string;
  }): Promise<ResolvedDispatchWorktreeTarget>;
  createWorktree(opts: {
    worktreeKey: string;
    title: string;
    repoPath: string;
    branch: string;
    baseRef: string;
  }): Promise<{ worktree: WorktreeRef; setupRan: boolean }>;
  inspectWorktreeState(opts: {
    repoRoot: string;
    wtPath: string;
  }): Promise<WorktreeRuntimeState>;
}

function reject(code: string, status = 409): never {
  throw new OperationError(status, code, code);
}

function worktreeKeyForDispatch(dispatchId: string): string {
  const digest = dispatchId.startsWith('delegate-')
    ? dispatchId.slice('delegate-'.length)
    : dispatchId;
  return `dispatch-${digest.slice(0, 12)}`;
}

function validateInput(input: AssistantDispatchInput): void {
  const text = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim());
  const keys = ['clientMsgId', 'sourceMessageId', 'title', 'description', 'projectId', 'targetRoleId'];
  const allowedKeys = [...keys, 'members', 'workspaceMode'];
  const validWorkspaceMode =
    input?.workspaceMode === undefined ||
    input.workspaceMode === 'worktree' ||
    input.workspaceMode === 'shared';
  if (!input || Object.keys(input).some(k => !allowedKeys.includes(k)) ||
      !validWorkspaceMode ||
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
  private readonly inFlightResumes = new Map<string, Promise<AssistantDispatch>>();
  constructor(private readonly deps: Dependencies) {}

  private async operation(
    id: string,
    conversationId: string,
    input: AssistantDispatchInput,
    options?: { existingWorkspace?: AssistantDispatchWorkspace; legacyV1?: boolean; verifying?: boolean },
  ) {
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

    const caller: CallerIdentity = {
      kind: 'agent_session', principalId: `assistant:${config.profileId}:${conversationId}`,
      displayName: config.profile.name, entry: 'system', scope: { kind: 'project', projectId: project.id },
      allowedOperations: ['task.create'], isolationBoundary: 'controlled_tool',
    };

    // Preserve exact v1 binding & fingerprint for legacy dispatches (no workspace field)
    // so existing approvals never change meaning or break verification across upgrades.
    if (options?.legacyV1) {
      const binding = hashSecret(canonicalizeForHash({
        config, project, root: canonicalPathKey(project.rootPath), device: String(stats.dev), inode: String(stats.ino),
        roles, profiles: roles.map(role => store.getProfile(role.id)),
        source: hashSecret(source.content), conversationId, input,
      }));
      return {
        caller, operationId: 'task.create' as const, targetId: project.id, idempotencyKey: id,
        workspace: undefined as AssistantDispatchWorkspace | undefined,
        params: {
          binding, conversationId, title: input.title, description: input.description,
          projectId: project.id, projectName: project.name, cwd: project.rootPath,
          members: input.members, targetRoleId: input.targetRoleId,
          recipient: roles.find(r => r.id === input.targetRoleId)!.name,
          impact: LEGACY_SHARED_IMPACT,
        },
      };
    }

    const gitInfo = await this.deps.detectGitRepo(project.rootPath);
    const mode: DispatchWorkspaceMode = options?.existingWorkspace
      ? options.existingWorkspace.mode
      : input.workspaceMode ?? (gitInfo.isGitRepo ? 'worktree' : 'shared');

    let workspace: AssistantDispatchWorkspace;
    if (mode === 'worktree') {
      if (!gitInfo.isGitRepo) {
        if (options?.verifying) reject('dispatch_binding_changed');
        reject('not_a_git_repository', 400);
      }
      const target = await this.deps.resolveWorktreeTarget({
        worktreeKey: worktreeKeyForDispatch(id),
        title: input.title,
        repoPath: project.rootPath,
      });
      workspace = {
        version: 2,
        mode: 'worktree',
        targetPath: target.wtPath,
        sourcePath: project.rootPath,
        repoRoot: target.repoRoot,
        branch: target.branch,
        baseRef: target.baseRef,
        baseCommit: target.baseCommit,
        riskSummary: WORKTREE_IMPACT,
      };
    } else {
      const repoRoot = gitInfo.isGitRepo
        ? await this.deps.resolveGitRepoRoot(project.rootPath)
        : undefined;
      workspace = {
        version: 2,
        mode: 'shared',
        targetPath: project.rootPath,
        sourcePath: project.rootPath,
        ...(repoRoot ? { repoRoot } : {}),
        riskSummary: repoRoot ? SHARED_GIT_IMPACT : SHARED_NONGIT_IMPACT,
      };
    }

    const binding = hashSecret(canonicalizeForHash({
      workspaceVersion: workspace.version,
      workspaceMode: workspace.mode,
      targetPath: canonicalPathKey(workspace.targetPath),
      sourcePath: canonicalPathKey(workspace.sourcePath),
      repoRoot: workspace.repoRoot ? canonicalPathKey(workspace.repoRoot) : null,
      branch: workspace.branch ?? null,
      baseRef: workspace.baseRef ?? null,
      baseCommit: workspace.baseCommit ?? null,
      config, project, root: canonicalPathKey(project.rootPath), device: String(stats.dev), inode: String(stats.ino),
      roles, profiles: roles.map(role => store.getProfile(role.id)),
      source: hashSecret(source.content), conversationId, input,
    }));

    return {
      caller, operationId: 'task.create' as const, targetId: project.id, idempotencyKey: id,
      workspace,
      params: {
        binding,
        workspaceVersion: workspace.version,
        workspaceMode: workspace.mode,
        conversationId,
        title: input.title,
        description: input.description,
        projectId: project.id,
        projectName: project.name,
        cwd: workspace.targetPath,
        sourcePath: workspace.sourcePath,
        ...(workspace.repoRoot ? { repoRoot: workspace.repoRoot } : {}),
        ...(workspace.branch ? { branch: workspace.branch } : {}),
        ...(workspace.baseRef ? { baseRef: workspace.baseRef } : {}),
        ...(workspace.baseCommit ? { baseCommit: workspace.baseCommit } : {}),
        members: input.members,
        targetRoleId: input.targetRoleId,
        recipient: roles.find(r => r.id === input.targetRoleId)!.name,
        impact: workspace.riskSummary,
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
    const operation = await this.operation(id, conversationId, input);
    await engine.execute({
      caller: operation.caller,
      operationId: operation.operationId,
      targetId: operation.targetId,
      idempotencyKey: operation.idempotencyKey,
      params: operation.params,
      persistApproval: insert => {
        let ticket!: OperationApprovalTicket;
        store.commitAssistantChanges(emit => {
          if (store.getIdempotentEntry(key)) reject('idempotency_conflict');
          ticket = insert();
          const ts = now();
          emit(store.saveAssistantDispatch({
            id, conversationId, input,
            ...(operation.workspace ? { workspace: operation.workspace } : {}),
            approvalId: ticket.id,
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
    store.commitAssistantChanges(emit => emit(store.saveAssistantDispatch(next))).forEach(broadcast);
    return next;
  }

  private async verify(dispatch: AssistantDispatch) {
    const legacyV1 = !dispatch.workspace;
    const op = await this.operation(dispatch.id, dispatch.conversationId, dispatch.input, {
      existingWorkspace: dispatch.workspace,
      legacyV1,
      verifying: true,
    });
    const ticket = this.deps.store.getOperationApproval(dispatch.approvalId);
    if (ticket?.paramsFingerprint !== computeOperationFingerprint({
      actorId: op.caller.principalId,
      operationId: op.operationId,
      targetId: op.targetId,
      params: op.params,
    })) {
      reject('dispatch_binding_changed');
    }
    if (this.deps.directoryBusy(op.params.cwd, dispatch.taskId)) reject('project_directory_busy');
    return op;
  }

  async resume(id: string, human: CallerIdentity): Promise<AssistantDispatch> {
    const existing = this.inFlightResumes.get(id);
    if (existing) return existing;

    const run = (async () => {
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
        const op = await this.verify(dispatch);
        await engine.execute({
          caller: op.caller,
          operationId: op.operationId,
          targetId: op.targetId,
          idempotencyKey: op.idempotencyKey,
          params: op.params,
          approvalId: ticket.id,
        });
      } catch (err) {
        const latest = store.getAssistantDispatch(id)!;
        const errorCode = err instanceof OperationError ? err.code : 'dispatch_binding_changed';
        if (latest.status === 'failed' && latest.errorCode === 'approval_failed' && errorCode !== 'approval_failed') {
          return this.save({ ...latest, errorCode });
        }
        if (latest.status !== 'pending_approval') return latest;
        auditDenial(errorCode);
        if (errorCode === 'project_directory_busy' || errorCode === 'worktree_operation_in_progress') throw err;
        return this.save({ ...latest, status: 'failed', errorCode });
      }
      return store.getAssistantDispatch(id)!;
    })();

    this.inFlightResumes.set(id, run);
    try {
      return await run;
    } finally {
      if (this.inFlightResumes.get(id) === run) {
        this.inFlightResumes.delete(id);
      }
    }
  }

  private async assertWorktreeRuntimeMatches(workspace: AssistantDispatchWorkspace): Promise<void> {
    if (!workspace.repoRoot || !workspace.branch || !workspace.baseCommit) {
      reject('dispatch_binding_changed');
    }
    const state = await this.deps.inspectWorktreeState({
      repoRoot: workspace.repoRoot,
      wtPath: workspace.targetPath,
    });
    if (
      !state.registered ||
      !state.wtPath ||
      !state.repoRoot ||
      canonicalPathKey(state.wtPath) !== canonicalPathKey(workspace.targetPath) ||
      canonicalPathKey(state.repoRoot) !== canonicalPathKey(workspace.repoRoot) ||
      state.branch !== workspace.branch ||
      state.headCommit !== workspace.baseCommit
    ) {
      reject('dispatch_binding_changed');
    }
  }

  // Called by task.create after the engine atomically claims the approval ticket.
  async create(id: string): Promise<Task> {
    const { store, now, createTask, broadcast, drain } = this.deps;
    const dispatch = store.getAssistantDispatch(id);
    if (!dispatch || dispatch.status !== 'pending_approval' ||
        store.getOperationApproval(dispatch.approvalId)?.status !== 'executing') reject('dispatch_not_claimed');
    await this.verify(dispatch);
    const { input, workspace } = dispatch;

    let createdWorktree: { worktree: WorktreeRef; setupRan: boolean } | undefined;
    if (workspace?.mode === 'worktree') {
      if (!workspace.repoRoot || !workspace.branch || !workspace.baseCommit) {
        reject('dispatch_binding_changed');
      }
      // Create the isolated worktree BEFORE creating the task or waking any agent.
      // Any failure throws immediately and NEVER falls back to the main project directory.
      createdWorktree = await this.deps.createWorktree({
        worktreeKey: worktreeKeyForDispatch(id),
        title: input.title,
        repoPath: workspace.repoRoot,
        branch: workspace.branch,
        baseRef: workspace.baseCommit,
      });
      if (
        canonicalPathKey(createdWorktree.worktree.path) !== canonicalPathKey(workspace.targetPath) ||
        createdWorktree.worktree.branch !== workspace.branch ||
        canonicalPathKey(createdWorktree.worktree.repoPath) !== canonicalPathKey(workspace.repoRoot)
      ) {
        reject('dispatch_binding_changed');
      }
      // Verify actual on-disk Git worktree ownership, path, branch, and HEAD === baseCommit
      // instead of trusting declared return values.
      await this.assertWorktreeRuntimeMatches(workspace);
      // Re-check dispatch & conversation state after async worktree creation.
      const freshDispatch = store.getAssistantDispatch(id);
      const freshConversation = store.getAssistantConversation(dispatch.conversationId);
      if (!freshDispatch || freshDispatch.status !== 'pending_approval' ||
          store.getOperationApproval(dispatch.approvalId)?.status !== 'executing') {
        reject('dispatch_not_claimed');
      }
      if (!freshConversation || freshConversation.status !== 'active') {
        reject('conversation_archived');
      }
    }

    let task!: Task;
    store.commitAssistantChanges(emit => {
      task = createTask(input, emit);
      const ts = now();
      if (createdWorktree) {
        emit(store.appendMessage({
          id: `msg-wt-${id}`,
          taskId: task.id,
          channelId: `ch-${task.id}`,
          authorId: 'system',
          authorName: 'Quest Daemon',
          kind: 'process',
          content: `已创建 Worktree (${createdWorktree.worktree.branch})${createdWorktree.setupRan ? ' 并执行了 .quest/setup.sh' : ''}`,
          processSummary: `已创建 Worktree (${createdWorktree.worktree.branch})${createdWorktree.setupRan ? ' 并执行了 .quest/setup.sh' : ''}`,
          createdAt: ts,
        }));
      }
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
      task = {
        ...task,
        status: 'in_progress',
        ...(createdWorktree ? { worktreeRequired: true, worktree: createdWorktree.worktree } : {}),
      };
      emit(store.upsertTask(task));
      emit(store.saveAssistantDispatch({ ...dispatch, status: 'dispatching', taskId: task.id, updatedAt: ts }));
    }).forEach(broadcast);
    drain(task.id);
    return task;
  }

  async beforeTurn(delivery: ChannelMessageDelivery): Promise<void> {
    if (!delivery.id.startsWith('delegate-')) return;
    const dispatch = this.deps.store.getAssistantDispatch(delivery.id);
    if (!dispatch || dispatch.status !== 'dispatching' || dispatch.taskId !== delivery.taskId ||
        dispatch.input.targetRoleId !== delivery.roleId) reject('dispatch_not_active');
    const conversation = this.deps.store.getAssistantConversation(dispatch.conversationId);
    if (!conversation || conversation.status !== 'active') reject('conversation_archived');
    const project = this.deps.store.getProject(dispatch.input.projectId);
    if (!project) reject('project_not_found', 404);
    let stats: fs.BigIntStats | undefined;
    try {
      stats = fs.statSync(project.rootPath, { bigint: true });
    } catch {
      reject('project_directory_unavailable');
    }
    if (!stats?.isDirectory()) reject('project_directory_unavailable');

    const task = this.deps.store.getTask(delivery.taskId);
    const { input, workspace } = dispatch;
    const sessions = this.deps.store.getTaskSessions(delivery.taskId);
    const membersChanged = input.members.some(member => {
      const session = sessions.find(s => s.roleId === member.roleId);
      return !session || session.model !== (member.model?.trim() || undefined) ||
        session.reasoningEffort !== (member.reasoningEffort?.trim() || undefined) ||
        session.responsibility !== (member.responsibility?.trim() || undefined);
    });

    if (workspace?.mode === 'worktree') {
      if (canonicalPathKey(project.rootPath) !== canonicalPathKey(workspace.sourcePath)) {
        reject('dispatch_binding_changed');
      }
      if (
        membersChanged ||
        !task ||
        task.projectId !== input.projectId ||
        task.title !== input.title.trim() ||
        task.description !== input.description.trim() ||
        !task.worktreeRequired ||
        !task.worktree ||
        task.worktree.archived ||
        canonicalPathKey(task.worktree.path) !== canonicalPathKey(workspace.targetPath) ||
        task.worktree.branch !== workspace.branch ||
        !workspace.repoRoot ||
        canonicalPathKey(task.worktree.repoPath) !== canonicalPathKey(workspace.repoRoot) ||
        task.participants.filter(p => p.type === 'agent_role').length !== input.members.length
      ) {
        reject('dispatch_binding_changed');
      }
      // Re-verify actual on-disk Git repo ownership, path, branch, and HEAD === baseCommit
      // right before the first turn starts, catching any mutation while queued.
      await this.assertWorktreeRuntimeMatches(workspace);
      return;
    }

    const expectedCwd = workspace?.targetPath ?? project.rootPath;
    if (workspace && canonicalPathKey(project.rootPath) !== canonicalPathKey(workspace.sourcePath)) {
      reject('dispatch_binding_changed');
    }
    if (this.deps.directoryBusy(expectedCwd, dispatch.taskId)) reject('project_directory_busy');
    if (membersChanged || task?.projectId !== input.projectId || task.cwd !== expectedCwd ||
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
      const code = /^(EXECUTION_[A-Z_]+|conversation_archived|dispatch_binding_changed|project_directory_busy|worktree_[a-z_]+):/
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
      const specificCode = status === 'failed'
        ? /^(worktree_[a-z_]+|not_a_git_repository|dispatch_binding_changed|conversation_archived|project_directory_unavailable)\b/
            .exec(ticket.note ?? '')?.[1]
        : undefined;
      this.save({ ...dispatch, status, errorCode: specificCode ?? `approval_${status}` });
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
