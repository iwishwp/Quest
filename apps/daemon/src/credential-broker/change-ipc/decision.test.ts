import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ChangeWriteRejected } from '../../change-flow/index.js';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
} from '../host/linux-peercred.js';
import {
  createBrokerTrustedHumanDecisionAuthority,
  createIsolatedChangeClient,
  createIsolatedChangeDecisionClient,
  parseChangeDecisionIpcRequest,
  type RecordHumanDecisionPayload,
} from './index.js';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const REVIEW_SUMMARY = '明鉴独立审查通过：决定来源隔离完备';
const IMPACT_SUMMARY = '仅影响 change-ipc 决定登记通道';
const TITLE = 'M3.6.8 Trusted Decision PR';

const WORKER_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'decision-worker.fixture.ts',
);

interface DecisionWorkerHarness {
  readonly changeSocketPath: string;
  readonly decisionSocketPath: string;
  readonly helperBinaryPath: string;
  readonly brokerUid: number;
  readonly tempDir: string;
  sendCmd(cmd: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

async function startDecisionWorker(
  helperBinaryPath: string,
  options?: {
    readonly enableIsolationGate?: boolean;
    readonly enableSessionMapper?: boolean;
    readonly brokerEpochId?: string;
  },
): Promise<DecisionWorkerHarness> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-decision-ipc-'));
  fs.chmodSync(tempDir, 0o700);
  const changeSocketPath = path.join(tempDir, 'change.sock');
  const decisionSocketPath = path.join(tempDir, 'decision.sock');
  const journalPath = path.join(tempDir, 'grants.json');

  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    ['--import', 'tsx', WORKER_SCRIPT],
    {
      env: {
        ...process.env,
        QUEST_TEST_CHANGE_SOCKET: changeSocketPath,
        QUEST_TEST_DECISION_SOCKET: decisionSocketPath,
        QUEST_TEST_HELPER_BIN: helperBinaryPath,
        QUEST_TEST_JOURNAL_PATH: journalPath,
        QUEST_TEST_BROKER_EPOCH: options?.brokerEpochId ?? 'epoch-decision-test-1',
        QUEST_TEST_ENABLE_ISOLATION_GATE: options?.enableIsolationGate === false ? '0' : '1',
        QUEST_TEST_ENABLE_SESSION_MAPPER: options?.enableSessionMapper === false ? '0' : '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const rl = readline.createInterface({ input: child.stdout });
  const pending: Array<(msg: Record<string, unknown>) => void> = [];
  let stderrBuf = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderrBuf += chunk; });

  const nextMessage = () => new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`decision_worker_timeout stderr=${stderrBuf}`));
    }, 10_000);
    const onExit = (code: number | null) => {
      clearTimeout(timer);
      reject(new Error(`decision_worker_exited:${String(code)} stderr=${stderrBuf}`));
    };
    child.once('exit', onExit);
    pending.push((msg) => {
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(msg);
    });
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const waiter = pending.shift();
      if (waiter) waiter(parsed);
    } catch {
      // ignore non-json
    }
  });

  const readyMsg = await nextMessage();
  assert.equal(readyMsg.ready, true, `decision worker failed: ${stderrBuf}`);

  async function sendCmd(cmd: Record<string, unknown>): Promise<Record<string, unknown>> {
    const wait = nextMessage();
    child.stdin.write(`${JSON.stringify(cmd)}\n`);
    return wait;
  }

  async function close(): Promise<void> {
    try {
      await sendCmd({ cmd: 'shutdown' });
    } catch {
      child.kill('SIGTERM');
    }
    rl.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  return {
    changeSocketPath,
    decisionSocketPath,
    helperBinaryPath,
    brokerUid: readyMsg.uid as number,
    tempDir,
    sendCmd,
    close,
  };
}

function makeRecordPayload(
  overrides: Partial<RecordHumanDecisionPayload> = {},
): RecordHumanDecisionPayload {
  return {
    projectId: 'proj-dec',
    taskId: 'task-dec',
    executorProfileId: 'gongshu',
    ref: { provider: 'github', repository: 'org/repo', number: 42 },
    mergeIdentityMode: 'agent_profile',
    mergePolicyRevision: 0,
    decisionKind: 'approve_and_merge',
    expectedSnapshot: {
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      title: TITLE,
      review: REVIEW_SUMMARY,
      impact: IMPACT_SUMMARY,
      independentReview: 'passed',
    },
    ...overrides,
  };
}

