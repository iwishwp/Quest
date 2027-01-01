import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createCipheriv, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyGitHubAppJwt } from './jwt.js';
import {
  createTrustedPemImportFromBytes,
  createTrustedPemImportFromProtectedFile,
  importTrustedPem,
} from './pem-import.js';
import {
  createProtectedGitHubAppBindingPersistence,
  createProtectedGitHubAppBindingStore,
  createProtectedGitHubAppsCredentialService,
  loadGitHubAppsMasterKeyFromFile,
} from './protected-store.js';
import type { VerifiedAppSnapshot } from './store.js';
import {
  GitHubAppSecurityError,
  type GitHubHttpClient,
  type PlatformIsolationContext,
} from './types.js';

const TRUSTED_ISOLATION: PlatformIsolationContext = {
  platform: 'linux',
  mechanism: 'separate-os-user',
  verified: true,
};

function makeSecretDir(prefix = 'quest-m368-bot-store-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function generateRsaPem(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
}

function makeSnapshot(overrides: Partial<VerifiedAppSnapshot> = {}): VerifiedAppSnapshot {
  return {
    appId: 1001,
    appNodeId: 'APP_node_gongshu',
    clientId: 'Iv1.gongshu0001',
    appSlug: 'gongshu-bot',
    appName: 'Gongshu Bot',
    owner: { id: 10, nodeId: 'U_owner_10', login: 'acme-owner', type: 'User' },
    botId: 2001,
    botNodeId: 'BOT_node_gongshu',
    botLogin: 'gongshu-bot[bot]',
    installationId: 3001,
    installationAccount: { id: 10, nodeId: 'U_owner_10', login: 'acme-owner', type: 'User' },
    repositorySelection: 'selected',
    repositories: [
      {
        id: 4001,
        nodeId: 'R_repo_4001',
        fullName: 'acme-owner/quest',
        ownerNodeId: 'U_owner_10',
        ownerLogin: 'acme-owner',
      },
    ],
    permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    ...overrides,
  };
}

function createSyntheticAppsHttp() {
  const owner = { id: 10, node_id: 'U_owner_10', login: 'acme-owner', type: 'User' as const };
  const repo = {
    id: 4001,
    node_id: 'R_repo_4001',
    full_name: 'acme-owner/quest',
    owner,
    archived: false,
    disabled: false,
  };
  const apps = new Map<
    string,
    {
      appId: number;
      appNodeId: string;
      clientId: string;
      slug: string;
      name: string;
      botId: number;
      botNodeId: string;
      installationId: number;
      permissions: Record<string, string>;
      publicKey: ReturnType<typeof generateKeyPairSync>['publicKey'];
    }
  >();
  let tokenMintCount = 0;
  let mergeCallCount = 0;

  function registerApp(spec: {
    appId: number;
    appNodeId: string;
    clientId: string;
    slug: string;
    name: string;
    botId: number;
    botNodeId: string;
    installationId: number;
    permissions: Record<string, string>;
  }) {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const record = { ...spec, publicKey: pair.publicKey };
    apps.set(spec.clientId, record);
    apps.set(String(spec.appId), record);
    return {
      record,
      pem: pair.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString(),
      rotatePem(): string {
        const next = generateKeyPairSync('rsa', { modulusLength: 2048 });
        record.publicKey = next.publicKey;
        return next.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
      },
    };
  }

  const issuedTokens = new Map<string, { appId: number }>();

  const http: GitHubHttpClient = async (req) => {
    const url = new URL(req.url);
    const bearer = (req.headers.Authorization ?? '').replace(/^Bearer\s+/, '');

    if (bearer.startsWith('ghs_')) {
      const tokenEntry = issuedTokens.get(bearer);
      if (!tokenEntry) {
        return { status: 401, redirected: false, json: async () => ({ message: 'Bad token' }) };
      }
      if (req.method === 'PUT' && url.pathname === '/repos/acme-owner/quest/pulls/42/merge') {
        mergeCallCount += 1;
        return { status: 200, redirected: false, json: async () => ({ merged: true, sha: 'a'.repeat(40) }) };
      }
      if (req.method === 'GET' && url.pathname === '/repos/acme-owner/quest') {
        return { status: 200, redirected: false, json: async () => repo };
      }
      return { status: 404, redirected: false, json: async () => ({ message: 'Not found' }) };
    }

    let matchedApp: (typeof apps extends Map<string, infer V> ? V : never) | undefined;
    for (const candidate of new Set(apps.values())) {
      const verified = verifyGitHubAppJwt(bearer, candidate.publicKey);
      if (
        verified.valid
        && (verified.payload?.iss === candidate.clientId || verified.payload?.iss === String(candidate.appId))
      ) {
        matchedApp = candidate;
        break;
      }
    }
    if (!matchedApp) {
      return { status: 401, redirected: false, json: async () => ({ message: 'Invalid JWT' }) };
    }

    if (req.method === 'GET' && url.pathname === '/app') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: matchedApp.appId,
          node_id: matchedApp.appNodeId,
          client_id: matchedApp.clientId,
          slug: matchedApp.slug,
          name: matchedApp.name,
          owner,
          permissions: matchedApp.permissions,
        }),
      };
    }
    if (req.method === 'GET' && url.pathname === `/users/${encodeURIComponent(`${matchedApp.slug}[bot]`)}`) {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: matchedApp.botId,
          node_id: matchedApp.botNodeId,
          login: `${matchedApp.slug}[bot]`,
          type: 'Bot',
        }),
      };
    }
    if (req.method === 'GET' && url.pathname === `/app/installations/${matchedApp.installationId}`) {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: matchedApp.installationId,
          app_id: matchedApp.appId,
          app_slug: matchedApp.slug,
          account: owner,
          repository_selection: 'selected',
          permissions: matchedApp.permissions,
          suspended_at: null,
        }),
      };
    }
    if (req.method === 'POST' && url.pathname === `/app/installations/${matchedApp.installationId}/access_tokens`) {
      tokenMintCount += 1;
      const body = JSON.parse(req.body ?? '{}') as { permissions: Record<string, string> };
      const token = `ghs_synthetic_${matchedApp.appId}_${tokenMintCount}_${randomBytes(6).toString('hex')}`;
      issuedTokens.set(token, { appId: matchedApp.appId });
      return {
        status: 201,
        redirected: false,
        json: async () => ({
          token,
          expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
          permissions: body.permissions,
          repository_selection: 'selected',
          repositories: [repo],
        }),
      };
    }
    return { status: 404, redirected: false, json: async () => ({ message: 'Not found' }) };
  };

  return {
    http,
    registerApp,
    getTokenMintCount: () => tokenMintCount,
    getMergeCallCount: () => mergeCallCount,
  };
}

