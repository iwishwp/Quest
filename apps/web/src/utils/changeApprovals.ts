import type { AssistantState, ChangeApproval, Task } from '@quest/protocol';
import { getTaskPinnedProfiles } from './agentProfiles';
import type {
  DesktopChangeApprovalResult,
  DesktopRetryPendingRevocationResult,
  DesktopTrackChangeResult,
  QuestDesktopBridge,
} from './desktopBridge';
import { hasRedactionOrTruncation, redactDispatchText } from './operationApprovals';

export function changesOf(state: AssistantState) {
  return Array.isArray(state.changeApprovals) ? state.changeApprovals : undefined;
}

export function sameTarget(a: ChangeApproval, b: ChangeApproval) {
  return a.id === b.id && a.taskId === b.taskId && a.url === b.url && a.provider === b.provider &&
    a.repository === b.repository && a.number === b.number && a.executorProfileId === b.executorProfileId;
}

function samePolicy(a: ChangeApproval, b: ChangeApproval) {
  return (a.mergeIdentityMode ?? 'agent_profile') === (b.mergeIdentityMode ?? 'agent_profile') &&
    (a.mergePolicyRevision ?? 0) === (b.mergePolicyRevision ?? 0);
}

function reconcile(old: ChangeApproval | undefined, next: ChangeApproval) {
  if (!old) return next;
  if (old.revision > next.revision && sameTarget(old, next)) return old;
  const policyChanged = !samePolicy(old, next);
  const validPolicyRetrack =
    policyChanged &&
    next.revision > old.revision &&
    (old.status === 'blocked' || old.status === 'stale') &&
    (next.status === 'pending' || next.status === 'merged');
  const conflict = !sameTarget(old, next) || (policyChanged && !validPolicyRetrack) || (old.revision === next.revision &&
    (old.headSha !== next.headSha || old.baseSha !== next.baseSha || old.baseRef !== next.baseRef ||
      old.status !== next.status || old.checks !== next.checks || old.independentReview !== next.independentReview ||
      old.mergeable !== next.mergeable || old.approvedBy !== next.approvedBy ||
      old.title !== next.title || old.reason !== next.reason || !!old.merged !== !!next.merged ||
      old.review !== next.review || old.impact !== next.impact || old.executorName !== next.executorName ||
      old.mergeActorLabel !== next.mergeActorLabel));
  if (conflict) {
    return { ...old, revision: Math.max(old.revision, next.revision), status: 'blocked' as const, reason: '变更关联不一致，请重新核对。' };
  }
  return old.revision === next.revision ? old : next;
}

export function upsertChange(state: AssistantState, change: ChangeApproval, existingOnly = false): AssistantState {
  const items = changesOf(state) ?? [];
  if (!change?.id || !Number.isSafeInteger(change.revision)) return state;
  const old = items.find((item) => item.id === change.id);
  if (!old && existingOnly) return state;
  change = reconcile(old, change);
  if (old === change) return state;
  return { ...state, changeApprovals: [change, ...items.filter((item) => item.id !== change.id)] };
}

export function restoreChanges(previous: AssistantState, snapshot: AssistantState): AssistantState {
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
  return profiles.filter((profile) => {
    const members = task.participants.filter((p) => p.type === 'agent_role' && p.id === profile.id);
    return profiles.filter((p) => p.id === profile.id).length === 1 &&
      members.length === 1 && members[0].name === profile.name;
  });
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
    (c.mergeIdentityMode === undefined || c.mergeIdentityMode === 'human' || c.mergeIdentityMode === 'agent_profile') &&
    (c.mergePolicyRevision === undefined || (Number.isSafeInteger(c.mergePolicyRevision) && c.mergePolicyRevision >= 0)) &&
    (c.mergeActorLabel === undefined || complete(c.mergeActorLabel)) &&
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

export function matchesResponse(
  input: ChangeApproval,
  reply: ChangeApproval,
  approving: boolean,
  approveAction?: 'approve_and_merge' | 'approve_only',
) {
  if (!sameTarget(input, reply) || !samePolicy(input, reply) || reply.revision < input.revision) return false;
  if (!approving) return true;
  if (reply.revision === input.revision ||
      reply.headSha !== input.headSha || reply.baseRef !== input.baseRef) return false;
  if (approveAction === 'approve_only') {
    return reply.status === 'merged' ? !!receipt(reply) : reply.baseSha === input.baseSha;
  }
  if (reply.status === 'pending') return false;
  // 平台完成合入后回读的目标分支可能已经前移。
  return reply.status === 'merged' ? !!receipt(reply) : reply.baseSha === input.baseSha;
}

export type DesktopChangeApprovalRoute = 'desktop_protected' | 'legacy_direct';

/**
 * Selects protected Desktop Main confirmation + broker decision registration for GitHub PRs
 * when running inside Quest Desktop with the narrow confirmation IPC.
 * Ordinary Web browsers, legacy Desktop shells, and GitLab MRs stay on the existing path.
 */
export function resolveDesktopTrackChangeRoute(
  url: string,
  bridge?: QuestDesktopBridge | null,
): DesktopChangeApprovalRoute {
  const link = changeLink(url);
  if (
    link?.hostname === 'github.com' &&
    bridge?.isDesktop === true &&
    typeof bridge.prepareAndTrackChange === 'function'
  ) {
    return 'desktop_protected';
  }
  return 'legacy_direct';
}

export function normalizeDesktopTrackChangeResult(
  raw: unknown,
): DesktopTrackChangeResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'failed', message: '未能确认追踪，请核对地址和服务状态。' };
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.status === 'tracked' &&
    obj.change &&
    typeof obj.change === 'object' &&
    !Array.isArray(obj.change) &&
    typeof obj.reviewerProfileId === 'string' &&
    obj.reviewerProfileId.trim().length > 0 &&
    obj.reviewerProfileId.length <= 128
  ) {
    return {
      status: 'tracked',
      change: obj.change as Record<string, unknown>,
      reviewerProfileId: obj.reviewerProfileId.trim(),
    };
  }
  if (
    obj.status === 'cancelled' ||
    obj.status === 'unavailable' ||
    obj.status === 'locked' ||
    obj.status === 'drifted' ||
    obj.status === 'rejected' ||
    obj.status === 'failed'
  ) {
    const message =
      typeof obj.message === 'string' && obj.message.trim().length > 0 && obj.message.length <= 400
        ? redactDispatchText(obj.message.trim())
        : '本次 PR 追踪未完成，请刷新核对。';
    const code =
      typeof obj.code === 'string' && obj.code.trim().length > 0 && obj.code.length <= 64
        ? obj.code.trim()
        : undefined;
    return {
      status: obj.status,
      ...(code ? { code } : {}),
      message,
    };
  }
  return { status: 'failed', message: '未能确认追踪，请核对地址和服务状态。' };
}