const compiled = process.platform === 'linux' ? compileLinuxPeerCredHelperForTest() : { ok: false as const, reason: 'not_linux' };

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

test('decision protocol and client reject self-reported identity fields, non-Linux platforms, and same-UID brokers', async () => {
  // Reject caller-supplied sessionId / humanId / bindingId
  const spoofedSession = parseChangeDecisionIpcRequest(JSON.stringify({
    version: 1,
    method: 'change_decision.record',
    payload: {
      ...makeRecordPayload(),
      sessionId: 'sess-spoofed',
    },
  }));
  assert.deepEqual(spoofedSession, { ok: false, code: 'invalid_request' });

  const spoofedHuman = parseChangeDecisionIpcRequest(JSON.stringify({
    version: 1,
    method: 'change_decision.record',
    payload: {
      ...makeRecordPayload(),
      humanId: 'U_spoofed',
    },
  }));
  assert.deepEqual(spoofedHuman, { ok: false, code: 'invalid_request' });

  // Windows & macOS fail closed
  for (const platform of ['win32', 'darwin']) {
    const client = createIsolatedChangeDecisionClient({
      platform,
      decisionSocketPath: '/run/quest-broker/decision.sock',
      brokerUid: 99999,
      helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
    });
    assert.equal(client.enabled, false);
    const status = await client.getStatus();
    assert.equal(status.state, 'unavailable');
    assert.equal(status.reason, 'unsupported_platform');
    const rec = await client.recordDecision(makeRecordPayload());
    assert.equal(rec.ok, false);
    if (!rec.ok) assert.equal(rec.code, 'unsupported_platform');
  }

  // Same-UID broker on Linux fails closed
  const selfUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const sameUid = createIsolatedChangeDecisionClient({
    platform: 'linux',
    decisionSocketPath: '/run/quest-broker/decision.sock',
    brokerUid: selfUid,
    helperBinaryPath: '/bin/sh',
  });
  assert.equal(sameUid.enabled, false);
});

test('authority serializes concurrent registrations and rejects overlapping in-flight attempts', async () => {
  const authority = createBrokerTrustedHumanDecisionAuthority({
    brokerEpochId: 'epoch-concurrent-1',
    isSessionLive: () => true,
    now: () => 1_700_000_000_000,
  });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

  const baseInput = {
    osSession: {
      sessionId: 'sess-1',
      desktopSessionId: 'logind-1',
      subjectPid: 1000,
      subjectStartTimeTicks: '100',
      uid: 1000,
      source: 'os-human-verification' as const,
      verifiedAtMs: 1_700_000_000_000,
    },
    projectId: 'proj-1',
    taskId: 'task-1',
    executorProfileId: 'gongshu',
    ref: { provider: 'github' as const, repository: 'org/repo', number: 42 },
    mergeIdentityMode: 'agent_profile' as const,
    mergePolicyRevision: 0,
    decisionKind: 'approve_and_merge' as const,
    expectedSnapshot: makeRecordPayload().expectedSnapshot,
    assertOsSessionLive: () => true,
  };

  const firstPromise = authority.registerDecision({
    ...baseInput,
    async inspectLiveTarget() {
      await firstGate;
      return {
        humanId: 'U_alice',
        executorProfileId: 'gongshu',
        executorId: 'BOT_gongshu',
        bindingId: 'a'.repeat(64),
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 0,
        facts: {
          provider: 'github',
          repository: 'org/repo',
          number: 42,
          url: 'https://github.com/org/repo/pull/42',
          title: TITLE,
          baseRef: 'main',
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          review: REVIEW_SUMMARY,
          impact: IMPACT_SUMMARY,
          checks: 'pending',
          independentReview: 'passed',
          mergeable: false,
        },
      };
    },
  });

  // Second concurrent registration for same PR MUST be rejected immediately
  const secondResult = await authority.registerDecision({
    ...baseInput,
    inspectLiveTarget: async () => undefined,
  });
  assert.equal(secondResult.ok, false);
  if (!secondResult.ok) {
    assert.equal(secondResult.code, 'concurrent_registration');
  }

  releaseFirst();
  const firstResult = await firstPromise;
  assert.equal(firstResult.ok, true);
  authority.dispose();
});

