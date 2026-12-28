import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QuestClient } from '@quest/client';
import type { QuestEvent } from '@quest/protocol';
import type { AgentRuntime } from './runtime/types.js';
import { startDaemonServer } from './server.js';
import { QuestStore } from './store.js';

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(15);
  }
  assert.fail('report state timeout');
}

async function fixture(t: TestContext, failMemberStart = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest 回报 '));
  const prompts: string[] = [];
  const turns: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const runtime: AgentRuntime = {
    kind: 'codex',
    async start(task, role, callbacks, _thread, _model, tools, options) {
      if (options?.executionPolicy === 'assistant_restricted') {
        assert.equal(tools, undefined);
        return { async sendTurn(prompt) {
          prompts.push(prompt);
          if (prompt === 'busy') await gate;
          return 'assistant answer';
        }, stop() {} };
      }
      if (failMemberStart) throw new Error('synthetic startup failure');
      return { async sendTurn(prompt) {
        turns.push(prompt);
        if (prompt.includes('ask permission')) {
          await callbacks.onApprovalRequest({
            id: 'approval-one', title: 'confirm operation', description: 'details', trustTier: 'write',
          });
        }
        if (prompt.includes('lose response')) throw new Error('unknown');
        callbacks.onStatus('idle');
        return 'task answer';
      }, stop() {} };
    },
  };
  async function boot() {
    const store = new QuestStore({ dbPath: path.join(dir, 'test.db') });
    const server = await startDaemonServer({
      store, port: 0, credentialsPath: path.join(dir, 'synthetic.json'), runtimes: { codex: runtime },
      probeAvailability: async role => ({
        roleId: role.id, roleName: role.name, runtimeKind: role.runtimeKind, command: 'fake',
        status: 'available', checkedAt: Date.now(), detail: 'synthetic',
      }),
    });
    const window = () => new QuestClient({ baseUrl: server.baseUrl, token: server.token });
    const client = window();
    const second = window();
    return { store, server, client, second, async close() {
      client.disconnect();
      second.disconnect();
      await server.close();
      store.close();
    } };
  }
  let current = await boot();
  t.after(async () => {
    release();
    await current.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { client, server } = current;
  const { conversation } = await client.setupAssistant({ name: '助理', runtimeKind: 'codex' });
  const members = [{ roleId: 'role-codex' }];
  const create = async (title: string) => {
    const task = await client.createTask({ title, members, description: title, cwd: dir });
    return { task, ...server.issueAgentToolContext(task.id, members[0].roleId) };
  };
  return {
    ...current, create, prompts, turns, release, conv: conversation.id, dir, members,
    async restart() {
      await current.close();
      current = await boot();
      return current;
    },
  };
}

test('busy assistant batches durable requests in order, filters stale items and replays WS after reconnect', async t => {
  const { client, second, store, conv, create, prompts, release, restart } = await fixture(t);
  const a = await create('first');
  const b = await create('second');
  const events: QuestEvent[] = [];
  second.onEvent(e => events.push(e));
  second.connect();
  await client.sendAssistantMessage(conv, { content: 'busy' });
  await waitFor(() => prompts.length === 1 && events.length > 0);
  second.disconnect();
  await a.adapter.sendMessage({ content: 'approval: yes', idempotencyKey: 'plain' });
  await a.adapter.sendMessage({ content: 'step one', reportKind: 'progress', idempotencyKey: 'one' });
  const request = { content: 'choose A', reportKind: 'decision' as const, idempotencyKey: 'two' };
  const original = await a.adapter.sendMessage(request);
  assert.equal((await a.adapter.sendMessage(request)).messageId, original.messageId);
  await assert.rejects(a.adapter.sendMessage({ ...request, reportKind: 'acceptance' }), /conflict/);
  await a.adapter.sendMessage({ content: 'verify B', reportKind: 'acceptance', idempotencyKey: 'verify' });
  await b.adapter.sendMessage({ content: 'obsolete', reportKind: 'decision', idempotencyKey: 'three' });
  await client.updateTaskStatus(b.task.id, { status: 'done' });
  second.connect();
  await waitFor(() => events.some(e => e.type === 'assistant.report_upserted' && e.report.status === 'superseded'));
  const notices = () => store.getAssistantMessages(conv).filter(m => m.id.startsWith('notice-'));
  await delay(100);
  assert.equal(notices().length, 0);
  release();
  await waitFor(() => notices().length === 1);
  assert.match(notices()[0].content, /choose A[\s\S]*verify B/);
  assert.doesNotMatch(notices()[0].content, /obsolete|step one|approval: yes/);
  assert.equal(prompts.length, 1);
  const snapshot = await client.getSnapshot();
  assert.deepEqual(snapshot.assistant?.reports, (await second.getAssistantState()).reports);
  assert.equal(snapshot.assistant?.reports?.filter(r => r.kind === 'approval').length, 0);
  const next = await restart();
  await delay(100);
  assert.equal(next.store.getAssistantMessages(conv).filter(m => m.id.startsWith('notice-')).length, 1);
  assert.deepEqual((await next.client.getAssistantState()).reports, snapshot.assistant?.reports);
});

test('only original approval is actionable and a second window cannot reverse it', async t => {
  const { client, second, store, create, conv } = await fixture(t);
  const a = await create('approval');
  await client.sendMessage(a.task.id, { content: 'ask permission', targetRoleIds: ['role-codex'] });
  const approval = () => store.getAssistantReports().find(r => r.kind === 'approval');
  await waitFor(() => Boolean(approval()));
  const report = approval()!;
  assert.equal(report.approvalId, 'approval-one');
  assert.equal(report.taskId, a.task.id);
  await client.sendAssistantMessage(conv, { content: '批准' });
  assert.equal(approval()?.status, 'open');
  await client.resolveApproval(a.task.id, report.sourceMessageId!, { approved: false });
  await assert.rejects(second.resolveApproval(a.task.id, report.sourceMessageId!, { approved: true }), /resolved/);
  assert.equal(approval()?.resolution, 'rejected');
  assert.equal(approval()?.status, 'resolved');
});

test('two windows commit one human decision to its exact source and retry without waking twice', async t => {
  const { client, second, create, store, turns, restart, server, conv, prompts } = await fixture(t);
  const a = await create('decision');
  const b = await create('unrelated');
  const request = { content: 'choose a strategy', reportKind: 'decision' as const, idempotencyKey: 'decision' };
  await assert.rejects(a.adapter.sendMessage({ ...request, targetRoleIds: ['role-codex'] }), /invalid_report/);
  await assert.rejects(a.adapter.sendMessage({ ...request, reportKind: 'approval' as never }), /invalid_report/);
  await assert.rejects(a.adapter.sendMessage({ ...request, ...{ taskId: b.task.id } }), /invalid_report/);
  const { messageId } = await a.adapter.sendMessage(request);
  const report = store.getAssistantReports().find(r => r.kind === 'decision')!;
  const input = { clientMsgId: 'choice', expectedRevision: report.revision, action: 'decide' as const, note: 'use A' };
  const agent = new QuestClient({ baseUrl: server.baseUrl, token: a.toolToken });
  await assert.rejects(agent.resolveAssistantReport(report.id, input), /unauthorized|denied|forbidden/);
  await assert.rejects(client.resolveAssistantReport(report.id, { ...input, action: 'accept' }), /invalid_report_action/);
  await assert.rejects(client.resolveAssistantReport(report.id, { ...input, expectedRevision: 9 }), /stale/);
  const other = await client.createAssistantTopic({ title: 'other' });
  await assert.rejects(client.sendAssistantMessage(other.id, { content: 'why', reportId: report.id }), /not_found/);
  await client.sendAssistantMessage(conv, { content: '批准', reportId: report.id, clientMsgId: 'why' });
  await waitFor(() => prompts.length === 1);
  assert.match(prompts[0], /choose a strategy/);
  assert.doesNotMatch(prompts[0], /unrelated/);
  assert.equal(store.getAssistantReport(report.id)?.status, 'open');
  await assert.rejects(client.sendAssistantMessage(conv, { content: '批准', clientMsgId: 'why' }), /conflict/);
  const results = await Promise.allSettled([
    client.resolveAssistantReport(report.id, input),
    second.resolveAssistantReport(report.id, { ...input, clientMsgId: 'other', note: 'use B' }),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const chosen = results[0].status === 'fulfilled' ? input : { ...input, clientMsgId: 'other', note: 'use B' };
  const resolved = await client.resolveAssistantReport(report.id, chosen);
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.revision, report.revision + 1);
  await assert.rejects(client.resolveAssistantReport(report.id, { ...chosen, note: 'change' }), /conflict/);
  await waitFor(() => turns.length === 1);
  assert.ok(turns[0].includes(chosen.note));
  assert.equal(store.getTaskMessages(b.task.id).length, 0);
  const replies = store.getTaskMessages(a.task.id).filter(m => m.quotes?.[0]?.messageId === messageId);
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0].targetRoleIds, ['role-codex']);
  const next = await restart();
  const resumed = new QuestClient({ baseUrl: next.server.baseUrl, token: server.token });
  assert.deepEqual(await resumed.resolveAssistantReport(report.id, chosen), resolved);
  assert.equal(turns.length, 1);
});

test('topic dispatch binds ticket and task, archive preserves global acceptance and never forwards private chat', async t => {
  const { client, conv, members, dir, turns, prompts, store, server } = await fixture(t);
  const project = await client.bindProject({ name: 'project', rootPath: dir });
  const topic = await client.createAssistantTopic({ title: 'topic', projectIds: [project.id] });
  const other = await client.createAssistantTopic({ title: 'other', projectIds: [project.id] });
  const source = await client.sendAssistantMessage(topic.id, { content: 'PRIVATE' });
  const dispatch = await client.requestAssistantDispatch(topic.id, {
    clientMsgId: 'dispatch', sourceMessageId: source.id, projectId: project.id, title: 'task',
    description: 'public work', members, targetRoleId: 'role-codex',
  });
  const ticket = store.getAssistantReports().find(r => r.approvalId === dispatch.approvalId)!;
  assert.equal(ticket.conversationId, topic.id);
  await assert.rejects(client.resolveAssistantReport(ticket.id, {
    clientMsgId: 'approve', expectedRevision: ticket.revision, action: 'decide',
  }), /invalid_report_action/);
  await client.resolveOperationApproval(ticket.approvalId!, { approved: true });
  const { taskId } = await client.resumeAssistantDispatch(dispatch.id);
  assert.equal(store.getAssistantReport(ticket.id)?.status, 'resolved');
  await waitFor(() => turns.length === 1);
  const { adapter } = server.issueAgentToolContext(taskId!, 'role-codex');
  await adapter.sendMessage({ content: 'review this', reportKind: 'acceptance', idempotencyKey: 'review' });
  const report = store.getAssistantReports().find(r => r.kind === 'acceptance')!;
  assert.equal(report.conversationId, topic.id);
  await waitFor(() => store.getAssistantMessages(topic.id).some(m => m.content.includes(report.id)));
  assert.ok(store.getAssistantMessages(conv).some(m => m.content.includes(report.id)));
  assert.equal(store.getAssistantMessages(other.id).length, 0);
  await assert.rejects(client.sendAssistantMessage(other.id, { reportId: report.id, content: 'why' }), /not_found/);
  await client.archiveAssistantConversation(topic.id);
  await client.sendAssistantMessage(conv, { reportId: report.id, content: 'why' });
  await waitFor(() => prompts.length === 2);
  assert.doesNotMatch(prompts[1], /PRIVATE/);
  await client.resolveAssistantReport(report.id, { clientMsgId: 'accept', action: 'accept', expectedRevision: 1 });
  assert.equal(store.getTaskMessages(taskId!).at(-1)?.content, '验收通过');
  assert.equal(turns.length, 1);
});

test('failed startup after returning a completed task for changes stays visible and notifies once across restart', async t => {
  const { client, create, store, server, conv, turns, prompts, release, restart } = await fixture(t, true);
  const { task, adapter } = await create('completed');
  await client.sendAssistantMessage(conv, { content: 'busy' });
  await waitFor(() => prompts.length === 1);
  await adapter.sendMessage({ content: 'review', reportKind: 'acceptance', idempotencyKey: 'review' });
  await client.updateTaskStatus(task.id, { status: 'done' });
  const report = store.getAssistantReports().find(r => r.kind === 'acceptance')!;
  const input = { clientMsgId: 'return', expectedRevision: report.revision,
    action: 'request_changes' as const, note: 'fix formatting' };
  const result = await client.resolveAssistantReport(report.id, input);
  const deliveryId = 'answer-' + report.id;
  await waitFor(() => store.getDelivery(deliveryId)?.status === 'failed');
  const progress = (await client.getAssistantState()).reports!.find(r => r.kind === 'progress')!;
  assert.equal(store.getTask(task.id)?.status, 'done');
  assert.equal(progress.status, 'open', JSON.stringify(progress));
  assert.equal(progress.sourceMessageId, store.getDelivery(deliveryId)?.messageId);
  assert.match(progress.summary, /退回修改未送达.*核对原任务/);
  const notices = (db: QuestStore) => db.getAssistantMessages(conv).filter(m => m.id.startsWith('notice-'));
  assert.equal(notices(store).length, 0);
  release();
  await waitFor(() => notices(store).length === 1);
  assert.ok(notices(store)[0].content.includes(progress.summary));
  const next = await restart();
  const resumed = new QuestClient({ baseUrl: next.server.baseUrl, token: server.token });
  assert.deepEqual(await resumed.resolveAssistantReport(report.id, input), result);
  await assert.rejects(next.client.reconcileDelivery(task.id, deliveryId, { action: 'retry' }), /retry_denied/);
  await delay(120);
  assert.equal(notices(next.store).length, 1);
  assert.deepEqual(next.store.getAssistantReport(progress.id), progress);
  assert.equal(next.store.getDelivery(deliveryId)?.status, 'failed');
  assert.equal(next.store.getNextQueuedDelivery(task.id), undefined);
  assert.equal(turns.length, 0);
});

test('cancelling an uncertain change request on a completed task clears the blocker without reporting a failure', async t => {
  const { client, create, store, turns, restart } = await fixture(t);
  const { task, adapter } = await create('unknown outcome');
  await adapter.sendMessage({ content: 'review', reportKind: 'acceptance', idempotencyKey: 'review' });
  await client.updateTaskStatus(task.id, { status: 'done' });
  const report = store.getAssistantReports().find(r => r.kind === 'acceptance')!;
  await client.resolveAssistantReport(report.id, {
    action: 'request_changes', note: 'lose response', expectedRevision: report.revision, clientMsgId: 'return',
  });
  const id = 'progress-' + task.id;
  await waitFor(() => !!store.getAssistantReport(id)?.summary.includes('投递结果待核实'));
  assert.equal(store.getAssistantReport(id)?.status, 'open');
  await client.reconcileDelivery(task.id, 'answer-' + report.id, { action: 'cancel' });
  await waitFor(() => store.getAssistantReport(id)?.status === 'resolved');
  const next = await restart();
  assert.equal(next.store.getAssistantReport(id)?.status, 'resolved');
  assert.equal(turns.length, 1);
});

test('change request keeps uncertain delivery across restart and forbids blind retry', async t => {
  const { client, create, turns, store, restart } = await fixture(t);
  const { task, adapter } = await create('uncertain');
  await adapter.sendMessage({ content: 'check', reportKind: 'acceptance', idempotencyKey: 'acceptance' });
  const report = store.getAssistantReports().find(r => r.kind === 'acceptance')!;
  const input = { action: 'request_changes' as const, note: 'lose response', expectedRevision: 1, clientMsgId: 'changes' };
  await client.resolveAssistantReport(report.id, input);
  const delivery = store.getTaskMessages(task.id).flatMap(m => m.deliveries ?? [])[0];
  await waitFor(() => store.getDelivery(delivery.id)?.status === 'pending_reconcile');
  await client.resolveAssistantReport(report.id, input);
  const next = await restart();
  assert.equal(next.store.getDelivery(delivery.id)?.status, 'pending_reconcile');
  await assert.rejects(next.client.reconcileDelivery(task.id, delivery.id, { action: 'retry' }), /retry_denied/);
  await next.client.reconcileDelivery(task.id, delivery.id, { action: 'confirm_delivered' });
  assert.equal(turns.length, 1);
});

test('resolution rolls back message, revision and delivery together and checks full original text on retry', async t => {
  const { client, store, create, turns } = await fixture(t);
  const { adapter, task } = await create('rollback');
  const content = 'same excerpt '.repeat(30);
  const { messageId } = await adapter.sendMessage({ content: content + 'A', reportKind: 'decision', idempotencyKey: 'source' });
  const report = store.getAssistantReports().find(r => r.kind === 'decision')!;
  const input = { action: 'decide' as const, note: 'do it', expectedRevision: 1, clientMsgId: 'resolve' };
  const write = t.mock.method(store, 'saveIdempotent', () => { throw new Error('synthetic rollback'); });
  await assert.rejects(client.resolveAssistantReport(report.id, input), /synthetic rollback/);
  write.mock.restore();
  assert.equal(store.getTaskMessages(task.id).length, 1);
  assert.equal(store.getNextQueuedDelivery(task.id), undefined);
  assert.deepEqual(store.getAssistantReport(report.id), report);
  store.appendMessage({ ...store.getMessage(messageId)!, content: content + 'B' });
  await assert.rejects(client.resolveAssistantReport(report.id, input), /source_changed|stale/);
  assert.equal(turns.length, 0);
});

test('runtime approval loses its callback on restart and cannot mark an interrupted task done', async t => {
  const { client, create, store, restart } = await fixture(t);
  const { task } = await create('approval');
  await client.sendMessage(task.id, { content: 'ask permission', targetRoleIds: ['role-codex'] });
  await waitFor(() => store.getAssistantReports().some(r => r.kind === 'approval'));
  const report = store.getAssistantReports().find(r => r.kind === 'approval')!;
  const original = store.getMessage(report.sourceMessageId!)!;
  store.appendMessage({ ...original, id: 'msg-1234abcd' });
  const next = await restart();
  assert.equal(next.store.getMessage('msg-1234abcd')?.approval?.status, 'rejected');
  assert.equal(next.store.getAssistantReport(report.id)?.resolution, 'rejected');
  await assert.rejects(next.client.resolveApproval(task.id, report.sourceMessageId!, { approved: true }), /resolved/);
  assert.notEqual(next.store.getTask(task.id)?.status, 'done');
  assert.equal(next.store.getTaskMessages(task.id)[0].deliveries?.[0].status, 'pending_reconcile');
});

test('pending queue orders a new blocker after an earlier decision and drops recovered failures', async t => {
  const { client, create, store, conv, release } = await fixture(t);
  const a = await create('older');
  const b = await create('newer');
  await client.sendAssistantMessage(conv, { content: 'busy' });
  await client.updateTaskStatus(a.task.id, { status: 'in_progress' });
  await b.adapter.sendMessage({ content: 'which way', reportKind: 'decision', idempotencyKey: 'choose' });
  await client.updateTaskStatus(a.task.id, { status: 'waiting_human' });
  const c = await create('recovered');
  await client.sendMessage(c.task.id, { content: 'lose response', targetRoleIds: ['role-codex'] });
  await waitFor(() => store.getAssistantReports().some(r => r.taskId === c.task.id && r.summary.includes('失败')));
  await client.updateTaskStatus(c.task.id, { status: 'done' });
  release();
  const notice = () => store.getAssistantMessages(conv).find(m => m.id.startsWith('notice-'));
  await waitFor(() => !!notice());
  assert.match(notice()!.content, /which way[\s\S]*等待处理/);
  assert.doesNotMatch(notice()!.content, /失败/);
});

for (const action of ['accept', 'request_changes'] as const) {
  test(`completion while busy preserves acceptance through notification, restart and ${action}`, async t => {
    const { client, create, store, conv, prompts, turns, release, restart } = await fixture(t);
    const { task, adapter } = await create('ready for review');
    await client.sendAssistantMessage(conv, { content: 'busy' });
    await waitFor(() => prompts.length === 1);
    await adapter.sendMessage({ content: 'old decision', reportKind: 'decision', idempotencyKey: 'choice' });
    const source = await adapter.sendMessage({ content: 'review result', reportKind: 'acceptance', idempotencyKey: 'review' });
    const report = store.getAssistantReports().find(r => r.kind === 'acceptance')!;
    await client.updateTaskStatus(task.id, { status: 'done' });
    const state = await client.getAssistantState();
    assert.equal(state.reports?.find(r => r.kind === 'decision')?.status, 'superseded');
    assert.deepEqual(state.reports?.find(r => r.id === report.id), report);
    const notices = (db: QuestStore) => db.getAssistantMessages(conv).filter(m => m.id.startsWith('notice-'));
    await delay(80);
    assert.equal(notices(store).length, 0);
    release();
    await waitFor(() => notices(store).length === 1);
    assert.ok(notices(store)[0].content.includes(report.id));
    assert.doesNotMatch(notices(store)[0].content, /old decision/);
    const next = await restart();
    assert.deepEqual(next.store.getAssistantReport(report.id), report);
    const input = { clientMsgId: 'resolution', expectedRevision: report.revision, action,
      ...(action === 'request_changes' ? { note: 'fix formatting' } : {}) };
    const result = await next.client.resolveAssistantReport(report.id, input);
    assert.equal(result.status, 'resolved');
    assert.deepEqual(await next.client.resolveAssistantReport(report.id, input), result);
    if (action === 'request_changes') await waitFor(() => turns.length === 1);
    const replies = next.store.getTaskMessages(task.id).filter(m => m.quotes?.[0]?.messageId === source.messageId);
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0].targetRoleIds, action === 'accept' ? undefined : [source.senderRoleId]);
    assert.equal(turns.length, action === 'accept' ? 0 : 1);
    if (action === 'request_changes') assert.match(turns[0], /fix formatting/);
    assert.equal(notices(next.store).length, 1);
  });
}

