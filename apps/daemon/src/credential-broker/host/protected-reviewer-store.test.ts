import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { PlatformIsolationContext, PublicGitHubAppBinding } from '../github-apps/index.js';
import {
  createProtectedProjectReviewerStore,
  normalizeExactRepository,
  ProtectedReviewerStoreError,
  type TrustedReviewerAppsServiceSeam,
} from './protected-reviewer-store.js';

function makeTemp0700Dir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

const VERIFIED_ISOLATION: PlatformIsolationContext = Object.freeze({
  platform: process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux',
  mechanism: 'broker-process-verified',
  verified: true,
  detail: 'protected-reviewer-store-test',
});

function makeBinding(overrides: Partial<PublicGitHubAppBinding> & {
  readonly profileId: string;
  readonly role: 'executor' | 'reviewer';
}): PublicGitHubAppBinding {
  const appId = overrides.appId ?? (overrides.role === 'reviewer' ? 8001 : 7001);
  const slug = overrides.appSlug ?? `${overrides.profileId}-ai`;
  const permissions: PublicGitHubAppBinding['permissions'] = overrides.role === 'reviewer'
    ? { checks: 'write', pull_requests: 'read', contents: 'read', metadata: 'read' }
    : { contents: 'write', pull_requests: 'write', metadata: 'read' };
  return Object.freeze({
    bindingId: overrides.bindingId ?? `bind-${overrides.profileId}`,
    version: overrides.version ?? 1,
    profileId: overrides.profileId,
    role: overrides.role,
    status: overrides.status ?? 'active',
    appId,
    appNodeId: overrides.appNodeId ?? `APP_node_${appId}`,
    clientId: overrides.clientId ?? `Iv1.${appId}`,
    appSlug: slug,
    appName: overrides.appName ?? `${slug} App`,
    owner: { id: 101, nodeId: 'U_owner_101', login: 'alice', type: 'User' as const },
    botId: overrides.botId ?? appId + 1000,
    botNodeId: overrides.botNodeId ?? `BOT_node_${appId}`,
    botLogin: overrides.botLogin ?? `${slug}[bot]`,
    installationId: overrides.installationId ?? 88001,
    installationAccount: { id: 101, nodeId: 'U_owner_101', login: 'alice', type: 'User' as const },
    repositorySelection: 'selected',
    repositories: overrides.repositories ?? [
      { id: 5001, nodeId: 'R_repo_5001', fullName: 'alice/quest', ownerNodeId: 'U_owner_101', ownerLogin: 'alice' },
    ],
    permissions,
    publicKeyFingerprint: `sha256:${'a'.repeat(64)}`,
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    originalFileHandling: {
      originalDeleted: false as const,
      shouldRemindUserToHandleDownload: true,
      gitHubRevocationNote: 'note',
    },
  });
}

function makeAppsSeam(initialBindings: PublicGitHubAppBinding[]): {
  readonly seam: TrustedReviewerAppsServiceSeam;
  setBindings(next: PublicGitHubAppBinding[]): void;
} {
  let bindings = [...initialBindings];
  return {
    seam: {
      getActiveBindingByProfile(profileId: string) {
        return bindings.find((b) => b.profileId === profileId && b.status === 'active');
      },
      listBindings() {
        return Object.freeze([...bindings]);
      },
    },
    setBindings(next: PublicGitHubAppBinding[]) {
      bindings = [...next];
    },
  };
}