test('B1, B2 & M1 deterministic authority checks: in-flight revocation without collateral harm, permanent discard on session loss, missing isSessionLive fail-closed, and input/live freeze against mutation', async () => {
  const makeLive = (bindingId = 'a'.repeat(64)) => ({
    humanId: 'U_alice',
    executorProfileId: 'gongshu',
    executorId: 'BOT_gongshu',
    bindingId,
    mergeIdentityMode: 'agent_profile' as const,
    mergePolicyRevision: 0,
    facts: {
      provider: 'github' as const,
      repository: 'org/repo',
      number: 42,
      url: 'https://github.com/org/repo/pull/42',
      title: TITLE,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      review: REVIEW_SUMMARY,
      impact: IMPACT_SUMMARY,
      checks: 'pending' as const,
      independentReview: 'passed' as const,
      mergeable: false,
    },
  });

  const baseQuery = {
    sessionId: 'sess-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    executorProfileId: 'gongshu',
    repository: 'org/repo',
    number: 42,
    mergeIdentityMode: 'agent_profile' as const,
    mergePolicyRevision: 0,
    operation: 'approve' as const,
  };

  // B2: missing isSessionLive MUST fail closed
  const noLiveCheck = createBrokerTrustedHumanDecisionAuthority({
    brokerEpochId: 'epoch-no-live',
    isSessionLive: undefined as unknown as (sessionId: string) => boolean,
    now: () => 1_700_000_000_000,
  });
  const blockedNoLive = await noLiveCheck.registerDecision({
    osSession: {
      sessionId: 'sess-1',
      desktopSessionId: 'logind-1',
      subjectPid: 1000,
      subjectStartTimeTicks: '100',
      uid: 1000,
      source: 'os-human-verification',
      verifiedAtMs: 1_700_000_000_000,
    },
    projectId: 'proj-1',
    taskId: 'task-1',
    executorProfileId: 'gongshu',
    ref: { provider: 'github', repository: 'org/repo', number: 42 },
    mergeIdentityMode: 'agent_profile',
    mergePolicyRevision: 0,
    decisionKind: 'approve_and_merge',
    expectedSnapshot: makeRecordPayload().expectedSnapshot,
    inspectLiveTarget: async () => makeLive(),
    assertOsSessionLive: () => true,
  });
  assert.equal(blockedNoLive.ok, false);
  assert.equal(noLiveCheck.getLiveDecision(baseQuery), undefined);
  noLiveCheck.dispose();

  // B1: revokeTask, revokeBinding, and same-scope revokeDecisions during suspended inspectLiveTarget MUST abort commit
  let sessionAlive = true;
  const authority = createBrokerTrustedHumanDecisionAuthority({
    brokerEpochId: 'epoch-b1-b2-m1',
    isSessionLive: () => sessionAlive,
    now: () => 1_700_000_000_000,
  });

  for (const revokeAction of [
    () => authority.revokeTask('proj-1', 'task-1'),
    () => authority.revokeBinding('a'.repeat(64)),
    () => authority.revokeDecisions({ projectId: 'proj-1', taskId: 'task-1', repository: 'org/repo', number: 42 }),
  ]) {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const pending = authority.registerDecision({
      osSession: {
        sessionId: 'sess-1',
        desktopSessionId: 'logind-1',
        subjectPid: 1000,
        subjectStartTimeTicks: '100',
        uid: 1000,
        source: 'os-human-verification',
        verifiedAtMs: 1_700_000_000_000,
      },
      projectId: 'proj-1',
      taskId: 'task-1',
      executorProfileId: 'gongshu',
      ref: { provider: 'github', repository: 'org/repo', number: 42 },
      mergeIdentityMode: 'agent_profile',
      mergePolicyRevision: 0,
      decisionKind: 'approve_and_merge',
      expectedSnapshot: makeRecordPayload().expectedSnapshot,
      async inspectLiveTarget() {
        await gate;
        return makeLive('a'.repeat(64));
      },
      assertOsSessionLive: () => true,
    });
    revokeAction();
    release();
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(authority.getLiveDecision(baseQuery), undefined);
  }

  // B1: revoking an UNRELATED task/binding during suspended inspectLiveTarget MUST NOT abort this registration
  {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const pending = authority.registerDecision({
      osSession: {
        sessionId: 'sess-1',
        desktopSessionId: 'logind-1',
        subjectPid: 1000,
        subjectStartTimeTicks: '100',
        uid: 1000,
        source: 'os-human-verification',
        verifiedAtMs: 1_700_000_000_000,
      },
      projectId: 'proj-1',
      taskId: 'task-1',
      executorProfileId: 'gongshu',
      ref: { provider: 'github', repository: 'org/repo', number: 42 },
      mergeIdentityMode: 'agent_profile',
      mergePolicyRevision: 0,
      decisionKind: 'approve_and_merge',
      expectedSnapshot: makeRecordPayload().expectedSnapshot,
      async inspectLiveTarget() {
        await gate;
        return makeLive('a'.repeat(64));
      },
      assertOsSessionLive: () => true,
    });
    authority.revokeTask('proj-1', 'other-task');
    authority.revokeBinding('b'.repeat(64));
    release();
    const res = await pending;
    assert.equal(res.ok, true);
    assert.ok(authority.getLiveDecision(baseQuery));
  }

  // B2: when isSessionLive flips false, stored decision is PERMANENTLY discarded; flipping back to true MUST NOT resurrect it
  sessionAlive = false;
  assert.equal(authority.getLiveDecision(baseQuery), undefined);
  sessionAlive = true;
  assert.equal(authority.getLiveDecision(baseQuery), undefined);

  // M1: synchronous mutation of input.decisionKind (approve_only -> approve_and_merge) and live object mutation MUST NOT escalate
  {
    let releaseInspect!: () => void;
    const inspectGate = new Promise<void>((r) => { releaseInspect = r; });
    let releaseReverify!: () => void;
    const reverifyGate = new Promise<void>((r) => { releaseReverify = r; });
    const mutableLive = makeLive('a'.repeat(64));
    const mutableInput = {
      osSession: {
        sessionId: 'sess-1',
        desktopSessionId: 'logind-1',
        subjectPid: 1000,
        subjectStartTimeTicks: '100',
        uid: 1000,
        source: 'os-human-verification' as const,
        verifiedAtMs: 1_700_000_000_000,
      },
      projectId: 'proj-1',
      taskId: 'task-1',
      executorProfileId: 'gongshu',
      ref: { provider: 'github' as const, repository: 'org/repo', number: 42 },
      mergeIdentityMode: 'agent_profile' as const,
      mergePolicyRevision: 0,
      decisionKind: 'approve_only' as 'approve_only' | 'approve_and_merge',
      expectedSnapshot: { ...makeRecordPayload().expectedSnapshot },
      async inspectLiveTarget() {
        await inspectGate;
        return mutableLive;
      },
      async assertOsSessionLive() {
        await reverifyGate;
        return true;
      },
    };

    const pending = authority.registerDecision(mutableInput);
    // Synchronously attempt to escalate decisionKind and alter title before first await resolves
    mutableInput.decisionKind = 'approve_and_merge';
    mutableInput.expectedSnapshot.title = 'Escalated Title';
    releaseInspect();
    // Wait a microtask so inspectLiveTarget completes and enters assertOsSessionLive
    await new Promise((r) => setTimeout(r, 10));
    mutableLive.executorId = 'BOT_hijacked';
    mutableLive.facts.title = 'Hijacked Live Title';
    releaseReverify();

    const res = await pending;
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.record.decisionKind, 'approve_only');
      assert.equal(res.record.executorId, 'BOT_gongshu');
      assert.equal(res.record.title, TITLE);
    }
    const stored = authority.getLiveDecision(baseQuery);
    assert.equal(stored?.decisionKind, 'approve_only');
    assert.equal(stored?.executorId, 'BOT_gongshu');
  }

  authority.dispose();
});

