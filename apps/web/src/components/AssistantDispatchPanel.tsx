import { reconciliationLabels } from '../utils/assistantDispatch';
import type {
  AgentSession, AssistantConversation, AssistantDispatch, AssistantDispatchInput,
  ChannelMessage, OperationApprovalTicket, Project,
} from '@quest/protocol';
import { ArrowLeft, ArrowUpRight } from 'lucide-react';
import { type ComponentProps, useEffect, useMemo, useState } from 'react';
import { resolveRoleDisplayName } from '../utils/agentDisplay';
import { findDuplicateBaseAgents } from '../utils/agentProfiles';
import {
  type DispatchReview, getApprovalBlockers, getApprovalStatusMeta, redactDispatchText, verifyDispatchReview,
} from '../utils/operationApprovals';
import { CompactSelect } from './CompactSelect';
import { MemberListEditor } from './MemberListEditor';
import { OperationApprovalCard, type OperationApprovalCardProps } from './OperationApprovalCard';

type Draft = { input: AssistantDispatchInput; busy?: boolean; error?: string };
export type DispatchDrafts = Record<string, Draft>;
export interface DispatchControls {
  editor: Omit<ComponentProps<typeof MemberListEditor>, 'members' | 'onChange'>;
  approval: Omit<OperationApprovalCardProps, 'ticket' | 'feedback' | 'resolving' | 'projects'>;
  tickets: OperationApprovalTicket[];
  resolving: Set<string>;
  feedback: Record<string, OperationApprovalCardProps['feedback']>;
  sessions: AgentSession[];
  drafts: DispatchDrafts;
  setDraft: (key: string, draft?: Draft) => void;
  request: (conversationId: string, input: AssistantDispatchInput) => Promise<void>;
  resume: (item: AssistantDispatch) => Promise<void>;
}

interface Props {
  controls: DispatchControls;
  projects: Project[];
  conversation: AssistantConversation;
  conversations: AssistantConversation[];
  items: AssistantDispatch[];
  source?: ChannelMessage;
  onBack: () => void;
}

const action = 'rounded-btn bg-content-primary text-surface-bg px-3 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-50';
const field = 'w-full rounded-md border border-divider bg-surface-well px-3 py-2 text-sm text-content-primary';
const dispatchLabels = {
  pending_approval: '等待审批信息', dispatching: '派发中', dispatched: '已派发',
  rejected: '已拒绝', revoked: '已撤销', expired: '已过期', failed: '派发失败',
  interrupted: '派发中断，结果未知，请核对原任务',
};
const taskLabels = { todo: '待开始', in_progress: '进行中', waiting_human: '等待人工处理', done: '已完成' };
const sessionLabels = { idle: '空闲', working: '工作中', blocked: '受阻', done: '已完成', error: '出错' };

function dispatchError(code: string) {
  switch (code) {
    case 'project_directory_busy': return '项目目录忙，审批未被使用。请在当前任务结束后手动继续派发。';
    case 'delivery_uncertain': return '无法确认收件人是否已执行。请打开原任务核实，不会自动重发。';
    case 'dispatch_binding_changed': return '审批绑定的项目、成员或方案已变化，请核对后重新申请。';
    case 'dispatch_approval_required': return '未取得有效批准，请核对最新审批状态。';
    case 'conversation_archived': return '来源专题已归档，无法继续派发。';
    case 'delivery_failed': return '投递失败，请打开原任务查看收件人状态。';
    case 'approval_failed': return '审批执行失败，请核对原任务。';
    case 'approval_interrupted': return '审批执行中断，请先核实原任务。';
    default: return redactDispatchText(code);
  }
}

function requestId() {
  return crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
}

