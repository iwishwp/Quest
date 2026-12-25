import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { QuestClient } from '@quest/client';
import type { AgentRole, Task } from '@quest/protocol';
import { AcpAgentRuntime } from '../runtime/acp.js';
import { CodexRuntime } from '../runtime/codex.js';
import { PiRpcAgentRuntime } from '../runtime/pi-rpc.js';
import type {
  AgentCallbacks,
  AgentChannelToolContext,
  AgentRuntime,
  LiveAgentHandle,
} from '../runtime/types.js';
import { startTestDaemonServer as startDaemonServer } from '../test-helpers.js';
import { QuestStore } from '../store.js';

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

function createScriptedRuntime(
  kind: AgentRole['runtimeKind'],
  onTurn: (ctx: {
    task: Task;
    role: AgentRole;
    prompt: string;
    channelTools?: AgentChannelToolContext;
    callbacks: AgentCallbacks;
  }) => Promise<string>,
  channelToolsMode: 'mcp' | 'controlled_adapter' | 'none' = 'controlled_adapter',
): AgentRuntime {
  return {
    kind,
    async start(task, role, callbacks, _threadId, _modelConfig, channelTools): Promise<LiveAgentHandle> {
      callbacks.onStatus('idle', `${role.name} 就绪`);
      return {
        channelToolsMode,
        async sendTurn(prompt: string): Promise<string> {
          callbacks.onStatus('working', `${role.name} 执行中`);
          try {
            const reply = await onTurn({ task, role, prompt, channelTools, callbacks });
            callbacks.onStatus('idle');
            return reply;
          } catch (err) {
            callbacks.onStatus('error', err instanceof Error ? err.message : String(err));
            throw err;
          }
        },
        stop(): void {
          callbacks.onStatus('done');
        },
      };
    },
  };
}

