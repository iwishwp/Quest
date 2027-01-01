import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DesktopChangeDecisionCoordinator,
  parseDesktopChangeApprovalRequest,
  type AuthoritativeChangeApprovalRecord,
  type AuthoritativeDaemonSnapshot,
  type NativeChangeConfirmationPrompt,
} from './change-decision-coordinator.js';
import {
  resolveChangeDecisionClientModulePath,
  type DesktopRecordHumanDecisionPayload,
  type IsolatedChangeDecisionClientLike,
} from './isolated-change-decision-bridge.js';

const HEAD_SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);

function makeChange(overrides?: Partial<AuthoritativeChangeApprovalRecord>): AuthoritativeChangeApprovalRecord {
  return {
    id: 'chg_1',
    taskId: 'task_1',
    provider: 'github',
    repository: 'acme/quest',
    number: 42,
    url: 'https://github.com/acme/quest/pull/42',
    title: 'Wire isolated change decisions',
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    review: 'Independent review passed with full isolation coverage.',
    impact: 'Desktop Main exclusively registers decisions before Daemon approve.',
    checks: 'passed',
    independentReview: 'passed',
    mergeable: true,
    executorProfileId: 'gongshu',
    executorName: '公输',
    mergeIdentityMode: 'human',
    mergePolicyRevision: 3,
    mergeActorLabel: 'octocat',
    status: 'pending',
    revision: 5,
    ...overrides,
  };
}

function makeSnapshot(change: AuthoritativeChangeApprovalRecord = makeChange()): AuthoritativeDaemonSnapshot {
  return {
    tasks: [
      {
        id: 'task_1',
        code: 'Q-42',
        projectId: 'proj_1',
        memberProfiles: [{ id: 'gongshu', name: '公输' }],
      },
    ],
    assistantState: {
      changeApprovalEnabled: true,
      changeApprovals: [change],
    },
  };
}

