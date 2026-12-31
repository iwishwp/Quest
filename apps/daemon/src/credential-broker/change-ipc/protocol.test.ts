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
  type TrustedHumanDecisionRecord,
} from './index.js';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const BINDING_ID = 'f'.repeat(64);

test('protocol rejects non-allowlisted methods, self-reported human decisions, and secret material', () => {
  // Reject arbitrary HTTP / unknown methods
  const httpAttempt = parseChangeIpcRequest(JSON.stringify({
    version: 1,
    method: 'http.request',
    payload: { url: 'https://api.github.com/user', method: 'GET' },
  }));
  assert.deepEqual(httpAttempt, { ok: false, code: 'forbidden_method' });

  // Reject client self-reported humanMergeAuthorized or extra fields in scope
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

  // Reject secret material embedded in expectedFacts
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

  // Reject oversized frames exceeding linux-peercred-helper safety budget
  const oversized = JSON.stringify({
    version: 1,
    method: 'change.get_status',
    padding: 'x'.repeat(MAX_CHANGE_IPC_FRAME_BYTES + 100),
  });
  assert.deepEqual(parseChangeIpcRequest(oversized), { ok: false, code: 'invalid_request' });

  // Reject malformed response or secret leakage in error message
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

  // Missing changeSocketPath on Linux fails closed
  const missingSocket = createIsolatedChangeAccess({
    platform: 'linux',
    brokerUid: 99999,
    helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
  });
  assert.equal(missingSocket, undefined);

  // Same-UID broker on Linux fails closed by default (forbidSameUid: true)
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

test('prerequisites and trusted human decision authority enforce policy separation and expiry', () => {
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

  const baseDecision: TrustedHumanDecisionRecord = {
    decisionId: 'dec-1',
    source: 'trusted-host-channel',
    sessionId: 'sess-1',
    humanId: 'U_alice',
    projectId: 'proj-1',
    taskId: 'task-1',
    repository: 'org/repo',
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    mergeIdentityMode: 'human',
    mergePolicyRevision: 2,
    decisionKind: 'approve_only',
    decidedAtMs: 1_000,
    expiresAtMs: 5_000,
  };

  // approve_only allows approve
  const approveOk = isTrustedHumanDecisionRecordValidForOperation(baseDecision, {
    sessionId: 'sess-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    repository: 'org/repo',
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    mergeIdentityMode: 'human',
    mergePolicyRevision: 2,
    operation: 'approve',
    nowMs: 2_000,
  });
  assert.equal(approveOk.ok, true);

  // approve_only MUST reject merge
  const mergeDenied = isTrustedHumanDecisionRecordValidForOperation(baseDecision, {
    sessionId: 'sess-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    repository: 'org/repo',
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    mergeIdentityMode: 'human',
    mergePolicyRevision: 2,
    operation: 'merge',
    nowMs: 2_000,
  });
  assert.deepEqual(mergeDenied, { ok: false, reasonCode: 'approve_only_cannot_merge' });

  // Expired decision MUST reject
  const expired = isTrustedHumanDecisionRecordValidForOperation(
    { ...baseDecision, decisionKind: 'approve_and_merge' },
    {
      sessionId: 'sess-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      repository: 'org/repo',
      number: 42,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      mergeIdentityMode: 'human',
      mergePolicyRevision: 2,
      operation: 'merge',
      nowMs: 6_000,
    },
  );
  assert.deepEqual(expired, { ok: false, reasonCode: 'human_decision_expired' });

  // Policy revision mismatch MUST reject
  const policyMismatch = isTrustedHumanDecisionRecordValidForOperation(
    { ...baseDecision, decisionKind: 'approve_and_merge' },
    {
      sessionId: 'sess-1',
      projectId: 'proj-1',
      taskId: 'task-1',
      repository: 'org/repo',
      number: 42,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      mergeIdentityMode: 'human',
      mergePolicyRevision: 3,
      operation: 'merge',
      nowMs: 2_000,
    },
  );
  assert.deepEqual(policyMismatch, { ok: false, reasonCode: 'human_decision_scope_or_version_mismatch' });
});
