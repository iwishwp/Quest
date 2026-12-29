import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { WebSocket } from 'ws';
import { QuestClient } from '@quest/client';
import type {
  ExecuteOperationResponse,
  QuestEvent,
  Task,
} from '@quest/protocol';
import { QuestChannelMcpServer } from '../channel/mcp-server.js';
import { AcpAgentRuntime } from '../runtime/acp.js';
import { CodexRuntime } from '../runtime/codex.js';
import { PiRpcAgentRuntime } from '../runtime/pi-rpc.js';
import { startTestDaemonServer as startDaemonServer } from '../test-helpers.js';
import { QuestStore } from '../store.js';
import { QuestOperationEngine } from './engine.js';
import { redactParamsForAudit } from './registry.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('M3.5.0: local-bootstrap rejects open loopback access, migrates plaintext DB token to hash, and enforces human session revocation', async () => {
  const tmpDir = makeTempDir('quest-m350-boot-');
  const dbPath = path.join(tmpDir, 'quest.sqlite');

  // Seed a legacy DB containing a plaintext pairing_token to verify automatic scrubbing/migration.
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  const legacySyntheticSecret = 'synth_legacy_pairing_secret_0001';
  rawDb
    .prepare("INSERT INTO meta (key, value) VALUES ('pairing_token', ?)")
    .run(legacySyntheticSecret);
  rawDb.close();

  const store1 = new QuestStore({ dbPath, seedDemo: false });
  const daemon1 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store1 });

  try {
    // 1. Open GET /api/local-bootstrap from 127.0.0.1 MUST be rejected (loopback != human).
    const openBoot = await fetch(`${daemon1.baseUrl}/api/local-bootstrap`);
    assert.equal(openBoot.status, 403);
    const openBody = (await openBoot.json()) as { error: string };
    assert.ok(openBody.error.includes('local_bootstrap_disabled'));

    // 2. Wrong bootstrap code MUST be rejected.
    const badExchange = await fetch(`${daemon1.baseUrl}/api/local-bootstrap/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'synth_wrong_code' }),
    });
    assert.equal(badExchange.status, 401);

    // 3. Valid one-time bootstrap code exchanges for a revocable human session token and cannot be replayed.
    const exchanged = await QuestClient.exchangeLocalBootstrap(daemon1.baseUrl, {
      code: daemon1.bootstrapCode,
      label: 'isolated-web-test',
    });
    assert.ok(exchanged.sessionId.startsWith('hsess-'));
    assert.ok(exchanged.token.startsWith('qhs_'));

    const replay = await fetch(`${daemon1.baseUrl}/api/local-bootstrap/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: daemon1.bootstrapCode }),
    });
    assert.equal(replay.status, 401);

    // 4. Verify SQLite contains NO raw plaintext pairing_token, NO legacy pairing_token_hash,
    // and legacy plaintext token is permanently revoked (both Bearer and exchange -> 401).
    const legacyBearerRes = await fetch(`${daemon1.baseUrl}/api/snapshot`, {
      headers: { Authorization: `Bearer ${legacySyntheticSecret}` },
    });
    assert.equal(legacyBearerRes.status, 401, 'legacy pairing_token must be revoked for Bearer auth');

    const legacyExchangeRes = await fetch(`${daemon1.baseUrl}/api/local-bootstrap/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: legacySyntheticSecret }),
    });
    assert.equal(legacyExchangeRes.status, 401, 'legacy pairing_token must be revoked for bootstrap exchange');

    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    const legacyRows = inspectDb
      .prepare("SELECT key, value FROM meta WHERE key IN ('pairing_token', 'pairing_token_hash')")
      .all();
    assert.equal(legacyRows.length, 0, 'legacy pairing_token and pairing_token_hash must be removed from SQLite');
    const sessionRows = inspectDb
      .prepare('SELECT id, token_hash FROM human_sessions')
      .all() as Array<{ id: string; token_hash: string }>;
    assert.ok(sessionRows.length >= 1);
    for (const row of sessionRows) {
      assert.notEqual(row.token_hash, exchanged.token);
      assert.equal(row.token_hash.length, 64);
    }
    inspectDb.close();

    // 5. Restart daemon on same SQLite DB: human session survives restart (Web session recovery),
    // while legacy plaintext token remains permanently invalid after restart.
    await daemon1.close();
    store1.close();

    const store2 = new QuestStore({ dbPath, seedDemo: false });
    const daemon2 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store2 });
    try {
      const legacyAfterRestart = await fetch(`${daemon2.baseUrl}/api/snapshot`, {
        headers: { Authorization: `Bearer ${legacySyntheticSecret}` },
      });
      assert.equal(legacyAfterRestart.status, 401, 'legacy token must remain revoked after restart');

      const humanClient = new QuestClient({
        baseUrl: daemon2.baseUrl,
        wsUrl: daemon2.wsUrl,
        token: exchanged.token,
        WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket,
      });
      const snap = await humanClient.getSnapshot();
      assert.ok(typeof snap.seq === 'number');

      // M1: Connect QuestClient WS, listen for unauthorized, and verify 4001 stops reconnect
      const unauthorizedReasons: string[] = [];
      humanClient.onUnauthorized((reason) => unauthorizedReasons.push(reason));
      const connectedPromise = new Promise<void>((resolve) => {
        const unsub = humanClient.onConnectionState((state) => {
          if (state === 'connected') {
            unsub();
            resolve();
          }
        });
      });
      humanClient.connect();
      await connectedPromise;

      // 6. Revoke human session: WS closes with 4001, client fires onUnauthorized and stops reconnecting.
      const revokeRes = await humanClient.revokeCurrentSession();
      assert.equal(revokeRes.revoked, true);
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(unauthorizedReasons.length >= 1, 'QuestClient must emit onUnauthorized on 4001');
      assert.equal(humanClient.getConnectionState(), 'disconnected');

      // Confirm client stays disconnected and does not reconnect
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(humanClient.getConnectionState(), 'disconnected');

      const afterRevoke = await fetch(`${daemon2.baseUrl}/api/snapshot`, {
        headers: { Authorization: `Bearer ${exchanged.token}` },
      });
      assert.equal(afterRevoke.status, 401);
    } finally {
      await daemon2.close();
      store2.close();
    }
  } finally {
    try {
      await daemon1.close();
    } catch {
      // Already closed after restart step
    }
    try {
      store1.close();
    } catch {
      // Already closed
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.5.0: Human GUI and scoped Agent share task operations with strict task isolation, MCP permission check, and WS sync', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const daemon = await startDaemonServer({ host: '127.0.0.1', port: 0, store });

  try {
    const humanClient = new QuestClient({
      baseUrl: daemon.baseUrl,
      wsUrl: daemon.wsUrl,
      token: daemon.token,
      WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket,
    });

    const taskA = await humanClient.createTask({
      clientMsgId: 'm350-create-a',
      title: '任务 A',
      description: '验证同权共享操作',
      roleId: 'role-codex',
    });
    const taskB = await humanClient.createTask({
      clientMsgId: 'm350-create-b',
      title: '任务 B',
      description: '验证跨任务隔离',
      roleId: 'role-codex',
    });

    // Subscribe human GUI WebSocket to observe real-time sync from Agent operation
    const observedEvents: QuestEvent[] = [];
    const ws = new WebSocket(`${daemon.wsUrl}?token=${encodeURIComponent(daemon.token)}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (data) => {
      observedEvents.push(JSON.parse(String(data)) as QuestEvent);
    });

    // 1. Human updates Task A status via existing GUI route (routed through unified engine)
    const humanUpdated = await humanClient.updateTaskStatus(taskA.id, { status: 'in_progress' });
    assert.equal(humanUpdated.status, 'in_progress');

    // 2. Human issues task-scoped grant for Task A only
    const grantRes = await humanClient.createAgentGrant({
      label: 'task-a-worker',
      scopeKind: 'task',
      taskId: taskA.id,
      allowedOperations: ['task.read_context', 'task.update_status', 'task.update_steps'],
      isolationBoundary: 'controlled_tool',
    });
    assert.ok(grantRes.token.startsWith('qag_'));

    // 3. Agent executes task.update_status on Task A -> succeeds and syncs to human GUI WS
    const agentExecA = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${grantRes.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.update_status',
        targetId: taskA.id,
        params: { status: 'waiting_human' },
        idempotencyKey: 'agent-status-1',
      }),
    });
    assert.equal(agentExecA.status, 200);
    const agentBodyA = (await agentExecA.json()) as ExecuteOperationResponse<Task>;
    assert.equal(agentBodyA.outcome, 'succeeded');
    assert.equal(agentBodyA.result?.status, 'waiting_human');

    // Wait briefly for WS broadcast
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(
      observedEvents.some(
        (ev) => ev.type === 'task.upserted' && ev.task.id === taskA.id && ev.task.status === 'waiting_human',
      ),
      'GUI WebSocket must observe Agent status update',
    );

    // 4. Same Agent executes task.update_steps on Task A -> succeeds
    const agentStepsA = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${grantRes.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.update_steps',
        targetId: taskA.id,
        params: {
          steps: [
            { title: '实现统一操作引擎', status: 'done', ownerRoleId: 'role-codex' },
            { title: '执行安全验收', status: 'in_progress', ownerRoleId: 'role-codex' },
          ],
        },
      }),
    });
    assert.equal(agentStepsA.status, 200);
    const stepsBody = (await agentStepsA.json()) as ExecuteOperationResponse<Task>;
    assert.equal(stepsBody.result?.steps.length, 2);

    // 5. Same Task-A-scoped Agent attempts to modify Task B -> DENIED (403 cross_task_scope_denied)
    const crossTaskRes = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${grantRes.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.update_status',
        targetId: taskB.id,
        params: { status: 'done' },
      }),
    });
    assert.equal(crossTaskRes.status, 403);
    const crossBody = (await crossTaskRes.json()) as { code: string };
    assert.equal(crossBody.code, 'cross_task_scope_denied');
    assert.equal(store.getTask(taskB.id)?.status, 'todo', 'Task B must remain unmodified');

    // 6. MCP tool visibility does NOT expand permissions: default channel-only session token cannot call quest_update_task_status
    const defaultSessionCtx = daemon.issueAgentToolContext(taskA.id, 'role-codex');
    const mcpDefault = new QuestChannelMcpServer(defaultSessionCtx.adapter, [defaultSessionCtx.toolToken]);
    const toolsList = (await mcpDefault.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })) as { result: { tools: Array<{ name: string }> } };
    assert.ok(toolsList.result.tools.some((t) => t.name === 'quest_update_task_status'));

    const deniedMcpCall = (await mcpDefault.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'quest_update_task_status',
        arguments: { status: 'done' },
      },
    })) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(deniedMcpCall.result.isError, true);
    assert.ok(deniedMcpCall.result.content[0].text.includes('operation_not_granted'));
    assert.equal(store.getTask(taskA.id)?.status, 'waiting_human');

    // 7. Explicitly granting task.update_status to agent_session allows MCP quest_update_task_status
    const grantedSessionCtx = daemon.issueAgentToolContext(taskA.id, 'role-codex', {
      allowedOperations: ['task.read_context', 'task.update_status'],
    });
    const mcpGranted = new QuestChannelMcpServer(grantedSessionCtx.adapter, [grantedSessionCtx.toolToken]);
    const allowedMcpCall = (await mcpGranted.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'quest_update_task_status',
        arguments: { status: 'done', idempotencyKey: 'mcp-done-1' },
      },
    })) as { result: { isError: boolean; structuredContent: Task } };
    assert.equal(allowedMcpCall.result.isError, false);
    assert.equal(allowedMcpCall.result.structuredContent.status, 'done');
    assert.equal(store.getTask(taskA.id)?.status, 'done');

    ws.close();
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.5.0: Approval-gated operation survives restart, binds exact params, blocks self-approval, deduplicates retries, and enforces revocation', async () => {
  const tmpDir = makeTempDir('quest-m350-apr-');
  const dbPath = path.join(tmpDir, 'quest.sqlite');

  const store1 = new QuestStore({ dbPath, seedDemo: false });
  const daemon1 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store1 });
  const humanToken = daemon1.token;

  let agentToken = '';
  let grantId = '';
  let approvalId = '';

  const createParams = {
    title: '审批通过后创建的任务',
    description: '验证参数绑定与重启恢复',
    tags: ['开发'],
    roleId: 'role-codex',
  };

  try {
    const human1 = new QuestClient({ baseUrl: daemon1.baseUrl, token: daemon1.token });

    const createdGrant = await human1.createAgentGrant({
      label: 'quest-planner-agent',
      scopeKind: 'quest',
      allowedOperations: ['task.create'],
    });
    agentToken = createdGrant.token;
    grantId = createdGrant.grant.id;

    // 1. Agent requests task.create -> requires human approval (202 pending_approval)
    const req1 = await fetch(`${daemon1.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.create',
        params: createParams,
        idempotencyKey: 'idem-agent-create-1',
      }),
    });
    assert.equal(req1.status, 202);
    const body1 = (await req1.json()) as ExecuteOperationResponse;
    assert.equal(body1.decision, 'require_approval');
    assert.equal(body1.outcome, 'pending_approval');
    assert.ok(body1.approval?.id);
    approvalId = body1.approval!.id;

    // 2. Agent attempts to self-approve -> DENIED (401)
    const selfApprove = await fetch(
      `${daemon1.baseUrl}/api/operation-approvals/${encodeURIComponent(approvalId)}/resolve`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${agentToken}`,
          'Content-Type': 'application/json',
          'X-Quest-Human': 'true',
        },
        body: JSON.stringify({ approved: true, note: 'self approve attempt' }),
      },
    );
    assert.equal(selfApprove.status, 401);
  } finally {
    await daemon1.close();
    store1.close();
  }

  // 3. Restart Daemon on same DB: pending approval and grant survive
  const store2 = new QuestStore({ dbPath, seedDemo: false });
  const daemon2 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store2 });

  try {
    const human2 = new QuestClient({ baseUrl: daemon2.baseUrl, token: humanToken });
    const pendingList = await human2.listOperationApprovals('pending');
    assert.ok(pendingList.some((t) => t.id === approvalId));

    // Human approves the ticket
    const approved = await human2.resolveOperationApproval(approvalId, {
      approved: true,
      note: '人工确认放行',
    });
    assert.equal(approved.status, 'approved');

    // 4. Agent mutates params after approval -> REJECTED (409 approval_params_mismatch)
    const mutatedRes = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.create',
        params: { ...createParams, title: '被篡改的标题' },
        idempotencyKey: 'idem-agent-create-1',
        approvalId,
      }),
    });
    assert.equal(mutatedRes.status, 409);
    const mutatedBody = (await mutatedRes.json()) as { code: string };
    assert.equal(mutatedBody.code, 'approval_params_mismatch');
    assert.equal(store2.getTasks().length, 0);

    // 5. Agent executes with exact original params & approvalId -> SUCCEEDS (200)
    const execRes = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.create',
        params: createParams,
        idempotencyKey: 'idem-agent-create-1',
        approvalId,
      }),
    });
    assert.equal(execRes.status, 200);
    const execBody = (await execRes.json()) as ExecuteOperationResponse<Task>;
    assert.equal(execBody.outcome, 'succeeded');
    assert.equal(execBody.result?.title, createParams.title);
    assert.equal(store2.getTasks().length, 1);

    // 6. Retry with identical idempotencyKey + params -> deduplicated (no second task)
    const retryRes = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.create',
        params: createParams,
        idempotencyKey: 'idem-agent-create-1',
        approvalId,
      }),
    });
    assert.equal(retryRes.status, 200);
    const retryBody = (await retryRes.json()) as ExecuteOperationResponse<Task>;
    assert.equal(retryBody.outcome, 'deduplicated');
    assert.equal(retryBody.deduplicated, true);
    assert.equal(retryBody.result?.id, execBody.result?.id);
    assert.equal(store2.getTasks().length, 1);

    // 7. Reusing same idempotencyKey with different params -> 409 idempotency_conflict
    const conflictRes = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.create',
        params: { ...createParams, title: '不同参数复用幂等键' },
        idempotencyKey: 'idem-agent-create-1',
      }),
    });
    assert.equal(conflictRes.status, 409);

    // 8. Reusing consumed approvalId with a new idempotencyKey -> 409 approval_already_consumed
    const reuseApprovalRes = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.create',
        params: createParams,
        idempotencyKey: 'idem-agent-create-2',
        approvalId,
      }),
    });
    assert.equal(reuseApprovalRes.status, 409);
    const reuseBody = (await reuseApprovalRes.json()) as { code: string };
    assert.equal(reuseBody.code, 'approval_already_consumed');

    // 9. Revoking grant immediately blocks future calls (401 grant_revoked)
    const revoked = await human2.revokeAgentGrant(grantId);
    assert.equal(revoked.revoked, true);

    const afterRevoke = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.create',
        params: createParams,
        idempotencyKey: 'idem-agent-create-3',
      }),
    });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await daemon2.close();
    store2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.5.0: Denies unisolated management capabilities to Agents, ignores spoofed headers/flags, and redacts secrets in audit log', async () => {
  const tmpDir = makeTempDir('quest-m350-sec-');
  const credsPath = path.join(tmpDir, 'credentials.json');
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    credentialsPath: credsPath,
  });

  try {
    const humanClient = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const task = await humanClient.createTask({
      clientMsgId: 'm350-sec-task',
      title: '安全边界验证任务',
      description: '验证拒绝路径与脱敏审计',
      roleId: 'role-codex',
    });

    // 1. Even human cannot grant humanOnly or requiresIsolatedManagementBoundary operations to an Agent
    for (const forbiddenOp of [
      'provider.gitlab.save_config',
      'auth.manage_grants',
      'task.resolve_approval',
    ] as const) {
      const badGrantRes = await fetch(`${daemon.baseUrl}/api/auth/grants`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          label: `forbidden-${forbiddenOp}`,
          scopeKind: 'quest',
          allowedOperations: [forbiddenOp],
        }),
      });
      assert.equal(badGrantRes.status, 403, `granting ${forbiddenOp} to Agent must be denied`);
    }

    // 2. Create a legitimate quest-scoped Agent grant for read/create only
    const agentGrant = await humanClient.createAgentGrant({
      label: 'same-os-agent',
      scopeKind: 'quest',
      allowedOperations: ['task.read_context'],
      isolationBoundary: 'same_os_user_unisolated',
    });

    // 3. Agent with spoofed client headers & body flags cannot call human-only or management operations
    const spoofHeaders = {
      Authorization: `Bearer ${agentGrant.token}`,
      'Content-Type': 'application/json',
      'X-Quest-Human': 'true',
      'X-Quest-Actor': 'human',
      'X-Forwarded-For': '127.0.0.1',
    };

    const spoofGitLabExec = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: spoofHeaders,
      body: JSON.stringify({
        operationId: 'provider.gitlab.save_config',
        params: {
          baseUrl: 'https://gitlab.example.test',
          projectId: '42',
          personalPat: 'synth_agent_injected_pat_111',
          isHuman: true,
        },
      }),
    });
    assert.equal(spoofGitLabExec.status, 403);
    const spoofExecBody = (await spoofGitLabExec.json()) as { code: string; auditId?: string };
    assert.equal(spoofExecBody.code, 'human_only_operation');
    assert.ok(spoofExecBody.auditId);

    const spoofGitLabDirect = await fetch(`${daemon.baseUrl}/api/providers/gitlab/config`, {
      method: 'PUT',
      headers: spoofHeaders,
      body: JSON.stringify({
        baseUrl: 'https://gitlab.example.test',
        projectId: '42',
        personalPat: 'synth_agent_direct_pat_222',
      }),
    });
    assert.equal(spoofGitLabDirect.status, 401);

    const spoofCreateGrant = await fetch(`${daemon.baseUrl}/api/auth/grants`, {
      method: 'POST',
      headers: spoofHeaders,
      body: JSON.stringify({
        label: 'self-escalate',
        scopeKind: 'quest',
        allowedOperations: ['task.update_status'],
      }),
    });
    assert.equal(spoofCreateGrant.status, 401);

    const spoofAuditRead = await fetch(`${daemon.baseUrl}/api/operations/audit`, {
      headers: spoofHeaders,
    });
    assert.equal(spoofAuditRead.status, 401);

    // Agent token CANNOT open human WebSocket stream
    const agentWs = new WebSocket(`${daemon.wsUrl}?token=${encodeURIComponent(agentGrant.token)}`);
    const wsCloseCode = await new Promise<number>((resolve) => {
      agentWs.once('close', (code) => resolve(code));
    });
    assert.equal(wsCloseCode, 4001);

    // 4. Human saves synthetic GitLab project & role bot config -> succeeds & audited with secrets strictly redacted
    const synthPat = 'synth_human_pat_987654';
    const synthOpPat = 'synth_human_op_pat_654321';
    const synthBot = 'synth_bot_token_123456';
    const synthBlockedBot = 'synth_blocked_bot_654321';
    await humanClient.saveGitLabConfig({
      baseUrl: 'https://gitlab.example.test',
      projectId: '99',
      roleBotTokens: { 'role-agy-coder': synthBot },
    });

    // 5. Human attempting to write non-empty personalPat via PUT /api/providers/gitlab/config -> 403, no echo, no partial write
    const rawBeforePatReject = fs.readFileSync(credsPath, 'utf8');
    const directPatReject = await fetch(`${daemon.baseUrl}/api/providers/gitlab/config`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        baseUrl: 'https://mutated.example.test',
        projectId: 'mutated-999',
        personalPat: synthPat,
        roleBotTokens: { 'role-agy-coder': synthBlockedBot },
      }),
    });
    assert.equal(directPatReject.status, 403);
    const directPatRejectText = await directPatReject.text();
    assert.ok(!directPatRejectText.includes(synthPat), 'PUT rejection must not echo personalPat');
    assert.ok(!directPatRejectText.includes(synthBlockedBot), 'PUT rejection must not echo roleBotTokens');
    assert.equal(fs.readFileSync(credsPath, 'utf8'), rawBeforePatReject, 'PUT rejection must not partially write');

    // 6. Human attempting to write non-empty personalPat via POST /api/operations/execute -> 403, no echo, no partial write
    const opPatReject = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'provider.gitlab.save_config',
        params: {
          baseUrl: 'https://mutated-op.example.test',
          projectId: 'mutated-op-999',
          personalPat: synthOpPat,
          roleBotTokens: { 'role-agy-coder': synthBlockedBot },
        },
      }),
    });
    assert.equal(opPatReject.status, 403);
    const opPatRejectBody = (await opPatReject.json()) as { error: string; code: string; auditId?: string };
    assert.equal(opPatRejectBody.code, 'personal_pat_retired');
    assert.ok(!JSON.stringify(opPatRejectBody).includes(synthOpPat), 'operations/execute rejection must not echo personalPat');
    assert.ok(opPatRejectBody.auditId);
    assert.equal(fs.readFileSync(credsPath, 'utf8'), rawBeforePatReject, 'operations/execute rejection must not partially write');

    const auditEntries = await humanClient.listOperationAudit({ limit: 50 });
    assert.ok(auditEntries.length >= 6);
    assert.ok(
      auditEntries.some(
        (e) =>
          e.operationId === 'provider.gitlab.save_config' &&
          e.actorKind === 'external_agent' &&
          e.decision === 'deny' &&
          e.outcome === 'denied',
      ),
    );
    const humanGitLabAudit = auditEntries.find(
      (e) =>
        e.operationId === 'provider.gitlab.save_config' &&
        e.actorKind === 'human' &&
        e.outcome === 'succeeded',
    );
    assert.ok(humanGitLabAudit);
    assert.equal(humanGitLabAudit.paramsSummary?.roleBotTokens, '[REDACTED]');

    const humanDeniedPatAudits = auditEntries.filter(
      (e) =>
        e.operationId === 'provider.gitlab.save_config' &&
        e.actorKind === 'human' &&
        e.outcome === 'denied' &&
        e.reasonCode === 'personal_pat_retired',
    );
    assert.equal(humanDeniedPatAudits.length, 2);
    for (const deniedAudit of humanDeniedPatAudits) {
      assert.equal(deniedAudit.paramsSummary?.personalPat, '[REDACTED]');
      assert.equal(deniedAudit.paramsSummary?.roleBotTokens, '[REDACTED]');
    }

    // Confirm ZERO raw synthetic secrets or bearer tokens leaked anywhere in audit entries
    const serializedAudit = JSON.stringify(auditEntries);
    for (const forbidden of [
      synthPat,
      synthOpPat,
      synthBot,
      synthBlockedBot,
      'synth_agent_injected_pat_111',
      'synth_agent_direct_pat_222',
      agentGrant.token,
      daemon.token,
      daemon.bootstrapCode,
    ]) {
      assert.ok(
        !serializedAudit.includes(forbidden),
        `Audit log must not leak secret: ${forbidden.slice(0, 12)}...`,
      );
    }

    // Sanity check: task still exists and untouched
    assert.equal(store.getTask(task.id)?.title, '安全边界验证任务');
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.5.0 review regressions (M2 & M3): strict task.create idempotency, persistent approval-key binding, sync throw audit, post-consume failure state, and approval denial attribution', async () => {
  const tmpDir = makeTempDir('quest-m350-m2m3-');
  const dbPath = path.join(tmpDir, 'quest.sqlite');

  const store1 = new QuestStore({ dbPath, seedDemo: false });
  const daemon1 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store1 });
  const humanToken = daemon1.token;

  let agentToken = '';
  let ticket1Id = '';
  let ticket2Id = '';
  let badTitleTicketId = '';

  const paramsA = {
    title: '审批任务 A',
    description: '首次参数',
    tags: ['开发'],
    roleId: 'role-codex',
  };
  const paramsB = {
    title: '审批任务 B',
    description: '篡改参数',
    tags: ['开发'],
    roleId: 'role-codex',
  };

  try {
    const human1 = new QuestClient({ baseUrl: daemon1.baseUrl, token: daemon1.token });

    // M2 #1: POST /api/tasks with same clientMsgId & different title MUST return 409 idempotency_conflict
    const createA = await fetch(`${daemon1.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemon1.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        clientMsgId: 'human-create-key-1',
        title: '人类任务 A',
        description: 'desc A',
        roleId: 'role-codex',
      }),
    });
    assert.equal(createA.status, 201);
    const taskA = (await createA.json()) as Task;

    const createConflict = await fetch(`${daemon1.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemon1.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        clientMsgId: 'human-create-key-1',
        title: '人类任务 B',
        description: 'desc A',
        roleId: 'role-codex',
      }),
    });
    assert.equal(createConflict.status, 409, 'same clientMsgId with different title must return 409');

    const createRetrySame = await fetch(`${daemon1.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${daemon1.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        clientMsgId: 'human-create-key-1',
        title: '人类任务 A',
        description: 'desc A',
        roleId: 'role-codex',
      }),
    });
    assert.equal(createRetrySame.status, 200);
    const taskARetry = (await createRetrySame.json()) as Task;
    assert.equal(taskARetry.id, taskA.id);

    // M3 #1: Synchronous handler throw (invalid status) MUST still write a failed audit record
    const badStatusRes = await fetch(`${daemon1.baseUrl}/api/tasks/${encodeURIComponent(taskA.id)}/status`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${daemon1.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'not_a_real_status' }),
    });
    assert.equal(badStatusRes.status, 400);
    const auditsAfterBadStatus = await human1.listOperationAudit({
      operationId: 'task.update_status',
      targetId: taskA.id,
      limit: 10,
    });
    assert.ok(
      auditsAfterBadStatus.some(
        (a) => a.outcome === 'failed' && a.reasonCode === 'invalid_task_status',
      ),
      'synchronous handler throw must be recorded in operation_audit_log',
    );

    // Issue quest-scoped Agent grant for task.create
    const grant = await human1.createAgentGrant({
      label: 'm2m3-agent',
      scopeKind: 'quest',
      allowedOperations: ['task.create'],
    });
    agentToken = grant.token;

    // M2 #2: Agent requests task.create with key-1 + paramsA -> 202 pending ticket1
    const r1 = await fetch(`${daemon1.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'task.create',
        params: paramsA,
        idempotencyKey: 'agent-apr-key-1',
      }),
    });
    assert.equal(r1.status, 202);
    const b1 = (await r1.json()) as ExecuteOperationResponse;
    ticket1Id = b1.approval!.id;

    // Same key-1 with mutated paramsB while pending -> 409 idempotency_conflict (NO second ticket)
    const rConflictPending = await fetch(`${daemon1.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'task.create',
        params: paramsB,
        idempotencyKey: 'agent-apr-key-1',
      }),
    });
    assert.equal(rConflictPending.status, 409);

    // Same key-1 with same paramsA while pending -> returns same ticket1 (deduplicated)
    const rSamePending = await fetch(`${daemon1.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'task.create',
        params: paramsA,
        idempotencyKey: 'agent-apr-key-1',
      }),
    });
    assert.equal(rSamePending.status, 202);
    const bSamePending = (await rSamePending.json()) as ExecuteOperationResponse;
    assert.equal(bSamePending.approval!.id, ticket1Id);
    assert.equal(bSamePending.deduplicated, true);

    // M3 #2: Agent trying /api/operation-approvals/:id/resolve MUST be audited as task.resolve_approval
    const selfApproveRes = await fetch(
      `${daemon1.baseUrl}/api/operation-approvals/${encodeURIComponent(ticket1Id)}/resolve`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved: true }),
      },
    );
    assert.equal(selfApproveRes.status, 401);
    const resolveAudits = await human1.listOperationAudit({
      operationId: 'task.resolve_approval',
      limit: 10,
    });
    assert.ok(
      resolveAudits.some(
        (a) =>
          a.actorKind === 'external_agent' &&
          a.decision === 'deny' &&
          a.reasonCode === 'human_endpoint_agent_denied',
      ),
      'denied /api/operation-approvals/:id/resolve must be attributed to task.resolve_approval',
    );

    // Create a second distinct request (key-2) that human will REJECT
    const r2 = await fetch(`${daemon1.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'task.create',
        params: { ...paramsA, title: '将被拒绝的任务' },
        idempotencyKey: 'agent-apr-key-2',
      }),
    });
    assert.equal(r2.status, 202);
    ticket2Id = ((await r2.json()) as ExecuteOperationResponse).approval!.id;

    // Create a third request (key-3) with empty title to test post-consume synchronous failure
    const r3 = await fetch(`${daemon1.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'task.create',
        params: { title: '   ', description: 'will fail synchronously after consume' },
        idempotencyKey: 'agent-apr-key-3',
      }),
    });
    assert.equal(r3.status, 202);
    badTitleTicketId = ((await r3.json()) as ExecuteOperationResponse).approval!.id;

    // Human approves ticket1 & badTitleTicket, rejects ticket2
    await human1.resolveOperationApproval(ticket1Id, { approved: true });
    await human1.resolveOperationApproval(ticket2Id, { approved: false, note: '不需要' });
    await human1.resolveOperationApproval(badTitleTicketId, { approved: true });
  } finally {
    await daemon1.close();
    store1.close();
  }

  // Restart daemon to verify persistence across restarts
  const store2 = new QuestStore({ dbPath, seedDemo: false });
  const daemon2 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store2 });

  try {
    const human2 = new QuestClient({ baseUrl: daemon2.baseUrl, token: humanToken });

    // M2 #3: Retrying key-1 WITHOUT approvalId after ticket1 is approved MUST return ticket1 (status=approved), NOT create a new pending ticket!
    const retryApprovedNoId = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'task.create',
        params: paramsA,
        idempotencyKey: 'agent-apr-key-1',
      }),
    });
    assert.equal(retryApprovedNoId.status, 202);
    const retryApprovedBody = (await retryApprovedNoId.json()) as ExecuteOperationResponse;
    assert.equal(retryApprovedBody.approval?.id, ticket1Id);
    assert.equal(retryApprovedBody.approval?.status, 'approved');
    assert.equal(retryApprovedBody.deduplicated, true);

    // M2 #4: Retrying rejected key-2 WITHOUT approvalId MUST return 409 approval_rejected (never creates new pending ticket)
    const retryRejected = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'task.create',
        params: { ...paramsA, title: '将被拒绝的任务' },
        idempotencyKey: 'agent-apr-key-2',
      }),
    });
    assert.equal(retryRejected.status, 409);
    const retryRejectedBody = (await retryRejected.json()) as { code: string };
    assert.equal(retryRejectedBody.code, 'approval_rejected');

    // M3 #3: Executing approved badTitleTicket fails synchronously -> ticket transitions to 'failed' (not stuck in 'consumed') and records failed audit!
    const execBadTitle = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'task.create',
        params: { title: '   ', description: 'will fail synchronously after consume' },
        idempotencyKey: 'agent-apr-key-3',
        approvalId: badTitleTicketId,
      }),
    });
    assert.equal(execBadTitle.status, 400);
    const failedTicket = store2.getOperationApproval(badTitleTicketId);
    assert.equal(failedTicket?.status, 'failed', 'post-consume sync failure must mark approval ticket failed');
    const failedAudits = await human2.listOperationAudit({ operationId: 'task.create', limit: 20 });
    assert.ok(
      failedAudits.some(
        (a) => a.approvalId === badTitleTicketId && a.outcome === 'failed' && a.reasonCode === 'invalid_arguments',
      ),
      'post-consume sync failure must be audited with approvalId',
    );
  } finally {
    await daemon2.close();
    store2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.5.0 round-2 review B1: strips Quest credentials from Codex/ACP/Pi start & listModels env and restricts explicit pairing credential to exchange only', async () => {
  const tmpDir = makeTempDir('quest-m350-r2-b1-');
  const envLogPath = path.join(tmpDir, 'env-probe.jsonl');
  const fakeScriptPath = path.join(tmpDir, 'fake-runtime.mjs');

  fs.writeFileSync(
    fakeScriptPath,
    `import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.argv[2] || 'codex';
const logPath = process.argv[3];
const leaked = Object.keys(process.env).filter((k) =>
  /^QUEST_.*(TOKEN|SECRET|CREDENTIAL|BOOTSTRAP)$/i.test(k),
);
fs.appendFileSync(logPath, JSON.stringify({ mode, leaked }) + '\\n');

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (mode === 'pi') {
    process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data: {} }) + '\\n');
    return;
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1' } } }) + '\\n');
  } else if (msg.method === 'model/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'm1', displayName: 'M1' }] } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-1', models: { availableModels: [{ modelId: 'm1', name: 'M1' }] } } }) + '\\n');
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`,
    'utf8',
  );

  const prevPairingEnv = process.env.QUEST_PAIRING_TOKEN;
  const prevToolEnv = process.env.QUEST_TOOL_TOKEN;
  const synthEnvVal = ['synth', 'env', 'probe', '1'].join('_');
  process.env.QUEST_PAIRING_TOKEN = synthEnvVal;
  process.env.QUEST_TOOL_TOKEN = synthEnvVal;

  const explicitCode = ['synth', 'exchange', 'only', 'code'].join('_');
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false, pairingToken: explicitCode });
  const daemon = await startDaemonServer({ host: '127.0.0.1', port: 0, store });

  try {
    // 1. Verify runtime start + model discovery across Codex, ACP, and Pi never inherit QUEST_*_TOKEN
    const dummyTask: Task = {
      id: 'task-env-probe',
      code: '#901',
      tags: [],
      title: 'Env Probe',
      description: '',
      status: 'todo',
      cwd: tmpDir,
      participants: [],
      steps: [],
      artifacts: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const noopCb = {
      onStatus: () => {},
      onDelta: () => {},
      onProcess: () => {},
      onApprovalRequest: async () => false,
      onExternalSessionId: () => {},
    };

    const codex = new CodexRuntime();
    const codexRole = {
      id: 'role-codex-probe',
      name: 'Codex Probe',
      runtimeKind: 'codex' as const,
      command: process.execPath,
      args: [fakeScriptPath, 'codex', envLogPath],
    };
    const codexHandle = await codex.start(dummyTask, codexRole, noopCb);
    codexHandle.stop();
    await codex.listModels(codexRole, tmpDir);

    const acp = new AcpAgentRuntime();
    const acpRole = {
      id: 'role-acp-probe',
      name: 'ACP Probe',
      runtimeKind: 'acp' as const,
      command: process.execPath,
      args: [fakeScriptPath, 'acp', envLogPath],
    };
    const acpHandle = await acp.start(dummyTask, acpRole, noopCb);
    acpHandle.stop();
    await acp.listModels(acpRole, tmpDir);

    const pi = new PiRpcAgentRuntime();
    const piRole = {
      id: 'role-pi-probe',
      name: 'Pi Probe',
      runtimeKind: 'pi-rpc' as const,
      command: process.execPath,
      args: [fakeScriptPath, 'pi', envLogPath],
    };
    const piHandle = await pi.start(dummyTask, piRole, noopCb);
    // Wait briefly for the Pi subprocess to write its env probe line before stopping it
    const waitStart = Date.now();
    while (Date.now() - waitStart < 2000) {
      const lines = fs.existsSync(envLogPath)
        ? fs.readFileSync(envLogPath, 'utf8').trim().split('\n').filter(Boolean)
        : [];
      if (lines.length >= 5) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    piHandle.stop();

    const probeLines = fs
      .readFileSync(envLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { mode: string; leaked: string[] });
    assert.equal(probeLines.length, 5, 'must probe Codex start/listModels, ACP start/listModels, and Pi start');
    for (const entry of probeLines) {
      assert.deepEqual(entry.leaked, [], `runtime ${entry.mode} must not inherit Quest credential env vars`);
    }

    // 2. Explicit pairing code is exchange-only: NEVER accepted as direct HTTP or WS Bearer
    assert.notEqual(daemon.token, explicitCode);
    assert.ok(daemon.token.startsWith('qhs_'), 'daemon.token must be an independent revocable human session');

    const directHttpRes = await fetch(`${daemon.baseUrl}/api/snapshot`, {
      headers: { Authorization: `Bearer ${explicitCode}` },
    });
    assert.equal(directHttpRes.status, 401, 'explicit pairing credential must not work as direct HTTP Bearer');

    const directWs = new WebSocket(`${daemon.wsUrl}?token=${encodeURIComponent(explicitCode)}`);
    const directWsCode = await new Promise<number>((resolve) => {
      directWs.once('close', (code) => resolve(code));
    });
    assert.equal(directWsCode, 4001, 'explicit pairing credential must not work as direct WS token');

    // 3. Exchange explicit pairing code -> gets revocable human session, and daemon.token is also revocable
    const exchanged = await QuestClient.exchangeLocalBootstrap(daemon.baseUrl, {
      code: explicitCode,
      label: 'explicit-exchange-test',
    });
    assert.ok(exchanged.token.startsWith('qhs_'));
    const exchangedClient = new QuestClient({ baseUrl: daemon.baseUrl, token: exchanged.token });
    await exchangedClient.getSnapshot();
    assert.equal((await exchangedClient.revokeCurrentSession()).revoked, true);

    const daemonClient = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    assert.equal((await daemonClient.revokeCurrentSession()).revoked, true);
    const revokedDaemonRes = await fetch(`${daemon.baseUrl}/api/snapshot`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    assert.equal(revokedDaemonRes.status, 401);
  } finally {
    if (prevPairingEnv === undefined) delete process.env.QUEST_PAIRING_TOKEN;
    else process.env.QUEST_PAIRING_TOKEN = prevPairingEnv;
    if (prevToolEnv === undefined) delete process.env.QUEST_TOOL_TOKEN;
    else process.env.QUEST_TOOL_TOKEN = prevToolEnv;
    await daemon.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.5.0 round-2 review M2a & M2b: approval reverse-checks original idempotency key and cross-route clientMsgId conflicts bidirectionally across restart', async () => {
  const tmpDir = makeTempDir('quest-m350-r2-m2-');
  const dbPath = path.join(tmpDir, 'quest.sqlite');

  const store1 = new QuestStore({ dbPath, seedDemo: false });
  const daemon1 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store1 });
  const humanToken = daemon1.token;

  let agentToken = '';
  let approvalId = '';
  let createdTaskXId = '';
  const aprParams = {
    title: 'M2a 审批任务',
    description: '验证审批票据反向核对原幂等键',
    tags: ['开发'],
    roleId: 'role-codex',
  };

  try {
    const human1 = new QuestClient({ baseUrl: daemon1.baseUrl, token: humanToken });

    // M2a setup: request approval with key-A, human approves
    const grant = await human1.createAgentGrant({
      label: 'm2a-agent',
      scopeKind: 'quest',
      allowedOperations: ['task.create'],
    });
    agentToken = grant.token;

    const reqA = await fetch(`${daemon1.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'task.create',
        params: aprParams,
        idempotencyKey: 'm2a-key-A',
      }),
    });
    assert.equal(reqA.status, 202);
    approvalId = ((await reqA.json()) as ExecuteOperationResponse).approval!.id;
    await human1.resolveOperationApproval(approvalId, { approved: true });

    // M2b setup (Order 1): POST /api/tasks with key X -> 201, then POST /api/agent-groups with same key X -> 409
    const taskXRes = await fetch(`${daemon1.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${humanToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientMsgId: 'm2b-key-X',
        title: 'Task X',
        description: 'bidirectional conflict test',
        roleId: 'role-codex',
      }),
    });
    assert.equal(taskXRes.status, 201);
    createdTaskXId = ((await taskXRes.json()) as Task).id;

    const groupWithX = await fetch(`${daemon1.baseUrl}/api/agent-groups`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${humanToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientMsgId: 'm2b-key-X',
        name: 'Conflict Group',
        members: [{ roleId: 'role-codex' }],
      }),
    });
    assert.equal(groupWithX.status, 409, 'POST /api/agent-groups reusing POST /api/tasks clientMsgId must return 409');

    // M2b reverse order (Order 2): POST /api/agent-groups with key Z -> 201, then POST /api/tasks with key Z -> 409
    const groupZ = await fetch(`${daemon1.baseUrl}/api/agent-groups`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${humanToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientMsgId: 'm2b-key-Z',
        name: 'Group Z',
        members: [{ roleId: 'role-codex' }],
      }),
    });
    assert.equal(groupZ.status, 201);

    const taskWithZ = await fetch(`${daemon1.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${humanToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientMsgId: 'm2b-key-Z',
        title: 'Task Z Conflict',
        description: 'must conflict',
        roleId: 'role-codex',
      }),
    });
    assert.equal(taskWithZ.status, 409, 'POST /api/tasks reusing POST /api/agent-groups clientMsgId must return 409');
  } finally {
    await daemon1.close();
    store1.close();
  }

  // Restart Daemon to verify BOTH M2a and M2b across restart!
  const store2 = new QuestStore({ dbPath, seedDemo: false });
  const daemon2 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store2 });

  try {
    // M2a: Submitting approved ticket with UNUSED key-B MUST fail 409 WITHOUT consuming ticket
    const wrongKeyRes = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'task.create',
        params: aprParams,
        idempotencyKey: 'm2a-key-B-unused',
        approvalId,
      }),
    });
    assert.equal(wrongKeyRes.status, 409, 'wrong idempotencyKey with approved ticket must return 409');
    assert.equal(
      store2.getOperationApproval(approvalId)?.status,
      'approved',
      'rejected wrong-key attempt must NOT consume the approved ticket',
    );

    // Original key-A executes cleanly (200) and subsequent retry returns the same deduplicated result (200)
    const execKeyA = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'task.create',
        params: aprParams,
        idempotencyKey: 'm2a-key-A',
        approvalId,
      }),
    });
    assert.equal(execKeyA.status, 200);
    const execBodyA = (await execKeyA.json()) as ExecuteOperationResponse<Task>;
    assert.equal(execBodyA.outcome, 'succeeded');

    const retryKeyA = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'task.create',
        params: aprParams,
        idempotencyKey: 'm2a-key-A',
      }),
    });
    assert.equal(retryKeyA.status, 200);
    const retryBodyA = (await retryKeyA.json()) as ExecuteOperationResponse<Task>;
    assert.equal(retryBodyA.outcome, 'deduplicated');
    assert.equal(retryBodyA.result?.id, execBodyA.result?.id);

    // M2b across restart: agent-groups still 409 on X, original Task X retry still 200, mutated Task Y still 409
    const groupWithXAfterRestart = await fetch(`${daemon2.baseUrl}/api/agent-groups`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${humanToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientMsgId: 'm2b-key-X',
        name: 'Conflict Group After Restart',
        members: [{ roleId: 'role-codex' }],
      }),
    });
    assert.equal(groupWithXAfterRestart.status, 409);

    const retryTaskX = await fetch(`${daemon2.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${humanToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientMsgId: 'm2b-key-X',
        title: 'Task X',
        description: 'bidirectional conflict test',
        roleId: 'role-codex',
      }),
    });
    assert.equal(retryTaskX.status, 200);
    assert.equal(((await retryTaskX.json()) as Task).id, createdTaskXId);

    const mutatedTaskX = await fetch(`${daemon2.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${humanToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientMsgId: 'm2b-key-X',
        title: 'Task X Mutated',
        description: 'bidirectional conflict test',
        roleId: 'role-codex',
      }),
    });
    assert.equal(mutatedTaskX.status, 409, 'mutated params on POST /api/tasks after restart must still 409');
  } finally {
    await daemon2.close();
    store2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('B1: redactParamsForAudit preserves targetPath/rootPath while redacting PAT, password, Quest tokens, and URL credentials', () => {
  const redacted = redactParamsForAudit({
    remoteUrl: 'https://alice:super-secret-pw@git.example.com/org/private.git',
    targetPath: '/tmp/workspace/repo',
    rootPath: '/tmp/workspace/existing',
    leakedPath: '/tmp/workspace/qag_SYNTHETICPLACEHOLDER',
    personalPat: 'glpat-1234567890',
    pat: 'plain-pat-value',
    gitlab_pat: 'another-pat',
    password: 'my-password',
  });

  assert.equal(redacted?.targetPath, '/tmp/workspace/repo');
  assert.equal(redacted?.rootPath, '/tmp/workspace/existing');
  assert.equal(redacted?.leakedPath, '/tmp/workspace/[REDACTED]');
  assert.equal(redacted?.remoteUrl, 'https://[REDACTED]@git.example.com/org/private.git');
  assert.equal(redacted?.personalPat, '[REDACTED]');
  assert.equal(redacted?.pat, '[REDACTED]');
  assert.equal(redacted?.gitlab_pat, '[REDACTED]');
  assert.equal(redacted?.password, '[REDACTED]');
});

test('M1: concurrent daemon on same SQLite preserves live executing ticket through failure/success while dead executor recovers to interrupted', async () => {
  const tmpDir = makeTempDir('quest-m1-live-vs-dead-');
  const dbPath = path.join(tmpDir, 'quest.sqlite');
  const clonesDir = path.join(tmpDir, 'clones');
  fs.mkdirSync(clonesDir, { recursive: true });

  // 1. Codex repro: daemon1 holds gitCloneRunner -> executing -> daemon2 starts on SAME DB -> stays executing -> daemon1 fails -> failed!
  let releaseFailClone!: () => void;
  let enteredFailClone!: () => void;
  const failCloneEntered = new Promise<void>((resolve) => {
    enteredFailClone = resolve;
  });
  const failCloneGate = new Promise<void>((resolve) => {
    releaseFailClone = resolve;
  });

  const store1 = new QuestStore({ dbPath, seedDemo: false });
  const daemon1 = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store: store1,
    gitCloneRunner: async () => {
      enteredFailClone();
      await failCloneGate;
      const err = new Error('fatal: simulated clone failure after second daemon boot') as Error & {
        stderr?: string;
      };
      err.stderr = 'fatal: simulated clone failure';
      throw err;
    },
  });

  let store2: QuestStore | null = null;
  let daemon2: Awaited<ReturnType<typeof startDaemonServer>> | null = null;
  try {
    const human1 = new QuestClient({ baseUrl: daemon1.baseUrl, token: daemon1.token });
    const grantRes = await human1.createAgentGrant({
      label: 'M1 Concurrent Agent',
      scopeKind: 'quest',
      allowedOperations: ['project.clone'],
    });
    const agentToken = grantRes.token;
    const cloneTarget = path.join(clonesDir, 'fail-target');

    const reqRes = await fetch(`${daemon1.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'project.clone',
        params: {
          remoteUrl: 'https://synthetic.example.test/org/repo.git',
          targetPath: cloneTarget,
          name: 'M1 Live Fail',
        },
        idempotencyKey: 'm1-live-fail-1',
      }),
    });
    assert.equal(reqRes.status, 202);
    const reqBody = (await reqRes.json()) as ExecuteOperationResponse;
    const approvalId = reqBody.approval!.id;

    await human1.resolveOperationApproval(approvalId, { approved: true });

    // Start slow execution on daemon1
    const execPromise = fetch(`${daemon1.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationId: 'project.clone',
        params: {
          remoteUrl: 'https://synthetic.example.test/org/repo.git',
          targetPath: cloneTarget,
          name: 'M1 Live Fail',
        },
        idempotencyKey: 'm1-live-fail-1',
        approvalId,
      }),
    });
    await failCloneEntered;
    assert.equal(store1.getOperationApproval(approvalId)?.status, 'executing');

    // Boot a SECOND daemon on the SAME SQLite DB while daemon1 is closing with an in-flight execution!
    const closing1 = daemon1.close();
    store2 = new QuestStore({ dbPath, seedDemo: false });
    daemon2 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store2 });
    assert.equal(
      store2.getOperationApproval(approvalId)?.status,
      'executing',
      'second daemon on same DB must NOT clobber in-flight executing ticket while daemon1 is closing',
    );

    // Release daemon1 runner to fail -> ticket must finish as 'failed' (NOT stuck in 'interrupted')
    releaseFailClone();
    const execRes = await execPromise;
    assert.ok(execRes.status >= 400);
    await closing1;
    assert.equal(
      store1.getOperationApproval(approvalId)?.status,
      'failed',
      'failed live execution during graceful close must transition cleanly from executing to failed',
    );
  } finally {
    if (daemon2) await daemon2.close();
    store2?.close();
    await daemon1.close().catch(() => {});
    store1.close();
  }

  // 2. Truly dead executor (exited OS PID -> ESRCH & legacy null-pid row) MUST recover to 'interrupted' and block replay
  const storeDead1 = new QuestStore({ dbPath, seedDemo: false });
  const engineDead1 = new QuestOperationEngine(storeDead1);
  const caller = {
    kind: 'external_agent' as const,
    principalId: 'grant:m1-dead',
    displayName: 'Dead Executor Agent',
    entry: 'agent_api' as const,
    scope: { kind: 'quest' as const },
    allowedOperations: ['project.clone' as const],
    isolationBoundary: 'controlled_tool' as const,
  };

  try {
    const req = await engineDead1.execute({
      caller,
      operationId: 'project.clone',
      params: { remoteUrl: 'https://example.com/a.git', targetPath: '/tmp/m1-dead', name: 'M1 Dead' },
      idempotencyKey: 'm1-dead-1',
    });
    const deadTicket = req.approval!;
    storeDead1.resolveOperationApproval(deadTicket.id, true, 'human:test');
    // Claim with a non-existent OS PID (guaranteed ESRCH) to simulate a crashed child daemon process
    storeDead1.consumeOperationApproval(deadTicket.id, { pid: 999_999_999, instanceId: 'crashed-inst' });
    assert.equal(storeDead1.getOperationApproval(deadTicket.id)?.status, 'executing');
    engineDead1.dispose();

    // Also create a legacy executing row with NULL executor_pid/instance_id for historical compatibility
    const legacyTicket = storeDead1.createOperationApproval({
      operationId: 'project.clone',
      requesterKind: 'external_agent',
      requesterId: 'grant:legacy',
      requesterName: 'Legacy Agent',
      scopeKind: 'quest',
      paramsFingerprint: 'legacyfp1234',
      paramsSummary: { remoteUrl: 'https://example.com/l.git', targetPath: '/tmp/legacy' },
    });
    storeDead1.resolveOperationApproval(legacyTicket.id, true, 'human:test');
    storeDead1.consumeOperationApproval(legacyTicket.id); // NULL pid/instanceId

    const storeDead2 = new QuestStore({ dbPath, seedDemo: false });
    const engineDead2 = new QuestOperationEngine(storeDead2);
    try {
      assert.equal(storeDead2.getOperationApproval(deadTicket.id)?.status, 'interrupted');
      assert.equal(
        storeDead2.getOperationApproval(deadTicket.id)?.note,
        'daemon_restarted_during_execution',
      );
      assert.equal(storeDead2.getOperationApproval(legacyTicket.id)?.status, 'interrupted');

      await assert.rejects(
        () =>
          engineDead2.execute({
            caller,
            operationId: 'project.clone',
            params: { remoteUrl: 'https://example.com/a.git', targetPath: '/tmp/m1-dead', name: 'M1 Dead' },
            idempotencyKey: 'm1-dead-1',
            approvalId: deadTicket.id,
          }),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: string }).code === 'approval_execution_interrupted',
      );
    } finally {
      engineDead2.dispose();
      storeDead2.close();
    }
  } finally {
    storeDead1.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('B2: slow approved operation reports executing mid-flight before transitioning to succeeded or failed', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const engine = new QuestOperationEngine(store);
  const caller = {
    kind: 'external_agent' as const,
    principalId: 'grant:slow-test',
    displayName: 'Slow Test Agent',
    entry: 'agent_api' as const,
    scope: { kind: 'quest' as const },
    allowedOperations: ['project.clone' as const],
    isolationBoundary: 'controlled_tool' as const,
  };

  let releaseSuccess!: () => void;
  let releaseFail!: () => void;
  let inSuccessHandler!: () => void;
  let inFailHandler!: () => void;
  const enteredSuccess = new Promise<void>((resolve) => {
    inSuccessHandler = resolve;
  });
  const enteredFail = new Promise<void>((resolve) => {
    inFailHandler = resolve;
  });

  engine.registerHandler('project.clone', async (ctx: { params: Record<string, unknown> }) => {
    if (ctx.params.name === 'slow-ok') {
      inSuccessHandler();
      await new Promise<void>((resolve) => {
        releaseSuccess = resolve;
      });
      return { id: 'proj_slow_ok' };
    }
    inFailHandler();
    await new Promise<void>((resolve) => {
      releaseFail = resolve;
    });
    throw new Error('git clone failed after delay');
  });

  try {
    // 1. Slow success path: pending -> approved -> executing (mid-flight) -> succeeded
    const reqOk = await engine.execute({
      caller,
      operationId: 'project.clone',
      params: { remoteUrl: 'https://example.com/a.git', targetPath: '/tmp/ok', name: 'slow-ok' },
      idempotencyKey: 'slow-ok-1',
    });
    assert.equal(reqOk.outcome, 'pending_approval');
    const okId = reqOk.approval!.id;
    assert.equal(reqOk.approval!.paramsSummary?.targetPath, '/tmp/ok');

    store.resolveOperationApproval(okId, true, 'human:test');
    assert.equal(store.getOperationApproval(okId)?.status, 'approved');

    const okPromise = engine.execute({
      caller,
      operationId: 'project.clone',
      params: { remoteUrl: 'https://example.com/a.git', targetPath: '/tmp/ok', name: 'slow-ok' },
      idempotencyKey: 'slow-ok-1',
      approvalId: okId,
    });
    await enteredSuccess;
    assert.equal(
      store.getOperationApproval(okId)?.status,
      'executing',
      'ticket must be executing (not succeeded/consumed) while handler is in flight',
    );
    releaseSuccess();
    const okResult = await okPromise;
    assert.equal(okResult.outcome, 'succeeded');
    assert.equal(okResult.approval?.status, 'succeeded');
    assert.equal(store.getOperationApproval(okId)?.status, 'succeeded');

    // 2. Slow failure path: pending -> approved -> executing (mid-flight) -> failed
    const reqFail = await engine.execute({
      caller,
      operationId: 'project.clone',
      params: { remoteUrl: 'https://example.com/b.git', targetPath: '/tmp/fail', name: 'slow-fail' },
      idempotencyKey: 'slow-fail-1',
    });
    const failId = reqFail.approval!.id;
    store.resolveOperationApproval(failId, true, 'human:test');

    const failPromise = engine.execute({
      caller,
      operationId: 'project.clone',
      params: { remoteUrl: 'https://example.com/b.git', targetPath: '/tmp/fail', name: 'slow-fail' },
      idempotencyKey: 'slow-fail-1',
      approvalId: failId,
    });
    await enteredFail;
    assert.equal(
      store.getOperationApproval(failId)?.status,
      'executing',
      'failing ticket must report executing while still running',
    );
    releaseFail();
    await assert.rejects(() => failPromise, /git clone failed after delay/);
    assert.equal(store.getOperationApproval(failId)?.status, 'failed');
  } finally {
    store.close();
  }
});