test('protected store persists encrypted bindings across restart without plaintext secrets or short-lived tokens', async () => {
  const dir = makeSecretDir();
  const keyDir = makeSecretDir('quest-m368-master-key-');
  try {
    const masterKeyHex = randomBytes(32).toString('hex');
    const masterKeyFile = path.join(keyDir, 'master.key');
    writeFileSync(masterKeyFile, `${masterKeyHex}\n`, { mode: 0o600 });

    const platform = createSyntheticAppsHttp();
    const gongshu = platform.registerApp({
      appId: 1001,
      appNodeId: 'APP_node_gongshu',
      clientId: 'Iv1.gongshu0001',
      slug: 'gongshu-bot',
      name: 'Gongshu Bot',
      botId: 2001,
      botNodeId: 'BOT_node_gongshu',
      installationId: 3001,
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    });
    const mingjian = platform.registerApp({
      appId: 1002,
      appNodeId: 'APP_node_mingjian',
      clientId: 'Iv1.mingjian0002',
      slug: 'mingjian-bot',
      name: 'Mingjian Bot',
      botId: 2002,
      botNodeId: 'BOT_node_mingjian',
      installationId: 3002,
      permissions: { checks: 'write', pull_requests: 'read', contents: 'read', metadata: 'read' },
    });

    const service1 = createProtectedGitHubAppsCredentialService({
      isolation: TRUSTED_ISOLATION,
      http: platform.http,
      secretStoreDir: dir,
      masterKeyFile,
    });

    const boundGongshu = await service1.importAndBind({
      profileId: 'profile-gongshu',
      role: 'executor',
      pemSource: createTrustedPemImportFromBytes(gongshu.pem, { sourceKind: 'host-file-dialog' }),
      target: {
        expectedAppId: 1001,
        installationId: 3001,
        repositories: [{ fullName: 'acme-owner/quest', id: 4001, nodeId: 'R_repo_4001' }],
      },
    });
    const boundMingjian = await service1.importAndBind({
      profileId: 'profile-mingjian',
      role: 'reviewer',
      pemSource: createTrustedPemImportFromBytes(mingjian.pem, { sourceKind: 'host-file-dialog' }),
      target: {
        expectedAppId: 1002,
        installationId: 3002,
        repositories: [{ fullName: 'acme-owner/quest', id: 4001, nodeId: 'R_repo_4001' }],
      },
    });

    // Verify encrypted store file permissions & zero plaintext secrets on disk
    const storeFile = path.join(dir, 'github-apps-bindings.enc.json');
    assert.equal(existsSync(storeFile), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(storeFile).mode & 0o777, 0o600);
    }
    const rawOnDisk = readFileSync(storeFile, 'utf8');
    assert.ok(!rawOnDisk.includes('PRIVATE KEY'));
    assert.ok(!rawOnDisk.includes('gongshu-bot'));
    assert.ok(!rawOnDisk.includes('ghs_'));
    const envelope = JSON.parse(rawOnDisk) as { version: number; alg: string; revision: number };
    assert.equal(envelope.version, 1);
    assert.equal(envelope.alg, 'aes-256-gcm');
    assert.equal(envelope.revision, 2);

    // Simulate service restart: new instance from same secretStoreDir + masterKeyFile
    const mintsBeforeRestart = platform.getTokenMintCount();
    const service2 = createProtectedGitHubAppsCredentialService({
      isolation: TRUSTED_ISOLATION,
      http: platform.http,
      secretStoreDir: dir,
      masterKeyFile,
    });

    const loadedGongshu = service2.getActiveBindingByProfile('profile-gongshu');
    const loadedMingjian = service2.getActiveBindingByProfile('profile-mingjian');
    assert.equal(loadedGongshu?.bindingId, boundGongshu.binding.bindingId);
    assert.equal(loadedGongshu?.role, 'executor');
    assert.equal(loadedMingjian?.bindingId, boundMingjian.binding.bindingId);
    assert.equal(loadedMingjian?.role, 'reviewer');

    // Executor merge works seamlessly after restart (mints a fresh short-lived token, proving tokens weren't persisted)
    const mergeTransport = service2.createExecutorMergeTransport({
      provider: 'github',
      origin: 'https://github.com',
      repository: 'acme-owner/quest',
      repositoryId: 'R_repo_4001',
      number: 42,
      baseRef: 'main',
      baseSha: 'b'.repeat(40),
      headSha: 'a'.repeat(40),
      sessionId: 'sess-1',
      taskId: 'task-1',
      bindingId: boundGongshu.binding.bindingId,
      bindingVersion: boundGongshu.binding.version,
      humanId: 'U_human_1',
      executorId: 'BOT_node_gongshu',
      executorProfileId: 'profile-gongshu',
      githubMergeMethod: 'squash',
      title: 'Fix bug',
      review: 'Looks good',
      impact: 'Low risk',
      independentReview: 'passed',
      assertSessionLive: () => {},
    });
    const mergeRes = await mergeTransport({
      url: 'https://api.github.com/repos/acme-owner/quest/pulls/42/merge',
      method: 'PUT',
      body: { sha: 'a'.repeat(40), merge_method: 'squash' },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(mergeRes.status, 200);
    assert.equal(platform.getMergeCallCount(), 1);
    assert.equal(platform.getTokenMintCount(), mintsBeforeRestart + 1);

    // Role isolation still enforced after restart: Mingjian (reviewer) cannot merge
    assert.throws(
      () =>
        service2.createExecutorMergeTransport({
          provider: 'github',
          origin: 'https://github.com',
          repository: 'acme-owner/quest',
          repositoryId: 'R_repo_4001',
          number: 42,
          baseRef: 'main',
          baseSha: 'b'.repeat(40),
          headSha: 'a'.repeat(40),
          sessionId: 'sess-1',
          taskId: 'task-1',
          bindingId: boundMingjian.binding.bindingId,
          humanId: 'U_human_1',
          executorId: 'BOT_node_mingjian',
          executorProfileId: 'profile-mingjian',
          githubMergeMethod: 'squash',
          title: 'Fix bug',
          review: 'Looks good',
          impact: 'Low risk',
          independentReview: 'passed',
          assertSessionLive: () => {},
        }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'ROLE_VIOLATION',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(keyDir, { recursive: true, force: true });
  }
});

test('protected store persists rotation and unbinding across restart and purges unbound private keys', async () => {
  const dir = makeSecretDir();
  const masterKey = randomBytes(32);
  try {
    const platform = createSyntheticAppsHttp();
    const gongshu = platform.registerApp({
      appId: 1001,
      appNodeId: 'APP_node_gongshu',
      clientId: 'Iv1.gongshu0001',
      slug: 'gongshu-bot',
      name: 'Gongshu Bot',
      botId: 2001,
      botNodeId: 'BOT_node_gongshu',
      installationId: 3001,
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    });

    const service1 = createProtectedGitHubAppsCredentialService({
      isolation: TRUSTED_ISOLATION,
      http: platform.http,
      secretStoreDir: dir,
      masterKey,
    });

    const bound = await service1.importAndBind({
      profileId: 'profile-gongshu',
      role: 'executor',
      pemSource: createTrustedPemImportFromBytes(gongshu.pem, { sourceKind: 'host-file-dialog' }),
      target: {
        expectedAppId: 1001,
        installationId: 3001,
        repositories: [{ fullName: 'acme-owner/quest', id: 4001, nodeId: 'R_repo_4001' }],
      },
    });

    // Rotate key
    const rotatedPem = gongshu.rotatePem();
    const rotated = await service1.rotateBindingKey({
      bindingId: bound.binding.bindingId,
      pemSource: createTrustedPemImportFromBytes(rotatedPem, { sourceKind: 'host-file-dialog' }),
      target: {
        expectedAppId: 1001,
        installationId: 3001,
        repositories: [{ fullName: 'acme-owner/quest', id: 4001, nodeId: 'R_repo_4001' }],
      },
      userConfirmedReplace: true,
      expectedVersion: 1,
    });
    assert.equal(rotated.binding.version, 2);
    assert.notEqual(rotated.binding.publicKeyFingerprint, bound.binding.publicKeyFingerprint);

    // Restart after rotation -> new version & fingerprint survive
    const service2 = createProtectedGitHubAppsCredentialService({
      isolation: TRUSTED_ISOLATION,
      http: platform.http,
      secretStoreDir: dir,
      masterKey,
    });
    const afterRotate = service2.getActiveBindingByProfile('profile-gongshu');
    assert.equal(afterRotate?.version, 2);
    assert.equal(afterRotate?.publicKeyFingerprint, rotated.binding.publicKeyFingerprint);

    // Unbind -> persists unbound status and removes private key material
    const unbound = service2.unbindBinding(bound.binding.bindingId, { expectedVersion: 2 });
    assert.equal(unbound.binding.status, 'unbound');
    assert.equal(unbound.binding.version, 3);

    // Restart after unbind -> still unbound, no active binding, no key material
    const service3 = createProtectedGitHubAppsCredentialService({
      isolation: TRUSTED_ISOLATION,
      http: platform.http,
      secretStoreDir: dir,
      masterKey,
    });
    assert.equal(service3.getActiveBindingByProfile('profile-gongshu'), undefined);
    assert.equal(service3.getBinding(bound.binding.bindingId)?.status, 'unbound');

    // Verify persistence layer itself stored zero privateKey for the unbound record
    const persistenceCheck = createProtectedGitHubAppBindingPersistence({
      secretStoreDir: dir,
      masterKey,
    });
    const loadedRecords = persistenceCheck.load();
    assert.equal(loadedRecords.length, 1);
    assert.equal(loadedRecords[0].metadata.status, 'unbound');
    assert.equal(loadedRecords[0].privateKey, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('protected store rolls back granting/rotating mutations on persist failure and fails closed on revoking persist failure', async () => {
  const dir = makeSecretDir();
  const masterKey = randomBytes(32);
  try {
    const invalidated: string[] = [];
    const store = createProtectedGitHubAppBindingStore({
      secretStoreDir: dir,
      masterKey,
      onInvalidate: (id) => invalidated.push(id),
    });

    const key1 = await importTrustedPem(
      createTrustedPemImportFromBytes(generateRsaPem(), { sourceKind: 'host-file-dialog' }),
    );
    const key2 = await importTrustedPem(
      createTrustedPemImportFromBytes(generateRsaPem(), { sourceKind: 'host-file-dialog' }),
    );

    const saved = store.saveBinding({
      profileId: 'profile-gongshu',
      role: 'executor',
      snapshot: makeSnapshot(),
      privateKey: key1.privateKey,
      publicKeyFingerprint: key1.publicKeyFingerprint,
      shouldRemindUserToHandleDownload: true,
    });

    // Drift directory permissions to 0755 so persistence fails closed
    chmodSync(dir, 0o755);

    // Failed rotation MUST roll back completely: version stays 1, key1 stays active, no invalidation fired
    assert.throws(
      () =>
        store.rotateKey({
          bindingId: saved.binding.bindingId,
          snapshot: makeSnapshot(),
          privateKey: key2.privateKey,
          publicKeyFingerprint: key2.publicKeyFingerprint,
          shouldRemindUserToHandleDownload: true,
          userConfirmedReplace: true,
        }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'STORE_PERSIST_FAILED',
    );
    const stillActive = store.getActiveKeyMaterial(saved.binding.bindingId);
    assert.equal(stillActive.binding.version, 1);
    assert.equal(stillActive.binding.publicKeyFingerprint, key1.publicKeyFingerprint);
    assert.deepEqual(invalidated, []);

    // Failed unbind MUST narrow in-memory state immediately AND surface STORE_PERSIST_FAILED
    assert.throws(
      () => store.unbindBinding(saved.binding.bindingId),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'STORE_PERSIST_FAILED',
    );
    assert.equal(store.getActiveBindingByProfile('profile-gongshu'), undefined);
    assert.deepEqual(invalidated, [saved.binding.bindingId]);
    assert.throws(
      () => store.getActiveKeyMaterial(saved.binding.bindingId),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'BINDING_NOT_ACTIVE',
    );
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('protected store enforces strict file/dir permissions, symlinks, ownership, corruption, and wrong master key', async () => {
  const dir = makeSecretDir();
  const outer = makeSecretDir('quest-m368-outer-');
  const masterKey = randomBytes(32);
  try {
    // 1. Overly permissive secretStoreDir (0755) rejected
    chmodSync(dir, 0o755);
    assert.throws(
      () => createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'STORE_CORRUPTED',
    );
    chmodSync(dir, 0o700);

    // 2. Symlink secretStoreDir rejected
    const symlinkDir = path.join(outer, 'link-dir');
    symlinkSync(dir, symlinkDir);
    assert.throws(
      () => createProtectedGitHubAppBindingStore({ secretStoreDir: symlinkDir, masterKey }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'STORE_CORRUPTED',
    );

    // 3. Mismatched owner UID rejected
    if (typeof process.getuid === 'function') {
      assert.throws(
        () =>
          createProtectedGitHubAppBindingStore({
            secretStoreDir: dir,
            masterKey,
            expectedOwnerUid: process.getuid!() + 1,
          }),
        (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'STORE_CORRUPTED',
      );
    }

    // 4. Master key file with 0644 rejected
    const looseKeyFile = path.join(outer, 'loose.key');
    writeFileSync(looseKeyFile, randomBytes(32), { mode: 0o644 });
    chmodSync(looseKeyFile, 0o644);
    assert.throws(
      () => loadGitHubAppsMasterKeyFromFile(looseKeyFile),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'STORE_CORRUPTED',
    );

    // Write a valid store first
    const store = createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey });
    const key1 = await importTrustedPem(
      createTrustedPemImportFromBytes(generateRsaPem(), { sourceKind: 'host-file-dialog' }),
    );
    store.saveBinding({
      profileId: 'profile-gongshu',
      role: 'executor',
      snapshot: makeSnapshot(),
      privateKey: key1.privateKey,
      publicKeyFingerprint: key1.publicKeyFingerprint,
      shouldRemindUserToHandleDownload: true,
    });

    const storePath = path.join(dir, 'github-apps-bindings.enc.json');
    const validRaw = readFileSync(storePath, 'utf8');

    // 5. Wrong master key rejected
    assert.throws(
      () => createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey: randomBytes(32) }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'STORE_CORRUPTED',
    );

    // 6. Store file with 0644 rejected
    chmodSync(storePath, 0o644);
    assert.throws(
      () => createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'STORE_CORRUPTED',
    );
    chmodSync(storePath, 0o600);

    // 7. Tampered revision (AAD mismatch) rejected
    const parsed = JSON.parse(validRaw) as Record<string, unknown>;
    writeFileSync(storePath, JSON.stringify({ ...parsed, revision: 99 }), { mode: 0o600 });
    assert.throws(
      () => createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'STORE_CORRUPTED',
    );

    // 8. Corrupted JSON rejected
    writeFileSync(storePath, '{not-valid-json', { mode: 0o600 });
    assert.throws(
      () => createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'STORE_CORRUPTED',
    );

    // 9. Validly encrypted payload containing forbidden short-lived token field rejected
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', masterKey, iv);
    cipher.setAAD(Buffer.from('quest-credential-broker:github-apps-store:v1:1', 'utf8'));
    const badPlaintext = Buffer.from(
      JSON.stringify({
        version: 1,
        revision: 1,
        records: [{ metadata: {}, installationToken: 'ghs_should_never_persist' }],
      }),
      'utf8',
    );
    const ct = Buffer.concat([cipher.update(badPlaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        alg: 'aes-256-gcm',
        revision: 1,
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        ciphertext: ct.toString('base64'),
      }),
      { mode: 0o600 },
    );
    assert.throws(
      () => createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'STORE_CORRUPTED',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outer, { recursive: true, force: true });
  }
});

test('protected store detects binding-level and store-revision version conflicts', async () => {
  const dir = makeSecretDir();
  const masterKey = randomBytes(32);
  try {
    const storeA = createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey });
    const key1 = await importTrustedPem(
      createTrustedPemImportFromBytes(generateRsaPem(), { sourceKind: 'host-file-dialog' }),
    );
    const key2 = await importTrustedPem(
      createTrustedPemImportFromBytes(generateRsaPem(), { sourceKind: 'host-file-dialog' }),
    );

    const saved = storeA.saveBinding({
      profileId: 'profile-gongshu',
      role: 'executor',
      snapshot: makeSnapshot(),
      privateKey: key1.privateKey,
      publicKeyFingerprint: key1.publicKeyFingerprint,
      shouldRemindUserToHandleDownload: true,
    });

    // Binding-level expectedVersion conflict on rotate, disable, unbind, replace
    assert.throws(
      () =>
        storeA.rotateKey({
          bindingId: saved.binding.bindingId,
          snapshot: makeSnapshot(),
          privateKey: key2.privateKey,
          publicKeyFingerprint: key2.publicKeyFingerprint,
          shouldRemindUserToHandleDownload: true,
          userConfirmedReplace: true,
          expectedVersion: 99,
        }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'VERSION_CONFLICT',
    );
    assert.throws(
      () => storeA.unbindBinding(saved.binding.bindingId, undefined, { expectedVersion: 99 }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'VERSION_CONFLICT',
    );
    assert.throws(
      () =>
        storeA.saveBinding({
          profileId: 'profile-gongshu',
          role: 'executor',
          snapshot: makeSnapshot(),
          privateKey: key2.privateKey,
          publicKeyFingerprint: key2.publicKeyFingerprint,
          shouldRemindUserToHandleDownload: true,
          userConfirmedReplace: true,
          expectedReplacedVersion: 99,
        }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'VERSION_CONFLICT',
    );

    // Concurrent store-revision conflict: storeB loads at revision 1, storeA advances to revision 2,
    // then storeB tries to write -> fails with VERSION_CONFLICT without clobbering storeA's update.
    const storeB = createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey });
    const rotatedByA = storeA.rotateKey({
      bindingId: saved.binding.bindingId,
      snapshot: makeSnapshot(),
      privateKey: key2.privateKey,
      publicKeyFingerprint: key2.publicKeyFingerprint,
      shouldRemindUserToHandleDownload: true,
      userConfirmedReplace: true,
      expectedVersion: 1,
    });
    assert.equal(rotatedByA.binding.version, 2);

    assert.throws(
      () =>
        storeB.rotateKey({
          bindingId: saved.binding.bindingId,
          snapshot: makeSnapshot(),
          privateKey: key2.privateKey,
          publicKeyFingerprint: key2.publicKeyFingerprint,
          shouldRemindUserToHandleDownload: true,
          userConfirmedReplace: true,
          expectedVersion: 1,
        }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'VERSION_CONFLICT',
    );

    // Reloading confirms storeA's revision 2 is intact
    const storeC = createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey });
    assert.equal(storeC.getActiveBindingByProfile('profile-gongshu')?.version, 2);
    assert.equal(
      storeC.getActiveBindingByProfile('profile-gongshu')?.publicKeyFingerprint,
      key2.publicKeyFingerprint,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createTrustedPemImportFromProtectedFile enforces strict 0600 mode, broker ownership, and directory confinement', async () => {
  const baseDir = makeSecretDir('quest-m368-pem-inbox-');
  const outsideDir = makeSecretDir('quest-m368-pem-outside-');
  try {
    const pem = generateRsaPem();
    const inboxFile = path.join(baseDir, 'gongshu.pem');
    writeFileSync(inboxFile, pem, { mode: 0o600 });

    // World/group readable PEM MUST be rejected (never require broadening permissions)
    chmodSync(inboxFile, 0o644);
    await assert.rejects(
      () => createTrustedPemImportFromProtectedFile(inboxFile, { allowedBaseDir: baseDir }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'UNTRUSTED_PEM_SOURCE',
    );
    chmodSync(inboxFile, 0o600);

    // File outside allowedBaseDir rejected
    const outsideFile = path.join(outsideDir, 'outside.pem');
    writeFileSync(outsideFile, pem, { mode: 0o600 });
    await assert.rejects(
      () => createTrustedPemImportFromProtectedFile(outsideFile, { allowedBaseDir: baseDir }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'UNTRUSTED_PEM_SOURCE',
    );

    // Symlink inside allowedBaseDir rejected
    const linkFile = path.join(baseDir, 'link.pem');
    symlinkSync(outsideFile, linkFile);
    await assert.rejects(
      () => createTrustedPemImportFromProtectedFile(linkFile, { allowedBaseDir: baseDir }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'UNTRUSTED_PEM_SOURCE',
    );

    // Permissive allowedBaseDir (0755) rejected
    chmodSync(baseDir, 0o755);
    await assert.rejects(
      () => createTrustedPemImportFromProtectedFile(inboxFile, { allowedBaseDir: baseDir }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'UNTRUSTED_PEM_SOURCE',
    );
    chmodSync(baseDir, 0o700);

    // deleteStagingFileAfterRead without allowedBaseDir rejected (never delete arbitrary user files)
    await assert.rejects(
      () =>
        createTrustedPemImportFromProtectedFile(inboxFile, {
          deleteStagingFileAfterRead: true,
        }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'UNTRUSTED_PEM_SOURCE',
    );

    // Valid 0600 file inside 0700 allowedBaseDir succeeds and preserves file by default
    const source = await createTrustedPemImportFromProtectedFile(inboxFile, {
      allowedBaseDir: baseDir,
    });
    const imported = await importTrustedPem(source);
    assert.equal(imported.modulusLength, 2048);
    assert.equal(existsSync(inboxFile), true);

    // With deleteStagingFileAfterRead: true inside allowedBaseDir, one-time staging copy is cleaned up
    const stagingCopy = path.join(baseDir, 'staging-copy.pem');
    writeFileSync(stagingCopy, pem, { mode: 0o600 });
    const stagingSource = await createTrustedPemImportFromProtectedFile(stagingCopy, {
      allowedBaseDir: baseDir,
      deleteStagingFileAfterRead: true,
    });
    const stagingImported = await importTrustedPem(stagingSource);
    assert.equal(stagingImported.modulusLength, 2048);
    assert.equal(existsSync(stagingCopy), false);

    // Non-directory allowedBaseDir rejected
    const subFile = path.join(outsideDir, 'not-a-dir');
    mkdirSync(path.join(outsideDir, 'sub'), { mode: 0o700 });
    writeFileSync(subFile, 'x', { mode: 0o600 });
    await assert.rejects(
      () => createTrustedPemImportFromProtectedFile(inboxFile, { allowedBaseDir: subFile }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'UNTRUSTED_PEM_SOURCE',
    );
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('B1: multi-process same-version save allows exactly one winner, conflicts all others, and restart matches winner', async () => {
  const dir = makeSecretDir('quest-m368-multiproc-');
  const masterKeyHex = randomBytes(32).toString('hex');
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const protectedStoreUrl = pathToFileURL(path.join(moduleDir, 'protected-store.ts')).href;
  const pemImportUrl = pathToFileURL(path.join(moduleDir, 'pem-import.ts')).href;
  const typesUrl = pathToFileURL(path.join(moduleDir, 'types.ts')).href;

  const workerScript = `
    import { generateKeyPairSync } from 'node:crypto';
    import { createProtectedGitHubAppBindingStore } from ${JSON.stringify(protectedStoreUrl)};
    import { createTrustedPemImportFromBytes, importTrustedPem } from ${JSON.stringify(pemImportUrl)};
    import { GitHubAppSecurityError } from ${JSON.stringify(typesUrl)};

    const workerId = Number(process.env.WORKER_ID);
    const dir = process.env.SECRET_DIR;
    const masterKey = Buffer.from(process.env.MASTER_KEY_HEX, 'hex');
    const store = createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
    const imported = await importTrustedPem(
      createTrustedPemImportFromBytes(pem, { sourceKind: 'host-file-dialog' }),
    );

    process.send({ type: 'ready', workerId });

    await new Promise((resolve) => {
      process.once('message', (msg) => {
        if (msg && msg.type === 'go') resolve();
      });
    });

    try {
      const saved = store.saveBinding({
        profileId: 'profile-worker-' + workerId,
        role: 'executor',
        snapshot: {
          appId: 5000 + workerId,
          appNodeId: 'APP_node_' + workerId,
          clientId: 'Iv1.worker000' + workerId,
          appSlug: 'worker-bot-' + workerId,
          appName: 'Worker Bot ' + workerId,
          owner: { id: 10, nodeId: 'U_owner_10', login: 'acme-owner', type: 'User' },
          botId: 6000 + workerId,
          botNodeId: 'BOT_node_' + workerId,
          botLogin: 'worker-bot-' + workerId + '[bot]',
          installationId: 7000 + workerId,
          installationAccount: { id: 10, nodeId: 'U_owner_10', login: 'acme-owner', type: 'User' },
          repositorySelection: 'selected',
          repositories: [
            {
              id: 4001,
              nodeId: 'R_repo_4001',
              fullName: 'acme-owner/quest',
              ownerNodeId: 'U_owner_10',
              ownerLogin: 'acme-owner',
            },
          ],
          permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
        },
        privateKey: imported.privateKey,
        publicKeyFingerprint: imported.publicKeyFingerprint,
        shouldRemindUserToHandleDownload: true,
      });
      process.send({
        type: 'done',
        workerId,
        outcome: 'saved',
        bindingId: saved.binding.bindingId,
        profileId: saved.binding.profileId,
      });
    } catch (err) {
      process.send({
        type: 'done',
        workerId,
        outcome: 'error',
        code: err instanceof GitHubAppSecurityError ? err.code : 'UNKNOWN',
      });
    }
  `;

  try {
    const workerCount = 4;
    const children: ReturnType<typeof spawn>[] = [];
    const readyPromises: Promise<void>[] = [];
    const donePromises: Promise<{
      workerId: number;
      outcome: 'saved' | 'error';
      bindingId?: string;
      profileId?: string;
      code?: string;
    }>[] = [];

    for (let i = 1; i <= workerCount; i += 1) {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', workerScript], {
        env: {
          ...process.env,
          WORKER_ID: String(i),
          SECRET_DIR: dir,
          MASTER_KEY_HEX: masterKeyHex,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      children.push(child);

      let resolveReady!: () => void;
      let rejectReady!: (err: Error) => void;
      readyPromises.push(
        new Promise<void>((res, rej) => {
          resolveReady = res;
          rejectReady = rej;
        }),
      );

      let resolveDone!: (value: {
        workerId: number;
        outcome: 'saved' | 'error';
        bindingId?: string;
        profileId?: string;
        code?: string;
      }) => void;
      let rejectDone!: (err: Error) => void;
      donePromises.push(
        new Promise((res, rej) => {
          resolveDone = res;
          rejectDone = rej;
        }),
      );

      let stderrText = '';
      child.stderr?.on('data', (chunk) => {
        stderrText += chunk.toString('utf8');
      });
      child.on('message', (msg: Record<string, unknown>) => {
        if (msg.type === 'ready') {
          resolveReady();
        } else if (msg.type === 'done') {
          resolveDone({
            workerId: Number(msg.workerId),
            outcome: msg.outcome as 'saved' | 'error',
            bindingId: msg.bindingId as string | undefined,
            profileId: msg.profileId as string | undefined,
            code: msg.code as string | undefined,
          });
        }
      });
      child.on('exit', (code) => {
        if (code !== 0) {
          const err = new Error(`Worker ${i} exited with code ${code}: ${stderrText}`);
          rejectReady(err);
          rejectDone(err);
        }
      });
    }

    // Synchronize all 4 OS processes at the barrier, then release simultaneously
    await Promise.all(readyPromises);
    for (const child of children) {
      child.send({ type: 'go' });
    }
    const results = await Promise.all(donePromises);

    const winners = results.filter((r) => r.outcome === 'saved');
    const conflicts = results.filter((r) => r.outcome === 'error' && r.code === 'VERSION_CONFLICT');
    assert.equal(winners.length, 1, `Expected exactly 1 winner, got ${JSON.stringify(results)}`);
    assert.equal(conflicts.length, workerCount - 1, `Expected ${workerCount - 1} conflicts, got ${JSON.stringify(results)}`);

    // Lockfile must be cleanly released after completion
    const lockPath = path.join(dir, '.github-apps-bindings.enc.json.lock');
    assert.equal(existsSync(lockPath), false);

    // Restarting a fresh store must observe the exact single winner
    const restarted = createProtectedGitHubAppBindingStore({
      secretStoreDir: dir,
      masterKey: Buffer.from(masterKeyHex, 'hex'),
    });
    const allBindings = restarted.listBindings();
    assert.equal(allBindings.length, 1);
    assert.equal(allBindings[0].bindingId, winners[0].bindingId);
    assert.equal(allBindings[0].profileId, winners[0].profileId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B1: existing lockfile fails closed conservatively without stealing, and failed save releases its own lock', async () => {
  const dir = makeSecretDir('quest-m368-lock-');
  const masterKey = randomBytes(32);
  const lockPath = path.join(dir, '.github-apps-bindings.enc.json.lock');
  try {
    const storeA = createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey });
    const storeB = createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey });
    const key1 = await importTrustedPem(
      createTrustedPemImportFromBytes(generateRsaPem(), { sourceKind: 'host-file-dialog' }),
    );
    const key2 = await importTrustedPem(
      createTrustedPemImportFromBytes(generateRsaPem(), { sourceKind: 'host-file-dialog' }),
    );

    // Simulate an active holder or unrecovered crash lockfile on disk
    const existingLockContent = JSON.stringify({ version: 1, pid: 999999, createdAt: '2020-01-01T00:00:00.000Z' });
    writeFileSync(lockPath, existingLockContent, { mode: 0o600 });

    // Store MUST fail closed with VERSION_CONFLICT and NEVER steal or delete the existing lockfile
    assert.throws(
      () =>
        storeA.saveBinding({
          profileId: 'profile-gongshu',
          role: 'executor',
          snapshot: makeSnapshot(),
          privateKey: key1.privateKey,
          publicKeyFingerprint: key1.publicKeyFingerprint,
          shouldRemindUserToHandleDownload: true,
        }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'VERSION_CONFLICT',
    );
    assert.equal(existsSync(lockPath), true);
    assert.equal(readFileSync(lockPath, 'utf8'), existingLockContent);

    // Symlink at lockPath must fail closed with STORE_PERSIST_FAILED
    unlinkSync(lockPath);
    const targetFile = path.join(dir, 'dummy.txt');
    writeFileSync(targetFile, 'x', { mode: 0o600 });
    symlinkSync(targetFile, lockPath);
    assert.throws(
      () =>
        storeA.saveBinding({
          profileId: 'profile-gongshu',
          role: 'executor',
          snapshot: makeSnapshot(),
          privateKey: key1.privateKey,
          publicKeyFingerprint: key1.publicKeyFingerprint,
          shouldRemindUserToHandleDownload: true,
        }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'STORE_PERSIST_FAILED',
    );
    unlinkSync(lockPath);
    unlinkSync(targetFile);

    // StoreA writes revision 1 cleanly and releases lock
    storeA.saveBinding({
      profileId: 'profile-gongshu',
      role: 'executor',
      snapshot: makeSnapshot(),
      privateKey: key1.privateKey,
      publicKeyFingerprint: key1.publicKeyFingerprint,
      shouldRemindUserToHandleDownload: true,
    });
    assert.equal(existsSync(lockPath), false);

    // StoreB (stale at revision 0) fails with VERSION_CONFLICT inside lock and MUST release its lock
    assert.throws(
      () =>
        storeB.saveBinding({
          profileId: 'profile-mingjian',
          role: 'reviewer',
          snapshot: makeSnapshot({
            appId: 1002,
            appNodeId: 'APP_node_mingjian',
            clientId: 'Iv1.mingjian0002',
            appSlug: 'mingjian-bot',
            botId: 2002,
            botNodeId: 'BOT_node_mingjian',
            botLogin: 'mingjian-bot[bot]',
            permissions: { checks: 'write', pull_requests: 'read', metadata: 'read' },
          }),
          privateKey: key2.privateKey,
          publicKeyFingerprint: key2.publicKeyFingerprint,
          shouldRemindUserToHandleDownload: true,
        }),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'VERSION_CONFLICT',
    );
    assert.equal(existsSync(lockPath), false);

    // Subsequent fresh store can still write cleanly because failed save released its lock
    const storeC = createProtectedGitHubAppBindingStore({ secretStoreDir: dir, masterKey });
    const savedMingjian = storeC.saveBinding({
      profileId: 'profile-mingjian',
      role: 'reviewer',
      snapshot: makeSnapshot({
        appId: 1002,
        appNodeId: 'APP_node_mingjian',
        clientId: 'Iv1.mingjian0002',
        appSlug: 'mingjian-bot',
        botId: 2002,
        botNodeId: 'BOT_node_mingjian',
        botLogin: 'mingjian-bot[bot]',
        permissions: { checks: 'write', pull_requests: 'read', metadata: 'read' },
      }),
      privateKey: key2.privateKey,
      publicKeyFingerprint: key2.publicKeyFingerprint,
      shouldRemindUserToHandleDownload: true,
    });
    assert.equal(savedMingjian.binding.role, 'reviewer');
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
