import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIsolatedChangeAccess,
  createIsolatedChangeClient,
  evaluateChangeIpcHostPrerequisites,
  isTrustedHumanDecisionRecordValidForOperation,
  MAX_CHANGE_IPC_FRAME_BYTES,
  parseChangeIpcRequest,
  parseChangeIpcResponse,
  snapshotTrustedHumanDecisionRecord,
  type TrustedHumanDecisionRecord,
} from './index.js';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const BINDING_ID = 'f'.repeat(64);
const ALT_BINDING_ID = 'e'.repeat(64);

function makeValidDecision(
  overrides: Partial<TrustedHumanDecisionRecord> = {},
): TrustedHumanDecisionRecord {
  return {
    decisionId: 'dec-1',
    source: 'trusted-host-channel',
    sessionId: 'sess-1',
    humanId: 'U_alice',
    projectId: 'proj-1',
    taskId: 'task-1',
    executorProfileId: 'gongshu',
    executorId: 'U_alice',
    bindingId: BINDING_ID,
    repository: 'org/repo',
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Original PR Title',
    review: 'Independent review passed',
    impact: 'Scoped to change-ipc',
    independentReview: 'passed',
    mergeIdentityMode: 'human',
    mergePolicyRevision: 2,
    decisionKind: 'approve_only',
    decidedAtMs: 1_000,
    expiresAtMs: 5_000,
    ...overrides,
  };
}

test('protocol rejects non-allowlisted methods, self-reported human decisions, and secret material', () => {
  const httpAttempt = parseChangeIpcRequest(JSON.stringify({
    version: 1,
    method: 'http.request',
    payload: { url: 'https://api.github.com/user', method: 'GET' },
  }));
  assert.deepEqual(httpAttempt, { ok: false, code: 'forbidden_method' });

  const selfReported = parseChangeIpcRequest(JSON.stringify({
    version: 1,
    method: 'change.resolve',
    payload: {
      sessionId: 'sess-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      executorProfileId: 'gongshu',
      ref: { provider: 'github', repository: 'org/repo', number: 42 },
      action: 'merge',
      humanMergeAuthorized: true,
    },
  }));
  assert.deepEqual(selfReported, { ok: false, code: 'invalid_request' });

  const secretInReview = parseChangeIpcRequest(JSON.stringify({
    version: 1,
    method: 'change.approve',
    payload: {
      scope: {
        sessionId: 'sess-1',
        projectId: 'proj-1',
        taskId: 'task-1',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'approve',
      },
      expectedBindingId: BINDING_ID,
      expectedFacts: {
        provider: 'github',
        repository: 'org/repo',
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        title: 'PR title',
        baseRef: 'main',
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        review: 'leaked gho_secretTokenValue1234567890',
        impact: 'low impact',
        checks: 'passed',
        independentReview: 'passed',
        mergeable: true,
      },
    },
  }));
  assert.deepEqual(secretInReview, { ok: false, code: 'invalid_request' });

  const oversized = JSON.stringify({
    version: 1,
    method: 'change.get_status',
    padding: 'x'.repeat(MAX_CHANGE_IPC_FRAME_BYTES + 100),
  });
  assert.deepEqual(parseChangeIpcRequest(oversized), { ok: false, code: 'invalid_request' });

  const leakedResp = parseChangeIpcResponse(JSON.stringify({
    version: 1,
    ok: false,
    code: 'write_rejected',
    message: 'Bearer secret_token_1234567890',
  }));
  assert.ok(leakedResp && !leakedResp.ok);
  assert.equal(leakedResp.message, undefined);
});

test('client fails closed on Windows, macOS, missing config, or same-UID broker', async () => {
  for (const platform of ['win32', 'darwin']) {
    const client = createIsolatedChangeClient({
      platform,
      changeSocketPath: '/run/quest-broker/change.sock',
      brokerUid: 99999,
      helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
    });
    assert.equal(client.readiness.enabled, false);
    assert.equal(client.changeAccess, undefined);
    assert.ok(client.readiness.gaps.some((g) => g.code === 'unsupported_platform'));
    const status = await client.getStatus();
    assert.equal(status.state, 'unavailable');
    assert.equal(status.readyForRead, false);
    assert.equal(status.readyForWrite, false);
  }

  const missingSocket = createIsolatedChangeAccess({
    platform: 'linux',
    brokerUid: 99999,
    helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
  });
  assert.equal(missingSocket, undefined);

  const selfUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const sameUidClient = createIsolatedChangeClient({
    platform: 'linux',
    changeSocketPath: '/run/quest-broker/change.sock',
    brokerUid: selfUid,
    helperBinaryPath: '/bin/sh',
  });
  assert.equal(sameUidClient.readiness.enabled, false);
  assert.equal(sameUidClient.changeAccess, undefined);
  assert.ok(sameUidClient.readiness.gaps.some((g) => g.code === 'same_uid_not_isolated'));
});

