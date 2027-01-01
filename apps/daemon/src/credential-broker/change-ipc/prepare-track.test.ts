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
  parseChangeDecisionIpcRequest,
  parseChangeDecisionIpcResponse,
  type PrepareTrackPayload,
} from './index.js';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const REVIEW_SUMMARY = '明鉴独立审查通过：未预置态准备追踪';
const IMPACT_SUMMARY = '仅影响 prepare_track 路径';

const WORKER_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'prepare-track-worker.fixture.ts',
);

const compiled = process.platform === 'linux' ? compileLinuxPeerCredHelperForTest() : { ok: false as const, reason: 'not_linux' };

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

function makePreparePayload(overrides: Partial<PrepareTrackPayload> = {}): PrepareTrackPayload {
  return {
    projectId: 'proj-prep',
    taskId: 'task-prep-1',
    executorProfileId: 'gongshu',
    ref: { provider: 'github', repository: 'org/repo', number: 42 },
    projectPolicy: {
      mergeIdentityMode: 'agent_profile',
      mergePolicyRevision: 0,
      defaultExecutorProfileId: 'gongshu',
    },
    ...overrides,
  };
}

test('prepare_track protocol rejects caller-supplied identity/repositoryId/reviewerProfileId, and prepareTrackAtomic leaves zero partial state on failure', () => {
  // Protocol rejects caller-supplied sessionId / humanId / repositoryId
  for (const extra of [
    { sessionId: 'hsess-spoof' },
    { humanId: 'U_spoof' },
    { repositoryId: 'R_spoof' },
  ]) {
    const parsed = parseChangeDecisionIpcRequest(JSON.stringify({
      version: 1,
      method: 'change_decision.prepare_track',
      payload: {
        ...makePreparePayload(),
        ...extra,
      },
    }));
    assert.deepEqual(parsed, { ok: false, code: 'invalid_request' });
  }

  // Protocol rejects renderer/caller self-reported reviewerProfileId inside projectPolicy
  const selfReportedReviewer = parseChangeDecisionIpcRequest(JSON.stringify({
    version: 1,
    method: 'change_decision.prepare_track',
    payload: {
      ...makePreparePayload(),
      projectPolicy: {
        ...makePreparePayload().projectPolicy,
        reviewerProfileId: 'spoofed-reviewer',
      },
    },
  }));
  assert.deepEqual(selfReportedReviewer, { ok: false, code: 'invalid_request' });

  // link_session rejects non-hsess-* session IDs; unlink_session requires exact hsess-*
  assert.deepEqual(
    parseChangeDecisionIpcRequest(JSON.stringify({
      version: 1,
      method: 'change_decision.link_session',
      payload: { questSessionId: 'qhs_not_hsess' },
    })),
    { ok: false, code: 'invalid_request' },
  );
  assert.deepEqual(
    parseChangeDecisionIpcRequest(JSON.stringify({
      version: 1,
      method: 'change_decision.unlink_session',
      payload: {},
    })),
    { ok: false, code: 'invalid_request' },
  );
  assert.deepEqual(
    parseChangeDecisionIpcRequest(JSON.stringify({
      version: 1,
      method: 'change_decision.get_track_reviewer',
      payload: { projectId: 'proj-prep' }, // missing repository
    })),
    { ok: false, code: 'invalid_request' },
  );

  // set_track_reviewer STRICTLY requires expectedReviewerBinding (missing/malformed rejected with zero write!)
  assert.deepEqual(
    parseChangeDecisionIpcRequest(JSON.stringify({
      version: 1,
      method: 'change_decision.set_track_reviewer',
      payload: {
        projectId: 'proj-prep',
        repository: 'org/repo',
        reviewerProfileId: 'mingjian',
        expectedRevision: 0,
      },
    })),
    { ok: false, code: 'invalid_request' },
  );

  // get_track_reviewer response parser: accepts requiresConfirmation:true without reviewerProfileId,
  // rejects forwarding reviewerProfileId alongside requiresConfirmation:true or leaking internal fields!
  assert.deepEqual(
    parseChangeDecisionIpcResponse(JSON.stringify({
      version: 1,
      ok: true,
      method: 'change_decision.get_track_reviewer',
      receipt: {
        revision: 1,
        requiresConfirmation: true,
        reason: 'binding_rebound_confirmation_required',
      },
    })),
    {
      version: 1,
      ok: true,
      method: 'change_decision.get_track_reviewer',
      receipt: {
        revision: 1,
        requiresConfirmation: true,
        reason: 'binding_rebound_confirmation_required',
      },
    },
  );
  assert.equal(
    parseChangeDecisionIpcResponse(JSON.stringify({
      version: 1,
      ok: true,
      method: 'change_decision.get_track_reviewer',
      receipt: {
        reviewerProfileId: 'mingjian',
        revision: 1,
        requiresConfirmation: true,
        reason: 'binding_rebound_confirmation_required',
      },
    })),
    undefined,
  );
  assert.equal(
    parseChangeDecisionIpcResponse(JSON.stringify({
      version: 1,
      ok: true,
      method: 'change_decision.get_track_reviewer',
      receipt: {
        reviewerProfileId: 'mingjian',
        revision: 1,
        pinnedBinding: { bindingId: 'b1' },
      },
    })),
    undefined,
  );
  assert.deepEqual(
    parseChangeDecisionIpcResponse(JSON.stringify({
      version: 1,
      ok: false,
      code: 'session_id_revoked',
      message: 'revoked',
    })),
    {
      version: 1,
      ok: false,
      code: 'session_id_revoked',
      message: 'revoked',
    },
  );

  // Atomic check: failure on reviewer/executor collision leaves ZERO session, project, or task pin written
  const state = createBrokerTrustedChangeState({ now: () => 1_700_000_000_000 });
  const failed = state.prepareTrackAtomic({
    desktopSubject: {
      osSessionId: 'os-1',
      desktopSessionId: 'logind-1',
      subjectPid: 1001,
      subjectStartTimeTicks: '500',
      uid: 1000,
    },
    questSessionId: 'qhs_atomic_1',
    initiatorId: 'init-1',
    humanId: 'U_alice',
    humanLogin: 'alice',
    projectPolicy: {
      projectId: 'proj-1',
      repository: 'org/repo',
      repositoryId: 'R_1',
      mergeIdentityMode: 'agent_profile',
      mergePolicyRevision: 0,
      reviewerProfileId: 'mingjian',
    },
    taskPin: {
      projectId: 'proj-1',
      taskId: 'task-1',
      repository: 'org/repo',
      repositoryId: 'R_1',
      number: 42,
      pinnedExecutorProfileId: 'mingjian', // collides with reviewerProfileId!
    },
    policyConfirmedByOs: true,
  });
  assert.equal(failed.ok, false);
  assert.equal(state.isSessionLive('qhs_atomic_1'), false);
  assert.equal(state.getProjectPolicy('proj-1'), undefined);
  assert.equal(state.getTaskPin('proj-1', 'task-1'), undefined);
  state.dispose();
});

