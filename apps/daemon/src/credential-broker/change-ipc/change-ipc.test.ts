import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ChangeWriteRejected } from '../../change-flow/index.js';
import { containsSecretMaterial } from '../core/sanitize.js';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
} from '../host/linux-peercred.js';
import { createIsolatedChangeClient } from './index.js';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);

const WORKER_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'change-ipc-worker.fixture.ts',
);

interface WorkerHarness {
  readonly socketPath: string;
  readonly helperBinaryPath: string;
  readonly brokerUid: number;
  readonly tempDir: string;
  sendCmd(cmd: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

async function startWorkerHarness(
  helperBinaryPath: string,
  options?: { readonly enableDecisionAuthority?: boolean },
): Promise<WorkerHarness> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-change-ipc-'));
  fs.chmodSync(tempDir, 0o700);
  const socketPath = path.join(tempDir, 'change.sock');
  const journalPath = path.join(tempDir, 'grants.json');

  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    ['--import', 'tsx', WORKER_SCRIPT],
    {
      env: {
        ...process.env,
        QUEST_TEST_CHANGE_SOCKET: socketPath,
        QUEST_TEST_HELPER_BIN: helperBinaryPath,
        QUEST_TEST_JOURNAL_PATH: journalPath,
        QUEST_TEST_ENABLE_DECISION_AUTHORITY: options?.enableDecisionAuthority === false ? '0' : '1',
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
      reject(new Error(`worker_timeout stderr=${stderrBuf}`));
    }, 10_000);
    const onExit = (code: number | null) => {
      clearTimeout(timer);
      reject(new Error(`worker_exited:${String(code)} stderr=${stderrBuf}`));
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
  assert.equal(readyMsg.ready, true, `worker failed to start: ${stderrBuf}`);
  const brokerUid = readyMsg.uid as number;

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

  return { socketPath, helperBinaryPath, brokerUid, tempDir, sendCmd, close };
}

const compiled = process.platform === 'linux' ? compileLinuxPeerCredHelperForTest() : { ok: false as const, reason: 'not_linux' };

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

test(
  'missing trusted decision authority fails closed on writes and reports readiness gap',
  { skip: !compiled.ok },
  async () => {
    const harness = await startWorkerHarness(compiled.ok ? compiled.binaryPath : '', {
      enableDecisionAuthority: false,
    });
    try {
      const client = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath: harness.socketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false, // test-only: single-user sandbox cannot spawn a second OS UID
      });
      assert.ok(client.changeAccess);

      const status = await client.getStatus();
      assert.equal(status.state, 'read_only');
      assert.equal(status.readyForRead, true);
      assert.equal(status.readyForWrite, false);
      assert.ok(status.gaps.some((g) => g.code === 'trusted_decision_source_missing'));

      // Inspect still works over real Unix socket
      const inspectGrant = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'inspect',
        assertCurrent: () => {},
      });
      assert.ok(inspectGrant);
      const facts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(facts.headSha, HEAD_SHA);
      assert.equal(facts.independentReview, 'passed');

      // Approve and merge resolve MUST fail closed when decision authority is absent
      const approveGrant = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'approve',
        assertCurrent: () => {},
      });
      assert.equal(approveGrant, undefined);

      const mergeGrant = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        humanMergeAuthorized: true, // client self-report MUST NOT bypass missing authority
        assertCurrent: () => {},
      });
      assert.equal(mergeGrant, undefined);
    } finally {
      await harness.close();
    }
  },
);