test(
  'B2 cross-process E2E: missing resolveQuestSessionId fails closed without falling back to raw OS session',
  { skip: !compiled.ok },
  async () => {
    const harness = await startDecisionWorker(compiled.ok ? compiled.binaryPath : '', {
      enableSessionMapper: false,
    });
    try {
      const decisionClient = createIsolatedChangeDecisionClient({
        platform: 'linux',
        decisionSocketPath: harness.decisionSocketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false,
      });
      const status = await decisionClient.getStatus();
      assert.equal(status.state, 'unavailable');
      assert.equal(status.reason, 'isolation_unverified');

      const rec = await decisionClient.recordDecision(makeRecordPayload());
      assert.equal(rec.ok, false);
      if (!rec.ok) assert.equal(rec.code, 'isolation_unverified');
    } finally {
      await harness.close();
    }
  },
);

test(
  'cross-process E2E: missing OS isolation gate fails closed and blocks registration & writes',
  { skip: !compiled.ok },
  async () => {
    const harness = await startDecisionWorker(compiled.ok ? compiled.binaryPath : '', {
      enableIsolationGate: false,
    });
    try {
      const decisionClient = createIsolatedChangeDecisionClient({
        platform: 'linux',
        decisionSocketPath: harness.decisionSocketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false,
      });
      const changeClient = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath: harness.changeSocketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false,
      });
      assert.ok(changeClient.changeAccess);

      const status = await decisionClient.getStatus();
      assert.equal(status.state, 'unavailable');
      assert.equal(status.reason, 'isolation_unverified');

      const rec = await decisionClient.recordDecision(makeRecordPayload());
      assert.equal(rec.ok, false);
      if (!rec.ok) assert.equal(rec.code, 'isolation_unverified');

      // Daemon still cannot resolve approve or merge
      assert.equal(
        changeClient.changeAccess.authorize({
          sessionId: 'sess-human-dec',
          projectId: 'proj-dec',
          taskId: 'task-dec',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'approve',
          assertCurrent: () => {},
        }),
        undefined,
      );
      const stats = await harness.sendCmd({ cmd: 'get_counters' });
      assert.equal((stats.counters as Record<string, number>).approvePosts, 0);
      assert.equal((stats.counters as Record<string, number>).mergePuts, 0);
    } finally {
      await harness.close();
    }
  },
);

