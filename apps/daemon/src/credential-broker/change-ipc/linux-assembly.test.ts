import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
} from '../host/linux-peercred.js';
import {
  createBrokerTrustedChangeState,
  createIsolatedChangeClient,
  createIsolatedChangeDecisionClient,
  createLinuxChangeHostFactory,
} from './index.js';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const REVIEW_SUMMARY = '明鉴独立审查通过：双 socket 装配完备';
const IMPACT_SUMMARY = '仅影响 change-ipc Linux 装配工厂';
const TITLE = 'M3.6.8 Linux Assembly PR';

const WORKER_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'linux-assembly-worker.fixture.ts',
);

const compiled = process.platform === 'linux' ? compileLinuxPeerCredHelperForTest() : { ok: false as const, reason: 'not_linux' };

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

test('trusted-state enforces task PR pinning, project-fixed reviewer separation, policy invalidation, and exact opaque session mapping', () => {
  const invalidatedProjects: string[] = [];
  const state = createBrokerTrustedChangeState({
    now: () => 1_700_000_000_000,
    onProjectPolicyInvalidated: ({ projectId }) => invalidatedProjects.push(projectId),
  });

  // 1. Pinning a task without a trusted project policy fails closed
  const noProj = state.pinTaskPullRequest({
    projectId: 'proj-1',
    taskId: 'task-1',
    repository: 'org/repo',
    repositoryId: 'R_1',
    number: 42,
    pinnedExecutorProfileId: 'gongshu',
  });
  assert.equal(noProj.ok, false);
  if (!noProj.ok) assert.equal(noProj.code, 'project_policy_missing');

  // 2. Project policy rejects reviewer == defaultExecutor collision
  const badProj = state.upsertProjectPolicy({
    projectId: 'proj-1',
    repository: 'org/repo',
    repositoryId: 'R_1',
    mergeIdentityMode: 'agent_profile',
    mergePolicyRevision: 0,
    reviewerProfileId: 'gongshu',
    defaultExecutorProfileId: 'gongshu',
  });
  assert.equal(badProj.ok, false);
  if (!badProj.ok) assert.equal(badProj.code, 'reviewer_executor_collision');

  // 3. Valid project policy + task pin for PR #42
  assert.equal(
    state.upsertProjectPolicy({
      projectId: 'proj-1',
      repository: 'org/repo',
      repositoryId: 'R_1',
      mergeIdentityMode: 'agent_profile',
      mergePolicyRevision: 0,
      reviewerProfileId: 'mingjian',
      defaultExecutorProfileId: 'gongshu',
    }).ok,
    true,
  );
  assert.equal(
    state.pinTaskPullRequest({
      projectId: 'proj-1',
      taskId: 'task-1',
      repository: 'org/repo',
      repositoryId: 'R_1',
      number: 42,
      pinnedExecutorProfileId: 'gongshu',
    }).ok,
    true,
  );

  // Decision 1: Subsequent drift on PR number or executor is rejected
  const driftPr = state.pinTaskPullRequest({
    projectId: 'proj-1',
    taskId: 'task-1',
    repository: 'org/repo',
    repositoryId: 'R_1',
    number: 99,
    pinnedExecutorProfileId: 'gongshu',
  });
  assert.equal(driftPr.ok, false);
  if (!driftPr.ok) assert.equal(driftPr.code, 'task_pin_drift_rejected');

  // Decision 4: Only pinned PR #42 is allowed; PR #99 is rejected
  assert.equal(state.isPullRequestPinned({ projectId: 'proj-1', taskId: 'task-1', repository: 'org/repo', number: 42 }), true);
  assert.equal(state.isPullRequestPinned({ projectId: 'proj-1', taskId: 'task-1', repository: 'org/repo', number: 99 }), false);

  // Decision 2: Substantive policy change invalidates prior authorizations and forbids revision regression
  const regressed = state.upsertProjectPolicy({
    projectId: 'proj-1',
    repository: 'org/repo',
    repositoryId: 'R_1',
    mergeIdentityMode: 'human',
    mergePolicyRevision: 0,
    reviewerProfileId: 'mingjian',
  });
  assert.equal(regressed.ok, true);
  assert.deepEqual(invalidatedProjects, ['proj-1']);

  assert.equal(
    state.upsertProjectPolicy({
      projectId: 'proj-1',
      repository: 'org/repo',
      repositoryId: 'R_1',
      mergeIdentityMode: 'human',
      mergePolicyRevision: 2,
      reviewerProfileId: 'mingjian',
    }).ok,
    true,
  );
  const regressionRejected = state.upsertProjectPolicy({
    projectId: 'proj-1',
    repository: 'org/repo',
    repositoryId: 'R_1',
    mergeIdentityMode: 'human',
    mergePolicyRevision: 1,
    reviewerProfileId: 'mingjian',
  });
  assert.equal(regressionRejected.ok, false);

  // M1: Same taskId cannot be pinned to two different projects simultaneously; must revoke old pin first
  assert.equal(
    state.upsertProjectPolicy({
      projectId: 'proj-2',
      repository: 'org/repo2',
      repositoryId: 'R_2',
      mergeIdentityMode: 'agent_profile',
      mergePolicyRevision: 0,
      reviewerProfileId: 'mingjian',
      defaultExecutorProfileId: 'gongshu',
    }).ok,
    true,
  );
  const crossProjectPin = state.pinTaskPullRequest({
    projectId: 'proj-2',
    taskId: 'task-1',
    repository: 'org/repo2',
    repositoryId: 'R_2',
    number: 10,
    pinnedExecutorProfileId: 'gongshu',
  });
  assert.equal(crossProjectPin.ok, false);
  if (!crossProjectPin.ok) assert.equal(crossProjectPin.code, 'task_project_conflict');

  // After explicit revoke of proj-1 pin, task-1 can be pinned to proj-2 cleanly
  assert.equal(state.revokeTaskPin('proj-1', 'task-1'), true);
  assert.equal(
    state.pinTaskPullRequest({
      projectId: 'proj-2',
      taskId: 'task-1',
      repository: 'org/repo2',
      repositoryId: 'R_2',
      number: 10,
      pinnedExecutorProfileId: 'gongshu',
    }).ok,
    true,
  );

  // Decision 3 & B1: Strict 1:1 opaque OS session mapping — idempotent for exact same params,
  // rejects hijacking same ID for different subject/user, and forbids resurrecting revoked IDs
  const subjectA = {
    osSessionId: 'os-1',
    desktopSessionId: 'logind-1',
    subjectPid: 1001,
    subjectStartTimeTicks: '500',
    uid: 1000,
  };
  const subjectB = {
    osSessionId: 'os-2',
    desktopSessionId: 'logind-2',
    subjectPid: 2002,
    subjectStartTimeTicks: '600',
    uid: 1000,
  };
  const s1 = state.bindOpaqueSession({
    questSessionId: 'qhs_fixed_1',
    desktopSubject: subjectA,
    initiatorId: 'init-alice',
    humanId: 'U_alice',
    humanLogin: 'alice',
  });
  assert.equal(s1.ok, true);

  // Exact same params are idempotent
  const s1Idempotent = state.bindOpaqueSession({
    questSessionId: 'qhs_fixed_1',
    desktopSubject: subjectA,
    initiatorId: 'init-alice',
    humanId: 'U_alice',
    humanLogin: 'alice',
  });
  assert.equal(s1Idempotent.ok, true);

  // Re-binding same questSessionId to B/bob MUST fail with session_id_conflict
  const s1Conflict = state.bindOpaqueSession({
    questSessionId: 'qhs_fixed_1',
    desktopSubject: subjectB,
    initiatorId: 'init-bob',
    humanId: 'U_bob',
    humanLogin: 'bob',
  });
  assert.equal(s1Conflict.ok, false);
  if (!s1Conflict.ok) assert.equal(s1Conflict.code, 'session_id_conflict');
  assert.equal(state.getSession('qhs_fixed_1')?.humanLogin, 'alice');

  // Revoking qhs_fixed_1 permanently prevents re-registering/resurrecting the same ID
  assert.equal(state.revokeSession('qhs_fixed_1'), true);
  const s1Resurrect = state.bindOpaqueSession({
    questSessionId: 'qhs_fixed_1',
    desktopSubject: subjectA,
    initiatorId: 'init-alice',
    humanId: 'U_alice',
    humanLogin: 'alice',
  });
  assert.equal(s1Resurrect.ok, false);
  if (!s1Resurrect.ok) assert.equal(s1Resurrect.code, 'session_id_revoked');

  // New session on subjectA must use a new ID
  const s1Fresh = state.bindOpaqueSession({
    desktopSubject: subjectA,
    initiatorId: 'init-alice',
    humanId: 'U_alice',
    humanLogin: 'alice',
  });
  assert.equal(s1Fresh.ok, true);
  // Same UID 1000 but different subjectPid MUST NOT match
  const wrongSubject = state.resolveQuestSessionId({
    allowed: true,
    decision: { allowed: true, reason: 'ok', humanVerified: true },
    coreCheck: { allowed: true, platform: 'linux', mode: 'os-isolated', highRiskVerified: false },
    assessment: { riskLevel: 'mitigated', trusted: true, requiresOsHumanVerification: false, findings: [], summary: 'ok' },
    attestation: {
      attested: true,
      session: {
        sessionId: 'os-1',
        initiatorId: 'init-1',
        desktopSessionId: 'logind-1',
        startTimeTicks: '501',
        subjectPid: 9999,
        subjectStartTimeTicks: '500',
      },
      desktopSession: {
        sessionId: 'logind-1',
        uid: 1000,
        user: 'alice',
        state: 'active',
        type: 'wayland',
        class: 'user',
        remote: false,
        active: true,
        lockedHint: false,
      },
      assessment: { riskLevel: 'mitigated', trusted: true, requiresOsHumanVerification: false, findings: [], summary: 'ok' },
    },
    invalidationEpoch: 0,
  });
  assert.equal(wrongSubject, undefined);
  state.dispose();
});