test(
  'cross-process Unix socket E2E: agent_profile policy (human approve + Mingjian review + Gongshu Bot merge)',
  { skip: !compiled.ok },
  async () => {
    const harness = await startWorkerHarness(compiled.ok ? compiled.binaryPath : '');
    try {
      const client = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath: harness.socketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false,
      });
      assert.ok(client.changeAccess);

      const status = await client.getStatus();
      assert.equal(status.state, 'ready');
      assert.equal(status.readyForRead, true);
      assert.equal(status.readyForWrite, true);
      assert.deepEqual(status.gaps, []);

      // 1. Inspect PR via real Unix socket -> real broker -> real github() provider -> real Mingjian check run
      const inspectGrant = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'inspect',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 0,
        assertCurrent: () => {},
      });
      assert.ok(inspectGrant);
      assert.equal(inspectGrant.humanLogin, 'alice');
      const facts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(facts.headSha, HEAD_SHA);
      assert.equal(facts.baseSha, BASE_SHA);
      assert.equal(facts.independentReview, 'passed');
      assert.equal(containsSecretMaterial(JSON.stringify(facts)), false);

      // 2. Without a server-side trusted human decision, approve authorize MUST fail closed
      const approveGrantPre = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'approve',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 0,
        assertCurrent: () => {},
      });
      assert.equal(approveGrantPre, undefined);

      // 3. Record trusted approve_and_merge decision on broker side, then approve as human
      await harness.sendCmd({ cmd: 'record_decision', kind: 'approve_and_merge' });
      const approveGrant = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'approve',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 0,
        assertCurrent: () => {},
      });
      assert.ok(approveGrant);
      await approveGrant.provider.approve(facts);

      // 4. Inspect after approval -> approvedBy is 'alice' and mergeable is true
      const approvedFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(approvedFacts.approvedBy, 'alice');
      assert.equal(approvedFacts.mergeable, true);

      // 5. Merge via Gongshu Bot installation token (agent_profile policy)
      const mergeGrant = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 0,
        assertCurrent: () => {},
      });
      assert.ok(mergeGrant);
      await mergeGrant.provider.merge(approvedFacts, 'gongshu');

      // 6. Readback confirms merged by Gongshu Bot, zero user merge calls
      const mergedFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(mergedFacts.merged?.by, 'quest-gongshu[bot]');

      const stats = await harness.sendCmd({ cmd: 'get_counters' });
      const counters = stats.counters as Record<string, number>;
      assert.equal(counters.approvePosts, 1);
      assert.equal(counters.botMergePuts, 1);
      assert.equal(counters.userMergePuts, 0);
    } finally {
      await harness.close();
    }
  },
);

test(
  'cross-process Unix socket E2E: human merge policy separates approve_only from approve_and_merge',
  { skip: !compiled.ok },
  async () => {
    const harness = await startWorkerHarness(compiled.ok ? compiled.binaryPath : '');
    try {
      await harness.sendCmd({ cmd: 'set_policy', mode: 'human', revision: 1 });

      const client = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath: harness.socketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false,
      });
      assert.ok(client.changeAccess);

      const inspectGrant = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'inspect',
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(inspectGrant);
      const facts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });

      // Record approve_only decision -> human can approve, but merge MUST be rejected!
      await harness.sendCmd({
        cmd: 'record_decision',
        kind: 'approve_only',
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
      });

      const approveGrant = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'approve',
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(approveGrant);
      await approveGrant.provider.approve(facts);

      const approvedFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(approvedFacts.approvedBy, 'alice');

      // Attempt merge with only approve_only decision -> MUST throw ChangeWriteRejected (no PUT /merge)
      const mergeGrantDenied = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        humanMergeAuthorized: true, // client claim MUST NOT override server approve_only decision
        assertCurrent: () => {},
      });
      assert.ok(mergeGrantDenied);
      await assert.rejects(
        () => mergeGrantDenied.provider.merge(approvedFacts, 'gongshu'),
        (err: unknown) => err instanceof ChangeWriteRejected,
      );

      let stats = await harness.sendCmd({ cmd: 'get_counters' });
      assert.equal((stats.counters as Record<string, number>).mergePuts, 0);

      // Now record explicit approve_and_merge decision -> human merge succeeds as 'alice'
      await harness.sendCmd({
        cmd: 'record_decision',
        kind: 'approve_and_merge',
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
      });

      const mergeGrantOk = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        mergeIdentityMode: 'human',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(mergeGrantOk);
      await mergeGrantOk.provider.merge(approvedFacts, 'gongshu');

      const mergedFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(mergedFacts.merged?.by, 'alice');

      stats = await harness.sendCmd({ cmd: 'get_counters' });
      const counters = stats.counters as Record<string, number>;
      assert.equal(counters.userMergePuts, 1);
      assert.equal(counters.botMergePuts, 0);
    } finally {
      await harness.close();
    }
  },
);

