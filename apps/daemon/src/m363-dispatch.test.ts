import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QuestClient } from '@quest/client';
import type { AssistantDispatchInput, QuestEvent } from '@quest/protocol';
import type { AgentRuntime } from './runtime/types.js';
import { startDaemonServer } from './server.js';
import { QuestStore } from './store.js';

async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail('expected dispatch state not reached');
}

async function fixture(t: TestContext, mode: 'ok' | 'fail' | 'hang' | 'unknown' | 'slow' | 'slowFail' = 'ok') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest dispatch '));
  const rootPath = path.join(dir, '示例 project');
  fs.mkdirSync(rootPath);
  const otherRoot = path.join(dir, 'other');
  fs.mkdirSync(otherRoot);
  const starts: string[] = [];
  const turns: { role: string; prompt: string }[] = [];
  let now = Date.now();
  let releaseStart!: () => void;
  const startupGate = new Promise<void>(resolve => { releaseStart = resolve; });
  let releaseFirst!: (fail?: boolean) => void;
  const firstGate = new Promise<boolean>(resolve => { releaseFirst = (fail = false) => resolve(fail); });
  const runtime: AgentRuntime = {
    kind: 'codex',
    async start(task, role, callbacks, _thread, _model, tools, options) {
      if (options?.executionPolicy === 'assistant_restricted') {
        assert.equal(tools, undefined);
        assert.notEqual(task.cwd, rootPath);
        return { async sendTurn() { return 'private plan'; }, stop() {} };
      }
      starts.push(task.id);
      assert.equal(task.cwd, task.title === 'other' ? otherRoot : rootPath);
      if (task.title === 'edited title' && (mode === 'slow' || mode === 'slowFail')) {
        await startupGate;
        if (mode === 'slowFail') throw new Error('synthetic startup error');
      }
      if (task.title === 'interrupt-start') await firstGate;
      if (mode === 'fail') throw new Error('synthetic startup error');
      return {
        async sendTurn(prompt) {
          turns.push({ role: role.id, prompt });
          if (task.title === 'first' && prompt.includes('first work')) {
            callbacks.onStatus('working', 'running', 'first-turn');
            if (await firstGate) throw new Error('first turn failed');
          }
          if (mode === 'unknown') throw new Error('lost response');
          if (mode === 'hang') return new Promise<string>(() => {});
          callbacks.onStatus('idle');
          return 'synthetic result';
        },
        async steer(_turnId, prompt) { turns.push({ role: role.id, prompt }); },
        stop() {},
      };
    },
  };
  async function boot() {
    const store = new QuestStore({ dbPath: path.join(dir, 'quest.db'), now: () => now });
    const server = await startDaemonServer({
      store, port: 0, credentialsPath: path.join(dir, 'credentials.json'), now: () => now,
      runtimes: { codex: runtime, acp: { ...runtime, kind: 'acp' } },
      probeAvailability: async role => ({
        roleId: role.id, roleName: role.name, runtimeKind: role.runtimeKind, command: 'fake',
        status: 'available', checkedAt: now, detail: 'synthetic',
      }),
    });
    const client = new QuestClient({ baseUrl: server.baseUrl, token: server.token });
    return { store, server, client, async close() {
      client.disconnect();
      await server.close();
      store.close();
    } };
  }
  let current = await boot();
  t.after(async () => {
    await current.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { client } = current;
  const { conversation } = await client.setupAssistant({ name: '助理', runtimeKind: 'codex' });
  const project = await client.bindProject({ name: '测试', rootPath });
  const source = await client.sendAssistantMessage(conversation.id, { content: 'PRIVATE_DO_NOT_FORWARD' });
  const input: AssistantDispatchInput = {
    clientMsgId: 'req-1', sourceMessageId: source.id, projectId: project.id,
    title: 'edited title', description: 'edited work',
    members: [{ roleId: 'role-agy-coder' }, { roleId: 'role-codex', responsibility: '检查' }],
    targetRoleId: 'role-codex',
  };
  return {
    ...current, turns, starts, otherRoot, input, releaseStart, releaseFirst, conv: conversation.id, rootPath,
    expire() { now += 25 * 3600_000; },
    async restart() {
      await current.close();
      current = await boot();
      return current.client;
    },
  };
}

test('only explicit approval and resume create one task, wake one recipient and replay events', async t => {
  const { client, store, input, conv, turns, restart, rootPath } = await fixture(t);
  const before = await client.getSnapshot();
  const grants = await client.listAgentGrants();
  const [first, second] = await Promise.all([1, 2].map(() => client.requestAssistantDispatch(conv, input)));
  assert.deepEqual(first, second);
  assert.equal(first.status, 'pending_approval');
  await assert.rejects(client.requestAssistantDispatch(conv, { ...input, title: 'changed' }), /idempotency_conflict/);
  await client.sendAssistantMessage(conv, { content: '批准' });
  await assert.rejects(client.resumeAssistantDispatch(first.id), /approval_required/);
  const tickets = await client.listOperationApprovals();
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].status, 'pending');
  assert.equal(tickets[0].paramsSummary?.cwd, rootPath);
  assert.equal(tickets[0].paramsSummary?.targetRoleId, input.targetRoleId);
  await client.resolveOperationApproval(first.approvalId, { approved: true });
  assert.equal(store.getTasks().length, before.tasks.length);
  const events: QuestEvent[] = [];
  client.onEvent(event => events.push(event));
  client.connect();
  await waitFor(() => events.some(e => e.type === 'assistant.dispatch_upserted' && e.dispatch.id === first.id));
  const results = await Promise.all(Array.from({ length: 6 }, () => client.resumeAssistantDispatch(first.id)));
  assert.ok(results[0].taskId, JSON.stringify(results[0]));
  assert.ok(results.every(r => r.taskId === results[0].taskId));
  await waitFor(() => events.some(e => e.type === 'assistant.dispatch_upserted' && e.dispatch.status === 'dispatched'));
  const snapshot = await client.getSnapshot();
  assert.equal(snapshot.tasks.length, before.tasks.length + 1);
  const task = snapshot.tasks.find(task => task.id === results[0].taskId)!;
  assert.equal(task.title, input.title);
  assert.equal(task.projectId, input.projectId);
  assert.equal(snapshot.assistant?.dispatches?.[0].taskId, task.id);
  assert.deepEqual(snapshot.messagesByTask[task.id][0].targetRoleIds, [input.targetRoleId]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].role, input.targetRoleId);
  assert.match(turns[0].prompt, /edited work/);
  assert.doesNotMatch(turns[0].prompt, /PRIVATE_DO_NOT_FORWARD|private plan/);
  assert.deepEqual(await client.listAgentGrants(), grants);
  const next = await restart();
  assert.equal((await next.resumeAssistantDispatch(first.id)).taskId, task.id);
  assert.equal((await next.requestAssistantDispatch(conv, input)).status, 'dispatched');
  assert.equal(turns.length, 1);
});

