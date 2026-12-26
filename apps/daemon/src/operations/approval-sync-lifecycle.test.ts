import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { WebSocket } from 'ws';
import { QuestClient } from '@quest/client';
import type {
  CallerIdentity,
  OperationApprovalTicket,
  QuestEvent,
} from '@quest/protocol';
import { startTestDaemonServer as startDaemonServer } from '../test-helpers.js';
import { OPERATION_APPROVAL_TTL_MS, QuestStore } from '../store.js';
import { OperationError, QuestOperationEngine } from './engine.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function waitForEvent(
  events: QuestEvent[],
  predicate: (ev: QuestEvent) => boolean,
  timeoutMs = 3000,
): Promise<QuestEvent> {
  const existing = events.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const hit = events.find(predicate);
      if (hit) {
        clearInterval(timer);
        resolve(hit);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for event (received ${events.length} events)`));
      }
    }, 15);
  });
}

function expectWsCloseCode(url: string, expectedCode: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out waiting for WS close ${expectedCode}`));
    }, 3000);
    ws.on('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    ws.on('error', () => {
      // close event still fires
    });
  });
}

test('M3.5.5-B2: human-only real-time approval sync (persisted events, WS, snapshot, reconnect replay, multi-window, no unauthorized leakage)', async () => {
  let nowMs = 1_750_000_000_000;
  const now = () => nowMs;
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false, now });
  const daemon = await startDaemonServer({ host: '127.0.0.1', port: 0, store, now });

  const humanAEvents: QuestEvent[] = [];
  const humanBEvents: QuestEvent[] = [];

  try {
    const sessionA = store.createHumanSession('window-a');
    const sessionB = store.createHumanSession('window-b');

    const clientA = new QuestClient({
      baseUrl: daemon.baseUrl,
      wsUrl: daemon.wsUrl,
      token: sessionA.token,
      WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket,
    });
    const clientB = new QuestClient({
      baseUrl: daemon.baseUrl,
      wsUrl: daemon.wsUrl,
      token: sessionB.token,
      WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket,
    });

    const grant = await clientA.createAgentGrant({
      label: 'sync-test-agent',
      scopeKind: 'quest',
      allowedOperations: ['task.create'],
    });
    const agentClient = new QuestClient({
      baseUrl: daemon.baseUrl,
      token: grant.token,
    });

    // Unauthorized WS connections (missing, wrong, agent token, bootstrap code) MUST close with 4001.
    assert.equal(await expectWsCloseCode(`${daemon.wsUrl}?afterSeq=0`, 4001), 4001);
    assert.equal(await expectWsCloseCode(`${daemon.wsUrl}?token=synth_invalid&afterSeq=0`, 4001), 4001);
    assert.equal(
      await expectWsCloseCode(`${daemon.wsUrl}?token=${encodeURIComponent(grant.token)}&afterSeq=0`, 4001),
      4001,
    );
    assert.equal(
      await expectWsCloseCode(`${daemon.wsUrl}?token=${encodeURIComponent(daemon.bootstrapCode)}&afterSeq=0`, 4001),
      4001,
    );

    // Unauthorized HTTP snapshot/approvals/revoke MUST fail with 401.
    const agentSnapRes = await fetch(`${daemon.baseUrl}/api/snapshot`, {
      headers: { Authorization: `Bearer ${grant.token}` },
    });
    assert.equal(agentSnapRes.status, 401);
    const agentListRes = await fetch(`${daemon.baseUrl}/api/operation-approvals`, {
      headers: { Authorization: `Bearer ${grant.token}` },
    });
    assert.equal(agentListRes.status, 401);

    // Connect both human windows via snapshot + WS.
    const snapA = await clientA.getSnapshot();
    const snapB = await clientB.getSnapshot();
    assert.deepEqual(snapA.operationApprovals, []);
    assert.deepEqual(snapB.operationApprovals, []);

    clientA.onEvent((ev) => humanAEvents.push(ev));
    clientB.onEvent((ev) => humanBEvents.push(ev));
    clientA.connect();
    clientB.connect();

    await new Promise((r) => setTimeout(r, 80));

    // 1. Agent submits task.create -> pending ticket pushed in real time to BOTH windows.
    const req1 = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'Sync Test Task', description: 'Verify real-time approval sync' },
      idempotencyKey: 'sync-idem-1',
    });
    assert.equal(req1.outcome, 'pending_approval');
    const approvalId = req1.approval!.id;

    const evAPending = await waitForEvent(
      humanAEvents,
      (ev) => ev.type === 'operation_approval.updated' && ev.approval.id === approvalId && ev.approval.status === 'pending',
    );
    const evBPending = await waitForEvent(
      humanBEvents,
      (ev) => ev.type === 'operation_approval.updated' && ev.approval.id === approvalId && ev.approval.status === 'pending',
    );
    assert.equal(evAPending.seq, evBPending.seq);

    // Snapshot includes the pending approval ticket.
    const snapWithPending = await clientA.getSnapshot();
    assert.equal(snapWithPending.operationApprovals?.some((t) => t.id === approvalId && t.status === 'pending'), true);

    // 2. Window A approves -> BOTH windows receive approved event with expiresAt = resolvedAt + 24h.
    nowMs += 5_000;
    const approvedTicket = await clientA.resolveOperationApproval(approvalId, { approved: true });
    assert.equal(approvedTicket.status, 'approved');
    assert.equal(approvedTicket.expiresAt, approvedTicket.resolvedAt! + OPERATION_APPROVAL_TTL_MS);

    await waitForEvent(
      humanAEvents,
      (ev) => ev.type === 'operation_approval.updated' && ev.approval.id === approvalId && ev.approval.status === 'approved',
    );
    const evBApproved = await waitForEvent(
      humanBEvents,
      (ev) => ev.type === 'operation_approval.updated' && ev.approval.id === approvalId && ev.approval.status === 'approved',
    );
    assert.equal(evBApproved.type === 'operation_approval.updated' && evBApproved.approval.expiresAt, approvedTicket.expiresAt);

    // 3. Disconnect Window B, revoke from Window A, reconnect Window B -> replays missed revoked event.
    clientB.disconnect();
    const seqBeforeRevoke = clientB.getLastSeq();
    nowMs += 10_000;
    const revokedTicket = await clientA.revokeOperationApproval(approvalId, { note: 'changed mind' });
    assert.equal(revokedTicket.status, 'revoked');
    assert.equal(revokedTicket.revokedAt, nowMs);

    clientB.connect();
    const evBRevoked = await waitForEvent(
      humanBEvents,
      (ev) => ev.type === 'operation_approval.updated' && ev.approval.id === approvalId && ev.approval.status === 'revoked',
    );
    assert.ok(evBRevoked.seq > seqBeforeRevoke);

    // 4. Out-of-window afterSeq triggers full snapshot containing operationApprovals.
    const wsReplayEvents: QuestEvent[] = [];
    const wsOutOfWindow = new WebSocket(
      `${daemon.wsUrl}?token=${encodeURIComponent(sessionB.token)}&afterSeq=999999`,
    );
    wsOutOfWindow.on('message', (data) => {
      wsReplayEvents.push(JSON.parse(String(data)) as QuestEvent);
    });
    const snapEvent = await waitForEvent(wsReplayEvents, (ev) => ev.type === 'snapshot');
    assert.equal(snapEvent.type, 'snapshot');
    assert.equal(
      snapEvent.snapshot.operationApprovals?.some((t) => t.id === approvalId && t.status === 'revoked'),
      true,
    );
    wsOutOfWindow.close();

    // 5. Revoking Window A human session closes WS with 4001 and stops further delivery.
    let unauthorizedCalled = false;
    clientA.onUnauthorized(() => {
      unauthorizedCalled = true;
    });
    await clientA.revokeCurrentSession();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(unauthorizedCalled, true);

    clientA.disconnect();
    clientB.disconnect();
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.5.5-B2: human-only explicit revoke of approved-unexecuted ticket, agent/chat cannot revoke, audit & re-apply', async () => {
  let nowMs = 1_750_000_000_000;
  const now = () => nowMs;
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false, now });
  const daemon = await startDaemonServer({ host: '127.0.0.1', port: 0, store, now });

  try {
    const humanClient = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const seedTask = await humanClient.createTask({
      title: 'Chat Revoke Guard Task',
      description: 'Verify chat cannot revoke approvals',
    });

    const grant = await humanClient.createAgentGrant({
      label: 'revoke-test-agent',
      scopeKind: 'quest',
      allowedOperations: ['task.create'],
    });
    const agentClient = new QuestClient({ baseUrl: daemon.baseUrl, token: grant.token });

    // 1. Agent creates pending approval.
    const pendingRes = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'Revocable Task', description: 'Should be revoked before execution' },
      idempotencyKey: 'revoke-idem-1',
    });
    assert.equal(pendingRes.outcome, 'pending_approval');
    const approvalId = pendingRes.approval!.id;

    // 2. Pending ticket cannot be revoked (must be approved first).
    const revokePendingRes = await fetch(
      `${daemon.baseUrl}/api/operation-approvals/${encodeURIComponent(approvalId)}/revoke`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ note: 'try revoke pending' }),
      },
    );
    assert.equal(revokePendingRes.status, 409);
    const revokePendingBody = (await revokePendingRes.json()) as { code: string };
    assert.equal(revokePendingBody.code, 'approval_not_revocable');

    // 3. Human approves.
    nowMs += 1_000;
    const approved = await humanClient.resolveOperationApproval(approvalId, { approved: true });
    assert.equal(approved.status, 'approved');

    // 4. Sending chat messages ("撤销", "revoke", "取消批准") MUST NOT revoke the ticket.
    await humanClient.sendMessage(seedTask.id, {
      content: `撤销 ${approvalId} revoke 取消批准`,
    });
    const afterChat = store.getOperationApproval(approvalId);
    assert.equal(afterChat?.status, 'approved');

    // 5. Agent token calling revoke endpoint MUST be denied with 401 and audited.
    const agentRevokeRes = await fetch(
      `${daemon.baseUrl}/api/operation-approvals/${encodeURIComponent(approvalId)}/revoke`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${grant.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    );
    assert.equal(agentRevokeRes.status, 401);
    assert.equal(store.getOperationApproval(approvalId)?.status, 'approved');
    const auditsAfterAgentRevoke = await humanClient.listOperationAudit({
      operationId: 'task.resolve_approval',
    });
    assert.ok(
      auditsAfterAgentRevoke.some(
        (a) =>
          a.actorId === `external_agent:${grant.grant.id}` &&
          a.reasonCode === 'human_endpoint_agent_denied',
      ),
    );

    // 6. Human explicitly revokes approved-unexecuted ticket.
    nowMs += 2_000;
    const revoked = await humanClient.revokeOperationApproval(approvalId, { note: '人类显式撤销' });
    assert.equal(revoked.status, 'revoked');
    assert.equal(revoked.revokedAt, nowMs);
    assert.ok(revoked.revokedBy);

    // 7. Duplicate revoke returns 409 approval_already_revoked (idempotent state).
    const dupRevokeRes = await fetch(
      `${daemon.baseUrl}/api/operation-approvals/${encodeURIComponent(approvalId)}/revoke`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    );
    assert.equal(dupRevokeRes.status, 409);
    const dupRevokeBody = (await dupRevokeRes.json()) as { code: string };
    assert.equal(dupRevokeBody.code, 'approval_already_revoked');

    // 8. Agent trying to execute with revoked approvalId is rejected with 409 approval_revoked.
    const execRevokedRes = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${grant.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.create',
        params: { title: 'Revocable Task', description: 'Should be revoked before execution' },
        idempotencyKey: 'revoke-idem-1',
        approvalId,
      }),
    });
    assert.equal(execRevokedRes.status, 409);
    const execRevokedBody = (await execRevokedRes.json()) as { code: string };
    assert.equal(execRevokedBody.code, 'approval_revoked');

    // 9. Agent retrying WITHOUT approvalId using the SAME old idempotencyKey is rejected with 409 approval_revoked.
    const retrySameKeyRes = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${grant.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.create',
        params: { title: 'Revocable Task', description: 'Should be revoked before execution' },
        idempotencyKey: 'revoke-idem-1',
      }),
    });
    assert.equal(retrySameKeyRes.status, 409);
    const retrySameKeyBody = (await retrySameKeyRes.json()) as { code: string };
    assert.equal(retrySameKeyBody.code, 'approval_revoked');

    // Verify task was NOT created.
    const tasksBeforeReapply = await humanClient.listTasks();
    assert.equal(tasksBeforeReapply.some((t) => t.title === 'Revocable Task'), false);

    // 10. Agent can re-apply with a NEW request (new idempotencyKey), get approved, and succeed.
    const reapplyRes = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'Revocable Task', description: 'Should be revoked before execution' },
      idempotencyKey: 'revoke-idem-2',
    });
    assert.equal(reapplyRes.outcome, 'pending_approval');
    assert.notEqual(reapplyRes.approval!.id, approvalId);

    await humanClient.resolveOperationApproval(reapplyRes.approval!.id, { approved: true });
    const execNewRes = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'Revocable Task', description: 'Should be revoked before execution' },
      idempotencyKey: 'revoke-idem-2',
      approvalId: reapplyRes.approval!.id,
    });
    assert.equal(execNewRes.outcome, 'succeeded');
    assert.equal(execNewRes.approval?.status, 'succeeded');
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.5.5-B2 controllable clock: pending never expires, approved expires at 24h boundary, executing/terminal unaffected, offline restart & legacy tickets', async () => {
  const tmpDir = makeTempDir('quest-m355-clock-');
  const dbPath = path.join(tmpDir, 'quest.sqlite');

  let nowMs = 1_750_000_000_000;
  const now = () => nowMs;

  // 1. Seed a legacy DB (without expires_at / revoked_at / expired_at columns) containing old tickets.
  const seedStore = new QuestStore({ dbPath, seedDemo: false, now });
  seedStore.close();

  const rawDb = new DatabaseSync(dbPath);
  // Insert legacy-style rows with expires_at = NULL to test migration & legacy handling.
  rawDb
    .prepare(
      `INSERT INTO operation_approvals
       (id, operation_id, requester_kind, requester_id, requester_name, scope_kind, params_fingerprint, status, created_at, resolved_at, resolved_by, expires_at)
       VALUES (?, 'task.create', 'external_agent', 'ag-legacy', 'Legacy Agent', 'quest', 'fp-legacy-pending', 'pending', ?, NULL, NULL, NULL)`,
    )
    .run('apr-legacy-pending', nowMs - 72 * 60 * 60 * 1000);
  rawDb
    .prepare(
      `INSERT INTO operation_approvals
       (id, operation_id, requester_kind, requester_id, requester_name, scope_kind, params_fingerprint, status, created_at, resolved_at, resolved_by, expires_at)
       VALUES (?, 'task.create', 'external_agent', 'ag-legacy', 'Legacy Agent', 'quest', 'fp-legacy-expired', 'approved', ?, ?, 'human-1', NULL)`,
    )
    .run('apr-legacy-approved-old', nowMs - 32 * 60 * 60 * 1000, nowMs - 30 * 60 * 60 * 1000);
  rawDb
    .prepare(
      `INSERT INTO operation_approvals
       (id, operation_id, requester_kind, requester_id, requester_name, scope_kind, params_fingerprint, status, created_at, resolved_at, resolved_by, expires_at)
       VALUES (?, 'task.create', 'external_agent', 'ag-legacy', 'Legacy Agent', 'quest', 'fp-legacy-fresh', 'approved', ?, ?, 'human-1', NULL)`,
    )
    .run('apr-legacy-approved-fresh', nowMs - 12 * 60 * 60 * 1000, nowMs - 10 * 60 * 60 * 1000);
  rawDb
    .prepare(
      `INSERT INTO operation_approvals
       (id, operation_id, requester_kind, requester_id, requester_name, scope_kind, params_fingerprint, status, created_at, resolved_at, resolved_by, expires_at)
       VALUES (?, 'task.create', 'external_agent', 'ag-legacy', 'Legacy Agent', 'quest', 'fp-legacy-consumed', 'consumed', ?, ?, 'human-1', NULL)`,
    )
    .run('apr-legacy-consumed', nowMs - 50 * 60 * 60 * 1000, nowMs - 49 * 60 * 60 * 1000);
  rawDb.close();

  // 2. Boot daemon #1 on the legacy DB.
  const store1 = new QuestStore({ dbPath, seedDemo: false, now });
  const daemon1 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store1, now });

  let offlineTicketId = '';
  let grantToken = '';

  try {
    // Verify legacy migration results on startup:
    // - 72h-old pending stays pending (no expiry).
    const legPending = store1.getOperationApproval('apr-legacy-pending');
    assert.equal(legPending?.status, 'pending');
    assert.equal(legPending?.expiresAt, undefined);

    // - 30h-old approved without expires_at is backfilled & expired on startup sweep.
    const legOld = store1.getOperationApproval('apr-legacy-approved-old');
    assert.equal(legOld?.status, 'expired');
    assert.equal(legOld?.expiresAt, nowMs - 30 * 60 * 60 * 1000 + OPERATION_APPROVAL_TTL_MS);
    assert.equal(legOld?.expiredAt, nowMs);

    // - 10h-old approved without expires_at is backfilled and stays approved until +14h.
    const legFresh = store1.getOperationApproval('apr-legacy-approved-fresh');
    assert.equal(legFresh?.status, 'approved');
    assert.equal(legFresh?.expiresAt, nowMs - 10 * 60 * 60 * 1000 + OPERATION_APPROVAL_TTL_MS);

    // - 50h-old legacy consumed stays consumed (terminal unaffected).
    const legConsumed = store1.getOperationApproval('apr-legacy-consumed');
    assert.equal(legConsumed?.status, 'consumed');

    const humanClient = new QuestClient({ baseUrl: daemon1.baseUrl, token: daemon1.token });
    const grant = await humanClient.createAgentGrant({
      label: 'clock-test-agent',
      scopeKind: 'quest',
      allowedOperations: ['task.create'],
    });
    grantToken = grant.token;
    const agentClient = new QuestClient({ baseUrl: daemon1.baseUrl, token: grantToken });

    // 3. Pending ticket stays pending across 72h advance, then can still be approved.
    const pReq = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'Long Pending Task', description: 'Wait 72h while pending' },
      idempotencyKey: 'clock-pending-1',
    });
    assert.equal(pReq.outcome, 'pending_approval');

    // Also create Ticket A (will execute at 24h - 1ms) and Ticket B (will hit exact 24h boundary).
    const aReq = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'Just In Time Task', description: 'Execute at 24h - 1ms' },
      idempotencyKey: 'clock-jit-1',
    });
    const bReq = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'Exact Boundary Task', description: 'Expire at exact 24h' },
      idempotencyKey: 'clock-boundary-1',
    });

    const tApprove = nowMs;
    await humanClient.resolveOperationApproval(aReq.approval!.id, { approved: true });
    await humanClient.resolveOperationApproval(bReq.approval!.id, { approved: true });

    // Advance to tApprove + 24h - 1ms: Ticket A still succeeds!
    nowMs = tApprove + OPERATION_APPROVAL_TTL_MS - 1;
    const aExec = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'Just In Time Task', description: 'Execute at 24h - 1ms' },
      idempotencyKey: 'clock-jit-1',
      approvalId: aReq.approval!.id,
    });
    assert.equal(aExec.outcome, 'succeeded');
    assert.equal(aExec.approval?.status, 'succeeded');

    // Advance by 1ms to exact 24h boundary (now === expiresAt): Ticket B MUST expire atomically!
    nowMs = tApprove + OPERATION_APPROVAL_TTL_MS;
    const bExecRes = await fetch(`${daemon1.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${grantToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.create',
        params: { title: 'Exact Boundary Task', description: 'Expire at exact 24h' },
        idempotencyKey: 'clock-boundary-1',
        approvalId: bReq.approval!.id,
      }),
    });
    assert.equal(bExecRes.status, 409);
    const bExecBody = (await bExecRes.json()) as { code: string };
    assert.equal(bExecBody.code, 'approval_expired');
    assert.equal(store1.getOperationApproval(bReq.approval!.id)?.status, 'expired');

    // Re-applying with a new idempotencyKey after expiry succeeds.
    const bReapply = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'Exact Boundary Task', description: 'Expire at exact 24h' },
      idempotencyKey: 'clock-boundary-2',
    });
    assert.equal(bReapply.outcome, 'pending_approval');
    assert.notEqual(bReapply.approval!.id, bReq.approval!.id);

    // Advance another 48h (total 72h since pReq created): pReq is STILL pending and can be approved!
    nowMs += 48 * 60 * 60 * 1000;
    assert.equal(store1.getOperationApproval(pReq.approval!.id)?.status, 'pending');
    const pApproved = await humanClient.resolveOperationApproval(pReq.approval!.id, { approved: true });
    assert.equal(pApproved.status, 'approved');
    assert.equal(pApproved.expiresAt, nowMs + OPERATION_APPROVAL_TTL_MS);

    // Succeeded Ticket A is unaffected by +72h clock advance.
    assert.equal(store1.getOperationApproval(aReq.approval!.id)?.status, 'succeeded');

    // Create & approve Ticket D right before shutting down daemon #1 (to test offline restart expiry).
    const dReq = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'Offline Expiry Task', description: 'Expires while daemon is offline' },
      idempotencyKey: 'clock-offline-1',
    });
    offlineTicketId = dReq.approval!.id;
    await humanClient.resolveOperationApproval(offlineTicketId, { approved: true });
  } finally {
    await daemon1.close();
    store1.close();
  }

  // 4. Advance clock by 25h while Daemon is offline, then restart Daemon #2.
  nowMs += 25 * 60 * 60 * 1000;
  const store2 = new QuestStore({ dbPath, seedDemo: false, now });
  const daemon2 = await startDaemonServer({ host: '127.0.0.1', port: 0, store: store2, now });
  try {
    // Offline-expired ticket is transitioned to expired on startup.
    const offlineTicket = store2.getOperationApproval(offlineTicketId);
    assert.equal(offlineTicket?.status, 'expired');
    assert.equal(offlineTicket?.expiredAt, nowMs);

    const snap = await new QuestClient({ baseUrl: daemon2.baseUrl, token: daemon2.token }).getSnapshot();
    assert.equal(
      snap.operationApprovals?.some((t) => t.id === offlineTicketId && t.status === 'expired'),
      true,
    );

    // Agent attempting to resume offline-expired ticket is rejected with 409 approval_expired.
    const resumeOfflineRes = await fetch(`${daemon2.baseUrl}/api/operations/execute`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${grantToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        operationId: 'task.create',
        params: { title: 'Offline Expiry Task', description: 'Expires while daemon is offline' },
        idempotencyKey: 'clock-offline-1',
        approvalId: offlineTicketId,
      }),
    });
    assert.equal(resumeOfflineRes.status, 409);
    const resumeOfflineBody = (await resumeOfflineRes.json()) as { code: string };
    assert.equal(resumeOfflineBody.code, 'approval_expired');
  } finally {
    await daemon2.close();
    store2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.5.5-B2 concurrency & executing immunity: revoke vs execute mutual exclusion, executing immune to 24h clock advance', async () => {
  let nowMs = 1_750_000_000_000;
  const now = () => nowMs;
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false, now });
  const emitted: OperationApprovalTicket[] = [];
  const engine = new QuestOperationEngine(store, {
    recoverOnInit: false,
    now,
    onApprovalChanged: (t) => emitted.push(t),
  });

  const agentCaller: CallerIdentity = {
    kind: 'external_agent',
    principalId: 'ag-race-1',
    displayName: 'Race Agent',
    entry: 'agent_api',
    scope: { kind: 'quest' },
    allowedOperations: ['task.create'],
    isolationBoundary: 'controlled_tool',
  };

  try {
    // --- Case 1: Human revokes while bindingResolver is in-flight (right before atomic claim) ---
    let pauseInBinding = false;
    let handlerCalls = 0;
    let releaseBinding!: () => void;
    const bindingEntered = new Promise<void>((resolve) => {
      engine.registerHandler(
        'task.create',
        async () => {
          handlerCalls += 1;
          return { ok: true };
        },
        {
          resolveApprovalBinding: async () => {
            if (pauseInBinding) {
              pauseInBinding = false;
              resolve();
              await new Promise<void>((r) => {
                releaseBinding = r;
              });
            }
            return { binding: { ok: true } };
          },
        },
      );
    });

    const req1 = await engine.execute({
      caller: agentCaller,
      operationId: 'task.create',
      params: { title: 'Race Case 1' },
      idempotencyKey: 'race-idem-1',
    });
    const t1 = store.resolveOperationApproval(req1.approval!.id, true, 'human-race');
    assert.equal(t1?.status, 'approved');

    pauseInBinding = true;
    const execPromise = engine.execute({
      caller: agentCaller,
      operationId: 'task.create',
      params: { title: 'Race Case 1' },
      idempotencyKey: 'race-idem-1',
      approvalId: req1.approval!.id,
    });

    await bindingEntered;
    // Human revokes BEFORE claimOperationApproval runs.
    const revokeRes = store.revokeOperationApproval(req1.approval!.id, 'human-race', 'stop it', now());
    assert.equal(revokeRes.ok, true);
    releaseBinding();

    await assert.rejects(
      execPromise,
      (err: unknown) => err instanceof OperationError && err.status === 409 && err.code === 'approval_revoked',
    );
    assert.equal(handlerCalls, 0, 'handler MUST NOT run when revoke wins the race');
    assert.equal(
      store.getOperationApproval(req1.approval!.id)?.status,
      'revoked',
      'revoked status MUST NOT be overwritten to failed',
    );

    // --- Case 2: Execution starts first -> concurrent revoke fails AND +48h clock advance does NOT expire executing ---
    let releaseHandler!: () => void;
    let handlerStartedResolve!: () => void;
    const handlerStarted = new Promise<void>((r) => {
      handlerStartedResolve = r;
    });

    engine.registerHandler('task.create', async () => {
      handlerStartedResolve();
      await new Promise<void>((r) => {
        releaseHandler = r;
      });
      return { executed: true };
    });

    const req2 = await engine.execute({
      caller: agentCaller,
      operationId: 'task.create',
      params: { title: 'Race Case 2' },
      idempotencyKey: 'race-idem-2',
    });
    store.resolveOperationApproval(req2.approval!.id, true, 'human-race');

    const execPromise2 = engine.execute({
      caller: agentCaller,
      operationId: 'task.create',
      params: { title: 'Race Case 2' },
      idempotencyKey: 'race-idem-2',
      approvalId: req2.approval!.id,
    });

    await handlerStarted;
    assert.equal(store.getOperationApproval(req2.approval!.id)?.status, 'executing');

    // Concurrent revoke while executing MUST be rejected with already_executing.
    const lateRevoke = store.revokeOperationApproval(req2.approval!.id, 'human-race', 'too late', now());
    assert.equal(lateRevoke.ok, false);
    if (!lateRevoke.ok) {
      assert.equal(lateRevoke.reason, 'already_executing');
    }

    // Advance clock +48h (well past 24h TTL) while executing -> MUST NOT expire!
    nowMs += 48 * 60 * 60 * 1000;
    const swept = engine.expireStaleApprovals();
    assert.equal(swept.some((t) => t.id === req2.approval!.id), false);
    assert.equal(store.getOperationApproval(req2.approval!.id)?.status, 'executing');

    // Complete handler -> transitions cleanly to succeeded!
    releaseHandler();
    const res2 = await execPromise2;
    assert.equal(res2.outcome, 'succeeded');
    assert.equal(res2.approval?.status, 'succeeded');
    assert.ok(emitted.some((t) => t.id === req2.approval!.id && t.status === 'executing'));
    assert.ok(emitted.some((t) => t.id === req2.approval!.id && t.status === 'succeeded'));
  } finally {
    engine.dispose();
    store.close();
  }
});

test('M3.5.5-B2 review B1: redacts secrets in approve/reject/revoke notes across DB, events, snapshot, replay, audit, and Agent responses while preserving normal text', async () => {
  const tmpDir = makeTempDir('quest-m355-b1-');
  const dbPath = path.join(tmpDir, 'quest.sqlite');
  let nowMs = 1_750_000_000_000;
  const now = () => nowMs;

  const store = new QuestStore({ dbPath, seedDemo: false, now });
  const daemon = await startDaemonServer({ host: '127.0.0.1', port: 0, store, now });

  const SYNTH_APPROVE_MARKER = ['qag', 'SYNTHETICPLACEHOLDER'].join('_');
  const SYNTH_REVOKE_MARKER = ['qhs', 'SYNTHETICREVOKED01'].join('_');
  const SYNTH_LEGACY_ROW_MARKER = ['qag', 'SYNTHETICLEGACYROW'].join('_');
  const SYNTH_LEGACY_EVENT_MARKER = ['glpat', 'SYNTHETICLEGACYEVT'].join('-');

  try {
    const humanClient = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const grant = await humanClient.createAgentGrant({
      label: 'b1-test-agent',
      scopeKind: 'quest',
      allowedOperations: ['task.create'],
    });
    const agentClient = new QuestClient({ baseUrl: daemon.baseUrl, token: grant.token });

    // 1. Agent submits task.create -> human approves with synthetic secret + normal text in note.
    const req1 = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'B1 Redaction Task', description: 'Verify note redaction' },
      idempotencyKey: 'b1-idem-1',
    });
    const apr1 = req1.approval!.id;

    const approved = await humanClient.resolveOperationApproval(apr1, {
      approved: true,
      note: `允许执行 ${SYNTH_APPROVE_MARKER} 正常说明保留`,
    });
    assert.equal(approved.note?.includes(SYNTH_APPROVE_MARKER), false);
    assert.equal(approved.note?.includes('允许执行'), true);
    assert.equal(approved.note?.includes('正常说明保留'), true);
    assert.equal(approved.note?.includes('[REDACTED]'), true);

    // 2. Agent retries with same key & params -> MUST NOT receive raw secret in approval.note.
    const agentRetry = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'B1 Redaction Task', description: 'Verify note redaction' },
      idempotencyKey: 'b1-idem-1',
    });
    assert.equal(agentRetry.outcome, 'pending_approval');
    assert.equal(JSON.stringify(agentRetry).includes(SYNTH_APPROVE_MARKER), false);
    assert.equal(agentRetry.approval?.note?.includes('正常说明保留'), true);

    // 3. Human revokes with synthetic secret + normal text in note.
    const revoked = await humanClient.revokeOperationApproval(apr1, {
      note: `人工撤销 ${SYNTH_REVOKE_MARKER} 保留原因`,
    });
    assert.equal(revoked.note?.includes(SYNTH_REVOKE_MARKER), false);
    assert.equal(revoked.note?.includes('人工撤销'), true);
    assert.equal(revoked.note?.includes('保留原因'), true);

    // 4. Verify SQLite raw tables, persisted events, snapshot, and audit contain ZERO raw synthetic secrets.
    const rawInspect = new DatabaseSync(dbPath, { readOnly: true });
    const rawApprovalRows = JSON.stringify(
      rawInspect.prepare('SELECT * FROM operation_approvals').all(),
    );
    const rawEventRows = JSON.stringify(rawInspect.prepare('SELECT * FROM events').all());
    const rawAuditRows = JSON.stringify(
      rawInspect.prepare('SELECT * FROM operation_audit_log').all(),
    );
    rawInspect.close();

    for (const marker of [SYNTH_APPROVE_MARKER, SYNTH_REVOKE_MARKER]) {
      assert.equal(rawApprovalRows.includes(marker), false, `SQLite operation_approvals leaked ${marker}`);
      assert.equal(rawEventRows.includes(marker), false, `SQLite events leaked ${marker}`);
      assert.equal(rawAuditRows.includes(marker), false, `SQLite audit leaked ${marker}`);
    }

    const replayed = store.getEventsAfter(0);
    const snapshot = await humanClient.getSnapshot();
    const audits = await humanClient.listOperationAudit({ operationId: 'task.resolve_approval' });
    for (const marker of [SYNTH_APPROVE_MARKER, SYNTH_REVOKE_MARKER]) {
      assert.equal(JSON.stringify(replayed.events).includes(marker), false);
      assert.equal(JSON.stringify(snapshot).includes(marker), false);
      assert.equal(JSON.stringify(audits).includes(marker), false);
    }

    // 5. Legacy DB row & legacy persisted event with raw secret MUST be scrubbed on read/replay/snapshot.
    const rawSeed = new DatabaseSync(dbPath);
    rawSeed
      .prepare(
        `INSERT INTO operation_approvals
         (id, operation_id, requester_kind, requester_id, requester_name, scope_kind, params_fingerprint, status, created_at, resolved_at, resolved_by, note)
         VALUES ('apr-legacy-note', 'task.create', 'external_agent', 'ag-1', 'Legacy', 'quest', 'fp-leg', 'rejected', ?, ?, 'human-1', ?)`,
      )
      .run(nowMs, nowMs, `旧拒绝备注 ${SYNTH_LEGACY_ROW_MARKER} 保留文字`);
    const nextSeq = store.getCurrentSeq() + 1;
    rawSeed
      .prepare("UPDATE meta SET value = ? WHERE key = 'seq'")
      .run(String(nextSeq));
    rawSeed
      .prepare('INSERT INTO events (seq, ts, json) VALUES (?, ?, ?)')
      .run(
        nextSeq,
        nowMs,
        JSON.stringify({
          seq: nextSeq,
          ts: nowMs,
          type: 'operation_approval.updated',
          approval: {
            id: 'apr-legacy-evt',
            operationId: 'task.create',
            requesterKind: 'external_agent',
            requesterId: 'ag-1',
            requesterName: 'Legacy',
            scopeKind: 'quest',
            paramsFingerprint: 'fp-evt',
            status: 'rejected',
            createdAt: nowMs,
            note: `历史事件 ${SYNTH_LEGACY_EVENT_MARKER} 正常内容`,
          },
        }),
      );
    rawSeed.close();

    const legacyTicket = store.getOperationApproval('apr-legacy-note');
    assert.equal(legacyTicket?.note?.includes(SYNTH_LEGACY_ROW_MARKER), false);
    assert.equal(legacyTicket?.note?.includes('保留文字'), true);

    const legacySnap = await humanClient.getSnapshot();
    assert.equal(JSON.stringify(legacySnap).includes(SYNTH_LEGACY_ROW_MARKER), false);

    const legacyReplay = store.getEventsAfter(0);
    assert.equal(JSON.stringify(legacyReplay.events).includes(SYNTH_LEGACY_EVENT_MARKER), false);
    assert.equal(JSON.stringify(legacyReplay.events).includes('正常内容'), true);
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('M3.5.5-B2 review M2: WS reconnect across 24h expiry boundary delivers strictly increasing seq with zero duplicates', async () => {
  let nowMs = 1_750_000_000_000;
  const now = () => nowMs;
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false, now });
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    now,
    approvalSweepIntervalMs: 60 * 60 * 1000,
  });

  try {
    const humanClient = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const grant = await humanClient.createAgentGrant({
      label: 'm2-reconnect-agent',
      scopeKind: 'quest',
      allowedOperations: ['task.create'],
    });
    const agentClient = new QuestClient({ baseUrl: daemon.baseUrl, token: grant.token });

    const seqBefore = (await humanClient.getSnapshot()).seq;

    const req1 = await agentClient.executeOperation({
      operationId: 'task.create',
      params: { title: 'M2 Reconnect Task', description: 'Cross 24h boundary while disconnected' },
      idempotencyKey: 'm2-idem-1',
    });
    const aprId = req1.approval!.id;
    await humanClient.resolveOperationApproval(aprId, { approved: true });

    // Advance clock past 24h boundary before reconnect triggers expireStaleApprovals.
    nowMs += OPERATION_APPROVAL_TTL_MS + 1000;

    // Live observer WS must still receive the expired broadcast once.
    const liveEvents: QuestEvent[] = [];
    const liveWs = new WebSocket(`${daemon.wsUrl}?token=${encodeURIComponent(daemon.token)}`);
    await new Promise<void>((resolve, reject) => {
      liveWs.once('open', () => resolve());
      liveWs.once('error', reject);
    });
    liveWs.on('message', (data) => {
      liveEvents.push(JSON.parse(String(data)) as QuestEvent);
    });

    const reconnectEvents: QuestEvent[] = [];
    const reconnectWs = new WebSocket(
      `${daemon.wsUrl}?token=${encodeURIComponent(daemon.token)}&afterSeq=${seqBefore}`,
    );
    reconnectWs.on('message', (data) => {
      reconnectEvents.push(JSON.parse(String(data)) as QuestEvent);
    });

    await waitForEvent(
      reconnectEvents,
      (ev) => ev.type === 'operation_approval.updated' && ev.approval.id === aprId && ev.approval.status === 'expired',
    );
    await new Promise((r) => setTimeout(r, 80));

    const approvalEvents = reconnectEvents.filter(
      (ev): ev is Extract<QuestEvent, { type: 'operation_approval.updated' }> =>
        ev.type === 'operation_approval.updated' && ev.approval.id === aprId,
    );
    assert.deepEqual(
      approvalEvents.map((ev) => ev.approval.status),
      ['pending', 'approved', 'expired'],
    );

    for (let i = 1; i < reconnectEvents.length; i += 1) {
      assert.ok(
        reconnectEvents[i].seq > reconnectEvents[i - 1].seq,
        `WS replay seq must be strictly increasing: ${reconnectEvents[i - 1].seq} -> ${reconnectEvents[i].seq}`,
      );
    }

    const liveExpired = liveEvents.filter(
      (ev) => ev.type === 'operation_approval.updated' && ev.approval.id === aprId && ev.approval.status === 'expired',
    );
    assert.equal(liveExpired.length, 1);

    reconnectWs.close();
    liveWs.close();
  } finally {
    await daemon.close();
    store.close();
  }
});
