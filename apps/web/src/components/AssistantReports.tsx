import { ChangeApprovals, type ChangeControls } from './ChangeApprovals';
import type {
  AssistantConversation, AssistantReport, AssistantState, ChannelMessage, OperationApprovalTicket,
  Project, ResolveAssistantReportInput, Task,
} from '@quest/protocol';
import { PanelRightClose, X } from 'lucide-react';
import { useState } from 'react';
import { isAssistantDispatchTicket, redactDispatchText as redact } from '../utils/operationApprovals';
import { DispatchRecord, type DispatchControls } from './AssistantDispatchPanel';
import { TaskApprovalCard } from './TaskApprovalCard';
import { OperationApprovalCard } from './OperationApprovalCard';

export interface ReportControls {
  messages: Record<string, ChannelMessage[]>;
  tickets: OperationApprovalTicket[];
  connected: boolean;
  resolveTaskApproval: (taskId: string, messageId: string, approved: boolean) => Promise<void>;
  resolve?: (id: string, input: ResolveAssistantReportInput) => Promise<void>;
}

const labels = { approval: '待审批', decision: '待决策', acceptance: '待验收', progress: '进行中' };
const button = 'rounded-btn border border-divider px-2 py-1 hover:bg-surface-subtle disabled:opacity-50';
const primary = 'rounded-btn bg-content-primary text-surface-bg px-3 py-1.5 disabled:opacity-50';
const field = 'min-w-0 flex-1 rounded-md border border-divider bg-surface-well px-2 py-1.5';

interface SidebarProps {
  approvals?: ChangeControls;
  tasks: Task[];
  reports: AssistantReport[];
  selected?: string;
  onSelect: (report: AssistantReport) => void;
  onClose: () => void;
}

export function ReportSidebar({ approvals, tasks, reports, selected, onSelect, onClose }: SidebarProps) {
  const codes = new Map(tasks.map((task) => [task.id, task.code]));
  const history = reports.filter((r) => r.status !== 'open').sort((a, b) => b.updatedAt - a.updatedAt);
  const entry = (r: AssistantReport) => (
    <button type="button" key={r.id} aria-pressed={selected === r.id} onClick={() => onSelect(r)}
      className="block w-full rounded-btn p-2 text-left hover:bg-surface-subtle aria-pressed:bg-brand-subtle">
      <span className="line-clamp-2 [overflow-wrap:anywhere]">{redact(r.summary)}</span>
      <span className="block mt-1 text-[11px] text-content-secondary">
        {r.status === 'resolved' ? '已处理 · ' : r.status === 'superseded' ? '已更新 · ' : ''}
        {r.taskId && codes.has(r.taskId) && codes.get(r.taskId) + ' · '}
        {new Date(r.updatedAt).toLocaleString()}
      </span>
    </button>
  );
  return (
    <aside aria-label="任务回报" className="absolute inset-y-0 right-0 z-20 xl:static w-64 max-w-full shrink-0 overflow-y-auto border-l border-divider bg-surface-panel text-xs leading-relaxed text-content-primary">
      <div className="sticky top-0 flex items-center justify-between bg-surface-panel px-4 py-3 border-b border-divider">
        <h2 className="font-semibold text-sm">任务回报</h2>
        <button type="button" aria-label="收起任务回报" onClick={onClose} className="p-1 rounded-md hover:bg-surface-subtle">
          <PanelRightClose className="w-4 h-4" />
        </button>
      </div>
      {!!approvals?.changes.length && <div className="border-b border-divider p-2">
        <ChangeApprovals controls={approvals} />
      </div>}
      {Object.entries(labels).map(([kind, label]) => {
        const items = reports.filter((r) => r.kind === kind && r.status === 'open');
        return (
          <section key={kind} aria-label={label} className="border-b border-divider px-2 py-3">
            <h3 className="px-2 flex justify-between font-medium">{label}
              <span className="font-mono text-content-secondary">{items.length}</span>
            </h3>
            {items.map(entry)}
          </section>
        );
      })}
      <details className="p-2">
        <summary className="cursor-pointer p-2 text-content-secondary">处理历史 ({history.length})</summary>
        {history.map(entry)}
      </details>
    </aside>
  );
}

interface DetailProps {
  report: AssistantReport;
  conversation: AssistantConversation;
  state: AssistantState;
  controls: ReportControls;
  dispatch: DispatchControls;
  projects: Project[];
  canAsk: boolean;
  ask: (text: string, clientMsgId: string) => Promise<void>;
  onClose: () => void;
}

