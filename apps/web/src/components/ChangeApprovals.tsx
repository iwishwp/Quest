import { QuestApiError, type QuestClient } from '@quest/client';
import type { AssistantState, ChangeApproval, Task, TrackChangeInput } from '@quest/protocol';
import { useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import {
  canApprove, changeLink, changesOf, displayableChange, executors,
  matchesResponse, receipt, reviewIssue, upsertChange,
} from '../utils/changeApprovals';
import { redactDispatchText as redact } from '../utils/operationApprovals';
import { CompactSelect } from './CompactSelect';

const secondary = 'rounded-btn border border-divider px-2 py-1 hover:bg-surface-subtle disabled:opacity-50';
const auth = '如权限不足，请在平台用本人账号重新认证并核对仓库权限，再刷新核对。不要在聊天中发送凭据。';
const unavailable = '当前版本不支持变更审批，请更新客户端和本地服务。';
const labels = {
  pending: '待本人审批', confirming: '等待平台确认', waiting_checks: '已批准，等待检查',
  blocked: '合入受阻', merging: '合入中', merged: '已合入', stale: '审批已失效，请重新审查',
};
const results = { pending: '进行中', passed: '通过', failed: '失败', unknown: '未知' };
const messageId = () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');

interface Draft {
  url: string;
  executorProfileId: string;
  clientMsgId: string;
}

interface RequestState {
  busy?: boolean;
  uncertain?: boolean;
  error?: string;
  revision?: number;
}

export function useChangeApprovals(
  client: RefObject<QuestClient | null>, connected: boolean, state: AssistantState,
  setState: Dispatch<SetStateAction<AssistantState>>, tasks: Task[],
) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [requests, setRequests] = useState<Record<string, RequestState>>({});
  const changes = changesOf(state);
  const api = client.current;
  const notice = !connected ? '连接中断，状态待核实。' : !api || !changes ? unavailable :
    !state.changeApprovalEnabled ? '变更审批未启用。请先接入隔离凭据服务并授权本人和执行者。' : '';

  async function run(input: TrackChangeInput | ChangeApproval, action?: 'approve' | 'authorize') {
    const approve = action !== undefined;
    const item = 'revision' in input ? input : undefined;
    const key = item ? 'change:' + item.id : 'track:' + input.taskId;
    const task = tasks.find((t) => t.id === input.taskId);
    if (!api || notice || requests[key]?.busy || !task) return;
    if (approve && (!item || !canApprove(item, task, action) || requests[key]?.revision === item.revision)) return;
    const previous = requests[key];
    const uncertain = approve || (previous?.uncertain && previous.revision === item?.revision);
    const session = client.current;
    const update = (value: RequestState) => setRequests((prev) => ({ ...prev, [key]: value }));
    update({ busy: true });
    let timer: number | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(Error()), 30000);
    });
    try {
      let reply: ChangeApproval;
      if ('revision' in input) {
        reply = await Promise.race([deadline, approve ? api.approveChange(input.id, {
          expectedRevision: input.revision, expectedHeadSha: input.headSha, clientMsgId: messageId(),
        }) : api.refreshChange(input.id)]);
        if (!reply || !matchesResponse(input, reply, approve)) throw Error();
      } else {
        reply = await Promise.race([deadline, api.trackChange(input)]);
        if (!reply || reply.taskId !== input.taskId || reply.executorProfileId !== input.executorProfileId ||
          reply.url !== input.url) throw Error();
      }
      if (!displayableChange(reply) || !Object.hasOwn(labels, reply.status)) throw Error();
      if (session !== client.current) return;
      setState((prev) => upsertChange(prev, reply, !!item));
      if (!item) setDrafts((prev) => ({ ...prev, [input.taskId]: { url: '', executorProfileId: '', clientMsgId: '' } }));
      // 同版本刷新无法证明上次审批未生效，保留待核实状态。
      update(uncertain && reply.revision === item?.revision ? previous : {});
    } catch (error) {
      if (session !== client.current) return;
      if (approve && error instanceof QuestApiError && [403, 409].includes(error.status)) {
        update({ revision: item?.revision, error: '本次请求未获准，请刷新后核对授权和版本。' });
        return;
      }
      update({ uncertain, revision: item?.revision, error: (item ? '结果待核实，请刷新核对。' : '未能确认追踪，请核对地址和服务版本。') + auth });
    } finally {
      window.clearTimeout(timer);
    }
  }

  return {
    changes: changes ?? [], tasks, notice, requests, drafts, run,
    edit(id: string, draft: Draft) {
      setDrafts((prev) => ({ ...prev, [id]: { ...draft, clientMsgId: messageId() } }));
      setRequests((prev) => ({ ...prev, ['track:' + id]: {} }));
    },
    reset() {
      setDrafts({});
      setRequests({});
    },
  };
}

export type ChangeControls = ReturnType<typeof useChangeApprovals>;

