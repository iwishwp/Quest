import assert from 'node:assert/strict';
import test from 'node:test';
import type { OperationApprovalTicket, Project, Task } from '@quest/protocol';
import {
  formatApprovalParamsSummary,
  getApprovalBlockers,
  getApprovalStatusMeta,
  getApprovalsForTask,
  getCredentialGuidance,
  getOperationDisplayMeta,
  isAlreadyResolvedApprovalError,
  isCredentialRelatedFailure,
  mergeOperationApprovalsList,
  redactSensitiveText,
  resolveApprovalTargetSummary,
  sortOperationApprovals,
  upsertOperationApproval,
  verifyDispatchReview,
} from './operationApprovals';

function makeTicket(overrides: Partial<OperationApprovalTicket> = {}): OperationApprovalTicket {
  return {
    id: 'apr_1',
    operationId: 'project.clone',
    requesterKind: 'external_agent',
    requesterId: 'agent_1',
    requesterName: 'Synthesized Agent',
    scopeKind: 'quest',
    paramsFingerprint: 'abcdef1234567890',
    paramsSummary: {
      remoteUrl: 'https://example.com/org/repo.git',
      targetPath: '/tmp/work/repo',
      name: 'demo-repo',
    },
    status: 'pending',
    createdAt: 1000,
    ...overrides,
  };
}

const sampleProjects: Project[] = [
  {
    id: 'proj_1',
    name: 'Quest Core',
    rootPath: '/tmp/quest-core',
    isGitRepo: true,
    createdAt: 100,
    updatedAt: 100,
  },
];

const sampleTasks: Task[] = [
  {
    id: 'task_1',
    code: 'Q-01',
    projectId: 'proj_1',
    tags: ['需求'],
    title: '审批交互验证',
    description: '',
    status: 'in_progress',
    participants: [],
    steps: [],
    artifacts: [],
    createdAt: 200,
    updatedAt: 200,
  },
  {
    id: 'task_2',
    code: 'Q-02',
    tags: [],
    title: '独立任务',
    description: '',
    status: 'todo',
    participants: [],
    steps: [],
    artifacts: [],
    createdAt: 300,
    updatedAt: 300,
  },
];

test('distinguishes approved, executing, interrupted, succeeded, legacy consumed (unknown), rejected, and failed', () => {
  const pending = getApprovalStatusMeta('pending');
  const approved = getApprovalStatusMeta('approved');
  const revoked = getApprovalStatusMeta('revoked');
  const expired = getApprovalStatusMeta('expired');
  const executing = getApprovalStatusMeta('executing');
  const interrupted = getApprovalStatusMeta('interrupted');
  const succeeded = getApprovalStatusMeta('succeeded');
  const consumed = getApprovalStatusMeta('consumed');
  const rejected = getApprovalStatusMeta('rejected');
  const failed = getApprovalStatusMeta('failed');

  assert.equal(pending.isActionable, true);
  assert.equal(approved.isActionable, false);
  assert.equal(revoked.isActionable, false);
  assert.equal(expired.isActionable, false);
  assert.equal(executing.isActionable, false);
  assert.equal(interrupted.isActionable, false);
  assert.match(approved.label, /已批准/);
  assert.match(approved.detail, /24 小时/);
  assert.match(revoked.label, /已撤销/);
  assert.match(revoked.detail, /新请求/);
  assert.match(expired.label, /已过期/);
  assert.match(expired.detail, /24 小时/);
  assert.match(executing.label, /执行中/);
  assert.match(executing.detail, /尚未确认/);
  assert.match(interrupted.label, /执行中断/);
  assert.match(interrupted.label, /结果未知/);
  assert.match(interrupted.detail, /不会自动重放/);
  assert.match(succeeded.label, /执行成功/);
  assert.match(consumed.label, /结果未知/);
  assert.ok(!consumed.label.includes('执行完成') && !consumed.label.includes('成功'));
  assert.match(rejected.label, /已拒绝/);
  assert.match(failed.label, /执行失败/);
});