test('parseDesktopChangeApprovalRequest rejects renderer record/revoke/credential/snapshot smuggling', () => {
  const forbidden = [
    { changeId: 'chg_1', expectedRevision: 5, requestedAction: 'approve_and_merge', record: true },
    { changeId: 'chg_1', expectedRevision: 5, requestedAction: 'approve_and_merge', revoke: 'dec_1' },
    { changeId: 'chg_1', expectedRevision: 5, requestedAction: 'approve_and_merge', decisionKind: 'approve_and_merge' },
    { changeId: 'chg_1', expectedRevision: 5, requestedAction: 'approve_and_merge', humanVerified: true },
    { changeId: 'chg_1', expectedRevision: 5, requestedAction: 'approve_and_merge', expectedSnapshot: {} },
    { changeId: 'chg_1', expectedRevision: 5, requestedAction: 'approve_and_merge', pemPath: '/tmp/a.pem' },
    { changeId: 'chg_1', expectedRevision: -1, requestedAction: 'approve_and_merge' },
    { changeId: 'chg_1', expectedRevision: 5, requestedAction: 'record' },
  ];
  for (const bad of forbidden) {
    assert.equal(parseDesktopChangeApprovalRequest(bad), null);
  }
  const ok = parseDesktopChangeApprovalRequest({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.ok(ok);
  assert.equal(ok.changeId, 'chg_1');
});

test('resolveChangeDecisionClientModulePath never falls back to cwd and rejects symlinks', () => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-dec-empty-'));
  const emptyDesktopDist = path.join(emptyRoot, 'apps', 'desktop', 'dist');
  fs.mkdirSync(emptyDesktopDist, { recursive: true });
  try {
    assert.equal(resolveChangeDecisionClientModulePath(emptyDesktopDist), undefined);
    const built = resolveChangeDecisionClientModulePath();
    assert.ok(built, 'expected built decision-client.js to exist');
    const linkDir = path.join(emptyRoot, 'apps', 'daemon', 'dist', 'credential-broker', 'change-ipc');
    fs.mkdirSync(linkDir, { recursive: true });
    fs.symlinkSync(built, path.join(linkDir, 'decision-client.js'));
    assert.equal(resolveChangeDecisionClientModulePath(emptyDesktopDist), undefined);
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('DesktopChangeDecisionCoordinator: fails closed when disabled/non-Linux, cancels cleanly, and binds actual native user choice', async () => {
  let dialogCalls = 0;
  let recordCalls = 0;
  let submitCalls = 0;
  let capturedPrompt: NativeChangeConfirmationPrompt | undefined;
  let capturedPayload: DesktopRecordHumanDecisionPayload | undefined;
  let capturedSubmitAction: string | undefined;

  // 1. Missing / disabled client -> unavailable, zero dialog/writes
  const disabledCoord = new DesktopChangeDecisionCoordinator({
    platform: 'linux',
    client: null,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess-1',
    readAuthoritativeSnapshot: async () => makeSnapshot(),
    submitDaemonApproval: async () => {
      submitCalls += 1;
      return { ok: true, change: makeChange({ status: 'confirming', revision: 6 }) };
    },
    confirmNative: async () => {
      dialogCalls += 1;
      return 'approve_and_merge';
    },
  });
  const unavail = await disabledCoord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(unavail.status, 'unavailable');
  assert.equal(dialogCalls, 0);
  assert.equal(submitCalls, 0);

  // 2. Enabled client: native Cancel -> zero record/submit
  const client: IsolatedChangeDecisionClientLike = {
    enabled: true,
    async getStatus() {
      return { platform: 'linux', state: 'ready', reason: 'ok' };
    },
    async recordDecision(payload) {
      recordCalls += 1;
      capturedPayload = payload;
      return {
        ok: true,
        receipt: {
          decisionId: `dec_${recordCalls}`,
          bindingId: 'bind_1',
          decisionKind: payload.decisionKind,
          headSha: payload.expectedSnapshot.headSha,
          decidedAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
        },
      };
    },
    async revokeDecision() {
      return { ok: true, revokedCount: 1 };
    },
  };

  let nextChoice: 'cancel' | 'approve_only' | 'approve_and_merge' = 'cancel';
  const coord = new DesktopChangeDecisionCoordinator({
    platform: 'linux',
    client,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess-1',
    verifyActiveSession: async () => ({ valid: true, sessionId: 'sess-1' }),
    readAuthoritativeSnapshot: async () => makeSnapshot(),
    submitDaemonApproval: async (input) => {
      submitCalls += 1;
      capturedSubmitAction = input.action;
      return { ok: true, change: makeChange({ status: 'confirming', revision: 6 }) };
    },
    confirmNative: async (prompt) => {
      dialogCalls += 1;
      capturedPrompt = prompt;
      return nextChoice;
    },
  });

  const cancelled = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(dialogCalls, 1);
  assert.equal(recordCalls, 0);
  assert.equal(submitCalls, 0);
  assert.ok(capturedPrompt);
  assert.equal(capturedPrompt.defaultId, 0);
  assert.equal(capturedPrompt.cancelId, 0);
  assert.match(capturedPrompt.detail, new RegExp(HEAD_SHA));
  assert.match(capturedPrompt.detail, new RegExp(BASE_SHA));
  assert.match(capturedPrompt.detail, /acme\/quest PR #42/);
  assert.match(capturedPrompt.detail, /本人合入/);

  // 3. User downgrades from approve_and_merge to approve_only in native dialog -> BOTH broker & Daemon receive approve_only!
  nextChoice = 'approve_only';
  const approvedOnly = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(approvedOnly.status, 'approved');
  assert.equal(approvedOnly.action, 'approve_only');
  assert.equal(capturedPayload?.decisionKind, 'approve_only');
  assert.equal(capturedSubmitAction, 'approve_only');
});

test('DesktopChangeDecisionCoordinator: blocks drift, silent session switch, concurrent duplicates, and uncertain auto-replay', async () => {
  let activeSession = 'sess-A';
  let currentChange = makeChange();
  let dialogCalls = 0;
  let recordCalls = 0;
  let revokeCalls = 0;
  let submitCalls = 0;
  let daemonResult: { ok: true; change: AuthoritativeChangeApprovalRecord } | { ok: false; definitiveNonWrite: boolean } = {
    ok: true,
    change: makeChange({ status: 'confirming', revision: 6 }),
  };
  let onDialog: (() => Promise<void>) | undefined;
  let onRecord: (() => Promise<void>) | undefined;

  const client: IsolatedChangeDecisionClientLike = {
    enabled: true,
    async getStatus() {
      return { platform: 'linux', state: 'ready', reason: 'ok' };
    },
    async recordDecision(payload) {
      recordCalls += 1;
      if (onRecord) await onRecord();
      return {
        ok: true,
        receipt: {
          decisionId: `dec_${recordCalls}`,
          bindingId: 'bind_1',
          decisionKind: payload.decisionKind,
          headSha: payload.expectedSnapshot.headSha,
          decidedAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
        },
      };
    },
    async revokeDecision() {
      revokeCalls += 1;
      return { ok: true, revokedCount: 1 };
    },
  };

  const coord = new DesktopChangeDecisionCoordinator({
    platform: 'linux',
    client,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSession,
    verifyActiveSession: async () => ({ valid: true, sessionId: activeSession }),
    readAuthoritativeSnapshot: async () => makeSnapshot(currentChange),
    submitDaemonApproval: async () => {
      submitCalls += 1;
      return daemonResult;
    },
    confirmNative: async () => {
      dialogCalls += 1;
      if (onDialog) await onDialog();
      return 'approve_and_merge';
    },
  });

  // 1. Concurrent duplicate confirmAndApprove -> strictly one dialog/record/submit
  const [c1, c2] = await Promise.all([
    coord.confirmAndApprove({ changeId: 'chg_1', expectedRevision: 5, requestedAction: 'approve_and_merge' }),
    coord.confirmAndApprove({ changeId: 'chg_1', expectedRevision: 5, requestedAction: 'approve_and_merge' }),
  ]);
  assert.equal(dialogCalls, 1);
  assert.equal(recordCalls, 1);
  assert.equal(submitCalls, 1);
  assert.deepEqual([c1.status, c2.status].sort(), ['approved', 'rejected']);

  // 2. Drift during confirmation dialog -> zero record, zero Daemon submit
  recordCalls = 0;
  submitCalls = 0;
  onDialog = async () => {
    currentChange = makeChange({ headSha: 'c'.repeat(40) });
    onDialog = undefined;
  };
  const drifted = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(drifted.status, 'drifted');
  assert.equal(recordCalls, 0);
  assert.equal(submitCalls, 0);

  // 3. Silent A->B session switch during recordDecision -> revokes decision, zero Daemon submit
  currentChange = makeChange();
  activeSession = 'sess-A';
  revokeCalls = 0;
  submitCalls = 0;
  onRecord = async () => {
    activeSession = 'sess-B';
    onRecord = undefined;
  };
  const switched = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(switched.status, 'locked');
  assert.equal(revokeCalls, 1);
  assert.equal(submitCalls, 0);

  // 4. Uncertain Daemon outcome -> returns uncertain and blocks blind duplicate replay on same revision
  activeSession = 'sess-B';
  submitCalls = 0;
  daemonResult = { ok: false, definitiveNonWrite: false };
  const uncertain1 = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(uncertain1.status, 'uncertain');
  assert.equal(submitCalls, 1);

  const replayBlocked = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(replayBlocked.status, 'uncertain');
  assert.equal(replayBlocked.code, 'UNCERTAIN_PENDING_RECONCILE');
  assert.equal(submitCalls, 1, 'must never auto-replay or re-submit on same uncertain revision');
});

test('B1 & B2 regressions: revokes on pre-submit throw/stale/blocked, preserves waiting_checks, blocks post-submit silent A->B leak, and enforces full impact + strict identity', async () => {
  let activeSession = 'sess-A';
  const longImpact = `关键影响全文：${'修改涉及凭据隔离边界与合入策略验证。'.repeat(12)}【末尾关键校验点】`;
  assert.ok(longImpact.length > 220);

  let currentChange = makeChange({ impact: longImpact });
  let snapReads = 0;
  let throwOnThirdSnap = false;
  let revokedIds: string[] = [];
  let submitCalls = 0;
  let capturedPrompt: NativeChangeConfirmationPrompt | undefined;
  let submitHandler: () => Promise<
    { ok: true; change: AuthoritativeChangeApprovalRecord }
    | { ok: false; definitiveNonWrite: boolean }
  > = async () => ({ ok: true, change: makeChange({ status: 'waiting_checks', revision: 6 }) });

  const client: IsolatedChangeDecisionClientLike = {
    enabled: true,
    async getStatus() {
      return { platform: 'linux', state: 'ready', reason: 'ok' };
    },
    async recordDecision(payload) {
      return {
        ok: true,
        receipt: {
          decisionId: `dec_${snapReads}_${submitCalls}`,
          bindingId: 'bind_1',
          decisionKind: payload.decisionKind,
          headSha: payload.expectedSnapshot.headSha,
          decidedAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
        },
      };
    },
    async revokeDecision(payload) {
      if (payload.decisionId) revokedIds.push(payload.decisionId);
      return { ok: true, revokedCount: 1 };
    },
  };

  const coord = new DesktopChangeDecisionCoordinator({
    platform: 'linux',
    client,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSession,
    verifyActiveSession: async () => ({ valid: true, sessionId: activeSession }),
    readAuthoritativeSnapshot: async () => {
      snapReads += 1;
      if (throwOnThirdSnap && snapReads === 3) {
        throw new Error('daemon snapshot disconnected');
      }
      return makeSnapshot(currentChange);
    },
    submitDaemonApproval: async () => {
      submitCalls += 1;
      return submitHandler();
    },
    confirmNative: async (prompt) => {
      capturedPrompt = prompt;
      return 'approve_and_merge';
    },
  });

  // 1. Strict identity: human mergeIdentityMode with missing mergeActorLabel is rejected (never silently falls back to executorName)
  currentChange = makeChange({ mergeIdentityMode: 'human', mergeActorLabel: undefined });
  const missingActor = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(missingActor.status, 'rejected');
  assert.equal(submitCalls, 0);

  // 2. B1-a: 3rd readAuthoritativeSnapshot throws AFTER recordDecision succeeds -> exact revoke, 0 submit
  currentChange = makeChange({ impact: longImpact });
  snapReads = 0;
  revokedIds = [];
  throwOnThirdSnap = true;
  const threwPreSubmit = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(threwPreSubmit.status, 'failed');
  assert.equal(submitCalls, 0);
  assert.equal(revokedIds.length, 1, 'must revoke recorded decision when pre-submit snapshot throws');
  assert.ok(capturedPrompt?.detail.includes('【末尾关键校验点】'), 'full impact text must be visible in native dialog');
  throwOnThirdSnap = false;

  // 3. B1-b: HTTP 200 status=stale -> revokes decision, returns drifted (NOT approved)
  revokedIds = [];
  submitHandler = async () => ({ ok: true, change: makeChange({ status: 'stale', revision: 6 }) });
  const staleRes = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(staleRes.status, 'drifted');
  assert.equal(staleRes.code, 'CHANGE_STALE');
  assert.equal(revokedIds.length, 1);

  // 4. B1-b: HTTP 200 status=blocked -> revokes decision, returns rejected (NOT approved)
  revokedIds = [];
  submitHandler = async () => ({ ok: true, change: makeChange({ status: 'blocked', revision: 6 }) });
  const blockedRes = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(blockedRes.status, 'rejected');
  assert.equal(blockedRes.code, 'CHANGE_BLOCKED');
  assert.equal(revokedIds.length, 1);

  // 5. Positive control: HTTP 200 status=waiting_checks -> preserves decision (0 revoke!) for CI completion
  revokedIds = [];
  submitHandler = async () => ({
    ok: true,
    change: makeChange({ status: 'waiting_checks', revision: 6, approvedBy: 'octocat' }),
  });
  const waitingCiRes = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(waitingCiRes.status, 'approved');
  assert.equal(waitingCiRes.change.status, 'waiting_checks');
  assert.equal(revokedIds.length, 0, 'waiting_checks must keep valid registered decision for background CI merge');

  // 6. B2: Silent A->B session switch WHILE submitDaemonApproval is awaiting -> NEVER returns A's approved/change to B
  activeSession = 'sess-A';
  revokedIds = [];
  submitHandler = async () => {
    activeSession = 'sess-B';
    return {
      ok: true,
      change: makeChange({ status: 'waiting_checks', revision: 6, approvedBy: 'session-A-human' }),
    };
  };
  const leakedRes = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(leakedRes.status, 'locked');
  assert.equal(leakedRes.code, 'SESSION_CHANGED_AFTER_SUBMIT');
  assert.equal('change' in leakedRes, false, 'must never leak session A change payload to session B');

  // 7. Disconnect/throw AFTER submitDaemonApproval initiated -> returns uncertain (not failed) and blocks blind replay
  activeSession = 'sess-B';
  currentChange = makeChange({ revision: 7, impact: longImpact });
  revokedIds = [];
  submitCalls = 0;
  submitHandler = async () => {
    throw new Error('ECONNRESET');
  };
  const disconnectRes = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 7,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(disconnectRes.status, 'uncertain');
  assert.equal(disconnectRes.code, 'DAEMON_SUBMIT_THREW');
  assert.equal(revokedIds.length, 0);
  assert.equal(submitCalls, 1);

  const blindRetry = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 7,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(blindRetry.status, 'uncertain');
  assert.equal(blindRetry.code, 'UNCERTAIN_PENDING_RECONCILE');
  assert.equal(submitCalls, 1);
});

test('B1 revocation residual: unconfirmed revoke (ok:false / revokedCount:0 / throw) never claims revoked, blocks same-rev retry, isolates sessions, and supports exact recovery', async () => {
  let activeSession = 'sess-A';
  let decisionSeq = 0;
  let dialogCalls = 0;
  let recordCalls = 0;
  let submitCalls = 0;
  let snapReads = 0;
  let throwOnSnap = 0;
  let revokeMode: 'fail' | 'zero' | 'throw' | 'ok' = 'fail';
  const revokeTargets: string[] = [];
  let submitStatus: 'stale' | 'blocked' | 'waiting_checks' = 'stale';

  const client: IsolatedChangeDecisionClientLike = {
    enabled: true,
    async getStatus() {
      return { platform: 'linux', state: 'ready', reason: 'ok' };
    },
    async recordDecision(payload) {
      recordCalls += 1;
      decisionSeq += 1;
      return {
        ok: true,
        receipt: {
          decisionId: `dec_exact_${decisionSeq}`,
          bindingId: 'bind_1',
          decisionKind: payload.decisionKind,
          headSha: payload.expectedSnapshot.headSha,
          decidedAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
        },
      };
    },
    async revokeDecision(payload) {
      if (payload.decisionId) revokeTargets.push(payload.decisionId);
      if (revokeMode === 'fail') {
        return { ok: false, code: 'service_unavailable' };
      }
      if (revokeMode === 'zero') {
        return { ok: true, revokedCount: 0 };
      }
      if (revokeMode === 'throw') {
        throw new Error('socket timeout');
      }
      return { ok: true, revokedCount: 1 };
    },
  };

  const coord = new DesktopChangeDecisionCoordinator({
    platform: 'linux',
    client,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSession,
    verifyActiveSession: async () => ({ valid: true, sessionId: activeSession }),
    readAuthoritativeSnapshot: async () => {
      snapReads += 1;
      if (throwOnSnap > 0 && snapReads === throwOnSnap) {
        throw new Error('snap error');
      }
      return makeSnapshot(makeChange());
    },
    submitDaemonApproval: async () => {
      submitCalls += 1;
      return { ok: true, change: makeChange({ status: submitStatus, revision: 6 }) };
    },
    confirmNative: async () => {
      dialogCalls += 1;
      return 'approve_and_merge';
    },
  });

  // 1. Pre-record throw (no decision recorded) -> 0 revokes and MUST NOT claim 已撤销
  throwOnSnap = 1;
  const preRecordErr = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(preRecordErr.status, 'failed');
  assert.equal(preRecordErr.message.includes('已撤销'), false);
  assert.equal(preRecordErr.message.includes('已确认撤销'), false);
  assert.equal(revokeTargets.length, 0);
  throwOnSnap = 0;

  // 2. HTTP 200 stale with revokeDecision returning { ok: false, code: 'service_unavailable' }
  revokeMode = 'fail';
  submitStatus = 'stale';
  const staleUnconfirmed = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(staleUnconfirmed.status, 'uncertain');
  assert.equal(staleUnconfirmed.code, 'REVOKE_PENDING_RECONCILE');
  assert.equal(staleUnconfirmed.message.includes('已撤销'), false);
  assert.equal(staleUnconfirmed.message.includes('已确认撤销'), false);
  assert.deepEqual(revokeTargets, ['dec_exact_1']);

  // 3. Same-revision confirmAndApprove blocks with pendingRevision: 5 (zero dialog/record/submit);
  //    retryPendingRevocation with revokedCount === 0 stays uncertain and retries ONLY dec_exact_1
  revokeMode = 'zero';
  const sameRevBlocked = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(sameRevBlocked.status, 'uncertain');
  assert.equal(sameRevBlocked.code, 'REVOKE_PENDING_RECONCILE');
  assert.equal(sameRevBlocked.pendingRevision, 5);
  assert.equal(dialogCalls, 1);
  assert.equal(recordCalls, 1);
  assert.equal(submitCalls, 1);

  const zeroRetry = await coord.retryPendingRevocation({
    changeId: 'chg_1',
    expectedRevision: 5,
  });
  assert.equal(zeroRetry.status, 'uncertain');
  assert.equal(zeroRetry.code, 'REVOKE_PENDING_RECONCILE');
  assert.equal(dialogCalls, 1);
  assert.equal(recordCalls, 1);
  assert.equal(submitCalls, 1);
  assert.deepEqual(revokeTargets, ['dec_exact_1', 'dec_exact_1']);

  // 4. Retry when revokeDecision throws still stays REVOKE_PENDING_RECONCILE
  revokeMode = 'throw';
  const throwRetry = await coord.retryPendingRevocation({
    changeId: 'chg_1',
    expectedRevision: 5,
  });
  assert.equal(throwRetry.status, 'uncertain');
  assert.equal(throwRetry.code, 'REVOKE_PENDING_RECONCILE');
  assert.deepEqual(revokeTargets, ['dec_exact_1', 'dec_exact_1', 'dec_exact_1']);

  // 5. Different session (sess-B) MUST NOT revoke sess-A's pending decision or overwrite it
  activeSession = 'sess-B';
  revokeMode = 'ok';
  const otherSessBlocked = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(otherSessBlocked.status, 'uncertain');
  assert.equal(otherSessBlocked.code, 'REVOKE_PENDING_OTHER_SESSION');
  assert.equal(revokeTargets.length, 3, 'other session must never revoke sess-A decision');

  // 6. Dedicated revoke-only retryPendingRevocation:
  //    - rejects smuggled decisionId/action
  //    - other session (sess-B) is rejected
  //    - original session (sess-A) revokes ONLY dec_exact_1 with ZERO dialog/record/submit
  //    - repeated call after already cleared by another entry returns already_resolved with ZERO new approval!
  assert.equal(
    (await coord.retryPendingRevocation({ changeId: 'chg_1', expectedRevision: 5, decisionId: 'dec_exact_1' })).status,
    'rejected',
  );

  activeSession = 'sess-B';
  const retryOtherSess = await coord.retryPendingRevocation({ changeId: 'chg_1', expectedRevision: 5 });
  assert.equal(retryOtherSess.status, 'uncertain');
  assert.equal(retryOtherSess.code, 'REVOKE_PENDING_OTHER_SESSION');
  assert.equal(revokeTargets.length, 3);

  activeSession = 'sess-A';
  const recovered = await coord.retryPendingRevocation({ changeId: 'chg_1', expectedRevision: 5 });
  assert.equal(recovered.status, 'revoked');
  assert.equal(recovered.code, 'PREVIOUS_DECISION_REVOKED');
  assert.deepEqual(revokeTargets, ['dec_exact_1', 'dec_exact_1', 'dec_exact_1', 'dec_exact_1']);
  assert.equal(dialogCalls, 1, 'retryPendingRevocation must never open native dialog');
  assert.equal(recordCalls, 1, 'retryPendingRevocation must never call recordDecision');
  assert.equal(submitCalls, 1, 'retryPendingRevocation must never call submitDaemonApproval');

  // Calling retryPendingRevocation again (simulating second UI entry point after first already cleared)
  // MUST return already_resolved and NEVER fall through into a new approval!
  const alreadyCleaned = await coord.retryPendingRevocation({ changeId: 'chg_1', expectedRevision: 5 });
  assert.equal(alreadyCleaned.status, 'already_resolved');
  assert.equal(alreadyCleaned.code, 'NO_PENDING_REVOKE');
  assert.equal(dialogCalls, 1);
  assert.equal(recordCalls, 1);
  assert.equal(submitCalls, 1);

  submitStatus = 'waiting_checks';
  const freshOk = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(freshOk.status, 'approved');
  assert.equal(freshOk.change.status, 'waiting_checks');
  assert.equal(revokeTargets.length, 4, 'waiting_checks must not revoke the newly registered decision');
});

test('cross-version revocation guard: re-tracking stale/blocked changeId to r7 blocks new approval until r5 d1 is confirmed revoked, isolates other sessions, and supports second-entry already_resolved', async () => {
  let activeSession = 'sess-A';
  let currentRevision = 5;
  let decisionSeq = 0;
  let dialogCalls = 0;
  let recordCalls = 0;
  let submitCalls = 0;
  let revokeShouldSucceed = false;
  let submitStatus: 'blocked' | 'waiting_checks' = 'blocked';
  const revokeTargets: string[] = [];

  const client: IsolatedChangeDecisionClientLike = {
    enabled: true,
    async getStatus() {
      return { platform: 'linux', state: 'ready', reason: 'ok' };
    },
    async recordDecision(payload) {
      recordCalls += 1;
      decisionSeq += 1;
      return {
        ok: true,
        receipt: {
          decisionId: `d${decisionSeq}`,
          bindingId: 'bind_1',
          decisionKind: payload.decisionKind,
          headSha: payload.expectedSnapshot.headSha,
          decidedAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
        },
      };
    },
    async revokeDecision(payload) {
      if (payload.decisionId) revokeTargets.push(payload.decisionId);
      if (!revokeShouldSucceed) {
        return { ok: false, code: 'service_unavailable' };
      }
      return { ok: true, revokedCount: 1 };
    },
  };

  const coord = new DesktopChangeDecisionCoordinator({
    platform: 'linux',
    client,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSession,
    verifyActiveSession: async () => ({ valid: true, sessionId: activeSession }),
    readAuthoritativeSnapshot: async () => makeSnapshot(makeChange({ revision: currentRevision })),
    submitDaemonApproval: async () => {
      submitCalls += 1;
      return {
        ok: true,
        change: makeChange({ status: submitStatus, revision: currentRevision + 1 }),
      };
    },
    confirmNative: async () => {
      dialogCalls += 1;
      return 'approve_and_merge';
    },
  });

  // 1. r5 records d1, Daemon returns HTTP 200 blocked (r6), revoke fails -> pending (chg_1, r5 -> d1)
  const r5Res = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 5,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(r5Res.status, 'uncertain');
  assert.equal(r5Res.code, 'REVOKE_PENDING_RECONCILE');
  assert.equal(r5Res.pendingRevision, 5);
  assert.deepEqual(revokeTargets, ['d1']);
  assert.equal(recordCalls, 1);
  assert.equal(submitCalls, 1);

  // 2. Re-track reuses chg_1 at r7 (like change-flow/index.ts:245).
  //    Attempting confirmAndApprove(r7) in the SAME session MUST NOT open dialog,
  //    MUST NOT register d2, MUST NOT overwrite d1, and MUST return pendingRevision: 5.
  currentRevision = 7;
  const r7Blocked = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 7,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(r7Blocked.status, 'uncertain');
  assert.equal(r7Blocked.code, 'REVOKE_PENDING_RECONCILE');
  assert.equal(r7Blocked.pendingRevision, 5);
  assert.equal(dialogCalls, 1);
  assert.equal(recordCalls, 1);
  assert.equal(submitCalls, 1);

  // 3. Another session (sess-B) trying confirmAndApprove(r7) OR retryPendingRevocation(r5 / r7)
  //    MUST uniformly get REVOKE_PENDING_OTHER_SESSION with zero revision leakage (cannot distinguish r5 vs r7).
  activeSession = 'sess-B';
  const otherSessR7 = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 7,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(otherSessR7.status, 'uncertain');
  assert.equal(otherSessR7.code, 'REVOKE_PENDING_OTHER_SESSION');
  assert.equal('pendingRevision' in otherSessR7 ? otherSessR7.pendingRevision : undefined, undefined);

  const otherRetryR5 = await coord.retryPendingRevocation({ changeId: 'chg_1', expectedRevision: 5 });
  const otherRetryR7 = await coord.retryPendingRevocation({ changeId: 'chg_1', expectedRevision: 7 });
  assert.equal(otherRetryR5.status, 'uncertain');
  assert.equal(otherRetryR5.code, 'REVOKE_PENDING_OTHER_SESSION');
  assert.equal(otherRetryR5.pendingRevision, undefined);
  assert.equal(otherRetryR7.status, 'uncertain');
  assert.equal(otherRetryR7.code, 'REVOKE_PENDING_OTHER_SESSION');
  assert.equal(otherRetryR7.pendingRevision, undefined);
  assert.equal(otherRetryR5.message, otherRetryR7.message);

  assert.equal(dialogCalls, 1);
  assert.equal(recordCalls, 1);
  assert.equal(submitCalls, 1);

  // 4. Back in sess-A, retryPendingRevocation(r7) does NOT auto-upgrade AND does NOT falsely claim already_resolved
  //    while r5 is still pending; retryPendingRevocation(r5) targets ONLY d1 and succeeds once broker recovers.
  activeSession = 'sess-A';
  const wrongRevRetry = await coord.retryPendingRevocation({ changeId: 'chg_1', expectedRevision: 7 });
  assert.equal(wrongRevRetry.status, 'uncertain');
  assert.equal(wrongRevRetry.code, 'REVOKE_PENDING_RECONCILE');
  assert.equal(wrongRevRetry.pendingRevision, 5);
  assert.equal(revokeTargets.length, 1);

  revokeShouldSucceed = true;
  const revokeR5 = await coord.retryPendingRevocation({ changeId: 'chg_1', expectedRevision: 5 });
  assert.equal(revokeR5.status, 'revoked');
  assert.equal(revokeR5.code, 'PREVIOUS_DECISION_REVOKED');
  assert.deepEqual(revokeTargets, ['d1', 'd1']);
  assert.equal(dialogCalls, 1);
  assert.equal(recordCalls, 1);
  assert.equal(submitCalls, 1);

  // 5. Positive control: second entry point calling retryPendingRevocation(r5) after already cleared
  //    returns already_resolved with 0 new approvals.
  const secondEntry = await coord.retryPendingRevocation({ changeId: 'chg_1', expectedRevision: 5 });
  assert.equal(secondEntry.status, 'already_resolved');
  assert.equal(secondEntry.code, 'NO_PENDING_REVOKE');
  assert.equal(dialogCalls, 1);
  assert.equal(recordCalls, 1);
  assert.equal(submitCalls, 1);

  // 6. Now that d1 is confirmed revoked, r7 can proceed normally and register d2.
  submitStatus = 'waiting_checks';
  const r7Ok = await coord.confirmAndApprove({
    changeId: 'chg_1',
    expectedRevision: 7,
    requestedAction: 'approve_and_merge',
  });
  assert.equal(r7Ok.status, 'approved');
  assert.equal(r7Ok.change.status, 'waiting_checks');
  assert.equal(recordCalls, 2);
  assert.equal(submitCalls, 2);
});