export function resolveDesktopChangeApprovalRoute(
  item: Pick<ChangeApproval, 'provider'>,
  bridge?: QuestDesktopBridge | null,
): DesktopChangeApprovalRoute {
  if (
    item.provider === 'github' &&
    bridge?.isDesktop === true &&
    typeof bridge.confirmAndApproveChange === 'function'
  ) {
    return 'desktop_protected';
  }
  return 'legacy_direct';
}

export function normalizeDesktopChangeApprovalResult(
  raw: unknown,
): DesktopChangeApprovalResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'uncertain', message: '审批请求结果待核实，请刷新核对。' };
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.status === 'approved' &&
    (obj.action === 'approve_only' || obj.action === 'approve_and_merge') &&
    obj.change &&
    typeof obj.change === 'object' &&
    !Array.isArray(obj.change)
  ) {
    return {
      status: 'approved',
      action: obj.action,
      change: obj.change as Record<string, unknown>,
    };
  }
  if (
    obj.status === 'cancelled' ||
    obj.status === 'unavailable' ||
    obj.status === 'locked' ||
    obj.status === 'drifted' ||
    obj.status === 'rejected' ||
    obj.status === 'uncertain' ||
    obj.status === 'failed'
  ) {
    const message =
      typeof obj.message === 'string' && obj.message.trim().length > 0 && obj.message.length <= 400
        ? redactDispatchText(obj.message.trim())
        : '本次变更审批未完成，请刷新核对。';
    const code =
      typeof obj.code === 'string' && obj.code.trim().length > 0 && obj.code.length <= 64
        ? obj.code.trim()
        : undefined;
    const pendingRevision =
      code === 'REVOKE_PENDING_RECONCILE' &&
      typeof obj.pendingRevision === 'number' &&
      Number.isSafeInteger(obj.pendingRevision) &&
      obj.pendingRevision >= 0
        ? obj.pendingRevision
        : undefined;
    return {
      status: obj.status,
      ...(code ? { code } : {}),
      ...(pendingRevision !== undefined ? { pendingRevision } : {}),
      message,
    };
  }
  return { status: 'uncertain', message: '审批请求结果待核实，请刷新核对。' };
}

export function normalizeDesktopRetryRevocationResult(
  raw: unknown,
): DesktopRetryPendingRevocationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'uncertain', message: '撤销核对结果未知，请稍后重试精确撤销。' };
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.status === 'revoked' ||
    obj.status === 'already_resolved' ||
    obj.status === 'uncertain' ||
    obj.status === 'locked' ||
    obj.status === 'cancelled' ||
    obj.status === 'unavailable' ||
    obj.status === 'rejected' ||
    obj.status === 'failed'
  ) {
    const message =
      typeof obj.message === 'string' && obj.message.trim().length > 0 && obj.message.length <= 400
        ? redactDispatchText(obj.message.trim())
        : '撤销核对未完成，请稍后重试。';
    const code =
      typeof obj.code === 'string' && obj.code.trim().length > 0 && obj.code.length <= 64
        ? obj.code.trim()
        : undefined;
    const pendingRevision =
      code === 'REVOKE_PENDING_RECONCILE' &&
      typeof obj.pendingRevision === 'number' &&
      Number.isSafeInteger(obj.pendingRevision) &&
      obj.pendingRevision >= 0
        ? obj.pendingRevision
        : undefined;
    return {
      status: obj.status,
      ...(code ? { code } : {}),
      ...(pendingRevision !== undefined ? { pendingRevision } : {}),
      message,
    };
  }
  return { status: 'uncertain', message: '撤销核对结果未知，请稍后重试精确撤销。' };
}
