import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { QuestClient } from '@quest/client';
import type {
  AgentModelOption,
  AgentProfile,
  AgentRole,
  AgentRuntimeKind,
  ChannelMessage,
  ChannelToolContextResponse,
  QuestEvent,
  Task,
} from '@quest/protocol';
import { WebSocket } from 'ws';
import type { AgentCallbacks, AgentRuntime, LiveAgentHandle } from './runtime/types.js';
import { startDaemonServer } from './server.js';
import { QuestStore } from './store.js';

interface RecordedStart {
  taskId: string;
  roleId: string;
  roleName: string;
  runtimeKind: AgentRuntimeKind;
  command: string;
  args: string[];
  resumeExternalSessionId?: string;
}

function makeSyntheticRuntime(
  kind: 'codex' | 'acp' | 'pi-rpc',
  opts: {
    models: AgentModelOption[];
    starts: RecordedStart[];
    turns: Array<{ taskId: string; roleId: string; runtimeKind: string; prompt: string }>;
  },
): AgentRuntime {
  let seq = 0;
  return {
    kind,
    async listModels(_role: AgentRole): Promise<AgentModelOption[]> {
      return opts.models;
    },
    async start(
      task: Task,
      role: AgentRole,
      callbacks: AgentCallbacks,
      resumeExternalSessionId?: string,
    ): Promise<LiveAgentHandle> {
      seq += 1;
      const extId = resumeExternalSessionId ?? `${kind}-thread-${seq}`;
      opts.starts.push({
        taskId: task.id,
        roleId: role.id,
        roleName: role.name,
        runtimeKind: role.runtimeKind,
        command: role.command,
        args: [...role.args],
        ...(resumeExternalSessionId ? { resumeExternalSessionId } : {}),
      });
      callbacks.onExternalSessionId?.(extId);
      callbacks.onStatus('idle', `${kind} ready`);
      let alive = true;
      return {
        channelToolsMode: 'controlled_adapter',
        isAlive: () => alive,
        async sendTurn(prompt: string): Promise<string> {
          opts.turns.push({ taskId: task.id, roleId: role.id, runtimeKind: kind, prompt });
          callbacks.onStatus('working', `${kind} working`);
          callbacks.onStatus('idle', `${kind} idle`);
          return `[${kind}:${role.name}:${extId}] ok`;
        },
        stop() {
          alive = false;
        },
      };
    },
  };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitFor timed out');
}

function assertMinimalProfileShape(profile: AgentProfile): void {
  const keys = Object.keys(profile).sort();
  assert.deepEqual(keys, ['id', 'name', 'revision', 'runtimeKind']);
  assert.equal(typeof profile.id, 'string');
  assert.equal(typeof profile.name, 'string');
  assert.ok(['codex', 'acp', 'pi-rpc'].includes(profile.runtimeKind));
  assert.equal(typeof profile.revision, 'number');
  assert.ok(Number.isInteger(profile.revision) && profile.revision >= 1);
}

