// Run with node --test --import tsx apps/web/test/dispatchTicket.test.mjs.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { QuestClient } from '@quest/client';
import { startDaemonServer } from '../../daemon/src/server.ts';
import { QuestStore } from '../../daemon/src/store.ts';
import { getApprovalBlockers, verifyDispatchReview } from '../src/utils/operationApprovals.ts';

test('Web verifies full pending and approved Daemon tickets and rejects same-prefix substitutions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'quest-review-'));
  const rootPath = join(dir, '示例 project');
  await mkdir(rootPath);
  const store = new QuestStore({ dbPath: ':memory:' });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const server = await startDaemonServer({
    store, port: 0, credentialsPath: join(dir, 'credentials.json'),
    runtimes: {
      codex: {
        kind: 'codex',
        async start(_task, _role, _callbacks, _thread, _model, _tools, options) {
          assert.equal(options.executionPolicy, 'assistant_restricted');
          return { async sendTurn() { return 'fixture'; }, stop() {} };
        },
      },
    },
    probeAvailability: async (role) => ({
      roleId: role.id, roleName: role.name, runtimeKind: role.runtimeKind,
      status: 'available', command: 'fixture', checkedAt: Date.now(), detail: 'fixture',
    }),
  });
  const client = new QuestClient({ baseUrl: server.baseUrl, token: server.token });
  try {
    const { conversation } = await client.setupAssistant({ name: '测试助理', runtimeKind: 'codex' });
    const project = await client.bindProject({ name: '测试', rootPath });
    const message = await client.sendAssistantMessage(conversation.id, { content: '测试方案' });
    const input = {
      clientMsgId: 'review', sourceMessageId: message.id, projectId: project.id,
      title: '标题'.repeat(160) + 'end', description: '文'.repeat(330) + 'end',
      members: [{ roleId: 'role-codex', responsibility: '分工'.repeat(160) + 'end' }],
      targetRoleId: 'role-codex',
    };
    const dispatch = await client.requestAssistantDispatch(conversation.id, input);
    for (const status of ['pending', 'approved']) {
      const snapshot = await client.getSnapshot();
      const ticket = snapshot.operationApprovals.find((entry) => entry.id === dispatch.approvalId);
      assert.equal(ticket.status, status);
      assert.equal(ticket.paramsSummary.description, '文'.repeat(240) + '…');
      const plan = {
        dispatch: snapshot.assistant.dispatches.find((entry) => entry.id === dispatch.id),
        project: snapshot.projects.find((entry) => entry.id === input.projectId),
        roles: snapshot.roles,
      };
      assert.ok(getApprovalBlockers(ticket, plan).length);
      const verification = await verifyDispatchReview(ticket, plan);
      assert.deepEqual(getApprovalBlockers(ticket, { ...plan, verification }), []);
      for (const field of ['title', 'description', 'responsibility']) {
        const changed = structuredClone(plan);
        const edited = changed.dispatch.input;
        if (field === 'responsibility') edited.members[0].responsibility += 'different';
        else edited[field] += 'different';
        assert.equal(await verifyDispatchReview(ticket, changed), null);
        assert.ok(getApprovalBlockers(ticket, { ...changed, verification }).length);
      }
      if (status === 'pending') await client.resolveOperationApproval(ticket.id, { approved: true });
    }
    const sensitive = await client.requestAssistantDispatch(conversation.id, {
      ...input, clientMsgId: 'masked', description: input.description + ' Bearer fixtureValue',
    });
    const snapshot = await client.getSnapshot();
    const ticket = snapshot.operationApprovals.find((entry) => entry.id === sensitive.approvalId);
    assert.equal(await verifyDispatchReview(ticket, { dispatch: sensitive, project, roles: snapshot.roles }), null);
    assert.equal(snapshot.tasks.length, 0);
  } finally {
    client.disconnect();
    await server.close();
  }
});


