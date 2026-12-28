import { randomUUID } from 'node:crypto';
import type {
  AssistantReport, ChannelMessage, ChannelToolSendMessageInput, QuestEvent, Task,
} from '@quest/protocol';
import { OperationError } from '../operations/engine.js';
import { hashSecret, redactSensitiveText } from '../operations/registry.js';
import type { QuestStore } from '../store.js';
import { PERSONAL_ASSISTANT_PROFILE_ID } from './runtime-policy.js';

type Emit = (event: QuestEvent) => void;
type Source = Omit<AssistantReport, 'revision' | 'createdAt' | 'updatedAt'>;

function excerpt(text: string): string {
  return redactSensitiveText(text).replace(/\s+/g, ' ').trim().slice(0, 180);
}

function reject(code: string, status = 409): never {
  throw new OperationError(status, code, code);
}

export class AssistantReports {
  private readonly dirtyTasks = new Set<string>();
  private readonly dirtyTickets = new Set<string>();
  private scheduled = false;
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly store: QuestStore,
    private readonly broadcast: Emit,
    private readonly now: () => number,
    private readonly busy: () => boolean,
    private readonly expire: () => void,
  ) {}

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }

  recover(): void {
    for (const task of this.store.getTasks()) this.dirtyTasks.add(task.id);
    for (const ticket of this.store.listOperationApprovals()) this.dirtyTickets.add(ticket.id);
    this.refresh();
    this.scheduleNotice();
  }

  // Coalesce committed events. Never insert a higher seq between buffered events of one transaction.
  observe(event: QuestEvent): void {
    if (this.closed) return;
    switch (event.type) {
      case 'task.upserted': this.dirtyTasks.add(event.task.id); break;
      case 'message.appended':
      case 'message.updated': this.dirtyTasks.add(event.message.taskId); break;
      case 'approval.updated': this.dirtyTasks.add(event.taskId); break;
      case 'operation_approval.updated': this.dirtyTickets.add(event.approval.id); break;
      case 'assistant.dispatch_upserted':
        this.dirtyTickets.add(event.dispatch.approvalId);
        if (event.dispatch.taskId) this.dirtyTasks.add(event.dispatch.taskId);
        break;
      case 'assistant.report_upserted':
      case 'assistant.conversation_upserted':
      case 'assistant.session_upserted':
        this.scheduleNotice();
        return;
      default: return;
    }
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        if (!this.closed) this.refresh();
      });
    }
  }

  refresh(): void {
    if (!this.dirtyTasks.size && !this.dirtyTickets.size) return;
    const events = this.store.commitAssistantChanges(emit => {
      for (const id of this.dirtyTasks) this.syncTask(id, emit);
      for (const id of this.dirtyTickets) this.syncTicket(id, emit);
    });
    this.dirtyTasks.clear();
    this.dirtyTickets.clear();
    events.forEach(this.broadcast);
  }

  private upsert(source: Source, emit: Emit, notify = source.kind !== 'progress', binding?: string): void {
    const old = this.store.getAssistantReport(source.id);
    if (old && old.status === source.status && old.summary === source.summary &&
        old.sourceMessageId === source.sourceMessageId && old.conversationId === source.conversationId &&
        old.resolution === source.resolution && old.approvalId === source.approvalId) return;
    const ts = this.now();
    emit(this.store.saveAssistantReport({
      ...source, revision: (old?.revision ?? 0) + 1, createdAt: old?.createdAt ?? ts, updatedAt: ts,
    }, notify && source.status === 'open', binding));
  }

  private syncTicket(id: string, emit: Emit): void {
    const ticket = this.store.getOperationApproval(id);
    const reportId = `ticket-${id}`;
    if (!ticket || (ticket.status !== 'pending' && !this.store.getAssistantReport(reportId))) return;
    const dispatch = this.store.getDispatchForApproval(id);
    this.upsert({
      id: reportId, kind: 'approval', approvalId: id,
      ...(ticket.scopeKind === 'task' ? { taskId: ticket.targetId } : {}),
      ...(dispatch ? { conversationId: dispatch.conversationId, sourceMessageId: dispatch.input.sourceMessageId } : {}),
      summary: dispatch ? '委派任务 · 请核对完整方案和收件人' : `操作审批 · ${ticket.operationId}`,
      status: ticket.status === 'pending' ? 'open' : 'resolved',
      ...(ticket.status !== 'pending' ? { resolution: ticket.status } : {}),
    }, emit);
  }

  private conversation(task: Task): string | undefined {
    const dispatch = this.store.getTaskDispatch(task.id);
    return dispatch && dispatch.input.projectId === task.projectId ? dispatch.conversationId : undefined;
  }

  private binding(task: Task, message: ChannelMessage, kind: AssistantReport['kind']): string {
    const session = this.store.getTaskSessions(task.id).find(s => s.roleId === message.authorId);
    return hashSecret(JSON.stringify([
      task.id, task.projectId, task.cwd, task.worktree?.path, task.title, task.description, task.steps,
      task.status === 'done', session?.id, message.id, message.authorId, message.clientMsgId,
      message.createdAt, message.content, kind,
    ]));
  }

  record(task: Task, message: ChannelMessage, kind: NonNullable<ChannelToolSendMessageInput['reportKind']>, emit: Emit): void {
    if (kind === 'progress') {
      this.syncTask(task.id, emit);
      return;
    }
    if (kind === 'decision' && task.status === 'done') reject('task_already_done');
    this.upsert({
      id: `request-${message.id}`, taskId: task.id, conversationId: this.conversation(task),
      sourceMessageId: message.id, kind, summary: excerpt(message.content), status: 'open',
    }, emit, true, this.binding(task, message, kind));
  }

  private currentSource(report: AssistantReport): ChannelMessage | undefined {
    const task = report.taskId && this.store.getTask(report.taskId);
    const message = report.sourceMessageId && this.store.getMessage(report.sourceMessageId);
    if (!task || !message || message.taskId !== task.id || message.kind !== 'agent' ||
        report.id !== `request-${message.id}` || report.conversationId !== this.conversation(task) ||
        !task.participants.some(p => p.type === 'agent_role' && p.id === message.authorId) ||
        !this.store.matchesReportBinding(report.id, this.binding(task, message, report.kind))) return;
    return message;
  }

  private syncTask(taskId: string, emit: Emit): void {
    const task = this.store.getTask(taskId);
    if (!task) return;
    const conversationId = this.conversation(task);
    const { approvals, latest, unknown } = this.store.getTaskReportSources(taskId);
    for (const message of approvals) {
      const approval = message.approval;
      if (!approval || message.kind !== 'approval') continue;
      const id = `approval-${message.id}`;
      if (approval.status !== 'pending' && !this.store.getAssistantReport(id)) continue;
      this.upsert({
        id, taskId, conversationId, sourceMessageId: message.id, approvalId: approval.id,
        kind: 'approval', summary: excerpt(approval.title),
        status: approval.status === 'pending' ? 'open' : 'resolved',
        ...(approval.status !== 'pending' ? { resolution: approval.status } : {}),
      }, emit);
    }
    for (const report of this.store.getAssistantReports({ taskId })) {
      if (report.status === 'open' && (report.kind === 'decision' || report.kind === 'acceptance') &&
          !this.currentSource(report)) {
        this.upsert({ ...report, status: 'superseded', resolution: '任务或原始回报已变化' }, emit);
      }
    }
    const id = `progress-${taskId}`;
    const failed = latest?.deliveries?.some(d => d.status === 'failed');
    const blocked = Boolean(unknown || (failed && task.status !== 'done'));
    const status = task.status === 'done' && !unknown ? 'resolved' : 'open';
    if (!latest && task.status === 'todo' && !this.store.getAssistantReport(id)) return;
    const label = { todo: '待开始', in_progress: '进行中', waiting_human: '等待处理', done: '已完成' }[task.status];
    const detail = unknown ? '投递结果待核实，请检查原任务' : blocked ? '投递失败，请检查原任务'
      : latest?.kind === 'agent' ? excerpt(latest.content) : '';
    this.upsert({
      id, taskId, conversationId, sourceMessageId: unknown ?? latest?.id, kind: 'progress',
      summary: detail ? `${label} · ${detail}` : label, status,
    }, emit, blocked);
  }

  scheduleNotice(): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.busy()) return;
      this.expire();
      this.refresh();
      this.notify();
    }, 40);
    this.timer.unref();
  }

  private notify(): void {
    if (this.store.getAssistantConfig()?.profileId !== PERSONAL_ASSISTANT_PROFILE_ID) return;
    const conversations = this.store.getAssistantConversations().filter(c => c.status === 'active');
    if (!conversations.some(c => c.kind === 'default')) return;
    this.store.commitAssistantChanges(emit => {
      const pending = this.store.getAssistantReports({ pending: true });
      for (const conv of conversations) {
        const items = pending.filter(r => conv.kind === 'default' || r.conversationId === conv.id);
        if (!items.length) continue;
        const labels = { approval: '审批', decision: '决策', acceptance: '验收', progress: '阻塞' };
        const lines = items.map(r => {
          const target = r.taskId ? this.store.getTask(r.taskId)?.code : undefined;
          return `[${labels[r.kind]}] ${target ?? ''} ${r.summary}（${r.id}）`;
        });
        emit(this.store.appendAssistantMessage({
          id: `notice-${randomUUID()}`, taskId: conv.id, channelId: `ch-${conv.id}`,
          authorId: 'system', authorName: 'Quest', kind: 'system', createdAt: this.now(),
          content: `后台回报 · ${items.length} 项待处理\n${lines.join('\n')}`,
        }));
      }
      for (const report of pending) this.store.markReportNotified(report.id);
    }).forEach(this.broadcast);
  }
}