test('rejects cross-conversation, extra fields, agent approval and substituted recipients', async t => {
  const { client, server, conv, input, turns } = await fixture(t);
  const topic = await client.createAssistantTopic({ title: 'other' });
  await assert.rejects(client.requestAssistantDispatch(topic.id, input), /invalid_source/);
  for (const patch of [{ members: [] }, { targetRoleId: 'other' }, { cwd: '..' }, { approved: true }]) {
    await assert.rejects(client.requestAssistantDispatch(conv, { ...input, ...patch }), /invalid_dispatch/);
  }
  const grant = await client.createAgentGrant({ label: 'test', scopeKind: 'quest', allowedOperations: ['task.create'] });
  const agent = new QuestClient({ baseUrl: server.baseUrl, token: grant.token });
  const pending = await client.requestAssistantDispatch(conv, input);
  await assert.rejects(agent.requestAssistantDispatch(conv, input));
  await assert.rejects(agent.resolveOperationApproval(pending.approvalId, { approved: true }));
  await assert.rejects(agent.resumeAssistantDispatch(pending.id));
  await assert.rejects(agent.getAssistantState());
  await client.resolveOperationApproval(pending.approvalId, { approved: true });
  await assert.rejects(agent.executeOperation({
    operationId: 'task.create', targetId: input.projectId, idempotencyKey: pending.id,
    approvalId: pending.approvalId, params: { ...input },
  }));
  await client.updateAssistantProfile({ name: '新助理', runtimeKind: 'codex', expectedRevision: 1 });
  const failed = await client.resumeAssistantDispatch(pending.id);
  assert.equal(failed.errorCode, 'dispatch_binding_changed');
  assert.equal(failed.taskId, undefined);
  assert.equal(turns.length, 0);
});