function ReportApproval({ report, controls, dispatch, projects, state, conversation, onClose }: DetailProps) {
  const { approval, resolving, feedback } = dispatch;
  const tickets = controls.tickets.filter((t) => t.id === report.approvalId);
  const ticket = tickets[0];
  const blocked = <p role="alert">无法核对审批关联，请检查最新票据和来源。</p>;
  if (!report.approvalId || tickets.length > 1) return blocked;
  if (report.taskId && report.sourceMessageId) {
    const { taskId, sourceMessageId } = report;
    const message = controls.messages[taskId]?.find((m) => m.taskId === taskId && m.id === sourceMessageId);
    if (ticket || !approval.tasks.some((t) => t.id === taskId) || message?.kind !== 'approval' ||
      message.approval?.id !== report.approvalId) return blocked;
    const { title, description } = message.approval;
    if (!title.trim() || !description.trim() || redact(title) !== title || redact(description) !== description) return blocked;
    return <TaskApprovalCard approval={message.approval}
      onResolve={(approved) => controls.resolveTaskApproval(taskId, sourceMessageId, approved)} />;
  }
  if (!ticket) return blocked;
  const items = state.dispatches?.filter((d) => d.approvalId === ticket.id) ?? [];
  if (isAssistantDispatchTicket(ticket) || items.length) {
    const item = items[0];
    // 委派审批先于任务创建。派发后的任务入口来自唯一绑定的委派记录。
    if (items.length !== 1 || !dispatch.tickets.includes(ticket) || !report.sourceMessageId ||
      item.conversationId !== report.conversationId || item.input.sourceMessageId !== report.sourceMessageId ||
      (report.taskId && item.taskId !== report.taskId) ||
      (report.status === 'resolved' && (ticket.status === 'pending' ||
        (ticket.status === 'approved' && report.resolution !== 'approved')))) return blocked;
    return <DispatchRecord item={item} items={items} controls={dispatch} projects={projects}
      conversation={conversation} conversations={state.conversations} onBack={onClose} />;
  }
  if (report.sourceMessageId || (report.conversationId && !report.taskId)) return blocked;
  const task = approval.tasks.find((t) => t.id === report.taskId);
  const target = ticket.scopeKind === 'task' || ['worktree.create', 'worktree.archive'].includes(ticket.operationId)
    ? ticket.targetId : undefined;
  const summaryTask = ticket.paramsSummary?.taskId;
  if ((report.taskId && !task) || (target && target !== task?.id) ||
    (summaryTask && summaryTask !== task?.id) || (task && !target && !summaryTask) ||
    (ticket.scopeKind === 'task' && !target)) return blocked;
  return <OperationApprovalCard {...approval} projects={projects} ticket={ticket}
    resolving={resolving.has(ticket.id)} feedback={feedback[ticket.id]} />;
}

export interface ReportDraft {
  question?: string;
  note?: string;
  pending?: boolean;
  error?: string;
  retry?: { signature: string; id: string };
}

