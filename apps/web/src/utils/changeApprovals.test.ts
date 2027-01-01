import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantState, ChangeApproval, Task } from '@quest/protocol';
import {
  canApprove, changeLink, changesOf, displayableChange, matchesResponse,
  normalizeDesktopChangeApprovalResult, normalizeDesktopRetryRevocationResult,
  normalizeDesktopTrackChangeResult, receipt, resolveDesktopChangeApprovalRoute,
  resolveDesktopTrackChangeRoute, restoreChanges, reviewIssue, upsertChange,
} from './changeApprovals';

const empty: AssistantState = {
  config: null, conversations: [], capabilities: [], sessions: [], messagesByConversation: {},
};
const task = {
  id: 'one', participants: [{ id: 'agent', type: 'agent_role', name: '执行者' }],
  memberProfiles: [{ id: 'agent', runtimeKind: 'codex', revision: 1, name: '执行者' }],
} as Task;
const change: ChangeApproval = {
  id: 'a', taskId: task.id, provider: 'github', repository: 'owner/demo', number: 12,
  url: 'https://github.com/owner/demo/pull/12', title: '更新文档', baseRef: 'main',
  baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), review: '已核对', impact: '文档',
  independentReview: 'passed', checks: 'pending', mergeable: true, status: 'pending',
  executorProfileId: 'agent', executorName: '执行者', revision: 1,
};

test('只允许核对完整且关联当前任务执行者的 PR 或 MR', () => {
  assert.ok(canApprove(change, task));
  assert.ok(canApprove({ ...change, provider: 'gitlab', repository: 'a/b/c',
    url: 'https://gitlab.com/a/b/c/-/merge_requests/12' }, task));
  for (const patch of [
    { review: '[已脱敏]' }, { impact: '[TRUNCATED]' }, { review: '…' },
    { headSha: '' }, { impact: '' }, { review: '' }, { baseSha: 'abc' }, { revision: -1 },
    { executorProfileId: 'other' }, { executorName: 'other' }, { taskId: 'other' },
    { repository: 'x' }, { number: 13 }, { provider: 'gitlab' }, { approvedBy: 'me' },
    { independentReview: 'unknown' }, { checks: 'failed' }, { checks: 'unknown' },
    { status: 'stale' }, { status: 'confirming' }, { status: 'blocked' },
  ] satisfies Partial<ChangeApproval>[]) assert.equal(canApprove({ ...change, ...patch }, task), false);
  assert.equal(canApprove(change, { ...task, memberProfiles: [] }), false);
  for (const url of ['javascript:void(0)', change.url + '?query', 'https://name@host/a/b/pull/1']) {
    assert.equal(changeLink(url), undefined);
  }
});

test('重连、旧响应、重复事件不回退版本或恢复被收回的卡片', () => {
  const first = upsertChange(empty, change);
  const next = upsertChange(first, { ...change, revision: 2, status: 'stale' });
  assert.equal(upsertChange(next, change, true), next);
  assert.deepEqual(restoreChanges(next, first), next);
  assert.equal(changesOf(restoreChanges(next, empty)), undefined);
  assert.equal(upsertChange(empty, change, true), empty);
  assert.equal(changesOf(upsertChange(next, { ...change, taskId: 'two', revision: 3 }))?.[0].status, 'blocked');
});

test('同版本冲突和重连时相同 ID 换仓库都不能恢复批准入口', () => {
  const stale = upsertChange(empty, { ...change, status: 'stale', revision: 2 });
  const other = { ...change, repository: 'owner/else', url: 'https://github.com/owner/else/pull/12' };
  const restored = restoreChanges(stale, { ...empty, changeApprovals: [other] });
  assert.equal(changesOf(restored)?.[0].status, 'blocked');
  const conflict = { ...change, headSha: 'c'.repeat(40) };
  const duplicate = restoreChanges(empty, { ...empty, changeApprovals: [change, conflict] });
  assert.equal(changesOf(duplicate)?.length, 1);
  assert.equal(changesOf(duplicate)?.[0].status, 'blocked');
});

test('回执需要已合入状态与同仓库匹配链接', () => {
  const merged = { by: '执行者', at: 1000, sha: 'c'.repeat(40), url: change.url };
  assert.equal(receipt({ ...change, merged }), undefined);
  const done = { ...change, status: 'merged' as const };
  assert.equal(receipt(done), undefined);
  assert.equal(receipt({ ...done, merged }), merged);
  assert.equal(receipt({ ...done, merged: { ...merged, url: 'https://other.example' } }), undefined);
});

test('只接受 github.com PR 和 gitlab.com MR，仓库路径和编号与服务端一致', () => {
  for (const url of [
    'https://github.com.example/a/b/pull/1', 'https://gitlab.example/a/b/-/merge_requests/1',
    'https://github.com/a/b/c/pull/1', 'https://github.com/a/b/-/merge_requests/1',
    'https://gitlab.com/a/b/pull/1', 'https://gitlab.com/a/.../b/-/merge_requests/1',
    'https://github.com/a/b/pull/9007199254740992', 'https://gitlab.com/a/b/-/merge_requests/01',
  ]) assert.equal(changeLink(url), undefined);
});