async function startPrepareWorker(
  helperBinaryPath: string,
  options?: { readonly enableHumanBindingSource?: boolean },
) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-prep-track-'));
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
        QUEST_TEST_HELPER_BIN: helperBinaryPath,
        QUEST_TEST_SECRET_DIR: secretStoreDir,
        QUEST_TEST_ENABLE_HUMAN_BINDING_SOURCE: options?.enableHumanBindingSource === false ? '0' : '1',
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
    const timer = setTimeout(() => reject(new Error(`prep_worker_timeout stderr=${stderrBuf}`)), 10_000);
    const onExit = (code: number | null) => {
      clearTimeout(timer);
      reject(new Error(`prep_worker_exited:${String(code)} stderr=${stderrBuf}`));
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

  const ready = await nextMessage();
  assert.equal(ready.ready, true, `prep worker failed: ${stderrBuf}`);

  const sendCmd = (cmd: Record<string, unknown>) => {
    const wait = nextMessage();
    child.stdin.write(`${JSON.stringify(cmd)}\n`);
    return wait;
  };

  const close = async () => {
    try {
      await sendCmd({ cmd: 'shutdown' });
    } catch {
      child.kill('SIGTERM');
    }
    rl.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  };

  return {
    changeSocketPath,
    decisionSocketPath,
    brokerUid: ready.uid as number,
    sendCmd,
    close,
  };
}

test(
  'cross-process E2E: missing resolveVerifiedHumanBinding keeps prepare_track fail-closed disabled',
  { skip: !compiled.ok },
  async () => {
    const worker = await startPrepareWorker(compiled.ok ? compiled.binaryPath : '', {
      enableHumanBindingSource: false,
    });
    try {
      const decisionClient = createIsolatedChangeDecisionClient({
        platform: 'linux',
        decisionSocketPath: worker.decisionSocketPath,
        brokerUid: worker.brokerUid,
        helperBinaryPath: compiled.ok ? compiled.binaryPath : '',
        forbidSameUid: false,
      });
      const res = await decisionClient.prepareTrack(makePreparePayload());
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.code, 'service_unavailable');

      const summary = await worker.sendCmd({ cmd: 'get_state_summary' });
      assert.equal(summary.hasProject, false);
      assert.equal(summary.hasPin1, false);
      assert.equal(summary.hasSession, false);
    } finally {
      await worker.close();
    }
  },
);