function DispatchEditor({ source, controls, conversation, projects }: Props & { source: ChannelMessage }) {
  const { editor, drafts, setDraft } = controls;
  const key = JSON.stringify([conversation.id, source.id]);
  const [initial] = useState<AssistantDispatchInput>(() => ({
    clientMsgId: requestId(), sourceMessageId: source.id,
    title: '', description: source.content, projectId: '', members: [], targetRoleId: '',
  }));
  const { input = initial, busy, error } = drafts[key] ?? {};
  const { members, targetRoleId } = input;
  const project = projects.find((p) => p.id === input.projectId);
  const target = editor.roles.find((role) => role.id === targetRoleId);
  const valid = project && input.title.trim() && input.description.trim() && target &&
    members.filter((m) => m.roleId === targetRoleId).length === 1 &&
    members.every((m) => editor.roles.some((role) => role.id === m.roleId)) &&
    !findDuplicateBaseAgents(members, editor.roles).length;
  function change(patch: Partial<AssistantDispatchInput>) {
    if (busy) return;
    // 原样重试沿用请求标识，失败后改动参数才创建新申请。
    setDraft(key, { input: { ...input, ...patch, clientMsgId: error ? requestId() : input.clientMsgId } });
  }
  async function submit() {
    if (!valid || busy) return;
    setDraft(key, { input, busy: true });
    try {
      await controls.request(conversation.id, input);
      setDraft(key);
    } catch (err) {
      setDraft(key, { input, error: redactDispatchText(String(err)) });
    }
  }

  return (
    <fieldset disabled={busy} className="min-w-0 space-y-3 rounded-card border border-divider bg-surface-card p-4">
      <h3 className="font-semibold text-sm">核对委派 · {source.authorName}的消息</h3>
      <p className="text-content-secondary">任务成员可见任务内容。仅预填所选消息正文，不附带引用、其他私聊或聊天草稿。请删去敏感信息。</p>
      <CompactSelect variant="field" placement="bottom" ariaLabel="委派项目"
        value={input.projectId} displayLabel={project?.name ?? '选择项目'}
        options={projects.map((p) => ({ value: p.id, label: p.name, description: p.rootPath }))}
        onChange={(projectId) => change({ projectId })} />
      {project ? <p className="break-all text-content-secondary">{project.rootPath}</p> : null}
      {!projects.length ? <p role="alert">请先在任务区添加项目。</p> : null}
      <label className="block space-y-1">任务标题
        <input className={field} value={input.title} onChange={(e) => change({ title: e.target.value })} />
      </label>
      <label className="block space-y-1">任务描述与投递内容
        <textarea className={field} rows={5} value={input.description}
          onChange={(e) => change({ description: e.target.value })} />
      </label>
      <h4 className="font-medium">成员与分工</h4>
      <MemberListEditor {...editor} minMembers={0} emptyHint="请先添加成员，再选择一位初始收件人。" members={members} onChange={(next) => change({
        members: next, targetRoleId: next.some((m) => m.roleId === targetRoleId) ? targetRoleId : '',
      })} />
      <h4 className="font-medium">初始收件人（单选）</h4>
      <div className="flex flex-wrap gap-3">
        {members.map(({ roleId }) => (
          <label key={roleId} className="flex items-center gap-1.5">
            <input type="radio" name="dispatch-recipient" checked={targetRoleId === roleId}
              onChange={() => change({ targetRoleId: roleId })} />
            {resolveRoleDisplayName(roleId, roleId, editor.roles)} · {roleId}
          </label>
        ))}
      </div>
      <p>批准并继续派发后，将创建一个任务，仅向{target ? '「' + target.name + '」' : '所选成员'}投递并启动该 Agent。不会自动授予权限。</p>
      {error ? <p role="alert" className="text-danger">{error} 请先核对委派记录再重试。</p> : null}
      <button type="button" className={action} disabled={!valid || busy} onClick={() => void submit()}>
        {busy ? '申请中…' : '申请人工审批'}
      </button>
    </fieldset>
  );
}

