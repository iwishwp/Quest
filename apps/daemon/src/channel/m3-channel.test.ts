import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { QuestClient } from '@quest/client';
import type { QuestEvent } from '@quest/protocol';
import WebSocket from 'ws';
import { SteerNotDispatchedError } from '../runtime/types.js';
import { startTestDaemonServer as startDaemonServer } from '../test-helpers.js';
import { QuestStore } from '../store.js';

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitFor timed out');
}

test('M3.2: record-only notes never wake agents; text/code/quoted @ never triggers; minimal context & strict Task isolation', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const codexPrompts: string[] = [];
  const agyPrompts: string[] = [];

  const fakeCodex = {
    kind: 'codex' as const,
    async start(
      _task: unknown,
      _role: unknown,
      cb: { onStatus: (s: 'idle' | 'working', d?: string, t?: string) => void; onExternalSessionId: (id: string) => void },
      threadId?: string,
    ) {
      cb.onExternalSessionId(threadId ?? 'ext-codex-iso');
      cb.onStatus('idle');
      return {
        isAlive: () => true,
        async sendTurn(prompt: string) {
          codexPrompts.push(prompt);
          cb.onStatus('idle');
          return `codex-ok:${codexPrompts.length}`;
        },
        stop() {},
      };
    },
  };

  const fakeAcp = {
    kind: 'acp' as const,
    async start(
      _task: unknown,
      _role: unknown,
      cb: { onStatus: (s: 'idle' | 'working') => void; onExternalSessionId: (id: string) => void },
      threadId?: string,
    ) {
      cb.onExternalSessionId(threadId ?? 'ext-agy-iso');
      cb.onStatus('idle');
      return {
        isAlive: () => true,
        async sendTurn(prompt: string) {
          agyPrompts.push(prompt);
          cb.onStatus('idle');
          return `agy-ok:${agyPrompts.length}`;
        },
        stop() {},
      };
    },
  };

  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: { codex: fakeCodex, acp: fakeAcp },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    const taskA = await client.createTask({
      title: 'Channel Isolation A',
      description: 'Verify minimal context and strict Task isolation',
      members: [
        { roleId: 'role-codex', responsibility: '审查' },
        { roleId: 'role-agy-coder', responsibility: '开发' },
      ],
    });
    const taskB = await client.createTask({
      title: 'Secret Task B',
      description: 'TOP_SECRET_TASK_B_DESC',
      members: [{ roleId: 'role-codex', responsibility: '开发' }],
    });

    // Record a secret message in Task B
    const taskBMsg = await client.sendMessage(taskB.id, {
      content: 'TOP_SECRET_TASK_B_MSG @Codex',
      targetRoleIds: [],
    });
    assert.deepEqual(taskBMsg.targetRoleIds, []);
    assert.deepEqual(taskBMsg.deliveries, []);

    // 1. Record-only note in Task A containing @Codex, @Antigravity, and code block -> NEVER wakes anyone, keeps todo status
    const note1 = await client.sendMessage(taskA.id, {
      content: 'SECRET_UNQUOTED_NOTE_A: 普通文本 @Codex 和 ```ts\n// @Antigravity\n``` 不应触发唤醒',
      targetRoleIds: [],
    });
    const note2 = await client.sendMessage(taskA.id, {
      content: 'QUOTED_SPEC_FACT: 请按 M3.2 规范实现，正文里写 @Antigravity 也不应唤醒',
    }); // omitting both targetRoleIds and targetRoleId => record-only note
    assert.deepEqual(note1.targetRoleIds, []);
    assert.deepEqual(note1.deliveries, []);
    assert.deepEqual(note2.targetRoleIds, []);
    assert.deepEqual(note2.deliveries, []);

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(codexPrompts.length, 0, 'record-only notes must never wake Codex');
    assert.equal(agyPrompts.length, 0, 'record-only notes must never wake Antigravity');
    assert.equal(store.getTask(taskA.id)?.status, 'todo', 'record-only note must not flip task status');

    // 2. Cross-task quote MUST be rejected (400) with zero side effects
    await assert.rejects(
      () =>
        client.sendMessage(taskA.id, {
          content: '尝试跨任务引用',
          targetRoleIds: ['role-codex'],
          quoteMessageIds: [taskBMsg.id],
        }),
      /invalid_quote_message/,
    );
    assert.equal(codexPrompts.length, 0);

    // 3. Structured @Codex quoting note2 -> ONLY Codex wakes; prompt has Task A goal, members, note2 quote, and directed content; NEVER has note1 or Task B
    const directed1 = await client.sendMessage(taskA.id, {
      content: '请审查这份需求（文本中的 @Antigravity 不应唤醒）',
      targetRoleIds: ['role-codex'],
      quoteMessageIds: [note2.id],
    });
    assert.deepEqual(directed1.targetRoleIds, ['role-codex']);
    assert.equal(directed1.quotes?.length, 1);
    assert.equal(directed1.quotes?.[0].messageId, note2.id);

    await waitFor(() => codexPrompts.length === 1);
    assert.equal(agyPrompts.length, 0, 'unselected Antigravity must never wake');
    const firstPrompt = codexPrompts[0];
    assert.match(firstPrompt, /Channel Isolation A/);
    assert.match(firstPrompt, /审查/);
    assert.match(firstPrompt, /QUOTED_SPEC_FACT/);
    assert.match(firstPrompt, /请审查这份需求/);
    assert.doesNotMatch(firstPrompt, /SECRET_UNQUOTED_NOTE_A/);
    assert.doesNotMatch(firstPrompt, /TOP_SECRET_TASK_B/);

    // 4. Subsequent wake-up without task change or quote -> minimal directed content only
    await client.sendMessage(taskA.id, {
      content: '第二轮简短跟进',
      targetRoleIds: ['role-codex'],
    });
    await waitFor(() => codexPrompts.length === 2);
    assert.equal(codexPrompts[1], '第二轮简短跟进');

    // 5. Adding a member changes Task context -> next wake-up includes [任务变化]
    await client.addTaskMember(taskA.id, { roleId: 'role-pi-reviewer', responsibility: '测试' });
    await client.sendMessage(taskA.id, {
      content: '第三轮确认新成员',
      targetRoleIds: ['role-codex'],
    });
    await waitFor(() => codexPrompts.length === 3);
    assert.match(codexPrompts[2], /\[任务变化\]/);
    assert.match(codexPrompts[2], /Pi/);
    assert.match(codexPrompts[2], /第三轮确认新成员/);
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.2: multi-recipient per-recipient delivery status, strict serial FIFO queue, failure isolation, steer vs queue, and idempotency', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const executionLog: string[] = [];
  let inFlightCount = 0;
  let maxConcurrency = 0;
  let releaseCodex: (() => void) | null = null;
  let failCodexNext = false;
  const steeredPrompts: string[] = [];

  const fakeCodex = {
    kind: 'codex' as const,
    async start(
      _task: unknown,
      _role: unknown,
      cb: { onStatus: (s: 'idle' | 'working', d?: string, t?: string) => void; onExternalSessionId: (id: string) => void },
    ) {
      cb.onExternalSessionId('ext-codex-q');
      cb.onStatus('idle');
      let currentTurnId: string | null = null;
      return {
        isAlive: () => true,
        async sendTurn(prompt: string) {
          inFlightCount += 1;
          maxConcurrency = Math.max(maxConcurrency, inFlightCount);
          executionLog.push('codex:start');
          currentTurnId = `turn-codex-${executionLog.length}`;
          cb.onStatus('working', 'running', currentTurnId);
          try {
            if (failCodexNext) {
              failCodexNext = false;
              throw new Error('simulated_codex_turn_error');
            }
            if (prompt.includes('HOLD_CODEX')) {
              await new Promise<void>((resolve) => {
                releaseCodex = resolve;
              });
            }
            executionLog.push('codex:end');
            return `codex-reply:${prompt.slice(-20)}`;
          } finally {
            currentTurnId = null;
            inFlightCount -= 1;
            cb.onStatus('idle');
          }
        },
        async steer(turnId: string, prompt: string) {
          if (turnId !== currentTurnId) throw new Error('turn_not_active');
          steeredPrompts.push(prompt);
          executionLog.push(`codex:steer:${prompt}`);
        },
        stop() {},
      };
    },
  };

  const fakeAcp = {
    kind: 'acp' as const,
    async start(
      _task: unknown,
      _role: unknown,
      cb: { onStatus: (s: 'idle' | 'working') => void; onExternalSessionId: (id: string) => void },
    ) {
      cb.onExternalSessionId('ext-agy-q');
      cb.onStatus('idle');
      return {
        isAlive: () => true,
        async sendTurn(prompt: string) {
          inFlightCount += 1;
          maxConcurrency = Math.max(maxConcurrency, inFlightCount);
          executionLog.push('agy:start');
          cb.onStatus('working');
          await new Promise((r) => setTimeout(r, 25));
          executionLog.push('agy:end');
          inFlightCount -= 1;
          cb.onStatus('idle');
          return `agy-reply:${prompt.slice(-20)}`;
        },
        stop() {},
      };
    },
  };

  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: { codex: fakeCodex, acp: fakeAcp },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const wsEvents: QuestEvent[] = [];
    const ws = new WebSocket(`${daemon.wsUrl}?token=${daemon.token}&afterSeq=0`);
    await new Promise<void>((resolve) => ws.once('open', resolve));
    ws.on('message', (d) => wsEvents.push(JSON.parse(String(d)) as QuestEvent));

    const task = await client.createTask({
      title: 'Queue & Steer Task',
      description: 'Serial queue and steer verification',
      members: [
        { roleId: 'role-codex', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
      ],
    });

    // 1. Multi-recipient message (with duplicate roleId in input -> deduped to 2 deliveries)
    const multiMsg = await client.sendMessage(task.id, {
      clientMsgId: 'idem-multi-1',
      content: 'HOLD_CODEX 请两位按顺序处理',
      targetRoleIds: ['role-codex', 'role-agy-coder', 'role-codex'],
    });
    assert.equal(multiMsg.deliveries?.length, 2);
    assert.deepEqual(
      multiMsg.deliveries?.map((d) => d.roleId),
      ['role-codex', 'role-agy-coder'],
    );

    // Wait until Codex is actively holding its turn
    await waitFor(() => Boolean(releaseCodex));

    // Idempotent retry with same clientMsgId must NOT duplicate message or wake again
    const dupRetry = await client.sendMessage(task.id, {
      clientMsgId: 'idem-multi-1',
      content: 'HOLD_CODEX 请两位按顺序处理',
      targetRoleIds: ['role-codex', 'role-agy-coder'],
    });
    assert.equal(dupRetry.id, multiMsg.id);
    assert.equal(dupRetry.deliveries?.[0].status, 'delivering');
    assert.equal(dupRetry.deliveries?.[1].status, 'queued');

    // 2. While Codex is active:
    //    a) Human default (deliveryMode: 'auto') to Codex -> STEERS into active turn!
    const steeredMsg = await client.sendMessage(task.id, {
      content: '追加一条细节',
      targetRoleIds: ['role-codex'],
    });
    assert.equal(steeredMsg.deliveries?.length, 1);
    assert.equal(steeredMsg.deliveries?.[0].status, 'delivered');
    assert.equal(steeredMsg.deliveries?.[0].deliveryMethod, 'steer');
    assert.equal(steeredPrompts.length, 1);
    assert.equal(steeredPrompts[0], '追加一条细节');

    //    b) Explicit queue (deliveryMode: 'queue') to Codex -> QUEUES behind agy!
    const queuedForCodex = await client.sendMessage(task.id, {
      content: '排队等下一轮',
      targetRoleIds: ['role-codex'],
      deliveryMode: 'queue',
    });
    assert.equal(queuedForCodex.deliveries?.[0].status, 'queued');

    //    c) Explicit steer to Antigravity while Codex is running -> 409!
    await assert.rejects(
      () =>
        client.sendMessage(task.id, {
          content: '非法追加给非当前成员',
          targetRoleIds: ['role-agy-coder'],
          deliveryMode: 'steer',
        }),
      /409/,
    );

    // Release Codex -> agy runs 2nd -> queuedForCodex runs 3rd, strictly serially!
    releaseCodex!();
    releaseCodex = null;

    await waitFor(() => {
      const m = store.getMessage(queuedForCodex.id);
      return m?.deliveries?.[0]?.status === 'delivered';
    });

    assert.equal(maxConcurrency, 1, 'same Task must strictly execute serially (max concurrency = 1)');
    assert.deepEqual(executionLog, [
      'codex:start',
      'codex:steer:追加一条细节',
      'codex:end',
      'agy:start',
      'agy:end',
      'codex:start',
      'codex:end',
    ]);

    const finalMulti = store.getMessage(multiMsg.id);
    assert.equal(finalMulti?.deliveries?.[0].status, 'delivered');
    assert.equal(finalMulti?.deliveries?.[1].status, 'delivered');
    assert.ok(wsEvents.some((e) => e.type === 'message.updated' && e.message.id === multiMsg.id));

    // 3. Failure isolation in multi-recipient message: Codex fails, Antigravity still runs and succeeds
    failCodexNext = true;
    const partialFailMsg = await client.sendMessage(task.id, {
      content: '测试首个收件人失败不影响第二个',
      targetRoleIds: ['role-codex', 'role-agy-coder'],
    });
    await waitFor(() => {
      const m = store.getMessage(partialFailMsg.id);
      return m?.deliveries?.[0]?.status === 'failed' && m?.deliveries?.[1]?.status === 'delivered';
    });
    const checkedPartial = store.getMessage(partialFailMsg.id);
    assert.equal(checkedPartial?.deliveries?.[0].status, 'failed');
    assert.match(checkedPartial?.deliveries?.[0].statusDetail ?? '', /EXECUTION_FAILED/);
    assert.doesNotMatch(checkedPartial?.deliveries?.[0].statusDetail ?? '', /simulated_codex_turn_error/);
    assert.equal(checkedPartial?.deliveries?.[1].status, 'delivered');

    ws.close();
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.2: Daemon restart reconciles delivering/queued into pending_reconcile without blind replay, supports reconcile actions, and preserves legacy DB rows', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m3-restart-'));
  const dbPath = path.join(tmpRoot, 'quest.sqlite');

  let releaseFirstRun: (() => void) | null = null;
  let restartTurnCalls = 0;

  try {
    // Phase 1: Start daemon #1, leave 1 delivering + 1 queued in SQLite, then close daemon
    const store1 = new QuestStore({ dbPath, seedDemo: false });
    const daemon1 = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      store: store1,
      runtimes: {
        codex: {
          kind: 'codex',
          async start(_t, _r, cb) {
            cb.onExternalSessionId('ext-restart-1');
            cb.onStatus('idle');
            return {
              isAlive: () => true,
              async sendTurn() {
                cb.onStatus('working', 'running', 'turn-inflight-1');
                await new Promise<void>((resolve) => {
                  releaseFirstRun = resolve;
                });
                return 'never-finished-before-crash';
              },
              stop() {},
            };
          },
        },
      },
    });

    const client1 = new QuestClient({ baseUrl: daemon1.baseUrl, token: daemon1.token });
    const task = await client1.createTask({
      title: 'Restart Reconcile Task',
      description: 'Verify no blind replay on restart',
      members: [
        { roleId: 'role-codex', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
      ],
    });

    // Also insert a legacy pre-M3.2 message (no targetRoleIds/deliveries) directly into SQLite
    store1.appendMessage({
      id: 'msg-legacy-1',
      taskId: task.id,
      channelId: `ch-${task.id}`,
      authorId: 'human',
      authorName: '你',
      kind: 'user',
      content: '历史遗留消息',
      createdAt: Date.now() - 1000,
    });

    const msgInFlight = await client1.sendMessage(task.id, {
      content: '重启时仍在执行且有副作用的操作',
      targetRoleIds: ['role-codex', 'role-agy-coder'],
    });
    await waitFor(() => Boolean(releaseFirstRun));
    // Verify DB currently has 1 delivering + 1 queued
    const beforeCrash = store1.getMessage(msgInFlight.id);
    assert.equal(beforeCrash?.deliveries?.[0].status, 'delivering');
    assert.equal(beforeCrash?.deliveries?.[1].status, 'queued');

    // Simulate daemon shutdown while turn is in-flight
    await daemon1.close();
    store1.close();

    // Phase 2: Restart daemon #2 on same SQLite DB
    const store2 = new QuestStore({ dbPath, seedDemo: false });
    const daemon2 = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      store: store2,
      runtimes: {
        codex: {
          kind: 'codex',
          async start(_t, _r, cb) {
            cb.onExternalSessionId('ext-restart-1');
            cb.onStatus('idle');
            return {
              isAlive: () => true,
              async sendTurn(prompt: string) {
                restartTurnCalls += 1;
                cb.onStatus('idle');
                return `restarted-codex:${prompt}`;
              },
              stop() {},
            };
          },
        },
        acp: {
          kind: 'acp',
          async start(_t, _r, cb) {
            cb.onExternalSessionId('ext-restart-agy');
            cb.onStatus('idle');
            return {
              isAlive: () => true,
              async sendTurn(prompt: string) {
                restartTurnCalls += 1;
                cb.onStatus('idle');
                return `restarted-agy:${prompt}`;
              },
              stop() {},
            };
          },
        },
      },
    });

    try {
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(restartTurnCalls, 0, 'daemon restart must NEVER blindly replay delivering or queued turns');

      const client2 = new QuestClient({ baseUrl: daemon2.baseUrl, token: daemon2.token });
      const snap2 = await client2.getSnapshot();
      const msgs2 = snap2.messagesByTask[task.id] ?? [];

      // Legacy message preserved intact
      const legacy = msgs2.find((m) => m.id === 'msg-legacy-1');
      assert.equal(legacy?.content, '历史遗留消息');
      assert.equal(legacy?.deliveries, undefined);

      // Both deliveries transitioned to pending_reconcile
      const reconciledMsg = msgs2.find((m) => m.id === msgInFlight.id);
      assert.equal(reconciledMsg?.deliveries?.[0].status, 'pending_reconcile');
      assert.match(reconciledMsg?.deliveries?.[0].statusDetail ?? '', /结果待确认/);
      assert.equal(reconciledMsg?.deliveries?.[1].status, 'pending_reconcile');
      assert.match(reconciledMsg?.deliveries?.[1].statusDetail ?? '', /排队投递待确认/);

      // Session reset to idle
      const codexSess = snap2.sessions.find((s) => s.taskId === task.id && s.roleId === 'role-codex');
      assert.equal(codexSess?.status, 'idle');
      assert.equal(codexSess?.activeTurnId, undefined);

      // User confirms delivery #0 as already delivered (no replay)
      const d0Id = reconciledMsg!.deliveries![0].id;
      const d1Id = reconciledMsg!.deliveries![1].id;
      const afterConfirm = await client2.reconcileDelivery(task.id, d0Id, {
        clientMsgId: 'idem-rec-confirm',
        action: 'confirm_delivered',
      });
      assert.equal(afterConfirm.deliveries?.[0].status, 'delivered');
      assert.equal(restartTurnCalls, 0);

      // User explicitly retries delivery #1 (idempotent!) -> wakes Antigravity exactly once
      const afterRetry1 = await client2.reconcileDelivery(task.id, d1Id, {
        clientMsgId: 'idem-rec-retry',
        action: 'retry',
      });
      const afterRetryDup = await client2.reconcileDelivery(task.id, d1Id, {
        clientMsgId: 'idem-rec-retry',
        action: 'retry',
      });
      assert.equal(afterRetry1.id, afterRetryDup.id);
      await waitFor(() => store2.getMessage(msgInFlight.id)?.deliveries?.[1].status === 'delivered');
      assert.equal(restartTurnCalls, 1, 'explicit retry with duplicate clientMsgId must execute exactly once');
    } finally {
      await daemon2.close();
      store2.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M3.2 review B1: scoped idempotency rejects cross-task, cross-op, semantic mismatch, and legacy conflicts while preserving legitimate retries', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  let releaseSteer: (() => void) | null = null;
  let releaseTurn: (() => void) | null = null;
  let steerCalls = 0;

  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: {
      codex: {
        kind: 'codex',
        async start(_t, _r, cb) {
          cb.onExternalSessionId('ext-b1');
          cb.onStatus('idle');
          return {
            isAlive: () => true,
            async sendTurn() {
              cb.onStatus('working', 'running', 'turn-b1');
              await new Promise<void>((resolve) => {
                releaseTurn = resolve;
              });
              cb.onStatus('idle');
              return 'done';
            },
            async steer() {
              steerCalls += 1;
              await new Promise<void>((resolve) => {
                releaseSteer = resolve;
              });
            },
            stop() {},
          };
        },
      },
    },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const taskA = await client.createTask({
      title: 'B1 Task A',
      description: 'A',
      members: [{ roleId: 'role-codex' }],
    });
    const taskB = await client.createTask({
      title: 'B1 Task B',
      description: 'B',
      members: [{ roleId: 'role-codex' }],
    });

    // 1. Cross-task reuse of clientMsgId MUST fail 409 and never return Task A's message
    const noteA = await client.sendMessage(taskA.id, {
      clientMsgId: 'idem-b1-note',
      content: 'TASK_A_SECRET_NOTE',
      targetRoleIds: [],
    });
    await assert.rejects(
      () =>
        client.sendMessage(taskB.id, {
          clientMsgId: 'idem-b1-note',
          content: 'TASK_B_OTHER_NOTE',
          targetRoleIds: [],
        }),
      /409.*idempotency_conflict/,
    );
    // Same task, different content or different recipients -> 409
    await assert.rejects(
      () =>
        client.sendMessage(taskA.id, {
          clientMsgId: 'idem-b1-note',
          content: 'MODIFIED_CONTENT',
          targetRoleIds: [],
        }),
      /409.*idempotency_conflict/,
    );
    await assert.rejects(
      () =>
        client.sendMessage(taskA.id, {
          clientMsgId: 'idem-b1-note',
          content: 'TASK_A_SECRET_NOTE',
          targetRoleIds: ['role-codex'],
        }),
      /409.*idempotency_conflict/,
    );
    // Legitimate identical retry succeeds (200) and returns original message
    const retryNoteA = await client.sendMessage(taskA.id, {
      clientMsgId: 'idem-b1-note',
      content: 'TASK_A_SECRET_NOTE',
      targetRoleIds: [],
    });
    assert.equal(retryNoteA.id, noteA.id);
    assert.equal(retryNoteA.taskId, taskA.id);

    // 2. Legacy pre-M3.2 idempotency row without request_fingerprint: compatible retry ok, cross-task/different content -> 409
    const legacyMsg = {
      id: 'msg-legacy-idem',
      taskId: taskA.id,
      channelId: `ch-${taskA.id}`,
      authorId: 'human',
      authorName: '你',
      kind: 'user' as const,
      content: 'LEGACY_CONTENT',
      createdAt: Date.now(),
    };
    store.appendMessage(legacyMsg);
    store.saveIdempotent('idem-legacy-row', legacyMsg); // no fingerprint

    const legacyRetryOk = await client.sendMessage(taskA.id, {
      clientMsgId: 'idem-legacy-row',
      content: 'LEGACY_CONTENT',
      targetRoleIds: [],
    });
    assert.equal(legacyRetryOk.id, 'msg-legacy-idem');

    await assert.rejects(
      () =>
        client.sendMessage(taskB.id, {
          clientMsgId: 'idem-legacy-row',
          content: 'LEGACY_CONTENT',
          targetRoleIds: [],
        }),
      /409.*idempotency_conflict/,
    );
    await assert.rejects(
      () =>
        client.sendMessage(taskA.id, {
          clientMsgId: 'idem-legacy-row',
          content: 'DIFFERENT_CONTENT',
          targetRoleIds: [],
        }),
      /409.*idempotency_conflict/,
    );

    // 2b. Legacy no-fingerprint note (targetRoleIds: []) reused with same content but targetRoleIds: ['role-codex'] -> 409!
    const legacyNoteWithTargets = {
      id: 'msg-legacy-note-targets',
      taskId: taskA.id,
      channelId: `ch-${taskA.id}`,
      clientMsgId: 'idem-legacy-note-targets',
      authorId: 'human',
      authorName: '你',
      kind: 'user' as const,
      content: 'LEGACY_NOTE_TEXT',
      targetRoleIds: [] as string[],
      deliveries: [],
      createdAt: Date.now(),
    };
    store.appendMessage(legacyNoteWithTargets);
    store.saveIdempotent('idem-legacy-note-targets', legacyNoteWithTargets); // no fingerprint

    await assert.rejects(
      () =>
        client.sendMessage(taskA.id, {
          clientMsgId: 'idem-legacy-note-targets',
          content: 'LEGACY_NOTE_TEXT',
          targetRoleIds: ['role-codex'],
        }),
      /409.*idempotency_conflict/,
    );
    // Same legacy note retried with matching targetRoleIds: [] -> 200
    const legacyNoteRetry = await client.sendMessage(taskA.id, {
      clientMsgId: 'idem-legacy-note-targets',
      content: 'LEGACY_NOTE_TEXT',
      targetRoleIds: [],
    });
    assert.equal(legacyNoteRetry.id, 'msg-legacy-note-targets');

    // 2c. Reverse cross-route reuse: Task A note clientMsgId reused on Task B POST /spawn or POST /tasks -> 409 (never leaks Task A note!)
    await assert.rejects(
      () =>
        client.spawnDownstreamTask(taskB.id, {
          clientMsgId: 'idem-b1-note',
          title: 'Child From Reused Note Id',
        }),
      /409.*idempotency_conflict/,
    );
    await assert.rejects(
      () =>
        client.createTask({
          clientMsgId: 'idem-b1-note',
          title: 'New Task From Reused Note Id',
          description: 'must conflict',
        }),
      /409.*idempotency_conflict/,
    );

    // 3. In-flight concurrency dedup vs conflict + cross-op reuse (send vs reconcile)
    await client.sendMessage(taskA.id, {
      clientMsgId: 'idem-b1-turn',
      content: 'hold turn',
      targetRoleIds: ['role-codex'],
    });
    await waitFor(() => Boolean(releaseTurn));

    // Start an in-flight steer
    const p1 = client.sendMessage(taskA.id, {
      clientMsgId: 'idem-b1-inflight',
      content: 'STEER_SAME',
      targetRoleIds: ['role-codex'],
    });
    await waitFor(() => Boolean(releaseSteer));

    // Concurrent identical retry deduplicates; concurrent conflicting task/content fails 409 immediately
    const pSame = client.sendMessage(taskA.id, {
      clientMsgId: 'idem-b1-inflight',
      content: 'STEER_SAME',
      targetRoleIds: ['role-codex'],
    });
    await assert.rejects(
      () =>
        client.sendMessage(taskB.id, {
          clientMsgId: 'idem-b1-inflight',
          content: 'STEER_OTHER',
          targetRoleIds: [],
        }),
      /409.*idempotency_conflict/,
    );

    releaseSteer!();
    const [m1, mSame] = await Promise.all([p1, pSame]);
    assert.equal(m1.id, mSame.id);
    assert.equal(steerCalls, 1);

    // Cross-op reuse: using send's clientMsgId on reconcile MUST fail 409
    const queuedMsg = await client.sendMessage(taskA.id, {
      clientMsgId: 'idem-b1-q',
      content: 'queued item',
      targetRoleIds: ['role-codex'],
      deliveryMode: 'queue',
    });
    const dlvId = queuedMsg.deliveries![0].id;
    await assert.rejects(
      () =>
        client.reconcileDelivery(taskA.id, dlvId, {
          clientMsgId: 'idem-b1-note',
          action: 'cancel',
        }),
      /409.*idempotency_conflict/,
    );
    // Reconcile once with its own clientMsgId, then reuse with different action -> 409, same action -> 200
    const cancelled = await client.reconcileDelivery(taskA.id, dlvId, {
      clientMsgId: 'idem-b1-reconcile',
      action: 'cancel',
    });
    assert.equal(cancelled.deliveries?.[0].status, 'failed');
    await assert.rejects(
      () =>
        client.reconcileDelivery(taskA.id, dlvId, {
          clientMsgId: 'idem-b1-reconcile',
          action: 'retry',
        }),
      /409.*idempotency_conflict/,
    );
    const retryCancel = await client.reconcileDelivery(taskA.id, dlvId, {
      clientMsgId: 'idem-b1-reconcile',
      action: 'cancel',
    });
    assert.equal(retryCancel.id, cancelled.id);

    releaseTurn!();
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.2 review B2 & M2: persist-before-steer, ambiguous steer -> pending_reconcile without blind replay, definite steer miss -> queue, and full error redaction', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-b2-m2-'));
  const dbPath = path.join(tmpRoot, 'quest.sqlite');

  const log: Array<[string, string]> = [];
  let releaseTurn: (() => void) | null = null;
  let steerMode: 'timeout' | 'ended' | 'plain_ended' | 'plain_no_active' | 'duck_typed' | 'hang' | 'secret_err' = 'timeout';
  let releaseHungSteer: (() => void) | null = null;

  const makeRuntime = () => ({
    kind: 'codex' as const,
    async start(
      _t: unknown,
      _r: unknown,
      cb: { onStatus: (s: 'idle' | 'working', d?: string, t?: string) => void; onExternalSessionId: (id: string) => void },
    ) {
      cb.onExternalSessionId('ext-b2-m2');
      cb.onStatus('idle');
      return {
        isAlive: () => true,
        async sendTurn(prompt: string) {
          log.push(['turn', prompt]);
          cb.onStatus('working', 'running', 'turn-b2');
          if (prompt.includes('HOLD_TURN')) {
            await new Promise<void>((resolve) => {
              releaseTurn = resolve;
            });
          }
          cb.onStatus('idle');
          if (prompt.includes('TRIGGER_CRASH')) {
            throw new Error('PRIVATE_SAMPLE_123 secret internal details');
          }
          return 'NORMAL_REPLY_PRESERVED_OK';
        },
        async steer(_turnId: string, prompt: string) {
          log.push(['steer', prompt]);
          if (steerMode === 'timeout') throw new Error('Response timed out: unsupported acknowledgement format');
          if (steerMode === 'ended') throw new SteerNotDispatchedError('回合已结束');
          if (steerMode === 'plain_ended') throw new Error('回合已结束');
          if (steerMode === 'plain_no_active') throw new Error('no_active_turn');
          if (steerMode === 'duck_typed') throw Object.assign(new Error('回合已结束'), { code: 'STEER_NOT_DISPATCHED' });
          if (steerMode === 'secret_err') throw new Error('PRIVATE_STEER_SECRET_456 not supported in unknown state');
          if (steerMode === 'hang') {
            await new Promise<void>((resolve) => {
              releaseHungSteer = resolve;
            });
          }
        },
        stop() {},
      };
    },
  });

  const store1 = new QuestStore({ dbPath, seedDemo: false });
  const daemon1 = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store: store1,
    runtimes: { codex: makeRuntime() },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon1.baseUrl, token: daemon1.token });
    const wsEvents: QuestEvent[] = [];
    const ws = new WebSocket(`${daemon1.wsUrl}?token=${daemon1.token}&afterSeq=0`);
    await new Promise<void>((resolve) => ws.once('open', resolve));
    ws.on('message', (d) => wsEvents.push(JSON.parse(String(d)) as QuestEvent));

    const task = await client.createTask({
      title: 'B2 M2 Task',
      description: 'Verify steer persistence, ambiguous ack, and redaction',
      members: [{ roleId: 'role-codex' }],
    });

    // 1. Hold turn active
    await client.sendMessage(task.id, { content: 'HOLD_TURN', targetRoleIds: ['role-codex'] });
    await waitFor(() => Boolean(releaseTurn));

    // 2. B2: Implicit auto steer times out -> pending_reconcile, NEVER falls back to sendTurn!
    steerMode = 'timeout';
    const autoTimeoutMsg = await client.sendMessage(task.id, {
      clientMsgId: 'idem-b2-auto-timeout',
      content: 'REPEAT_MARK_AUTO',
      targetRoleIds: ['role-codex'],
    });
    assert.equal(autoTimeoutMsg.deliveries?.[0].status, 'pending_reconcile');
    assert.match(autoTimeoutMsg.deliveries?.[0].statusDetail ?? '', /STEER_TIMEOUT/);

    // 3. B2 + M2: Explicit steer throws unknown private error -> pending_reconcile AND redacted!
    steerMode = 'secret_err';
    const explicitSecretMsg = await client.sendMessage(task.id, {
      clientMsgId: 'idem-b2-explicit-secret',
      content: 'REPEAT_MARK_EXPLICIT',
      targetRoleIds: ['role-codex'],
      deliveryMode: 'steer',
    });
    assert.equal(explicitSecretMsg.deliveries?.[0].status, 'pending_reconcile');
    assert.doesNotMatch(JSON.stringify(explicitSecretMsg), /PRIVATE_STEER_SECRET_456/);

    // 3b. B2: Plain errors with identical text ("回合已结束" / "no_active_turn") or duck-typed objects MUST NOT auto-queue!
    steerMode = 'plain_ended';
    const plainEndedMsg = await client.sendMessage(task.id, {
      clientMsgId: 'idem-b2-plain-ended',
      content: 'REPEAT_MARK_PLAIN_ENDED',
      targetRoleIds: ['role-codex'],
    });
    assert.equal(plainEndedMsg.deliveries?.[0].status, 'pending_reconcile');

    steerMode = 'plain_no_active';
    const plainNoActiveMsg = await client.sendMessage(task.id, {
      clientMsgId: 'idem-b2-plain-no-active',
      content: 'REPEAT_MARK_PLAIN_NO_ACTIVE',
      targetRoleIds: ['role-codex'],
    });
    assert.equal(plainNoActiveMsg.deliveries?.[0].status, 'pending_reconcile');

    steerMode = 'duck_typed';
    const duckTypedMsg = await client.sendMessage(task.id, {
      clientMsgId: 'idem-b2-duck-typed',
      content: 'REPEAT_MARK_DUCK_TYPED',
      targetRoleIds: ['role-codex'],
    });
    assert.equal(duckTypedMsg.deliveries?.[0].status, 'pending_reconcile');

    // 4. B2: Controlled local SteerNotDispatchedError in auto mode -> safely falls back to queued -> runs once after turn finishes
    steerMode = 'ended';
    const endedFallbackMsg = await client.sendMessage(task.id, {
      clientMsgId: 'idem-b2-ended-fallback',
      content: 'ENDED_FALLBACK_OK',
      targetRoleIds: ['role-codex'],
    });
    assert.equal(endedFallbackMsg.deliveries?.[0].status, 'queued');

    // Release active turn -> ONLY ENDED_FALLBACK_OK runs as sendTurn; REPEAT_MARK_* NEVER run as sendTurn!
    releaseTurn!();
    releaseTurn = null;
    await waitFor(() => store1.getMessage(endedFallbackMsg.id)?.deliveries?.[0].status === 'delivered');

    assert.deepEqual(
      log.filter((x) => x[1].includes('REPEAT_MARK_AUTO')).map((x) => x[0]),
      ['steer'],
      'ambiguous auto steer must never replay via sendTurn',
    );
    assert.deepEqual(
      log.filter((x) => x[1].includes('REPEAT_MARK_EXPLICIT')).map((x) => x[0]),
      ['steer'],
      'ambiguous explicit steer must never replay via sendTurn',
    );
    assert.deepEqual(
      log.filter((x) => x[1].includes('REPEAT_MARK_PLAIN_ENDED')).map((x) => x[0]),
      ['steer'],
      'plain Error("回合已结束") must never replay via sendTurn',
    );
    assert.deepEqual(
      log.filter((x) => x[1].includes('REPEAT_MARK_PLAIN_NO_ACTIVE')).map((x) => x[0]),
      ['steer'],
      'plain Error("no_active_turn") must never replay via sendTurn',
    );
    assert.deepEqual(
      log.filter((x) => x[1].includes('REPEAT_MARK_DUCK_TYPED')).map((x) => x[0]),
      ['steer'],
      'duck-typed error object must never replay via sendTurn',
    );
    assert.deepEqual(
      log.filter((x) => x[1].includes('ENDED_FALLBACK_OK')).map((x) => x[0]),
      ['steer', 'turn'],
      'definite turn-ended rejection in auto mode safely falls back to queued turn',
    );

    // Normal agent reply text is preserved untouched
    const snapAfterNormal = await client.getSnapshot();
    assert.ok(
      (snapAfterNormal.messagesByTask[task.id] ?? []).some(
        (m) => m.kind === 'agent' && m.content === 'NORMAL_REPLY_PRESERVED_OK',
      ),
    );

    // 5. M2: sendTurn throws PRIVATE_SAMPLE_123 -> redacted across delivery, session, channel, events, and snapshot!
    const crashMsg = await client.sendMessage(task.id, {
      content: 'TRIGGER_CRASH',
      targetRoleIds: ['role-codex'],
    });
    await waitFor(() => store1.getMessage(crashMsg.id)?.deliveries?.[0].status === 'failed');

    const snapAfterCrash = await client.getSnapshot();
    const rawSnap = JSON.stringify(snapAfterCrash);
    const rawEvents = JSON.stringify(wsEvents);
    assert.doesNotMatch(rawSnap, /PRIVATE_SAMPLE_123/);
    assert.doesNotMatch(rawSnap, /PRIVATE_STEER_SECRET_456/);
    assert.doesNotMatch(rawEvents, /PRIVATE_SAMPLE_123/);
    assert.doesNotMatch(rawEvents, /PRIVATE_STEER_SECRET_456/);

    // 6. B2: Persist-before-steer across daemon restart while steer is mid-flight
    await client.sendMessage(task.id, { content: 'HOLD_TURN', targetRoleIds: ['role-codex'] });
    await waitFor(() => Boolean(releaseTurn));
    steerMode = 'hang';
    const hungPromise = client
      .sendMessage(task.id, {
        clientMsgId: 'idem-b2-hang-restart',
        content: 'HUNG_STEER_BEFORE_RESTART',
        targetRoleIds: ['role-codex'],
      })
      .catch(() => null);
    await waitFor(() => Boolean(releaseHungSteer));

    // Verify message & delivering steer record are ALREADY persisted in SQLite before steer returns!
    const persistedBeforeRestart = store1
      .getTaskMessages(task.id)
      .find((m) => m.content === 'HUNG_STEER_BEFORE_RESTART');
    assert.ok(persistedBeforeRestart, 'steer message must be persisted before handle.steer completes');
    assert.equal(persistedBeforeRestart.deliveries?.[0].status, 'delivering');

    ws.close();
    releaseHungSteer!();
    releaseTurn!();
    await hungPromise;
    // Reset to delivering manually to simulate hard kill mid-steer, then restart daemon #2
    store1.updateDelivery(persistedBeforeRestart.deliveries![0].id, (d) => {
      d.status = 'delivering';
    });
    await daemon1.close();
    store1.close();

    const store2 = new QuestStore({ dbPath, seedDemo: false });
    const daemon2 = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      store: store2,
      runtimes: { codex: makeRuntime() },
    });
    try {
      const afterRestart = store2.getMessage(persistedBeforeRestart.id);
      assert.equal(afterRestart?.deliveries?.[0].status, 'pending_reconcile');
    } finally {
      await daemon2.close();
      store2.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M3.2 review M1: retry-resume automatically drains queued messages on lock release (both success and failure) with strict mutex', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  let releaseResume: (() => void) | null = null;
  let resumeShouldFail = false;
  let agyTurns = 0;
  let resumeActive = false;
  let overlapDetected = false;

  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: {
      codex: {
        kind: 'codex',
        async start(_t, _r, cb, threadId) {
          if (threadId === 'ext-hold-resume') {
            resumeActive = true;
            await new Promise<void>((resolve) => {
              releaseResume = resolve;
            });
            resumeActive = false;
            if (resumeShouldFail) {
              throw new Error('thread not found');
            }
          }
          cb.onExternalSessionId(threadId ?? 'ext-m1');
          cb.onStatus('idle');
          return {
            isAlive: () => true,
            async sendTurn() {
              cb.onStatus('idle');
              return 'codex-ok';
            },
            stop() {},
          };
        },
      },
      acp: {
        kind: 'acp',
        async start(_t, _r, cb) {
          cb.onExternalSessionId('ext-agy-m1');
          cb.onStatus('idle');
          return {
            isAlive: () => true,
            async sendTurn() {
              if (resumeActive) overlapDetected = true;
              agyTurns += 1;
              cb.onStatus('idle');
              return `agy-ok-${agyTurns}`;
            },
            stop() {},
          };
        },
      },
    },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const task = await client.createTask({
      title: 'M1 Drain After Retry Resume',
      description: 'Verify queue drains automatically after retry-resume lock releases',
      members: [
        { roleId: 'role-codex', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
      ],
    });

    // Put Codex into recoveryError state
    const codexSess = store.getTaskSessions(task.id).find((s) => s.roleId === 'role-codex')!;
    codexSess.status = 'error';
    codexSess.externalSessionId = 'ext-hold-resume';
    codexSess.recoveryError = 'SESSION_RESUME_FAILED: failed';
    store.upsertSession(codexSess);

    // Case 1: retry-resume SUCCEEDS -> queued message for Antigravity drains automatically without any extra send!
    resumeShouldFail = false;
    const retryOkPromise = client.retrySessionResume(task.id, 'role-codex');
    await waitFor(() => Boolean(releaseResume));

    const queued1 = await client.sendMessage(task.id, {
      content: 'WAIT_QUEUE_AFTER_SUCCESS',
      targetRoleIds: ['role-agy-coder'],
    });
    assert.equal(queued1.deliveries?.[0].status, 'queued');
    assert.equal(agyTurns, 0, 'Antigravity must wait while retry-resume holds per-task lock');

    releaseResume!();
    releaseResume = null;
    await retryOkPromise;

    await waitFor(() => store.getMessage(queued1.id)?.deliveries?.[0].status === 'delivered');
    assert.equal(agyTurns, 1);
    assert.equal(overlapDetected, false, 'no overlap between retry-resume and queued turn');

    // Case 2: retry-resume FAILS (502) -> lock still releases and queued message for Antigravity drains automatically!
    const codexSess2 = store.getTaskSessions(task.id).find((s) => s.roleId === 'role-codex')!;
    codexSess2.status = 'error';
    codexSess2.externalSessionId = 'ext-hold-resume';
    codexSess2.recoveryError = 'SESSION_RESUME_FAILED: failed again';
    store.upsertSession(codexSess2);

    // Drop live handle by using a fresh task or forcing fail on resume
    const task2 = await client.createTask({
      title: 'M1 Drain After Failed Retry Resume',
      description: 'Verify queue drains after failed retry-resume',
      members: [
        { roleId: 'role-codex', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
      ],
    });
    const t2Codex = store.getTaskSessions(task2.id).find((s) => s.roleId === 'role-codex')!;
    t2Codex.status = 'error';
    t2Codex.externalSessionId = 'ext-hold-resume';
    t2Codex.recoveryError = 'SESSION_RESUME_FAILED: failed';
    store.upsertSession(t2Codex);

    resumeShouldFail = true;
    const retryFailPromise = client.retrySessionResume(task2.id, 'role-codex');
    await waitFor(() => Boolean(releaseResume));

    const queued2 = await client.sendMessage(task2.id, {
      content: 'WAIT_QUEUE_AFTER_FAILURE',
      targetRoleIds: ['role-agy-coder'],
    });
    assert.equal(queued2.deliveries?.[0].status, 'queued');
    assert.equal(agyTurns, 1);

    releaseResume!();
    releaseResume = null;
    await assert.rejects(() => retryFailPromise, /502/);

    await waitFor(() => store.getMessage(queued2.id)?.deliveries?.[0].status === 'delivered');
    assert.equal(agyTurns, 2);
    assert.equal(overlapDetected, false);
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.2 review M2: real AcpAgentRuntime onStatus(error, raw) + throw redacts PRIVATE_SAMPLE_123 across session, events, snapshot, and channel', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m2-acp-'));
  const fakeAcpScript = path.join(tmpRoot, 'fake-acp-error.mjs');
  fs.writeFileSync(
    fakeAcpScript,
    `
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } }));
  } else if (method === 'session/new') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { sessionId: 'fake-acp-sess-1' } }));
  } else if (method === 'session/prompt') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'PRIVATE_SAMPLE_123' } }));
  }
}
`,
  );

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  store.upsertRole({
    ...store.getRole('role-agy-coder')!,
    command: process.execPath,
    args: [fakeAcpScript],
  });

  // Use the real AcpAgentRuntime (do NOT override runtimes.acp)
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const task = await client.createTask({
      title: 'M2 Real ACP Error Redaction',
      description: 'Verify onStatus(error) redacts before persisting/broadcasting',
      members: [{ roleId: 'role-agy-coder', responsibility: '开发' }],
    });

    const sent = await client.sendMessage(task.id, {
      content: 'trigger real acp rpc error',
      targetRoleIds: ['role-agy-coder'],
    });
    await waitFor(() => store.getMessage(sent.id)?.deliveries?.[0].status === 'failed');

    const sessions = store.getTaskSessions(task.id);
    const snapshot = store.getSnapshot();
    const events = store.getEventsAfter(0);
    const msg = store.getMessage(sent.id);

    assert.equal(sessions[0]?.status, 'error');
    assert.match(sessions[0]?.statusDetail ?? '', /EXECUTION_FAILED/);
    assert.doesNotMatch(JSON.stringify(sessions), /PRIVATE_SAMPLE_123/);
    assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_SAMPLE_123/);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_SAMPLE_123/);
    assert.doesNotMatch(JSON.stringify(msg), /PRIVATE_SAMPLE_123/);
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M3.2 review B2 wire: real CodexRuntime + fake stdio subprocess returning RPC no_active_turn on turn/steer enters pending_reconcile with zero second wire send', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-b2-wire-'));
  const wireLogFile = path.join(tmpRoot, 'wire.log');
  const fakeCodexScript = path.join(tmpRoot, 'fake-codex-wire.mjs');
  fs.writeFileSync(
    fakeCodexScript,
    `
import fs from 'node:fs';
import readline from 'node:readline';

let turn = 0;
const send = (m) => console.log(JSON.stringify(m));
const endTurn = () =>
  send({ method: 'turn/completed', params: { threadId: 't-wire', turn: { id: String(turn), status: 'completed' } } });

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (params?.input?.[0]?.text?.includes('UNIQUE_WIRE_STEER_MARK')) {
    fs.appendFileSync(${JSON.stringify(wireLogFile)}, method + '\\n');
  }
  if (method === 'initialize') {
    send({ id, result: {} });
  } else if (method === 'thread/start') {
    send({ id, result: { thread: { id: 't-wire' } } });
  } else if (method === 'turn/start') {
    turn += 1;
    send({ id, result: { turn: { id: String(turn) } } });
    send({ method: 'turn/started', params: { threadId: 't-wire', turn: { id: String(turn) } } });
    if (turn > 1) endTurn();
  } else if (method === 'turn/steer') {
    send({ id, error: { code: -32603, message: 'no_active_turn' } });
    endTurn();
  }
});
`,
  );

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  store.upsertRole({
    ...store.getRole('role-codex')!,
    command: process.execPath,
    args: [fakeCodexScript],
  });

  // Use the real CodexRuntime (do NOT override runtimes.codex)
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const task = await client.createTask({
      title: 'B2 Real Codex Wire Test',
      description: 'Verify RPC no_active_turn after turn/steer never sends turn/start',
      roleId: 'role-codex',
      cwd: tmpRoot,
    });

    await client.sendMessage(task.id, {
      content: 'start first turn',
      targetRoleIds: ['role-codex'],
    });
    await waitFor(() => store.getTaskSessions(task.id)[0]?.activeTurnId === '1');

    const steered = await client.sendMessage(task.id, {
      content: 'UNIQUE_WIRE_STEER_MARK',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 250));

    const wireMethods = fs
      .readFileSync(wireLogFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.deepEqual(
      wireMethods,
      ['turn/steer'],
      'RPC error after turn/steer must never send a second turn/start on the wire',
    );
    assert.equal(store.getMessage(steered.id)?.deliveries?.[0].status, 'pending_reconcile');
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
