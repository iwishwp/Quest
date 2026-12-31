import {
  defaultWorkspaceModeForProject,
  reconciliationLabels,
  resolveTopicDefaultProject,
} from '../utils/assistantDispatch';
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
    case 'worktree_operation_in_progress': return '目标 Worktree 正在创建或归档，审批未被使用。请稍后手动继续派发。';
    case 'delivery_uncertain': return '无法确认收件人是否已执行。请打开原任务核实，不会自动重发。';
    case 'dispatch_binding_changed': return '审批绑定的模式、项目目录、Git 基准、成员或方案已变化，请核对后重新申请。';
    case 'dispatch_approval_required': return '未取得有效批准，请核对最新审批状态。';
    case 'conversation_archived': return '来源专题已归档，无法继续派发。';
    case 'delivery_failed': return '投递失败，请打开原任务查看收件人状态。';
    case 'approval_failed': return '审批执行失败，请核对原任务。';
    case 'approval_interrupted': return '审批执行中断，请先核实原任务。';
    case 'not_a_git_repository': return '目标项目不是有效的 Git 仓库，无法创建独立 Worktree；未唤醒收件人且未回落主目录。';
    case 'worktree_git_failed': return '创建独立 Worktree 失败，未唤醒收件人且未回落主目录，请检查仓库状态后重新申请。';
    case 'worktree_path_conflict': return '目标 Worktree 路径已被占用，已保留原有文件与目录且未唤醒收件人、未回落主目录。';
    case 'worktree_branch_conflict': return '目标 Git 分支已存在，已保留原有分支且未唤醒收件人、未回落主目录。';
    case 'worktree_setup_script_requires_human': return '仓库包含 .quest/setup.sh 初始化脚本，委派不会自动执行未审批脚本；未唤醒收件人且未回落主目录。';
    case 'worktree_create_failed': return '创建独立 Worktree 失败，未唤醒收件人且未回落主目录。';
    case 'project_directory_unavailable': return '项目目录不可用或已移动，未继续派发。';
    default: return redactDispatchText(code);
  }
}

function requestId() {
  return crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
}

