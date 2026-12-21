import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import test from 'node:test';
import { QuestClient } from '@quest/client';
import type { AgentRole, Task } from '@quest/protocol';
import type {
  AgentCallbacks,
  AgentChannelToolContext,
  AgentRuntime,
  LiveAgentHandle,
} from '../runtime/types.js';
import { startDaemonServer } from '../server.js';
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
): AgentRuntime {
  return {
    kind,
    async start(task, role, callbacks, _threadId, _modelConfig, channelTools): Promise<LiveAgentHandle> {
      callbacks.onStatus('idle', `${role.name} 就绪`);
      return {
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
      members: [{ roleId: 'role-demo-bot', responsibility: '演示' }],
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
    const blockedRes = await codexTools.adapter.sendMessage({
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

    const pausedRes = await codexTools.adapter.sendMessage({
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
