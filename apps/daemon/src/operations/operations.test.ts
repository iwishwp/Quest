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
import { startDaemonServer } from '../server.js';
import { QuestStore } from '../store.js';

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

    // 4. Verify SQLite contains NO raw plaintext pairing_token and NO raw human session token.
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    const legacyRow = inspectDb
      .prepare("SELECT value FROM meta WHERE key = 'pairing_token'")
      .get();
    assert.equal(legacyRow, undefined, 'plaintext pairing_token must be scrubbed from SQLite');
    const hashRow = inspectDb
      .prepare("SELECT value FROM meta WHERE key = 'pairing_token_hash'")
      .get() as { value: string } | undefined;
    assert.ok(hashRow && hashRow.value.length === 64 && hashRow.value !== legacySyntheticSecret);
    const sessionRows = inspectDb
      .prepare('SELECT id, token_hash FROM human_sessions')
      .all() as Array<{ id: string; token_hash: string }>;
    assert.equal(sessionRows.length, 1);
    assert.notEqual(sessionRows[0].token_hash, exchanged.token);
    assert.equal(sessionRows[0].token_hash.length, 64);
    inspectDb.close();

    // 5. Restart daemon on same SQLite DB: human session survives restart (Web session recovery).
    await daemon1.close();
    store1.close();

    const store2 = new QuestStore({ dbPath, seedDemo: false });
    const daemon2 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store2 });
    try {
      const humanClient = new QuestClient({
        baseUrl: daemon2.baseUrl,
        wsUrl: daemon2.wsUrl,
        token: exchanged.token,
        WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket,
      });
      const snap = await humanClient.getSnapshot();
      assert.ok(typeof snap.seq === 'number');

      // Open WS connection with human session token
      const ws = new WebSocket(`${daemon2.wsUrl}?token=${encodeURIComponent(exchanged.token)}`);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });

      const wsClosed = new Promise<number>((resolve) => {
        ws.once('close', (code) => resolve(code));
      });

      // 6. Revoke human session: active WS closes with 4001 and subsequent HTTP fails with 401.
      const revokeRes = await humanClient.revokeCurrentSession();
      assert.equal(revokeRes.revoked, true);
      assert.equal(await wsClosed, 4001);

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
      roleId: 'role-demo-bot',
    });
    const taskB = await humanClient.createTask({
      clientMsgId: 'm350-create-b',
      title: '任务 B',
      description: '验证跨任务隔离',
      roleId: 'role-demo-bot',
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
            { title: '实现统一操作引擎', status: 'done', ownerRoleId: 'role-demo-bot' },
            { title: '执行安全验收', status: 'in_progress', ownerRoleId: 'role-demo-bot' },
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
    const defaultSessionCtx = daemon.issueAgentToolContext(taskA.id, 'role-demo-bot');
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
    const grantedSessionCtx = daemon.issueAgentToolContext(taskA.id, 'role-demo-bot', {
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

  const store1 = new QuestStore({ dbPath, seedDemo: false, pairingToken: 'synth_pairing_m350_apr' });
  const daemon1 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store1 });

  let agentToken = '';
  let grantId = '';
  let approvalId = '';

  const createParams = {
    title: '审批通过后创建的任务',
    description: '验证参数绑定与重启恢复',
    tags: ['开发'],
    roleId: 'role-demo-bot',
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
  const store2 = new QuestStore({ dbPath, seedDemo: false, pairingToken: 'synth_pairing_m350_apr' });
  const daemon2 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store2 });

  try {
    const human2 = new QuestClient({ baseUrl: daemon2.baseUrl, token: daemon2.token });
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
      roleId: 'role-demo-bot',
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

    // 4. Human saves synthetic GitLab config -> audited with secrets strictly redacted
    const synthPat = 'synth_human_pat_987654';
    const synthBot = 'synth_bot_token_123456';
    await humanClient.saveGitLabConfig({
      baseUrl: 'https://gitlab.example.test',
      projectId: '99',
      personalPat: synthPat,
      roleBotTokens: { 'role-agy-coder': synthBot },
    });

    const auditEntries = await humanClient.listOperationAudit({ limit: 50 });
    assert.ok(auditEntries.length >= 4);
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
    assert.equal(humanGitLabAudit.paramsSummary?.personalPat, '[REDACTED]');
    assert.equal(humanGitLabAudit.paramsSummary?.roleBotTokens, '[REDACTED]');

    // Confirm ZERO raw synthetic secrets or bearer tokens leaked anywhere in audit entries
    const serializedAudit = JSON.stringify(auditEntries);
    for (const forbidden of [
      synthPat,
      synthBot,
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