test('redacts sensitive keys, tokens, and URL credentials in params summary and text', () => {
  const formatted = formatApprovalParamsSummary({
    remoteUrl: 'https://alice:super_secret_pw@git.example.com/org/private.git',
    password: 'plain-password',
    personalPat: 'glpat-1234567890abcdef',
    targetPath: '/tmp/repo',
    note: 'token qhs_abcdef123456 and ghp_1234567890abcdef',
  });

  const byKey = Object.fromEntries(formatted.map((entry) => [entry.key, entry]));
  assert.equal(byKey.password.value, '[已脱敏]');
  assert.equal(byKey.password.redacted, true);
  assert.equal(byKey.personalPat.value, '[已脱敏]');
  assert.equal(byKey.remoteUrl.value, 'https://[已脱敏]@git.example.com/org/private.git');
  assert.equal(byKey.remoteUrl.redacted, true);
  assert.equal(byKey.targetPath.value, '/tmp/repo');
  assert.equal(byKey.targetPath.redacted, false);
  assert.ok(!byKey.note.value.includes('qhs_abcdef123456'));
  assert.ok(!byKey.note.value.includes('ghp_1234567890abcdef'));
  assert.equal(
    redactSensitiveText('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'),
    '[已脱敏]',
  );
});

test('matches approvals to the right task without leaking across tasks and flags taskless project requests', () => {
  const taskTicket = makeTicket({
    id: 'apr_task',
    operationId: 'task.update_status',
    scopeKind: 'task',
    targetId: 'task_1',
    paramsSummary: { status: 'done' },
  });
  const projectTicket = makeTicket({
    id: 'apr_proj',
    operationId: 'project.remove',
    scopeKind: 'project',
    targetId: 'proj_1',
    paramsSummary: {},
  });
  const questCloneTicket = makeTicket({
    id: 'apr_clone',
    operationId: 'project.clone',
    scopeKind: 'quest',
    paramsSummary: { remoteUrl: 'https://example.com/a.git', targetPath: '/tmp/a' },
  });

  const all = [taskTicket, projectTicket, questCloneTicket];
  const forTask1 = getApprovalsForTask(all, sampleTasks[0]);
  const forTask2 = getApprovalsForTask(all, sampleTasks[1]);

  assert.deepEqual(
    forTask1.map((t) => t.id),
    ['apr_task', 'apr_proj'],
  );
  assert.deepEqual(forTask2, []);

  const taskSummary = resolveApprovalTargetSummary(taskTicket, sampleTasks, sampleProjects);
  assert.equal(taskSummary.isTaskless, false);
  assert.equal(taskSummary.targetLabel, 'Q-01 审批交互验证');

  const projectSummary = resolveApprovalTargetSummary(projectTicket, sampleTasks, sampleProjects);
  assert.equal(projectSummary.isTaskless, true);
  assert.equal(projectSummary.targetLabel, 'Quest Core');

  const cloneSummary = resolveApprovalTargetSummary(questCloneTicket, sampleTasks, sampleProjects);
  assert.equal(cloneSummary.isTaskless, true);
  assert.equal(cloneSummary.targetLabel, '/tmp/a');
});

test('sorts pending approvals first, then executing, approved, failed, consumed, rejected, succeeded', () => {
  const tickets = [
    makeTicket({ id: 's', status: 'succeeded', createdAt: 700 }),
    makeTicket({ id: 'c', status: 'consumed', createdAt: 500 }),
    makeTicket({ id: 'p1', status: 'pending', createdAt: 100 }),
    makeTicket({ id: 'a', status: 'approved', createdAt: 400 }),
    makeTicket({ id: 'e', status: 'executing', createdAt: 150 }),
    makeTicket({ id: 'p2', status: 'pending', createdAt: 300 }),
    makeTicket({ id: 'r', status: 'rejected', createdAt: 600 }),
    makeTicket({ id: 'f', status: 'failed', createdAt: 200 }),
  ];

  assert.deepEqual(
    sortOperationApprovals(tickets).map((t) => t.id),
    ['p2', 'p1', 'e', 'a', 'f', 'c', 'r', 's'],
  );
});

