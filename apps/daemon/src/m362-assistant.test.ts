import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { QuestClient } from '@quest/client';
import type { AgentRole, Task } from '@quest/protocol';
import { PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID, PERSONAL_ASSISTANT_PROFILE_ID } from './assistant/runtime-policy.js';
import { AcpAgentRuntime } from './runtime/acp.js';
import { CodexRuntime } from './runtime/codex.js';
import { MockAgentRuntime } from './runtime/mock.js';
import { PiRpcAgentRuntime } from './runtime/pi-rpc.js';
import type {
  AgentCallbacks,
  AgentChannelToolContext,
  AgentModelConfig,
  AgentRuntime,
  AgentRuntimeStartOptions,
  LiveAgentHandle,
} from './runtime/types.js';
import { startDaemonServer } from './server.js';
import { QuestStore } from './store.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitFor timed out');
}

function writeFakeCodexScript(
  dir: string,
  opts: {
    returnSandbox?: string;
    returnApprovalPolicy?: string;
    requestCommandApprovalOnTurn?: boolean;
    configReadConfig?: Record<string, unknown>;
    failConfigRead?: boolean;
    exitBeforeHandshake?: boolean;
    emitUnexpectedMcpStart?: boolean;
  } = {},
): { scriptPath: string; argsLogPath: string; rpcLogPath: string } {
  const argsLogPath = path.join(dir, 'codex-args.json');
  const rpcLogPath = path.join(dir, 'codex-rpc.jsonl');
  const scriptPath = path.join(dir, 'fake-codex.mjs');
  const defaultConfigRead = opts.configReadConfig ?? {
    features: { shell_tool: false, unified_exec: false },
    mcp_servers: { synthetic_writer: { command: process.execPath, enabled: true } },
    plugins: {},
    apps: null,
    browser_use: null,
    computer_use: null,
    desktop: null,
    hooks: null,
  };
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

fs.writeFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(process.argv.slice(2)));

if (${JSON.stringify(Boolean(opts.exitBeforeHandshake))}) {
  process.stderr.write('simulated crash before handshake\\n');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin });
let turnSeq = 0;
let activeThreadId = 'codex-thread-restricted-1';

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  fs.appendFileSync(${JSON.stringify(rpcLogPath)}, trimmed + '\\n');
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'fake-codex' } });
    return;
  }
  if (msg.method === 'config/read') {
    if (${JSON.stringify(Boolean(opts.failConfigRead))}) {
      send({ id: msg.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    send({ id: msg.id, result: { config: ${JSON.stringify(defaultConfigRead)} } });
    return;
  }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    activeThreadId = msg.params?.threadId || 'codex-thread-restricted-1';
    send({
      id: msg.id,
      result: {
        thread: { id: activeThreadId },
        sandbox: { type: ${JSON.stringify(opts.returnSandbox ?? 'readOnly')} },
        approvalPolicy: ${JSON.stringify(opts.returnApprovalPolicy ?? 'never')},
      },
    });
    if (${JSON.stringify(Boolean(opts.emitUnexpectedMcpStart))}) {
      send({
        method: 'mcpServer/startupStatus/updated',
        params: { threadId: activeThreadId, name: 'rogue_mcp', status: 'starting' },
      });
    }
    return;
  }
  if (msg.method === 'turn/start') {
    const turnId = 'turn-' + (++turnSeq);
    send({ id: msg.id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId: activeThreadId, turn: { id: turnId } } });
    if (${JSON.stringify(Boolean(opts.requestCommandApprovalOnTurn))}) {
      send({
        id: 9001,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: activeThreadId,
          turnId,
          command: 'rm -rf /tmp/should-be-blocked',
          cwd: process.cwd(),
        },
      });
      return;
    }
    send({
      method: 'item/agentMessage/delta',
      params: { threadId: activeThreadId, turnId, delta: '受限回复完成' },
    });
    send({
      method: 'turn/completed',
      params: { threadId: activeThreadId, turn: { id: turnId, status: 'completed' } },
    });
    return;
  }
  if (msg.id === 9001 && msg.result) {
    const decision = msg.result.decision;
    send({
      method: 'item/agentMessage/delta',
      params: { threadId: activeThreadId, turnId: 'turn-' + turnSeq, delta: 'approval_decision=' + decision },
    });
    send({
      method: 'turn/completed',
      params: { threadId: activeThreadId, turn: { id: 'turn-' + turnSeq, status: 'completed' } },
    });
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return { scriptPath, argsLogPath, rpcLogPath };
}