test(
  'cross-process E2E with distinct hsess-* <-> linux-logind:* IDs: linkSession -> prepareTrack -> exact inspect (zero write rights) -> recordDecision -> approve -> Bot merge -> unlinkSession blocks reuse & resurrection',
  { skip: !compiled.ok },
  async () => {
    const worker = await startPrepareWorker(compiled.ok ? compiled.binaryPath : '');
    try {
      const decisionClient = createIsolatedChangeDecisionClient({
        platform: 'linux',
        decisionSocketPath: worker.decisionSocketPath,
        brokerUid: worker.brokerUid,
        helperBinaryPath: compiled.ok ? compiled.binaryPath : '',
        forbidSameUid: false,
      });
      const changeClient = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath: worker.changeSocketPath,
        brokerUid: worker.brokerUid,
        helperBinaryPath: compiled.ok ? compiled.binaryPath : '',
        forbidSameUid: false,
      });
      assert.ok(changeClient.changeAccess);
      const changeAccess = changeClient.changeAccess;
      const hsessId = 'hsess-desktop-prep-1';

      // 1. Before linkSession: prepareTrack MUST fail closed (requires explicit hsess-* link)
      const unlinkedPrep = await decisionClient.prepareTrack(makePreparePayload());
      assert.equal(unlinkedPrep.ok, false);
      if (!unlinkedPrep.ok) assert.equal(unlinkedPrep.code, 'human_verification_required');

      // 2. Link Desktop-verified hsess-* to OS linux-logind:* session via decision.sock
      // Initial Device Flow has authorizedRepositories === [] (matching real broker-host.ts).
      const initialRepos = await worker.sendCmd({ cmd: 'get_binding_repos' });
      assert.deepEqual(initialRepos.authorizedRepositories, []);
      const initialBindingId = initialRepos.bindingId;
      assert.equal(typeof initialBindingId, 'string');

      const linked = await decisionClient.linkSession({ questSessionId: hsessId });
      assert.equal(linked.ok, true);
      if (linked.ok) {
        assert.equal(linked.receipt.questSessionId, hsessId);
        assert.equal(linked.receipt.humanLogin, 'alice');
      }

      // linkSession with empty authorizedRepositories MUST NOT grant inspect or write!
      assert.equal(
        changeAccess.authorize({
          sessionId: hsessId,
          projectId: 'proj-prep',
          taskId: 'task-prep-1',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'inspect',
          assertCurrent: () => {},
        }),
        undefined,
      );

      // 2b. Protected reviewer store starts at revision 0 (unset); prepareTrack MUST fail until reviewer is configured!
      const initialReviewer = await decisionClient.getTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
      });
      assert.deepEqual(initialReviewer, {
        ok: true,
        receipt: { revision: 0 },
      });

      const prepWithoutReviewer = await decisionClient.prepareTrack(makePreparePayload());
      assert.equal(prepWithoutReviewer.ok, false);
      if (!prepWithoutReviewer.ok) assert.equal(prepWithoutReviewer.code, 'unauthorized');

      // Wrong repository & downgraded canApprove: false MUST be rejected
      const wrongRepoPrep = await decisionClient.prepareTrack(makePreparePayload({
        ref: { provider: 'github', repository: 'org/wrong-repo', number: 42 },
      }));
      assert.equal(wrongRepoPrep.ok, false);
      if (!wrongRepoPrep.ok) assert.equal(wrongRepoPrep.code, 'unauthorized');

      await worker.sendCmd({ cmd: 'set_force_can_approve_false', value: true });
      const downgradedPrep = await decisionClient.prepareTrack(makePreparePayload());
      assert.equal(downgradedPrep.ok, false);
      if (!downgradedPrep.ok) assert.equal(downgradedPrep.code, 'unauthorized');
      await worker.sendCmd({ cmd: 'set_force_can_approve_false', value: false });

      const mingjianBinding = (await worker.sendCmd({
        cmd: 'get_profile_binding_identity',
        profileId: 'mingjian',
      })).binding as {
        bindingId: string;
        appId: number;
        appNodeId: string;
        botId: number;
        botNodeId: string;
        installationId: number;
      };
      const mingjianAltBinding = (await worker.sendCmd({
        cmd: 'get_profile_binding_identity',
        profileId: 'mingjian-alt',
      })).binding as typeof mingjianBinding;
      const gongshuBinding = (await worker.sendCmd({
        cmd: 'get_profile_binding_identity',
        profileId: 'gongshu',
      })).binding as typeof mingjianBinding;

      // Wrong expectedRevision rejected with policy_conflict
      const wrongRevReviewer = await decisionClient.setTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
        reviewerProfileId: 'mingjian',
        expectedRevision: 5,
        executorProfileId: 'gongshu',
        expectedReviewerBinding: mingjianBinding,
      });
      assert.equal(wrongRevReviewer.ok, false);
      if (!wrongRevReviewer.ok) assert.equal(wrongRevReviewer.code, 'policy_conflict');

      // Setting reviewer equal to executor rejected
      const collidingReviewer = await decisionClient.setTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
        reviewerProfileId: 'gongshu',
        expectedRevision: 0,
        executorProfileId: 'gongshu',
        expectedReviewerBinding: gongshuBinding,
      });
      assert.equal(collidingReviewer.ok, false);

      // Valid setTrackReviewer (revision 0 -> 1) with high-risk OS verification
      // Even though initial authorizedRepositories was [], async resolveVerifiedHumanBinding verifies org/repo on demand!
      const setRev1 = await decisionClient.setTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
        reviewerProfileId: 'mingjian',
        expectedRevision: 0,
        executorProfileId: 'gongshu',
        expectedReviewerBinding: mingjianBinding,
      });
      assert.deepEqual(setRev1, {
        ok: true,
        receipt: { reviewerProfileId: 'mingjian', revision: 1 },
      });

      const afterRepoAuth = await worker.sendCmd({ cmd: 'get_binding_repos' });
      assert.equal(afterRepoAuth.bindingId, initialBindingId);
      assert.deepEqual(afterRepoAuth.authorizedRepositories, ['org/repo']);

      const readRev1 = await decisionClient.getTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
      });
      assert.deepEqual(readRev1, {
        ok: true,
        receipt: { reviewerProfileId: 'mingjian', revision: 1 },
      });

      // 3. Cancelled OS high-risk policy confirmation -> fails closed with ZERO project/pin written
      await worker.sendCmd({ cmd: 'set_cancel_high_risk', value: true });
      const cancelled = await decisionClient.prepareTrack(makePreparePayload());
      assert.equal(cancelled.ok, false);
      if (!cancelled.ok) assert.equal(cancelled.code, 'human_verification_required');

      let summary = await worker.sendCmd({ cmd: 'get_state_summary' });
      assert.equal(summary.hasProject, false);
      assert.equal(summary.hasPin1, false);

      // 4. First prepareTrack with OS policy confirmation -> establishes project policy (with protected reviewer) & PR #42 pin
      await worker.sendCmd({ cmd: 'set_cancel_high_risk', value: false });
      const prepared1 = await decisionClient.prepareTrack(makePreparePayload());
      assert.equal(prepared1.ok, true);
      if (!prepared1.ok) throw new Error('unexpected');
      assert.equal(prepared1.receipt.questSessionId, hsessId);
      assert.equal(prepared1.receipt.repositoryId, 'R_kgDOPrepTrack1');
      assert.equal(prepared1.receipt.reviewerProfileId, 'mingjian');
      assert.equal(prepared1.receipt.policyConfirmed, true);

      summary = await worker.sendCmd({ cmd: 'get_state_summary' });
      const highRiskAfterFirst = (summary.counters as Record<string, number>).osHighRiskVerifications;

      // 5. Daemon uses hsess-* (mapped internally to linux-logind:seat0-prep1) to inspect ONLY PR #42, zero write rights!
      const inspect42 = changeAccess.authorize({
        sessionId: hsessId,
        projectId: 'proj-prep',
        taskId: 'task-prep-1',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'inspect',
        assertCurrent: () => {},
      });
      assert.ok(inspect42);
      const facts42 = await inspect42.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(facts42.headSha, HEAD_SHA);
      assert.equal(facts42.independentReview, 'passed');

      // Wrong PR #99 rejected; write actions still denied
      assert.equal(
        changeAccess.authorize({
          sessionId: hsessId,
          projectId: 'proj-prep',
          taskId: 'task-prep-1',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 99 },
          action: 'inspect',
          assertCurrent: () => {},
        }),
        undefined,
      );
      for (const action of ['approve', 'merge'] as const) {
        assert.equal(
          changeAccess.authorize({
            sessionId: hsessId,
            projectId: 'proj-prep',
            taskId: 'task-prep-1',
            executorProfileId: 'gongshu',
            ref: { provider: 'github', repository: 'org/repo', number: 42 },
            action,
            assertCurrent: () => {},
          }),
          undefined,
        );
      }

      // 6. Second task under SAME confirmed project policy skips high-risk OS re-prompt
      const prepared2 = await decisionClient.prepareTrack(makePreparePayload({
        taskId: 'task-prep-2',
        ref: { provider: 'github', repository: 'org/repo', number: 43 },
      }));
      assert.equal(prepared2.ok, true);
      if (prepared2.ok) assert.equal(prepared2.receipt.policyConfirmed, false);

      summary = await worker.sendCmd({ cmd: 'get_state_summary' });
      assert.equal((summary.counters as Record<string, number>).osHighRiskVerifications, highRiskAfterFirst);

      // 7. Drift attempt on task-prep-1 is rejected
      const driftRes = await decisionClient.prepareTrack(makePreparePayload({
        taskId: 'task-prep-1',
        ref: { provider: 'github', repository: 'org/repo', number: 99 },
      }));
      assert.equal(driftRes.ok, false);
      if (!driftRes.ok) assert.equal(driftRes.code, 'task_pin_conflict');

      // 8. Record decision under rev 0 -> update policy to rev 1 -> old rev 0 decision invalidated
      const rec0 = await decisionClient.recordDecision({
        projectId: 'proj-prep',
        taskId: 'task-prep-1',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 0,
        decisionKind: 'approve_and_merge',
        expectedSnapshot: {
          baseRef: 'main',
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          title: 'PR #42 Unseeded Track',
          review: REVIEW_SUMMARY,
          impact: IMPACT_SUMMARY,
          independentReview: 'passed',
        },
      });
      assert.equal(rec0.ok, true);

      const preparedRev1 = await decisionClient.prepareTrack(makePreparePayload({
        projectPolicy: {
          mergeIdentityMode: 'agent_profile',
          mergePolicyRevision: 1,
          defaultExecutorProfileId: 'gongshu',
        },
      }));
      assert.equal(preparedRev1.ok, true);
      if (preparedRev1.ok) assert.equal(preparedRev1.receipt.policyConfirmed, true);

      assert.equal(
        changeAccess.authorize({
          sessionId: hsessId,
          projectId: 'proj-prep',
          taskId: 'task-prep-1',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'approve',
          mergeIdentityMode: 'agent_profile',
          mergePolicyRevision: 0,
          assertCurrent: () => {},
        }),
        undefined,
      );

      // 9. Full approve + Gongshu Bot merge using distinct hsess-* <-> linux-logind:* bridge!
      const rec1 = await decisionClient.recordDecision({
        projectId: 'proj-prep',
        taskId: 'task-prep-1',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 1,
        decisionKind: 'approve_and_merge',
        expectedSnapshot: {
          baseRef: 'main',
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          title: 'PR #42 Unseeded Track',
          review: REVIEW_SUMMARY,
          impact: IMPACT_SUMMARY,
          independentReview: 'passed',
        },
      });
      assert.equal(rec1.ok, true);

      const approveGrant = changeAccess.authorize({
        sessionId: hsessId,
        projectId: 'proj-prep',
        taskId: 'task-prep-1',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'approve',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(approveGrant);
      await approveGrant.provider.approve(facts42);

      const inspectV1 = changeAccess.authorize({
        sessionId: hsessId,
        projectId: 'proj-prep',
        taskId: 'task-prep-1',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'inspect',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(inspectV1);
      const approvedFacts = await inspectV1.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(approvedFacts.approvedBy, 'alice');

      const mergeGrant = changeAccess.authorize({
        sessionId: hsessId,
        projectId: 'proj-prep',
        taskId: 'task-prep-1',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'merge',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 1,
        assertCurrent: () => {},
      });
      assert.ok(mergeGrant);
      await mergeGrant.provider.merge(approvedFacts, 'gongshu');

      const mergedFacts = await inspectV1.provider.inspect({ provider: 'github', repository: 'org/repo', number: 42 });
      assert.equal(mergedFacts.merged?.by, 'quest-gongshu[bot]');

      // 9b. Switching reviewer via setTrackReviewer (1 -> 2) invalidates active project policy & prior decisions
      const setRev2 = await decisionClient.setTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
        reviewerProfileId: 'mingjian-alt',
        expectedRevision: 1,
        executorProfileId: 'gongshu',
        expectedReviewerBinding: mingjianAltBinding,
      });
      assert.deepEqual(setRev2, {
        ok: true,
        receipt: { reviewerProfileId: 'mingjian-alt', revision: 2 },
      });

      // After reviewer change, old policy/decisions are invalidated so inspect/approve fail until re-prepared
      assert.equal(
        changeAccess.authorize({
          sessionId: hsessId,
          projectId: 'proj-prep',
          taskId: 'task-prep-1',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'approve',
          mergeIdentityMode: 'agent_profile',
          mergePolicyRevision: 1,
          assertCurrent: () => {},
        }),
        undefined,
      );

      // 10. Exact unlinkSession:
      // Unlinking hsess-1 revokes it and blocks resurrection; linking a new hsess-2 and sending a LATE
      // unlinkSession for old hsess-1 returns { ok: true, unlinked: false } and NEVER harms hsess-2!
      const unlinked = await decisionClient.unlinkSession({ questSessionId: hsessId });
      assert.deepEqual(unlinked, { ok: true, unlinked: true });

      assert.equal(
        changeAccess.authorize({
          sessionId: hsessId,
          projectId: 'proj-prep',
          taskId: 'task-prep-1',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: 'org/repo', number: 42 },
          action: 'inspect',
          mergeIdentityMode: 'agent_profile',
          mergePolicyRevision: 1,
          assertCurrent: () => {},
        }),
        undefined,
      );

      const resurrectAttempt = await decisionClient.linkSession({ questSessionId: hsessId });
      assert.equal(resurrectAttempt.ok, false);
      if (!resurrectAttempt.ok) assert.equal(resurrectAttempt.code, 'session_id_revoked');

      // Different desktop subject trying to link the same revoked hsessId MUST get `unauthorized` (NEVER `session_id_revoked`)!
      await worker.sendCmd({ cmd: 'set_alternate_subject', value: true });
      const otherSubjectAttempt = await decisionClient.linkSession({ questSessionId: hsessId });
      assert.equal(otherSubjectAttempt.ok, false);
      if (!otherSubjectAttempt.ok) assert.equal(otherSubjectAttempt.code, 'unauthorized');
      await worker.sendCmd({ cmd: 'set_alternate_subject', value: false });

      const hsessId2 = 'hsess-desktop-prep-2';
      const linked2 = await decisionClient.linkSession({ questSessionId: hsessId2 });
      assert.equal(linked2.ok, true);

      // Late unlink for old hsessId MUST be a safe no-op and leave hsessId2 intact
      const lateUnlink = await decisionClient.unlinkSession({ questSessionId: hsessId });
      assert.deepEqual(lateUnlink, { ok: true, unlinked: false });

      // Real unlink for hsessId2 succeeds
      const unlink2 = await decisionClient.unlinkSession({ questSessionId: hsessId2 });
      assert.deepEqual(unlink2, { ok: true, unlinked: true });
    } finally {
      await worker.close();
    }
  },
);

