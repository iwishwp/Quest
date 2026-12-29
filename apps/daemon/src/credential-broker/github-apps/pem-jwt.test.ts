import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTrustedPemImportFromBytes,
  createTrustedPemImportFromHostSelectedFile,
  importTrustedPem,
} from './pem-import.js';
import { signGitHubAppJwt, verifyGitHubAppJwt } from './jwt.js';
import { GitHubAppBindingStore, type VerifiedAppSnapshot } from './store.js';
import { GitHubAppSecurityError } from './types.js';

function createSyntheticRsaPem(modulusLength = 2048): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength });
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

test('PEM import rejects arbitrary paths, plain objects, symlinks, and weak keys; preserves original file', async () => {
  // Raw path string or forged plain object must be rejected
  await assert.rejects(
    () => importTrustedPem('/tmp/some-key.pem'),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'UNTRUSTED_PEM_SOURCE',
  );
  await assert.rejects(
    () =>
      importTrustedPem({
        sourceKind: 'host-file-dialog',
        readBytes: async () => Buffer.from(createSyntheticRsaPem()),
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'UNTRUSTED_PEM_SOURCE',
  );

  // Weak 1024-bit RSA key must be rejected
  const weakPem = createSyntheticRsaPem(1024);
  const weakSource = createTrustedPemImportFromBytes(weakPem, { sourceKind: 'host-file-dialog' });
  await assert.rejects(
    () => importTrustedPem(weakSource),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'INVALID_PEM',
  );

  // Host-selected file: symlink rejected; regular file imported without deleting original
  const dir = await mkdtemp(join(tmpdir(), 'quest-m366-pem-'));
  try {
    const pemPath = join(dir, 'synthetic-app.pem');
    const linkPath = join(dir, 'link.pem');
    const pem = createSyntheticRsaPem(2048);
    await writeFile(pemPath, pem, 'utf8');
    await symlink(pemPath, linkPath);

    await assert.rejects(
      () => createTrustedPemImportFromHostSelectedFile(linkPath),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'UNTRUSTED_PEM_SOURCE',
    );

    const trustedSource = await createTrustedPemImportFromHostSelectedFile(pemPath);
    const imported = await importTrustedPem(trustedSource);
    assert.equal(imported.modulusLength, 2048);
    assert.ok(imported.publicKeyFingerprint.startsWith('sha256:'));
    assert.equal(imported.shouldRemindUserToHandleDownload, true);

    // One-time import source cannot be replayed
    await assert.rejects(
      () => importTrustedPem(trustedSource),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'UNTRUSTED_PEM_SOURCE',
    );

    // Original file on disk must NOT be deleted or modified
    const afterContent = await readFile(pemPath, 'utf8');
    assert.equal(afterContent, pem);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('RS256 JWT signer produces valid short-lived GitHub App JWT with <= 10 min window', async () => {
  const source = createTrustedPemImportFromBytes(createSyntheticRsaPem(), {
    sourceKind: 'host-file-dialog',
  });
  const imported = await importTrustedPem(source);
  const nowMs = Date.UTC(2026, 11, 29, 8, 0, 0);
  const jwt = signGitHubAppJwt({
    issuer: 'Iv1.gongshu0001',
    privateKey: imported.privateKey,
    nowMs,
    ttlSeconds: 9999, // must clamp to 540s so exp - iat <= 600s
  });

  const verified = verifyGitHubAppJwt(jwt, imported.publicKey);
  assert.equal(verified.valid, true);
  assert.equal(verified.payload?.iss, 'Iv1.gongshu0001');
  assert.equal(verified.payload?.iat, Math.floor(nowMs / 1000) - 60);
  assert.equal(verified.payload?.exp, Math.floor(nowMs / 1000) + 540);
  assert.ok((verified.payload!.exp - verified.payload!.iat) <= 600);
});

test('store enforces 1:1 profile binding, confirmation on replace/rotate, invalidation, and no secret serialization', async () => {
  const invalidated: string[] = [];
  const store = new GitHubAppBindingStore({
    onInvalidate: (id) => invalidated.push(id),
  });

  const key1 = await importTrustedPem(
    createTrustedPemImportFromBytes(createSyntheticRsaPem(), { sourceKind: 'host-file-dialog' }),
  );
  const key2 = await importTrustedPem(
    createTrustedPemImportFromBytes(createSyntheticRsaPem(), { sourceKind: 'host-file-dialog' }),
  );

  const first = store.saveBinding({
    profileId: 'profile-gongshu',
    role: 'executor',
    snapshot: makeSnapshot(),
    privateKey: key1.privateKey,
    publicKeyFingerprint: key1.publicKeyFingerprint,
    shouldRemindUserToHandleDownload: true,
  });

  // Serialized public binding must never contain PEM or private key fields
  const serialized = JSON.stringify(first.binding);
  assert.ok(!serialized.includes('PRIVATE KEY'));
  assert.equal(first.binding.originalFileHandling.originalDeleted, false);

  // Binding same App to another profile (e.g. Mingjian) must fail
  assert.throws(
    () =>
      store.saveBinding({
        profileId: 'profile-mingjian',
        role: 'reviewer',
        snapshot: makeSnapshot(),
        privateKey: key2.privateKey,
        publicKeyFingerprint: key2.publicKeyFingerprint,
        shouldRemindUserToHandleDownload: true,
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'PROFILE_CONFLICT',
  );

  // Replacing existing profile binding without user confirmation must fail
  assert.throws(
    () =>
      store.saveBinding({
        profileId: 'profile-gongshu',
        role: 'executor',
        snapshot: makeSnapshot(),
        privateKey: key2.privateKey,
        publicKeyFingerprint: key2.publicKeyFingerprint,
        shouldRemindUserToHandleDownload: true,
        userConfirmedReplace: false,
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'CONFIRMATION_REQUIRED',
  );

  // Rotating without confirmation fails
  assert.throws(
    () =>
      store.rotateKey({
        bindingId: first.binding.bindingId,
        snapshot: makeSnapshot(),
        privateKey: key2.privateKey,
        publicKeyFingerprint: key2.publicKeyFingerprint,
        shouldRemindUserToHandleDownload: true,
        userConfirmedReplace: false,
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'CONFIRMATION_REQUIRED',
  );

  // Rotating with mismatched appId fails
  assert.throws(
    () =>
      store.rotateKey({
        bindingId: first.binding.bindingId,
        snapshot: makeSnapshot({ appId: 9999 }),
        privateKey: key2.privateKey,
        publicKeyFingerprint: key2.publicKeyFingerprint,
        shouldRemindUserToHandleDownload: true,
        userConfirmedReplace: true,
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'IDENTITY_MISMATCH',
  );

  // Rotating with confirmation succeeds and invalidates old tokens
  const rotated = store.rotateKey({
    bindingId: first.binding.bindingId,
    snapshot: makeSnapshot(),
    privateKey: key2.privateKey,
    publicKeyFingerprint: key2.publicKeyFingerprint,
    shouldRemindUserToHandleDownload: true,
    userConfirmedReplace: true,
  });
  assert.equal(rotated.binding.version, 2);
  assert.equal(rotated.previousPublicKeyFingerprint, key1.publicKeyFingerprint);
  assert.equal(rotated.binding.publicKeyFingerprint, key2.publicKeyFingerprint);
  assert.deepEqual(invalidated, [first.binding.bindingId]);

  // Unbinding clears active key material and invalidates again
  const unbound = store.unbindBinding(first.binding.bindingId);
  assert.equal(unbound.binding.status, 'unbound');
  assert.equal(store.getActiveBindingByProfile('profile-gongshu'), undefined);
  assert.throws(
    () => store.getActiveKeyMaterial(first.binding.bindingId),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'BINDING_NOT_ACTIVE',
  );
  assert.deepEqual(invalidated, [first.binding.bindingId, first.binding.bindingId]);
});