test('M3.6.1: legacy v1 DB upgrade migrates roles stably, survives restart idempotently, and refuses to guess orphaned links', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m361-legacy-'));
  const dbPath = path.join(tmpDir, 'legacy-v1.sqlite');

  try {
    // 1. Construct a legacy v1 DB without agent_profiles table and without Task.memberProfiles
    {
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        PRAGMA user_version = 1;
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE roles (id TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE tasks (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE sessions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, json TEXT NOT NULL);
        CREATE TABLE messages (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, created_at INTEGER NOT NULL, json TEXT NOT NULL);
      `);
      rawDb.prepare("INSERT INTO meta (key, value) VALUES ('seq', '5')").run();
      rawDb.prepare("INSERT INTO meta (key, value) VALUES ('delivery_seq', '0')").run();
      const legacyRoles: AgentRole[] = [
        {
          id: 'role-agy-coder',
          name: '公输（旧）',
          runtimeKind: 'acp',
          command: 'agy',
          args: ['acp', '--stdio'],
          modelVendor: 'Google',
          providerBot: {
            providerId: 'gitlab',
            displayName: 'Gongshu Bot',
            gitName: 'Gongshu Bot',
            gitEmail: 'gongshu@noreply.local',
          },
        },
        {
          id: 'role-codex',
          name: '明鉴（旧）',
          runtimeKind: 'codex',
          command: 'codex',
          args: ['app-server'],
          modelVendor: 'OpenAI',
        },
        {
          id: 'role-demo-bot',
          name: 'Demo Bot',
          runtimeKind: 'mock',
          command: 'mock',
          args: [],
          modelVendor: 'Local Mock',
        },
      ];
      for (const r of legacyRoles) {
        rawDb.prepare('INSERT INTO roles (id, json) VALUES (?, ?)').run(r.id, JSON.stringify(r));
      }
      const now = Date.now() - 10_000;
      const legacyTask: Task = {
        id: 'task-legacy-1',
        code: '#501',
        tags: ['旧库'],
        title: '旧版任务（无 memberProfiles）',
        description: '验证旧库回退与历史固定',
        status: 'in_progress',
        cwd: tmpDir,
        participants: [
          { type: 'human', id: 'human-a', name: '你' },
          { type: 'agent_role', id: 'role-agy-coder', name: '公输（旧）', responsibility: '开发' },
        ],
        steps: [{ id: 's1', title: '实现', status: 'in_progress', ownerRoleId: 'role-agy-coder', updatedAt: now }],
        artifacts: [],
        createdAt: now,
        updatedAt: now,
      };
      const orphanTask: Task = {
        id: 'task-orphan-1',
        code: '#502',
        tags: [],
        title: '丢失角色关联的任务',
        description: '不应猜测基座',
        status: 'todo',
        cwd: tmpDir,
        participants: [
          { type: 'human', id: 'human-a', name: '你' },
          { type: 'agent_role', id: 'role-deleted-ghost', name: '已失联成员' },
        ],
        steps: [],
        artifacts: [],
        createdAt: now,
        updatedAt: now,
      };
      rawDb.prepare('INSERT INTO tasks (id, json, updated_at) VALUES (?, ?, ?)').run(legacyTask.id, JSON.stringify(legacyTask), now);
      rawDb.prepare('INSERT INTO tasks (id, json, updated_at) VALUES (?, ?, ?)').run(orphanTask.id, JSON.stringify(orphanTask), now);
      rawDb.prepare('INSERT INTO sessions (id, task_id, json) VALUES (?, ?, ?)').run(
        'sess-legacy-1',
        legacyTask.id,
        JSON.stringify({
          id: 'sess-legacy-1',
          taskId: legacyTask.id,
          roleId: 'role-agy-coder',
          roleName: '公输（旧）',
          runtimeKind: 'acp',
          responsibility: '开发',
          externalSessionId: 'legacy-acp-thread-9',
          status: 'idle',
          updatedAt: now,
        }),
      );
      rawDb.prepare('INSERT INTO messages (id, task_id, created_at, json) VALUES (?, ?, ?, ?)').run(
        'msg-legacy-1',
        legacyTask.id,
        now,
        JSON.stringify({
          id: 'msg-legacy-1',
          taskId: legacyTask.id,
          channelId: `ch-${legacyTask.id}`,
          authorId: 'role-agy-coder',
          authorName: '公输（旧）',
          kind: 'agent',
          content: '旧版历史回复',
          createdAt: now,
        }),
      );
      rawDb.close();
    }

    // 2. First open: migrate v1 -> v2, update role-agy-coder to codex, then restart
    const starts1: RecordedStart[] = [];
    const turns1: Array<{ taskId: string; roleId: string; runtimeKind: string; prompt: string }> = [];
    {
      const store = new QuestStore({ dbPath });
      const daemon = await startDaemonServer({
        host: '127.0.0.1',
        port: 0,
        store,
        runtimes: {
          acp: makeSyntheticRuntime('acp', { models: [{ id: 'acp-m1', displayName: 'ACP M1' }], starts: starts1, turns: turns1 }),
          codex: makeSyntheticRuntime('codex', { models: [{ id: 'codex-m1', displayName: 'Codex M1' }], starts: starts1, turns: turns1 }),
        },
        probeAvailability: async (role) => ({
          roleId: role.id,
          roleName: role.name,
          runtimeKind: role.runtimeKind,
          command: role.command,
          status: 'available',
          detail: 'ok',
          checkedAt: Date.now(),
        }),
      });
      try {
        const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
        const listRes = await client.executeOperation<AgentProfile[]>({ operationId: 'profile.list' });
        assert.equal(listRes.outcome, 'succeeded');
        const profiles = listRes.result!;
        for (const p of profiles) assertMinimalProfileShape(p);
        assert.equal(profiles.some((p) => p.id === 'role-demo-bot'), false, 'mock role must not become AgentProfile');
        const gongshu = profiles.find((p) => p.id === 'role-agy-coder');
        assert.deepEqual(gongshu, {
          id: 'role-agy-coder',
          name: '公输（旧）',
          runtimeKind: 'acp',
          revision: 1,
        });

        const snap = await client.getSnapshot();
        for (const p of profiles) {
          const compatRole = snap.roles.find((r) => r.id === p.id);
          assert.ok(compatRole, `Snapshot.roles must include compatibility view for ${p.id}`);
          assert.equal(compatRole.id, p.id);
          assert.equal(compatRole.name, p.name);
          assert.equal(compatRole.runtimeKind, p.runtimeKind);
        }

        // Switch migrated profile from acp -> codex
        const updRes = await client.executeOperation<AgentProfile>({
          operationId: 'profile.update',
          targetId: 'role-agy-coder',
          params: { name: '公输', runtimeKind: 'codex', expectedRevision: 1 },
          idempotencyKey: 'legacy-upd-1',
        });
        assert.deepEqual(updRes.result, {
          id: 'role-agy-coder',
          name: '公输',
          runtimeKind: 'codex',
          revision: 2,
        });

        // Orphaned participant must NOT be guessed
        await assert.rejects(
          () =>
            client.sendMessage('task-orphan-1', {
              content: 'hello ghost',
              targetRoleIds: ['role-deleted-ghost'],
            }),
          /member_profile_missing/,
        );
      } finally {
        await daemon.close();
        store.close();
      }
    }

    // 3. Second open (restart): repeatable migration must preserve revision=2 and legacy task must still run on acp!
    const starts2: RecordedStart[] = [];
    const turns2: Array<{ taskId: string; roleId: string; runtimeKind: string; prompt: string }> = [];
    {
      const store = new QuestStore({ dbPath });
      const daemon = await startDaemonServer({
        host: '127.0.0.1',
        port: 0,
        store,
        runtimes: {
          acp: makeSyntheticRuntime('acp', { models: [{ id: 'acp-m1', displayName: 'ACP M1' }], starts: starts2, turns: turns2 }),
          codex: makeSyntheticRuntime('codex', { models: [{ id: 'codex-m1', displayName: 'Codex M1' }], starts: starts2, turns: turns2 }),
        },
        probeAvailability: async (role) => ({
          roleId: role.id,
          roleName: role.name,
          runtimeKind: role.runtimeKind,
          command: role.command,
          status: 'available',
          detail: 'ok',
          checkedAt: Date.now(),
        }),
      });
      try {
        const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
        const listRes = await client.executeOperation<AgentProfile[]>({ operationId: 'profile.list' });
        const gongshu = listRes.result!.find((p) => p.id === 'role-agy-coder');
        assert.deepEqual(gongshu, {
          id: 'role-agy-coder',
          name: '公输',
          runtimeKind: 'codex',
          revision: 2,
        });

        // Send a message to legacy task #501 (no memberProfiles, only legacy session with runtimeKind='acp')
        await client.sendMessage('task-legacy-1', {
          content: '继续旧任务',
          targetRoleIds: ['role-agy-coder'],
        });

        const reply = await waitFor(async () => {
          const snap = await client.getSnapshot();
          const msgs = snap.messagesByTask['task-legacy-1'] ?? [];
          return msgs.find((m) => m.kind === 'agent' && m.id !== 'msg-legacy-1');
        });
        assert.equal(starts2.length, 1);
        assert.equal(starts2[0].runtimeKind, 'acp', 'legacy task without memberProfiles must stay pinned to session runtimeKind');
        assert.equal(starts2[0].resumeExternalSessionId, 'legacy-acp-thread-9');
        assert.equal(reply.authorId, 'role-agy-coder');
        assert.equal(reply.authorName, '公输（旧）');
      } finally {
        await daemon.close();
        store.close();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.6.1: same display name with different IDs stays isolated across routing, sessions, steps, and updates', async () => {
  const store = new QuestStore({ dbPath: ':memory:' });
  const starts: RecordedStart[] = [];
  const turns: Array<{ taskId: string; roleId: string; runtimeKind: string; prompt: string }> = [];
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: {
      acp: makeSyntheticRuntime('acp', { models: [{ id: 'acp-1', displayName: 'ACP 1' }], starts, turns }),
      codex: makeSyntheticRuntime('codex', { models: [{ id: 'codex-1', displayName: 'Codex 1' }], starts, turns }),
    },
    probeAvailability: async (role) => ({
      roleId: role.id,
      roleName: role.name,
      runtimeKind: role.runtimeKind,
      command: role.command,
      status: 'available',
      detail: 'ok',
      checkedAt: Date.now(),
    }),
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const createA = await client.executeOperation<AgentProfile>({
      operationId: 'profile.create',
      params: { name: '公输', runtimeKind: 'acp' },
      idempotencyKey: 'same-name-a',
    });
    const createB = await client.executeOperation<AgentProfile>({
      operationId: 'profile.create',
      params: { name: '公输', runtimeKind: 'codex' },
      idempotencyKey: 'same-name-b',
    });

    const profA = createA.result!;
    const profB = createB.result!;
    assertMinimalProfileShape(profA);
    assertMinimalProfileShape(profB);
    assert.notEqual(profA.id, profB.id);
    assert.equal(profA.name, '公输');
    assert.equal(profB.name, '公输');

    // Both can participate in the same Task because their BaseAgents differ
    const task = await client.createTask({
      title: '同名双成员任务',
      description: '验证按 ID 隔离',
      members: [
        { roleId: profA.id, responsibility: '前端' },
        { roleId: profB.id, responsibility: '后端' },
      ],
    });
    assert.equal(task.memberProfiles?.length, 2);

    // Direct message to profB only -> only profB (codex) runs
    await client.sendMessage(task.id, {
      content: '仅后端处理',
      targetRoleIds: [profB.id],
    });
    const replyB = await waitFor(async () => {
      const snap = await client.getSnapshot();
      return (snap.messagesByTask[task.id] ?? []).find((m) => m.kind === 'agent');
    });
    assert.equal(replyB.authorId, profB.id);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].roleId, profB.id);
    assert.equal(starts[0].runtimeKind, 'codex');

    // Rename profA only -> profB remains untouched
    const renamedA = await client.executeOperation<AgentProfile>({
      operationId: 'profile.update',
      targetId: profA.id,
      params: { name: '公输甲', runtimeKind: 'acp', expectedRevision: 1 },
      idempotencyKey: 'rename-a',
    });
    assert.equal(renamedA.result!.name, '公输甲');
    assert.equal(renamedA.result!.revision, 2);

    const list = (await client.executeOperation<AgentProfile[]>({ operationId: 'profile.list' })).result!;
    assert.equal(list.find((p) => p.id === profB.id)?.name, '公输');
    assert.equal(list.find((p) => p.id === profB.id)?.revision, 1);
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.6.1: switching BaseAgent isolates old vs new tasks across runtime, resume, model cache, member add, channel tools, groups, and history', async () => {
  const store = new QuestStore({ dbPath: ':memory:' });
  const starts: RecordedStart[] = [];
  const turns: Array<{ taskId: string; roleId: string; runtimeKind: string; prompt: string }> = [];
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: {
      acp: makeSyntheticRuntime('acp', {
        models: [{ id: 'gemini-acp-1', displayName: 'Gemini ACP', isDefault: true }],
        starts,
        turns,
      }),
      codex: makeSyntheticRuntime('codex', {
        models: [{ id: 'gpt-codex-1', displayName: 'GPT Codex', isDefault: true }],
        starts,
        turns,
      }),
      'pi-rpc': makeSyntheticRuntime('pi-rpc', {
        models: [{ id: 'pi-model-1', displayName: 'Pi Model', isDefault: true }],
        starts,
        turns,
      }),
    },
    probeAvailability: async (role) => ({
      roleId: role.id,
      roleName: role.name,
      runtimeKind: role.runtimeKind,
      command: role.command,
      status: 'available',
      detail: 'ok',
      checkedAt: Date.now(),
    }),
  });

  const wsEvents: QuestEvent[] = [];
  const client = new QuestClient({
    baseUrl: daemon.baseUrl,
    wsUrl: daemon.wsUrl,
    token: daemon.token,
    WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket,
  });
  client.onEvent((ev) => wsEvents.push(ev));

  try {
    client.connect();
    await waitFor(async () => (client.getConnectionState() === 'connected' ? true : undefined));

    // 1. Create Gongshu on acp
    const gongshuV1 = (
      await client.executeOperation<AgentProfile>({
        operationId: 'profile.create',
        params: { name: '公输', runtimeKind: 'acp' },
        idempotencyKey: 'create-gongshu',
      })
    ).result!;
    assert.deepEqual(gongshuV1, {
      id: gongshuV1.id,
      name: '公输',
      runtimeKind: 'acp',
      revision: 1,
    });

    // Warm model cache on acp
    const modelsBefore = await client.getRoleModels(gongshuV1.id);
    assert.equal(modelsBefore.runtimeKind, 'acp');
    assert.equal(modelsBefore.defaultModelId, 'gemini-acp-1');

    // Create an AgentGroup with gongshu (acp) + role-codex (codex)
    const group = await client.createAgentGroup({
      name: '公输+明鉴',
      members: [
        { roleId: gongshuV1.id, responsibility: '开发' },
        { roleId: 'role-codex', responsibility: '审查' },
      ],
    });

    // 2. Create Task A BEFORE switch
    const taskA = await client.createTask({
      title: '切换前任务 A',
      description: '公输使用 acp 开发',
      members: [{ roleId: gongshuV1.id, responsibility: '开发' }],
    });
    assert.deepEqual(taskA.memberProfiles, [gongshuV1]);
    await client.updateTaskSteps(taskA.id, {
      steps: [{ id: 'step-a1', title: '实现功能', status: 'in_progress', ownerRoleId: gongshuV1.id }],
    });

    // Run turn 1 in Task A -> starts acp thread
    await client.sendMessage(taskA.id, {
      content: '第一轮任务 A',
      targetRoleIds: [gongshuV1.id],
    });
    const replyA1 = await waitFor(async () => {
      const snap = await client.getSnapshot();
      return (snap.messagesByTask[taskA.id] ?? []).find((m) => m.kind === 'agent');
    });
    assert.equal(replyA1.authorId, gongshuV1.id);
    assert.equal(replyA1.authorName, '公输');
    assert.ok(replyA1.content.startsWith('[acp:公输:acp-thread-1]'));

    // 3. Switch Gongshu globally to codex + rename
    const gongshuV2 = (
      await client.executeOperation<AgentProfile>({
        operationId: 'profile.update',
        targetId: gongshuV1.id,
        params: { name: '公输·Codex', runtimeKind: 'codex', expectedRevision: 1 },
        idempotencyKey: 'switch-gongshu-codex',
      })
    ).result!;
    assert.deepEqual(gongshuV2, {
      id: gongshuV1.id,
      name: '公输·Codex',
      runtimeKind: 'codex',
      revision: 2,
    });

    // Verify WS event broadcast
    const upsertedEvent = await waitFor(async () =>
      wsEvents.find((ev) => ev.type === 'profile.upserted' && ev.profile.revision === 2),
    );
    assert.equal(upsertedEvent.type, 'profile.upserted');

    // Model discovery: global returns codex models (no stale acp cache), while Task A returns pinned acp models!
    const modelsGlobalAfter = await client.getRoleModels(gongshuV1.id);
    assert.equal(modelsGlobalAfter.runtimeKind, 'codex');
    assert.equal(modelsGlobalAfter.defaultModelId, 'gpt-codex-1');

    const modelsTaskAAfter = await client.getRoleModels(gongshuV1.id, false, taskA.id);
    assert.equal(modelsTaskAAfter.runtimeKind, 'acp');
    assert.equal(modelsTaskAAfter.defaultModelId, 'gemini-acp-1');

    // Conflicting AgentGroup (gongshu is now codex + role-codex is codex) MUST be rejected!
    await assert.rejects(
      () =>
        client.createTask({
          title: '冲突组任务',
          description: '应拒绝重复 codex',
          agentGroupId: group.id,
        }),
      /duplicate_base_agent/,
    );

    // 4. Create Task B AFTER switch -> uses codex & new name
    const taskB = await client.createTask({
      title: '切换后任务 B',
      description: '公输使用 codex 审查',
      members: [{ roleId: gongshuV1.id, responsibility: '审查' }],
    });
    assert.deepEqual(taskB.memberProfiles, [gongshuV2]);

    await client.sendMessage(taskB.id, {
      content: '第一轮任务 B',
      targetRoleIds: [gongshuV1.id],
    });
    const replyB1 = await waitFor(async () => {
      const snap = await client.getSnapshot();
      return (snap.messagesByTask[taskB.id] ?? []).find((m) => m.kind === 'agent');
    });
    assert.equal(replyB1.authorId, gongshuV1.id);
    assert.equal(replyB1.authorName, '公输·Codex');
    assert.ok(replyB1.content.startsWith('[codex:公输·Codex:codex-thread-1]'));

    // 5. Return to Task A: channel tools, follow-up run, history, and member addition stay pinned to acp!
    const toolCtxA = daemon.issueAgentToolContext(taskA.id, gongshuV1.id);
    const ctxResp = await fetch(`${daemon.baseUrl}/api/agent-tools/context`, {
      headers: { Authorization: `Bearer ${toolCtxA.toolToken}` },
    });
    assert.equal(ctxResp.status, 200);
    const ctxData = (await ctxResp.json()) as ChannelToolContextResponse;
    assert.equal(ctxData.caller.roleId, gongshuV1.id);
    assert.equal(ctxData.caller.roleName, '公输');
    assert.equal(ctxData.caller.responsibility, '开发');
    assert.equal(ctxData.members[0].name, '公输');
    assert.equal(ctxData.members[0].runtimeKind, 'acp');
    assert.equal(ctxData.steps[0].owner?.name, '公输');

    // Follow-up turn in Task A still runs on acp (not codex) and keeps pinned authorName
    await client.sendMessage(taskA.id, {
      content: '第二轮任务 A',
      targetRoleIds: [gongshuV1.id],
    });
    const replyA2 = await waitFor(async () => {
      const snap = await client.getSnapshot();
      const agentMsgs = (snap.messagesByTask[taskA.id] ?? []).filter((m) => m.kind === 'agent');
      return agentMsgs.length >= 2 ? agentMsgs[1] : undefined;
    });
    assert.equal(replyA2.authorId, gongshuV1.id);
    assert.equal(replyA2.authorName, '公输');
    assert.ok(replyA2.content.startsWith('[acp:公输:acp-thread-1]'));

    // Member addition in Task A checks Task A's pinned BaseAgent (acp):
    // - Adding role-codex (codex) SUCCEEDS
    // - Adding role-agy-coder (acp) FAILS with duplicate_base_agent
    await assert.rejects(
      () => client.addTaskMember(taskA.id, { roleId: 'role-agy-coder', responsibility: '重复 acp' }),
      /duplicate_base_agent/,
    );
    const addedCodex = await client.addTaskMember(taskA.id, {
      roleId: 'role-codex',
      responsibility: '独立审查',
    });
    assert.equal(addedCodex.session.runtimeKind, 'codex');
    assert.equal(addedCodex.task.memberProfiles?.length, 2);
    assert.equal(addedCodex.task.memberProfiles?.find((p) => p.id === gongshuV1.id)?.runtimeKind, 'acp');

    // Verify historical messages in Task A never drifted
    const finalSnap = await client.getSnapshot();
    const taskAMsgs = finalSnap.messagesByTask[taskA.id] ?? [];
    assert.equal(taskAMsgs.find((m) => m.id === replyA1.id)?.authorName, '公输');

    // 6. Defense-in-depth: incompatible native thread is explicitly refused and never passed to runtime
    const taskC = await client.createTask({
      title: '不兼容线程防护任务',
      description: '验证禁止复用不兼容原生线程',
      members: [{ roleId: gongshuV1.id }], // pinned to codex
    });
    const sessC = store.getTaskSessions(taskC.id).find((s) => s.roleId === gongshuV1.id)!;
    // Corrupt session row to simulate an acp externalSessionId on a codex-pinned task
    sessC.runtimeKind = 'acp';
    sessC.externalSessionId = 'foreign-acp-thread-999';
    store.upsertSession(sessC);

    const startsBeforeC = starts.length;
    await client.sendMessage(taskC.id, {
      content: '触发不兼容恢复检查',
      targetRoleIds: [gongshuV1.id],
    });
    const sysErrC = await waitFor(async () => {
      const snap = await client.getSnapshot();
      return (snap.messagesByTask[taskC.id] ?? []).find(
        (m: ChannelMessage) => m.kind === 'system' && m.content.includes('恢复失败'),
      );
    });
    assert.ok(sysErrC.content.includes('INCOMPATIBLE_SESSION_RUNTIME'));
    assert.equal(starts.length, startsBeforeC, 'runtime.start must NEVER be called with an incompatible externalSessionId');
  } finally {
    client.disconnect();
    await daemon.close();
    store.close();
  }
});

test('M3.6.1: revision conflict (409), idempotency, untrusted config rejection, and agent authorization / anti-impersonation', async () => {
  const store = new QuestStore({ dbPath: ':memory:' });
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    probeAvailability: async (role) => ({
      roleId: role.id,
      roleName: role.name,
      runtimeKind: role.runtimeKind,
      command: role.command,
      status: 'available',
      detail: 'ok',
      checkedAt: Date.now(),
    }),
  });

  try {
    const humanClient = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    // 1. Create profile + idempotent retry
    const created1 = await humanClient.executeOperation<AgentProfile>({
      operationId: 'profile.create',
      params: { name: '公输', runtimeKind: 'acp' },
      idempotencyKey: 'prof-create-1',
    });
    const created1Retry = await humanClient.executeOperation<AgentProfile>({
      operationId: 'profile.create',
      params: { name: '公输', runtimeKind: 'acp' },
      idempotencyKey: 'prof-create-1',
    });
    assert.equal(created1Retry.deduplicated, true);
    assert.deepEqual(created1Retry.result, created1.result);
    const prof = created1.result!;

    // 2. Reject untrusted custom command / args / permission passthrough / mock runtime
    const badPayloads: Array<Record<string, unknown>> = [
      { name: '恶搞', runtimeKind: 'acp', command: '/bin/sh', args: ['-c', 'echo pwn'] },
      { name: '恶搞', runtimeKind: 'codex', allowedOperations: ['auth.manage_grants'] },
      { name: '恶搞', runtimeKind: 'codex', humanOnly: false },
      { name: '恶搞', runtimeKind: 'mock' },
    ];
    for (let i = 0; i < badPayloads.length; i += 1) {
      await assert.rejects(
        () =>
          humanClient.executeOperation({
            operationId: 'profile.create',
            params: badPayloads[i],
            idempotencyKey: `bad-create-${i}`,
          }),
        /400/,
      );
    }

    // 3. Update profile + idempotent retry + 409 stale expectedRevision
    const updated1 = await humanClient.executeOperation<AgentProfile>({
      operationId: 'profile.update',
      targetId: prof.id,
      params: { name: '公输 V2', runtimeKind: 'codex', expectedRevision: 1 },
      idempotencyKey: 'prof-upd-1',
    });
    assert.equal(updated1.result!.revision, 2);

    const updated1Retry = await humanClient.executeOperation<AgentProfile>({
      operationId: 'profile.update',
      targetId: prof.id,
      params: { name: '公输 V2', runtimeKind: 'codex', expectedRevision: 1 },
      idempotencyKey: 'prof-upd-1',
    });
    assert.equal(updated1Retry.deduplicated, true);
    assert.equal(updated1Retry.result!.revision, 2);

    // Stale revision with new idempotencyKey -> 409
    const staleResp = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'profile.update',
        targetId: prof.id,
        params: { name: '过期更新', runtimeKind: 'pi-rpc', expectedRevision: 1 },
        idempotencyKey: 'prof-upd-stale',
      }),
    });
    assert.equal(staleResp.status, 409);
    const staleBody = (await staleResp.json()) as { code?: string };
    assert.equal(staleBody.code, 'profile_revision_conflict');

    // Untrusted command passthrough on update -> 400
    await assert.rejects(
      () =>
        humanClient.executeOperation({
          operationId: 'profile.update',
          targetId: prof.id,
          params: { name: '公输 V3', runtimeKind: 'codex', expectedRevision: 2, command: 'rm' },
          idempotencyKey: 'prof-upd-bad-cmd',
        }),
      /400/,
    );

    // Verify stored role strictly uses trusted BaseAgent template
    const storedRole = store.getRole(prof.id)!;
    assert.equal(storedRole.command, 'codex');
    assert.deepEqual(storedRole.args, ['app-server']);

    // 4. Granting profile.create or profile.update to an Agent MUST be rejected (403)
    await assert.rejects(
      () =>
        humanClient.createAgentGrant({
          label: 'bad-grant-create',
          scopeKind: 'quest',
          allowedOperations: ['profile.create'],
        }),
      /403|operation_not_grantable_to_agent/,
    );
    await assert.rejects(
      () =>
        humanClient.createAgentGrant({
          label: 'bad-grant-update',
          scopeKind: 'quest',
          allowedOperations: ['profile.update'],
        }),
      /403|operation_not_grantable_to_agent/,
    );

    // 5. External agent WITH quest-scoped profile.list grant:
    //    - CAN call profile.list (minimal fields, no secrets)
    //    - CANNOT call profile.create / profile.update (403 human_only_operation + denied audit)
    const grantedAgent = await humanClient.createAgentGrant({
      label: 'reader-agent',
      scopeKind: 'quest',
      allowedOperations: ['profile.list'],
    });
    const readerClient = new QuestClient({ baseUrl: daemon.baseUrl, token: grantedAgent.token });
    const agentList = await readerClient.executeOperation<AgentProfile[]>({
      operationId: 'profile.list',
    });
    assert.equal(agentList.outcome, 'succeeded');
    for (const p of agentList.result!) assertMinimalProfileShape(p);

    const agentCreateResp = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${grantedAgent.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'profile.create',
        params: { name: '越权创建', runtimeKind: 'codex' },
        idempotencyKey: 'agent-create-attempt',
      }),
    });
    assert.equal(agentCreateResp.status, 403);
    assert.equal(((await agentCreateResp.json()) as { code?: string }).code, 'human_only_operation');

    const agentUpdateResp = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${grantedAgent.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'profile.update',
        targetId: prof.id,
        params: { name: '越权篡改', runtimeKind: 'pi-rpc', expectedRevision: 2 },
        idempotencyKey: 'agent-update-attempt',
      }),
    });
    assert.equal(agentUpdateResp.status, 403);
    assert.equal(((await agentUpdateResp.json()) as { code?: string }).code, 'human_only_operation');

    // 6. External agent WITHOUT profile.list grant and task-scoped agent CANNOT call profile.list
    const ungrantedAgent = await humanClient.createAgentGrant({
      label: 'no-profile-list-agent',
      scopeKind: 'quest',
      allowedOperations: ['project.list'],
    });
    const ungrantedResp = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ungrantedAgent.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ operationId: 'profile.list' }),
    });
    assert.equal(ungrantedResp.status, 403);
    assert.equal(((await ungrantedResp.json()) as { code?: string }).code, 'operation_not_granted');

    const task = await humanClient.createTask({
      title: '作用域测试任务',
      description: '',
      members: [{ roleId: prof.id }],
    });
    const taskScopedAgent = await humanClient.createAgentGrant({
      label: 'task-scoped-agent',
      scopeKind: 'task',
      taskId: task.id,
      allowedOperations: ['profile.list'],
    });
    const taskScopedResp = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${taskScopedAgent.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ operationId: 'profile.list' }),
    });
    assert.equal(taskScopedResp.status, 403);
    assert.equal(((await taskScopedResp.json()) as { code?: string }).code, 'scope_denied_quest_required');

    // Verify denied attempts are audited
    const audits = await humanClient.listOperationAudit({ limit: 30 });
    assert.ok(
      audits.some((a) => a.operationId === 'profile.update' && a.outcome === 'denied' && a.reasonCode === 'human_only_operation'),
    );
    assert.ok(
      audits.some((a) => a.operationId === 'profile.list' && a.outcome === 'denied' && a.reasonCode === 'operation_not_granted'),
    );
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.6.1 review regression: legacy v1 DB pins both with-session and participant-only tasks on upgrade, preserves historical name/revision on addTaskMember, survives restart, and never guesses orphaned roles', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m361-review-'));
  const dbPath = path.join(tmpDir, 'legacy-pr9.sqlite');

  try {
    // 1. Create a realistic PR #9 (user_version = 1) SQLite DB with:
    //    - task-with-session: Antigravity (acp) with an existing session, no memberProfiles
    //    - task-participant-only: Antigravity (acp) participant only, NO session, no memberProfiles
    //    - task-orphan: deleted/missing roleId participant only, no session, no memberProfiles
    {
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        PRAGMA user_version = 1;
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE roles (id TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE tasks (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE sessions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, json TEXT NOT NULL);
        CREATE TABLE messages (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, created_at INTEGER NOT NULL, json TEXT NOT NULL);
      `);
      rawDb.prepare("INSERT INTO meta (key, value) VALUES ('seq', '10')").run();
      rawDb.prepare("INSERT INTO meta (key, value) VALUES ('delivery_seq', '0')").run();

      const legacyRoles: AgentRole[] = [
        {
          id: 'role-agy-coder',
          name: 'Antigravity',
          runtimeKind: 'acp',
          command: 'agy',
          args: ['acp', '--stdio'],
          modelVendor: 'Google',
        },
        {
          id: 'role-pi-reviewer',
          name: 'Pi',
          runtimeKind: 'pi-rpc',
          command: 'pi',
          args: ['--mode', 'rpc'],
          modelVendor: 'Pi',
        },
        {
          id: 'role-codex',
          name: 'Codex',
          runtimeKind: 'codex',
          command: 'codex',
          args: ['app-server'],
          modelVendor: 'OpenAI',
        },
      ];
      for (const r of legacyRoles) {
        rawDb.prepare('INSERT INTO roles (id, json) VALUES (?, ?)').run(r.id, JSON.stringify(r));
      }

      const now = Date.now() - 20_000;
      const taskWithSession: Task = {
        id: 'task-with-session',
        code: '#601',
        tags: ['旧任务'],
        title: '有会话的旧任务',
        description: '验证改名同基座后增补成员不覆盖历史身份与版本',
        status: 'in_progress',
        cwd: tmpDir,
        participants: [
          { type: 'human', id: 'human-a', name: '你' },
          { type: 'agent_role', id: 'role-agy-coder', name: 'Antigravity', responsibility: '开发' },
        ],
        steps: [],
        artifacts: [],
        createdAt: now,
        updatedAt: now,
      };
      const taskParticipantOnly: Task = {
        id: 'task-participant-only',
        code: '#602',
        tags: ['旧任务'],
        title: '仅参与者无会话的旧任务',
        description: '验证升级后切换基座不会让 taskId 模型查询漂移',
        status: 'todo',
        cwd: tmpDir,
        participants: [
          { type: 'human', id: 'human-a', name: '你' },
          { type: 'agent_role', id: 'role-agy-coder', name: 'Antigravity', responsibility: '开发' },
        ],
        steps: [],
        artifacts: [],
        createdAt: now,
        updatedAt: now,
      };
      const taskOrphan: Task = {
        id: 'task-orphan',
        code: '#603',
        tags: ['旧任务'],
        title: '缺失角色关联的旧任务',
        description: '不得猜测基座',
        status: 'todo',
        cwd: tmpDir,
        participants: [
          { type: 'human', id: 'human-a', name: '你' },
          { type: 'agent_role', id: 'role-missing-ghost', name: '失联成员' },
        ],
        steps: [],
        artifacts: [],
        createdAt: now,
        updatedAt: now,
      };

      for (const t of [taskWithSession, taskParticipantOnly, taskOrphan]) {
        rawDb
          .prepare('INSERT INTO tasks (id, json, updated_at) VALUES (?, ?, ?)')
          .run(t.id, JSON.stringify(t), t.updatedAt);
      }
      rawDb.prepare('INSERT INTO sessions (id, task_id, json) VALUES (?, ?, ?)').run(
        'sess-601-agy',
        taskWithSession.id,
        JSON.stringify({
          id: 'sess-601-agy',
          taskId: taskWithSession.id,
          roleId: 'role-agy-coder',
          roleName: 'Antigravity',
          runtimeKind: 'acp',
          responsibility: '开发',
          status: 'idle',
          updatedAt: now,
        }),
      );
      rawDb.close();
    }

    const runtimesFactory = (starts: RecordedStart[], turns: Array<{ taskId: string; roleId: string; runtimeKind: string; prompt: string }>) => ({
      acp: makeSyntheticRuntime('acp', {
        models: [{ id: 'acp-pinned-model', displayName: 'ACP Pinned', isDefault: true }],
        starts,
        turns,
      }),
      codex: makeSyntheticRuntime('codex', {
        models: [{ id: 'codex-new-model', displayName: 'Codex New', isDefault: true }],
        starts,
        turns,
      }),
      'pi-rpc': makeSyntheticRuntime('pi-rpc', {
        models: [{ id: 'pi-model', displayName: 'Pi Model', isDefault: true }],
        starts,
        turns,
      }),
    });

    // 2. First open (v1 -> v2 upgrade)
    {
      const starts: RecordedStart[] = [];
      const turns: Array<{ taskId: string; roleId: string; runtimeKind: string; prompt: string }> = [];
      const store = new QuestStore({ dbPath });
      const daemon = await startDaemonServer({
        host: '127.0.0.1',
        port: 0,
        store,
        runtimes: runtimesFactory(starts, turns),
        probeAvailability: async (role) => ({
          roleId: role.id,
          roleName: role.name,
          runtimeKind: role.runtimeKind,
          command: role.command,
          status: 'available',
          detail: 'ok',
          checkedAt: Date.now(),
        }),
      });
      try {
        const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

        // Verify v1 -> v2 pinned both with-session and participant-only tasks, and left orphan unpinned
        const snap0 = await client.getSnapshot();
        const t601Init = snap0.tasks.find((t) => t.id === 'task-with-session')!;
        const t602Init = snap0.tasks.find((t) => t.id === 'task-participant-only')!;
        const t603Init = snap0.tasks.find((t) => t.id === 'task-orphan')!;
        assert.deepEqual(t601Init.memberProfiles, [
          { id: 'role-agy-coder', name: 'Antigravity', runtimeKind: 'acp', revision: 1 },
        ]);
        assert.deepEqual(t602Init.memberProfiles, [
          { id: 'role-agy-coder', name: 'Antigravity', runtimeKind: 'acp', revision: 1 },
        ]);
        assert.equal(t603Init.memberProfiles, undefined);

        // Before switching BaseAgent: task-participant-only model query returns acp
        const modelsBefore = await client.getRoleModels('role-agy-coder', false, 'task-participant-only');
        assert.equal(modelsBefore.runtimeKind, 'acp');
        assert.equal(modelsBefore.defaultModelId, 'acp-pinned-model');

        // Finding 1 scenario: rename Antigravity -> Renamed while keeping acp (revision = 2),
        // then addTaskMember(Pi) on task-with-session
        const renamed = await client.executeOperation<AgentProfile>({
          operationId: 'profile.update',
          targetId: 'role-agy-coder',
          params: { name: 'Renamed', runtimeKind: 'acp', expectedRevision: 1 },
          idempotencyKey: 'review-rename-1',
        });
        assert.equal(renamed.result!.revision, 2);
        assert.equal(renamed.result!.name, 'Renamed');

        const addedPi = await client.addTaskMember('task-with-session', {
          roleId: 'role-pi-reviewer',
          responsibility: '审查',
        });
        const agyIn601 = addedPi.task.memberProfiles?.find((p) => p.id === 'role-agy-coder');
        const piIn601 = addedPi.task.memberProfiles?.find((p) => p.id === 'role-pi-reviewer');
        assert.deepEqual(
          agyIn601,
          { id: 'role-agy-coder', name: 'Antigravity', runtimeKind: 'acp', revision: 1 },
          'existing member in memberProfiles must stay Antigravity revision=1 after rename + addTaskMember',
        );
        assert.deepEqual(piIn601, {
          id: 'role-pi-reviewer',
          name: 'Pi',
          runtimeKind: 'pi-rpc',
          revision: 1,
        });

        // Also verify addTaskMember fallback if an unpinned legacy task exists directly in a v2 DB after rename
        const unpinnedTask = store.createTask({
          title: '未补齐快照的历史任务',
          description: '验证 addTaskMember 回退不冒充当前名称与 revision',
          cwd: tmpDir,
          participants: [
            { type: 'human', id: 'human-a', name: '你' },
            { type: 'agent_role', id: 'role-agy-coder', name: 'Antigravity', responsibility: '开发' },
          ],
        }).task;
        store.upsertSession({
          id: 'sess-unpinned-agy',
          taskId: unpinnedTask.id,
          roleId: 'role-agy-coder',
          roleName: 'Antigravity',
          runtimeKind: 'acp',
          status: 'idle',
          updatedAt: Date.now(),
        });
        const addedToUnpinned = await client.addTaskMember(unpinnedTask.id, {
          roleId: 'role-pi-reviewer',
        });
        assert.deepEqual(
          addedToUnpinned.task.memberProfiles?.find((p) => p.id === 'role-agy-coder'),
          { id: 'role-agy-coder', name: 'Antigravity', runtimeKind: 'acp', revision: 1 },
        );

        // Finding 2 scenario: switch role-agy-coder from acp -> codex (revision = 3)
        const switched = await client.executeOperation<AgentProfile>({
          operationId: 'profile.update',
          targetId: 'role-agy-coder',
          params: { name: 'Renamed-Codex', runtimeKind: 'codex', expectedRevision: 2 },
          idempotencyKey: 'review-switch-codex',
        });
        assert.equal(switched.result!.revision, 3);
        assert.equal(switched.result!.runtimeKind, 'codex');

        // Global models now return codex, while participant-only legacy task #602 STILL returns acp!
        const modelsGlobalAfter = await client.getRoleModels('role-agy-coder');
        assert.equal(modelsGlobalAfter.runtimeKind, 'codex');
        assert.equal(modelsGlobalAfter.defaultModelId, 'codex-new-model');

        const models602After = await client.getRoleModels('role-agy-coder', false, 'task-participant-only');
        assert.equal(models602After.runtimeKind, 'acp');
        assert.equal(models602After.defaultModelId, 'acp-pinned-model');

        // Orphaned task #603 still refuses to guess
        await assert.rejects(
          () => client.getRoleModels('role-missing-ghost', false, 'task-orphan'),
          /404|role_not_found/,
        );
        await assert.rejects(
          () =>
            client.sendMessage('task-orphan', {
              content: 'ping ghost',
              targetRoleIds: ['role-missing-ghost'],
            }),
          /member_profile_missing/,
        );
      } finally {
        await daemon.close();
        store.close();
      }
    }

    // 3. Restart on already-v2 DB: existing snapshots must NOT be overwritten or re-migrated
    {
      const starts: RecordedStart[] = [];
      const turns: Array<{ taskId: string; roleId: string; runtimeKind: string; prompt: string }> = [];
      const store = new QuestStore({ dbPath });
      const daemon = await startDaemonServer({
        host: '127.0.0.1',
        port: 0,
        store,
        runtimes: runtimesFactory(starts, turns),
        probeAvailability: async (role) => ({
          roleId: role.id,
          roleName: role.name,
          runtimeKind: role.runtimeKind,
          command: role.command,
          status: 'available',
          detail: 'ok',
          checkedAt: Date.now(),
        }),
      });
      try {
        const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
        const snap = await client.getSnapshot();
        const t601 = snap.tasks.find((t) => t.id === 'task-with-session')!;
        const t602 = snap.tasks.find((t) => t.id === 'task-participant-only')!;
        const t603 = snap.tasks.find((t) => t.id === 'task-orphan')!;

        assert.deepEqual(t601.memberProfiles?.find((p) => p.id === 'role-agy-coder'), {
          id: 'role-agy-coder',
          name: 'Antigravity',
          runtimeKind: 'acp',
          revision: 1,
        });
        assert.deepEqual(t602.memberProfiles, [
          { id: 'role-agy-coder', name: 'Antigravity', runtimeKind: 'acp', revision: 1 },
        ]);
        assert.equal(t603.memberProfiles, undefined);

        // Model query on #602 after restart still returns acp
        const models602Restart = await client.getRoleModels('role-agy-coder', false, 'task-participant-only');
        assert.equal(models602Restart.runtimeKind, 'acp');
        assert.equal(models602Restart.defaultModelId, 'acp-pinned-model');
      } finally {
        await daemon.close();
        store.close();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.6.1 review regression 2: switching runtimeKind transactionally clears stale AgentGroup model/effort while preserving rename, responsibility, conflicting members, existing tasks, and restart persistence', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m361-group-model-'));
  const dbPath = path.join(tmpDir, 'group-model.sqlite');

  try {
    let coderId = '';
    let soloGroupId = '';
    let conflictGroupId = '';
    let existingTaskId = '';

    // 1. First run: create profile + groups + existing task, test pure rename, then switch runtimeKind
    {
      const store = new QuestStore({ dbPath });
      const daemon = await startDaemonServer({
        host: '127.0.0.1',
        port: 0,
        store,
        probeAvailability: async (role) => ({
          roleId: role.id,
          roleName: role.name,
          runtimeKind: role.runtimeKind,
          command: role.command,
          status: 'available',
          detail: 'ok',
          checkedAt: Date.now(),
        }),
      });
      const wsEvents: QuestEvent[] = [];
      const client = new QuestClient({
        baseUrl: daemon.baseUrl,
        wsUrl: daemon.wsUrl,
        token: daemon.token,
        WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket,
      });
      client.onEvent((ev) => wsEvents.push(ev));

      try {
        client.connect();
        await waitFor(async () => (client.getConnectionState() === 'connected' ? true : undefined));

        const coderV1 = (
          await client.executeOperation<AgentProfile>({
            operationId: 'profile.create',
            params: { name: 'CoderFirst', runtimeKind: 'acp' },
            idempotencyKey: 'create-coder-first',
          })
        ).result!;
        coderId = coderV1.id;

        const soloGroup = await client.createAgentGroup({
          name: 'SoloQA',
          members: [
            {
              roleId: coderId,
              model: 'acp-only',
              reasoningEffort: 'high',
              responsibility: '质检',
            },
          ],
        });
        soloGroupId = soloGroup.id;

        const conflictGroup = await client.createAgentGroup({
          name: 'PairQA',
          members: [
            {
              roleId: coderId,
              model: 'acp-only',
              reasoningEffort: 'medium',
              responsibility: '开发',
            },
            {
              roleId: 'role-codex',
              model: 'codex-pinned',
              reasoningEffort: 'low',
              responsibility: '审查',
            },
          ],
        });
        conflictGroupId = conflictGroup.id;

        // Create an existing task BEFORE switch -> keeps acp + acp-only + high
        const existingTask = await client.createTask({
          title: '切换前既有任务',
          description: '验证已有任务保留旧模型与档位',
          agentGroupId: soloGroupId,
        });
        existingTaskId = existingTask.id;
        const beforeSnap = await client.getSnapshot();
        const existingSessBefore = beforeSnap.sessions.find(
          (s) => s.taskId === existingTaskId && s.roleId === coderId,
        )!;
        assert.equal(existingSessBefore.runtimeKind, 'acp');
        assert.equal(existingSessBefore.model, 'acp-only');
        assert.equal(existingSessBefore.reasoningEffort, 'high');

        // Pure rename (same runtimeKind = acp) MUST preserve model & reasoningEffort in presets!
        const renamed = (
          await client.executeOperation<AgentProfile>({
            operationId: 'profile.update',
            targetId: coderId,
            params: { name: 'CoderRenamed', runtimeKind: 'acp', expectedRevision: 1 },
            idempotencyKey: 'rename-only-coder',
          })
        ).result!;
        assert.equal(renamed.revision, 2);

        const groupsAfterRename = await client.listAgentGroups();
        const soloAfterRename = groupsAfterRename.find((g) => g.id === soloGroupId)!;
        assert.deepEqual(soloAfterRename.members, [
          {
            roleId: coderId,
            model: 'acp-only',
            reasoningEffort: 'high',
            responsibility: '质检',
          },
        ]);

        // Switch runtimeKind: acp -> codex (revision = 3)
        wsEvents.length = 0;
        const switched = (
          await client.executeOperation<AgentProfile>({
            operationId: 'profile.update',
            targetId: coderId,
            params: { name: 'CoderCodex', runtimeKind: 'codex', expectedRevision: 2 },
            idempotencyKey: 'switch-coder-codex',
          })
        ).result!;
        assert.equal(switched.revision, 3);
        assert.equal(switched.runtimeKind, 'codex');

        // Verify WS broadcast of agent_group.upserted for affected presets
        await waitFor(async () =>
          wsEvents.find((ev) => ev.type === 'agent_group.upserted' && ev.group.id === soloGroupId),
        );
        await waitFor(async () =>
          wsEvents.find((ev) => ev.type === 'agent_group.upserted' && ev.group.id === conflictGroupId),
        );

        const groupsAfterSwitch = await client.listAgentGroups();
        const soloAfterSwitch = groupsAfterSwitch.find((g) => g.id === soloGroupId)!;
        assert.deepEqual(soloAfterSwitch.members, [
          { roleId: coderId, responsibility: '质检' },
        ]);

        // Conflicting group preserves both members (does NOT silently delete) and preserves other member's model/effort
        const conflictAfterSwitch = groupsAfterSwitch.find((g) => g.id === conflictGroupId)!;
        assert.deepEqual(conflictAfterSwitch.members, [
          { roleId: coderId, responsibility: '开发' },
          {
            roleId: 'role-codex',
            model: 'codex-pinned',
            reasoningEffort: 'low',
            responsibility: '审查',
          },
        ]);
        await assert.rejects(
          () =>
            client.createTask({
              title: '冲突组应拒绝',
              description: '',
              agentGroupId: conflictGroupId,
            }),
          /duplicate_base_agent/,
        );

        // New task created from SoloQA uses codex WITHOUT stale acp-only / high
        const newTask = await client.createTask({
          title: '切换后新建任务',
          description: '',
          agentGroupId: soloGroupId,
        });
        // Spawned downstream task from SoloQA also uses codex WITHOUT stale acp-only / high
        const spawned = await client.spawnDownstreamTask(existingTaskId, {
          title: '切换后派生任务',
          agentGroupId: soloGroupId,
        });

        const afterSnap = await client.getSnapshot();
        const newSess = afterSnap.sessions.find((s) => s.taskId === newTask.id && s.roleId === coderId)!;
        assert.equal(newSess.runtimeKind, 'codex');
        assert.equal(newSess.model, undefined);
        assert.equal(newSess.reasoningEffort, undefined);
        assert.equal(newSess.responsibility, '质检');

        const spawnedSess = afterSnap.sessions.find(
          (s) => s.taskId === spawned.task.id && s.roleId === coderId,
        )!;
        assert.equal(spawnedSess.runtimeKind, 'codex');
        assert.equal(spawnedSess.model, undefined);
        assert.equal(spawnedSess.reasoningEffort, undefined);
        assert.equal(spawnedSess.responsibility, '质检');

        // Existing task created BEFORE switch remains completely unchanged!
        const existingSessAfter = afterSnap.sessions.find(
          (s) => s.taskId === existingTaskId && s.roleId === coderId,
        )!;
        assert.equal(existingSessAfter.runtimeKind, 'acp');
        assert.equal(existingSessAfter.model, 'acp-only');
        assert.equal(existingSessAfter.reasoningEffort, 'high');
        assert.equal(existingSessAfter.responsibility, '质检');
      } finally {
        client.disconnect();
        await daemon.close();
        store.close();
      }
    }

    // 2. Restart Daemon: verify persisted preset cleanup & existing task preservation
    {
      const store = new QuestStore({ dbPath });
      const daemon = await startDaemonServer({
        host: '127.0.0.1',
        port: 0,
        store,
        probeAvailability: async (role) => ({
          roleId: role.id,
          roleName: role.name,
          runtimeKind: role.runtimeKind,
          command: role.command,
          status: 'available',
          detail: 'ok',
          checkedAt: Date.now(),
        }),
      });
      try {
        const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
        const snap = await client.getSnapshot();
        const solo = snap.agentGroups.find((g) => g.id === soloGroupId)!;
        assert.deepEqual(solo.members, [{ roleId: coderId, responsibility: '质检' }]);

        const conflict = snap.agentGroups.find((g) => g.id === conflictGroupId)!;
        assert.equal(conflict.members.length, 2);
        assert.equal(conflict.members[0].model, undefined);
        assert.equal(conflict.members[1].model, 'codex-pinned');

        const existingSess = snap.sessions.find(
          (s) => s.taskId === existingTaskId && s.roleId === coderId,
        )!;
        assert.equal(existingSess.runtimeKind, 'acp');
        assert.equal(existingSess.model, 'acp-only');
        assert.equal(existingSess.reasoningEffort, 'high');
      } finally {
        await daemon.close();
        store.close();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
