import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { QuestClient } from '@quest/client';
import type { AgentAvailability, AgentRole, QuestEvent } from '@quest/protocol';
import { WebSocket } from 'ws';
import { startDaemonServer } from './server.js';
import { QuestStore } from './store.js';

function makeAvail(
  role: AgentRole,
  status: AgentAvailability['status'],
  detail: string,
  reasonCode?: string,
): AgentAvailability {
  return {
    roleId: role.id,
    roleName: role.name,
    runtimeKind: role.runtimeKind,
    command: role.command,
    status,
    ...(reasonCode ? { reasonCode } : {}),
    detail,
    checkedAt: Date.now(),
  };
}

test('M3.5.1: fresh production startup has zero Demo Bot, zero demo tasks, no mock fallback, and handles all-unavailable cleanly', async () => {
  const store = new QuestStore({ dbPath: ':memory:' });
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    probeAvailability: async (role) =>
      makeAvail(role, 'not_found', `未在 PATH 中找到 ${role.command}`, 'binary_not_found'),
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const snap = await client.getSnapshot();

    assert.equal(snap.tasks.length, 0, 'fresh production DB must not seed demo tasks');
    assert.equal(
      snap.roles.some((r) => r.runtimeKind === 'mock' || r.id === 'role-demo-bot'),
      false,
      'fresh production DB must not register Demo Bot',
    );
    assert.deepEqual(
      snap.roles.map((r) => r.id).sort(),
      ['role-agy-coder', 'role-codex', 'role-pi-reviewer'],
    );
    assert.equal(snap.agentAvailability.length, 3);
    assert.ok(snap.agentAvailability.every((a) => a.status === 'not_found'));
    assert.equal(snap.legacyDemoData?.hasLegacyDemoData, false);

    // Reject creating task or group with role-demo-bot
    await assert.rejects(
      () =>
        client.createTask({
          title: 'Should reject demo bot',
          description: '',
          roleId: 'role-demo-bot',
        }),
      /unknown_role|mock_role_disabled/,
    );

    // When all BaseAgents are unavailable, user can still create a note/planning task with empty members
    const noteTask = await client.createTask({
      title: '纯记录任务（等待安装 CLI）',
      description: '所有 BaseAgent 暂不可用时仍可记录任务',
      members: [],
    });
    assert.equal(noteTask.participants.filter((p) => p.type === 'agent_role').length, 0);
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.5.1: legacy DB upgrade preserves real/modified history and presets, blocks mock execution without silent fallback, and provides safe human-only cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m351-legacy-'));
  const dbPath = path.join(tmpDir, 'legacy.sqlite');

  // Step 1: Create a legacy DB with seeded demo data + real user modifications + real task + preset referencing Demo Bot
  {
    const legacyStore = new QuestStore({ dbPath, seedDemo: true });
    // User added a real message to task-118 -> must be retained, not deleted!
    legacyStore.appendMessage({
      id: 'msg-real-user-118',
      taskId: 'task-118',
      channelId: 'ch-task-118',
      authorId: 'human-a',
      authorName: '你',
      kind: 'user',
      content: '这是用户在旧任务上追加的真实笔记',
      createdAt: Date.now(),
    });
    // User created a real task
    legacyStore.createTask({
      tags: ['开发'],
      title: '用户真实任务',
      description: '不可被清理',
      participants: [
        { type: 'human', id: 'human-a', name: '你' },
        { type: 'agent_role', id: 'role-codex', name: 'Codex' },
      ],
    });
    // User created a preset referencing role-demo-bot + role-codex
    legacyStore.upsertAgentGroup({
      id: 'group-legacy-custom',
      name: '旧自定义预设',
      members: [
        { roleId: 'role-codex', responsibility: '开发' },
        { roleId: 'role-demo-bot', responsibility: '旧演示' },
      ],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    legacyStore.close();
  }

  // Step 2: Reopen in production mode (no seedDemo, no MockAgentRuntime)
  const store = new QuestStore({ dbPath });
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    probeAvailability: async (role) => makeAvail(role, 'available', `${role.name} 已就绪`),
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const snap = await client.getSnapshot();

    // Production roles must NOT include role-demo-bot
    assert.equal(
      snap.roles.some((r) => r.runtimeKind === 'mock' || r.id === 'role-demo-bot'),
      false,
    );

    // Historical tasks, messages (with original authorId 'role-demo-bot'), and presets MUST be preserved untouched
    assert.ok(snap.tasks.some((t) => t.id === 'task-101'));
    assert.ok(snap.tasks.some((t) => t.id === 'task-118'));
    assert.ok(snap.tasks.some((t) => t.title === '用户真实任务'));
    const msg101 = snap.messagesByTask['task-101']?.find((m) => m.id === 'msg-101-1');
    assert.equal(msg101?.authorId, 'role-demo-bot', 'historical message authorId must not be reassigned');
    assert.ok(snap.agentGroups.some((g) => g.id === 'group-legacy-custom'));

    // Creating a new task with role-demo-bot or legacy mock group must be rejected (no silent fallback)
    await assert.rejects(
      () => client.createTask({ title: 'Try demo', description: '', roleId: 'role-demo-bot' }),
      /mock_role_disabled/,
    );
    await assert.rejects(
      () => client.createTask({ title: 'Try legacy preset', description: '', agentGroupId: 'group-legacy-custom' }),
      /mock_role_disabled/,
    );

    // Sending a message to legacy role-demo-bot in task-131 must fail clearly without silently running MockAgentRuntime
    await client.sendMessage('task-131', {
      content: '尝试触发旧 Demo Bot',
      targetRoleIds: ['role-demo-bot'],
    });
    await new Promise((r) => setTimeout(r, 150));
    const t131Msgs = store.getTaskMessages('task-131');
    assert.ok(
      t131Msgs.some((m) => m.kind === 'system' && m.content.includes('mock_runtime_disabled')),
      'must surface explicit mock_runtime_disabled error instead of falling back to Mock',
    );
    assert.equal(
      t131Msgs.some((m) => m.kind === 'agent' && m.content.includes('收到你的指令')),
      false,
      'must never produce MockAgentRuntime reply in production',
    );

    // Inspect legacy demo data:
    // task-101 & task-102 are untouched -> removable
    // task-118 has a real user message, task-131 now has a user message -> retained with clear reasons!
    const inspection = await client.getLegacyDemoData();
    assert.equal(inspection.hasLegacyDemoData, true);
    assert.deepEqual(
      inspection.removableTasks.map((t) => t.taskId).sort(),
      ['task-101', 'task-102'],
    );
    assert.deepEqual(
      inspection.retainedTasks.map((t) => t.taskId).sort(),
      ['task-118', 'task-131'],
    );
    assert.ok(inspection.retainedTasks.every((t) => Boolean(t.reason)));
    assert.equal(inspection.demoRolePresent, true);
    assert.equal(inspection.removableDemoRole, false, 'demo role still referenced by retained task & preset');
    assert.ok(inspection.demoRoleRetainedReason);

    // Agent grant cannot execute maintenance.cleanup_legacy_demo (human-only)
    const { token: agentToken } = await client.createAgentGrant({
      label: 'test-agent',
      scopeKind: 'quest',
      allowedOperations: ['agent.list_availability'],
    });
    const agentClient = new QuestClient({ baseUrl: daemon.baseUrl, token: agentToken });
    await assert.rejects(
      () =>
        agentClient.executeOperation({
          operationId: 'maintenance.cleanup_legacy_demo',
          params: { confirm: true },
        }),
      /403|human_only_operation/,
    );

    // Cleanup requires confirm: true
    const noConfirmRes = await fetch(`${daemon.baseUrl}/api/maintenance/legacy-demo/cleanup`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(noConfirmRes.status, 400);

    // Execute safe cleanup as human
    const cleanup = await client.cleanupLegacyDemoData();
    assert.deepEqual(cleanup.removedTaskIds.sort(), ['task-101', 'task-102']);
    assert.deepEqual(cleanup.removedLinkIds, ['link-101-102']);
    assert.equal(cleanup.removedDemoRole, false);
    assert.deepEqual(
      cleanup.retainedTasks.map((t) => t.taskId).sort(),
      ['task-118', 'task-131'],
    );

    const snapAfter = await client.getSnapshot();
    assert.equal(snapAfter.tasks.some((t) => t.id === 'task-101' || t.id === 'task-102'), false);
    assert.ok(snapAfter.tasks.some((t) => t.id === 'task-118'));
    assert.ok(snapAfter.tasks.some((t) => t.id === 'task-131'));
    assert.ok(snapAfter.tasks.some((t) => t.title === '用户真实任务'));
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.5.1: availability recheck recovers missing CLI, broadcasts WS update, invalidates model cache, and preserves GUI/Agent operation parity', async () => {
  let codexReady = false;
  let modelFetchCount = 0;

  const store = new QuestStore({ dbPath: ':memory:' });
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: {
      codex: {
        kind: 'codex',
        async start() {
          throw new Error('not used');
        },
        async listModels() {
          modelFetchCount += 1;
          if (!codexReady) {
            throw new Error('ENOENT: codex not found');
          }
          return [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex', isDefault: true }];
        },
      },
    },
    probeAvailability: async (role) => {
      if (role.id === 'role-codex') {
        return codexReady
          ? makeAvail(role, 'available', 'Codex CLI 已就绪')
          : makeAvail(role, 'not_found', '未在 PATH 中找到 codex', 'binary_not_found');
      }
      return makeAvail(role, 'unverified', `${role.name} 状态待确认`, 'auth_unverified');
    },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const initial = await client.getAgentAvailability();
    assert.equal(initial.find((a) => a.roleId === 'role-codex')?.status, 'not_found');
    await assert.rejects(() => client.getRoleModels('role-codex'));

    // Connect WS to verify agent_availability.updated event on recheck
    const events: QuestEvent[] = [];
    const ws = new WebSocket(`${daemon.wsUrl}?token=${daemon.token}&afterSeq=0`);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    ws.on('message', (data) => {
      events.push(JSON.parse(String(data)) as QuestEvent);
    });

    // Authorized Agent grant for availability operations (GUI/Agent parity per ADR 0007)
    const { token: agentToken } = await client.createAgentGrant({
      label: 'avail-agent',
      scopeKind: 'quest',
      allowedOperations: ['agent.list_availability', 'agent.recheck_availability'],
    });
    const agentClient = new QuestClient({ baseUrl: daemon.baseUrl, token: agentToken });

    // Simulate installing & logging into Codex
    codexReady = true;

    // Agent triggers recheck via unified operation engine
    const agentRecheck = await agentClient.executeOperation<AgentAvailability[]>({
      operationId: 'agent.recheck_availability',
    });
    assert.equal(agentRecheck.outcome, 'succeeded');
    assert.equal(
      agentRecheck.result?.find((a) => a.roleId === 'role-codex')?.status,
      'available',
    );

    // Human GUI sees identical updated state and receives WS broadcast
    const humanAfter = await client.getAgentAvailability();
    assert.equal(humanAfter.find((a) => a.roleId === 'role-codex')?.status, 'available');
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(
      events.some(
        (e) =>
          e.type === 'agent_availability.updated' &&
          e.availability.some((a) => a.roleId === 'role-codex' && a.status === 'available'),
      ),
    );
    ws.close();

    // Model discovery recovers cleanly after recheck
    const models = await client.getRoleModels('role-codex');
    assert.equal(models.supported, true);
    assert.equal(models.models[0]?.id, 'gpt-5-codex');
    assert.ok(modelFetchCount >= 2);
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.5.1 review B1: conservative seed comparison preserves edited steps/fields, protects TaskLink referential integrity, and prevents TOCTOU deletion', async () => {
  // Case 1: Exact reviewer repro — edit task-101.steps[0].title and task-102.title
  {
    const store = new QuestStore({ dbPath: ':memory:', seedDemo: true });
    const t101 = store.getTask('task-101')!;
    t101.steps[0].title = '用户编辑过的步骤标题';
    store.upsertTask(t101);

    const t102 = store.getTask('task-102')!;
    t102.title = '用户改过标题的任务 102';
    store.upsertTask(t102);

    const inspection = store.inspectLegacyDemoData();
    assert.deepEqual(
      inspection.removableTasks.map((t) => t.taskId).sort(),
      ['task-118', 'task-131'],
      'edited task-101 and task-102 must NOT be marked removable',
    );
    assert.deepEqual(
      inspection.retainedTasks.map((t) => t.taskId).sort(),
      ['task-101', 'task-102'],
    );

    const cleanup = store.cleanupLegacyDemoData();
    assert.deepEqual(cleanup.removedTaskIds.sort(), ['task-118', 'task-131']);
    assert.equal(store.getTask('task-101')?.steps[0]?.title, '用户编辑过的步骤标题');
    assert.equal(store.getTask('task-102')?.title, '用户改过标题的任务 102');
    // Link between retained task-101 and task-102 remains valid with zero dangling endpoints
    const links = store.getLinks();
    assert.equal(links.length, 1);
    assert.ok(store.getTask(links[0].fromTaskId));
    assert.ok(store.getTask(links[0].toTaskId));
    store.close();
  }

  // Case 2: Referential integrity — task-101 untouched, only task-102 modified -> task-101 must ALSO be retained to avoid dangling link-101-102
  {
    const store = new QuestStore({ dbPath: ':memory:', seedDemo: true });
    const t102 = store.getTask('task-102')!;
    t102.description = '用户修改了描述';
    store.upsertTask(t102);

    const inspection = store.inspectLegacyDemoData();
    assert.equal(
      inspection.removableTasks.some((t) => t.taskId === 'task-101' || t.taskId === 'task-102'),
      false,
      'untouched task-101 linked to modified task-102 must be retained to protect link integrity',
    );
    const retained101 = inspection.retainedTasks.find((t) => t.taskId === 'task-101');
    assert.match(retained101?.reason ?? '', /上下游关联/);

    // Case 3: TOCTOU — task-131 looks removable at preview time, then user modifies it before cleanup executes
    assert.ok(inspection.removableTasks.some((t) => t.taskId === 'task-131'));
    const t131 = store.getTask('task-131')!;
    t131.steps[0].status = 'in_progress';
    store.upsertTask(t131);

    const cleanup = store.cleanupLegacyDemoData();
    assert.deepEqual(cleanup.removedTaskIds, ['task-118']);
    assert.ok(store.getTask('task-131'), 'task-131 modified between preview and cleanup must not be deleted');
    assert.ok(store.getTask('task-101'));
    assert.ok(store.getTask('task-102'));
    assert.equal(store.getLinks().length, 1);
    store.close();
  }
});

test('M3.5.1 review B2: unified operation maintenance.cleanup_legacy_demo enforces confirm: true with zero side effects and keeps human-only & audit', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: true });
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    probeAvailability: async (role) => makeAvail(role, 'available', `${role.name} 已就绪`),
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    // 1. Missing confirm via POST /api/operations/execute -> 400, zero tasks deleted
    await assert.rejects(
      () =>
        client.executeOperation({
          operationId: 'maintenance.cleanup_legacy_demo',
        }),
      /400|confirmation_required/,
    );
    assert.equal(store.getTasks().length, 4, 'missing confirm must have zero side effects');

    // 2. Explicit confirm: false -> 400, zero tasks deleted
    await assert.rejects(
      () =>
        client.executeOperation({
          operationId: 'maintenance.cleanup_legacy_demo',
          params: { confirm: false },
        }),
      /400|confirmation_required/,
    );
    assert.equal(store.getTasks().length, 4, 'confirm: false must have zero side effects');

    // 3. Agent calling with confirm: true -> 403 human_only_operation
    const { token: agentToken } = await client.createAgentGrant({
      label: 'cleanup-denied-agent',
      scopeKind: 'quest',
      allowedOperations: ['agent.list_availability'],
    });
    const agentClient = new QuestClient({ baseUrl: daemon.baseUrl, token: agentToken });
    await assert.rejects(
      () =>
        agentClient.executeOperation({
          operationId: 'maintenance.cleanup_legacy_demo',
          params: { confirm: true },
        }),
      /403|human_only_operation/,
    );
    assert.equal(store.getTasks().length, 4);

    // 4. Human calling with confirm: true -> 200 and cleans untouched demo tasks + records audit
    const okRes = await client.executeOperation<{ removedTaskIds: string[] }>({
      operationId: 'maintenance.cleanup_legacy_demo',
      params: { confirm: true },
    });
    assert.equal(okRes.outcome, 'succeeded');
    assert.equal(okRes.result?.removedTaskIds.length, 4);
    assert.equal(store.getTasks().length, 0);

    const audits = await client.listOperationAudit({ operationId: 'maintenance.cleanup_legacy_demo' });
    assert.ok(audits.some((a) => a.outcome === 'failed' && a.reasonCode === 'confirmation_required'));
    assert.ok(audits.some((a) => a.outcome === 'denied' && a.reasonCode === 'human_only_operation'));
    assert.ok(audits.some((a) => a.outcome === 'succeeded' && a.actorKind === 'human'));
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.5.1 review M1: per-role availability sequencing prevents stale overwrite, cleans failed inFlight, and invalidates in-flight model cache', async () => {
  let failNextInitialProbe = true;
  const releaseSlowFullCodex: { fn?: () => void } = {};
  const releaseStaleModelFetch: { fn?: () => void } = {};
  let codexProbeCall = 0;
  let modelFetchCall = 0;

  const store = new QuestStore({ dbPath: ':memory:' });
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: {
      codex: {
        kind: 'codex',
        async start() {
          throw new Error('not used');
        },
        async listModels() {
          const call = ++modelFetchCall;
          if (call === 1) {
            await new Promise<void>((resolve) => {
              releaseStaleModelFetch.fn = resolve;
            });
            return [{ id: 'stale-model', displayName: 'Stale Model', isDefault: true }];
          }
          return [{ id: 'fresh-model', displayName: 'Fresh Model', isDefault: true }];
        },
      },
    },
    probeAvailability: async (role) => {
      if (failNextInitialProbe) {
        throw new Error('transient probe failure');
      }
      if (role.id === 'role-codex') {
        const call = ++codexProbeCall;
        if (call === 1) {
          // Slow full-probe call that resolves AFTER a newer single-role recheck
          await new Promise<void>((resolve) => {
            releaseSlowFullCodex.fn = resolve;
          });
          return makeAvail(role, 'not_found', 'stale not_found', 'binary_not_found');
        }
        return makeAvail(role, 'available', 'fresh available');
      }
      return makeAvail(role, 'unverified', `${role.name} unverified`, 'auth_unverified');
    },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    // 1. Failed initial non-refresh probe must clear availabilityInFlight so retry works
    await assert.rejects(() => client.getAgentAvailability(false));
    failNextInitialProbe = false;

    const events: QuestEvent[] = [];
    const ws = new WebSocket(`${daemon.wsUrl}?token=${daemon.token}&afterSeq=0`);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    ws.on('message', (data) => {
      events.push(JSON.parse(String(data)) as QuestEvent);
    });

    // 2. Start slow full refresh AND a stale in-flight model fetch
    const slowFullPromise = client.recheckAgentAvailability();
    const staleModelPromise = client.getRoleModels('role-codex');
    await new Promise((r) => setTimeout(r, 30));

    // 3. While slow full probe is still in-flight, run a newer single-role recheck for role-codex (succeeds immediately)
    const fastSingle = await client.recheckAgentAvailability('role-codex');
    assert.equal(fastSingle.find((a) => a.roleId === 'role-codex')?.status, 'available');

    // 4. Now let the older slow full probe AND older stale model fetch finish
    releaseSlowFullCodex.fn?.();
    releaseStaleModelFetch.fn?.();
    const slowResult = await slowFullPromise;
    await staleModelPromise;

    // Older slow full probe must NOT overwrite newer role-codex='available' in cache, return value, or WS
    assert.equal(slowResult.find((a) => a.roleId === 'role-codex')?.status, 'available');
    const cached = await client.getAgentAvailability(false);
    assert.equal(cached.find((a) => a.roleId === 'role-codex')?.status, 'available');

    await new Promise((r) => setTimeout(r, 50));
    const availEvents = events.filter(
      (e): e is Extract<QuestEvent, { type: 'agent_availability.updated' }> =>
        e.type === 'agent_availability.updated',
    );
    assert.ok(availEvents.length >= 1);
    assert.equal(
      availEvents[availEvents.length - 1].availability.find((a) => a.roleId === 'role-codex')?.status,
      'available',
      'latest WS broadcast must never revert role-codex to stale not_found',
    );
    ws.close();

    // 5. Stale model fetch that resolved after recheck must NOT have poisoned roleModelsCache
    const freshModels = await client.getRoleModels('role-codex');
    assert.equal(freshModels.models[0]?.id, 'fresh-model');
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.5.1 review round-1 addendum: read-only agent.list_availability cannot trigger active recheck, model cache clear, or WS broadcast', async () => {
  const probeCounts = new Map<string, number>();
  let modelFetchCount = 0;

  const store = new QuestStore({ dbPath: ':memory:' });
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: {
      codex: {
        kind: 'codex',
        async start() {
          throw new Error('not used');
        },
        async listModels() {
          modelFetchCount += 1;
          return [{ id: `gpt-5-v${modelFetchCount}`, displayName: `GPT-5 v${modelFetchCount}`, isDefault: true }];
        },
      },
    },
    probeAvailability: async (role) => {
      probeCounts.set(role.id, (probeCounts.get(role.id) ?? 0) + 1);
      return makeAvail(role, 'available', `${role.name} count=${probeCounts.get(role.id)}`);
    },
  });

  try {
    const humanClient = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    // Create an agent grant with ONLY read-only agent.list_availability (NO agent.recheck_availability)
    const { token: readOnlyToken } = await humanClient.createAgentGrant({
      label: 'readonly-avail-agent',
      scopeKind: 'quest',
      allowedOperations: ['agent.list_availability'],
    });
    const readOnlyAgent = new QuestClient({ baseUrl: daemon.baseUrl, token: readOnlyToken });

    // Populate model cache once
    const initialModels = await humanClient.getRoleModels('role-codex');
    assert.equal(initialModels.models[0]?.id, 'gpt-5-v1');
    assert.equal(modelFetchCount, 1);

    const wsEvents: QuestEvent[] = [];
    const ws = new WebSocket(`${daemon.wsUrl}?token=${daemon.token}&afterSeq=0`);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    ws.on('message', (data) => {
      wsEvents.push(JSON.parse(String(data)) as QuestEvent);
    });

    // 1. Cold-start read-only list populates cache once per enabled role, with 0 WS broadcasts and 0 model cache invalidation
    const coldRes = await readOnlyAgent.executeOperation<AgentAvailability[]>({
      operationId: 'agent.list_availability',
    });
    assert.equal(coldRes.outcome, 'succeeded');
    assert.equal(coldRes.result?.length, 3);
    assert.equal(probeCounts.get('role-codex'), 1);
    assert.equal(probeCounts.get('role-agy-coder'), 1);
    assert.equal(probeCounts.get('role-pi-reviewer'), 1);

    // 2. Subsequent read-only list (both full and filtered by roleId) MUST hit cache with 0 new probes
    const warmFull = await readOnlyAgent.executeOperation<AgentAvailability[]>({
      operationId: 'agent.list_availability',
    });
    assert.equal(warmFull.result?.length, 3);
    const warmFiltered = await readOnlyAgent.executeOperation<AgentAvailability[]>({
      operationId: 'agent.list_availability',
      params: { roleId: 'role-codex' },
    });
    assert.equal(warmFiltered.result?.length, 1);
    assert.equal(warmFiltered.result?.[0]?.roleId, 'role-codex');
    assert.equal(probeCounts.get('role-codex'), 1, 'warm filtered list must NOT trigger new probe');

    // 3. Attempting refresh: true via read-only agent.list_availability MUST be denied (403) with 0 new probes
    await assert.rejects(
      () =>
        readOnlyAgent.executeOperation({
          operationId: 'agent.list_availability',
          params: { refresh: true },
        }),
      /403|recheck_not_granted/,
    );
    await assert.rejects(
      () =>
        readOnlyAgent.executeOperation({
          operationId: 'agent.list_availability',
          params: { refresh: true, roleId: 'role-codex' },
        }),
      /403|recheck_not_granted/,
    );
    assert.equal(probeCounts.get('role-codex'), 1);

    // 4. Direct agent.recheck_availability without grant MUST be denied (403) with 0 new probes
    await assert.rejects(
      () =>
        readOnlyAgent.executeOperation({
          operationId: 'agent.recheck_availability',
          params: { roleId: 'role-codex' },
        }),
      /403|operation_not_granted/,
    );
    assert.equal(probeCounts.get('role-codex'), 1);

    // Model cache must still be untouched and 0 agent_availability.updated WS events broadcast
    const stillCachedModels = await humanClient.getRoleModels('role-codex');
    assert.equal(stillCachedModels.models[0]?.id, 'gpt-5-v1');
    assert.equal(modelFetchCount, 1);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      wsEvents.filter((e) => e.type === 'agent_availability.updated').length,
      0,
      'read-only queries must never broadcast agent_availability.updated',
    );

    // 5. Authorized recheck DOES probe again, invalidates model cache, and broadcasts WS update
    await humanClient.recheckAgentAvailability('role-codex');
    assert.equal(probeCounts.get('role-codex'), 2);
    const refreshedModels = await humanClient.getRoleModels('role-codex');
    assert.equal(refreshedModels.models[0]?.id, 'gpt-5-v2');
    assert.equal(modelFetchCount, 2);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      wsEvents.filter((e) => e.type === 'agent_availability.updated').length,
      1,
    );
    ws.close();
  } finally {
    await daemon.close();
    store.close();
  }
});
