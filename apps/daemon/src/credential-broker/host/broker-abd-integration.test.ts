import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import {
  createIsolatedChangeClient,
  createIsolatedChangeDecisionClient,
  type ExpectedReviewerBindingPayload,
} from '../change-ipc/index.js';
import { createDesktopGitHubAuthServiceAdapter } from './desktop-client.js';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
} from './linux-peercred.js';
import { createLinuxUnixSocketHostAdapter } from './platform-adapters.js';

const WORKER_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'broker-abd-worker.fixture.ts',
);

const compiled = process.platform === 'linux'
  ? compileLinuxPeerCredHelperForTest()
  : { ok: false as const, reason: 'not_linux' };

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

const REPO = 'org/repo';
const REPO_NODE_ID = 'R_kgDOAbdInteg01';
const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const REVIEW_SUMMARY = '明鉴独立审查通过：A+B+D 真实联合验收';
const IMPACT_SUMMARY = '仅影响受控独立宿主变更链路';

async function startAbdWorker(helperBinaryPath: string) {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'quest-abd-integ-'));
  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    ['--import', 'tsx', WORKER_SCRIPT],
    {
      env: {
        ...process.env,
        QUEST_ABD_TEMP_ROOT: tempRoot,
        QUEST_ABD_HELPER_BIN: helperBinaryPath,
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
    const timer = setTimeout(() => reject(new Error(`abd_worker_timeout stderr=${stderrBuf}`)), 15_000);
    const onExit = (code: number | null) => {
      clearTimeout(timer);
      reject(new Error(`abd_worker_exited:${String(code)} stderr=${stderrBuf}`));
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
      // ignore non-JSON lines
    }
  });

  const ready = await nextMessage();
  assert.equal(ready.ready, true, `ABD worker failed: ${stderrBuf}`);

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
    rmSync(tempRoot, { recursive: true, force: true });
  };

  return {
    brokerUid: ready.uid as number,
    authSocketPath: ready.authSocketPath as string,
    botSocketPath: ready.botSocketPath as string,
    changeSocketPath: ready.changeSocketPath as string,
    decisionSocketPath: ready.decisionSocketPath as string,
    defaultDisabledReadiness: ready.defaultDisabledReadiness as {
      authHost: { upstreamGitHubTransportEnabled: boolean; upstreamGitHubChangeTransportEnabled: boolean };
      botHost: { enabled: boolean };
      protectedReviewerStore: { enabled: boolean };
      changeHost: { enabled: boolean };
    },
    enabledReadiness: ready.enabledReadiness as {
      botHost: { enabled: boolean };
      protectedReviewerStore: { enabled: boolean };
      daemonProjection: { enabled: boolean };
      changeHost: { enabled: boolean };
    },
    sendCmd,
    close,
  };
}

