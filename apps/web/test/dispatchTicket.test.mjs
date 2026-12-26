// Run with node --test --import tsx apps/web/test/dispatchTicket.test.mjs.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { getApprovalBlockers, verifyDispatchReview } from '../src/utils/operationApprovals.ts';

const source = (file) => pathToFileURL(resolve(process.env.QUEST_DISPATCH_SOURCE || '.', file)).href;
const { startDaemonServer } = await import(source('apps/daemon/src/server.ts'));
const { QuestStore } = await import(source('apps/daemon/src/store.ts'));
const { QuestClient } = await import(source('packages/quest-client/src/index.ts'));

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
