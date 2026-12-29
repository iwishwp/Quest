import type { QuestClient } from '@quest/client';
import type { AssistantState, Task } from '@quest/protocol';
import { getTaskPinnedProfiles } from './agentProfiles';
import { hasRedactionOrTruncation, redactDispatchText } from './operationApprovals';

// M3.6.5 integration seam. Replace with @quest/protocol and QuestClient exports.
export interface ChangeApproval {
  provider: 'github' | 'gitlab';
  repository: string;
  number: number;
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
  id: string;
  taskId: string;
  executorProfileId: string;
  executorName: string;
  status: 'pending' | 'confirming' | 'waiting_checks' | 'blocked' | 'merging' | 'merged' | 'stale';
  revision: number;
  reason?: string;
}

export interface TrackInput {
  taskId: string;
  url: string;
  executorProfileId: string;
  clientMsgId: string;
}

interface ChangeClient {
  trackChange(input: TrackInput): Promise<ChangeApproval>;
  approveChange(id: string, input: {
    expectedRevision: number; expectedHeadSha: string; clientMsgId: string;
  }): Promise<ChangeApproval>;
  refreshChange(id: string): Promise<ChangeApproval>;
}

export function changeClient(client: QuestClient | null) {
  const api = client as (QuestClient & Partial<ChangeClient>) | null;
  return typeof api?.trackChange === 'function' && typeof api.approveChange === 'function' &&
    typeof api.refreshChange === 'function' ? api as ChangeClient : undefined;
}

type State = AssistantState & { changeApprovals?: ChangeApproval[] };

export function changesOf(state: State) {
  return Array.isArray(state.changeApprovals) ? state.changeApprovals : undefined;
}

export function sameTarget(a: ChangeApproval, b: ChangeApproval) {
  return a.id === b.id && a.taskId === b.taskId && a.url === b.url && a.provider === b.provider &&
    a.repository === b.repository && a.number === b.number && a.executorProfileId === b.executorProfileId;
}

function reconcile(old: ChangeApproval | undefined, next: ChangeApproval) {
  if (!old) return next;
  if (old.revision > next.revision && sameTarget(old, next)) return old;
  const conflict = !sameTarget(old, next) || (old.revision === next.revision &&
    (old.headSha !== next.headSha || old.baseSha !== next.baseSha || old.baseRef !== next.baseRef ||
      old.status !== next.status || old.checks !== next.checks || old.independentReview !== next.independentReview ||
      old.mergeable !== next.mergeable || old.approvedBy !== next.approvedBy ||
      old.title !== next.title || old.reason !== next.reason || !!old.merged !== !!next.merged ||
      old.review !== next.review || old.impact !== next.impact || old.executorName !== next.executorName));
  if (conflict) {
    return { ...old, revision: Math.max(old.revision, next.revision), status: 'blocked' as const, reason: '变更关联不一致，请重新核对。' };
  }
  return old.revision === next.revision ? old : next;
}

export function upsertChange(state: State, change: ChangeApproval, existingOnly = false): State {
  const items = changesOf(state) ?? [];
  if (!change?.id || !Number.isSafeInteger(change.revision)) return state;
  const old = items.find((item) => item.id === change.id);
  if (!old && existingOnly) return state;
  change = reconcile(old, change);
  if (old === change) return state;
  return { ...state, changeApprovals: [change, ...items.filter((item) => item.id !== change.id)] };
}

export function restoreChanges(previous: State, snapshot: State): State {
  const changes = changesOf(snapshot);
  if (!changes) return snapshot;
  const known = new Map(changesOf(previous)?.map((item) => [item.id, item]));
  const visible = new Map<string, ChangeApproval>();
  for (const item of changes) {
    if (!item?.id) continue;
    visible.set(item.id, reconcile(visible.get(item.id) ?? known.get(item.id), item));
  }
  return { ...snapshot, changeApprovals: [...visible.values()] };
}

