import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

test('B1: createFileProtectedTokenStore publishes granting writes only after persist and conservatively narrows revoking writes on failure', () => {
  const parent = makeTemp0700Dir('quest-token-store-b1-');
  const dir = path.join(parent, 'store');
  const movedDir = path.join(parent, 'store-moved');
  const keyFile = path.join(parent, 'master.key');
  const masterKey = randomBytes(32);
  writeFileSync(keyFile, `${masterKey.toString('hex')}\n`, { mode: 0o600 });
  chmodSync(keyFile, 0o600);
  // Create 0700 store directory
  const createdStoreDir = mkdtempSync(path.join(parent, 's-'));
  chmodSync(createdStoreDir, 0o700);
  renameSync(createdStoreDir, dir);

  const makeRecord = (bindingId: string, tokenSuffix: string, repos: string[] = ['acme/quest']) => ({
    bindingId,
    appClientId: 'Iv1.synthetic001',
    sessionId: 'linux-logind:1000:2',
    initiatorId: 'linux-user:1000:alice',
    humanId: 'MDQ6VXNlcjEwMDE=',
    humanLogin: 'alice-synth',
    accessToken: `synthetic-tok-${tokenSuffix}-${randomBytes(4).toString('hex')}`,
    tokenType: 'bearer' as const,
    scope: '',
    boundAt: 1_700_000_000_000,
    status: 'active' as const,
    authorizedRepositories: repos,
  });

  try {
    const store = createFileProtectedTokenStore({
      secretStoreDir: dir,
      masterKeyFile: keyFile,
    });

    // Seed initial binding while dir is present
    const initial = makeRecord('bind-1', 'v1', ['acme/quest']);
    store.put(initial);
    assert.equal(store.get('bind-1')?.bindingId, 'bind-1');

    // Temporarily move store directory away to simulate persistence failure (ENOENT)
    renameSync(dir, movedDir);

    // 1. Granting put: throws and MUST NOT become readable in memory
    assert.throws(
      () => store.put(makeRecord('bind-new', 'new')),
      /secret_store_persist_failed/,
    );
    assert.equal(store.get('bind-new'), undefined);

    // 2. Granting replace: throws and MUST keep old binding intact, not publish replacement
    assert.throws(
      () => store.replace('bind-1', makeRecord('bind-2', 'v2')),
      /secret_store_persist_failed/,
    );
    assert.equal(store.get('bind-1')?.bindingId, 'bind-1');
    assert.equal(store.get('bind-2'), undefined);

    // 3. Granting addAuthorizedRepository: throws and MUST NOT grant repo in memory
    assert.throws(
      () => store.addAuthorizedRepository('bind-1', 'acme/extra'),
      /secret_store_persist_failed/,
    );
    assert.deepEqual(store.get('bind-1')?.authorizedRepositories, ['acme/quest']);

    // 4. Revoking removeAuthorizedRepository: throws (never falsely succeeds) AND narrows in memory
    assert.throws(
      () => store.removeAuthorizedRepository('bind-1', 'acme/quest'),
      /secret_store_persist_failed/,
    );
    assert.deepEqual(store.get('bind-1')?.authorizedRepositories, []);

    // 5. Revoking markReauthRequired: throws AND conservatively marks reauth_required in memory
    assert.throws(
      () => store.markReauthRequired('bind-1', 'token_revoked'),
      /secret_store_persist_failed/,
    );
    assert.equal(store.get('bind-1')?.status, 'reauth_required');

    // 6. Revoking delete: throws (never falsely returns true) AND conservatively deletes in memory
    assert.throws(
      () => store.delete('bind-1'),
      /secret_store_persist_failed/,
    );
    assert.equal(store.get('bind-1'), undefined);

    // Restore directory: in-memory state still does not contain bind-new or bind-1;
    // normal granting/revoking operations succeed and survive reload.
    renameSync(movedDir, dir);
    assert.equal(store.get('bind-new'), undefined);
    assert.equal(store.get('bind-1'), undefined);

    const fresh = makeRecord('bind-fresh', 'fresh', ['acme/quest']);
    store.put(fresh);
    const added = store.addAuthorizedRepository('bind-fresh', 'acme/extra');
    assert.deepEqual(added?.authorizedRepositories, ['acme/quest', 'acme/extra']);
    const replaced = store.replace('bind-fresh', makeRecord('bind-rotated', 'rot', ['acme/quest']));
    assert.equal(replaced, true);
    assert.equal(store.get('bind-fresh'), undefined);
    assert.equal(store.get('bind-rotated')?.bindingId, 'bind-rotated');

    // Reload from disk confirms exact durable state
    const reloaded = createFileProtectedTokenStore({
      secretStoreDir: dir,
      masterKeyFile: keyFile,
    });
    assert.equal(reloaded.get('bind-new'), undefined);
    assert.equal(reloaded.get('bind-fresh'), undefined);
    assert.equal(reloaded.get('bind-rotated')?.bindingId, 'bind-rotated');
    assert.equal(reloaded.delete('bind-rotated'), true);
    assert.equal(
      createFileProtectedTokenStore({ secretStoreDir: dir, masterKeyFile: keyFile }).get('bind-rotated'),
      undefined,
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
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