const pending: ChangeApproval[] = [
  { ...change, mergeable: false },
  { ...change, mergeable: false, provider: 'gitlab', repository: 'team/sub/demo',
    url: 'https://gitlab.com/team/sub/demo/-/merge_requests/12' },
];

for (const item of pending) {
  test(item.provider + ' 尚不能合入时仍可本人审批，其他门禁保持生效', () => {
    assert.ok(canApprove(item, task));
    const incomplete = { ...item };
    Reflect.deleteProperty(incomplete, 'mergeable');
    assert.equal(canApprove(incomplete, task), false);
    assert.ok(canApprove({ ...item, checks: 'passed' }, task));
    for (const patch of [
      { checks: 'unknown' }, { checks: 'failed' },
      { independentReview: 'failed' }, { status: 'stale' }, { reason: '待核实' },
    ] satisfies Partial<ChangeApproval>[]) assert.equal(canApprove({ ...item, ...patch }, task), false);
  });
}

for (const item of pending) {
  test(item.provider + ' 合入回执独立核对，允许目标分支前移和审查资料清空', () => {
    const merged = { by: 'merge-bot', at: 1700000000000, sha: 'c'.repeat(40), url: item.url };
    const done: ChangeApproval = {
      ...item, revision: 2, status: 'merged', merged, baseSha: merged.sha,
      checks: 'unknown', independentReview: 'unknown', review: '', impact: '',
    };
    assert.equal(receipt(done), merged);
    assert.ok(matchesResponse(item, done, true));
    assert.equal(canApprove(done, task), false);
    for (const patch of [
      { baseRef: 'other' }, { headSha: merged.sha }, { merged: undefined },
      { merged: { ...merged, url: 'https://example.com' } }, { merged: { ...merged, sha: 'bad' } },
      { status: 'confirming', merged: undefined },
    ] satisfies Partial<ChangeApproval>[]) assert.equal(matchesResponse(item, { ...done, ...patch }, true), false);
  });

  test(item.provider + ' 无报告与不安全报告分别提示，均不能批准', () => {
    const missing = { ...item, review: '', impact: '' };
    assert.ok(displayableChange(missing));
    assert.match(reviewIssue(missing)!, /缺少/);
    assert.equal(canApprove(missing, task), false);
    const unsafe = { ...item, review: 'token=synthetic', impact: '' };
    assert.match(reviewIssue(unsafe)!, /已隐藏/);
    assert.equal(canApprove(unsafe, task), false);
  });
}

for (const item of pending) {
  test(item.provider + ' 平台已批准时只允许本人显式授权合入', () => {
    const approved = { ...item, approvedBy: 'owner' };
    assert.equal(canApprove(approved, task), false);
    assert.ok(canApprove(approved, task, 'authorize'));
    assert.equal(canApprove(item, task, 'authorize'), false);
    for (const patch of [
      { approvedBy: '' }, { approvedBy: '[已脱敏]' }, { review: '' }, { impact: '' },
      { status: 'stale' }, { status: 'waiting_checks' }, { independentReview: 'unknown' },
      { checks: 'failed' }, { checks: 'unknown' }, { executorProfileId: 'other' },
    ] satisfies Partial<ChangeApproval>[]) {
      assert.equal(canApprove({ ...approved, ...patch }, task, 'authorize'), false);
    }
  });
}

test('项目合入身份策略字段校验、策略变更冲突阻断与仅批准响应核对', () => {
  const humanCard: ChangeApproval = {
    ...change,
    mergeIdentityMode: 'human',
    mergeActorLabel: 'owner-login',
  };
  assert.ok(displayableChange(humanCard));
  assert.ok(canApprove(humanCard, task));
  assert.equal(displayableChange({ ...humanCard, mergeActorLabel: '[已脱敏]' }), false);

  // Switching mergeIdentityMode or mergePolicyRevision on an active card blocks reconciliation;
  // deliberate re-track after blocked/stale with bumped revision and new policy revision is allowed.
  const first = upsertChange(empty, { ...humanCard, mergePolicyRevision: 1 });
  const switched = upsertChange(first, { ...humanCard, revision: 2, mergeIdentityMode: 'agent_profile' });
  assert.equal(changesOf(switched)?.[0].status, 'blocked');
  const abaSwitched = upsertChange(first, { ...humanCard, revision: 2, mergePolicyRevision: 3 });
  assert.equal(changesOf(abaSwitched)?.[0].status, 'blocked');
  const retracked = upsertChange(abaSwitched, {
    ...humanCard,
    revision: 3,
    status: 'pending',
    mergePolicyRevision: 3,
  });
  assert.equal(changesOf(retracked)?.[0].status, 'pending');
  assert.equal(changesOf(retracked)?.[0].mergePolicyRevision, 3);

  // approve_only response returning pending with approvedBy is accepted; approve_and_merge still rejects pending.
  const approvedOnlyReply: ChangeApproval = { ...humanCard, revision: 2, status: 'pending', approvedBy: 'owner-login' };
  assert.equal(matchesResponse(humanCard, approvedOnlyReply, true, 'approve_only'), true);
  assert.equal(matchesResponse(humanCard, approvedOnlyReply, true, 'approve_and_merge'), false);
});