test('createLinuxChangeHostFactory fails closed when platform is non-Linux or any trusted source is missing', async () => {
  const baseCtx = {
    socketPath: '/run/quest-broker/change.sock',
    socketModeOctal: '0600',
    decisionSocketPath: '/run/quest-broker/decision.sock',
    helperBinaryPath: '/usr/libexec/quest/linux-peercred-helper',
    expectedBrokerUid: 999,
    trustedClientUids: [1000],
    trustedClientExePaths: ['/usr/bin/quest'],
    secretStoreDir: '/var/lib/quest-broker/secrets',
  };

  // Non-Linux returns undefined
  const winFactory = createLinuxChangeHostFactory({ platform: 'win32' });
  assert.equal(await winFactory(baseCtx), undefined);

  // Missing trusted dependencies returns undefined
  const missingDepsFactory = createLinuxChangeHostFactory({ platform: 'linux' });
  assert.equal(await missingDepsFactory(baseCtx), undefined);

  // Duplicate changeSocketPath === decisionSocketPath returns undefined
  const dupSocketFactory = createLinuxChangeHostFactory({
    platform: 'linux',
    decisionSocketPath: '/run/quest-broker/change.sock',
  });
  assert.equal(await dupSocketFactory(baseCtx), undefined);

  // B3: Missing real isolationGuard MUST fail closed (never default to allowed: true)
  const state = createBrokerTrustedChangeState();
  try {
    const noGuardFactory = createLinuxChangeHostFactory({
      platform: 'linux',
      decisionSocketPath: '/run/quest-broker/decision.sock',
      githubUserService: {} as never,
      appsService: {} as never,
      trustedState: state,
      daemonPeerEvaluator: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
      statSecretStoreDir: () => ({ isDirectory: true, isSymbolicLink: false, mode: 0o40700, uid: 999 }),
    });
    assert.equal(
      await noGuardFactory({
        ...baseCtx,
        isolationGate: {
          verifyPeerForBotOperation: async () => { throw new Error('unused'); },
          invalidateSession: () => {},
        },
      }),
      undefined,
    );
  } finally {
    state.dispose();
  }
});