test('Web verifies v2 worktree and shared tickets and rejects mode, path, branch, base, version, or legacy tampering', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const dir = await mkdtemp(join(tmpdir(), 'quest-review-git-'));
  const repoPath = join(dir, 'git-repo');
  const worktreesRoot = join(dir, 'worktrees');
  await mkdir(repoPath);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoPath, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Quest Test'], { cwd: repoPath, stdio: 'pipe' });
  writeFileSync(join(repoPath, 'README.md'), '# hello\n');
  execFileSync('git', ['add', '.'], { cwd: repoPath, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoPath, stdio: 'pipe' });

  const store = new QuestStore({ dbPath: ':memory:' });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const server = await startDaemonServer({
    store, port: 0, credentialsPath: join(dir, 'credentials.json'), worktreesRoot,
    runtimes: {
      codex: {
        kind: 'codex',
        async start(_task, _role, _callbacks, _thread, _model, _tools, options) {
          assert.equal(options.executionPolicy, 'assistant_restricted');
          return { async sendTurn() { return 'fixture'; }, stop() {} };
        },
      },
    },
    probeAvailability: async (role) => ({
      roleId: role.id, roleName: role.name, runtimeKind: role.runtimeKind,
      status: 'available', command: 'fixture', checkedAt: Date.now(), detail: 'fixture',
    }),
  });
  const client = new QuestClient({ baseUrl: server.baseUrl, token: server.token });
  try {
    const { conversation } = await client.setupAssistant({ name: '测试助理', runtimeKind: 'codex' });
    const project = await client.bindProject({ name: 'Git演示', rootPath: repoPath });
    const message = await client.sendAssistantMessage(conversation.id, { content: '实现方案' });

    const wtDispatch = await client.requestAssistantDispatch(conversation.id, {
      clientMsgId: 'wt-review', sourceMessageId: message.id, projectId: project.id,
      title: '工作树核对', description: '正文'.repeat(160) + '末行',
      members: [{ roleId: 'role-codex', responsibility: '开发' }],
      targetRoleId: 'role-codex', workspaceMode: 'worktree',
    });
    const sharedDispatch = await client.requestAssistantDispatch(conversation.id, {
      clientMsgId: 'shared-review', sourceMessageId: message.id, projectId: project.id,
      title: '显式共享核对', description: '共享正文',
      members: [{ roleId: 'role-codex', responsibility: '开发' }],
      targetRoleId: 'role-codex', workspaceMode: 'shared',
    });

    const snapshot = await client.getSnapshot();
    const wtTicket = snapshot.operationApprovals.find((e) => e.id === wtDispatch.approvalId);
    const sharedTicket = snapshot.operationApprovals.find((e) => e.id === sharedDispatch.approvalId);

    const wtPlan = { dispatch: wtDispatch, project, roles: snapshot.roles };
    const wtVer = await verifyDispatchReview(wtTicket, wtPlan);
    assert.ok(wtVer);
    assert.deepEqual(getApprovalBlockers(wtTicket, { ...wtPlan, verification: wtVer }), []);

    const sharedPlan = { dispatch: sharedDispatch, project, roles: snapshot.roles };
    const sharedVer = await verifyDispatchReview(sharedTicket, sharedPlan);
    assert.ok(sharedVer);
    assert.deepEqual(getApprovalBlockers(sharedTicket, { ...sharedPlan, verification: sharedVer }), []);

    // Tamper with mode, targetPath, branch, baseRef, baseCommit, version, or strip workspace
    for (const mutate of [
      (p) => { p.dispatch.workspace.mode = 'shared'; },
      (p) => { p.dispatch.workspace.targetPath += '-tampered'; },
      (p) => { p.dispatch.workspace.branch += '-tampered'; },
      (p) => { p.dispatch.workspace.baseRef = 'refs/heads/other'; },
      (p) => { p.dispatch.workspace.baseCommit = '0'.repeat(40); },
      (p) => { p.dispatch.workspace.version = 1; },
      (p) => { delete p.dispatch.workspace; },
    ]) {
      const tampered = structuredClone(wtPlan);
      mutate(tampered);
      assert.equal(await verifyDispatchReview(wtTicket, tampered), null);
      assert.ok(getApprovalBlockers(wtTicket, { ...tampered, verification: wtVer }).length);
    }

    // Cannot cross-verify a worktree ticket with a shared plan or vice versa
    assert.equal(await verifyDispatchReview(wtTicket, sharedPlan), null);
    assert.equal(await verifyDispatchReview(sharedTicket, wtPlan), null);
  } finally {
    client.disconnect();
    await server.close();
  }
});