test(
  'cross-process Unix socket E2E: revoked decision, revoked reviewer, and uncertain merge never replay',
  { skip: !compiled.ok },
  async () => {
    const harness = await startWorkerHarness(compiled.ok ? compiled.binaryPath : '');
    try {
      const client = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath: harness.socketPath,
        brokerUid: harness.brokerUid,
        helperBinaryPath: harness.helperBinaryPath,
        forbidSameUid: false,
      });
      assert.ok(client.changeAccess);

      const inspectGrant = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'inspect',
        assertCurrent: () => {},
      });
      assert.ok(inspectGrant);
      const facts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });

      // Approve first
      await harness.sendCmd({ cmd: 'record_decision', kind: 'approve_and_merge' });
      const approveGrant = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'approve',
        assertCurrent: () => {},
      });
      assert.ok(approveGrant);
      await approveGrant.provider.approve(facts);
      const approvedFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });

      // 1. Revoked decision blocks merge with ChangeWriteRejected
      await harness.sendCmd({ cmd: 'revoke_decision' });
      const mergeGrant1 = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        assertCurrent: () => {},
      });
      assert.ok(mergeGrant1);
      await assert.rejects(
        () => mergeGrant1.provider.merge(approvedFacts, 'gongshu'),
        (err: unknown) => err instanceof ChangeWriteRejected,
      );

      // 2. Expired decision blocks merge with ChangeWriteRejected
      await harness.sendCmd({ cmd: 'record_decision', kind: 'approve_and_merge', ttlMs: 1_000 });
      await harness.sendCmd({ cmd: 'advance_clock', ms: 2_000 });
      const mergeGrantExpired = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        assertCurrent: () => {},
      });
      assert.ok(mergeGrantExpired);
      await assert.rejects(
        () => mergeGrantExpired.provider.merge(approvedFacts, 'gongshu'),
        (err: unknown) => err instanceof ChangeWriteRejected,
      );

      // 3. Policy revision mismatch fails closed at resolve/merge
      await harness.sendCmd({ cmd: 'record_decision', kind: 'approve_and_merge', ttlMs: 60_000 });
      const mergeGrantWrongPolicy = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 99,
        assertCurrent: () => {},
      });
      assert.equal(mergeGrantWrongPolicy, undefined);

      // 4. Local assertCurrent failure blocks BEFORE sending IPC
      await harness.sendCmd({ cmd: 'record_decision', kind: 'approve_and_merge' });
      const mergeGrantLocalFail = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        assertCurrent: () => {
          throw new ChangeWriteRejected('local_stale');
        },
      });
      assert.ok(mergeGrantLocalFail);
      await assert.rejects(
        () => mergeGrantLocalFail.provider.merge(approvedFacts, 'gongshu'),
        (err: unknown) => err instanceof ChangeWriteRejected,
      );

      // 3. Disconnect after PUT /merge dispatch -> plain Error (NOT ChangeWriteRejected) and NEVER replays!
      await harness.sendCmd({ cmd: 'set_disconnect_next_merge', value: true });
      const mergeGrantUncertain = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        assertCurrent: () => {},
      });
      assert.ok(mergeGrantUncertain);
      await assert.rejects(
        () => mergeGrantUncertain.provider.merge(approvedFacts, 'gongshu'),
        (err: unknown) => err instanceof Error && !(err instanceof ChangeWriteRejected),
      );

      // Replay attempt for same PR/version MUST be rejected by broker GrantJournal without a second PUT
      const mergeGrantReplay = client.changeAccess.authorize({
        sessionId: 'sess-human-ipc',
        projectId: 'proj-ipc',
        taskId: 'task-ipc',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        assertCurrent: () => {},
      });
      assert.ok(mergeGrantReplay);
      await assert.rejects(
        () => mergeGrantReplay.provider.merge(approvedFacts, 'gongshu'),
        (err: unknown) => err instanceof ChangeWriteRejected,
      );

      const stats = await harness.sendCmd({ cmd: 'get_counters' });
      assert.equal((stats.counters as Record<string, number>).mergePuts, 1);

      // 4. Revoked reviewer binding blocks subsequent operations
      await harness.sendCmd({ cmd: 'revoke_reviewer_binding' });
      const afterRevokeFacts = await inspectGrant.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(afterRevokeFacts.independentReview, 'unknown');
    } finally {
      await harness.close();
    }
  },
);