test('blocks blind approval when critical target or params are missing, partially redacted, or truncated', () => {
  const redactedClone = makeTicket({
    operationId: 'project.clone',
    paramsSummary: { remoteUrl: 'https://[REDACTED]@example.com/repo.git', targetPath: '[REDACTED]' },
  });
  const cloneBlockers = getApprovalBlockers(redactedClone);
  assert.ok(cloneBlockers.length > 0);
  assert.match(cloneBlockers.join(' '), /目标目录/);

  // Partial redaction (token in last path segment) must block blind approval AND never leak in target summary
  const partialRedactedClone = makeTicket({
    operationId: 'project.clone',
    paramsSummary: {
      remoteUrl: 'https://example.com/repo.git',
      targetPath: '/tmp/work/qag_SYNTHETICPLACEHOLDER',
    },
  });
  assert.ok(getApprovalBlockers(partialRedactedClone).length > 0);
  const partialTarget = resolveApprovalTargetSummary(partialRedactedClone, sampleTasks, sampleProjects);
  assert.ok(!partialTarget.targetLabel.includes('qag_SYNTHETICPLACEHOLDER'));
  assert.ok(partialTarget.targetLabel.includes('[已脱敏]'));

  // Truncated path must also block blind approval
  const truncatedClone = makeTicket({
    operationId: 'project.clone',
    paramsSummary: {
      remoteUrl: 'https://example.com/repo.git',
      targetPath: '/tmp/very/long/path/truncated…',
    },
  });
  assert.ok(getApprovalBlockers(truncatedClone).length > 0);

  // Normal paths with URL userinfo redaction only must NOT be blocked
  const visibleClone = makeTicket({
    operationId: 'project.clone',
    paramsSummary: { remoteUrl: 'https://[REDACTED]@example.com/repo.git', targetPath: '/tmp/ok-dir' },
  });
  assert.deepEqual(getApprovalBlockers(visibleClone), []);

  const redactedBind = makeTicket({
    operationId: 'project.bind',
    paramsSummary: { rootPath: '[REDACTED]' },
  });
  assert.ok(getApprovalBlockers(redactedBind).length > 0);

  // worktree.create targetPath/branch & worktree.archive worktreePath/branch checks
  const badWtCreate = makeTicket({
    operationId: 'worktree.create' as OperationApprovalTicket['operationId'],
    scopeKind: 'task',
    targetId: 'task_1',
    paramsSummary: { targetPath: '/tmp/wt/[REDACTED]', branch: 'feat/qag_SYNTHETICPLACEHOLDER' },
  });
  assert.equal(getApprovalBlockers(badWtCreate).length, 2);

  const badWtArchive = makeTicket({
    operationId: 'worktree.archive' as OperationApprovalTicket['operationId'],
    scopeKind: 'task',
    targetId: 'task_1',
    paramsSummary: { worktreePath: '/tmp/wt/truncated…', branch: 'feat/ok' },
  });
  assert.equal(getApprovalBlockers(badWtArchive).length, 1);

  const okWtArchive = makeTicket({
    operationId: 'worktree.archive' as OperationApprovalTicket['operationId'],
    scopeKind: 'task',
    targetId: 'task_1',
    paramsSummary: { worktreePath: '/tmp/wt/task-1', branch: 'feat/ok' },
  });
  assert.deepEqual(getApprovalBlockers(okWtArchive), []);
});

test('supports worktree.create and worktree.archive Chinese risk labels and task matching', () => {
  const createMeta = getOperationDisplayMeta('worktree.create');
  const archiveMeta = getOperationDisplayMeta('worktree.archive');
  assert.match(createMeta.title, /工作树|Worktree/);
  assert.match(createMeta.impact, /分支|工作树/);
  assert.match(archiveMeta.title, /归档|工作树/);
  assert.match(archiveMeta.impact, /未提交/);

  const wtTicket = makeTicket({
    id: 'apr_wt',
    operationId: 'worktree.create' as OperationApprovalTicket['operationId'],
    scopeKind: 'task',
    targetId: 'task_1',
    paramsSummary: { branch: 'feat/wt' },
  });
  assert.deepEqual(
    getApprovalsForTask([wtTicket], sampleTasks[0]).map((t) => t.id),
    ['apr_wt'],
  );
  const summary = resolveApprovalTargetSummary(wtTicket, sampleTasks, sampleProjects);
  assert.equal(summary.isTaskless, false);
  assert.equal(summary.targetLabel, 'Q-01 审批交互验证');
});