function DispatchEditor({ source, controls, conversation, projects }: Props & { source: ChannelMessage }) {
  const { editor, drafts, setDraft } = controls;
  const key = JSON.stringify([conversation.id, source.id]);
  const topicLinkage = useMemo(
    () => resolveTopicDefaultProject(conversation, projects),
    [conversation, projects],
  );
  const [initial] = useState<AssistantDispatchInput>(() => {
    const preselected = projects.find((p) => p.id === topicLinkage.preselectedProjectId);
    return {
      clientMsgId: requestId(), sourceMessageId: source.id,
      title: '', description: source.content,
      projectId: preselected?.id ?? '',
      workspaceMode: defaultWorkspaceModeForProject(preselected),
      members: [], targetRoleId: '',
    };
  });
  const { input = initial, busy, error } = drafts[key] ?? {};
  const { members, targetRoleId } = input;
  const project = projects.find((p) => p.id === input.projectId);
  const effectiveMode = project
    ? (project.isGitRepo ? (input.workspaceMode ?? 'worktree') : 'shared')
    : undefined;
  const target = editor.roles.find((role) => role.id === targetRoleId);
  const valid = project && input.title.trim() && input.description.trim() && target &&
    members.filter((m) => m.roleId === targetRoleId).length === 1 &&
    members.every((m) => editor.roles.some((role) => role.id === m.roleId)) &&
    !findDuplicateBaseAgents(members, editor.roles).length &&
    (project.isGitRepo || effectiveMode === 'shared');
  function change(patch: Partial<AssistantDispatchInput>) {
    if (busy) return;
    // 原样重试沿用请求标识，失败后改动参数才创建新申请。
    setDraft(key, { input: { ...input, ...patch, clientMsgId: error ? requestId() : input.clientMsgId } });
  }
  async function submit() {
    if (!valid || busy || !project || !effectiveMode) return;
    const payload: AssistantDispatchInput = { ...input, workspaceMode: effectiveMode };
    setDraft(key, { input: payload, busy: true });
    try {
      await controls.request(conversation.id, payload);
      setDraft(key);
    } catch (err) {
      setDraft(key, { input: payload, error: redactDispatchText(String(err)) });
    }
  }

  return (
    <fieldset disabled={busy} className="min-w-0 space-y-3 rounded-card border border-divider bg-surface-card p-4">
      <h3 className="font-semibold text-sm">核对委派 · {source.authorName}的消息</h3>
      <p className="text-content-secondary">任务成员可见任务内容。仅预填所选消息正文，不附带引用、其他私聊或聊天草稿。请删去敏感信息。</p>
      <div className="space-y-1">
        <CompactSelect variant="field" placement="bottom" ariaLabel="委派项目"
          value={input.projectId} displayLabel={project?.name ?? '选择项目'}
          options={projects.map((p) => ({
            value: p.id,
            label: p.name,
            description: `${p.isGitRepo ? 'Git · ' : '非 Git · '}${p.rootPath}`,
          }))}
          onChange={(projectId) => {
            const nextProject = projects.find((p) => p.id === projectId);
            change({ projectId, workspaceMode: defaultWorkspaceModeForProject(nextProject) });
          }} />
        {conversation.kind === 'topic' && topicLinkage.validLinkedProjects.length === 1 ? (
          <p className="text-content-secondary">已预选当前专题关联项目，可按需改选其他项目。</p>
        ) : conversation.kind === 'topic' && topicLinkage.validLinkedProjects.length > 1 ? (
          <p className="text-content-secondary">当前专题关联了 {topicLinkage.validLinkedProjects.length} 个项目，请明确选择委派项目。</p>
        ) : null}
      </div>
      {project ? (
        <div className="space-y-2 rounded-md border border-divider bg-surface-inset p-3">
          <p className="font-mono break-all text-content-secondary">项目目录 · {project.rootPath}</p>
          {project.isGitRepo ? (
            <div className="space-y-1.5">
              <p className="font-medium">工作空间模式</p>
              <div className="flex flex-wrap gap-3">
                <label className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="dispatch-workspace-mode"
                    checked={effectiveMode === 'worktree'}
                    onChange={() => change({ workspaceMode: 'worktree' })}
                  />
                  独立 Worktree（默认，隔离主目录）
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="dispatch-workspace-mode"
                    checked={effectiveMode === 'shared'}
                    onChange={() => change({ workspaceMode: 'shared' })}
                  />
                  共享项目原目录（直接读写原目录）
                </label>
              </div>
              {effectiveMode === 'worktree' ? (
                <p className="text-content-secondary">
                  将基于当前 Git 基准创建独立 Worktree 与新分支，审批单会绑定实际路径、分支与基准版本；创建失败绝不回落主目录。
                </p>
              ) : (
                <p role="status" className="text-accent">
                  已显式选择共享项目原目录，成员唤醒后可能直接写入共享主目录。
                </p>
              )}
            </div>
          ) : (
            <p className="text-content-secondary">
              非 Git 项目，将明确在项目原目录执行；成员唤醒后可能写入共享目录。
            </p>
          )}
        </div>
      ) : null}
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
      <p>
        批准并继续派发后，将在{effectiveMode === 'worktree' ? '独立 Git Worktree 中' : '项目原目录中'}创建一个任务，仅向{target ? '「' + target.name + '」' : '所选成员'}投递并启动该 Agent。不会自动授予权限。
      </p>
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
  const { input, approvalId, taskId, workspace } = item;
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
      const code = String(err).match(/\b(project_directory_busy|worktree_operation_in_progress|dispatch_approval_required)\b/)?.[1];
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
          {workspace?.mode === 'worktree' ? (
            <div className="space-y-1 rounded-md border border-divider bg-surface-inset p-2">
              <p>工作模式 · 独立 Worktree（Git 隔离 · 绑定版本 v{workspace.version}）</p>
              <p className="font-mono break-all">实际工作目录 · {redactDispatchText(workspace.targetPath)}</p>
              <p className="font-mono break-all">目标分支 · {redactDispatchText(workspace.branch ?? '')}</p>
              <p className="font-mono break-all">
                Git 基准 · {redactDispatchText(workspace.baseRef ?? '')} @ {redactDispatchText((workspace.baseCommit ?? '').slice(0, 12))}
              </p>
              <p className="font-mono break-all text-content-secondary">项目源目录 · {redactDispatchText(workspace.sourcePath)}</p>
              <p className="text-content-secondary">风险说明 · {redactDispatchText(workspace.riskSummary)}</p>
            </div>
          ) : workspace?.mode === 'shared' ? (
            <div className="space-y-1 rounded-md border border-divider bg-surface-inset p-2">
              <p>工作模式 · {workspace.repoRoot ? '共享项目原目录（显式选择）' : '项目原目录（非 Git）'} · 绑定版本 v{workspace.version}</p>
              <p className="font-mono break-all">工作目录 · {redactDispatchText(workspace.targetPath)}</p>
              <p className={workspace.repoRoot ? 'text-accent' : 'text-content-secondary'}>
                风险说明 · {redactDispatchText(workspace.riskSummary)}
              </p>
            </div>
          ) : (
            <>
              <p>工作模式 · 项目原目录（旧版审批）</p>
              <p>工作目录 · {redactDispatchText(project?.rootPath ?? '不可用')}</p>
            </>
          )}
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
