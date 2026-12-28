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

async function fixture(t: TestContext) {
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