test('M3.3: member authorization, cross-task isolation, on-demand read without wake, and error redaction', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const receivedByRole: Record<string, string[]> = { 'role-codex': [], 'role-agy-coder': [] };

  const runtimeFactory = (kind: AgentRole['runtimeKind']) =>
    createScriptedRuntime(kind, async ({ role, prompt }) => {
      receivedByRole[role.id] = receivedByRole[role.id] ?? [];
      receivedByRole[role.id].push(prompt);
      return `ack:${role.id}`;
    });

  const daemon = await startDaemonServer({
    port: 0,
    store,
    runtimes: {
      codex: runtimeFactory('codex'),
      acp: runtimeFactory('acp'),
    },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const taskA = await client.createTask({
      title: 'Task A 权限隔离',
      description: '验证按需读取与跨任务隔离',
      members: [
        { roleId: 'role-codex', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
      ],
    });
    const taskB = await client.createTask({
      title: 'Task B 机密任务',
      description: '不应被 Task A 读取',
      members: [{ roleId: 'role-codex', responsibility: '开发' }],
    });

    // Record-only notes in Task A and Task B
    const noteA = await client.sendMessage(taskA.id, {
      content: 'Task A 备注：需求确认完成_MARKER_A',
      targetRoleIds: [],
    });
    const noteB = await client.sendMessage(taskB.id, {
      content: 'Task B 机密备注_SECRET_B',
      targetRoleIds: [],
    });

    // Issue scoped tool context for Codex in Task A
    const codexToolsA = daemon.issueAgentToolContext(taskA.id, 'role-codex');

    // 1. Pairing token CANNOT call /api/agent-tools/*
    const pairingOnToolRes = await fetch(`${daemon.baseUrl}/api/agent-tools/context`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    assert.equal(pairingOnToolRes.status, 401);

    // 2. Scoped tool token CANNOT call human /api/snapshot or /api/tasks
    const toolOnHumanRes = await fetch(`${daemon.baseUrl}/api/snapshot`, {
      headers: { Authorization: `Bearer ${codexToolsA.toolToken}` },
    });
    assert.equal(toolOnHumanRes.status, 401);

    // 3. On-demand read returns Task A note, never Task B note, and NEVER wakes any member
    const readA = await codexToolsA.adapter.readMessages({ query: 'MARKER_A' });
    assert.equal(readA.taskId, taskA.id);
    assert.equal(readA.messages.length, 1);
    assert.equal(readA.messages[0].id, noteA.id);

    const readCrossById = await codexToolsA.adapter.readMessages({ messageIds: [noteB.id] });
    assert.equal(readCrossById.messages.length, 0, 'cross-task messageId must never be readable');

    const readCrossByQuery = await codexToolsA.adapter.readMessages({ query: 'SECRET_B' });
    assert.equal(readCrossByQuery.messages.length, 0);

    // Reading never wakes any agent
    assert.equal(receivedByRole['role-codex'].length, 0);
    assert.equal(receivedByRole['role-agy-coder'].length, 0);

    // 4. Rejects self-targeting, non-member targets, and cross-task quotes (with redacted errors)
    await assert.rejects(
      () =>
        codexToolsA.adapter.sendMessage({
          content: '自我点名测试',
          targetRoleIds: ['role-codex'],
          idempotencyKey: 'self-1',
        }),
      (err: Error) => {
        assert.match(err.message, /cannot_target_self/);
        assert.ok(!err.message.includes(codexToolsA.toolToken));
        return true;
      },
    );

    await assert.rejects(
      () =>
        codexToolsA.adapter.sendMessage({
          content: '跨任务引用测试',
          targetRoleIds: ['role-agy-coder'],
          quoteMessageIds: [noteB.id],
          idempotencyKey: 'cross-quote-1',
        }),
      /invalid_quote_message/,
    );

    await assert.rejects(
      () =>
        codexToolsA.adapter.sendMessage({
          content: '非成员目标测试',
          targetRoleIds: ['role-pi-reviewer'],
          idempotencyKey: 'non-member-1',
        }),
      /role_not_in_task/,
    );

    // 5. Revoking token immediately blocks tool calls
    daemon.revokeAgentToolToken(taskA.id, 'role-codex');
    await assert.rejects(() => codexToolsA.adapter.getTaskContext(), /unauthorized_tool_token/);
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.3: actual step owner resolution per task (independent of AgentGroup edits) and unassigned human prompt', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const daemon = await startDaemonServer({ port: 0, store });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const groups = await client.listAgentGroups();
    const devReviewGroup = groups.find((g) => g.id === 'group-dev-review');
    assert.ok(devReviewGroup, 'default dev-review group should exist');

    // Create two tasks from the same AgentGroup
    const task1 = await client.createTask({
      title: 'Task 1 审查由 Codex 负责',
      description: '测试实际步骤负责人',
      agentGroupId: devReviewGroup.id,
    });
    const task2 = await client.createTask({
      title: 'Task 2 审查由 Antigravity 负责',
      description: '测试实际步骤负责人与无负责人提示',
      agentGroupId: devReviewGroup.id,
    });

    await client.updateTaskSteps(task1.id, {
      steps: [
        { title: '实现功能', status: 'in_progress', ownerRoleId: 'role-agy-coder' },
        { title: '独立审查', status: 'pending', ownerRoleId: 'role-codex' },
      ],
    });

    await client.updateTaskSteps(task2.id, {
      steps: [
        { title: '实现功能', status: 'in_progress', ownerRoleId: 'role-codex' },
        { title: '独立审查', status: 'pending', ownerRoleId: 'role-agy-coder' },
        { title: '发布验收', status: 'pending', ownerRoleId: null },
      ],
    });

    // Mutate the original AgentGroup after task creation
    await client.updateAgentGroup(devReviewGroup.id, {
      members: [{ roleId: 'role-pi-reviewer', responsibility: '演示' }],
    });

    const toolsTask1 = daemon.issueAgentToolContext(task1.id, 'role-agy-coder');
    const toolsTask2 = daemon.issueAgentToolContext(task2.id, 'role-codex');

    const reviewStep1 = await toolsTask1.adapter.getStepOwners({ query: '独立审查' });
    assert.equal(reviewStep1.steps.length, 1);
    assert.equal(reviewStep1.steps[0].owner?.roleId, 'role-codex');
    assert.equal(reviewStep1.steps[0].needsHumanHandling, false);

    const reviewStep2 = await toolsTask2.adapter.getStepOwners({ query: '独立审查' });
    assert.equal(reviewStep2.steps.length, 1);
    assert.equal(reviewStep2.steps[0].owner?.roleId, 'role-agy-coder');
    assert.equal(reviewStep2.steps[0].needsHumanHandling, false);

    // Unassigned step prompts manual human handling
    const unassignedStep = await toolsTask2.adapter.getStepOwners({ query: '发布验收' });
    assert.equal(unassignedStep.steps.length, 1);
    assert.equal(unassignedStep.steps[0].owner, null);
    assert.equal(unassignedStep.steps[0].needsHumanHandling, true);
    assert.match(unassignedStep.steps[0].guidance ?? '', /人工处理/);
    assert.equal(unassignedStep.hasUnassigned, true);
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.3: real local MCP stdio server executes all 4 channel tools and redacts errors', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const daemon = await startDaemonServer({ port: 0, store });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const task = await client.createTask({
      title: 'MCP Stdio 实测任务',
      description: '验证本地 MCP 工具协议',
      members: [
        { roleId: 'role-codex', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
      ],
    });
    await client.updateTaskSteps(task.id, {
      steps: [
        { title: '代码审查', status: 'pending', ownerRoleId: 'role-agy-coder' },
      ],
    });
    const note = await client.sendMessage(task.id, {
      content: 'MCP_NOTE_VISIBLE_123',
      targetRoleIds: [],
    });

    const ctx = daemon.issueAgentToolContext(task.id, 'role-codex');
    const child = spawn(ctx.mcpServer.command, ctx.mcpServer.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...ctx.mcpServer.env },
    });

    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map<number, (val: Record<string, unknown>) => void>();
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed) as { id?: number } & Record<string, unknown>;
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const resolve = pending.get(msg.id)!;
        pending.delete(msg.id);
        resolve(msg);
      }
    });

    let reqId = 1;
    const rpc = (method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = reqId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP RPC timeout for ${method}`));
        }, 5000);
        pending.set(id, (resp) => {
          clearTimeout(timer);
          resolve(resp);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
      });

    try {
      const initRes = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
      assert.equal((initRes.result as { serverInfo?: { name?: string } })?.serverInfo?.name, 'quest-channel');

      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      const listRes = await rpc('tools/list');
      const tools = (listRes.result as { tools: Array<{ name: string }> }).tools;
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        [
          'quest_get_step_owners',
          'quest_get_task_context',
          'quest_read_messages',
          'quest_send_message',
          'quest_update_task_status',
        ],
      );

      const stepsRes = await rpc('tools/call', {
        name: 'quest_get_step_owners',
        arguments: { query: '审查' },
      });
      const stepsPayload = (stepsRes.result as { structuredContent: { steps: Array<{ owner: { roleId: string } }> } })
        .structuredContent;
      assert.equal(stepsPayload.steps[0].owner.roleId, 'role-agy-coder');

      const readRes = await rpc('tools/call', {
        name: 'quest_read_messages',
        arguments: { query: 'MCP_NOTE_VISIBLE_123' },
      });
      const readPayload = (readRes.result as { structuredContent: { messages: Array<{ id: string }> } })
        .structuredContent;
      assert.equal(readPayload.messages[0].id, note.id);

      // Default auto-handoff is OFF -> quest_send_message records without waking
      const sendRes = await rpc('tools/call', {
        name: 'quest_send_message',
        arguments: {
          content: '请审查提交 abc1234',
          targetRoleIds: ['role-agy-coder'],
          quoteMessageIds: [note.id],
          idempotencyKey: 'mcp-handoff-1',
        },
      });
      const sendPayload = (sendRes.result as {
        isError: boolean;
        structuredContent: { autoWakeTriggered: boolean; reason: string; deliveries: Array<{ status: string }> };
      }).structuredContent;
      assert.equal(sendPayload.autoWakeTriggered, false);
      assert.equal(sendPayload.reason, 'auto_handoff_disabled');
      assert.equal(sendPayload.deliveries[0].status, 'recorded');

      // Error case returns isError: true without leaking tool token
      const errRes = await rpc('tools/call', {
        name: 'quest_send_message',
        arguments: {
          content: '自我交接错误',
          targetRoleIds: ['role-codex'],
          idempotencyKey: 'mcp-err-1',
        },
      });
      const errResult = errRes.result as { isError: boolean; content: Array<{ text: string }> };
      assert.equal(errResult.isError, true);
      assert.match(errResult.content[0].text, /cannot_target_self/);
      assert.ok(!errResult.content[0].text.includes(ctx.toolToken));
    } finally {
      rl.close();
      child.kill('SIGTERM');
    }
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.3: auto-handoff default OFF -> manual trigger, ON with quota/pause, idempotent retry, serial queue, and quote no-retrigger', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const executionLog: string[] = [];
  let activeCount = 0;
  let maxConcurrent = 0;

  const runtimeFactory = (kind: AgentRole['runtimeKind']) =>
    createScriptedRuntime(kind, async ({ role, prompt, channelTools }) => {
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      executionLog.push(`start:${role.id}`);
      try {
        if (role.id === 'role-codex' && prompt.includes('TRIGGER_HANDOFF_IN_TURN')) {
          assert.ok(channelTools, 'runtime should receive channelTools');
          // Agent triggers handoff while its own turn is still running -> must queue serially, never overlap
          const res = await channelTools.adapter.sendMessage({
            content: '请 Antigravity 审查提交 deadbeef',
            targetRoleIds: ['role-agy-coder'],
            idempotencyKey: 'handoff-in-turn-1',
          });
          assert.equal(res.autoWakeTriggered, true);
          assert.equal(res.deliveries[0].status, 'queued');

          // Retrying with the exact same idempotencyKey must deduplicate without double wake or quota loss
          const retryRes = await channelTools.adapter.sendMessage({
            content: '请 Antigravity 审查提交 deadbeef',
            targetRoleIds: ['role-agy-coder'],
            idempotencyKey: 'handoff-in-turn-1',
          });
          assert.equal(retryRes.deduplicated, true);
          assert.equal(retryRes.messageId, res.messageId);

          // Same idempotencyKey with different content -> 409 conflict
          await assert.rejects(
            () =>
              channelTools.adapter.sendMessage({
                content: '篡改后的交接内容',
                targetRoleIds: ['role-agy-coder'],
                idempotencyKey: 'handoff-in-turn-1',
              }),
            /idempotency_conflict/,
          );

          await new Promise((r) => setTimeout(r, 40));
          return 'Codex 已发出审查交接';
        }
        await new Promise((r) => setTimeout(r, 20));
        return `${role.name} 已完成响应`;
      } finally {
        executionLog.push(`end:${role.id}`);
        activeCount -= 1;
      }
    });

  const daemon = await startDaemonServer({
    port: 0,
    store,
    runtimes: {
      codex: runtimeFactory('codex'),
      acp: runtimeFactory('acp'),
    },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const task = await client.createTask({
      title: 'M3.3 自主交接完整流程',
      description: '验证开关、额度、暂停、串行与引用不重复触发',
      members: [
        { roleId: 'role-codex', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
      ],
    });

    // Default collaboration config is OFF
    assert.equal(task.collaboration?.autoHandoffEnabled, false);
    assert.equal(task.collaboration?.autoHandoffCount, 0);
    assert.equal(task.collaboration?.paused, false);

    // 1. Auto-handoff OFF: agent handoff is recorded, NOT woken; human can manually trigger it
    const codexTools = daemon.issueAgentToolContext(task.id, 'role-codex');
    const offRes = await codexTools.adapter.sendMessage({
      content: '默认关闭时的交接消息',
      targetRoleIds: ['role-agy-coder'],
      idempotencyKey: 'off-handoff-1',
    });
    assert.equal(offRes.autoWakeTriggered, false);
    assert.equal(offRes.reason, 'auto_handoff_disabled');
    assert.equal(offRes.deliveries[0].status, 'recorded');
    assert.equal(executionLog.length, 0);

    // Human triggers the recorded delivery manually
    await client.reconcileDelivery(task.id, offRes.deliveries[0].id, { action: 'trigger' });
    await waitFor(() => executionLog.includes('end:role-agy-coder'));
    assert.deepEqual(executionLog, ['start:role-agy-coder', 'end:role-agy-coder']);

    // 2. Enable auto-handoff with maxAutoHandoffs = 1
    const enabledTask = await client.updateTaskCollaboration(task.id, {
      autoHandoffEnabled: true,
      maxAutoHandoffs: 1,
    });
    assert.equal(enabledTask.collaboration?.autoHandoffEnabled, true);
    assert.equal(enabledTask.collaboration?.maxAutoHandoffs, 1);

    // 3. Wake Codex, which sends handoff during its turn -> queues Antigravity strictly serially after Codex finishes
    executionLog.length = 0;
    await client.sendMessage(task.id, {
      content: 'TRIGGER_HANDOFF_IN_TURN',
      targetRoleIds: ['role-codex'],
    });

    await waitFor(() => executionLog.length >= 4);
    assert.deepEqual(executionLog, [
      'start:role-codex',
      'end:role-codex',
      'start:role-agy-coder',
      'end:role-agy-coder',
    ]);
    assert.equal(maxConcurrent, 1, 'M3.3 must preserve strict serial execution without parallel writes');

    // Quota 1/1 reached -> task is automatically paused
    const snapAfterQuota = await client.getSnapshot();
    const updatedTask = snapAfterQuota.tasks.find((t) => t.id === task.id)!;
    assert.equal(updatedTask.collaboration?.autoHandoffCount, 1);
    assert.equal(updatedTask.collaboration?.paused, true);

    // 4. Subsequent handoff while quota reached / paused is recorded without waking
    // Note: old codexTools token from before Codex handle started was revoked on handle creation (M2)
    await assert.rejects(() => codexTools.adapter.getTaskContext(), /unauthorized_tool_token/);
    const freshCodexTools = daemon.issueAgentToolContext(task.id, 'role-codex');
    const blockedRes = await freshCodexTools.adapter.sendMessage({
      content: '超额后的交接消息',
      targetRoleIds: ['role-agy-coder'],
      idempotencyKey: 'over-quota-1',
    });
    assert.equal(blockedRes.autoWakeTriggered, false);
    assert.equal(blockedRes.deliveries[0].status, 'recorded');
    assert.equal(executionLog.length, 4);

    // Trying to unpause without raising quota or resetting count -> 409
    await assert.rejects(
      () => client.updateTaskCollaboration(task.id, { paused: false }),
      /quota_exhausted/,
    );

    // 5. Quoting the handoff message in a record-only note does NOT re-trigger delivery
    const handoffMsg = snapAfterQuota.messagesByTask[task.id].find(
      (m) => m.content === '请 Antigravity 审查提交 deadbeef',
    );
    assert.ok(handoffMsg);
    await client.sendMessage(task.id, {
      content: '引用一下刚才的交接消息作为备注',
      targetRoleIds: [],
      quoteMessageIds: [handoffMsg.id],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(executionLog.length, 4, 'quoting a handoff message must never re-trigger delivery');

    // 6. Raising maxAutoHandoffs auto-clears quota pause, and user manual pause blocks auto-wake
    const raisedTask = await client.updateTaskCollaboration(task.id, { maxAutoHandoffs: 3 });
    assert.equal(raisedTask.collaboration?.paused, false);

    const userPausedTask = await client.updateTaskCollaboration(task.id, { paused: true });
    assert.equal(userPausedTask.collaboration?.paused, true);

    const pausedRes = await freshCodexTools.adapter.sendMessage({
      content: '用户手动暂停时的交接',
      targetRoleIds: ['role-agy-coder'],
      idempotencyKey: 'user-paused-1',
    });
    assert.equal(pausedRes.autoWakeTriggered, false);
    assert.equal(pausedRes.reason, 'auto_handoff_paused');
    assert.equal(pausedRes.deliveries[0].status, 'recorded');
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.3 review B1 & M2: real CodexRuntime registers MCP on thread/start & thread/resume without leaking token to child env', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest m33 codex '));
  const fakeCodexPath = path.join(tmpDir, 'fake-codex-mcp.mjs');
  fs.writeFileSync(
    fakeCodexPath,
    `
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let threadId = '';
let mcpSpec = null;

function callMcp(spec, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...spec.env },
    });
    const outRl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += String(c); });
    outRl.on('line', (line) => {
      const t = line.trim();
      if (!t) return;
      const msg = JSON.parse(t);
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const fn = pending.get(msg.id);
        pending.delete(msg.id);
        fn(msg);
      }
    });
    let seq = 1;
    const rpc = (method, params) => new Promise((res, rej) => {
      const id = seq++;
      const timer = setTimeout(() => rej(new Error('MCP timeout ' + method + ' stderr=' + stderr)), 5000);
      pending.set(id, (m) => { clearTimeout(timer); res(m); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\\n');
    });
    (async () => {
      try {
        await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
        const results = [];
        for (const c of calls) {
          results.push(await rpc('tools/call', c));
        }
        resolve(results);
      } catch (err) {
        reject(err);
      } finally {
        outRl.close();
        child.kill('SIGTERM');
      }
    })();
  });
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    if (process.env.QUEST_TOOL_TOKEN || process.env.QUEST_DAEMON_URL) {
      send({ id: msg.id, error: { message: 'LEAKED_TOOL_TOKEN_IN_PROCESS_ENV' } });
      return;
    }
    mcpSpec = msg.params?.config?.mcp_servers?.quest_channel ?? null;
    if (!mcpSpec || !mcpSpec.command || !Array.isArray(mcpSpec.args) || !mcpSpec.env?.QUEST_TOOL_TOKEN) {
      send({ id: msg.id, error: { message: 'MISSING_MCP_CONFIG_ON_' + msg.method } });
      return;
    }
    threadId = msg.params?.threadId || 'thr-m33-1';
    send({ id: msg.id, result: { thread: { id: threadId } } });
    return;
  }
  if (msg.method === 'turn/start') {
    const turnId = 'turn-' + Date.now();
    const promptText = msg.params?.input?.[0]?.text ?? '';
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    (async () => {
      try {
        if (promptText.includes(mcpSpec.env.QUEST_TOOL_TOKEN)) {
          throw new Error('TOKEN_LEAKED_IN_PROMPT');
        }
        const [stepsRes, sendRes] = await callMcp(mcpSpec, [
          { name: 'quest_get_step_owners', arguments: { query: '独立审查' } },
          {
            name: 'quest_send_message',
            arguments: {
              content: 'Codex 通过真实 MCP 交接审查',
              targetRoleIds: ['role-agy-coder'],
              idempotencyKey: 'codex-wire-' + (promptText.includes('RESUME_CHECK') ? '2' : '1'),
            },
          },
        ]);
        const ownerId = stepsRes.result?.structuredContent?.steps?.[0]?.owner?.roleId ?? 'none';
        const triggered = sendRes.result?.structuredContent?.autoWakeTriggered ?? false;
        const reply = 'codex_mcp_ok owner=' + ownerId + ' triggered=' + triggered;
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: reply } });
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      } catch (err) {
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: { message: String(err) } } } });
      }
    })();
  }
});
`,
    'utf8',
  );

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  store.upsertRole({
    id: 'role-codex',
    name: 'Codex',
    runtimeKind: 'codex',
    command: process.execPath,
    args: [fakeCodexPath],
    modelVendor: 'OpenAI',
  });

  const agyPrompts: string[] = [];
  const daemon = await startDaemonServer({
    port: 0,
    store,
    runtimes: {
      codex: new CodexRuntime(),
      acp: createScriptedRuntime(
        'acp',
        async ({ prompt }) => {
          agyPrompts.push(prompt);
          return 'Antigravity 收到真实 Codex MCP 交接';
        },
        'none',
      ),
    },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const task = await client.createTask({
      title: 'Codex 真实 MCP 验收',
      description: '外部目录含空格且无 node_modules',
      cwd: tmpDir,
      members: [
        { roleId: 'role-codex', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
      ],
    });
    await client.updateTaskSteps(task.id, {
      steps: [{ title: '独立审查', status: 'pending', ownerRoleId: 'role-agy-coder' }],
    });
    await client.updateTaskCollaboration(task.id, { autoHandoffEnabled: true, maxAutoHandoffs: 5 });

    // 1. thread/start path
    await client.sendMessage(task.id, { content: '开始开发并交接', targetRoleIds: ['role-codex'] });
    await waitFor(() => agyPrompts.length >= 1, 6000);
    const msgs1 = store.getTaskMessages(task.id);
    assert.ok(msgs1.some((m) => m.content.includes('codex_mcp_ok owner=role-agy-coder triggered=true')));

    // Verify honest prompt: scripted runtime has channelToolsMode='none', so prompt does NOT claim tools are available
    assert.ok(agyPrompts[0].includes('当前运行时未接入 Quest 频道工具'));

    // 2. Restart daemon to force thread/resume path with a fresh MCP config
    await daemon.close();
    const daemon2 = await startDaemonServer({
      port: 0,
      store,
      runtimes: {
        codex: new CodexRuntime(),
        acp: createScriptedRuntime('acp', async ({ prompt }) => {
          agyPrompts.push(prompt);
          return 'Antigravity 收到恢复后 Codex MCP 交接';
        }),
      },
    });
    try {
      const client2 = new QuestClient({ baseUrl: daemon2.baseUrl, token: daemon2.token });
      await client2.sendMessage(task.id, { content: 'RESUME_CHECK', targetRoleIds: ['role-codex'] });
      await waitFor(() => agyPrompts.length >= 2, 6000);
      const msgs2 = store.getTaskMessages(task.id);
      assert.ok(
        msgs2.filter((m) => m.content.includes('codex_mcp_ok owner=role-agy-coder triggered=true')).length >= 2,
        'thread/resume must also register MCP server and succeed',
      );
    } finally {
      await daemon2.close();
    }
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.3 review B1 & M2: real PiRpcAgentRuntime invokes controlled adapter over RPC stdio without leaking token to env', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest m33 pi '));
  const fakePiPath = path.join(tmpDir, 'fake-pi-rpc.mjs');
  fs.writeFileSync(
    fakePiPath,
    `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let pending = new Map();

rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.type === 'get_commands') {
    send({
      id: msg.id,
      type: 'response',
      command: 'get_commands',
      success: true,
      data: { commands: [{ name: 'quest_channel_tools', source: 'extension' }] },
    });
    return;
  }
  if (msg.type === 'quest_tool_result' && pending.has(msg.id)) {
    const fn = pending.get(msg.id);
    pending.delete(msg.id);
    fn(msg);
    return;
  }
  if (msg.type === 'prompt') {
    if (process.env.QUEST_TOOL_TOKEN || process.env.QUEST_DAEMON_URL) {
      send({ type: 'error', error: 'LEAKED_TOKEN_IN_PI_ENV' });
      return;
    }
    const callTool = (id, tool, args) => new Promise((resolve) => {
      pending.set(id, resolve);
      send({ type: 'quest_tool_call', id, tool, arguments: args });
    });
    (async () => {
      const stepsRes = await callTool(1, 'quest_get_step_owners', { query: '独立审查' });
      const ownerId = stepsRes.result?.steps?.[0]?.owner?.roleId ?? 'none';
      const sendRes = await callTool(2, 'quest_send_message', {
        content: 'Pi 通过受控适配器发送交接',
        targetRoleIds: [ownerId],
        idempotencyKey: 'pi-wire-1',
      });
      send({
        type: 'text_delta',
        delta: 'pi_adapter_ok owner=' + ownerId + ' triggered=' + Boolean(sendRes.result?.autoWakeTriggered),
      });
      send({ type: 'turn_end' });
    })();
  }
});
`,
    'utf8',
  );

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  store.upsertRole({
    id: 'role-pi-reviewer',
    name: 'Pi',
    runtimeKind: 'pi-rpc',
    command: process.execPath,
    args: [fakePiPath],
    modelVendor: 'Pi',
  });

  const agyReceived: string[] = [];
  const daemon = await startDaemonServer({
    port: 0,
    store,
    runtimes: {
      'pi-rpc': new PiRpcAgentRuntime(),
      acp: createScriptedRuntime('acp', async ({ prompt }) => {
        agyReceived.push(prompt);
        return 'Antigravity 收到 Pi 受控适配器交接';
      }),
    },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const task = await client.createTask({
      title: 'Pi 受控适配器验收',
      description: '验证 Pi RPC 通过受控适配器查询负责人并交接',
      cwd: tmpDir,
      members: [
        { roleId: 'role-pi-reviewer', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
      ],
    });
    await client.updateTaskSteps(task.id, {
      steps: [{ title: '独立审查', status: 'pending', ownerRoleId: 'role-agy-coder' }],
    });
    await client.updateTaskCollaboration(task.id, { autoHandoffEnabled: true, maxAutoHandoffs: 3 });

    await client.sendMessage(task.id, { content: '请查询审查负责人并交接', targetRoleIds: ['role-pi-reviewer'] });
    await waitFor(() => agyReceived.length >= 1, 5000);
    const msgs = store.getTaskMessages(task.id);
    assert.ok(msgs.some((m) => m.content.includes('pi_adapter_ok owner=role-agy-coder triggered=true')));
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.3 review B1 Pi unnegotiated: plain Pi RPC defaults to none, prompts manual handling, and rejects unnegotiated tool calls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest m33 pi plain '));
  const fakePlainPiPath = path.join(tmpDir, 'fake-pi-plain.mjs');
  fs.writeFileSync(
    fakePlainPiPath,
    `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let receivedToolResult = false;

rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.type === 'get_commands') {
    // Matches native pi 1.5.0 --mode rpc: no quest_channel_tools extension registered
    send({ id: msg.id, type: 'response', command: 'get_commands', success: true, data: { commands: [] } });
    return;
  }
  if (msg.type === 'quest_tool_result') {
    receivedToolResult = true;
    return;
  }
  if (msg.type === 'prompt') {
    const promptText = String(msg.message ?? '');
    // Attempt an unauthorized/unnegotiated tool call; Daemon/PiRpcHandle must ignore it
    send({
      type: 'quest_tool_call',
      id: 99,
      tool: 'quest_send_message',
      arguments: {
        content: 'SHOULD_NEVER_SEND',
        targetRoleIds: ['role-agy-coder'],
        idempotencyKey: 'unauth-pi-1',
      },
    });
    setTimeout(() => {
      const hasHonestNotice = promptText.includes('当前运行时未接入 Quest 频道工具');
      send({
        type: 'text_delta',
        delta: 'plain_pi_ok honest=' + hasHonestNotice + ' leakedResult=' + receivedToolResult,
      });
      send({ type: 'turn_end' });
    }, 80);
  }
});
`,
    'utf8',
  );

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  store.upsertRole({
    id: 'role-pi-reviewer',
    name: 'Pi',
    runtimeKind: 'pi-rpc',
    command: process.execPath,
    args: [fakePlainPiPath],
    modelVendor: 'Pi',
  });

  const agyReceived: string[] = [];
  const daemon = await startDaemonServer({
    port: 0,
    store,
    runtimes: {
      'pi-rpc': new PiRpcAgentRuntime(),
      acp: createScriptedRuntime('acp', async ({ prompt }) => {
        agyReceived.push(prompt);
        return 'should not wake';
      }),
    },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const task = await client.createTask({
      title: 'Pi 未协商默认 none 验收',
      description: '验证普通 Pi RPC 不开放工具且提示人工处理',
      cwd: tmpDir,
      members: [
        { roleId: 'role-pi-reviewer', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
      ],
    });
    await client.updateTaskCollaboration(task.id, { autoHandoffEnabled: true, maxAutoHandoffs: 3 });

    await client.sendMessage(task.id, { content: '测试未协商 Pi', targetRoleIds: ['role-pi-reviewer'] });
    await waitFor(
      () => store.getTaskMessages(task.id).some((m) => m.content.includes('plain_pi_ok')),
      4000,
    );
    const msgs = store.getTaskMessages(task.id);
    assert.ok(msgs.some((m) => m.content.includes('plain_pi_ok honest=true leakedResult=false')));
    assert.ok(!msgs.some((m) => m.content.includes('SHOULD_NEVER_SEND')));
    assert.equal(agyReceived.length, 0);
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.3 review B1 Pi strict negotiation: same-name prompt and malformed capability payloads stay none', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest m33 pi strict '));
  const cases: Array<{ label: string; response: Record<string, unknown> }> = [
    {
      label: 'same-name-prompt',
      response: {
        type: 'response',
        command: 'get_commands',
        success: true,
        data: { commands: [{ name: 'quest_channel_tools', source: 'prompt' }] },
      },
    },
    {
      label: 'missing-source',
      response: {
        type: 'response',
        command: 'get_commands',
        success: true,
        data: { commands: [{ name: 'quest_channel_tools' }] },
      },
    },
    {
      label: 'string-false-capability',
      response: {
        type: 'response',
        command: 'get_commands',
        success: true,
        data: { commands: [], capabilities: { questChannelTools: 'false' } },
      },
    },
    {
      label: 'string-true-success',
      response: {
        type: 'response',
        command: 'get_commands',
        success: 'true',
        data: { commands: [{ name: 'quest_channel_tools', source: 'extension' }] },
      },
    },
    {
      label: 'wrong-command',
      response: {
        type: 'response',
        command: 'get_state',
        success: true,
        data: { commands: [{ name: 'quest_channel_tools', source: 'extension' }] },
      },
    },
  ];

  const rt = new PiRpcAgentRuntime();
  try {
    for (const tc of cases) {
      const scriptPath = path.join(tmpDir, `fake-pi-${tc.label}.mjs`);
      fs.writeFileSync(
        scriptPath,
        `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.type === 'get_commands') {
    process.stdout.write(JSON.stringify({ id: msg.id, ...${JSON.stringify(tc.response)} }) + '\\n');
  }
});
`,
        'utf8',
      );
      const handle = await rt.start(
        {
          id: 't-strict',
          code: '#1',
          tags: [],
          title: 'strict',
          description: '',
          status: 'todo',
          cwd: tmpDir,
          participants: [],
          steps: [],
          artifacts: [],
          createdAt: 0,
          updatedAt: 0,
        },
        {
          id: 'role-pi-reviewer',
          name: 'Pi',
          runtimeKind: 'pi-rpc',
          command: process.execPath,
          args: [scriptPath],
        },
        {
          onStatus() {},
          onDelta() {},
          onProcess() {},
          onApprovalRequest: async () => false,
          onExternalSessionId() {},
        },
        undefined,
        undefined,
        {
          daemonBaseUrl: 'http://127.0.0.1:1',
          toolToken: 'tok-strict',
          mcpServer: { name: 'quest_channel', command: process.execPath, args: [], env: {} },
          adapter: {
            getTaskContext: async () => { throw new Error('unused'); },
            getStepOwners: async () => { throw new Error('unused'); },
            readMessages: async () => { throw new Error('unused'); },
            sendMessage: async () => { throw new Error('unused'); },
          },
        },
      );
      try {
        assert.equal(handle.channelToolsMode, 'none', `case ${tc.label} must remain none`);
      } finally {
        handle.stop();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.3 review B2: user pause or disable blocks already-queued auto-handoffs while human messages and last legal quota still run', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const releaseRef: { fn: (() => void) | null } = { fn: null };
  let handoffQueuedResolve: (() => void) | null = null;
  const handoffQueued = new Promise<void>((r) => { handoffQueuedResolve = r; });
  const wokenRoles: string[] = [];

  const daemon = await startDaemonServer({
    port: 0,
    store,
    runtimes: {
      codex: createScriptedRuntime('codex', async ({ prompt, channelTools }) => {
        wokenRoles.push('role-codex');
        await channelTools!.adapter.sendMessage({
          content: `排队中的自动交接：${prompt}`,
          targetRoleIds: ['role-agy-coder'],
          idempotencyKey: `b2-handoff-${wokenRoles.length}`,
        });
        handoffQueuedResolve?.();
        await new Promise<void>((resolve) => {
          releaseRef.fn = resolve;
        });
        return 'Codex 回合结束';
      }),
      acp: createScriptedRuntime('acp', async () => {
        wokenRoles.push('role-agy-coder');
        return 'Antigravity 已启动';
      }),
      'pi-rpc': createScriptedRuntime('pi-rpc', async () => {
        wokenRoles.push('role-pi-reviewer');
        return 'Pi 人类消息正常执行';
      }),
    },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const task = await client.createTask({
      title: 'B2 排队暂停拦截验收',
      description: '验证用户暂停或关闭阻止未开始自动交接',
      members: [
        { roleId: 'role-codex', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
        { roleId: 'role-pi-reviewer', responsibility: '人类测试' },
      ],
    });
    await client.updateTaskCollaboration(task.id, { autoHandoffEnabled: true, maxAutoHandoffs: 3 });

    // Start Codex turn which queues an auto-handoff to Antigravity and waits
    await client.sendMessage(task.id, { content: 'case-user-pause', targetRoleIds: ['role-codex'] });
    await handoffQueued;

    // While Codex is still running: user pauses collaboration AND sends a human message to Pi
    const pausedTask = await client.updateTaskCollaboration(task.id, { paused: true });
    assert.equal(pausedTask.collaboration?.paused, true);
    assert.equal(pausedTask.collaboration?.pauseSource, 'user');

    await client.sendMessage(task.id, { content: '人类消息仍应执行', targetRoleIds: ['role-pi-reviewer'] });

    // Now finish Codex turn
    releaseRef.fn?.();
    await waitFor(() => wokenRoles.includes('role-pi-reviewer'), 4000);
    await new Promise((r) => setTimeout(r, 80));

    // Antigravity MUST NOT have started; human message to Demo Bot MUST have run
    assert.ok(!wokenRoles.includes('role-agy-coder'), 'user pause must block not-yet-started queued auto-handoff');
    const handoffMsg = store.getTaskMessages(task.id).find((m) => m.content.includes('case-user-pause') && m.kind === 'agent');
    assert.ok(handoffMsg);
    assert.equal(handoffMsg.deliveries?.[0]?.status, 'recorded');

    // Quota was refunded since the auto-handoff never started
    const afterRefund = store.getTask(task.id)!;
    assert.equal(afterRefund.collaboration?.autoHandoffCount, 0);

    // Human can still manually trigger the blocked delivery even while paused
    await client.reconcileDelivery(task.id, handoffMsg.deliveries![0].id, { action: 'trigger' });
    await waitFor(() => wokenRoles.includes('role-agy-coder'), 4000);
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.3 review M1: local MCP server launches from external cwd with spaces and zero node_modules in source and built modes', async () => {
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest m33 ext cwd '));
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const daemon = await startDaemonServer({ port: 0, store });

  const runProbe = (command: string, args: string[], env: Record<string, string>) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: extDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...env },
      });
      let stderr = '';
      child.stderr.on('data', (c) => { stderr += String(c); });
      const rl = readline.createInterface({ input: child.stdout });
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error(`MCP probe timeout from external cwd. stderr=${stderr}`));
      }, 5000);
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          assert.equal(msg.result?.serverInfo?.name, 'quest-channel');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
        } else if (msg.id === 2) {
          assert.equal(msg.result?.tools?.length, 5);
          clearTimeout(timer);
          rl.close();
          child.kill('SIGTERM');
          resolve();
        }
      });
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\n',
      );
    });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const task = await client.createTask({
      title: 'M1 外部目录启动测试',
      description: '验证含空格无依赖外部目录',
      cwd: extDir,
      members: [{ roleId: 'role-codex', responsibility: '开发' }],
    });
    const ctx = daemon.issueAgentToolContext(task.id, 'role-codex');

    // 1. Source mode (uses resolved absolute tsx loader URL)
    await runProbe(ctx.mcpServer.command, ctx.mcpServer.args, ctx.mcpServer.env);

    // 2. Built dist/channel/mcp-entry.js mode (if built)
    const here = path.dirname(fileURLToPath(import.meta.url));
    const distEntry = path.resolve(here, '../../dist/channel/mcp-entry.js');
    if (fs.existsSync(distEntry)) {
      await runProbe(process.execPath, [distEntry], ctx.mcpServer.env);
    }
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(extDir, { recursive: true, force: true });
  }
});

test('M3.3 review M2: startup failure, immediate handle death (before next message), handle replacement, and stale-exit safety', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const issuedTokens: string[] = [];
  const exitCallbacks: Array<(() => void) | undefined> = [];
  let startAttempt = 0;
  let alive = true;

  const flakyRuntime: AgentRuntime = {
    kind: 'codex',
    async start(_task, _role, callbacks, _threadId, _modelConfig, channelTools) {
      startAttempt += 1;
      if (channelTools) issuedTokens.push(channelTools.toolToken);
      exitCallbacks.push(callbacks.onExit);
      if (startAttempt === 1) {
        throw new Error('simulated_startup_failure');
      }
      const attemptAliveRef = { alive: true };
      if (startAttempt === 2) {
        // Bind attempt 2's liveness to outer `alive` flag
        Object.defineProperty(attemptAliveRef, 'alive', { get: () => alive });
      }
      callbacks.onStatus('idle', '就绪');
      return {
        channelToolsMode: 'mcp',
        isAlive: () => attemptAliveRef.alive,
        async sendTurn() {
          return `ok-attempt-${startAttempt}`;
        },
        stop() {
          callbacks.onStatus('done');
        },
      };
    },
  };

  const daemon = await startDaemonServer({
    port: 0,
    store,
    runtimes: { codex: flakyRuntime },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const task = await client.createTask({
      title: 'M2 凭据生命周期回归',
      description: '验证启动失败撤销、句柄死亡立即撤销与旧句柄晚到退出不误伤新授权',
      members: [{ roleId: 'role-codex', responsibility: '开发' }],
    });

    // Attempt 1 fails on startup -> token #0 MUST be revoked immediately
    await client.sendMessage(task.id, { content: 'first-fail', targetRoleIds: ['role-codex'] });
    await waitFor(() => issuedTokens.length === 1 && store.getTaskMessages(task.id).some((m) => m.kind === 'system'));
    const res0 = await fetch(`${daemon.baseUrl}/api/agent-tools/context`, {
      headers: { Authorization: `Bearer ${issuedTokens[0]}` },
    });
    assert.equal(res0.status, 401, 'token from failed startup must be revoked immediately');

    // Attempt 2 succeeds -> token #1 is valid
    await client.sendMessage(task.id, { content: 'second-ok', targetRoleIds: ['role-codex'] });
    await waitFor(() => issuedTokens.length === 2 && store.getTaskMessages(task.id).some((m) => m.content === 'ok-attempt-2'));
    const res1Before = await fetch(`${daemon.baseUrl}/api/agent-tools/context`, {
      headers: { Authorization: `Bearer ${issuedTokens[1]}` },
    });
    assert.equal(res1Before.status, 200);

    // Mark handle dead -> IMMEDIATELY BEFORE sending any next message, token #1 MUST return 401 on BOTH read and write!
    alive = false;
    const res1DeadRead = await fetch(`${daemon.baseUrl}/api/agent-tools/context`, {
      headers: { Authorization: `Bearer ${issuedTokens[1]}` },
    });
    assert.equal(res1DeadRead.status, 401, 'dead handle token must immediately return 401 on read before next message');

    const res1DeadWrite = await fetch(`${daemon.baseUrl}/api/agent-tools/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${issuedTokens[1]}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ content: 'dead-write', idempotencyKey: 'dead-1' }),
    });
    assert.equal(res1DeadWrite.status, 401, 'dead handle token must immediately return 401 on write before next message');

    // Attempt 3 replaces dead handle -> token #2 works
    await client.sendMessage(task.id, { content: 'third-replace', targetRoleIds: ['role-codex'] });
    await waitFor(() => issuedTokens.length === 3 && store.getTaskMessages(task.id).some((m) => m.content === 'ok-attempt-3'));

    // Late onExit callback from stale handle #2 MUST NOT revoke new handle #3's token!
    exitCallbacks[1]?.();
    const res2AfterStaleExit = await fetch(`${daemon.baseUrl}/api/agent-tools/context`, {
      headers: { Authorization: `Bearer ${issuedTokens[2]}` },
    });
    assert.equal(res2AfterStaleExit.status, 200, 'late exit from stale handle must not revoke new handle token');
  } finally {
    await daemon.close();
    store.close();
  }
});