test('detects already-resolved errors, credential failures, and platform credential guidance', () => {
  assert.equal(
    isAlreadyResolvedApprovalError(
      new Error('Quest API POST /api/operation-approvals/apr_1/resolve failed (404): {"error":"approval_not_found_or_already_resolved"}'),
    ),
    true,
  );
  assert.equal(
    isAlreadyResolvedApprovalError(
      new Error('Quest API POST /api/operation-approvals/apr_1/revoke failed (409): {"code":"approval_already_executing"}'),
    ),
    true,
  );
  assert.equal(
    isAlreadyResolvedApprovalError(
      new Error('Quest API POST /api/operation-approvals/apr_1/revoke failed (409): {"code":"approval_expired"}'),
    ),
    true,
  );
  assert.equal(isAlreadyResolvedApprovalError(new Error('network timeout')), false);

  // upsertOperationApproval inserts new tickets and enforces monotonic lifecycle transitions (M1)
  const initial = [makeTicket({ id: 'apr_1', status: 'pending', createdAt: 1000 })];
  const approved = upsertOperationApproval(
    initial,
    makeTicket({ id: 'apr_1', status: 'approved', createdAt: 1000, resolvedAt: 2000 }),
  );
  assert.equal(approved.length, 1);
  assert.equal(approved[0].status, 'approved');

  const revoked = upsertOperationApproval(
    approved,
    makeTicket({ id: 'apr_1', status: 'revoked', createdAt: 1000, resolvedAt: 2000, revokedAt: 3000 }),
  );
  assert.equal(revoked[0].status, 'revoked');

  // Late HTTP `approved` response MUST NOT regress `revoked` back to `approved`
  const afterLateApproved = upsertOperationApproval(
    revoked,
    makeTicket({ id: 'apr_1', status: 'approved', createdAt: 1000, resolvedAt: 2000 }),
  );
  assert.equal(afterLateApproved[0].status, 'revoked');

  // Late `pending` MUST NOT regress `approved` or `executing`
  const executing = upsertOperationApproval(
    approved,
    makeTicket({ id: 'apr_1', status: 'executing', createdAt: 1000, resolvedAt: 2000 }),
  );
  assert.equal(executing[0].status, 'executing');
  assert.equal(
    upsertOperationApproval(executing, makeTicket({ id: 'apr_1', status: 'approved', createdAt: 1000, resolvedAt: 2000 }))[0].status,
    'executing',
  );

  // mergeOperationApprovalsList MUST NOT regress newer WS state or drop newly-arrived WS tickets
  const wsCurrent = [
    makeTicket({ id: 'apr_1', status: 'revoked', createdAt: 1000, resolvedAt: 2000, revokedAt: 3000 }),
    makeTicket({ id: 'apr_ws_new', status: 'pending', createdAt: 4000 }),
  ];
  const slowHttpList = [
    makeTicket({ id: 'apr_1', status: 'approved', createdAt: 1000, resolvedAt: 2000 }),
    makeTicket({ id: 'apr_old', status: 'expired', createdAt: 500, expiredAt: 900 }),
  ];
  const merged = mergeOperationApprovalsList(wsCurrent, slowHttpList);
  const mergedById = Object.fromEntries(merged.map((t) => [t.id, t]));
  assert.equal(mergedById.apr_1.status, 'revoked');
  assert.equal(mergedById.apr_ws_new.status, 'pending');
  assert.equal(mergedById.apr_old.status, 'expired');

  assert.equal(isCredentialRelatedFailure('fatal: could not read Username for https://github.com'), true);
  assert.equal(isCredentialRelatedFailure('Permission denied (publickey).'), true);
  assert.equal(isCredentialRelatedFailure('targetPath already exists'), false);

  const meta = getOperationDisplayMeta('project.clone');
  assert.equal(meta.mayRequireCredentials, true);

  const winGuidance = getCredentialGuidance({
    platform: 'win32',
    encryptionAvailable: true,
    providerLabel: 'Windows DPAPI',
    detail: 'available',
  });
  assert.equal(winGuidance.platformLabel, 'Windows');
  assert.equal(winGuidance.available, true);
  assert.match(winGuidance.summary, /不代表本机 Git/);

  const linuxFallback = getCredentialGuidance({
    platform: 'linux',
    encryptionAvailable: false,
    providerLabel: 'Linux Secret Service',
    detail: 'unavailable',
  });
  assert.equal(linuxFallback.platformLabel, 'Linux');
  assert.equal(linuxFallback.available, false);
  assert.match(linuxFallback.summary, /不提供明文密码/);
});