test(
  'cross-process E2E: agent_profile full flow via Desktop OS decision registration + CI wait continuation + unauthorized peer & mismatch rejections',
  { skip: !compiled.ok },
  async () => {
    const harness = await startDecisionWorker(compiled.ok ? compiled.binaryPath : '');
    try {
      const decisionClient = createIsolatedChangeDecisionClient({
        platform: 'linux',
        decisionSocketPath: harness.decisionSocketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false,
      });
      const changeClient = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath: harness.changeSocketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false,
      });
      assert.ok(changeClient.changeAccess);
      const changeAccess = changeClient.changeAccess;

      // 1. Daemon / ordinary process attempting to register a decision is rejected (`peer_untrusted`)
      await harness.sendCmd({ cmd: 'set_peer_mode', mode: 'untrusted_daemon' });
      const daemonAttempt = await decisionClient.recordDecision(makeRecordPayload());
      assert.equal(daemonAttempt.ok, false);
      if (!daemonAttempt.ok) assert.equal(daemonAttempt.code, 'peer_untrusted');

      // 2. Cancelled OS human verification is rejected (`human_verification_required`)
      await harness.sendCmd({ cmd: 'set_peer_mode', mode: 'human_cancelled' });
      const cancelledAttempt = await decisionClient.recordDecision(makeRecordPayload());
      assert.equal(cancelledAttempt.ok, false);
      if (!cancelledAttempt.ok) assert.equal(cancelledAttempt.code, 'human_verification_required');

      // 3. Trusted Desktop Main with mismatched title snapshot is rejected (`snapshot_mismatch`)
      await harness.sendCmd({ cmd: 'set_peer_mode', mode: 'trusted_desktop' });
      const mismatchedTitle = await decisionClient.recordDecision(makeRecordPayload({
        expectedSnapshot: {
          ...makeRecordPayload().expectedSnapshot,
          title: 'Stale Title Not Matching Broker Re-Read',
        },
      }));
      assert.equal(mismatchedTitle.ok, false);
      if (!mismatchedTitle.ok) assert.equal(mismatchedTitle.code, 'snapshot_mismatch');

      // Zero decisions registered so Daemon still cannot approve or merge
      assert.equal(
        changeAccess.authorize({
          sessionId: 'sess-human-dec',
          projectId: 'proj-dec',
          taskId: 'task-dec',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'approve',
          assertCurrent: () => {},
        }),
        undefined,
      );

      // 4. Register approve_and_merge while CI is PENDING -> approve succeeds -> CI passes -> same decision merges via Gongshu Bot!
      await harness.sendCmd({ cmd: 'set_checks_state', state: 'PENDING' });
      const registered = await decisionClient.recordDecision(makeRecordPayload({
        decisionKind: 'approve_and_merge',
      }));
      assert.equal(registered.ok, true);

      const inspectGrant = changeAccess.authorize({
        sessionId: 'sess-human-dec',
        projectId: 'proj-dec',
        taskId: 'task-dec',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'inspect',
        assertCurrent: () => {},
      });
      assert.ok(inspectGrant);
      const pendingFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(pendingFacts.checks, 'pending');

      const approveGrant = changeAccess.authorize({
        sessionId: 'sess-human-dec',
        projectId: 'proj-dec',
        taskId: 'task-dec',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'approve',
        assertCurrent: () => {},
      });
      assert.ok(approveGrant);
      await approveGrant.provider.approve(pendingFacts);

      // CI completes after approval -> same decision continues merge without re-prompting
      await harness.sendCmd({ cmd: 'set_checks_state', state: 'SUCCESS' });
      const passedFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(passedFacts.approvedBy, 'alice');
      assert.equal(passedFacts.checks, 'passed');

      const mergeGrant = changeAccess.authorize({
        sessionId: 'sess-human-dec',
        projectId: 'proj-dec',
        taskId: 'task-dec',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        assertCurrent: () => {},
      });
      assert.ok(mergeGrant);
      await mergeGrant.provider.merge(passedFacts, 'gongshu');

      const mergedFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(mergedFacts.merged?.by, 'quest-gongshu[bot]');

      const stats = await harness.sendCmd({ cmd: 'get_counters' });
      const counters = stats.counters as Record<string, number>;
      assert.equal(counters.approvePosts, 1);
      assert.equal(counters.botMergePuts, 1);
      assert.equal(counters.userMergePuts, 0);
      assert.ok(counters.osHighRiskVerifications >= 1);
    } finally {
      await harness.close();
    }
  },
);

