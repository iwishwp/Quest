import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DesktopChangeTrackCoordinator,
  type TrackAuthoritativeSnapshot,
} from './change-track-coordinator.js';
import type { GitHubBotBindingRef } from './github-bot-coordinator.js';
import type { IsolatedChangeDecisionFullClient } from './isolated-change-decision-bridge.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_DIR = path.resolve(CURRENT_DIR, '../../daemon');
const WORKER_SCRIPT = path.resolve(
  DAEMON_DIR,
  'src/credential-broker/change-ipc/prepare-track-worker.fixture.ts',
);

async function startPrepareWorker(helperBinaryPath: string) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-desktop-real-d-'));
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
        QUEST_TEST_ENABLE_HUMAN_BINDING_SOURCE: '1',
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
    pending.push((msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
  });

  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line) as Record<string, unknown>;
    const cb = pending.shift();
    if (cb) cb(msg);
  });

  const ready = await nextMessage();
  assert.equal(ready.ready, true, `worker failed to start: ${stderrBuf}`);

  return {
    tempDir,
    decisionSocketPath,
    uid: ready.uid as number,
    async sendCmd(cmd: Record<string, unknown>): Promise<Record<string, unknown>> {
      const p = nextMessage();
      child.stdin.write(`${JSON.stringify(cmd)}\n`);
      return await p;
    },
    async close(): Promise<void> {
      try {
        await this.sendCmd({ cmd: 'shutdown' });
      } catch {
        // ignore
      }
      rl.close();
      child.kill('SIGTERM');
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

test('Real Track D Unix socket + Real Daemon rotation E2E: dual-PR #42 (policyConfirmed=true) & #43 (policyConfirmed=false), repeat PR #42, expectedReviewerBinding, and lock-screen rotation', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux Unix socket SO_PEERCRED test');
    return;
  }

  const peercredMod = await import(
    pathToFileURL(path.resolve(DAEMON_DIR, 'dist/credential-broker/host/linux-peercred.js')).href
  ) as {
    compileLinuxPeerCredHelperForTest: () => { ok: true; binaryPath: string } | { ok: false; reason: string };
    cleanupCachedLinuxPeerCredHelper: () => void;
  };
  const compiled = peercredMod.compileLinuxPeerCredHelperForTest();
  if (!compiled.ok) {
    t.skip(`linux-peercred-helper compile unavailable: ${compiled.reason}`);
    return;
  }

  const decisionClientMod = await import(
    pathToFileURL(path.resolve(DAEMON_DIR, 'dist/credential-broker/change-ipc/decision-client.js')).href
  ) as {
    createIsolatedChangeDecisionClient: (cfg: Record<string, unknown>) => IsolatedChangeDecisionFullClient;
  };
  const daemonServerMod = await import(
    pathToFileURL(path.resolve(DAEMON_DIR, 'dist/server.js')).href
  ) as {
    startDaemonServer: (opts: Record<string, unknown>) => Promise<{
      baseUrl: string;
      bootstrapCode: string;
      close: () => Promise<void>;
    }>;
  };
  const storeMod = await import(
    pathToFileURL(path.resolve(DAEMON_DIR, 'dist/store.js')).href
  ) as {
    QuestStore: new (opts: { dbPath: string }) => { close: () => void };
  };

  const worker = await startPrepareWorker(compiled.binaryPath);
  const daemonTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-desktop-real-daemon-'));
  const store = new storeMod.QuestStore({ dbPath: path.join(daemonTmp, 'q.sqlite') });
  const daemon = await daemonServerMod.startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    credentialsPath: path.join(daemonTmp, 'c.json'),
  });

  try {
    const ex = await fetch(`${daemon.baseUrl}/api/local-bootstrap/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: daemon.bootstrapCode, label: 'real-d-e2e' }),
    }).then((r) => r.json()) as { sessionId: string; token: string };

    let currentSessionId = ex.sessionId;
    let currentToken = ex.token;
    const firstSessionId = ex.sessionId;
    const firstToken = ex.token;

    const decisionClient = decisionClientMod.createIsolatedChangeDecisionClient({
      platform: 'linux',
      decisionSocketPath: worker.decisionSocketPath,
      brokerUid: worker.uid,
      helperBinaryPath: compiled.binaryPath,
      forbidSameUid: false,
    });
    assert.equal(decisionClient.enabled, true);

    const mingjianIdentity = (await worker.sendCmd({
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

    const mingjianBindingRef: GitHubBotBindingRef = {
      bindingId: mingjianIdentity.bindingId,
      version: 1,
      profileId: 'mingjian',
      role: 'reviewer',
      status: 'active',
      appId: mingjianIdentity.appId,
      appNodeId: mingjianIdentity.appNodeId,
      clientId: 'Iv1.mingjianPrep2',
      appSlug: 'quest-mingjian',
      appName: '明鉴',
      ownerLogin: 'org',
      ownerNodeId: 'U_org',
      installationId: mingjianIdentity.installationId,
      installationAccountLogin: 'org',
      installationAccountNodeId: 'U_org',
      repositorySelection: 'selected',
      repositories: [{ id: 4001, nodeId: 'R_4001', fullName: 'org/repo' }],
      permissions: { checks: 'write', pull_requests: 'read', contents: 'read', metadata: 'read' },
      publicKeyFingerprint: `sha256:${'a'.repeat(64)}`,
      commitIdentity: {
        name: 'quest-mingjian[bot]',
        email: '84202+quest-mingjian[bot]@users.noreply.github.com',
        botId: mingjianIdentity.botId,
        botNodeId: mingjianIdentity.botNodeId,
        botLogin: 'quest-mingjian[bot]',
      },
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:00:00.000Z',
      originalFileReminder: 'reminder',
    };

    const snapshot: TrackAuthoritativeSnapshot = {
      tasks: [
        {
          id: 'task-prep-1',
          code: 'Q-42',
          projectId: 'proj-prep',
          memberProfiles: [{ id: 'gongshu', name: '公输' }],
        },
        {
          id: 'task-prep-2',
          code: 'Q-43',
          projectId: 'proj-prep',
          memberProfiles: [{ id: 'gongshu', name: '公输' }],
        },
      ],
      projects: [
        {
          id: 'proj-prep',
          name: 'Quest',
          isGitRepo: true,
          remoteUrl: 'https://github.com/org/repo.git',
          githubMergePolicy: { mode: 'agent_profile', executorProfileId: 'gongshu' },
          githubMergePolicyRevision: 0,
        },
      ],
      assistantState: { changeApprovalEnabled: true },
    };

    let dialogCount = 0;
    const submittedPrs: string[] = [];

    const coord = new DesktopChangeTrackCoordinator({
      platform: 'linux',
      client: decisionClient,
      isManagedDaemon: () => true,
      isWindowAlive: () => true,
      getActiveSessionId: () => currentSessionId,
      verifyActiveSession: async (signal) => {
        const res = await fetch(`${daemon.baseUrl}/api/auth/grants`, {
          headers: { Authorization: `Bearer ${currentToken}` },
          signal,
        });
        return res.ok ? { valid: true, sessionId: currentSessionId } : { valid: false, revoked: true };
      },
      rotateHumanSession: async (signal) => {
        const res = await fetch(`${daemon.baseUrl}/api/auth/sessions/rotate`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${currentToken}` },
          signal,
        });
        if (!res.ok) return { valid: false };
        const data = (await res.json()) as { sessionId: string; token: string };
        currentSessionId = data.sessionId;
        currentToken = data.token;
        return { valid: true, sessionId: currentSessionId };
      },
      getBotStatus: async () => ({
        platform: 'linux',
        state: 'ready',
        reason: 'ok',
        bindings: [mingjianBindingRef],
      }),
      readAuthoritativeSnapshot: async () => snapshot,
      selectReviewerNative: async () => {
        dialogCount += 1;
        return 'mingjian';
      },
      submitDaemonTrack: async (input) => {
        submittedPrs.push(input.url);
        return { ok: true, change: { id: `chg_${submittedPrs.length}`, url: input.url } };
      },
    });

    // 1. PR #42 (first PR: real Track D returns policyConfirmed: true)
    const pr42 = await coord.prepareAndTrack({
      taskId: 'task-prep-1',
      url: 'https://github.com/org/repo/pull/42',
      executorProfileId: 'gongshu',
      clientMsgId: 'msg_real_42',
    });
    assert.equal(pr42.status, 'tracked');
    assert.equal(dialogCount, 1);

    // 2. PR #43 (second PR under SAME confirmed policy: real Track D returns policyConfirmed: false!)
    const pr43 = await coord.prepareAndTrack({
      taskId: 'task-prep-2',
      url: 'https://github.com/org/repo/pull/43',
      executorProfileId: 'gongshu',
      clientMsgId: 'msg_real_43',
    });
    assert.equal(pr43.status, 'tracked');
    assert.equal(dialogCount, 1, 'pinned reviewer reused without re-prompting');

    // 3. Repeat PR #42 (recovery: policyConfirmed: false)
    const pr42Repeat = await coord.prepareAndTrack({
      taskId: 'task-prep-1',
      url: 'https://github.com/org/repo/pull/42',
      executorProfileId: 'gongshu',
      clientMsgId: 'msg_real_42_repeat',
    });
    assert.equal(pr42Repeat.status, 'tracked');
    assert.deepEqual(submittedPrs, [
      'https://github.com/org/repo/pull/42',
      'https://github.com/org/repo/pull/43',
      'https://github.com/org/repo/pull/42',
    ]);

    // 4. Real screen lock -> real unlinkSession over decision.sock -> real Daemon POST /api/auth/sessions/rotate -> fresh hsess-*!
    await coord.handleScreenLocked();
    assert.equal(coord.getLinkedSessionId(), undefined);

    const relinked = await coord.ensureSessionLinked();
    assert.equal(relinked.ok, true);
    if (relinked.ok) {
      assert.notEqual(relinked.sessionId, firstSessionId);
      assert.equal(relinked.sessionId, currentSessionId);
    }

    // Verify old Daemon session token was genuinely revoked by POST /api/auth/sessions/rotate
    const oldTokenCheck = await fetch(`${daemon.baseUrl}/api/auth/grants`, {
      headers: { Authorization: `Bearer ${firstToken}` },
    });
    assert.equal(oldTokenCheck.status, 401);
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(daemonTmp, { recursive: true, force: true });
    await worker.close();
    peercredMod.cleanupCachedLinuxPeerCredHelper();
  }
});