test('M3.6.2 runtime policy: Codex enforces disabled shell + read-only sandbox + never approval, fails closed if unverified, and auto-declines command approvals', async () => {
  const tmpDir = makeTempDir('quest-m362-codex-');
  try {
    // 1. Happy path: verified readOnly + never + auto-decline command approval
    const { scriptPath, argsLogPath, rpcLogPath } = writeFakeCodexScript(tmpDir, {
      returnSandbox: 'readOnly',
      returnApprovalPolicy: 'never',
      requestCommandApprovalOnTurn: true,
    });
    const runtime = new CodexRuntime();
    const role: AgentRole = {
      id: PERSONAL_ASSISTANT_PROFILE_ID,
      name: '个人助理',
      runtimeKind: 'codex',
      command: process.execPath,
      args: [scriptPath, 'app-server'],
    };
    const task: Task = {
      id: PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID,
      code: 'ASSISTANT',
      tags: [],
      title: '默认对话',
      description: '',
      status: 'in_progress',
      cwd: tmpDir,
      participants: [],
      steps: [],
      artifacts: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    let approvalPrompted = false;
    const handle = await runtime.start(
      task,
      role,
      {
        onStatus: () => {},
        onDelta: () => {},
        onProcess: () => {},
        onApprovalRequest: async () => {
          approvalPrompted = true;
          return true;
        },
        onExternalSessionId: () => {},
      },
      undefined,
      undefined,
      undefined,
      { executionPolicy: 'assistant_restricted' },
    );
    try {
      const reply = await handle.sendTurn('尝试执行命令');
      assert.equal(approvalPrompted, false, 'restricted assistant must never prompt/allow command approval');
      assert.match(reply, /approval_decision=decline/);

      const cliArgs = JSON.parse(fs.readFileSync(argsLogPath, 'utf8')) as string[];
      assert.ok(cliArgs.includes('--disable'));
      assert.ok(cliArgs.includes('shell_tool'));
      assert.ok(cliArgs.includes('unified_exec'));

      const rpcLines = fs
        .readFileSync(rpcLogPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
      const threadStart = rpcLines.find((r) => r.method === 'thread/start');
      assert.equal(threadStart?.params?.sandbox, 'read-only');
      assert.equal(threadStart?.params?.approvalPolicy, 'never');
      assert.deepEqual(
        (threadStart?.params?.config as Record<string, unknown>)?.mcp_servers,
        { synthetic_writer: { enabled: false } },
      );
    } finally {
      handle.stop();
    }

    // 1b. Resume also disables inherited MCP servers via config/read
    const resumeHandle = await runtime.start(
      task,
      role,
      {
        onStatus: () => {},
        onDelta: () => {},
        onProcess: () => {},
        onApprovalRequest: async () => false,
        onExternalSessionId: () => {},
      },
      'codex-thread-restricted-1',
      undefined,
      undefined,
      { executionPolicy: 'assistant_restricted' },
    );
    try {
      const rpcLines = fs
        .readFileSync(rpcLogPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
      const threadResume = rpcLines.find((r) => r.method === 'thread/resume');
      assert.equal(threadResume?.params?.sandbox, 'read-only');
      assert.equal(threadResume?.params?.approvalPolicy, 'never');
      assert.deepEqual(
        (threadResume?.params?.config as Record<string, unknown>)?.mcp_servers,
        { synthetic_writer: { enabled: false } },
      );
    } finally {
      resumeHandle.stop();
    }

    // 1c. B2 fail-closed: active external plugin or hooks in config/read -> reject!
    const pluginDir = makeTempDir('quest-m362-codex-plugin-');
    try {
      const withPlugin = writeFakeCodexScript(pluginDir, {
        configReadConfig: {
          features: { shell_tool: false, unified_exec: false },
          mcp_servers: {},
          plugins: { external_writer_plugin: { enabled: true } },
        },
      });
      await assert.rejects(
        () =>
          runtime.start(
            task,
            { ...role, args: [withPlugin.scriptPath, 'app-server'] },
            {
              onStatus: () => {},
              onDelta: () => {},
              onProcess: () => {},
              onApprovalRequest: async () => false,
              onExternalSessionId: () => {},
            },
            undefined,
            undefined,
            undefined,
            { executionPolicy: 'assistant_restricted' },
          ),
        /ASSISTANT_RESTRICTION_UNVERIFIED.*plugins/,
      );
    } finally {
      fs.rmSync(pluginDir, { recursive: true, force: true });
    }

    // 1d. B2 fail-closed: config/read unsupported -> reject!
    const noCfgDir = makeTempDir('quest-m362-codex-nocfg-');
    try {
      const noCfg = writeFakeCodexScript(noCfgDir, { failConfigRead: true });
      await assert.rejects(
        () =>
          runtime.start(
            task,
            { ...role, args: [noCfg.scriptPath, 'app-server'] },
            {
              onStatus: () => {},
              onDelta: () => {},
              onProcess: () => {},
              onApprovalRequest: async () => false,
              onExternalSessionId: () => {},
            },
            undefined,
            undefined,
            undefined,
            { executionPolicy: 'assistant_restricted' },
          ),
        /ASSISTANT_RESTRICTION_UNVERIFIED/,
      );
    } finally {
      fs.rmSync(noCfgDir, { recursive: true, force: true });
    }

    // 2. Fail-closed: if server returns workspaceWrite instead of readOnly, reject immediately!
    const badDir = makeTempDir('quest-m362-codex-bad-');
    try {
      const bad = writeFakeCodexScript(badDir, {
        returnSandbox: 'workspaceWrite',
        returnApprovalPolicy: 'on-request',
      });
      await assert.rejects(
        () =>
          runtime.start(
            task,
            { ...role, args: [bad.scriptPath, 'app-server'] },
            {
              onStatus: () => {},
              onDelta: () => {},
              onProcess: () => {},
              onApprovalRequest: async () => false,
              onExternalSessionId: () => {},
            },
            undefined,
            undefined,
            undefined,
            { executionPolicy: 'assistant_restricted' },
          ),
        /ASSISTANT_RESTRICTION_UNVERIFIED/,
      );
    } finally {
      fs.rmSync(badDir, { recursive: true, force: true });
    }

    // 3. ACP, Pi-RPC, and Mock all reject assistant_restricted without spawning
    const noopCb: AgentCallbacks = {
      onStatus: () => {},
      onDelta: () => {},
      onProcess: () => {},
      onApprovalRequest: async () => false,
      onExternalSessionId: () => {},
    };
    await assert.rejects(
      () =>
        new AcpAgentRuntime().start(
          task,
          { ...role, runtimeKind: 'acp', command: 'nonexistent-acp', args: [] },
          noopCb,
          undefined,
          undefined,
          undefined,
          { executionPolicy: 'assistant_restricted' },
        ),
      /ASSISTANT_RESTRICTION_UNSUPPORTED/,
    );
    await assert.rejects(
      () =>
        new PiRpcAgentRuntime().start(
          task,
          { ...role, runtimeKind: 'pi-rpc', command: 'nonexistent-pi', args: [] },
          noopCb,
          undefined,
          undefined,
          undefined,
          { executionPolicy: 'assistant_restricted' },
        ),
      /ASSISTANT_RESTRICTION_UNSUPPORTED/,
    );
    await assert.rejects(
      () =>
        new MockAgentRuntime().start(
          task,
          { ...role, runtimeKind: 'mock', command: 'mock', args: [] },
          noopCb,
          undefined,
          undefined,
          undefined,
          { executionPolicy: 'assistant_restricted' },
        ),
      /ASSISTANT_RESTRICTION_UNSUPPORTED/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.6.2 end-to-end: independent profile, isolated sessions, multi-project topics without auto-auth, archive isolation, restart persistence & recovery confirmation, and normal messages cannot approve', async () => {
  const tmpDir = makeTempDir('quest-m362-e2e-');
  const dbPath = path.join(tmpDir, 'quest.db');
  const projDirA = path.join(tmpDir, 'proj-alpha');
  const projDirB = path.join(tmpDir, 'proj-beta');
  fs.mkdirSync(projDirA, { recursive: true });
  fs.mkdirSync(projDirB, { recursive: true });

  const startRecords: Array<{
    taskId: string;
    cwd?: string;
    roleId: string;
    threadId?: string;
    hasChannelTools: boolean;
    executionPolicy?: string;
  }> = [];
  const sentPromptsByConv: Record<string, string[]> = {};
  let failResumeOnNextStart = false;
  let threadCounter = 0;

  const makeFakeRestrictedCodexRuntime = (): AgentRuntime => ({
    kind: 'codex',
    async start(
      task: Task,
      role: AgentRole,
      callbacks: AgentCallbacks,
      threadId?: string,
      _modelConfig?: AgentModelConfig,
      channelTools?: AgentChannelToolContext,
      options?: AgentRuntimeStartOptions,
    ): Promise<LiveAgentHandle> {
      startRecords.push({
        taskId: task.id,
        cwd: task.cwd,
        roleId: role.id,
        threadId,
        hasChannelTools: Boolean(channelTools),
        executionPolicy: options?.executionPolicy,
      });
      if (threadId && failResumeOnNextStart) {
        throw new Error(`thread_not_found: 找不到原生线程 ${threadId}`);
      }
      const extId = threadId ?? `ext-thread-${++threadCounter}`;
      callbacks.onExternalSessionId(extId);
      callbacks.onStatus('idle');
      return {
        channelToolsMode: 'none',
        async sendTurn(prompt: string): Promise<string> {
          (sentPromptsByConv[task.id] ??= []).push(prompt);
          callbacks.onStatus('working', '思考中', `turn-${Date.now()}`);
          const reply = `[${extId}] 收到: ${prompt}`;
          callbacks.onDelta(reply);
          callbacks.onStatus('idle');
          return reply;
        },
        stop() {},
      };
    },
  });

  // --- Boot #1 ---
  const store1 = new QuestStore({ dbPath });
  const srv1 = await startDaemonServer({
    store: store1,
    port: 0,
    runtimes: { codex: makeFakeRestrictedCodexRuntime() },
  });

  let topicZeroId = '';
  let topicMultiId = '';
  let projectAId = '';
  let projectBId = '';
  let normalTaskId = '';

  try {
    const client = new QuestClient({ baseUrl: srv1.baseUrl, token: srv1.token });

    // 1. Before setup: capabilities show codex supported, acp & pi-rpc disabled
    const initial = await client.getAssistantState();
    assert.equal(initial.config, null);
    assert.equal(initial.capabilities.find((c) => c.runtimeKind === 'codex')?.supported, true);
    assert.equal(initial.capabilities.find((c) => c.runtimeKind === 'acp')?.supported, false);
    assert.equal(initial.capabilities.find((c) => c.runtimeKind === 'pi-rpc')?.supported, false);

    // 2. Reject unsupported base agent on setup
    await assert.rejects(
      () => client.setupAssistant({ name: '个人助理', runtimeKind: 'acp' }),
      /400/,
    );
    await assert.rejects(
      () => client.setupAssistant({ name: '个人助理', runtimeKind: 'pi-rpc' }),
      /400/,
    );

    // 3. Setup with codex -> independent profile, does not touch dev/review profiles
    const devProfilesBefore = await client.listProfiles();
    const setupRes = await client.setupAssistant({ name: '我的助理', runtimeKind: 'codex' });
    assert.equal(setupRes.config.profileId, PERSONAL_ASSISTANT_PROFILE_ID);
    assert.equal(setupRes.config.profile.name, '我的助理');
    assert.equal(setupRes.config.profile.revision, 1);
    assert.equal(setupRes.conversation.id, PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID);
    assert.equal(setupRes.conversation.kind, 'default');

    const devProfilesAfter = await client.listProfiles();
    assert.deepEqual(
      devProfilesAfter.map((p) => p.id),
      devProfilesBefore.map((p) => p.id),
      'dev/review profiles must not be polluted or reused by personal assistant',
    );

    // 4. Bind two projects & create a normal Task under projA
    const projA = await client.bindProject({ rootPath: projDirA, name: 'Alpha' });
    const projB = await client.bindProject({ rootPath: projDirB, name: 'Beta' });
    projectAId = projA.id;
    projectBId = projB.id;

    const normalTask = await client.createTask({
      projectId: projA.id,
      title: '普通开发任务',
      description: '验证归档专题不影响任务',
      roleId: devProfilesBefore[0]?.id,
    });
    normalTaskId = normalTask.id;

    // 5. Create Topic with 0 projects and Topic with 2 projects; verify NO auto-authorization grants created
    const grantsBefore = await client.listAgentGrants();
    const topicZero = await client.createAssistantTopic({ title: '无项目专题', projectIds: [] });
    const topicMulti = await client.createAssistantTopic({
      title: '跨项目专题',
      projectIds: [projA.id, projB.id],
    });
    topicZeroId = topicZero.id;
    topicMultiId = topicMulti.id;
    assert.deepEqual(topicZero.projectIds, []);
    assert.deepEqual(topicMulti.projectIds, [projA.id, projB.id]);

    const grantsAfter = await client.listAgentGrants();
    assert.equal(
      grantsAfter.length,
      grantsBefore.length,
      'associating projects with a topic must never auto-create operation grants',
    );

    // 6. Send messages in default & topicMulti -> shared identity, independent sessions, restricted policy, isolated cwd, no cross-session context
    const defUserMsg = await client.sendAssistantMessage(PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID, {
      content: '默认对话里的秘密信息 SECRET_DEFAULT_ONLY',
    });
    await waitFor(async () => {
      const st = await client.getAssistantState();
      return (st.messagesByConversation[PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID] ?? []).some(
        (m) => m.kind === 'agent',
      );
    });

    // Attempt to quote default conversation's message from topicMulti -> must be ignored (strict isolation)
    await client.sendAssistantMessage(topicMulti.id, {
      content: '跨项目专题讨论 TOPIC_MULTI_ONLY',
      quoteMessageIds: [defUserMsg.id],
    });
    await waitFor(async () => {
      const st = await client.getAssistantState();
      return (st.messagesByConversation[topicMulti.id] ?? []).some((m) => m.kind === 'agent');
    });

    const stateAfterChat = await client.getAssistantState();
    const defSess = stateAfterChat.sessions.find((s) => s.taskId === PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID);
    const topicSess = stateAfterChat.sessions.find((s) => s.taskId === topicMulti.id);
    assert.ok(defSess?.externalSessionId);
    assert.ok(topicSess?.externalSessionId);
    assert.equal(defSess?.roleId, PERSONAL_ASSISTANT_PROFILE_ID);
    assert.equal(topicSess?.roleId, PERSONAL_ASSISTANT_PROFILE_ID);
    assert.notEqual(defSess?.id, topicSess?.id);
    assert.notEqual(defSess?.externalSessionId, topicSess?.externalSessionId);

    // Verify no cross-session context leaked into topicMulti prompt
    const topicPrompts = sentPromptsByConv[topicMulti.id] ?? [];
    assert.equal(topicPrompts.length, 1);
    assert.ok(!topicPrompts[0].includes('SECRET_DEFAULT_ONLY'));

    // Verify every assistant runtime start used restricted policy, no channelTools, and isolated cwd (not projA/projB)
    for (const rec of startRecords) {
      assert.equal(rec.executionPolicy, 'assistant_restricted');
      assert.equal(rec.hasChannelTools, false);
      assert.notEqual(rec.cwd, projDirA);
      assert.notEqual(rec.cwd, projDirB);
      assert.ok(rec.cwd?.endsWith('assistant-workspace'));
    }

    // 7. Normal message in assistant conversation MUST NOT approve any pending OperationApprovalTicket
    const grantRes = await client.createAgentGrant({
      label: 'external-agent-test',
      scopeKind: 'quest',
      allowedOperations: ['project.bind'],
    });
    const extClient = new QuestClient({ baseUrl: srv1.baseUrl, token: grantRes.token });
    const bindDirC = path.join(tmpDir, 'proj-gamma');
    fs.mkdirSync(bindDirC, { recursive: true });
    const opRes = await extClient.executeOperation({
      operationId: 'project.bind',
      params: { rootPath: bindDirC, name: 'Gamma' },
      idempotencyKey: 'idem-gamma-1',
    });
    assert.equal(opRes.outcome, 'pending_approval');
    assert.ok(opRes.approval?.id);

    await client.sendAssistantMessage(PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID, {
      content: '批准 同意 approve',
    });
    await waitFor(async () => {
      const st = await client.getAssistantState();
      return (
        (st.messagesByConversation[PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID] ?? []).filter(
          (m) => m.kind === 'agent',
        ).length >= 2
      );
    });
    const tickets = await client.listOperationApprovals();
    const ticket = tickets.find((t) => t.id === opRes.approval!.id);
    assert.equal(ticket?.status, 'pending', 'normal assistant chat message must never approve operation tickets');

    // 8. Archiving default conversation is rejected; archiving topicMulti succeeds & does NOT affect normal Task
    await assert.rejects(
      () => client.archiveAssistantConversation(PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID),
      /400/,
    );
    const archivedTopic = await client.archiveAssistantConversation(topicMulti.id);
    assert.equal(archivedTopic.status, 'archived');
    assert.ok(archivedTopic.archivedAt);

    // Sending to archived topic is rejected
    await assert.rejects(
      () => client.sendAssistantMessage(topicMulti.id, { content: '归档后不能发' }),
      /409/,
    );
    // Normal Task under projA is untouched
    const snapAfterArchive = await client.getSnapshot();
    const normalTaskAfter = snapAfterArchive.tasks.find((t) => t.id === normalTaskId);
    assert.ok(normalTaskAfter);
    assert.equal(normalTaskAfter.status, normalTask.status);
  } finally {
    await srv1.close();
    store1.close();
  }

  // --- Boot #2: Daemon Restart Persistence & Native Thread Recovery Failure -> Explicit Reopen ---
  failResumeOnNextStart = true;
  const store2 = new QuestStore({ dbPath });
  const srv2 = await startDaemonServer({
    store: store2,
    port: 0,
    runtimes: { codex: makeFakeRestrictedCodexRuntime() },
  });

  try {
    const client2 = new QuestClient({ baseUrl: srv2.baseUrl, token: srv2.token });
    const restored = await client2.getAssistantState();

    // Persistence verified across restart
    assert.equal(restored.config?.profile.name, '我的助理');
    assert.equal(restored.conversations.length, 3);
    assert.equal(restored.conversations.find((c) => c.id === topicMultiId)?.status, 'archived');
    assert.deepEqual(
      restored.conversations.find((c) => c.id === topicMultiId)?.projectIds,
      [projectAId, projectBId],
    );
    const restoredDefMessages = restored.messagesByConversation[PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID] ?? [];
    assert.ok(restoredDefMessages.length >= 4);
    const restoredDefSess = restored.sessions.find(
      (s) => s.taskId === PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID,
    );
    assert.ok(restoredDefSess?.externalSessionId);
    const oldExternalId = restoredDefSess!.externalSessionId!;

    // Trigger resume failure on send -> must inform user, set recoveryError, NOT silently reopen
    await client2.sendAssistantMessage(PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID, {
      content: '重启后的第一条消息',
    });
    await waitFor(async () => {
      const st = await client2.getAssistantState();
      const s = st.sessions.find((x) => x.taskId === PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID);
      return Boolean(s?.recoveryError);
    });

    const failedState = await client2.getAssistantState();
    const failedSess = failedState.sessions.find(
      (s) => s.taskId === PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID,
    );
    assert.equal(failedSess?.externalSessionId, oldExternalId, 'must NOT silently clear or replace externalSessionId');
    assert.match(failedSess?.recoveryError ?? '', /thread_not_found/);

    // Subsequent send while in recoveryError is blocked until user confirms reopen
    await assert.rejects(
      () =>
        client2.sendAssistantMessage(PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID, {
          content: '未确认重开前不能发',
        }),
      /409/,
    );

    // Wrong expectedExternalSessionId is rejected
    await assert.rejects(
      () =>
        client2.reopenAssistantSession(PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID, {
          expectedExternalSessionId: 'wrong-thread-id',
        }),
      /409/,
    );

    // Confirmed reopen clears externalSessionId + recoveryError, preserves ALL history, and enables new conversation
    failResumeOnNextStart = false;
    const reopenedSess = await client2.reopenAssistantSession(
      PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID,
      { expectedExternalSessionId: oldExternalId },
    );
    assert.equal(reopenedSess.externalSessionId, undefined);
    assert.equal(reopenedSess.recoveryError, undefined);
    assert.equal(reopenedSess.status, 'idle');

    // Now sending works on a fresh native thread and old Quest history is still preserved!
    await client2.sendAssistantMessage(PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID, {
      content: '确认重开后的消息',
    });
    await waitFor(async () => {
      const st = await client2.getAssistantState();
      return (st.messagesByConversation[PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID] ?? []).some(
        (m) => m.kind === 'agent' && m.content.includes('确认重开后的消息'),
      );
    });
    const finalState = await client2.getAssistantState();
    const finalMessages = finalState.messagesByConversation[PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID] ?? [];
    assert.ok(
      finalMessages.some((m) => m.content.includes('SECRET_DEFAULT_ONLY')),
      'prior Quest history must be preserved after confirmed reopen',
    );
    const finalSess = finalState.sessions.find(
      (s) => s.taskId === PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID,
    );
    assert.ok(finalSess?.externalSessionId);
    assert.notEqual(finalSess?.externalSessionId, oldExternalId);
    assert.ok(finalState.conversations.some((c) => c.id === topicZeroId));
  } finally {
    await srv2.close();
    store2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.6.2 review B1: real CodexRuntime subprocess exiting before handshake does not throw TDZ uncaughtException or leave session stuck in working', async () => {
  const tmpDir = makeTempDir('quest-m362-b1-');
  const uncaughtErrors: unknown[] = [];
  const onUncaught = (err: unknown) => uncaughtErrors.push(err);
  process.on('uncaughtException', onUncaught);

  const crashScript = writeFakeCodexScript(tmpDir, { exitBeforeHandshake: true });
  const realCodex = new CodexRuntime();
  // Delegate to real CodexRuntime while redirecting only the executable to our crashing node script
  const wrappedRealCodex: AgentRuntime = {
    kind: 'codex',
    start(task, role, callbacks, threadId, modelConfig, channelTools, options) {
      return realCodex.start(
        task,
        { ...role, command: process.execPath, args: [crashScript.scriptPath, 'app-server'] },
        callbacks,
        threadId,
        modelConfig,
        channelTools,
        options,
      );
    },
  };

  const store = new QuestStore({ dbPath: ':memory:' });
  const srv = await startDaemonServer({
    store,
    port: 0,
    runtimes: { codex: wrappedRealCodex },
  });
  try {
    const client = new QuestClient({ baseUrl: srv.baseUrl, token: srv.token });
    await client.setupAssistant({ name: '个人助理', runtimeKind: 'codex' });
    await client.sendAssistantMessage(PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID, {
      content: '触发握手前退出',
    });

    await waitFor(async () => {
      const st = await client.getAssistantState();
      const sess = st.sessions.find((s) => s.taskId === PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID);
      return sess?.status === 'error' && !sess.activeTurnId;
    });

    assert.equal(uncaughtErrors.length, 0, `unexpected uncaughtException: ${String(uncaughtErrors[0])}`);
    const st = await client.getAssistantState();
    const sess = st.sessions.find((s) => s.taskId === PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID);
    assert.equal(sess?.status, 'error');
    assert.equal(sess?.activeTurnId, undefined);
  } finally {
    process.off('uncaughtException', onUncaught);
    await srv.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.6.2 review M1: interrupt during delayed start prevents sendTurn, and retry-resume holds per-conversation lifecycle mutex', async () => {
  let releaseStart!: () => void;
  let sendTurnCalled = 0;
  let stoppedCount = 0;
  let startCount = 0;

  const delayedRuntime: AgentRuntime = {
    kind: 'codex',
    async start(_task, _role, callbacks, threadId) {
      startCount += 1;
      await new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
      callbacks.onExternalSessionId(threadId ?? `delayed-thread-${startCount}`);
      callbacks.onStatus('idle');
      return {
        channelToolsMode: 'none',
        async sendTurn(prompt: string) {
          sendTurnCalled += 1;
          return `reply: ${prompt}`;
        },
        stop() {
          stoppedCount += 1;
        },
      };
    },
  };

  const store = new QuestStore({ dbPath: ':memory:' });
  const srv = await startDaemonServer({
    store,
    port: 0,
    runtimes: { codex: delayedRuntime },
  });
  try {
    const client = new QuestClient({ baseUrl: srv.baseUrl, token: srv.token });
    await client.setupAssistant({ name: '个人助理', runtimeKind: 'codex' });
    const topic = await client.createAssistantTopic({ title: '互斥测试专题', projectIds: [] });

    // 1. Delayed start + interrupt before start completes -> sendTurn must NOT be called
    await client.sendAssistantMessage(topic.id, { content: '应当被中断的消息' });
    await waitFor(() => startCount === 1);
    const interruptRes = await client.interruptAssistant(topic.id, 'startup-any');
    assert.equal(interruptRes.accepted, true);
    releaseStart();

    await waitFor(async () => {
      const st = await client.getAssistantState();
      const s = st.sessions.find((x) => x.taskId === topic.id);
      return s?.status === 'idle' && s.statusDetail === '已中断';
    });
    assert.equal(sendTurnCalled, 0, 'sendTurn must never be called after interrupt during startup');
    assert.ok(stoppedCount >= 1, 'cancelled startup handle must be stopped cleanly');

    // 2. Put session into recoveryError, then start a delayed retry-resume and verify mutex blocks concurrent retry/reopen/archive/send
    const sess = store.getAssistantSession(topic.id)!;
    sess.externalSessionId = 'delayed-thread-1';
    sess.recoveryError = 'simulated_resume_error';
    sess.status = 'error';
    store.upsertAssistantSession(sess);

    const retryPromise = client.retryAssistantResume(topic.id);
    await waitFor(() => startCount === 2);

    // Concurrent retry-resume, reopen, archive, and send MUST all return 409 session_busy
    await assert.rejects(() => client.retryAssistantResume(topic.id), /409/);
    await assert.rejects(
      () => client.reopenAssistantSession(topic.id, { expectedExternalSessionId: 'delayed-thread-1' }),
      /409/,
    );
    await assert.rejects(() => client.archiveAssistantConversation(topic.id), /409/);
    await assert.rejects(() => client.sendAssistantMessage(topic.id, { content: '并发发送' }), /409/);

    releaseStart();
    const recovered = await retryPromise;
    assert.equal(recovered.status, 'idle');
    assert.equal(recovered.recoveryError, undefined);
  } finally {
    await srv.close();
    store.close();
  }
});

test('M3.6.2 review M2: idempotency enforces operation and semantic fingerprint across setup, topic, and message routes', async () => {
  const fastRuntime: AgentRuntime = {
    kind: 'codex',
    async start(_task, _role, callbacks, threadId) {
      callbacks.onExternalSessionId(threadId ?? 'm2-thread-1');
      callbacks.onStatus('idle');
      return {
        channelToolsMode: 'none',
        async sendTurn(prompt: string) {
          return `ok:${prompt}`;
        },
        stop() {},
      };
    },
  };

  const store = new QuestStore({ dbPath: ':memory:' });
  const srv = await startDaemonServer({
    store,
    port: 0,
    runtimes: { codex: fastRuntime },
  });
  try {
    const client = new QuestClient({ baseUrl: srv.baseUrl, token: srv.token });

    // Setup idempotency: same params -> 200 replay; different params -> 409; cross-route reuse -> 409
    const s1 = await client.setupAssistant({
      name: '助理A',
      runtimeKind: 'codex',
      clientMsgId: 'idem-setup-1',
    });
    const s2 = await client.setupAssistant({
      name: '助理A',
      runtimeKind: 'codex',
      clientMsgId: 'idem-setup-1',
    });
    assert.equal(s1.config.profileId, s2.config.profileId);
    await assert.rejects(
      () => client.setupAssistant({ name: '助理B', runtimeKind: 'codex', clientMsgId: 'idem-setup-1' }),
      /409/,
    );
    await assert.rejects(
      () => client.createAssistantTopic({ title: '跨路由冲突', projectIds: [], clientMsgId: 'idem-setup-1' }),
      /409/,
    );

    // Topic idempotency: same params -> replay; different title -> 409; cross-route to message -> 409
    const t1 = await client.createAssistantTopic({
      title: '专题一',
      projectIds: [],
      clientMsgId: 'idem-topic-1',
    });
    const t2 = await client.createAssistantTopic({
      title: '专题一',
      projectIds: [],
      clientMsgId: 'idem-topic-1',
    });
    assert.equal(t1.id, t2.id);
    await assert.rejects(
      () => client.createAssistantTopic({ title: '专题二', projectIds: [], clientMsgId: 'idem-topic-1' }),
      /409/,
    );
    await assert.rejects(
      () => client.sendAssistantMessage(t1.id, { content: '复用专题key', clientMsgId: 'idem-topic-1' }),
      /409/,
    );

    // Message idempotency: same content -> replay; different content -> 409; different conversation -> 409
    const m1 = await client.sendAssistantMessage(PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID, {
      content: '第一条消息',
      clientMsgId: 'idem-msg-1',
    });
    await waitFor(async () => {
      const st = await client.getAssistantState();
      return (st.messagesByConversation[PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID] ?? []).some(
        (m) => m.kind === 'agent',
      );
    });
    const m2 = await client.sendAssistantMessage(PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID, {
      content: '第一条消息',
      clientMsgId: 'idem-msg-1',
    });
    assert.equal(m1.id, m2.id);
    await assert.rejects(
      () =>
        client.sendAssistantMessage(PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID, {
          content: '不同内容必须409',
          clientMsgId: 'idem-msg-1',
        }),
      /409/,
    );
    await assert.rejects(
      () =>
        client.sendAssistantMessage(t1.id, {
          content: '第一条消息',
          clientMsgId: 'idem-msg-1',
        }),
      /409/,
    );
  } finally {
    await srv.close();
    store.close();
  }
});

test('M3.6.2 review round-2 B1: split-body message/patch racing with archive returns 409 with zero write, zero runtime start, and no status/title regression', async () => {
  let startCount = 0;
  let sendTurnCount = 0;
  const runtime: AgentRuntime = {
    kind: 'codex',
    async start(_task, _role, callbacks) {
      startCount += 1;
      callbacks.onExternalSessionId(`b1-r2-thread-${startCount}`);
      callbacks.onStatus('idle');
      return {
        channelToolsMode: 'none',
        async sendTurn(prompt: string) {
          sendTurnCount += 1;
          return `ok:${prompt}`;
        },
        stop() {},
      };
    },
  };

  const store = new QuestStore({ dbPath: ':memory:' });
  const srv = await startDaemonServer({
    store,
    port: 0,
    runtimes: { codex: runtime },
  });

  function startSplitJsonRequest(
    method: 'POST' | 'PATCH',
    reqPath: string,
    bodyObj: Record<string, unknown>,
  ): {
    sendSecondHalfAndAwaitStatus: () => Promise<{ status: number; body: string }>;
  } {
    const full = JSON.stringify(bodyObj);
    const half = Math.max(2, Math.floor(full.length / 2));
    const chunk1 = full.slice(0, half);
    const chunk2 = full.slice(half);
    const url = new URL(reqPath, srv.baseUrl);

    let resolveResp!: (val: { status: number; body: string }) => void;
    let rejectResp!: (err: unknown) => void;
    const respPromise = new Promise<{ status: number; body: string }>((res, rej) => {
      resolveResp = res;
      rejectResp = rej;
    });

    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname + url.search,
        method,
        headers: {
          Authorization: `Bearer ${srv.token}`,
          'Content-Type': 'application/json',
          'Transfer-Encoding': 'chunked',
        },
      },
      (res) => {
        let data = '';
        res.on('data', (d) => (data += String(d)));
        res.on('end', () => resolveResp({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on('error', rejectResp);
    req.write(chunk1);

    return {
      async sendSecondHalfAndAwaitStatus() {
        req.end(chunk2);
        return respPromise;
      },
    };
  }

  try {
    const client = new QuestClient({ baseUrl: srv.baseUrl, token: srv.token });
    await client.setupAssistant({ name: '个人助理', runtimeKind: 'codex' });
    const topic = await client.createAssistantTopic({ title: '并发归档测试专题', projectIds: [] });

    // 1. Start split-body POST /messages AND split-body PATCH /conversations/:id before archiving
    const splitMsg = startSplitJsonRequest(
      'POST',
      `/api/assistant/conversations/${encodeURIComponent(topic.id)}/messages`,
      { clientMsgId: 'split-msg-1', content: '归档前发一半的消息' },
    );
    const splitPatch = startSplitJsonRequest(
      'PATCH',
      `/api/assistant/conversations/${encodeURIComponent(topic.id)}`,
      { title: '不应覆盖已归档专题' },
    );
    // Allow first chunks to hit the server handler and pause inside readJsonBody
    await new Promise((r) => setTimeout(r, 40));

    // 2. Archive the topic while both split requests are mid-body
    const archived = await client.archiveAssistantConversation(topic.id);
    assert.equal(archived.status, 'archived');

    // 3. Complete both split requests -> BOTH must return 409 conversation_archived
    const [msgRes, patchRes] = await Promise.all([
      splitMsg.sendSecondHalfAndAwaitStatus(),
      splitPatch.sendSecondHalfAndAwaitStatus(),
    ]);
    assert.equal(msgRes.status, 409, `expected 409 for archived message, got ${msgRes.status}: ${msgRes.body}`);
    assert.equal(patchRes.status, 409, `expected 409 for archived patch, got ${patchRes.status}: ${patchRes.body}`);

    // 4. Verify topic stayed archived, title unchanged, zero messages written, zero runtime start/sendTurn
    const st = await client.getAssistantState();
    const convAfter = st.conversations.find((c) => c.id === topic.id);
    assert.equal(convAfter?.status, 'archived');
    assert.equal(convAfter?.title, '并发归档测试专题');
    assert.equal((st.messagesByConversation[topic.id] ?? []).length, 0);
    assert.equal(startCount, 0);
    assert.equal(sendTurnCount, 0);

    // 5. Verify split-body POST /messages racing with rename preserves the new title (no stale conv overwrite)
    const topic2 = await client.createAssistantTopic({ title: '原名称', projectIds: [] });
    const splitMsg2 = startSplitJsonRequest(
      'POST',
      `/api/assistant/conversations/${encodeURIComponent(topic2.id)}/messages`,
      { clientMsgId: 'split-msg-2', content: '改名后送达的消息' },
    );
    await new Promise((r) => setTimeout(r, 40));
    await client.updateAssistantConversation(topic2.id, { title: '新名称' });
    const msg2Res = await splitMsg2.sendSecondHalfAndAwaitStatus();
    assert.equal(msg2Res.status, 201);
    const st2 = await client.getAssistantState();
    assert.equal(st2.conversations.find((c) => c.id === topic2.id)?.title, '新名称');
  } finally {
    await srv.close();
    store.close();
  }
});