export function DispatchRecord({ item, controls, projects, conversations, conversation }: Props & { item: AssistantDispatch }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { input, approvalId, taskId } = item;
  const { approval, tickets, editor, resolving, sessions } = controls;
  const origin = conversations.find((c) => c.id === item.conversationId);
  const project = projects.find((p) => p.id === input.projectId);
  const task = approval.tasks.find((t) => t.id === taskId);
  const session = task && sessions.find((s) => s.taskId === task.id && s.roleId === input.targetRoleId);
  const ticket = tickets.find((t) => t.id === approvalId);
  const pending = item.status === 'pending_approval';
  const plan = useMemo(() => ({ dispatch: item, project, roles: editor.roles }), [item, project, editor.roles]);
  const [checked, setChecked] = useState<{
    ticket: OperationApprovalTicket;
    plan: DispatchReview;
    verification: DispatchReview['verification'];
  }>();
  useEffect(() => {
    if (!ticket) return;
    let cancelled = false;
    void verifyDispatchReview(ticket, plan).then((verification) => {
      if (!cancelled) setChecked({ ticket, plan, verification });
    });
    return () => { cancelled = true; };
  }, [ticket, plan]);
  // Invalidate synchronously on the first render after an event, before effects run.
  const verification = checked && checked.ticket === ticket && checked.plan === plan
    ? checked.verification : undefined;
  const review = { ...plan, verification };
  const checking = ticket && verification === undefined;
  const verified = ticket && getApprovalBlockers(ticket, review).length === 0;
  const writable = origin?.status === 'active' && conversation.status === 'active';
  const expired = ticket?.status === 'approved' && ticket.expiresAt !== undefined && ticket.expiresAt <= Date.now();
  const canResume = verified && writable && pending && ticket?.status === 'approved' && !expired;
  const label = pending && ticket
    ? expired ? '已过期' : ticket.status === 'approved'
      ? '已批准，尚未派发' : '审批 · ' + getApprovalStatusMeta(ticket.status).label
    : item.reconciliation ? reconciliationLabels[item.reconciliation] : dispatchLabels[item.status];
  const roleName = (id: string) => task?.memberProfiles?.find((profile) => profile.id === id)?.name ?? resolveRoleDisplayName(id, id, editor.roles);
  async function resume() {
    if (!canResume || busy || resolving.has(approvalId)) return;
    if (ticket.expiresAt !== undefined && ticket.expiresAt <= Date.now()) {
      setError('审批已过期');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await controls.resume(item);
    } catch (err) {
      const code = String(err).match(/\b(project_directory_busy|dispatch_approval_required)\b/)?.[1];
      setError(code ? dispatchError(code) : '无法确认派发结果，请先核对最新委派记录。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="space-y-2 rounded-card border border-divider bg-surface-card p-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className="font-semibold text-sm whitespace-pre-wrap">{verified ? input.title : '委派记录'}</h3>
        <span role="status" className="rounded-md bg-surface-subtle px-2 py-1">{label}</span>
      </div>
      <p className="text-content-secondary">{redactDispatchText(origin?.title ?? item.conversationId)} · {new Date(item.createdAt).toLocaleString()}</p>
      {checking ? (
        <p role="status" className="text-content-secondary">正在核验完整委派方案…</p>
      ) : !verified ? (
        <p role={pending ? 'alert' : undefined} className={pending ? 'text-danger' : 'text-content-secondary'}>
          完整方案缺失、已脱敏或未通过票据指纹核验。{pending ? '暂不能批准或继续派发。' : '已隐藏原方案。'}
        </p>
      ) : (
        <div className="space-y-1 whitespace-pre-wrap">
          <p>项目 · {redactDispatchText(project?.name ?? input.projectId)}（{redactDispatchText(input.projectId)}）</p>
          <p>工作目录 · {redactDispatchText(project?.rootPath ?? '不可用')}</p>
          <p>唯一初始收件人 · {redactDispatchText(roleName(input.targetRoleId))}（{redactDispatchText(input.targetRoleId)}）</p>
          {input.members.map((m) => (
            <p key={m.roleId}>
              {redactDispatchText(roleName(m.roleId))}（{redactDispatchText(m.roleId)}）
              {' · 分工 ' + redactDispatchText(m.responsibility || '未指定')}
              {' · 模型 ' + redactDispatchText(m.model || '默认')}
              {' · 思考档位 ' + redactDispatchText(m.reasoningEffort || '默认')}
            </p>
          ))}
          <p>任务描述与投递内容</p>
          <p className="rounded-md bg-surface-inset p-2">{redactDispatchText(input.description.trim())}</p>
        </div>
      )}
      {!writable ? <p>来源已归档或不可用，仅可查看。</p> : null}
      {pending && writable && !expired && ticket ? (
        <>
          <OperationApprovalCard key={approvalId} {...approval} projects={projects} ticket={ticket} dispatchReview={review}
            resolving={busy || resolving.has(approvalId)} feedback={controls.feedback[approvalId]} />
          {canResume ? (
            <button type="button" className={action} disabled={busy || resolving.has(approvalId)}
              onClick={() => void resume()}>{busy ? '派发中…' : '继续派发'}</button>
          ) : null}
          {error ? <p role="alert" className="text-danger">{error}</p> : null}
        </>
      ) : null}
      {item.reconciliation ? (
        <p className="text-content-secondary">人工核对仅更新投递结果，任务进度以原任务为准。</p>
      ) : item.status === 'failed' || item.status === 'interrupted' ? (
        <p role="alert" className="text-danger">{dispatchError(item.errorCode || ticket?.note || '未返回具体原因，请核对执行记录。')}</p>
      ) : null}
      {task ? (
        <div className="border-t border-divider pt-2 space-y-1">
          <p>{taskLabels[task.status]} · {task.steps.length
            ? '已完成 ' + task.steps.filter((s) => s.status === 'done').length + '/' + task.steps.length + ' 步'
            : '暂无步骤'}</p>
          {task.steps.filter((step) => step.status === 'blocked' || step.status === 'in_progress').map((step) => (
            <p key={step.id}>{step.status === 'blocked' ? '受阻' : '进行中'} · {redactDispatchText(step.title)}</p>
          ))}
          {session ? <p>收件人 · {sessionLabels[session.status]} {item.status !== 'interrupted' && !item.reconciliation && redactDispatchText(session.statusDetail || session.recoveryError || '')}</p> : null}
          <button type="button" onClick={() => approval.onSelectTask?.(task.id)}
            className="inline-flex items-center gap-1 rounded-btn border border-divider px-2 py-1 hover:bg-surface-subtle">
            打开原任务 {task.code} · {redactDispatchText(task.title)}<ArrowUpRight className="w-3.5 h-3.5" />
          </button>
        </div>
      ) : taskId ? <p>当前未获取到原任务，无法显示进度。</p> : null}
    </article>
  );
}

export function AssistantDispatchPanel(props: Props) {
  const { source, items, conversation, onBack } = props;
  return (
    <section aria-label="任务委派" className="flex-1 min-h-0 overflow-y-auto px-5 pb-5 text-xs leading-relaxed text-content-primary [overflow-wrap:anywhere]">
      <div className="sticky top-0 z-10 bg-surface-inset py-3">
        <button type="button" onClick={onBack} className="inline-flex items-center gap-1 hover:underline">
          <ArrowLeft className="w-3.5 h-3.5" />返回对话
        </button>
      </div>
      <div className="mx-auto max-w-2xl space-y-3">
        {source && conversation.status === 'active' ? <DispatchEditor {...props} source={source} /> : (
          <>
            <h3 className="text-sm font-medium">{conversation.kind === 'default' ? '我的全部委派' : '本专题委派'}</h3>
            {items.map((item) => <DispatchRecord key={item.id} {...props} item={item} />)}
            {!items.length ? <p>暂无委派，可从单条消息发起。</p> : null}
          </>
        )}
      </div>
    </section>
  );
}