test(
  'cross-process real A+B+D standalone broker acceptance: default-disabled writes, empty initial repos -> targeted verify, required expectedReviewerBinding, post-confirm rebind, lock-screen unlink & fresh hsess recovery, approve+merge, and disconnect anti-replay across restart',
  { skip: !compiled.ok },
  async () => {
    const helperBinaryPath = compiled.ok ? compiled.binaryPath : '';
    const worker = await startAbdWorker(helperBinaryPath);
    try {
      // 1. Default-disabled writes verified; enabled 4-socket host ready
      assert.equal(worker.defaultDisabledReadiness.authHost.upstreamGitHubTransportEnabled, false);
      assert.equal(worker.defaultDisabledReadiness.authHost.upstreamGitHubChangeTransportEnabled, false);
      assert.equal(worker.enabledReadiness.botHost.enabled, true);
      assert.equal(worker.enabledReadiness.protectedReviewerStore.enabled, true);
      assert.equal(worker.enabledReadiness.daemonProjection.enabled, true);
      assert.equal(worker.enabledReadiness.changeHost.enabled, true);
      assert.equal(existsSync(worker.authSocketPath), true);
      assert.equal(existsSync(worker.botSocketPath), true);
      assert.equal(existsSync(worker.changeSocketPath), true);
      assert.equal(existsSync(worker.decisionSocketPath), true);

      // 2. Complete REAL GitHub Device Flow over auth.sock -> initial authorizedRepositories === []
      const authAdapter = createDesktopGitHubAuthServiceAdapter({
        platform: 'linux',
        adapter: createLinuxUnixSocketHostAdapter({
          socketPath: worker.authSocketPath,
          helperBinaryPath,
          expectServerUid: worker.brokerUid,
          forbidSameUid: false,
        }),
      });
      const ac = new AbortController();
      const authReq = await authAdapter.requestAuthorization('connect', {
        platform: 'linux',
        requestId: 'req-abd-1',
        sessionId: 'desktop-ui-1',
        signal: ac.signal,
      });
      assert.equal(authReq.status, 'opened');
      await worker.sendCmd({ cmd: 'poll_auth' });
      const authStatus = await authAdapter.getStatus({
        platform: 'linux',
        sessionId: 'desktop-ui-1',
        activeRequestId: 'req-abd-1',
        signal: ac.signal,
      });
      assert.equal(authStatus.state, 'ready');
      assert.equal(authStatus.account, 'alice');
      assert.deepEqual(authStatus.repositories, []);

      // Import Gongshu (executor) & Mingjian (reviewer) on REAL botHost.appsService
      const imported = await worker.sendCmd({ cmd: 'import_bots' });
      const mingjianInitialBinding = imported.mingjianBinding as ExpectedReviewerBindingPayload;
      assert.ok(mingjianInitialBinding.bindingId);

      const decisionClient = createIsolatedChangeDecisionClient({
        platform: 'linux',
        decisionSocketPath: worker.decisionSocketPath,
        brokerUid: worker.brokerUid,
        helperBinaryPath,
        forbidSameUid: false,
      });
      const changeClient = createIsolatedChangeClient({
        platform: 'linux',
        changeSocketPath: worker.changeSocketPath,
        brokerUid: worker.brokerUid,
        helperBinaryPath,
        forbidSameUid: false,
      });
      assert.ok(changeClient.changeAccess);
      const changeAccess = changeClient.changeAccess;

      // 3. Empty initial authorizedRepositories=[] -> linkSession succeeds (ZERO inspect/write!)
      const hsess1 = 'hsess-abd-1';
      assert.deepEqual(
        await decisionClient.linkSession({ questSessionId: hsess1 }),
        { ok: true, receipt: { questSessionId: hsess1, humanLogin: 'alice' } },
      );
      assert.equal(
        changeAccess.authorize({
          sessionId: hsess1,
          projectId: 'proj-abd',
          taskId: 'task-abd-42',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: REPO, number: 42 },
          action: 'inspect',
          assertCurrent: () => {},
        }),
        undefined,
      );

      // 4. Required expectedReviewerBinding: mismatched binding rejected with ZERO write!
      assert.deepEqual(
        await decisionClient.getTrackReviewer({ projectId: 'proj-abd', repository: REPO }),
        { ok: true, receipt: { revision: 0 } },
      );
      const wrongExpected = await decisionClient.setTrackReviewer({
        projectId: 'proj-abd',
        repository: REPO,
        reviewerProfileId: 'mingjian',
        expectedRevision: 0,
        executorProfileId: 'gongshu',
        expectedReviewerBinding: { ...mingjianInitialBinding, appId: 999999 },
      });
      assert.equal(wrongExpected.ok, false);
      if (!wrongExpected.ok) assert.equal(wrongExpected.code, 'policy_conflict');

      // Valid setTrackReviewer -> persists encrypted project-reviewers.enc.json (rev 0 -> 1) & verifies org/repo on demand!
      assert.deepEqual(
        await decisionClient.setTrackReviewer({
          projectId: 'proj-abd',
          repository: REPO,
          reviewerProfileId: 'mingjian',
          expectedRevision: 0,
          executorProfileId: 'gongshu',
          expectedReviewerBinding: mingjianInitialBinding,
        }),
        { ok: true, receipt: { reviewerProfileId: 'mingjian', revision: 1 } },
      );
      let state = await worker.sendCmd({ cmd: 'get_state' });
      assert.equal(state.hasReviewerStoreFile, true);
      assert.ok((state.counters as Record<string, number>).repoGets >= 1);

      // 5. Post-confirmation reviewer rebind -> getTrackReviewer hides ID & requires confirmation; prepareTrack rejects!
      const rebound = await worker.sendCmd({ cmd: 'rebind_mingjian' });
      const mingjianReboundBinding = rebound.mingjianBinding as ExpectedReviewerBindingPayload;
      assert.notEqual(mingjianReboundBinding.appId, mingjianInitialBinding.appId);

      assert.deepEqual(
        await decisionClient.getTrackReviewer({ projectId: 'proj-abd', repository: REPO }),
        {
          ok: true,
          receipt: {
            revision: 1,
            requiresConfirmation: true,
            reason: 'binding_rebound_confirmation_required',
          },
        },
      );
      const prepBlocked = await decisionClient.prepareTrack({
        projectId: 'proj-abd',
        taskId: 'task-abd-42',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: REPO, number: 42 },
        projectPolicy: {
          mergeIdentityMode: 'agent_profile',
          mergePolicyRevision: 0,
          defaultExecutorProfileId: 'gongshu',
        },
      });
      assert.equal(prepBlocked.ok, false);
      if (!prepBlocked.ok) assert.equal(prepBlocked.code, 'policy_conflict');

      // Re-confirm with NEW expectedReviewerBinding (rev 1 -> 2)
      assert.deepEqual(
        await decisionClient.setTrackReviewer({
          projectId: 'proj-abd',
          repository: REPO,
          reviewerProfileId: 'mingjian',
          expectedRevision: 1,
          executorProfileId: 'gongshu',
          expectedReviewerBinding: mingjianReboundBinding,
        }),
        { ok: true, receipt: { reviewerProfileId: 'mingjian', revision: 2 } },
      );

      // Publish Mingjian independent reviews for PR #42 and PR #43 using confirmed rebound App
      await worker.sendCmd({ cmd: 'publish_reviews' });

      // prepareTrack for PR #42 -> exact read-only inspect works, write denied!
      const prep42 = await decisionClient.prepareTrack({
        projectId: 'proj-abd',
        taskId: 'task-abd-42',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: REPO, number: 42 },
        projectPolicy: {
          mergeIdentityMode: 'agent_profile',
          mergePolicyRevision: 0,
          defaultExecutorProfileId: 'gongshu',
        },
      });
      assert.equal(prep42.ok, true);
      if (prep42.ok) {
        assert.equal(prep42.receipt.repositoryId, REPO_NODE_ID);
        assert.equal(prep42.receipt.reviewerProfileId, 'mingjian');
      }

      const inspect42 = changeAccess.authorize({
        sessionId: hsess1,
        projectId: 'proj-abd',
        taskId: 'task-abd-42',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: REPO, number: 42 },
        action: 'inspect',
        assertCurrent: () => {},
      });
      assert.ok(inspect42);
      const facts42 = await inspect42.provider.inspect({ provider: 'github', repository: REPO, number: 42 });
      assert.equal(facts42.headSha, HEAD_SHA);
      assert.equal(facts42.independentReview, 'passed');

      // 6. Lock-screen exact unlinkSession revocation + unlock `session_id_revoked` -> fresh hsess2 recovery!
      assert.equal(
        (await decisionClient.recordDecision({
          projectId: 'proj-abd',
          taskId: 'task-abd-42',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: REPO, number: 42 },
          mergeIdentityMode: 'agent_profile',
          mergePolicyRevision: 0,
          decisionKind: 'approve_and_merge',
          expectedSnapshot: {
            baseRef: 'main',
            baseSha: BASE_SHA,
            headSha: HEAD_SHA,
            title: 'PR #42 Real A+B+D Integration',
            review: REVIEW_SUMMARY,
            impact: IMPACT_SUMMARY,
            independentReview: 'passed',
          },
        })).ok,
        true,
      );

      await worker.sendCmd({ cmd: 'set_locked', value: true });
      assert.deepEqual(
        await decisionClient.unlinkSession({ questSessionId: hsess1 }),
        { ok: true, unlinked: true },
      );

      await worker.sendCmd({ cmd: 'set_locked', value: false });
      const resurrect1 = await decisionClient.linkSession({ questSessionId: hsess1 });
      assert.equal(resurrect1.ok, false);
      if (!resurrect1.ok) assert.equal(resurrect1.code, 'session_id_revoked');

      const hsess2 = 'hsess-abd-2';
      assert.equal((await decisionClient.linkSession({ questSessionId: hsess2 })).ok, true);
      // Old decision from hsess1 is permanently dead under hsess2!
      assert.equal(
        changeAccess.authorize({
          sessionId: hsess2,
          projectId: 'proj-abd',
          taskId: 'task-abd-42',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: REPO, number: 42 },
          action: 'approve',
          mergeIdentityMode: 'agent_profile',
          mergePolicyRevision: 0,
          assertCurrent: () => {},
        }),
        undefined,
      );

      // 7. Clean happy path on PR #43: prepareTrack -> recordDecision -> human approve -> Gongshu Bot merge!
      assert.equal(
        (await decisionClient.prepareTrack({
          projectId: 'proj-abd',
          taskId: 'task-abd-43',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: REPO, number: 43 },
          projectPolicy: {
            mergeIdentityMode: 'agent_profile',
            mergePolicyRevision: 0,
            defaultExecutorProfileId: 'gongshu',
          },
        })).ok,
        true,
      );
      assert.equal(
        (await decisionClient.recordDecision({
          projectId: 'proj-abd',
          taskId: 'task-abd-43',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: REPO, number: 43 },
          mergeIdentityMode: 'agent_profile',
          mergePolicyRevision: 0,
          decisionKind: 'approve_and_merge',
          expectedSnapshot: {
            baseRef: 'main',
            baseSha: BASE_SHA,
            headSha: HEAD_SHA,
            title: 'PR #43 Real A+B+D Integration',
            review: REVIEW_SUMMARY,
            impact: IMPACT_SUMMARY,
            independentReview: 'passed',
          },
        })).ok,
        true,
      );

      const inspect43 = changeAccess.authorize({
        sessionId: hsess2,
        projectId: 'proj-abd',
        taskId: 'task-abd-43',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: REPO, number: 43 },
        action: 'inspect',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 0,
        assertCurrent: () => {},
      })!;
      const facts43 = await inspect43.provider.inspect({ provider: 'github', repository: REPO, number: 43 });

      const approve43 = changeAccess.authorize({
        sessionId: hsess2,
        projectId: 'proj-abd',
        taskId: 'task-abd-43',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: REPO, number: 43 },
        action: 'approve',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 0,
        assertCurrent: () => {},
      })!;
      await approve43.provider.approve(facts43);
      const approved43 = await inspect43.provider.inspect({ provider: 'github', repository: REPO, number: 43 });
      assert.equal(approved43.approvedBy, 'alice');

      const merge43 = changeAccess.authorize({
        sessionId: hsess2,
        projectId: 'proj-abd',
        taskId: 'task-abd-43',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: REPO, number: 43 },
        action: 'merge',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 0,
        assertCurrent: () => {},
      })!;
      await merge43.provider.merge(approved43, 'gongshu');
      const merged43 = await inspect43.provider.inspect({ provider: 'github', repository: REPO, number: 43 });
      assert.equal(merged43.merged?.by, 'quest-gongshu[bot]');

      // 8. Disconnect during merge PUT on PR #42 -> uncertain (NOT ChangeWriteRejected) + durable FileGrantJournal anti-replay across restart!
      assert.equal(
        (await decisionClient.recordDecision({
          projectId: 'proj-abd',
          taskId: 'task-abd-42',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: REPO, number: 42 },
          mergeIdentityMode: 'agent_profile',
          mergePolicyRevision: 0,
          decisionKind: 'approve_and_merge',
          expectedSnapshot: {
            baseRef: 'main',
            baseSha: BASE_SHA,
            headSha: HEAD_SHA,
            title: 'PR #42 Real A+B+D Integration',
            review: REVIEW_SUMMARY,
            impact: IMPACT_SUMMARY,
            independentReview: 'passed',
          },
        })).ok,
        true,
      );
      const approve42 = changeAccess.authorize({
        sessionId: hsess2,
        projectId: 'proj-abd',
        taskId: 'task-abd-42',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: REPO, number: 42 },
        action: 'approve',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 0,
        assertCurrent: () => {},
      })!;
      await approve42.provider.approve(facts42);
      const approved42 = await changeAccess.authorize({
        sessionId: hsess2,
        projectId: 'proj-abd',
        taskId: 'task-abd-42',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: REPO, number: 42 },
        action: 'inspect',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 0,
        assertCurrent: () => {},
      })!.provider.inspect({ provider: 'github', repository: REPO, number: 42 });

      await worker.sendCmd({ cmd: 'set_drop_merge_42', value: true });
      const merge42 = changeAccess.authorize({
        sessionId: hsess2,
        projectId: 'proj-abd',
        taskId: 'task-abd-42',
        executorProfileId: 'gongshu',
        ref: { provider: 'github', repository: REPO, number: 42 },
        action: 'merge',
        mergeIdentityMode: 'agent_profile',
        mergePolicyRevision: 0,
        assertCurrent: () => {},
      })!;
      await assert.rejects(
        () => merge42.provider.merge(approved42, 'gongshu'),
        (err: unknown) => err instanceof Error && !(err instanceof ChangeWriteRejected),
      );

      state = await worker.sendCmd({ cmd: 'get_state' });
      assert.equal((state.counters as Record<string, number>).mergePutsPr42, 1);
      assert.equal(state.hasJournalFile, true);
      assert.match(state.journalContent as string, /"state":\s*"uncertain"/);

      // Restart real standalone broker with SAME secretStoreDir -> persisted reviewer survives; old decision/grant cannot replay!
      const restarted = await worker.sendCmd({ cmd: 'restart' });
      assert.equal(restarted.ok, true);

      // Re-authenticate on auth.sock after restart so liveChangeIsolationGuard sees a live human session,
      // then verify persisted reviewer (`revision: 2`, `mingjian`) survived restart while old hsess2 merge grant CANNOT replay!
      await authAdapter.requestAuthorization('connect', {
        platform: 'linux',
        requestId: 'req-abd-2',
        sessionId: 'desktop-ui-2',
        signal: ac.signal,
      });
      await worker.sendCmd({ cmd: 'poll_auth' });

      assert.deepEqual(
        await decisionClient.getTrackReviewer({ projectId: 'proj-abd', repository: REPO }),
        { ok: true, receipt: { reviewerProfileId: 'mingjian', revision: 2 } },
      );

      assert.equal(
        changeAccess.authorize({
          sessionId: hsess2,
          projectId: 'proj-abd',
          taskId: 'task-abd-42',
          executorProfileId: 'gongshu',
          ref: { provider: 'github', repository: REPO, number: 42 },
          action: 'merge',
          mergeIdentityMode: 'agent_profile',
          mergePolicyRevision: 0,
          assertCurrent: () => {},
        }),
        undefined,
      );
      state = await worker.sendCmd({ cmd: 'get_state' });
      assert.equal((state.counters as Record<string, number>).mergePutsPr42, 1);
    } finally {
      await worker.close();
    }
  },
);