export function ReportDetail(props: DetailProps & {
  draft: ReportDraft;
  change: (patch: ReportDraft) => void;
}) {
  const { report, conversation, controls, dispatch, state, onClose, draft, change } = props;
  const { question = '', note = '', pending, error, retry } = draft;
  const task = dispatch.approval.tasks.find((t) => t.id === report.taskId);
  const origin = state.conversations.find((c) => c.id === report.conversationId);
  const sourceId = task?.id ?? (!report.taskId && report.kind === 'approval' ? origin?.id : undefined);
  const messages = task ? controls.messages : state.messagesByConversation;
  const source = sourceId && report.sourceMessageId && messages[sourceId]?.find(
    (m) => m.taskId === sourceId && m.id === report.sourceMessageId);
  const open = report.status === 'open';
  const writable = open && conversation.status === 'active' && controls.connected;
  // 仅委派需要在审批结束后继续核对和手动派发。其他历史回报保持只读。
  const dispatchHistory = report.status === 'resolved' && report.kind === 'approval' &&
    !report.taskId && Boolean(report.sourceMessageId && report.conversationId && report.approvalId);
  const [showSource, setShowSource] = useState(false);
  async function submit(action: ResolveAssistantReportInput['action'] | 'ask') {
    if (!writable || pending) return;
    const text = (action === 'ask' ? question : note).trim();
    if (!text && action !== 'accept') return;
    const signature = JSON.stringify([action, text]);
    const clientMsgId = retry?.signature === signature ? retry.id :
      crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    change({ pending: true, error: '', retry: { signature, id: clientMsgId } });
    try {
      if (action === 'ask') {
        await props.ask(text, clientMsgId);
        change({ pending: false, retry: undefined, question: '' });
      } else if (controls.resolve && task) {
        await controls.resolve(report.id, { action, clientMsgId, expectedRevision: report.revision, note: text || undefined });
        change({ pending: false, retry: undefined });
      }
    } catch {
      change({ pending: false, error: '未能确认结果，请先核对最新回报和原任务，再重试。' });
    }
  }
  return (
    <section aria-label="回报详情" className="max-h-[42%] overflow-y-auto shrink-0 border-t border-divider bg-surface-card px-5 pb-3 text-xs leading-relaxed text-content-primary space-y-2 [overflow-wrap:anywhere]">
      <div className="sticky top-0 z-10 bg-surface-card flex items-center justify-between gap-2 pt-3 pb-1">
        <h3 className="font-medium truncate">{dispatchHistory ? '委派记录' : open ? labels[report.kind] : report.status === 'resolved' ? '已处理' : '已被新回报替代'}
          {origin && ' · ' + redact(origin.title)}</h3>
        <button type="button" aria-label="关闭回报详情" onClick={onClose}><X className="w-4 h-4" /></button>
      </div>
      <p className="whitespace-pre-wrap text-sm">{redact(report.summary)}</p>
      {!dispatchHistory && report.resolution && <p className="whitespace-pre-wrap">处理结果 · {redact(report.resolution)}</p>}
      <div className="flex flex-wrap gap-2 items-center">
        {task ? <button type="button" className={button} onClick={() => dispatch.approval.onSelectTask?.(task.id)}>
          打开任务 · {task.code} {redact(task.title)}
        </button> : report.taskId && <span>原任务不可用</span>}
        {source ? <button type="button" className={button} aria-expanded={showSource} onClick={() => setShowSource(!showSource)}>
          {showSource ? '收起原始回报' : '查看原始回报'}
        </button> : report.sourceMessageId && <span>未获取到原始消息</span>}
      </div>
      {source && showSource && <blockquote className="whitespace-pre-wrap bg-surface-inset border-l-2 border-divider p-2">
        {redact(source.authorName)} · {new Date(source.createdAt).toLocaleString()}{'\n'}{redact(source.content)}
      </blockquote>}
      {(open || dispatchHistory) && !controls.connected && <p>连接恢复后可处理回报。</p>}
      {dispatchHistory && controls.connected && <ReportApproval {...props} />}
      {writable && <>
        <div className="flex flex-wrap gap-2">
          <input aria-label="追问回报" placeholder="仅向助理追问，不提交结论" className={field}
            value={question} disabled={pending} onChange={(e) => change({ question: e.target.value })} />
          <button type="button" className={button} disabled={pending || !question.trim() || !props.canAsk}
            onClick={() => void submit('ask')}>发送追问</button>
        </div>
        {report.kind === 'approval' && <ReportApproval {...props} />}
        {(report.kind === 'decision' || report.kind === 'acceptance') && (
          !task || !controls.resolve ? <p>当前无法提交结论，请核对原任务和服务版本。</p> :
          <fieldset disabled={pending} className="space-y-2">
            <legend className="text-content-secondary">结论写入原任务，决定和修改要求会发给报告人。</legend>
            <textarea rows={2} aria-label="处理意见" placeholder={report.kind === 'decision' ? '填写决定' : '要求修改时请填写原因'}
              className={field + ' w-full'} value={note} onChange={(e) => change({ note: e.target.value })} />
            <div className="flex flex-wrap gap-2">
              {report.kind === 'decision' ?
                <button type="button" className={primary} disabled={!note.trim()} onClick={() => void submit('decide')}>确认决定</button> :
                <>
                  <button type="button" className={primary} onClick={() => void submit('accept')}>通过验收</button>
                  <button type="button" className={button} disabled={!note.trim()} onClick={() => void submit('request_changes')}>要求修改</button>
                </>}
            </div>
          </fieldset>
        )}
        {error && <p role="alert" className="text-danger">{error}</p>}
      </>}
    </section>
  );
}