test('rejection, revocation, expiry and topic archive prevent dispatch', async t => {
  const { client, input, expire, turns } = await fixture(t);
  const topic = await client.createAssistantTopic({ title: '专题' });
  const source = await client.sendAssistantMessage(topic.id, { content: 'private' });
  for (const status of ['rejected', 'revoked', 'expired', 'failed']) {
    const pending = await client.requestAssistantDispatch(topic.id, {
      ...input, sourceMessageId: source.id, clientMsgId: status,
    });
    await client.resolveOperationApproval(pending.approvalId, { approved: status !== 'rejected' });
    if (status === 'revoked') await client.revokeOperationApproval(pending.approvalId);
    if (status === 'expired') expire();
    if (status === 'failed') await client.archiveAssistantConversation(topic.id);
    const result = await client.resumeAssistantDispatch(pending.id);
    assert.equal(result.status, status);
    assert.equal(result.taskId, undefined);
  }
  assert.equal(turns.length, 0);
});

for (const mode of ['hang', 'fail', 'unknown'] as const) {
  test(`topic dispatch after restart preserves ${mode} outcome without replay`, async t => {
    const { client, input, restart, turns } = await fixture(t, mode);
    const topic = await client.createAssistantTopic({ title: '专题' });
    const source = await client.sendAssistantMessage(topic.id, { content: 'private' });
    const pending = await client.requestAssistantDispatch(topic.id, { ...input, sourceMessageId: source.id });
    await client.resolveOperationApproval(pending.approvalId, { approved: true });
    const next = await restart();
    const result = await next.resumeAssistantDispatch(pending.id);
    assert.ok(result.taskId, JSON.stringify(result));
    const recovered = await restart();
    const final = await recovered.resumeAssistantDispatch(pending.id);
    assert.equal(final.taskId, result.taskId);
    assert.equal(final.status, mode === 'fail' ? 'failed' : 'interrupted');
    await assert.rejects(recovered.reconcileDelivery(result.taskId, pending.id, { action: 'retry' }), /dispatch_retry_denied/);
    assert.equal(turns.length, mode === 'fail' ? 0 : 1);
  });
}

test('refuses parallel dispatch into a busy project directory without consuming approval', async t => {
  const { client, conv, turns, input } = await fixture(t, 'hang');
  const first = await client.requestAssistantDispatch(conv, input);
  const other = await client.requestAssistantDispatch(conv, { ...input, clientMsgId: 'parallel' });
  for (const d of [first, other]) await client.resolveOperationApproval(d.approvalId, { approved: true });
  await client.resumeAssistantDispatch(first.id);
  await assert.rejects(client.resumeAssistantDispatch(other.id), /project_directory_busy/);
  assert.equal((await client.listOperationApprovals()).find(a => a.id === other.approvalId)?.status, 'approved');
  assert.equal(turns.length, 1);
});

test('changed member revision and project identity invalidate the approved plan', async t => {
  const { client, input, conv, turns } = await fixture(t);
  for (const change of ['member', 'project']) {
    const pending = await client.requestAssistantDispatch(conv, { ...input, clientMsgId: change });
    await client.resolveOperationApproval(pending.approvalId, { approved: true });
    if (change === 'member') {
      const profile = (await client.listProfiles()).find(p => p.id === input.targetRoleId)!;
      await client.updateProfile(profile.id, {
        name: '新成员', runtimeKind: profile.runtimeKind, expectedRevision: profile.revision,
      });
    } else {
      await client.renameProject(input.projectId, { name: 'renamed' });
    }
    const result = await client.resumeAssistantDispatch(pending.id);
    assert.equal(result.errorCode, 'dispatch_binding_changed');
    assert.equal(result.taskId, undefined);
  }
  assert.equal(turns.length, 0);
});