test(
  'cross-process E2E: human mode approve_only cannot escalate, new approve_and_merge replaces old decisionId, revoke/session-lock/expiry/restart prevent replay',
  { skip: !compiled.ok },
  async () => {
    const harness = await startDecisionWorker(compiled.ok ? compiled.binaryPath : '', {
      brokerEpochId: 'epoch-human-dec-1',
    });
    try {
      await harness.sendCmd({ cmd: 'set_policy', mode: 'human', revision: 1 });
      await harness.sendCmd({ cmd: 'set_checks_state', state: 'PENDING' });

      const decisionClient = createIsolatedChangeDecisionClient({
        platform: 'linux',
        decisionSocketPath: harness.decisionSocketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false,
      });
      const changeClient = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath: harness.changeSocketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false,
      });
      assert.ok(changeClient.changeAccess);
      const changeAccess = changeClient.changeAccess;

      // 1. Register approve_only -> human can approve, but Daemon CANNOT resolve merge
      const firstRec = await decisionClient.recordDecision(makeRecordPayload({
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        decisionKind: 'approve_only',
      }));
      assert.equal(firstRec.ok, true);

      const inspectGrant = changeAccess.authorize({
        sessionId: 'sess-human-dec',
        projectId: 'proj-dec',
        taskId: 'task-dec',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'inspect',
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(inspectGrant);
      const pendingFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });

      const approveGrant = changeAccess.authorize({
        sessionId: 'sess-human-dec',
        projectId: 'proj-dec',
        taskId: 'task-dec',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'approve',
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(approveGrant);
      await approveGrant.provider.approve(pendingFacts);

      await harness.sendCmd({ cmd: 'set_checks_state', state: 'SUCCESS' });
      const approvedFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });

      // approve_only MUST block merge resolve (no escalation)
      assert.equal(
        changeAccess.authorize({
          sessionId: 'sess-human-dec',
          projectId: 'proj-dec',
          taskId: 'task-dec',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'merge',
          mergeIdentityMode: 'human',
          mergePolicyRevision: 1,
          humanMergeAuthorized: true,
          assertCurrent: () => {},
        }),
        undefined,
      );

      // 2. Explicit revoke clears decision
      const secondRec = await decisionClient.recordDecision(makeRecordPayload({
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        decisionKind: 'approve_and_merge',
        ttlMs: 5_000,
      }));
      assert.equal(secondRec.ok, true);
      if (firstRec.ok && secondRec.ok) {
        assert.notEqual(secondRec.receipt.decisionId, firstRec.receipt.decisionId);
      }

      const mergeGrantBeforeRevoke = changeAccess.authorize({
        sessionId: 'sess-human-dec',
        projectId: 'proj-dec',
        taskId: 'task-dec',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(mergeGrantBeforeRevoke);

      const revoked = await decisionClient.revokeDecision({
        projectId: 'proj-dec',
        taskId: 'task-dec',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
      });
      assert.deepEqual(revoked, { ok: true, revokedCount: 1 });

      // Previously resolved mergeGrant is now rejected at write time with ZERO PUT /merge
      await assert.rejects(
        () => mergeGrantBeforeRevoke.provider.merge(approvedFacts, 'gongshu'),
        (err: unknown) => err instanceof ChangeWriteRejected,
      );

      // 3. Expiry invalidates decision without replay
      const expiringRec = await decisionClient.recordDecision(makeRecordPayload({
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        decisionKind: 'approve_and_merge',
        ttlMs: 2_000,
      }));
      assert.equal(expiringRec.ok, true);
      await harness.sendCmd({ cmd: 'advance_clock', ms: 2_000 });
      assert.equal(
        changeAccess.authorize({
          sessionId: 'sess-human-dec',
          projectId: 'proj-dec',
          taskId: 'task-dec',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'merge',
          mergeIdentityMode: 'human',
          mergePolicyRevision: 1,
          assertCurrent: () => {},
        }),
        undefined,
      );

      // 4. Desktop session lock/invalidation immediately revokes active decision
      const lockedRec = await decisionClient.recordDecision(makeRecordPayload({
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        decisionKind: 'approve_and_merge',
      }));
      assert.equal(lockedRec.ok, true);
      await harness.sendCmd({ cmd: 'set_desktop_session_live', live: false });
      assert.equal(
        changeAccess.authorize({
          sessionId: 'sess-human-dec',
          projectId: 'proj-dec',
          taskId: 'task-dec',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'merge',
          mergeIdentityMode: 'human',
          mergePolicyRevision: 1,
          assertCurrent: () => {},
        }),
        undefined,
      );

      // 5. Re-unlock desktop session: prior decision stays permanently discarded (no resurrection),
      //    while a fresh explicit registration can succeed after unlock.
      await harness.sendCmd({ cmd: 'set_desktop_session_live', live: true });
      assert.equal(
        changeAccess.authorize({
          sessionId: 'sess-human-dec',
          projectId: 'proj-dec',
          taskId: 'task-dec',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'merge',
          mergeIdentityMode: 'human',
          mergePolicyRevision: 1,
          assertCurrent: () => {},
        }),
        undefined,
      );
      const stats = await harness.sendCmd({ cmd: 'get_counters' });
      assert.equal((stats.counters as Record<string, number>).mergePuts, 0);
    } finally {
      await harness.close();
    }

    // 6. Broker restart with a new brokerEpochId starts clean (no ungrounded replay across restart),
    //    and fresh OS-verified approve_and_merge completes human merge as 'alice'.
    const restarted = await startDecisionWorker(compiled.ok ? compiled.binaryPath : '', {
      brokerEpochId: 'epoch-human-dec-2',
    });
    try {
      await restarted.sendCmd({ cmd: 'set_policy', mode: 'human', revision: 1 });
      const decisionClient = createIsolatedChangeDecisionClient({
        platform: 'linux',
        decisionSocketPath: restarted.decisionSocketPath,
        brokerUid: restarted.brokerUid,
        helperBinaryPath: restarted.helperBinaryPath,
        forbidSameUid: false,
      });
      const changeClient = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath: restarted.changeSocketPath,
        brokerUid: restarted.brokerUid,
        helperBinaryPath: restarted.helperBinaryPath,
        forbidSameUid: false,
      });
      assert.ok(changeClient.changeAccess);
      const changeAccess = changeClient.changeAccess;

      // Immediately after restart: no decision exists -> approve & merge resolve MUST be undefined
      assert.equal(
        changeAccess.authorize({
          sessionId: 'sess-human-dec',
          projectId: 'proj-dec',
          taskId: 'task-dec',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'merge',
          mergeIdentityMode: 'human',
          mergePolicyRevision: 1,
          assertCurrent: () => {},
        }),
        undefined,
      );

      // Fresh OS-verified approve_and_merge while CI PENDING -> approve -> CI SUCCESS -> human merge as 'alice'!
      await restarted.sendCmd({ cmd: 'set_checks_state', state: 'PENDING' });
      const freshRec = await decisionClient.recordDecision(makeRecordPayload({
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        decisionKind: 'approve_and_merge',
      }));
      assert.equal(freshRec.ok, true);

      const inspectGrant = changeAccess.authorize({
        sessionId: 'sess-human-dec',
        projectId: 'proj-dec',
        taskId: 'task-dec',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'inspect',
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(inspectGrant);
      const pendingFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });

      const approveGrant = changeAccess.authorize({
        sessionId: 'sess-human-dec',
        projectId: 'proj-dec',
        taskId: 'task-dec',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'approve',
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(approveGrant);
      await approveGrant.provider.approve(pendingFacts);

      await restarted.sendCmd({ cmd: 'set_checks_state', state: 'SUCCESS' });
      const approvedFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });

      const mergeGrant = changeAccess.authorize({
        sessionId: 'sess-human-dec',
        projectId: 'proj-dec',
        taskId: 'task-dec',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(mergeGrant);
      await mergeGrant.provider.merge(approvedFacts, 'gongshu');

      const mergedFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(mergedFacts.merged?.by, 'alice');

      const stats = await restarted.sendCmd({ cmd: 'get_counters' });
      const counters = stats.counters as Record<string, number>;
      assert.equal(counters.userMergePuts, 1);
      assert.equal(counters.botMergePuts, 0);
    } finally {
      await restarted.close();
    }
  },
);