test('createProtectedProjectReviewerStore stays fail-closed disabled when required dependencies or isolation are missing', async () => {
  const dir = makeTemp0700Dir('quest-reviewer-disabled-');
  const key = randomBytes(32);
  const { seam } = makeAppsSeam([]);

  try {
    const cases = [
      createProtectedProjectReviewerStore({}),
      createProtectedProjectReviewerStore({ isolation: VERIFIED_ISOLATION, appsService: seam, secretStoreDir: dir }),
      createProtectedProjectReviewerStore({ isolation: VERIFIED_ISOLATION, secretStoreDir: dir, masterKey: key }),
      createProtectedProjectReviewerStore({
        isolation: { platform: 'linux', mechanism: 'same-user-file-permissions', verified: false },
        appsService: seam,
        secretStoreDir: dir,
        masterKey: key,
      }),
    ];

    for (const store of cases) {
      assert.equal(store.enabled, false);
      assert.throws(
        () => store.getProjectReviewer({ projectId: 'proj-1', repository: 'alice/quest' }),
        (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'STORE_DISABLED',
      );
      await assert.rejects(
        () =>
          store.setProjectReviewer({
            projectId: 'proj-1',
            repository: 'alice/quest',
            reviewerProfileId: 'mingjian',
            expectedRevision: 0,
            assertBeforeCommit: () => {},
          }),
        (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'STORE_DISABLED',
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('protected reviewer store validates exact repo normalization, trusted reviewer binding, independence, pre-commit recheck, and never auto-switches', async () => {
  const dir = makeTemp0700Dir('quest-reviewer-verify-');
  const keyFile = path.join(dir, 'master.key');
  writeFileSync(keyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o400 });
  chmodSync(keyFile, 0o400); // systemd LoadCredential read-only 0400 compatibility

  const gongshu = makeBinding({ profileId: 'gongshu', role: 'executor', appId: 7001 });
  const mingjian = makeBinding({ profileId: 'mingjian', role: 'reviewer', appId: 8001 });
  const mingjian2 = makeBinding({ profileId: 'mingjian-2', role: 'reviewer', appId: 8002 });
  const sharedAppReviewer = makeBinding({
    profileId: 'spoof-reviewer',
    role: 'reviewer',
    appId: 7001, // collides with gongshu executor!
    appNodeId: 'APP_node_7001',
    botNodeId: 'BOT_node_7001',
  });
  const otherRepoReviewer = makeBinding({
    profileId: 'other-repo-reviewer',
    role: 'reviewer',
    appId: 8003,
    repositories: [
      { id: 5002, nodeId: 'R_repo_5002', fullName: 'alice/other-repo', ownerNodeId: 'U_owner_101', ownerLogin: 'alice' },
    ],
  });

  const apps = makeAppsSeam([gongshu, mingjian, mingjian2, sharedAppReviewer, otherRepoReviewer]);

  try {
    const store = createProtectedProjectReviewerStore({
      isolation: VERIFIED_ISOLATION,
      appsService: apps.seam,
      secretStoreDir: dir,
      masterKeyFile: keyFile,
      now: () => '2027-01-01T00:00:00.000Z',
    });
    assert.equal(store.enabled, true);

    // 1. Initial revision is 0 with case-folded exact repository normalization
    assert.equal(normalizeExactRepository('  Alice/Quest  '), 'alice/quest');
    assert.deepEqual(store.getProjectReviewer({ projectId: 'proj-1', repository: 'Alice/Quest' }), {
      projectId: 'proj-1',
      repository: 'alice/quest',
      revision: 0,
    });
    assert.throws(
      () => store.getProjectReviewer({ projectId: 'proj-1', repository: '../evil/repo' }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'INVALID_INPUT',
    );

    // 2. Rejects executor role, unauthorized repo, same executorProfileId, and shared-App non-independence
    await assert.rejects(
      () =>
        store.setProjectReviewer({
          projectId: 'proj-1',
          repository: 'alice/quest',
          reviewerProfileId: 'gongshu',
          expectedRevision: 0,
          assertBeforeCommit: () => {},
        }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'REVIEWER_BINDING_INVALID',
    );

    await assert.rejects(
      () =>
        store.setProjectReviewer({
          projectId: 'proj-1',
          repository: 'alice/quest',
          reviewerProfileId: 'other-repo-reviewer',
          expectedRevision: 0,
          assertBeforeCommit: () => {},
        }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'REVIEWER_BINDING_INVALID',
    );

    await assert.rejects(
      () =>
        store.setProjectReviewer({
          projectId: 'proj-1',
          repository: 'alice/quest',
          reviewerProfileId: 'mingjian',
          executorProfileId: 'mingjian',
          expectedRevision: 0,
          assertBeforeCommit: () => {},
        }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'REVIEWER_NOT_INDEPENDENT',
    );

    await assert.rejects(
      () =>
        store.setProjectReviewer({
          projectId: 'proj-1',
          repository: 'alice/quest',
          reviewerProfileId: 'spoof-reviewer',
          executorProfileId: 'gongshu',
          expectedRevision: 0,
          assertBeforeCommit: () => {},
        }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'REVIEWER_NOT_INDEPENDENT',
    );

    // 3. Pre-commit session check failure blocks write with zero revision change
    await assert.rejects(
      () =>
        store.setProjectReviewer({
          projectId: 'proj-1',
          repository: 'alice/quest',
          reviewerProfileId: 'mingjian',
          executorProfileId: 'gongshu',
          expectedRevision: 0,
          assertBeforeCommit: async () => {
            throw new Error('session_revoked');
          },
        }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'SESSION_INVALID',
    );
    assert.equal(store.getProjectReviewer({ projectId: 'proj-1', repository: 'alice/quest' }).revision, 0);

    // 4. Mid-flight binding invalidation during assertBeforeCommit blocks write
    await assert.rejects(
      () =>
        store.setProjectReviewer({
          projectId: 'proj-1',
          repository: 'alice/quest',
          reviewerProfileId: 'mingjian',
          executorProfileId: 'gongshu',
          expectedRevision: 0,
          assertBeforeCommit: async () => {
            apps.setBindings([gongshu, { ...mingjian, status: 'disabled' }, mingjian2]);
          },
        }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'REVIEWER_BINDING_INVALID',
    );
    assert.equal(store.getProjectReviewer({ projectId: 'proj-1', repository: 'alice/quest' }).revision, 0);

    // Restore active mingjian binding and set fixed reviewer
    apps.setBindings([gongshu, mingjian, mingjian2]);
    const saved = await store.setProjectReviewer({
      projectId: 'proj-1',
      repository: 'Alice/Quest',
      reviewerProfileId: 'mingjian',
      executorProfileId: 'gongshu',
      expectedRevision: 0,
      assertBeforeCommit: async () => {},
    });
    assert.deepEqual(saved, {
      projectId: 'proj-1',
      repository: 'alice/quest',
      reviewerProfileId: 'mingjian',
      pinnedBinding: {
        bindingId: 'bind-mingjian',
        appId: 8001,
        appNodeId: 'APP_node_8001',
        botId: 9001,
        botNodeId: 'BOT_node_8001',
        installationId: 88001,
      },
      revision: 1,
      updatedAt: '2027-01-01T00:00:00.000Z',
    });

    // Different repository on same project stays isolated at revision 0
    assert.deepEqual(store.getProjectReviewer({ projectId: 'proj-1', repository: 'alice/other-repo' }), {
      projectId: 'proj-1',
      repository: 'alice/other-repo',
      revision: 0,
    });

    // 5. Binding invalidation NEVER auto-switches to mingjian-2
    apps.setBindings([gongshu, { ...mingjian, status: 'unbound' }, mingjian2]);
    const afterUnbindState = store.getProjectReviewer({ projectId: 'proj-1', repository: 'alice/quest' });
    assert.equal(afterUnbindState.reviewerProfileId, 'mingjian');
    assert.equal(afterUnbindState.revision, 1);
    const resolved = store.resolveVerifiedProjectReviewer({
      projectId: 'proj-1',
      repository: 'alice/quest',
      executorProfileId: 'gongshu',
    });
    assert.equal(resolved.ok, false);
    if (!resolved.ok) {
      assert.equal(resolved.reason, 'binding_missing_or_inactive');
      assert.equal(resolved.reviewerProfileId, 'mingjian');
    }

    // 6. Explicit clear with matching expectedRevision succeeds
    const cleared = await store.setProjectReviewer({
      projectId: 'proj-1',
      repository: 'alice/quest',
      reviewerProfileId: null,
      expectedRevision: 1,
      assertBeforeCommit: async () => {},
    });
    assert.equal(cleared.reviewerProfileId, undefined);
    assert.equal(cleared.revision, 2);
  } finally {
    chmodSync(keyFile, 0o600);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('protected reviewer store enforces optimistic concurrency, exclusive lockfile, restart persistence, and tamper/permission detection', async () => {
  const dir = makeTemp0700Dir('quest-reviewer-persist-');
  const keyFile = path.join(dir, 'master.key');
  writeFileSync(keyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(keyFile, 0o600);

  const gongshu = makeBinding({ profileId: 'gongshu', role: 'executor', appId: 7001 });
  const mingjian = makeBinding({ profileId: 'mingjian', role: 'reviewer', appId: 8001 });
  const mingjian2 = makeBinding({ profileId: 'mingjian-2', role: 'reviewer', appId: 8002 });
  const apps = makeAppsSeam([gongshu, mingjian, mingjian2]);

  try {
    const store1 = createProtectedProjectReviewerStore({
      isolation: VERIFIED_ISOLATION,
      appsService: apps.seam,
      secretStoreDir: dir,
      masterKeyFile: keyFile,
    });

    // 1. Concurrent same-revision writes: exactly one succeeds, the other gets REVISION_CONFLICT
    const results = await Promise.allSettled([
      store1.setProjectReviewer({
        projectId: 'proj-1',
        repository: 'alice/quest',
        reviewerProfileId: 'mingjian',
        executorProfileId: 'gongshu',
        expectedRevision: 0,
        assertBeforeCommit: async () => {
          await new Promise((r) => setTimeout(r, 25));
        },
      }),
      store1.setProjectReviewer({
        projectId: 'proj-1',
        repository: 'alice/quest',
        reviewerProfileId: 'mingjian-2',
        executorProfileId: 'gongshu',
        expectedRevision: 0,
        assertBeforeCommit: async () => {
          await new Promise((r) => setTimeout(r, 25));
        },
      }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const rejErr = (rejected[0] as PromiseRejectedResult).reason;
    assert.ok(rejErr instanceof ProtectedReviewerStoreError);
    assert.equal(rejErr.code, 'REVISION_CONFLICT');

    const winnerReviewer = (fulfilled[0] as PromiseFulfilledResult<{ reviewerProfileId?: string }>).value.reviewerProfileId;

    // 2. Stale expectedRevision rejected
    await assert.rejects(
      () =>
        store1.setProjectReviewer({
          projectId: 'proj-1',
          repository: 'alice/quest',
          reviewerProfileId: 'mingjian',
          expectedRevision: 0,
          assertBeforeCommit: () => {},
        }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'REVISION_CONFLICT',
    );

    // 3. Existing lockfile fails closed without stealing
    const lockPath = path.join(dir, '.project-reviewers.enc.json.lock');
    writeFileSync(lockPath, '{"pid":99999}\n', { mode: 0o600 });
    await assert.rejects(
      () =>
        store1.setProjectReviewer({
          projectId: 'proj-1',
          repository: 'alice/quest',
          reviewerProfileId: 'mingjian',
          expectedRevision: 1,
          assertBeforeCommit: () => {},
        }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'REVISION_CONFLICT',
    );
    assert.equal(existsSync(lockPath), true, 'must never steal existing lockfile');
    rmSync(lockPath, { force: true });

    // 4. Encrypted at rest (no plaintext project/reviewer) and survives restart
    const storeFile = path.join(dir, 'project-reviewers.enc.json');
    const rawDisk = readFileSync(storeFile, 'utf8');
    assert.equal(rawDisk.includes('mingjian'), false);
    assert.equal(rawDisk.includes('alice/quest'), false);

    const store2 = createProtectedProjectReviewerStore({
      isolation: VERIFIED_ISOLATION,
      appsService: apps.seam,
      secretStoreDir: dir,
      masterKeyFile: keyFile,
    });
    const restored = store2.getProjectReviewer({ projectId: 'proj-1', repository: 'alice/quest' });
    assert.equal(restored.reviewerProfileId, winnerReviewer);
    assert.equal(restored.revision, 1);

    // 5. Tampered ciphertext fails closed (STORAGE_CORRUPTED)
    const parsedEnv = JSON.parse(rawDisk) as { ciphertext: string };
    const tampered = { ...parsedEnv, ciphertext: Buffer.from('tampered-bytes').toString('base64') };
    writeFileSync(storeFile, JSON.stringify(tampered), { mode: 0o600 });
    assert.throws(
      () =>
        createProtectedProjectReviewerStore({
          isolation: VERIFIED_ISOLATION,
          appsService: apps.seam,
          secretStoreDir: dir,
          masterKeyFile: keyFile,
        }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'STORAGE_CORRUPTED',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pinned binding identity: blocks same-profile rebind to another App (including mid-await) while preserving pure PEM rotation across restart', async () => {
  const dir = makeTemp0700Dir('quest-reviewer-rebind-');
  const keyFile = path.join(dir, 'master.key');
  writeFileSync(keyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(keyFile, 0o600);

  const gongshu = makeBinding({ profileId: 'gongshu', role: 'executor', appId: 7001 });
  const mingjianAppA = makeBinding({
    profileId: 'mingjian',
    role: 'reviewer',
    bindingId: 'bind-mingjian-appA',
    appId: 8001,
    appNodeId: 'APP_node_8001',
    botId: 9001,
    botNodeId: 'BOT_node_8001',
    installationId: 88001,
    version: 1,
  });
  const mingjianAppARotated = makeBinding({
    profileId: 'mingjian',
    role: 'reviewer',
    bindingId: 'bind-mingjian-appA',
    appId: 8001,
    appNodeId: 'APP_node_8001',
    botId: 9001,
    botNodeId: 'BOT_node_8001',
    installationId: 88001,
    version: 2,
    publicKeyFingerprint: `sha256:${'b'.repeat(64)}`,
  });
  const mingjianAppB = makeBinding({
    profileId: 'mingjian',
    role: 'reviewer',
    bindingId: 'bind-mingjian-appB',
    appId: 8099,
    appNodeId: 'APP_node_8099',
    botId: 9099,
    botNodeId: 'BOT_node_8099',
    installationId: 88099,
    version: 1,
  });

  const apps = makeAppsSeam([gongshu, mingjianAppA]);

  try {
    const store1 = createProtectedProjectReviewerStore({
      isolation: VERIFIED_ISOLATION,
      appsService: apps.seam,
      secretStoreDir: dir,
      masterKeyFile: keyFile,
    });

    // 1. Mid-await rebind to another App during assertBeforeCommit MUST reject (REVIEWER_BINDING_CHANGED), zero writes
    await assert.rejects(
      () =>
        store1.setProjectReviewer({
          projectId: 'proj-1',
          repository: 'alice/quest',
          reviewerProfileId: 'mingjian',
          executorProfileId: 'gongshu',
          expectedRevision: 0,
          assertBeforeCommit: async () => {
            apps.setBindings([gongshu, mingjianAppB]);
          },
        }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'REVIEWER_BINDING_CHANGED',
    );
    assert.equal(store1.getProjectReviewer({ projectId: 'proj-1', repository: 'alice/quest' }).revision, 0);

    // 2. Pin mingjian on App A
    apps.setBindings([gongshu, mingjianAppA]);
    const saved = await store1.setProjectReviewer({
      projectId: 'proj-1',
      repository: 'alice/quest',
      reviewerProfileId: 'mingjian',
      executorProfileId: 'gongshu',
      expectedRevision: 0,
      assertBeforeCommit: async () => {},
    });
    assert.equal(saved.revision, 1);
    assert.equal(saved.pinnedBinding?.appId, 8001);

    // 3. Pure PEM key rotation on the SAME App (version 1 -> 2, new fingerprint) preserves project selection before & after restart
    apps.setBindings([gongshu, mingjianAppARotated]);
    const resolvedAfterRotate = store1.resolveVerifiedProjectReviewer({
      projectId: 'proj-1',
      repository: 'alice/quest',
      executorProfileId: 'gongshu',
    });
    assert.equal(resolvedAfterRotate.ok, true);
    if (resolvedAfterRotate.ok) {
      assert.equal(resolvedAfterRotate.binding.version, 2);
      assert.equal(resolvedAfterRotate.pinnedBinding.bindingId, 'bind-mingjian-appA');
    }

    const storeAfterRestart = createProtectedProjectReviewerStore({
      isolation: VERIFIED_ISOLATION,
      appsService: apps.seam,
      secretStoreDir: dir,
      masterKeyFile: keyFile,
    });
    assert.equal(
      storeAfterRestart.resolveVerifiedProjectReviewer({
        projectId: 'proj-1',
        repository: 'alice/quest',
        executorProfileId: 'gongshu',
      }).ok,
      true,
    );

    // 4. Same reviewerProfileId rebound to another valid active App B -> MUST fail with binding_rebound_confirmation_required
    apps.setBindings([gongshu, mingjianAppB]);
    const resolvedAfterRebind = storeAfterRestart.resolveVerifiedProjectReviewer({
      projectId: 'proj-1',
      repository: 'alice/quest',
      executorProfileId: 'gongshu',
    });
    assert.equal(resolvedAfterRebind.ok, false);
    if (!resolvedAfterRebind.ok) {
      assert.equal(resolvedAfterRebind.reason, 'binding_rebound_confirmation_required');
      assert.equal(resolvedAfterRebind.reviewerProfileId, 'mingjian');
      assert.equal(resolvedAfterRebind.pinnedBinding?.appId, 8001);
    }

    // 5. Explicit re-confirmation (setProjectReviewer with expectedRevision=1) updates pinned identity to App B
    const reconfirmed = await storeAfterRestart.setProjectReviewer({
      projectId: 'proj-1',
      repository: 'alice/quest',
      reviewerProfileId: 'mingjian',
      executorProfileId: 'gongshu',
      expectedRevision: 1,
      assertBeforeCommit: async () => {},
    });
    assert.equal(reconfirmed.revision, 2);
    assert.equal(reconfirmed.pinnedBinding?.appId, 8099);
    assert.equal(
      storeAfterRestart.resolveVerifiedProjectReviewer({
        projectId: 'proj-1',
        repository: 'alice/quest',
        executorProfileId: 'gongshu',
      }).ok,
      true,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