test('archiving during startup blocks the first turn even after task creation', async t => {
  const { client, store, turns, input, releaseStart } = await fixture(t, 'slow');
  const topic = await client.createAssistantTopic({ title: '专题' });
  const source = await client.sendAssistantMessage(topic.id, { content: 'private' });
  const pending = await client.requestAssistantDispatch(topic.id, { ...input, sourceMessageId: source.id });
  await client.resolveOperationApproval(pending.approvalId, { approved: true });
  const created = await client.resumeAssistantDispatch(pending.id);
  assert.ok(created.taskId);
  await client.archiveAssistantConversation(topic.id);
  releaseStart();
  await waitFor(() => store.getAssistantDispatch(pending.id)?.status === 'failed');
  assert.equal(store.getAssistantDispatch(pending.id)?.errorCode, 'conversation_archived');
  assert.equal(turns.length, 0);
  assert.equal((await client.resumeAssistantDispatch(pending.id)).taskId, created.taskId);
});

test('failure writing the initial delivery rolls back the task and sessions', async t => {
  const { client, store, turns, conv, input } = await fixture(t);
  const pending = await client.requestAssistantDispatch(conv, input);
  await client.resolveOperationApproval(pending.approvalId, { approved: true });
  const before = await client.getSnapshot();
  t.mock.method(store, 'appendMessageWithDeliveries', () => { throw new Error('simulated storage error'); });
  const failed = await client.resumeAssistantDispatch(pending.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.taskId, undefined);
  const after = await client.getSnapshot();
  assert.deepEqual(after.tasks, before.tasks);
  assert.deepEqual(after.sessions, before.sessions);
  assert.equal(turns.length, 0);
});

test('ordinary messages wait while a dispatch is running in the same directory', async t => {
  const { client, input, conv, turns, store } = await fixture(t, 'hang');
  const ordinary = await client.createTask({
    title: 'ordinary', description: '', projectId: input.projectId, roleId: input.targetRoleId,
  });
  const pending = await client.requestAssistantDispatch(conv, input);
  await client.resolveOperationApproval(pending.approvalId, { approved: true });
  await client.resumeAssistantDispatch(pending.id);
  await waitFor(() => turns.length === 1);
  const message = await client.sendMessage(ordinary.id, { content: 'ordinary work', targetRoleId: input.targetRoleId });
  assert.equal(turns.length, 1);
  assert.equal(store.getDelivery(message.deliveries![0].id)?.status, 'queued');
});

for (const mode of ['slow', 'slowFail'] as const) {
  test(`dispatch holds only its effective directory during startup and releases queued turns after ${mode}`, async t => {
    const { client, store, input, conv, turns, starts, rootPath, otherRoot, releaseStart } = await fixture(t, mode);
    const roleId = input.targetRoleId;
    const shared = await client.createTask({ title: 'shared', description: '', roleId, cwd: rootPath });
    const other = await client.createTask({
      title: 'other', description: '', roleId, projectId: input.projectId, cwd: otherRoot,
    });
    const pending = await client.requestAssistantDispatch(conv, input);
    await client.resolveOperationApproval(pending.approvalId, { approved: true });
    const { taskId } = await client.resumeAssistantDispatch(pending.id);
    assert.ok(taskId);
    const first = await client.sendMessage(shared.id, { content: 'queued one', targetRoleId: roleId });
    assert.match(first.deliveries![0].statusDetail!, /委派/);
    const second = await client.sendMessage(shared.id, {
      content: 'queued two', targetRoleId: roleId, deliveryMode: 'queue',
    });
    await client.sendMessage(other.id, { content: 'independent', targetRoleId: roleId });
    await waitFor(() => turns.length === 1);
    assert.deepEqual(starts, [taskId, other.id]);
    assert.match(turns[0].prompt, /independent/);
    releaseStart();
    await waitFor(() => store.getDelivery(second.deliveries![0].id)?.status === 'delivered');
    assert.equal(store.getDelivery(first.deliveries![0].id)?.status, 'delivered');
    assert.equal(store.getAssistantDispatch(pending.id)?.status, mode === 'slow' ? 'dispatched' : 'failed');
    assert.deepEqual(starts, [taskId, other.id, shared.id]);
    assert.equal(turns.length, mode === 'slow' ? 4 : 3);
    assert.match(turns.at(-2)!.prompt, /queued one/);
    assert.match(turns.at(-1)!.prompt, /queued two/);
  });
}