test(
  'createLinuxChangeHostFactory rolls back changeSocketPath cleanly if decisionSocketPath fails to bind',
  { skip: !compiled.ok },
  async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-asm-rollback-'));
    const secretStoreDir = path.join(tempDir, 'secrets');
    fs.mkdirSync(secretStoreDir, { mode: 0o700 });
    fs.chmodSync(secretStoreDir, 0o700);
    const changeSocketPath = path.join(tempDir, 'change.sock');
    const decisionSocketPath = path.join(tempDir, 'decision.sock');
    // Occupy decisionSocketPath with a regular file so the second host fails to bind
    fs.writeFileSync(decisionSocketPath, 'occupied');

    const selfUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const state = createBrokerTrustedChangeState();

    try {
      const factory = createLinuxChangeHostFactory({
        decisionSocketPath,
        githubUserService: {} as never,
        appsService: {} as never,
        trustedState: state,
        isolationGuard: {
          verify: () => ({ allowed: true, platform: 'linux', mode: 'os-isolated', highRiskVerified: false }),
        },
        daemonPeerEvaluator: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
      });

      await assert.rejects(() => factory({
        socketPath: changeSocketPath,
        socketModeOctal: '0600',
        helperBinaryPath: compiled.ok ? compiled.binaryPath : '',
        expectedBrokerUid: selfUid,
        trustedClientUids: [selfUid],
        trustedClientExePaths: ['/usr/bin/node'],
        secretStoreDir,
        isolationGate: {
          verifyPeerForBotOperation: async () => { throw new Error('unused'); },
          invalidateSession: () => {},
        },
      }));

      // changeSocketPath MUST have been rolled back and unlinked
      assert.equal(fs.existsSync(changeSocketPath), false);
    } finally {
      state.dispose();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  },
);

