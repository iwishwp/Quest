import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createControlledGitHubDeviceTransport,
  isAllowedGitHubDeviceFlowRequest,
} from './github-device-transport.js';
import { createStdinHelperProtectedPromptChannel } from './protected-prompt.js';
import {
  createFileProtectedTokenStore,
  loadProtectedMasterKeyFromFile,
} from './protected-token-store.js';

function makeTemp0700Dir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

test('createFileProtectedTokenStore encrypts tokens at rest with AES-256-GCM, survives restart, and rejects permissive dirs/symlinks/tampering', () => {
  const dir = makeTemp0700Dir('quest-token-store-');
  const keyFile = path.join(dir, 'master.key');
  const keyHex = randomBytes(32).toString('hex');
  writeFileSync(keyFile, `${keyHex}\n`, { mode: 0o600 });
  chmodSync(keyFile, 0o600);

  try {
    const loadedKey = loadProtectedMasterKeyFromFile(keyFile);
    assert.equal(loadedKey.length, 32);

    const store1 = createFileProtectedTokenStore({
      secretStoreDir: dir,
      masterKeyFile: keyFile,
    });

    const fakeAccessToken = 'ghu_synthetic_test_token_never_on_disk_123456';
    const fakeRefreshToken = 'ghr_synthetic_refresh_token_never_on_disk_987654';
    store1.put({
      bindingId: 'bind-1',
      appClientId: 'Iv1.synthetic001',
      sessionId: 'linux-logind:1000:2',
      initiatorId: 'linux-user:1000:alice',
      humanId: 'MDQ6VXNlcjEwMDE=',
      humanLogin: 'alice-synth',
      accessToken: fakeAccessToken,
      tokenType: 'bearer',
      scope: '',
      refreshToken: fakeRefreshToken,
      boundAt: 1_700_000_000_000,
      status: 'active',
      authorizedRepositories: ['acme/quest'],
    });

    // Verify ciphertext file contains zero plaintext tokens
    const rawOnDisk = readFileSync(path.join(dir, 'github-user-tokens.enc.json'), 'utf8');
    assert.ok(!rawOnDisk.includes(fakeAccessToken));
    assert.ok(!rawOnDisk.includes(fakeRefreshToken));
    assert.ok(!rawOnDisk.includes('alice-synth'));

    // Reload from disk (simulating broker restart)
    const store2 = createFileProtectedTokenStore({
      secretStoreDir: dir,
      masterKeyFile: keyFile,
    });
    const reloaded = store2.get('bind-1');
    assert.equal(reloaded?.humanLogin, 'alice-synth');
    assert.equal(reloaded?.accessToken, fakeAccessToken);
    assert.deepEqual(reloaded?.authorizedRepositories, ['acme/quest']);

    // Tampering with ciphertext fails decryption cleanly
    const parsed = JSON.parse(rawOnDisk) as { ciphertext: string };
    parsed.ciphertext = Buffer.from('tampered-data').toString('base64');
    writeFileSync(path.join(dir, 'github-user-tokens.enc.json'), JSON.stringify(parsed), { mode: 0o600 });
    assert.throws(
      () => createFileProtectedTokenStore({ secretStoreDir: dir, masterKeyFile: keyFile }),
      /secret_store_decryption_failed/,
    );

    // Permissive directory (0755) is rejected
    chmodSync(dir, 0o755);
    assert.throws(
      () => createFileProtectedTokenStore({ secretStoreDir: dir, masterKey: randomBytes(32) }),
      /secret_store_permissions_too_permissive/,
    );
    chmodSync(dir, 0o700);

    // Symlinked directory is rejected
    const linkPath = path.join(dir, 'symlink-dir');
    symlinkSync(dir, linkPath);
    assert.throws(
      () => createFileProtectedTokenStore({ secretStoreDir: linkPath, masterKey: randomBytes(32) }),
      /secret_store_symlink_forbidden/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createStdinHelperProtectedPromptChannel delivers userCode via stdin only, validates verificationUri, and rejects untrusted binary', async () => {
  const frames: string[] = [];
  const channel = createStdinHelperProtectedPromptChannel({
    binaryPath: '/usr/lib/quest/quest-protected-prompt',
    deliverFrame: async (frame) => {
      frames.push(frame);
    },
  });

  await channel.open({
    flowId: 'flow-1',
    sessionId: 'linux-logind:1000:2',
    initiatorId: 'linux-user:1000:alice',
    userCode: 'ABCD-1234',
    verificationUri: 'https://github.com/login/device',
    expiresAt: Date.now() + 600_000,
    intervalSeconds: 5,
    purpose: 'bind',
  });

  assert.equal(frames.length, 1);
  const openFrame = JSON.parse(frames[0]!) as Record<string, unknown>;
  assert.equal(openFrame.type, 'open');
  assert.equal(openFrame.userCode, 'ABCD-1234');
  assert.equal(openFrame.verificationUri, 'https://github.com/login/device');

  // Rejects non-GitHub verification URI
  await assert.rejects(
    async () => {
      await channel.open({
        flowId: 'flow-2',
        sessionId: 'linux-logind:1000:2',
        initiatorId: 'linux-user:1000:alice',
        userCode: 'ABCD-1234',
        verificationUri: 'https://evil.example/login/device',
        expiresAt: Date.now() + 600_000,
        intervalSeconds: 5,
        purpose: 'bind',
      });
    },
  );

  // Real binary check fails closed when binary does not exist
  const realChannel = createStdinHelperProtectedPromptChannel({
    binaryPath: '/nonexistent/quest-protected-prompt',
  });
  await assert.rejects(
    async () => {
      await realChannel.open({
        flowId: 'flow-3',
        sessionId: 'linux-logind:1000:2',
        initiatorId: 'linux-user:1000:alice',
        userCode: 'ABCD-1234',
        verificationUri: 'https://github.com/login/device',
        expiresAt: Date.now() + 600_000,
        intervalSeconds: 5,
        purpose: 'bind',
      });
    },
    /protected_prompt_binary_untrusted/,
  );
});

test('createControlledGitHubDeviceTransport fails closed by default, enforces strict endpoint allowlist, and works with offline synthetic fetch', async () => {
  // Disabled by default
  const disabled = createControlledGitHubDeviceTransport({ enabled: false, appClientId: 'Iv1.validclient' });
  await assert.rejects(
    () => disabled({
      url: 'https://github.com/login/device/code',
      method: 'POST',
      headers: {},
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
      body: 'client_id=Iv1.validclient',
    }),
    /真实 GitHub Device Flow 受控传输未启用/,
  );

  // Placeholder client ID also stays disabled
  const placeholder = createControlledGitHubDeviceTransport({
    enabled: true,
    appClientId: 'quest-unconfigured-client',
  });
  await assert.rejects(
    () => placeholder({
      url: 'https://github.com/login/device/code',
      method: 'POST',
      headers: {},
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
    }),
    /真实 GitHub Device Flow 受控传输未启用/,
  );

  // Allowlist checks
  assert.equal(isAllowedGitHubDeviceFlowRequest('POST', 'https://github.com/login/device/code'), true);
  assert.equal(isAllowedGitHubDeviceFlowRequest('POST', 'https://github.com/login/oauth/access_token'), true);
  assert.equal(isAllowedGitHubDeviceFlowRequest('GET', 'https://api.github.com/user'), true);
  assert.equal(isAllowedGitHubDeviceFlowRequest('GET', 'https://api.github.com/repos/acme/quest'), true);
  assert.equal(isAllowedGitHubDeviceFlowRequest('GET', 'https://api.github.com/repos/acme/quest/pulls'), false);
  assert.equal(isAllowedGitHubDeviceFlowRequest('POST', 'https://api.github.com/graphql'), false);
  assert.equal(isAllowedGitHubDeviceFlowRequest('GET', 'https://api.github.com/user?foo=bar'), false);
  assert.equal(isAllowedGitHubDeviceFlowRequest('GET', 'https://evil.example/user'), false);

  // Enabled with offline synthetic fetch
  const enabled = createControlledGitHubDeviceTransport({
    enabled: true,
    appClientId: 'Iv1.synthetic001',
    fetchImpl: async (url) => ({
      status: 200,
      redirected: false,
      async text() {
        if (url === 'https://api.github.com/user') {
          return JSON.stringify({ node_id: 'MDQ6VXNlcjEwMDE=', login: 'alice-synth', type: 'User' });
        }
        return JSON.stringify({ device_code: 'dc-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
      },
    }),
  });

  const okRes = await enabled({
    url: 'https://api.github.com/user',
    method: 'GET',
    headers: { Accept: 'application/vnd.github+json' },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(1000),
  });
  assert.equal(okRes.status, 200);
  const body = (await okRes.json()) as { login: string };
  assert.equal(body.login, 'alice-synth');

  // Non-allowlisted endpoint rejected even when enabled
  await assert.rejects(
    () => enabled({
      url: 'https://api.github.com/repos/acme/quest/pulls/1/merge',
      method: 'POST',
      headers: {},
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
    }),
    /非白名单端点/,
  );
});