test('assistant task creation requires an exact full review, ordinary task creation still uses its title', async () => {
  const description = '方案正文'.repeat(85) + '尾部';
  const input = {
    clientMsgId: 'request', sourceMessageId: 'source', projectId: 'proj_1', title: '标题'.repeat(150) + '尾部', description,
    members: [{ roleId: 'dev', responsibility: '开发'.repeat(150) + '尾部' }], targetRoleId: 'dev',
  };
  const paramsSummary = {
    conversationId: 'topic', projectId: input.projectId, projectName: 'Quest Core', cwd: '/tmp/quest-core',
    binding: '1'.repeat(64),
    impact: '在项目原目录创建任务并唤醒指定成员，成员可见任务内容，可能写入共享目录。',
    title: input.title.slice(0, 240) + '…', description: description.slice(0, 240) + '…',
    members: [{ roleId: 'dev', responsibility: '开发'.repeat(120) + '…' }],
    targetRoleId: 'dev', recipient: '开发者',
  };
  const ticket = makeTicket({
    // Generated by the daemon's computeOperationFingerprint over the unclipped fields.
    paramsFingerprint: '96a7a67cfebede52e7360261a78b4bbfc9db1a9047dca7f0b6630705901e1e06',
    operationId: 'task.create', requesterKind: 'agent_session',
    requesterId: 'assistant:profile-personal-assistant:topic', targetId: input.projectId, paramsSummary,
  });
  const plan = {
    dispatch: {
      id: 'dispatch', approvalId: ticket.id, conversationId: 'topic', input,
      status: 'pending_approval' as const, createdAt: 1, updatedAt: 1,
    },
    roles: [{ id: 'dev', name: '开发者', runtimeKind: 'codex' as const, command: '', args: [] }],
    project: sampleProjects[0],
  };
  assert.deepEqual(getApprovalBlockers(makeTicket({
    operationId: 'task.create', paramsSummary: { title: '普通任务', description: '摘要…' },
  })), []);
  assert.ok(getApprovalBlockers(ticket).length);
  assert.ok(getApprovalBlockers({ ...ticket, paramsSummary: { title: input.title } }).length);
  assert.ok(getApprovalBlockers(ticket, plan).length);
  const review = { ...plan, verification: await verifyDispatchReview(ticket, plan) };
  assert.deepEqual(getApprovalBlockers(ticket, review), []);
  for (const edited of [
    { ...input, title: input.title + 'different' },
    { ...input, description: input.description + 'different' },
    { ...input, members: [{ ...input.members[0], responsibility: input.members[0].responsibility + 'different' }] },
  ]) {
    const changed = { ...review, dispatch: { ...review.dispatch, input: edited } };
    assert.ok(getApprovalBlockers(ticket, changed).length);
    assert.equal(await verifyDispatchReview(ticket, changed), null);
  }
  assert.ok(getApprovalBlockers({ ...ticket, paramsFingerprint: '0'.repeat(64) }, review).length);
  assert.ok(getApprovalBlockers({ ...ticket, id: 'different' }, review).length);
  assert.ok(getApprovalBlockers(ticket, { ...review, project: undefined }).length);
  for (const patch of [
    { description: '其他内容…' }, { title: '[REDACTED]' }, { recipient: '其他人' },
    { members: [] }, { members: [{ roleId: 'dev', responsibility: '[TRUNCATED]' }] },
    { cwd: '/tmp/other' }, { projectId: 'other' }, { targetRoleId: 'other' }, { conversationId: 'other' },
  ]) {
    assert.ok(getApprovalBlockers({ ...ticket, paramsSummary: { ...paramsSummary, ...patch } }, review).length);
  }
  for (const suffix of ['…', '[REDACTED]', '[已脱敏]', '[TRUNCATED]', 'Bearer fixtureValue',
    'https://fake@example.invalid', 'token=fixtureValue', 'qhs_fixtureValue']) {
    const modified = { ...input, description: description + ' ' + suffix };
    const changed = { ...review, dispatch: { ...review.dispatch, input: modified } };
    assert.ok(getApprovalBlockers(ticket, changed).length);
    assert.equal(await verifyDispatchReview(ticket, changed), null);
  }
});