test('Desktop GitHub 变更走受保护确认路由，普通 Web、旧桌面端和 GitLab 保持原边界', () => {
  const desktopBridge = {
    isDesktop: true as const,
    platform: 'linux',
    confirmAndApproveChange: async () => ({ status: 'cancelled' as const, message: '已取消' }),
  };
  const legacyDesktopBridge = {
    isDesktop: true as const,
    platform: 'linux',
  };
  assert.equal(resolveDesktopChangeApprovalRoute(change, desktopBridge), 'desktop_protected');
  assert.equal(resolveDesktopChangeApprovalRoute(change, undefined), 'legacy_direct');
  assert.equal(resolveDesktopChangeApprovalRoute(change, legacyDesktopBridge), 'legacy_direct');
  assert.equal(
    resolveDesktopChangeApprovalRoute({ provider: 'gitlab' }, desktopBridge),
    'legacy_direct',
  );

  assert.equal(normalizeDesktopChangeApprovalResult(null).status, 'uncertain');
  assert.equal(normalizeDesktopChangeApprovalResult({ status: 'cancelled', message: '已取消' }).status, 'cancelled');
  const approved = normalizeDesktopChangeApprovalResult({
    status: 'approved',
    action: 'approve_only',
    change: { ...change, revision: 2, approvedBy: 'owner' },
  });
  assert.equal(approved.status, 'approved');

  assert.equal(normalizeDesktopRetryRevocationResult(null).status, 'uncertain');
  assert.equal(
    normalizeDesktopRetryRevocationResult({ status: 'already_resolved', code: 'NO_PENDING_REVOKE', message: '已清理' }).status,
    'already_resolved',
  );
  assert.equal(
    normalizeDesktopRetryRevocationResult({ status: 'revoked', code: 'PREVIOUS_DECISION_REVOKED', message: '已确认撤销' }).status,
    'revoked',
  );

  // pendingRevision is preserved strictly for REVOKE_PENDING_RECONCILE with safe non-negative integers
  const revokePending = normalizeDesktopChangeApprovalResult({
    status: 'uncertain',
    code: 'REVOKE_PENDING_RECONCILE',
    pendingRevision: 5,
    message: '修订 r5 撤销待核对',
  });
  assert.equal(revokePending.status, 'uncertain');
  assert.equal(revokePending.pendingRevision, 5);

  const otherSession = normalizeDesktopChangeApprovalResult({
    status: 'uncertain',
    code: 'REVOKE_PENDING_OTHER_SESSION',
    pendingRevision: 5,
    message: '其他会话撤销待核对',
  });
  assert.equal(otherSession.status, 'uncertain');
  assert.equal('pendingRevision' in otherSession ? otherSession.pendingRevision : undefined, undefined);

  const badPendingRev = normalizeDesktopChangeApprovalResult({
    status: 'uncertain',
    code: 'REVOKE_PENDING_RECONCILE',
    pendingRevision: -1,
    message: '无效版本',
  });
  assert.equal(badPendingRev.status, 'uncertain');
  assert.equal('pendingRevision' in badPendingRev ? badPendingRev.pendingRevision : undefined, undefined);

  // Desktop GitHub PR tracking routes through prepareAndTrackChange; Web / legacy / GitLab keep direct route
  const trackBridge = {
    isDesktop: true as const,
    platform: 'linux',
    prepareAndTrackChange: async () => ({ status: 'cancelled' as const, message: '已取消' }),
  };
  assert.equal(
    resolveDesktopTrackChangeRoute('https://github.com/owner/demo/pull/12', trackBridge),
    'desktop_protected',
  );
  assert.equal(
    resolveDesktopTrackChangeRoute('https://gitlab.com/owner/demo/-/merge_requests/12', trackBridge),
    'legacy_direct',
  );
  assert.equal(
    resolveDesktopTrackChangeRoute('https://github.com/owner/demo/pull/12', undefined),
    'legacy_direct',
  );
  assert.equal(
    resolveDesktopTrackChangeRoute('https://github.com/owner/demo/pull/12', legacyDesktopBridge),
    'legacy_direct',
  );
  assert.equal(normalizeDesktopTrackChangeResult(null).status, 'failed');
  assert.equal(
    normalizeDesktopTrackChangeResult({ status: 'tracked', change, reviewerProfileId: 'mingjian_a' }).status,
    'tracked',
  );
  assert.equal(
    normalizeDesktopTrackChangeResult({ status: 'tracked', change, reviewerProfileId: '' }).status,
    'failed',
  );
});