test(
  'cross-process E2E via createLinuxChangeHostFactory: pre-approval inspect limited to pinned PR #42, full dual-socket approve+merge, FileGrantJournal created, and policy change invalidates old decisions',
  { skip: !compiled.ok },
  async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-linux-asm-'));
    const secretStoreDir = path.join(tempDir, 'secrets');
    fs.mkdirSync(secretStoreDir, { mode: 0o700 });
    fs.chmodSync(secretStoreDir, 0o700);
    const changeSocketPath = path.join(tempDir, 'change.sock');
    const decisionSocketPath = path.join(tempDir, 'decision.sock');

    const child: ChildProcessWithoutNullStreams = spawn(
      process.execPath,
      ['--import', 'tsx', WORKER_SCRIPT],
      {
        env: {
          ...process.env,
          QUEST_TEST_CHANGE_SOCKET: changeSocketPath,
          QUEST_TEST_DECISION_SOCKET: decisionSocketPath,
          QUEST_TEST_HELPER_BIN: compiled.ok ? compiled.binaryPath : '',
          QUEST_TEST_SECRET_DIR: secretStoreDir,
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
      const timer = setTimeout(() => reject(new Error(`asm_worker_timeout stderr=${stderrBuf}`)), 10_000);
      const onExit = (code: number | null) => {
        clearTimeout(timer);
        reject(new Error(`asm_worker_exited:${String(code)} stderr=${stderrBuf}`));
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
        // ignore
      }
    });

    const sendCmd = (cmd: Record<string, unknown>) => {
      const wait = nextMessage();
      child.stdin.write(`${JSON.stringify(cmd)}\n`);
      return wait;
    };

    try {
      const ready = await nextMessage();
      assert.equal(ready.ready, true, `asm worker failed: ${stderrBuf}`);
      const brokerUid = ready.uid as number;
      const questSessionId = ready.questSessionId as string;
      const grantJournalPath = ready.grantJournalPath as string;
      assert.ok(questSessionId.startsWith('qhs_'));

      const changeClient = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath,
        brokerUid,
        helperBinaryPath: compiled.ok ? compiled.binaryPath : '',
        forbidSameUid: false,
      });
      const decisionClient = createIsolatedChangeDecisionClient({
        platform: 'linux',
        decisionSocketPath,
        brokerUid,
        helperBinaryPath: compiled.ok ? compiled.binaryPath : '',
        forbidSameUid: false,
      });
      assert.ok(changeClient.changeAccess);
      const changeAccess = changeClient.changeAccess;

      // Decision 4: Before any human approval decision, read-only inspect works ONLY for pinned PR #42
      const unpinnedInspect = changeAccess.authorize({
        sessionId: questSessionId,
        projectId: 'proj-asm',
        taskId: 'task-asm',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 99 },
        action: 'inspect',
        assertCurrent: () => {},
      });
      assert.equal(unpinnedInspect, undefined);

      const pinnedInspect = changeAccess.authorize({
        sessionId: questSessionId,
        projectId: 'proj-asm',
        taskId: 'task-asm',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'inspect',
        assertCurrent: () => {},
      });
      assert.ok(pinnedInspect);
      const facts = await pinnedInspect.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(facts.headSha, HEAD_SHA);
      assert.equal(facts.independentReview, 'passed');

      // Pre-approval inspect NEVER grants write permission
      assert.equal(
        changeAccess.authorize({
          sessionId: questSessionId,
          projectId: 'proj-asm',
          taskId: 'task-asm',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'approve',
          assertCurrent: () => {},
        }),
        undefined,
      );

      // B2: decision.sock MUST enforce exact PR pin BEFORE any platform inspect (zero GraphQL calls on wrong PR #99)
      let stats = await sendCmd({ cmd: 'get_counters' });
      const inspectsBeforeWrongPr = (stats.counters as Record<string, number>).graphqlInspects;
      const wrongPrDecision = await decisionClient.recordDecision({
        projectId: 'proj-asm',
        taskId: 'task-asm',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 99 },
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
      });
      assert.equal(wrongPrDecision.ok, false);
      if (!wrongPrDecision.ok) assert.equal(wrongPrDecision.code, 'unauthorized');
      stats = await sendCmd({ cmd: 'get_counters' });
      assert.equal((stats.counters as Record<string, number>).graphqlInspects, inspectsBeforeWrongPr);

      // B3: Degrading live isolationGuard MUST immediately block BOTH sockets (change.sock & decision.sock)
      await sendCmd({ cmd: 'set_isolation_allowed', allowed: false });
      const degradedChangeStatus = await changeClient.getStatus();
      assert.equal(degradedChangeStatus.state, 'unavailable');
      assert.equal(
        changeAccess.authorize({
          sessionId: questSessionId,
          projectId: 'proj-asm',
          taskId: 'task-asm',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'inspect',
          assertCurrent: () => {},
        }),
        undefined,
      );
      const degradedDecisionStatus = await decisionClient.getStatus();
      assert.equal(degradedDecisionStatus.state, 'unavailable');
      assert.equal(degradedDecisionStatus.reason, 'isolation_unverified');
      const degradedDecisionRec = await decisionClient.recordDecision({
        projectId: 'proj-asm',
        taskId: 'task-asm',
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
      });
      assert.equal(degradedDecisionRec.ok, false);
      if (!degradedDecisionRec.ok) assert.equal(degradedDecisionRec.code, 'isolation_unverified');
      await sendCmd({ cmd: 'set_isolation_allowed', allowed: true });

      // Register decision via decision.sock, then trigger project policy change -> old decision MUST be invalidated!
      const rec1 = await decisionClient.recordDecision({
        projectId: 'proj-asm',
        taskId: 'task-asm',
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
      });
      assert.equal(rec1.ok, true);

      // Decision 2: Updating project policy revision invalidates prior decision immediately
      await sendCmd({ cmd: 'update_project_policy', mode: 'agent_profile', revision: 1 });
      assert.equal(
        changeAccess.authorize({
          sessionId: questSessionId,
          projectId: 'proj-asm',
          taskId: 'task-asm',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'approve',
          mergeIdentityMode: 'agent_profile',
          mergePolicyRevision: 0,
          assertCurrent: () => {},
        }),
        undefined,
      );

      // Re-register under policy revision 1 -> full approve + Gongshu Bot merge succeeds!
      const rec2 = await decisionClient.recordDecision({
        projectId: 'proj-asm',
        taskId: 'task-asm',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 1,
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
      });
      assert.equal(rec2.ok, true);

      const approveGrant = changeAccess.authorize({
        sessionId: questSessionId,
        projectId: 'proj-asm',
        taskId: 'task-asm',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'approve',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(approveGrant);
      await approveGrant.provider.approve(facts);

      const pinnedInspectV1 = changeAccess.authorize({
        sessionId: questSessionId,
        projectId: 'proj-asm',
        taskId: 'task-asm',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'inspect',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(pinnedInspectV1);
      assert.notEqual(pinnedInspectV1.bindingId, pinnedInspect.bindingId);

      const approvedFacts = await pinnedInspectV1.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      const mergeGrant = changeAccess.authorize({
        sessionId: questSessionId,
        projectId: 'proj-asm',
        taskId: 'task-asm',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(mergeGrant);
      await mergeGrant.provider.merge(approvedFacts, 'gongshu');

      const mergedFacts = await pinnedInspectV1.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(mergedFacts.merged?.by, 'quest-gongshu[bot]');
      assert.equal(fs.existsSync(grantJournalPath), true);

      // Unified revokeSession revokes session cleanly
      await sendCmd({ cmd: 'revoke_session' });
      assert.equal(
        changeAccess.authorize({
          sessionId: questSessionId,
          projectId: 'proj-asm',
          taskId: 'task-asm',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'inspect',
          assertCurrent: () => {},
        }),
        undefined,
      );

      await sendCmd({ cmd: 'shutdown' });
    } finally {
      rl.close();
      if (child.exitCode === null) child.kill('SIGTERM');
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  },
);
