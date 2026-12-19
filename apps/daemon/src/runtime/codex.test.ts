import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { QuestStore } from '../store.js';
import { CodexRuntime } from './codex.js';

// A real stdio child keeps the first turn open until the parent interrupts it.
const server = `
const send = data => console.log(JSON.stringify(data));
let turn = 0;
const threadId = 'thread-1';
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  const delta = text => send({ method: 'item/agentMessage/delta',
    params: { threadId, turnId: String(turn), delta: text } });
  const end = status => send({ method: 'turn/completed',
    params: { threadId, turn: { status, id: String(turn) } } });
  if (method === 'initialize') reply({});
  if (method === 'thread/resume' && params.threadId === threadId) reply({ thread: { id: threadId } });
  if (method === 'turn/start') {
    reply({ turn: { id: String(++turn) } });
    send({ method: 'turn/started', params: { threadId, turn: { id: String(turn) } } });
    delta(turn === 1 ? 'trees' : 'READY');
    if (turn === 2) end('completed');
  }
  if (method === 'turn/steer' && params.expectedTurnId === '1') {
    delta(params.input[0].text);
    reply({});
  }
  if (method === 'turn/interrupt' && params.turnId === '1') {
    end('interrupted');
    reply({});
  }
});
`;

test('Codex resumes a thread, steers in flight, rejects stale Esc and continues after interrupt',
  { timeout: 5000 }, async t => {
    const store = new QuestStore({ dbPath: ':memory:', seedDemo: true });
    t.after(() => store.close());
    const role = store.getRole('role-codex')!;
    const events = new EventEmitter();
    const chunks: string[] = [];
    const handle = await new CodexRuntime().start(store.getTask('task-101')!, {
      ...role, command: 'bash', args: ['-c', 'cat | "$1" -e "$2" | cat', 'probe', process.execPath, server],
    }, {
      onStatus: (_, __, id) => { if (id) events.emit('started', id); },
      onDelta: text => chunks.push(text),
      onExternalSessionId: id => assert.equal(id, 'thread-1'),
      onProcess: () => {},
      onApprovalRequest: async () => false,
    }, 'thread-1');
    t.after(() => handle.stop());
    const started = once(events, 'started');
    const first = handle.sendTurn('begin');
    const [id] = await started;
    await assert.rejects(handle.interrupt('stale'));
    await handle.steer(id, 'OCEAN');
    await handle.interrupt(id);
    assert.match(await first, /treesOCEAN.*已中断/s);
    await assert.rejects(handle.steer(id, 'stale'));
    assert.equal(await handle.sendTurn('continue'), 'READY');
    assert.deepEqual(chunks, ['trees', 'OCEAN', 'READY']);
  });

test('Codex rejects invalid cwd and surfaces stderr tail on startup crash', { timeout: 5000 }, async t => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: true });
  t.after(() => store.close());
  const role = store.getRole('role-codex')!;
  const task = store.getTask('task-101')!;
  const noopCb = {
    onStatus: () => {},
    onDelta: () => {},
    onExternalSessionId: () => {},
    onProcess: () => {},
    onApprovalRequest: async () => false,
  };

  await assert.rejects(
    () => new CodexRuntime().start({ ...task, cwd: '~/invalid-home' }, role, noopCb),
    /有效的任务工作目录/,
  );

  await assert.rejects(
    () =>
      new CodexRuntime().start(
        task,
        {
          ...role,
          command: process.execPath,
          args: ['-e', 'console.error("codex auth missing"); process.exit(2);'],
        },
        noopCb,
      ),
    /code 2.*codex auth missing/,
  );
});

test('Codex ignores blank stdout lines and reports isAlive false after exit', { timeout: 5000 }, async t => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: true });
  t.after(() => store.close());
  const role = store.getRole('role-codex')!;
  const script = `
const send = data => console.log(JSON.stringify(data));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    console.log('');
    send({ id, result: {} });
  }
  if (method === 'thread/start') {
    send({ id, result: { thread: { id: 'thread-alive' } } });
  }
  if (method === 'turn/start') {
    send({ id, result: { turn: { id: 't1' } } });
    send({ method: 'turn/started', params: { threadId: 'thread-alive', turn: { id: 't1' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thread-alive', turnId: 't1', delta: 'OK' } });
    send({ method: 'turn/completed', params: { threadId: 'thread-alive', turn: { id: 't1', status: 'completed' } } });
    setTimeout(() => process.exit(0), 20);
  }
});
`;
  const handle = await new CodexRuntime().start(
    store.getTask('task-101')!,
    { ...role, command: process.execPath, args: ['-e', script] },
    {
      onStatus: () => {},
      onDelta: () => {},
      onExternalSessionId: () => {},
      onProcess: () => {},
      onApprovalRequest: async () => false,
    },
  );
  t.after(() => handle.stop());
  assert.equal(handle.isAlive?.(), true);
  assert.equal(await handle.sendTurn('ping'), 'OK');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(handle.isAlive?.(), false);
});

test('Codex lists models and applies model and reasoning effort on start and switch', { timeout: 5000 }, async t => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: true });
  t.after(() => store.close());
  const role = store.getRole('role-codex')!;
  const script = `
const send = data => console.log(JSON.stringify(data));
let turn = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: {} });
  if (method === 'model/list') {
    send({
      id,
      result: {
        data: [
          {
            id: 'gpt-6.3-astra',
            model: 'gpt-6.3-astra',
            displayName: 'GPT-6.3-Astra',
            isDefault: true,
            hidden: false,
            defaultReasoningEffort: 'low',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fast' },
              { reasoningEffort: 'high', description: 'Deep' },
            ],
          },
          {
            id: 'hidden-model',
            displayName: 'Hidden',
            hidden: true,
          },
        ],
      },
    });
  }
  if (method === 'thread/start') {
    send({ id, result: { thread: { id: 'thread-m-' + (params.model || 'default') } } });
  }
  if (method === 'turn/start') {
    const tid = 'turn-' + (++turn);
    send({ id, result: { turn: { id: tid } } });
    send({ method: 'turn/started', params: { threadId: params.threadId, turn: { id: tid } } });
    send({
      method: 'item/agentMessage/delta',
      params: { threadId: params.threadId, turnId: tid, delta: (params.model || 'default') + '/' + (params.effort || 'default') },
    });
    send({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: tid, status: 'completed' } } });
  }
});
`;
  const testRole = { ...role, command: process.execPath, args: ['-e', script] };
  const runtime = new CodexRuntime();
  const models = await runtime.listModels(testRole);
  assert.equal(models.length, 1);
  assert.equal(models[0].id, 'gpt-6.3-astra');
  assert.deepEqual(
    models[0].supportedReasoningEfforts?.map((e) => e.id),
    ['low', 'high'],
  );

  const handle = await runtime.start(
    store.getTask('task-101')!,
    testRole,
    {
      onStatus: () => {},
      onDelta: () => {},
      onExternalSessionId: () => {},
      onProcess: () => {},
      onApprovalRequest: async () => false,
    },
    undefined,
    { model: 'gpt-6.3-astra', reasoningEffort: 'high' },
  );
  t.after(() => handle.stop());
  assert.equal(await handle.sendTurn('first'), 'gpt-6.3-astra/high');
  await handle.setModelConfig?.({ model: 'gpt-6.2-sol', reasoningEffort: 'medium' });
  assert.equal(await handle.sendTurn('second'), 'gpt-6.2-sol/medium');
});