function complete(value: unknown): value is string {
  return typeof value === 'string' && !hasRedactionOrTruncation(value.trim()) &&
    redactDispatchText(value) === value &&
    !/[\u202a-\u202e\u2066-\u2069]/.test(value);
}

export function changeLink(raw: string) {
  if (!complete(raw)) return;
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(raw) ??
    /^https:\/\/gitlab\.com\/([\w.-]+(?:\/[\w.-]+)+)\/-\/merge_requests\/([1-9]\d*)$/.exec(raw);
  if (!match || !Number.isSafeInteger(Number(match[2])) || match[1].split('/').some((part) => /^\.+$/.test(part))) return;
  return new URL(raw);
}

export function executors(task: Task) {
  const profiles = getTaskPinnedProfiles(task);
  return profiles.filter((profile) =>
    profiles.filter((p) => p.id === profile.id).length === 1 &&
    task.participants.some((p) => p.type === 'agent_role' && p.id === profile.id));
}

const sha = (value: string) => typeof value === 'string' && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value);

export function reviewIssue(c: ChangeApproval) {
  const fields = [c.review, c.impact];
  if (fields.some((text) => typeof text !== 'string' || (text.trim() && !complete(text)))) {
    return '审查资料含敏感、脱敏或截断内容，已隐藏。请核对完整报告。';
  }
  if (!c.review.trim() || !c.impact.trim()) return '缺少独立审查报告或影响说明，请补齐后刷新核对。';
}

export function displayableChange(c: ChangeApproval) {
  const path = c.provider === 'github' ? 'pull' : '-/merge_requests';
  return (c.provider === 'github' || c.provider === 'gitlab') &&
    [c.id, c.taskId, c.executorProfileId, c.executorName, c.repository, c.title, c.baseRef].every(complete) &&
    Number.isSafeInteger(c.number) && Number.isSafeInteger(c.revision) && c.revision > 0 &&
    changeLink(c.url)?.pathname === '/' + c.repository + '/' + path + '/' + c.number &&
    (c.reason === undefined || typeof c.reason === 'string') &&
    (c.approvedBy === undefined || complete(c.approvedBy)) &&
    sha(c.headSha) && sha(c.baseSha) && typeof c.mergeable === 'boolean' &&
    ['pending', 'passed', 'failed', 'unknown'].includes(c.checks) &&
    ['passed', 'failed', 'unknown'].includes(c.independentReview);
}

export function canApprove(c: ChangeApproval, task?: Task, action: 'approve' | 'authorize' = 'approve') {
  // 两个平台都可能要求先有本人审批，之后才会允许合入。
  return displayableChange(c) && !reviewIssue(c) && task?.id === c.taskId && executors(task).some((p) =>
    p.id === c.executorProfileId && p.name === c.executorName) &&
    c.status === 'pending' && !c.reason && c.merged === undefined &&
    (action === 'authorize' ? c.approvedBy !== undefined : c.approvedBy === undefined) &&
    c.independentReview === 'passed' && (c.checks === 'passed' || c.checks === 'pending');
}

export function receipt(c: ChangeApproval) {
  const m = c.merged;
  if (!m || c.status !== 'merged' || !displayableChange(c) || !complete(m.by) || !sha(m.sha) ||
    !Number.isSafeInteger(m.at) || m.at <= 0 || !Number.isFinite(new Date(m.at).getTime())) return;
  const prefix = c.provider === 'github' ? 'commit/' : '-/commit/';
  if (m.url === c.url || m.url === new URL(c.url).origin + '/' + c.repository + '/' + prefix + m.sha) return m;
}

export function matchesResponse(input: ChangeApproval, reply: ChangeApproval, approving: boolean) {
  if (!sameTarget(input, reply) || reply.revision < input.revision) return false;
  if (!approving) return true;
  if (reply.revision === input.revision || reply.status === 'pending' ||
      reply.headSha !== input.headSha || reply.baseRef !== input.baseRef) return false;
  // 平台完成合入后回读的目标分支可能已经前移。
  return reply.status === 'merged' ? !!receipt(reply) : reply.baseSha === input.baseSha;
}
