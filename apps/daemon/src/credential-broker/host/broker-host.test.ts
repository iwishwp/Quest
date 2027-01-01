import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  DeviceFlowPromptPayload,
  GitHubHttpRequest,
  GitHubHttpResponse,
} from '../github-user/index.js';
import { startIsolatedBrokerHost } from './broker-host.js';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
} from './linux-peercred.js';
import { createLinuxUnixSocketHostAdapter } from './platform-adapters.js';
import { createRestrictedGitHubAuthClient } from './restricted-client.js';

const ENTRY_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'broker-host-entry.ts',
);

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

function sendRawUnixLine(socketPath: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let data = '';
    sock.setEncoding('utf8');
    sock.once('error', reject);
    sock.on('data', (chunk: string) => {
      data += chunk;
      const idx = data.indexOf('\n');
      if (idx >= 0) {
        sock.end();
        resolve(data.slice(0, idx));
      }
    });
    sock.once('connect', () => {
      sock.write(`${line}\n`);
    });
  });
}

function createSyntheticGitHubTransport(options: {
  readonly accessToken: string;
  readonly deviceCode: string;
  readonly userCode: string;
  readonly login: string;
  readonly repository: string;
  readonly approvedRef: { approved: boolean };
  readonly onTokenPollStart?: () => Promise<void>;
  readonly onRepoCheckStart?: () => Promise<void>;
  readonly repoCheckCount?: { count: number };
}) {
  return async (req: GitHubHttpRequest): Promise<GitHubHttpResponse> => {
    const jsonResp = (status: number, body: unknown): GitHubHttpResponse => ({
      status,
      redirected: false,
      async json() {
        return body;
      },
    });

    if (req.url === 'https://github.com/login/device/code' && req.method === 'POST') {
      return jsonResp(200, {
        device_code: options.deviceCode,
        user_code: options.userCode,
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 1,
      });
    }

    if (req.url === 'https://github.com/login/oauth/access_token' && req.method === 'POST') {
      if (options.onTokenPollStart) {
        await options.onTokenPollStart();
      }
      if (!options.approvedRef.approved) {
        return jsonResp(200, { error: 'authorization_pending' });
      }
      return jsonResp(200, {
        access_token: options.accessToken,
        token_type: 'bearer',
        scope: 'repo',
        expires_in: 28_800,
      });
    }

    if (req.url === 'https://api.github.com/user' && req.method === 'GET') {
      return jsonResp(200, {
        id: 424242,
        node_id: 'U_synth_424242',
        login: options.login,
        type: 'User',
      });
    }

    if (req.url === `https://api.github.com/repos/${options.repository}` && req.method === 'GET') {
      if (options.repoCheckCount) {
        options.repoCheckCount.count += 1;
      }
      if (options.onRepoCheckStart) {
        await options.onRepoCheckStart();
      }
      return jsonResp(200, {
        id: 990011,
        node_id: 'R_synth_990011',
        full_name: options.repository,
        archived: false,
        disabled: false,
        permissions: {
          admin: false,
          maintain: true,
          push: true,
          triage: true,
          pull: true,
        },
      });
    }

    return jsonResp(404, { message: 'not_found' });
  };
}

