import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  DeviceFlowPromptPayload,
  GitHubHttpRequest,
  GitHubHttpResponse,
} from '../github-user/index.js';
import { startIsolatedBrokerHost } from './broker-host.js';
import {
  cleanupCachedLinuxPeerCredHelper,
  ensureLinuxPeerCredHelperBinary,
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

test('standalone Linux broker host child process rejects same-UID client, forged identity, generic commands, and env bypass', { skip: process.platform !== 'linux' }, async () => {
  const compiled = ensureLinuxPeerCredHelperBinary();
  assert.equal(compiled.ok, true);

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-broker-host-proc-'));
  const socketPath = path.join(dir, 'broker.sock');

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', ENTRY_PATH, '--socket', socketPath, '--helper-bin', compiled.binaryPath],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        // Deliberately pass fake bypass env vars to verify they are completely ignored.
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
    // 1. Restricted client MUST see isolation_unverified (same-UID client rejected by kernel SO_PEERCRED).
    const client = createRestrictedGitHubAuthClient({
      platform: 'linux',
      linux: {
        socketPath,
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

test('isolated broker host completes synthetic Device Flow over real Unix socket with status re-read and zero secret/code/path leaks', { skip: process.platform !== 'linux' }, async () => {
  const compiled = ensureLinuxPeerCredHelperBinary();
  assert.equal(compiled.ok, true);

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-broker-host-synth-'));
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
    // Programmatic test-only policy for unprivileged dev/CI where creating a second Linux UID is forbidden.
    evaluatePeerPolicy: ({ peerCred }) => {
      assert.ok(peerCred.pid > 0);
      assert.equal(peerCred.uid, process.getuid!());
      if (!humanVerified) {
        return { allowed: false, reason: 'human_verification_required', humanVerified: false };
      }
      return { allowed: true, reason: 'ok', humanVerified: true };
    },
  });

  // Test-only adapter with forbidSameUid: false so the real Unix socket + SO_PEERCRED
  // round-trip can exercise the synthetic Device Flow under a single unprivileged user.
  const testAdapter = createLinuxUnixSocketHostAdapter({
    socketPath,
    helperBinaryPath: compiled.binaryPath,
    forbidSameUid: false,
  });
  const client = createRestrictedGitHubAuthClient({
    platform: 'linux',
    adapter: testAdapter,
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

    // 2. Enable human verification; still locked until Device Flow finishes
    humanVerified = true;
    const preConnectStatus = await client.getGitHubAuthStatus();
    assert.deepEqual(preConnectStatus, {
      platform: 'linux',
      state: 'locked',
      reason: 'human_verification_required',
      repositories: [],
    });

    // 3. Request connect -> returns ONLY { status: 'opened' }; userCode stays in protected prompt channel
    const connectResult = await client.requestGitHubAuthorization('connect');
    assert.deepEqual(connectResult, { status: 'opened' });
    assert.equal(promptsOpened.length, 1);
    assert.equal(promptsOpened[0]?.userCode, syntheticUserCode);

    // 4. Re-reading status immediately after `opened` MUST still be `locked` (not `ready`)
    const pendingStatus = await client.getGitHubAuthStatus();
    assert.deepEqual(pendingStatus, {
      platform: 'linux',
      state: 'locked',
      reason: 'human_verification_required',
      repositories: [],
    });

    // 5. Simulate synthetic user completing authorization and broker polling + verifying repo
    approvedRef.approved = true;
    nowMs += 6_000;
    await host.pollActiveFlowOnce();
    assert.equal(await host.verifyRepositoryAccess('acme/quest-demo'), true);

    // 6. Re-reading status from service now reports `ready` + sanitized account & repo
    const readyStatus = await client.getGitHubAuthStatus();
    assert.deepEqual(readyStatus, {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      account: 'alice-synth',
      repositories: ['acme/quest-demo'],
    });

    // 7. Reauthenticate opens new protected flow; cancel cancels it cleanly
    const reauthResult = await client.requestGitHubAuthorization('reauthenticate');
    assert.deepEqual(reauthResult, { status: 'opened' });
    assert.equal(promptsOpened.length, 2);

    const cancelResult = await client.requestGitHubAuthorization('cancel');
    assert.deepEqual(cancelResult, { status: 'cancelled' });
    assert.equal(host.activeFlowId(), undefined);

    // 8. Verify zero leakage of tokens, device codes, short codes, PEMs, or socket paths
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