test('first dispatch prompt excludes startup edits and the next turn receives them', async t => {
  const { client, store, input, conv, turns, releaseStart } = await fixture(t, 'slow');
  const pending = await client.requestAssistantDispatch(conv, input);
  await client.resolveOperationApproval(pending.approvalId, { approved: true });
  const { taskId } = await client.resumeAssistantDispatch(pending.id);
  assert.ok(taskId);
  await client.updateTaskSteps(taskId, { steps: [{ title: 'NEW_UNAPPROVED_STEP' }] });
  releaseStart();
  await waitFor(() => store.getAssistantDispatch(pending.id)?.status === 'dispatched');
  assert.match(turns[0].prompt, /edited work/);
  assert.doesNotMatch(turns[0].prompt, /NEW_UNAPPROVED_STEP/);
  assert.equal(store.getTask(taskId)?.steps[0].title, 'NEW_UNAPPROVED_STEP');
  await client.sendMessage(taskId, { content: 'follow up', targetRoleId: input.targetRoleId });
  await waitFor(() => turns.length === 2);
  assert.match(turns[1].prompt, /NEW_UNAPPROVED_STEP/);
});

for (const outcome of ['success', 'failure'] as const) {
  test(`same-directory tasks inherit dispatch ordering through first waiter ${outcome}`, async t => {
    const { client, conv, input, starts, turns, store, releaseStart, releaseFirst, otherRoot } = await fixture(t, 'slow');
    const pending = await client.requestAssistantDispatch(conv, input);
    await client.resolveOperationApproval(pending.approvalId, { approved: true });
    const { taskId } = await client.resumeAssistantDispatch(pending.id);
    assert.ok(taskId);
    const roleId = input.targetRoleId;
    const create = (title: string, cwd?: string) =>
      client.createTask({ title, description: '', roleId, projectId: input.projectId, cwd });
    const send = async (id: string, content: string) => {
      const msg = await client.sendMessage(id, { targetRoleId: roleId, content });
      return msg.deliveries![0].id;
    };
    const first = await create('first');
    const second = await create('second');
    const firstDelivery = await send(first.id, 'first work');
    const secondDelivery = await send(second.id, 'second work');
    assert.equal(turns.length, 0);
    releaseStart();
    await waitFor(() => turns.length >= 2);
    assert.deepEqual(starts, [taskId, first.id]);
    assert.equal(store.getDelivery(secondDelivery)?.status, 'queued');

    const late = await create('late');
    const cancelled = await create('cancelled');
    const cancelledDelivery = await send(cancelled.id, 'cancel me');
    const followUp = await send(first.id, 'follow-up work');
    const lateDelivery = await send(late.id, 'late work');
    await client.reconcileDelivery(cancelled.id, cancelledDelivery, { action: 'cancel' });
    const other = await create('other', otherRoot);
    const independent = await send(other.id, 'independent work');
    await waitFor(() => store.getDelivery(independent)?.status === 'delivered');
    assert.deepEqual(starts, [taskId, first.id, other.id]);
    assert.equal(store.getDelivery(lateDelivery)?.status, 'queued');
    releaseFirst(outcome === 'failure');
    await waitFor(() => store.getDelivery(lateDelivery)?.status === 'delivered');
    assert.equal(store.getDelivery(firstDelivery)?.status, outcome === 'failure' ? 'failed' : 'delivered');
    assert.equal(store.getDelivery(cancelledDelivery)?.status, 'failed');
    assert.equal(store.getDelivery(followUp)?.status, 'delivered');
    assert.equal(turns.length, 6);
    assert.match(turns[3].prompt, /second work/);
    assert.match(turns[4].prompt, /follow-up work/);
    assert.match(turns[5].prompt, /late work/);
  });
}