test(
  'cross-process E2E: mid-flight reviewer change, screen lock, or revocation during postBinding await writes ZERO state; lock-screen unlink still revokes and unlock recovers via fresh hsess-*',
  { skip: !compiled.ok },
  async () => {
    const worker = await startPrepareWorker(compiled.ok ? compiled.binaryPath : '');
    try {
      const decisionClient = createIsolatedChangeDecisionClient({
        platform: 'linux',
        decisionSocketPath: worker.decisionSocketPath,
        brokerUid: worker.brokerUid,
        helperBinaryPath: compiled.ok ? compiled.binaryPath : '',
        forbidSameUid: false,
      });
      const changeClient = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath: worker.changeSocketPath,
        brokerUid: worker.brokerUid,
        helperBinaryPath: compiled.ok ? compiled.binaryPath : '',
        forbidSameUid: false,
      });
      assert.ok(changeClient.changeAccess);
      const changeAccess = changeClient.changeAccess;

      const hsessA = 'hsess-midflight-A';
      assert.equal((await decisionClient.linkSession({ questSessionId: hsessA })).ok, true);
      const mingjianBinding = (await worker.sendCmd({
        cmd: 'get_profile_binding_identity',
        profileId: 'mingjian',
      })).binding as {
        bindingId: string;
        appId: number;
        appNodeId: string;
        botId: number;
        botNodeId: string;
        installationId: number;
      };
      assert.deepEqual(
        await decisionClient.setTrackReviewer({
          projectId: 'proj-prep',
          repository: 'org/repo',
          reviewerProfileId: 'mingjian',
          expectedRevision: 0,
          executorProfileId: 'gongshu',
          expectedReviewerBinding: mingjianBinding,
        }),
        { ok: true, receipt: { reviewerProfileId: 'mingjian', revision: 1 } },
      );

      // Case A: protected reviewer changes DURING postBinding await -> rejected with ZERO policy/pin committed!
      await worker.sendCmd({ cmd: 'set_post_binding_mutation', mutation: 'change_reviewer' });
      const resReviewerDrift = await decisionClient.prepareTrack(makePreparePayload({
        taskId: 'task-prep-3',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
      }));
      assert.equal(resReviewerDrift.ok, false);
      if (!resReviewerDrift.ok) assert.equal(resReviewerDrift.code, 'policy_conflict');

      let summary = await worker.sendCmd({ cmd: 'get_state_summary' });
      assert.equal(summary.hasProject, false);
      assert.equal(summary.hasPin3, false);

      // Case B: screen locks DURING postBinding await -> rejected with ZERO policy/pin committed!
      await worker.sendCmd({ cmd: 'set_post_binding_mutation', mutation: 'lock_screen' });
      const resLocked = await decisionClient.prepareTrack(makePreparePayload({
        taskId: 'task-prep-3',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
      }));
      assert.equal(resLocked.ok, false);
      if (!resLocked.ok) assert.equal(resLocked.code, 'human_verification_required');

      summary = await worker.sendCmd({ cmd: 'get_state_summary' });
      assert.equal(summary.hasProject, false);
      assert.equal(summary.hasPin3, false);

      // Lock-screen resilience: while screen is STILL locked (pre_attest fails with human_verification_required),
      // unlinkSession for hsessA STILL succeeds and revokes hsessA cleanly!
      const lockedUnlink = await decisionClient.unlinkSession({ questSessionId: hsessA });
      assert.deepEqual(lockedUnlink, { ok: true, unlinked: true });

      // Unlock screen: hsessA MUST NOT be resurrected and surfaces explicit `session_id_revoked`
      // for the verified original desktop subject so C knows to rotate to a fresh hsess-*!
      await worker.sendCmd({ cmd: 'set_lock_screen', value: false });
      const resurrectA = await decisionClient.linkSession({ questSessionId: hsessA });
      assert.equal(resurrectA.ok, false);
      if (!resurrectA.ok) assert.equal(resurrectA.code, 'session_id_revoked');

      const hsessB = 'hsess-midflight-B';
      assert.equal((await decisionClient.linkSession({ questSessionId: hsessB })).ok, true);

      // Case C: session revoked DURING postBinding await -> rejected with ZERO policy/pin committed!
      await worker.sendCmd({
        cmd: 'set_post_binding_mutation',
        mutation: 'revoke_session',
        sessionId: hsessB,
      });
      const resRevoked = await decisionClient.prepareTrack(makePreparePayload({
        taskId: 'task-prep-3',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
      }));
      assert.equal(resRevoked.ok, false);
      if (!resRevoked.ok) assert.equal(resRevoked.code, 'human_verification_required');

      summary = await worker.sendCmd({ cmd: 'get_state_summary' });
      assert.equal(summary.hasProject, false);
      assert.equal(summary.hasPin3, false);

      // Normal control: link fresh hsessC with no mid-flight mutation -> prepareTrack succeeds and enables inspect!
      const hsessC = 'hsess-midflight-C';
      assert.equal((await decisionClient.linkSession({ questSessionId: hsessC })).ok, true);
      await worker.sendCmd({ cmd: 'set_post_binding_mutation', mutation: 'none' });
      const resOk = await decisionClient.prepareTrack(makePreparePayload({
        taskId: 'task-prep-3',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
      }));
      assert.equal(resOk.ok, true);
      if (resOk.ok) {
        assert.equal(resOk.receipt.questSessionId, hsessC);
        assert.equal(resOk.receipt.reviewerProfileId, 'mingjian-alt');
      }

      const inspectOk = changeAccess.authorize({
        sessionId: hsessC,
        projectId: 'proj-prep',
        taskId: 'task-prep-3',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
        action: 'inspect',
        assertCurrent: () => {},
      });
      assert.ok(inspectOk);

      // Track A `0ad0c51` reviewer binding regressions:
      // 1) Set reviewer back to 'mingjian' (rev 2 -> 3)
      const setMingjian = await decisionClient.setTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
        reviewerProfileId: 'mingjian',
        expectedRevision: 2,
        executorProfileId: 'gongshu',
        expectedReviewerBinding: mingjianBinding,
      });
      assert.deepEqual(setMingjian, {
        ok: true,
        receipt: { reviewerProfileId: 'mingjian', revision: 3 },
      });

      // 2) Pure PEM key rotation on SAME GitHub App -> still valid & reusable WITHOUT reconfirmation!
      await worker.sendCmd({ cmd: 'rotate_mingjian_key' });
      assert.deepEqual(
        await decisionClient.getTrackReviewer({ projectId: 'proj-prep', repository: 'org/repo' }),
        { ok: true, receipt: { reviewerProfileId: 'mingjian', revision: 3 } },
      );
      const prepAfterRotate = await decisionClient.prepareTrack(makePreparePayload({
        taskId: 'task-prep-3',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
      }));
      assert.equal(prepAfterRotate.ok, true);

      // 3) Rebind 'mingjian' to a DIFFERENT GitHub App -> store returns ok:false WITH reviewerProfileId:'mingjian'!
      //    - getTrackReviewer MUST NOT forward reviewerProfileId, only { revision: 3, requiresConfirmation: true, reason }
      //    - prepareTrack MUST REJECT (`policy_conflict`)!
      await worker.sendCmd({ cmd: 'rebind_mingjian_to_new_app' });
      const afterRebindGet = await decisionClient.getTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
      });
      assert.deepEqual(afterRebindGet, {
        ok: true,
        receipt: {
          revision: 3,
          requiresConfirmation: true,
          reason: 'binding_rebound_confirmation_required',
        },
      });
      if (afterRebindGet.ok) {
        assert.equal(afterRebindGet.receipt.reviewerProfileId, undefined);
      }

      const prepAfterRebind = await decisionClient.prepareTrack(makePreparePayload({
        taskId: 'task-prep-3',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
      }));
      assert.equal(prepAfterRebind.ok, false);
      if (!prepAfterRebind.ok) assert.equal(prepAfterRebind.code, 'policy_conflict');

      // 4) Explicitly re-confirm same profileId 'mingjian' with expectedRevision: 3 -> revision 4 -> prepareTrack works again!
      const reboundMingjianBinding = (await worker.sendCmd({
        cmd: 'get_profile_binding_identity',
        profileId: 'mingjian',
      })).binding as typeof mingjianBinding;
      const reconfirmed = await decisionClient.setTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
        reviewerProfileId: 'mingjian',
        expectedRevision: 3,
        executorProfileId: 'gongshu',
        expectedReviewerBinding: reboundMingjianBinding,
      });
      assert.deepEqual(reconfirmed, {
        ok: true,
        receipt: { reviewerProfileId: 'mingjian', revision: 4 },
      });
      assert.deepEqual(
        await decisionClient.getTrackReviewer({ projectId: 'proj-prep', repository: 'org/repo' }),
        { ok: true, receipt: { reviewerProfileId: 'mingjian', revision: 4 } },
      );
      const prepAfterReconfirm = await decisionClient.prepareTrack(makePreparePayload({
        taskId: 'task-prep-3',
        ref: { provider: 'github', repository: 'org/repo', number: 42 },
      }));
      assert.equal(prepAfterReconfirm.ok, true);
    } finally {
      await worker.close();
    }
  },
);