function TrackChange({ task, controls }: { task: Task; controls: ChangeControls }) {
  const draft = controls.drafts[task.id] ?? { url: '', executorProfileId: '', clientMsgId: '' };
  const request = controls.requests['track:' + task.id];
  const members = executors(task);
  const selected = members.find((p) => p.id === draft.executorProfileId);
  const url = draft.url.trim();
  return (
    <details className="rounded-btn border border-divider p-2">
      <summary className="cursor-pointer font-medium">追踪 PR / MR</summary>
      <div className="mt-2 grid min-w-0 gap-2">
        <input type="url" autoComplete="off" aria-label="PR / MR 地址" placeholder="仅粘贴不含凭据的 HTTPS 链接"
          className="min-w-0 rounded-md border border-divider bg-surface-well p-2"
          value={draft.url} disabled={request?.busy}
          onChange={(e) => controls.edit(task.id, { ...draft, url: e.target.value })} />
        {url && !changeLink(url) && <p role="alert">仅支持 github.com 的 PR 或 gitlab.com 的 MR，请移除参数、凭据和片段。</p>}
        <CompactSelect variant="field" placement="bottom" ariaLabel="合入执行者"
          displayLabel={selected?.name ?? '选择合入执行者'} value={draft.executorProfileId}
          options={members.map((p) => ({ value: p.id, label: p.name, description: p.id }))}
          disabled={request?.busy || !members.length}
          onChange={(executorProfileId) => controls.edit(task.id, { ...draft, executorProfileId })} />
        {!members.length && <p role="alert">任务缺少可核对的智能体身份。</p>}
        {controls.notice && <p role="alert">{controls.notice}</p>}
        {request?.error && <p role="alert">{request.error}</p>}
        <button type="button" className={secondary}
          disabled={!!controls.notice || !changeLink(url) || !selected || request?.busy}
          onClick={() => void controls.run({ ...draft, taskId: task.id, url })}>
          {request?.busy ? '核对中…' : '开始追踪'}
        </button>
      </div>
    </details>
  );
}

function ChangeCard({ item: c, controls }: { item: ChangeApproval; controls: ChangeControls }) {
  const task = controls.tasks.find((t) => t.id === c.taskId);
  const request = controls.requests['change:' + c.id];
  const error = request?.revision === c.revision ? request.error : undefined;
  const merged = receipt(c);
  const issue = reviewIssue(c);
  const valid = displayableChange(c) && Object.hasOwn(labels, c.status) &&
    (c.status !== 'merged' || !!merged) && (!c.merged || !!merged) &&
    (!['waiting_checks', 'merging'].includes(c.status) || !!c.approvedBy?.trim());
  const authorize = c.status === 'pending' && !!c.approvedBy;
  const action = authorize ? 'authorize' : 'approve';
  const label = authorize ? '平台已批准，待本人授权合入' : labels[c.status];
  const eligible = valid && canApprove(c, task, action);
  const disabled = !!controls.notice || request?.busy;
  return (
    <article className="grid min-w-0 gap-1.5 rounded-card border border-divider bg-surface-card p-2.5 [overflow-wrap:anywhere]">
      <p className="font-medium" aria-live="polite">
        {task?.code} · {valid ? label : '资料不完整或错配，待核实'}
      </p>
      {valid && <>
        <a href={c.url} target="_blank" rel="noreferrer" className="underline">
          {new URL(c.url).host}/{c.repository} {c.provider === 'github' ? 'PR #' : 'MR !'}{c.number}
        </a>
        <p>{c.title}</p>
        <p>目标 <code>{c.baseRef}</code> · 版本 <code>{c.headSha.slice(0, 12)}</code></p>
        {!merged && <p>独立审查 {results[c.independentReview]} · 检查 {results[c.checks]}</p>}
        {!c.mergeable && !merged && <p>尚未满足平台合入条件</p>}
        {issue ? !merged && <p role="alert">{issue}</p> : <p>影响 · {c.impact}</p>}
        {c.approvedBy && <p>平台确认批准人 · {redact(c.approvedBy)}</p>}
        {merged && <p>合入者 {redact(merged.by)} · {new Date(merged.at).toLocaleString()}<br />
          <a className="underline font-mono" href={merged.url} target="_blank" rel="noreferrer">{merged.sha}</a>
        </p>}
        <details key={c.revision}>
          <summary className="cursor-pointer font-medium">{issue ? '核对变更详情' : '核对原始报告与变更详情'}</summary>
          <div className="grid gap-2 pt-2">
            {!issue && <p className="whitespace-pre-wrap">{c.review}</p>}
            <p>目标提交 <code>{c.baseSha}</code></p>
            <p>源提交 <code>{c.headSha}</code></p>
            <p>执行者 {c.executorName} · {c.executorProfileId}</p>
            {eligible && <>
              <p>{authorize ? '仅授权本次合入，不重复提交平台审批。' : '以本人身份批准后，'}
                平台确认且检查与合入条件均满足时，将由 {c.executorName} 自动合入 {c.baseRef}。</p>
              <button type="button" disabled={disabled || !!error}
                className="rounded-btn bg-content-primary text-surface-bg px-3 py-1.5 disabled:opacity-50"
                onClick={() => void controls.run(c, action)}>
                {authorize ? '本人授权自动合入' : '本人 Approve'}
              </button>
            </>}
          </div>
        </details>
        {c.status === 'pending' && !issue && !eligible && <p role="alert">请核对执行者、独立审查和检查结果，当前无法{authorize ? '授权合入' : '批准'}。</p>}
      </>}
      {typeof c.reason === 'string' && c.reason && <p role="alert">{redact(c.reason)}</p>}
      {c.status === 'blocked' && <p>{auth}</p>}
      {(controls.notice || error) && <p role="alert">{controls.notice || error}</p>}
      {!merged && <button type="button" className={secondary} disabled={disabled || !task}
        onClick={() => void controls.run(c)}>{request?.busy ? '核对中…' : '刷新核对'}</button>}
    </article>
  );
}

export function ChangeApprovals({ controls, task }: { controls: ChangeControls; task?: Task }) {
  const items = controls.changes.filter((item) => !task || item.taskId === task.id);
  if (!task && !items.length) return null;
  return (
    <section aria-label="变更审批" className="grid shrink-0 min-w-0 gap-2 text-xs leading-relaxed text-content-primary">
      {task ? <TrackChange task={task} controls={controls} /> : <h3 className="font-medium">变更审批</h3>}
      {items.map((item) => <ChangeCard key={item.id} item={item} controls={controls} />)}
    </section>
  );
}