test('standalone Linux broker host child process refuses untrusted startup, and when configured rejects same-UID client, forged identity, generic commands, and env bypass', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-broker-host-proc-'));
  chmodSync(dir, 0o700);
  const socketPath = path.join(dir, 'broker.sock');
  const secretDir = mkdtempSync(path.join(dir, 'secrets-'));
  chmodSync(secretDir, 0o700);
  const masterKeyFile = path.join(dir, 'master.key');
  writeFileSync(masterKeyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(masterKeyFile, 0o600);

  // 0. Without trust prerequisites, entrypoint MUST refuse to start (even with env bypass flags) and create no socket.
  const untrustedChild = spawn(
    process.execPath,
    ['--import', 'tsx', ENTRY_PATH, '--socket', socketPath, '--helper-bin', compiled.binaryPath],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        QUEST_BYPASS_ISOLATION: '1',
        QUEST_ALLOW_SAME_UID: 'true',
        QUEST_HUMAN_VERIFIED: 'true',
      },
    },
  );
  let untrustedStdout = '';
  untrustedChild.stdout.setEncoding('utf8');
  untrustedChild.stdout.on('data', (chunk: string) => {
    untrustedStdout += chunk;
  });
  const untrustedExit = await new Promise<number | null>((resolve) => {
    untrustedChild.once('exit', (code) => resolve(code));
  });
  assert.equal(untrustedExit, 2);
  const untrustedPayload = JSON.parse(untrustedStdout.trim()) as {
    ready?: boolean;
    reason?: string;
    blockingIssues?: string[];
  };
  assert.equal(untrustedPayload.ready, false);
  assert.equal(untrustedPayload.reason, 'untrusted_or_incomplete_prerequisites');
  assert.equal(existsSync(socketPath), false);

  // 1. Even with all flags, non-root temp helper / /tmp path chain MUST be rejected by production entrypoint (zero sockets).
  const currentUid = process.getuid!();
  const tempHelperRejected = spawn(
    process.execPath,
    [
      '--import', 'tsx', ENTRY_PATH,
      '--socket', socketPath,
      '--helper-bin', compiled.binaryPath,
      '--expected-broker-uid', String(currentUid),
      '--trusted-client-uid', String(currentUid + 1),
      '--trusted-client-exe', compiled.binaryPath,
      '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
      '--loginctl-bin', '/usr/bin/loginctl',
      '--secret-dir', secretDir,
      '--master-key-file', masterKeyFile,
      '--human-verify-backend', 'polkit',
      '--human-verify-bin', '/usr/bin/pkcheck',
      '--agents-separate-uid',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        QUEST_BYPASS_ISOLATION: '1',
        QUEST_ALLOW_SAME_UID: 'true',
        QUEST_HUMAN_VERIFIED: 'true',
      },
    },
  );
  let tempRejectedStdout = '';
  tempHelperRejected.stdout.setEncoding('utf8');
  tempHelperRejected.stdout.on('data', (chunk: string) => {
    tempRejectedStdout += chunk;
  });
  const tempRejectedExit = await new Promise<number | null>((resolve) => {
    tempHelperRejected.once('exit', (code) => resolve(code));
  });
  assert.equal(tempRejectedExit, 2);
  const tempRejectedPayload = JSON.parse(tempRejectedStdout.trim()) as {
    ready?: boolean;
    reason?: string;
    blockingIssues?: string[];
  };
  assert.equal(tempRejectedPayload.ready, false);
  assert.equal(tempRejectedPayload.reason, 'untrusted_or_incomplete_prerequisites');
  assert.equal(existsSync(socketPath), false);

  // 2. Programmatic test-only harness with simulated root-owned path-chain stats starts the real host
  //    in a child process and MUST STILL reject same-UID client, forged identity, generic commands, and env bypass.
  const harnessPath = path.join(dir, 'broker-env-bypass-harness.mjs');
  const entryUrl = pathToFileURL(ENTRY_PATH).href;
  writeFileSync(
    harnessPath,
    `
import { runBrokerHostEntry } from ${JSON.stringify(entryUrl)};
const helperBin = ${JSON.stringify(compiled.binaryPath)};
const brokerUid = ${currentUid};
const result = await runBrokerHostEntry(process.argv.slice(2), {
  serviceOptions: {
    securityDeps: {
      platform: 'linux',
      currentUid: brokerUid,
      statPath(targetPath) {
        const rootFiles = new Set([helperBin, '/usr/lib/quest/quest-desktop', '/usr/bin/loginctl', '/usr/bin/pkcheck']);
        if (rootFiles.has(targetPath)) {
          return { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100755, uid: 0 };
        }
        if (targetPath === ${JSON.stringify(secretDir)}) {
          return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040700, uid: brokerUid };
        }
        if (targetPath === ${JSON.stringify(masterKeyFile)}) {
          return { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100600, uid: brokerUid };
        }
        if (targetPath === ${JSON.stringify(dir)}) {
          return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040750, uid: brokerUid };
        }
        return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040755, uid: 0 };
      },
      isExecutable(targetPath) {
        return new Set([helperBin, '/usr/lib/quest/quest-desktop', '/usr/bin/loginctl', '/usr/bin/pkcheck']).has(targetPath);
      },
    },
  },
});
if (result.exitCode !== 0) process.exit(result.exitCode);
`,
    'utf8',
  );

  const child = spawn(
    process.execPath,
    [
      '--import', 'tsx', harnessPath,
      '--socket', socketPath,
      '--helper-bin', compiled.binaryPath,
      '--expected-broker-uid', String(currentUid),
      '--trusted-client-uid', String(currentUid + 1),
      '--trusted-client-exe', compiled.binaryPath,
      '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
      '--loginctl-bin', '/usr/bin/loginctl',
      '--secret-dir', secretDir,
      '--master-key-file', masterKeyFile,
      '--human-verify-backend', 'polkit',
      '--human-verify-bin', '/usr/bin/pkcheck',
      '--agents-separate-uid',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        QUEST_BYPASS_ISOLATION: '1',
        QUEST_ALLOW_SAME_UID: 'true',
        QUEST_HUMAN_VERIFIED: 'true',
      },
    },
  );

  const rl = createInterface({ input: child.stdout });
  const readyLine = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('broker_host_start_timeout')), 8_000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`broker_host_exited_early:${String(code)}`));
    });
    rl.once('line', (line) => {
      clearTimeout(timer);
      resolve(line);
    });
  });

  const ready = JSON.parse(readyLine) as { ready?: boolean; platform?: string; pid?: number };
  assert.equal(ready.ready, true);
  assert.equal(ready.platform, 'linux');
  assert.equal(ready.pid, child.pid);

  try {
    // 1. Restricted client MUST see isolation_unverified (pinned server UID required + same-UID rejected).
    const client = createRestrictedGitHubAuthClient({
      platform: 'linux',
      linux: {
        socketPath,
        expectServerUid: process.getuid!() + 1,
        helperBinaryPath: compiled.binaryPath,
      },
    });
    assert.deepEqual(await client.getGitHubAuthStatus(), {
      platform: 'linux',
      state: 'unavailable',
      reason: 'isolation_unverified',
      repositories: [],
    });
    assert.deepEqual(await client.requestGitHubAuthorization('connect'), {
      status: 'unavailable',
    });

    // 2. Direct ordinary same-UID raw Unix socket client MUST be rejected by broker host.
    const rawStatusResp = JSON.parse(
      await sendRawUnixLine(socketPath, JSON.stringify({ version: 1, method: 'github_auth.get_status' })),
    ) as { ok: boolean; code: string };
    assert.equal(rawStatusResp.ok, false);
    assert.equal(rawStatusResp.code, 'isolation_unverified');

    // 3. Forged identity payload MUST be rejected as invalid_request.
    const forgedResp = JSON.parse(
      await sendRawUnixLine(
        socketPath,
        JSON.stringify({
          version: 1,
          method: 'github_auth.get_status',
          uid: 999,
          trustedHost: true,
          humanVerified: true,
        }),
      ),
    ) as { ok: boolean; code: string };
    assert.equal(forgedResp.ok, false);
    assert.equal(forgedResp.code, 'invalid_request');

    // 4. Generic command / secret export IPC MUST be rejected as forbidden_method.
    const execResp = JSON.parse(
      await sendRawUnixLine(socketPath, JSON.stringify({ version: 1, method: 'exec', cmd: 'id' })),
    ) as { ok: boolean; code: string };
    assert.equal(execResp.ok, false);
    assert.equal(execResp.code, 'forbidden_method');

    const secretResp = JSON.parse(
      await sendRawUnixLine(socketPath, JSON.stringify({ version: 1, method: 'get_access_token' })),
    ) as { ok: boolean; code: string };
    assert.equal(secretResp.ok, false);
    assert.equal(secretResp.code, 'forbidden_method');
  } finally {
    rl.close();
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M1: verified isolation+human without binding returns ready/ok (no account, empty repos); missing promptChannel never reports opened', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-broker-host-m1-'));
  chmodSync(dir, 0o700);
  const socketPath = path.join(dir, 'broker.sock');

  const host = await startIsolatedBrokerHost({
    socketPath,
    helperBinaryPath: compiled.binaryPath,
    appClientId: 'Iv1.synthetic000001',
    httpTransport: createSyntheticGitHubTransport({
      accessToken: 'ghu_synthetic_token_0123456789abcdef',
      deviceCode: 'dev_synthetic_secret_code_9876543210',
      userCode: 'SYNTH-4242',
      login: 'alice-synth',
      repository: 'acme/quest-demo',
      approvedRef: { approved: false },
    }),
    // Deliberately omit promptChannel to verify connect/reauthenticate fail closed.
    resolvePeerSession: () => ({ sessionId: 'session-m1', initiatorId: 'human-m1' }),
    isSessionLive: () => true,
    evaluatePeerPolicy: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
  });

  const client = createRestrictedGitHubAuthClient({
    platform: 'linux',
    adapter: createLinuxUnixSocketHostAdapter({
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      forbidSameUid: false,
    }),
  });

  try {
    const unboundStatus = await client.getGitHubAuthStatus();
    assert.deepEqual(unboundStatus, {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      repositories: [],
    });
    assert.equal('account' in unboundStatus, false);

    assert.deepEqual(await client.requestGitHubAuthorization('connect'), { status: 'unavailable' });
    assert.deepEqual(await client.requestGitHubAuthorization('reauthenticate'), { status: 'unavailable' });
    assert.equal(host.activeFlowId(), undefined);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isolated broker host completes synthetic Device Flow over real Unix socket with status re-read and zero secret/code/path leaks', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-broker-host-synth-'));
  chmodSync(dir, 0o700);
  const socketPath = path.join(dir, 'broker.sock');

  const syntheticToken = 'ghu_synthetic_token_0123456789abcdef';
  const syntheticDeviceCode = 'dev_synthetic_secret_code_9876543210';
  const syntheticUserCode = 'SYNTH-4242';
  const approvedRef = { approved: false };
  const promptsOpened: DeviceFlowPromptPayload[] = [];
  let nowMs = 1_700_000_000_000;
  let humanVerified = false;

  const host = await startIsolatedBrokerHost({
    socketPath,
    helperBinaryPath: compiled.binaryPath,
    appClientId: 'Iv1.synthetic000001',
    httpTransport: createSyntheticGitHubTransport({
      accessToken: syntheticToken,
      deviceCode: syntheticDeviceCode,
      userCode: syntheticUserCode,
      login: 'alice-synth',
      repository: 'acme/quest-demo',
      approvedRef,
    }),
    promptChannel: {
      open(prompt) {
        promptsOpened.push(prompt);
      },
      update() {
        // Stays inside trusted host boundary
      },
    },
    clock: () => nowMs,
    resolvePeerSession: () => ({ sessionId: 'session-synth', initiatorId: 'human-synth' }),
    isSessionLive: () => true,
    evaluatePeerPolicy: ({ peerCred }) => {
      assert.ok(peerCred.pid > 0);
      assert.equal(peerCred.uid, process.getuid!());
      if (!humanVerified) {
        return { allowed: false, reason: 'human_verification_required', humanVerified: false };
      }
      return { allowed: true, reason: 'ok', humanVerified: true };
    },
  });

  const client = createRestrictedGitHubAuthClient({
    platform: 'linux',
    adapter: createLinuxUnixSocketHostAdapter({
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      forbidSameUid: false,
    }),
  });

  try {
    // 1. Before human verification -> locked / human_verification_required
    const lockedStatus = await client.getGitHubAuthStatus();
    assert.deepEqual(lockedStatus, {
      platform: 'linux',
      state: 'locked',
      reason: 'human_verification_required',
      repositories: [],
    });
    assert.deepEqual(await client.requestGitHubAuthorization('connect'), { status: 'unavailable' });

    // 2. Enable human verification -> ready/ok with no account and empty repos (allows initial connect)
    humanVerified = true;
    const preConnectStatus = await client.getGitHubAuthStatus();
    assert.deepEqual(preConnectStatus, {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      repositories: [],
    });

    // 3. Request connect -> returns ONLY { status: 'opened' }; userCode stays in protected prompt channel
    const connectResult = await client.requestGitHubAuthorization('connect');
    assert.deepEqual(connectResult, { status: 'opened' });
    assert.equal(promptsOpened.length, 1);
    assert.equal(promptsOpened[0]?.userCode, syntheticUserCode);
    const firstFlowId = host.activeFlowId();
    assert.ok(firstFlowId);

    // 4. Re-reading status immediately after `opened` still has no account (binding not completed yet)
    const pendingStatus = await client.getGitHubAuthStatus();
    assert.deepEqual(pendingStatus, {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      repositories: [],
    });

    // 5. Duplicate connect while flow is active MUST be rejected without overwriting activeFlowId
    assert.deepEqual(await client.requestGitHubAuthorization('connect'), { status: 'failed' });
    assert.equal(host.activeFlowId(), firstFlowId);

    // 6. Simulate synthetic user completing authorization and broker polling + verifying repo
    approvedRef.approved = true;
    nowMs += 6_000;
    await host.pollActiveFlowOnce();
    assert.equal(
      await host.verifyRepositoryAccess('acme/quest-demo', {
        sessionId: 'session-synth',
        initiatorId: 'human-synth',
      }),
      true,
    );

    // 7. Re-reading status from service now reports `ready` + sanitized account & repo
    const readyStatus = await client.getGitHubAuthStatus();
    assert.deepEqual(readyStatus, {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      account: 'alice-synth',
      repositories: ['acme/quest-demo'],
    });

    // 8. Reauthenticate opens new protected flow; cancel cancels it cleanly
    const reauthResult = await client.requestGitHubAuthorization('reauthenticate');
    assert.deepEqual(reauthResult, { status: 'opened' });
    assert.equal(promptsOpened.length, 2);

    const cancelResult = await client.requestGitHubAuthorization('cancel');
    assert.deepEqual(cancelResult, { status: 'cancelled' });
    assert.equal(host.activeFlowId(), undefined);

    // 9. Verify zero leakage of tokens, device codes, short codes, PEMs, or socket paths
    const observedSerialized = JSON.stringify({
      lockedStatus,
      preConnectStatus,
      connectResult,
      pendingStatus,
      readyStatus,
      reauthResult,
      cancelResult,
    });
    assert.equal(observedSerialized.includes(syntheticToken), false);
    assert.equal(observedSerialized.includes(syntheticDeviceCode), false);
    assert.equal(observedSerialized.includes(syntheticUserCode), false);
    assert.equal(observedSerialized.includes(socketPath), false);
    assert.equal(observedSerialized.includes('PRIVATE KEY'), false);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M2: live re-verification blocks mid-await poll commit on revocation, prevents cross-session read/cancel, and old poll cannot clear new flow', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-broker-host-m2-'));
  chmodSync(dir, 0o700);
  const socketPath = path.join(dir, 'broker.sock');

  const approvedRef = { approved: true };
  let nowMs = 1_700_000_000_000;
  let currentCallerSession = { sessionId: 'session-A', initiatorId: 'human-A' };
  let humanVerified = true;
  let releasePollGate: (() => void) | undefined;
  let holdNextPoll = false;

  const host = await startIsolatedBrokerHost({
    socketPath,
    helperBinaryPath: compiled.binaryPath,
    appClientId: 'Iv1.synthetic000001',
    httpTransport: createSyntheticGitHubTransport({
      accessToken: 'ghu_synthetic_token_m2_0123456789',
      deviceCode: 'dev_synthetic_secret_m2_9876543210',
      userCode: 'SYNTH-9999',
      login: 'alice-synth',
      repository: 'acme/quest-demo',
      approvedRef,
      onTokenPollStart: async () => {
        if (holdNextPoll) {
          holdNextPoll = false;
          await new Promise<void>((resolve) => {
            releasePollGate = resolve;
          });
        }
      },
    }),
    promptChannel: {
      open() {},
      update() {},
    },
    clock: () => nowMs,
    resolvePeerSession: () => currentCallerSession,
    isSessionLive: () => true,
    evaluatePeerPolicy: () =>
      humanVerified
        ? { allowed: true, reason: 'ok', humanVerified: true }
        : { allowed: false, reason: 'human_verification_required', humanVerified: false },
  });

  const client = createRestrictedGitHubAuthClient({
    platform: 'linux',
    adapter: createLinuxUnixSocketHostAdapter({
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      forbidSameUid: false,
    }),
  });

  try {
    // 1. Session A starts connect.
    assert.deepEqual(await client.requestGitHubAuthorization('connect'), { status: 'opened' });
    const flowA = host.activeFlowId();
    assert.ok(flowA);

    // 2. Session B CANNOT cancel Session A's active flow.
    currentCallerSession = { sessionId: 'session-B', initiatorId: 'human-B' };
    assert.deepEqual(await client.requestGitHubAuthorization('cancel'), { status: 'failed' });
    assert.equal(host.activeFlowId(), flowA, 'Session B must not cancel Session A flow');

    // 3. Mid-await revocation during pollActiveFlowOnce MUST discard token and commit NO binding.
    currentCallerSession = { sessionId: 'session-A', initiatorId: 'human-A' };
    nowMs += 6_000;
    holdNextPoll = true;
    const pollPromise = host.pollActiveFlowOnce();
    // Wait a tick for poll to enter transport await, then revoke human verification mid-await.
    await new Promise((r) => setTimeout(r, 20));
    humanVerified = false;
    releasePollGate?.();
    await pollPromise;

    // Re-enable human verification and confirm NO binding was committed from the revoked poll.
    humanVerified = true;
    const statusAfterRevokedPoll = await client.getGitHubAuthStatus();
    assert.deepEqual(statusAfterRevokedPoll, {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      repositories: [],
    });
    assert.equal('account' in statusAfterRevokedPoll, false);
    assert.equal(host.activeFlowId(), undefined);

    // 4. Start a fresh flow for Session A, suspend its poll, cancel + start flow B, then release old poll:
    //    old poll finishing late MUST NOT clear the newer activeFlowId!
    assert.deepEqual(await client.requestGitHubAuthorization('connect'), { status: 'opened' });
    const flowOld = host.activeFlowId();
    assert.ok(flowOld);
    nowMs += 6_000;
    holdNextPoll = true;
    const oldPollPromise = host.pollActiveFlowOnce();
    await new Promise((r) => setTimeout(r, 20));

    // Cancel old flow and start a new flow while oldPollPromise is still suspended.
    assert.deepEqual(await client.requestGitHubAuthorization('cancel'), { status: 'cancelled' });
    assert.deepEqual(await client.requestGitHubAuthorization('connect'), { status: 'opened' });
    const flowNew = host.activeFlowId();
    assert.ok(flowNew);
    assert.notEqual(flowNew, flowOld);

    // Release old suspended poll -> MUST NOT clear flowNew!
    releasePollGate?.();
    await oldPollPromise;
    assert.equal(host.activeFlowId(), flowNew, 'stale poll must not clear newer active flow');

    // 5. Complete flowNew for Session A, then verify Session B CANNOT read Session A's bound account.
    nowMs += 6_000;
    await host.pollActiveFlowOnce();
    assert.equal(await host.verifyRepositoryAccess('acme/quest-demo', { sessionId: 'session-A', initiatorId: 'human-A' }), true);

    const statusA = await client.getGitHubAuthStatus();
    assert.deepEqual(statusA, {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      account: 'alice-synth',
      repositories: ['acme/quest-demo'],
    });

    currentCallerSession = { sessionId: 'session-B', initiatorId: 'human-B' };
    const statusB = await client.getGitHubAuthStatus();
    assert.deepEqual(statusB, {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      repositories: [],
    });
    assert.equal('account' in statusB, false, 'Session B must not see Session A account');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Major: broker host refuses UID-derived sessions, enforces strict sessionId+initiatorId in verifyRepositoryAccess with zero upstream on mismatch/missing, and invalidates in-flight/post-close calls', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-broker-host-major-'));
  chmodSync(dir, 0o700);
  const noResolverSock = path.join(dir, 'no-resolver.sock');
  const mainSock = path.join(dir, 'main.sock');

  // 1. Host without resolvePeerSession or isSessionLive MUST NOT derive session from UID.
  const noResolverHost = await startIsolatedBrokerHost({
    socketPath: noResolverSock,
    helperBinaryPath: compiled.binaryPath,
    appClientId: 'Iv1.synthetic000001',
    httpTransport: createSyntheticGitHubTransport({
      accessToken: 'ghu_synthetic_token_nr_0123456789',
      deviceCode: 'dev_synthetic_secret_nr_9876543210',
      userCode: 'SYNTH-1111',
      login: 'alice-synth',
      repository: 'acme/quest-demo',
      approvedRef: { approved: true },
    }),
    promptChannel: { open() {}, update() {} },
    evaluatePeerPolicy: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
  });

  const noResolverClient = createRestrictedGitHubAuthClient({
    platform: 'linux',
    adapter: createLinuxUnixSocketHostAdapter({
      socketPath: noResolverSock,
      helperBinaryPath: compiled.binaryPath,
      forbidSameUid: false,
    }),
  });

  try {
    assert.deepEqual(await noResolverClient.getGitHubAuthStatus(), {
      platform: 'linux',
      state: 'locked',
      reason: 'human_verification_required',
      repositories: [],
    });
    assert.deepEqual(await noResolverClient.requestGitHubAuthorization('connect'), {
      status: 'unavailable',
    });
  } finally {
    await noResolverHost.close();
  }

  // 2. Host with explicit session resolver + liveness: test strict verifyRepositoryAccess & close() invalidation.
  let nowMs = 1_700_000_000_000;
  let callerSession = { sessionId: 'session-A', initiatorId: 'human-A' };
  const repoCheckCount = { count: 0 };
  let holdRepoCheck = false;
  let releaseRepoCheck: (() => void) | undefined;

  const host = await startIsolatedBrokerHost({
    socketPath: mainSock,
    helperBinaryPath: compiled.binaryPath,
    appClientId: 'Iv1.synthetic000001',
    httpTransport: createSyntheticGitHubTransport({
      accessToken: 'ghu_synthetic_token_maj_0123456789',
      deviceCode: 'dev_synthetic_secret_maj_9876543210',
      userCode: 'SYNTH-2222',
      login: 'alice-synth',
      repository: 'acme/quest-demo',
      approvedRef: { approved: true },
      repoCheckCount,
      onRepoCheckStart: async () => {
        if (holdRepoCheck) {
          holdRepoCheck = false;
          await new Promise<void>((resolve) => {
            releaseRepoCheck = resolve;
          });
        }
      },
    }),
    promptChannel: { open() {}, update() {} },
    clock: () => nowMs,
    resolvePeerSession: () => callerSession,
    isSessionLive: () => true,
    evaluatePeerPolicy: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
  });

  const client = createRestrictedGitHubAuthClient({
    platform: 'linux',
    adapter: createLinuxUnixSocketHostAdapter({
      socketPath: mainSock,
      helperBinaryPath: compiled.binaryPath,
      forbidSameUid: false,
    }),
  });

  try {
    // Bind session-A / human-A
    assert.deepEqual(await client.requestGitHubAuthorization('connect'), { status: 'opened' });
    nowMs += 6_000;
    await host.pollActiveFlowOnce();

    // Also let session-B / human-B read status so boundSessions contains both A and B
    callerSession = { sessionId: 'session-B', initiatorId: 'human-B' };
    assert.deepEqual(await client.getGitHubAuthStatus(), {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      repositories: [],
    });

    // Negative 1: mismatched initiatorId (session-A / human-B) -> false, ZERO upstream requests
    assert.equal(
      await host.verifyRepositoryAccess('acme/quest-demo', {
        sessionId: 'session-A',
        initiatorId: 'human-B',
      }),
      false,
    );
    assert.equal(repoCheckCount.count, 0);

    // Negative 2: omitted/missing session -> false, ZERO upstream requests (no fallback to first entry)
    assert.equal(
      await host.verifyRepositoryAccess(
        'acme/quest-demo',
        undefined as unknown as { sessionId: string; initiatorId: string },
      ),
      false,
    );
    assert.equal(repoCheckCount.count, 0);

    // Negative 3: unbound session-B / human-B -> false, ZERO upstream requests
    assert.equal(
      await host.verifyRepositoryAccess('acme/quest-demo', {
        sessionId: 'session-B',
        initiatorId: 'human-B',
      }),
      false,
    );
    assert.equal(repoCheckCount.count, 0);

    // Positive: exact matching session-A / human-A -> true (1 upstream request)
    assert.equal(
      await host.verifyRepositoryAccess('acme/quest-demo', {
        sessionId: 'session-A',
        initiatorId: 'human-A',
      }),
      true,
    );
    assert.equal(repoCheckCount.count, 1);

    // In-flight verifyRepositoryAccess invalidated synchronously by close() before first await
    holdRepoCheck = true;
    const inFlightVerify = host.verifyRepositoryAccess('acme/quest-demo', {
      sessionId: 'session-A',
      initiatorId: 'human-A',
    });
    await new Promise((r) => setTimeout(r, 20));
    const closePromise1 = host.close();
    const closePromise2 = host.close(); // idempotent close
    releaseRepoCheck?.();
    assert.equal(await inFlightVerify, false, 'in-flight verify must fail when close() runs');
    await Promise.all([closePromise1, closePromise2]);

    // Idempotent revokeSession after close must not throw
    host.revokeSession('session-A');
    host.revokeSession('session-A');

    // Post-close verifyRepositoryAccess with previously valid session-A / human-A -> false, ZERO upstream requests
    const countBeforePostClose = repoCheckCount.count;
    assert.equal(
      await host.verifyRepositoryAccess('acme/quest-demo', {
        sessionId: 'session-A',
        initiatorId: 'human-A',
      }),
      false,
    );
    assert.equal(repoCheckCount.count, countBeforePostClose);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restricted client factory exposes only narrow interface, fails closed on missing bridge, and leaks no raw errors', async () => {
  const defaultClient = createRestrictedGitHubAuthClient({ platform: 'linux' });
  assert.deepEqual(Object.keys(defaultClient).sort(), [
    'getGitHubAuthStatus',
    'requestGitHubAuthorization',
  ]);
  assert.equal(Object.isFrozen(defaultClient), true);
  assert.deepEqual(await defaultClient.getGitHubAuthStatus(), {
    platform: 'linux',
    state: 'unavailable',
    reason: 'service_missing',
    repositories: [],
  });
  assert.deepEqual(await defaultClient.requestGitHubAuthorization('connect'), {
    status: 'unavailable',
  });

  // Adapter throwing raw sensitive error must produce sanitized failure with zero raw text
  const throwingClient = createRestrictedGitHubAuthClient({
    platform: 'linux',
    adapter: {
      platform: 'linux',
      transportKind: 'linux-unix-peercred',
      deploymentRequirements: [],
      async getGitHubAuthStatus() {
        throw new Error('EACCES /home/user/.secret ghu_secret_1234567890abcd');
      },
      async requestGitHubAuthorization() {
        throw new Error('-----BEGIN PRIVATE KEY----- leaked');
      },
    },
  });
  assert.deepEqual(await throwingClient.getGitHubAuthStatus(), {
    platform: 'linux',
    state: 'unavailable',
    reason: 'unreachable',
    repositories: [],
  });
  assert.deepEqual(await throwingClient.requestGitHubAuthorization('connect'), {
    status: 'failed',
  });
  assert.deepEqual(
    await throwingClient.requestGitHubAuthorization('import_bot' as unknown as 'connect'),
    { status: 'failed' },
  );
});