test('interrupting a waiting task during startup releases the directory to the next task', async t => {
  const { client, conv, input, starts, turns, store, releaseStart, releaseFirst } = await fixture(t, 'slow');
  const roleId = input.targetRoleId;
  const pending = await client.requestAssistantDispatch(conv, input);
  await client.resolveOperationApproval(pending.approvalId, { approved: true });
  const { taskId } = await client.resumeAssistantDispatch(pending.id);
  const create = (title: string) =>
    client.createTask({ title, description: '', roleId, projectId: input.projectId });
  const first = await create('interrupt-start');
  const second = await create('second');
  const firstMsg = await client.sendMessage(first.id, { targetRoleId: roleId, content: 'cancel during startup' });
  const nextMsg = await client.sendMessage(second.id, { targetRoleId: roleId, content: 'next work' });
  releaseStart();
  await waitFor(() => starts.includes(first.id));
  const startupId = store.getTaskSessions(first.id)[0].activeTurnId;
  assert.ok(startupId);
  assert.equal((await client.interrupt(first.id, roleId, startupId)).accepted, true);
  assert.deepEqual(starts, [taskId, first.id]);
  releaseFirst();
  await waitFor(() => store.getDelivery(nextMsg.deliveries![0].id)?.status === 'delivered');
  assert.equal(store.getDelivery(firstMsg.deliveries![0].id)?.status, 'failed');
  assert.equal(turns.length, 2);
  assert.match(turns[1].prompt, /next work/);
});

for (const action of ['confirm_delivered', 'cancel'] as const) {
  const delivered = action === 'confirm_delivered';
  const status = delivered ? 'dispatched' : 'failed';
  const deliveryStatus = delivered ? 'delivered' : 'failed';

  for (const legacy of [false, true]) {
    test(`dispatch reflects ${action} via ${legacy ? 'legacy restart recovery' : 'HTTP and WS'} without replay`, async t => {
      const { client, input, conv, store, restart, turns, starts } = await fixture(t, 'unknown');
      const { id, approvalId } = await client.requestAssistantDispatch(conv, input);
      await client.resolveOperationApproval(approvalId, { approved: true });
      const { taskId } = await client.resumeAssistantDispatch(id);
      assert.ok(taskId);
      await waitFor(() => store.getAssistantDispatch(id)?.status === 'interrupted');
      const before = store.getTask(taskId)!;
      assert.equal(store.getDelivery(id)?.status, 'pending_reconcile');
      const check = async (reader: QuestClient) => {
        const snapshot = await reader.getSnapshot();
        const task = snapshot.tasks.find(item => item.id === taskId)!;
        assert.equal(task.status, before.status);
        assert.deepEqual(task.steps, before.steps);
        const dispatch = snapshot.assistant?.dispatches?.find(item => item.id === id);
        assert.equal(dispatch?.status, status);
        assert.equal(dispatch.reconciliation, action);
        assert.equal(dispatch.errorCode, undefined);
        assert.deepEqual(await reader.resumeAssistantDispatch(id), dispatch);
        await assert.rejects(reader.reconcileDelivery(taskId, id, { action: 'retry' }), /dispatch_retry_denied/);
      };
      if (legacy) {
        // Older versions persisted only the delivery, including an arbitrary user note.
        store.updateDelivery(id, delivery => {
          delivery.status = deliveryStatus;
          delivery.statusDetail = 'manual note';
        });
      } else {
        const events: QuestEvent[] = [];
        client.onEvent(event => events.push(event));
        client.connect();
        await waitFor(() => events.some(e => e.type === 'assistant.dispatch_upserted' && e.dispatch.status === 'interrupted'));
        await client.reconcileDelivery(taskId, id, { action, note: 'manual note' });
        assert.equal(store.getDelivery(id)?.status, deliveryStatus);
        await check(client);
        await waitFor(() => events.some(e => e.type === 'assistant.dispatch_upserted' &&
          e.dispatch.id === id && e.dispatch.status === status && e.dispatch.reconciliation === action));
      }
      await check(await restart());
      assert.deepEqual(starts, [taskId]);
      assert.equal(turns.length, 1);
    });
  }
}