test(
  'B2 cross-process E2E: same OS desktop switching Quest session A->B during high-risk prompt (with A revoked) produces zero decisions/writes on both A & B, late revoke does not harm B, and first-time registration without routine cache prompts strictly once',
  { skip: !compiled.ok },
  async () => {
    const harness = await startDecisionWorker(compiled.ok ? compiled.binaryPath : '');
    try {
      const decisionClient = createIsolatedChangeDecisionClient({
        platform: 'linux',
        decisionSocketPath: harness.decisionSocketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false,
      });
      const changeClient = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath: harness.changeSocketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false,
      });
      assert.ok(changeClient.changeAccess);
      const changeAccess = changeClient.changeAccess;

      // 1. Cold start with NO routine cache: during high-risk OS prompt, Quest session switches A -> B and A is revoked.
      await harness.sendCmd({ cmd: 'set_routine_cache', value: false });
      await harness.sendCmd({ cmd: 'set_active_quest_session', sessionId: 'sess-human-dec' });
      await harness.sendCmd({
        cmd: 'arm_session_switch_during_prompt',
        toSessionId: 'sess-human-dec-b',
        revokeOld: true,
      });

      const switchedRec = await decisionClient.recordDecision(makeRecordPayload());
      assert.equal(switchedRec.ok, false);
      if (!switchedRec.ok) assert.equal(switchedRec.code, 'human_verification_required');

      // NEITHER session A NOR session B received a decision; zero upstream writes.
      for (const sid of ['sess-human-dec', 'sess-human-dec-b']) {
        assert.equal(
          changeAccess.authorize({
            sessionId: sid,
            projectId: 'proj-dec',
            taskId: 'task-dec',
            executorProfileId: 'gongshu',
            ref: { provider: 'github', repository: 'org/repo', number: 42 },
            action: 'approve',
            assertCurrent: () => {},
          }),
          undefined,
        );
      }

      // 2. Normal first-time registration on B WITHOUT routine cache succeeds and prompts high-risk strictly ONCE.
      let stats = await harness.sendCmd({ cmd: 'get_counters' });
      const promptsBefore = (stats.counters as Record<string, number>).osHighRiskVerifications;

      const normalRecB = await decisionClient.recordDecision(makeRecordPayload());
      assert.equal(normalRecB.ok, true);

      stats = await harness.sendCmd({ cmd: 'get_counters' });
      assert.equal((stats.counters as Record<string, number>).osHighRiskVerifications, promptsBefore + 1);
      assert.ok(
        changeAccess.authorize({
          sessionId: 'sess-human-dec-b',
          projectId: 'proj-dec',
          taskId: 'task-dec',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'merge',
          assertCurrent: () => {},
        }),
      );

      // 3. A late revoke initiated while active session was A that switches to B mid-check MUST fail and MUST NOT harm B's decision.
      await harness.sendCmd({ cmd: 'set_routine_cache', value: true });
      await harness.sendCmd({ cmd: 'set_active_quest_session', sessionId: 'sess-human-dec' });
      await harness.sendCmd({ cmd: 'arm_session_switch_during_revoke', toSessionId: 'sess-human-dec-b' });

      const lateRevoke = await decisionClient.revokeDecision({
        projectId: 'proj-dec',
        taskId: 'task-dec',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
      });
      assert.equal(lateRevoke.ok, false);
      if (!lateRevoke.ok) assert.equal(lateRevoke.code, 'human_verification_required');

      // B's decision MUST remain intact!
      assert.ok(
        changeAccess.authorize({
          sessionId: 'sess-human-dec-b',
          projectId: 'proj-dec',
          taskId: 'task-dec',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'merge',
          assertCurrent: () => {},
        }),
      );

      stats = await harness.sendCmd({ cmd: 'get_counters' });
      assert.equal((stats.counters as Record<string, number>).approvePosts, 0);
      assert.equal((stats.counters as Record<string, number>).mergePuts, 0);
    } finally {
      await harness.close();
    }
  },
);