test('substantive edits after completion still invalidate an unprocessed acceptance', async t => {
  const { client, create, store } = await fixture(t);
  const { task, adapter } = await create('revised scope');
  await adapter.sendMessage({ content: 'review', reportKind: 'acceptance', idempotencyKey: 'review' });
  const report = store.getAssistantReports().find(r => r.kind === 'acceptance')!;
  await client.updateTaskStatus(task.id, { status: 'done' });
  await client.updateTaskSteps(task.id, { steps: [{ title: 'additional requirement' }] });
  assert.equal(store.getAssistantReport(report.id)?.status, 'superseded');
  await assert.rejects(client.resolveAssistantReport(report.id, {
    clientMsgId: 'stale', action: 'accept', expectedRevision: report.revision,
  }), /report_stale/);
});

for (const action of ['decide', 'request_changes'] as const) {
  test(`${action} rejects missing and blank notes over HTTP without changing the task or consuming the key`, async t => {
    const { client, create, server, store, turns } = await fixture(t);
    const { task, adapter } = await create('needs instructions');
    const reportKind = action === 'decide' ? 'decision' : 'acceptance';
    await adapter.sendMessage({ content: 'question', reportKind, idempotencyKey: 'ask' });
    const report = store.getAssistantReports().find(r => r.kind === reportKind)!;
    const input = { clientMsgId: 'reply', expectedRevision: report.revision, action };
    const messages = store.getTaskMessages(task.id);
    const wrongAction = action === 'decide' ? 'request_changes' : 'decide';
    await assert.rejects(client.resolveAssistantReport(report.id, { ...input, action: wrongAction }), /invalid_report_action/);
    for (const note of [' \t\n　', undefined, '']) {
      const response = await fetch(`${server.baseUrl}/api/assistant/reports/${report.id}/resolve`, {
        method: 'POST', headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input, note }),
      });
      const body = await response.json() as { code?: string; status?: string };
      assert.equal(response.status, 400, JSON.stringify({ status: body.status, turns: turns.length }));
      assert.equal(body.code, 'report_note_required');
      assert.deepEqual(store.getAssistantReport(report.id), report);
      assert.deepEqual(store.getTaskMessages(task.id), messages);
      assert.equal(store.getIdempotentEntry('assistant:reply'), null);
      assert.equal(store.getNextQueuedDelivery(task.id), undefined);
      assert.equal(turns.length, 0);
    }
    const result = await client.resolveAssistantReport(report.id, { ...input, note: '  concrete instructions  ' });
    assert.match(result.resolution!, /：concrete instructions$/);
    await waitFor(() => turns.length === 1);
  });
}