test('prerequisites and trusted human decision authority enforce canonical fact binding, principals, timestamps, and immutability', () => {
  const report = evaluateChangeIpcHostPrerequisites({
    platform: 'linux',
    hasBroker: true,
    isolationVerified: true,
    hasTrustedDecisionAuthority: false,
    hasIndependentReviewSource: true,
  });
  assert.equal(report.readyForRead, true);
  assert.equal(report.readyForWrite, false);
  assert.ok(report.gaps.some((g) => g.code === 'trusted_decision_source_missing'));

  const baseDecision = makeValidDecision();
  const baseExpected = {
    stage: 'write' as const,
    sessionId: 'sess-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    executorProfileId: 'gongshu',
    humanId: 'U_alice',
    executorId: 'U_alice',
    bindingId: BINDING_ID,
    repository: 'org/repo',
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Original PR Title',
    review: 'Independent review passed',
    impact: 'Scoped to change-ipc',
    independentReview: 'passed' as const,
    mergeIdentityMode: 'human' as const,
    mergePolicyRevision: 2,
    operation: 'approve' as const,
    nowMs: 2_000,
  };

  // Positive: approve_only allows approve
  const approveOk = isTrustedHumanDecisionRecordValidForOperation(baseDecision, baseExpected);
  assert.equal(approveOk.ok, true);
  if (approveOk.ok) {
    assert.equal(Object.isFrozen(approveOk.record), true);
  }

  // Negative: approve_only MUST reject merge
  assert.deepEqual(
    isTrustedHumanDecisionRecordValidForOperation(baseDecision, { ...baseExpected, operation: 'merge' }),
    { ok: false, reasonCode: 'approve_only_cannot_merge' },
  );

  // M1 Negative cases: empty decisionId, future decidedAtMs, expiresAtMs === nowMs, NaN timestamps
  assert.deepEqual(
    isTrustedHumanDecisionRecordValidForOperation(makeValidDecision({ decisionId: '' }), baseExpected),
    { ok: false, reasonCode: 'invalid_decision_id' },
  );
  assert.deepEqual(
    isTrustedHumanDecisionRecordValidForOperation(makeValidDecision({ decidedAtMs: 2_001 }), baseExpected),
    { ok: false, reasonCode: 'invalid_or_future_decision_timestamp' },
  );
  assert.deepEqual(
    isTrustedHumanDecisionRecordValidForOperation(makeValidDecision({ expiresAtMs: 2_000 }), baseExpected),
    { ok: false, reasonCode: 'human_decision_expired' },
  );
  assert.deepEqual(
    isTrustedHumanDecisionRecordValidForOperation(makeValidDecision({ expiresAtMs: Number.NaN }), baseExpected),
    { ok: false, reasonCode: 'invalid_decision_expiry' },
  );
  assert.deepEqual(
    isTrustedHumanDecisionRecordValidForOperation(makeValidDecision({ expiresAtMs: 1_000 }), baseExpected),
    { ok: false, reasonCode: 'invalid_decision_expiry' },
  );
  assert.deepEqual(
    isTrustedHumanDecisionRecordValidForOperation(baseDecision, { ...baseExpected, nowMs: Number.NaN }),
    { ok: false, reasonCode: 'invalid_clock_now' },
  );

  // B1 Negative cases: same-SHA title drift, review/impact drift, executor/binding mismatch
  const mergeDecision = makeValidDecision({ decisionKind: 'approve_and_merge' });
  const mergeExpected = { ...baseExpected, operation: 'merge' as const };
  assert.deepEqual(
    isTrustedHumanDecisionRecordValidForOperation(mergeDecision, { ...mergeExpected, title: 'Changed Title Same SHA' }),
    { ok: false, reasonCode: 'human_decision_content_mismatch' },
  );
  assert.deepEqual(
    isTrustedHumanDecisionRecordValidForOperation(mergeDecision, { ...mergeExpected, review: 'Changed review text' }),
    { ok: false, reasonCode: 'human_decision_content_mismatch' },
  );
  assert.deepEqual(
    isTrustedHumanDecisionRecordValidForOperation(mergeDecision, { ...mergeExpected, impact: 'Changed impact text' }),
    { ok: false, reasonCode: 'human_decision_content_mismatch' },
  );
  assert.deepEqual(
    isTrustedHumanDecisionRecordValidForOperation(mergeDecision, { ...mergeExpected, bindingId: ALT_BINDING_ID }),
    { ok: false, reasonCode: 'human_decision_binding_mismatch' },
  );
  assert.deepEqual(
    isTrustedHumanDecisionRecordValidForOperation(
      makeValidDecision({ mergeIdentityMode: 'agent_profile', executorId: 'U_alice', decisionKind: 'approve_and_merge' }),
      { ...mergeExpected, mergeIdentityMode: 'agent_profile', executorId: 'BOT_gongshu' },
    ),
    { ok: false, reasonCode: 'agent_mode_principal_collision' },
  );

  // M1 Snapshot immutability: mutating the source object after snapshot MUST NOT alter frozen copy
  const mutable: Record<string, unknown> = { ...mergeDecision };
  const frozen = snapshotTrustedHumanDecisionRecord(mutable as unknown as TrustedHumanDecisionRecord);
  mutable.title = 'Mutated In-Flight Title';
  mutable.revoked = true;
  assert.equal(frozen?.title, 'Original PR Title');
  assert.equal(frozen?.revoked, undefined);
});