test(
  'B1 & B2 cross-process E2E: rebind during setTrackReviewer high_risk prompt or prepareTrack final reverify writes ZERO state; pure PEM rotation and normal controls pass',
  { skip: !compiled.ok },
  async () => {
    const worker = await startPrepareWorker(compiled.ok ? compiled.binaryPath : '');
    try {
      const decisionClient = createIsolatedChangeDecisionClient({
        platform: 'linux',
        decisionSocketPath: worker.decisionSocketPath,
        brokerUid: worker.brokerUid,
        helperBinaryPath: compiled.ok ? compiled.binaryPath : '',
        forbidSameUid: false,
      });

      const hsess1 = 'hsess-b1b2-1';
      assert.equal((await decisionClient.linkSession({ questSessionId: hsess1 })).ok, true);

      const initialBindingResp = await worker.sendCmd({ cmd: 'get_mingjian_binding_identity' });
      const initialBinding = initialBindingResp.binding as {
        bindingId: string;
        appId: number;
        appNodeId: string;
        botId: number;
        botNodeId: string;
        installationId: number;
      };
      assert.ok(initialBinding);

      // B1 negative: arm rebind of 'mingjian' to a different App DURING high_risk OS prompt ->
      // MUST fail with policy_conflict and ZERO write (revision stays 0)!
      await worker.sendCmd({ cmd: 'arm_high_risk_mutation', mutation: 'rebind_mingjian' });
      const b1ReboundDuringPrompt = await decisionClient.setTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
        reviewerProfileId: 'mingjian',
        expectedRevision: 0,
        executorProfileId: 'gongshu',
        expectedReviewerBinding: initialBinding,
      });
      assert.equal(b1ReboundDuringPrompt.ok, false);
      if (!b1ReboundDuringPrompt.ok) assert.equal(b1ReboundDuringPrompt.code, 'policy_conflict');

      // Zero write verified: store still at revision 0, unset
      assert.deepEqual(
        await decisionClient.getTrackReviewer({ projectId: 'proj-prep', repository: 'org/repo' }),
        { ok: true, receipt: { revision: 0 } },
      );

      // B1 negative (pre-prompt expectedReviewerBinding check): stale initialBinding rejected BEFORE OS prompt!
      const summaryBeforeStale = await worker.sendCmd({ cmd: 'get_state_summary' });
      const promptsBeforeStale = (summaryBeforeStale.counters as Record<string, number>).osHighRiskVerifications;
      const staleBindingRes = await decisionClient.setTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
        reviewerProfileId: 'mingjian',
        expectedRevision: 0,
        executorProfileId: 'gongshu',
        expectedReviewerBinding: initialBinding,
      });
      assert.equal(staleBindingRes.ok, false);
      if (!staleBindingRes.ok) assert.equal(staleBindingRes.code, 'policy_conflict');
      const summaryAfterStale = await worker.sendCmd({ cmd: 'get_state_summary' });
      assert.equal(
        (summaryAfterStale.counters as Record<string, number>).osHighRiskVerifications,
        promptsBeforeStale,
      );

      // B1 positive control: pure PEM key rotation on the SAME App during high_risk prompt SUCCEEDS!
      const reboundBindingResp = await worker.sendCmd({ cmd: 'get_mingjian_binding_identity' });
      const reboundBinding = reboundBindingResp.binding as typeof initialBinding;
      assert.notEqual(reboundBinding.appId, initialBinding.appId);

      await worker.sendCmd({ cmd: 'arm_high_risk_mutation', mutation: 'rotate_mingjian_key' });
      const setRev1 = await decisionClient.setTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
        reviewerProfileId: 'mingjian',
        expectedRevision: 0,
        executorProfileId: 'gongshu',
        expectedReviewerBinding: reboundBinding,
      });
      assert.deepEqual(setRev1, {
        ok: true,
        receipt: { reviewerProfileId: 'mingjian', revision: 1 },
      });

      // B2 negative: arm rebind of 'mingjian' DURING final reverifyLiveSubjectForBotWrite in prepareTrack ->
      // MUST fail with policy_conflict and ZERO policy/pin committed!
      await worker.sendCmd({ cmd: 'arm_reverify_mutation', mutation: 'rebind_mingjian' });
      const b2ReboundDuringReverify = await decisionClient.prepareTrack(makePreparePayload());
      assert.equal(b2ReboundDuringReverify.ok, false);
      if (!b2ReboundDuringReverify.ok) assert.equal(b2ReboundDuringReverify.code, 'policy_conflict');

      const summaryAfterB2 = await worker.sendCmd({ cmd: 'get_state_summary' });
      assert.equal(summaryAfterB2.hasProject, false);
      assert.equal(summaryAfterB2.hasPin1, false);
      assert.deepEqual(
        await decisionClient.getTrackReviewer({ projectId: 'proj-prep', repository: 'org/repo' }),
        {
          ok: true,
          receipt: {
            revision: 1,
            requiresConfirmation: true,
            reason: 'binding_rebound_confirmation_required',
          },
        },
      );

      // B2 negative on setTrackReviewer's assertBeforeCommit: session revoked during final reverify ->
      // MUST fail with ZERO write (revision stays 1)!
      const latestBindingResp = await worker.sendCmd({ cmd: 'get_mingjian_binding_identity' });
      const latestBinding = latestBindingResp.binding as typeof initialBinding;
      await worker.sendCmd({
        cmd: 'arm_reverify_mutation',
        mutation: 'revoke_session',
        sessionId: hsess1,
      });
      const setRevokedInCommit = await decisionClient.setTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
        reviewerProfileId: 'mingjian',
        expectedRevision: 1,
        executorProfileId: 'gongshu',
        expectedReviewerBinding: latestBinding,
      });
      assert.equal(setRevokedInCommit.ok, false);
      assert.deepEqual(
        await decisionClient.getTrackReviewer({ projectId: 'proj-prep', repository: 'org/repo' }),
        {
          ok: true,
          receipt: {
            revision: 1,
            requiresConfirmation: true,
            reason: 'binding_rebound_confirmation_required',
          },
        },
      );

      // Normal positive control: link fresh hsess2 -> confirm latestBinding (rev 1 -> 2) -> prepareTrack succeeds!
      const hsess2 = 'hsess-b1b2-2';
      assert.equal((await decisionClient.linkSession({ questSessionId: hsess2 })).ok, true);
      const setRev2 = await decisionClient.setTrackReviewer({
        projectId: 'proj-prep',
        repository: 'org/repo',
        reviewerProfileId: 'mingjian',
        expectedRevision: 1,
        executorProfileId: 'gongshu',
        expectedReviewerBinding: latestBinding,
      });
      assert.deepEqual(setRev2, {
        ok: true,
        receipt: { reviewerProfileId: 'mingjian', revision: 2 },
      });

      const prepOk = await decisionClient.prepareTrack(makePreparePayload());
      assert.equal(prepOk.ok, true);
      const summaryFinal = await worker.sendCmd({ cmd: 'get_state_summary' });
      assert.equal(summaryFinal.hasProject, true);
      assert.equal(summaryFinal.hasPin1, true);
    } finally {
      await worker.close();
    }
  },
);
