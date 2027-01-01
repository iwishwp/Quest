import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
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
import type {
  GitHubAppsFetchLike,
  PlatformIsolationContext,
  PublicGitHubAppBinding,
} from '../github-apps/index.js';
import {
  parseBotBrokerIpcResponse,
  serializeBotBrokerIpcMessage,
} from './bot-protocol.js';
import {
  parseLinuxBrokerHostCliArgs,
  startStandaloneLinuxBrokerService,
  type BotIsolationGate,
  type LinuxBrokerSecurityCheckDeps,
  type PreflightPathStat,
} from './linux-deploy-runtime.js';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
  sendLinuxPeerCredRequest,
} from './linux-peercred.js';
import {
  createProtectedProjectReviewerStore,
  normalizeExactRepository,
  ProtectedReviewerStoreError,
  type ProtectedProjectReviewerStore,
  type TrustedReviewerAppsServiceSeam,
} from './protected-reviewer-store.js';

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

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

test('standalone Linux host factory injects minimal protectedReviewerStore into ChangeHostFactoryContext, stays disabled when prerequisites missing, and survives restart/rotation/rebind', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);
  const helperBin = compiled.binaryPath;

  const dir = makeTemp0700Dir('quest-host-reviewer-dir-');
  const secretDir = makeTemp0700Dir('quest-host-reviewer-secrets-');
  const stagingDir = makeTemp0700Dir('quest-host-reviewer-staging-');
  const masterKeyFile = path.join(dir, 'master.key');
  writeFileSync(masterKeyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(masterKeyFile, 0o600);

  const authSocket = path.join(dir, 'auth.sock');
  const botSocket = path.join(dir, 'bot.sock');
  const changeSocket = path.join(dir, 'change.sock');
  const decisionSocket = path.join(dir, 'decision.sock');
  const brokerUid = process.getuid!();
  const desktopUid = brokerUid + 1;

  const makeSecurityDeps = (): LinuxBrokerSecurityCheckDeps => {
    const stats = new Map<string, PreflightPathStat>();
    const executables = new Set<string>([
      helperBin,
      '/usr/lib/quest/quest-desktop',
      '/usr/bin/loginctl',
      '/usr/bin/pkcheck',
    ]);
    const addAncestors = (p: string) => {
      let cur = path.posix.dirname(p);
      while (true) {
        if (!stats.has(cur)) {
          stats.set(cur, { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040755, uid: 0 });
        }
        if (cur === '/') break;
        const next = path.posix.dirname(cur);
        if (next === cur) break;
        cur = next;
      }
    };
    for (const exe of executables) {
      addAncestors(exe);
      stats.set(exe, { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100755, uid: 0 });
    }
    for (const d of [secretDir, stagingDir]) {
      addAncestors(d);
      stats.set(d, { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040700, uid: brokerUid });
    }
    addAncestors(masterKeyFile);
    stats.set(masterKeyFile, { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100600, uid: brokerUid });
    addAncestors(dir);
    stats.set(dir, { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040750, uid: brokerUid });
    return {
      platform: 'linux',
      currentUid: brokerUid,
      statPath: (p) => stats.get(p),
      isExecutable: (p) => executables.has(p),
    };
  };

  const syntheticGate: BotIsolationGate = {
    async verifyPeerForBotOperation(req) {
      return Object.freeze({
        allowed: true,
        decision: { allowed: true, reason: 'ok' as const, humanVerified: true },
        coreCheck: {
          allowed: true as const,
          platform: 'linux' as const,
          mode: 'os-isolated' as const,
          highRiskVerified: req.highRiskOperation !== undefined || req.tier === 'high_risk',
        },
        assessment: { riskLevel: 'mitigated' as const, trusted: true, requiresOsHumanVerification: false, findings: [], summary: 'ok' },
        attestation: {
          attested: true,
          session: {
            sessionId: 'linux:session-2:1000:2000',
            initiatorId: 'linux-uid:1000',
            desktopSessionId: '2',
            startTimeTicks: '777888',
            subjectPid: 2000,
            subjectStartTimeTicks: '777888',
          },
          assessment: { riskLevel: 'mitigated' as const, trusted: true, requiresOsHumanVerification: false, findings: [], summary: 'ok' },
        },
        invalidationEpoch: 0,
      });
    },
    async reverifyLiveSubjectForBotWrite() {
      return Object.freeze({ allowed: true, reason: 'ok' as const });
    },
    invalidateSession() {},
  };

  // Synthetic GitHub App HTTP supporting App 7001 (gongshu executor), App 8001 (mingjian reviewer A), App 8099 (mingjian reviewer B)
  let activeMockAppId = 7001;
  const appMeta: Record<number, { slug: string; name: string; clientId: string; role: 'executor' | 'reviewer'; botId: number; installationId: number }> = {
    7001: { slug: 'gongshu-ai', name: 'Gongshu AI', clientId: 'Iv1.7001gongshu', role: 'executor', botId: 9001, installationId: 88001 },
    8001: { slug: 'mingjian-ai', name: 'Mingjian AI', clientId: 'Iv1.8001mingjian', role: 'reviewer', botId: 9002, installationId: 88002 },
    8099: { slug: 'mingjian-v2', name: 'Mingjian V2', clientId: 'Iv1.8099mingjian', role: 'reviewer', botId: 9099, installationId: 88099 },
  };
  const botFetchImpl: GitHubAppsFetchLike = async (input) => {
    const url = new URL(input);
    const meta = appMeta[activeMockAppId]!;
    const perms = meta.role === 'reviewer'
      ? { checks: 'write', pull_requests: 'read', contents: 'read', metadata: 'read' }
      : { contents: 'write', pull_requests: 'write', metadata: 'read' };
    const respond = (status: number, body: unknown) => ({
      status,
      redirected: false,
      headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? 'application/json' : null) },
      async text() {
        return JSON.stringify(body);
      },
    });
    if (url.pathname === '/app') {
      return respond(200, {
        id: activeMockAppId,
        node_id: `APP_node_${activeMockAppId}`,
        client_id: meta.clientId,
        slug: meta.slug,
        name: meta.name,
        owner: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
        permissions: perms,
      });
    }
    if (url.pathname === `/users/${encodeURIComponent(`${meta.slug}[bot]`)}`) {
      return respond(200, {
        id: meta.botId,
        node_id: `BOT_node_${activeMockAppId}`,
        login: `${meta.slug}[bot]`,
        type: 'Bot',
      });
    }
    if (url.pathname === `/app/installations/${meta.installationId}`) {
      return respond(200, {
        id: meta.installationId,
        app_id: activeMockAppId,
        app_slug: meta.slug,
        suspended_at: null,
        repository_selection: 'selected',
        account: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
        permissions: perms,
      });
    }
    if (url.pathname === `/app/installations/${meta.installationId}/access_tokens`) {
      return respond(201, {
        token: `ghs_${randomBytes(12).toString('hex')}`,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        repository_selection: 'selected',
        permissions: perms,
        repositories: [
          {
            id: 5001,
            node_id: 'R_repo_5001',
            full_name: 'alice/quest',
            archived: false,
            disabled: false,
            owner: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
          },
        ],
      });
    }
    return respond(404, { message: 'not_found' });
  };

  const makePem = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const sendBotIpc = async (payloadObj: Record<string, unknown>) => {
    const res = await sendLinuxPeerCredRequest({
      socketPath: botSocket,
      payload: serializeBotBrokerIpcMessage(payloadObj as Parameters<typeof serializeBotBrokerIpcMessage>[0]),
      forbidSameUid: false,
      helperBinaryPath: helperBin,
    });
    assert.equal(res.ok, true);
    const parsed = parseBotBrokerIpcResponse(res.response!);
    assert.ok(parsed);
    return parsed;
  };

  try {
    // 1. Disabled path: without Bot host (--bot-socket omitted), ChangeHostFactoryContext.protectedReviewerStore MUST be undefined
    const noBotConfig = parseLinuxBrokerHostCliArgs([
      '--auth-socket', authSocket,
      '--change-socket', changeSocket,
      '--decision-socket', decisionSocket,
      '--helper-bin', helperBin,
      '--expected-broker-uid', String(brokerUid),
      '--trusted-client-uid', String(desktopUid),
      '--trusted-client-exe', helperBin,
      '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
      '--loginctl-bin', '/usr/bin/loginctl',
      '--secret-dir', secretDir,
      '--master-key-file', masterKeyFile,
      '--human-verify-backend', 'polkit',
      '--human-verify-bin', '/usr/bin/pkcheck',
      '--agents-separate-uid',
    ]);
    let seenDisabledStore: ProtectedProjectReviewerStore | undefined = {} as ProtectedProjectReviewerStore;
    const svcNoBot = await startStandaloneLinuxBrokerService(noBotConfig, {
      securityDeps: makeSecurityDeps(),
      changeHostFactory: ({ socketPath, protectedReviewerStore }) => {
        seenDisabledStore = protectedReviewerStore;
        return { socketPath, async close() {} };
      },
    });
    try {
      assert.equal(seenDisabledStore, undefined);
      assert.deepEqual(svcNoBot.readiness.protectedReviewerStore, {
        enabled: false,
        reason: 'bot_host_disabled',
      });
    } finally {
      await svcNoBot.close();
    }

    // 2. Enabled host factory injection + full lifecycle (bind -> set reviewer -> close disables handle -> restart -> PEM rotate -> rebind requires re-confirm)
    const fullConfig = parseLinuxBrokerHostCliArgs([
      '--auth-socket', authSocket,
      '--bot-socket', botSocket,
      '--bot-pem-staging-dir', stagingDir,
      '--enable-github-bot-transport',
      '--change-socket', changeSocket,
      '--decision-socket', decisionSocket,
      '--helper-bin', helperBin,
      '--expected-broker-uid', String(brokerUid),
      '--trusted-client-uid', String(desktopUid),
      '--trusted-client-exe', helperBin,
      '--trusted-parent-exe', '/usr/lib/quest/quest-desktop',
      '--loginctl-bin', '/usr/bin/loginctl',
      '--secret-dir', secretDir,
      '--master-key-file', masterKeyFile,
      '--human-verify-backend', 'polkit',
      '--human-verify-bin', '/usr/bin/pkcheck',
      '--agents-separate-uid',
    ]);

    const startFullHost = async () => {
      let injectedStore: ProtectedProjectReviewerStore | undefined;
      const service = await startStandaloneLinuxBrokerService(fullConfig, {
        securityDeps: makeSecurityDeps(),
        botIsolationGateOverride: syntheticGate,
        runtimeOverrides: {
          botFetchImpl,
          statSecretStoreDir: () => ({ isDirectory: true, isSymbolicLink: false, mode: 0o040700, uid: brokerUid }),
        },
        changeHostFactory: ({ socketPath, protectedReviewerStore }) => {
          injectedStore = protectedReviewerStore;
          return { socketPath, async close() {} };
        },
      });
      return { service, injectedStore };
    };

    let mingjianBindingId = '';
    let closedStoreRef: ProtectedProjectReviewerStore;

    // Run 1: Bind executor + reviewer via real bot-host IPC, set fixed reviewer via injected store
    const run1 = await startFullHost();
    try {
      assert.deepEqual(run1.service.readiness.protectedReviewerStore, { enabled: true, reason: 'ok' });
      assert.ok(run1.injectedStore);
      closedStoreRef = run1.injectedStore;

      // Verify minimal surface only (no masterKey / appsService / internal fields leaked)
      assert.deepEqual(
        Object.keys(run1.injectedStore).sort(),
        ['enabled', 'getProjectReviewer', 'resolveVerifiedProjectReviewer', 'setProjectReviewer'],
      );
      assert.equal(run1.injectedStore.enabled, true);

      // Bind gongshu (executor, App 7001)
      activeMockAppId = 7001;
      const pem7001 = path.join(stagingDir, 'github-app-7001.pem');
      writeFileSync(pem7001, makePem(), { mode: 0o600 });
      chmodSync(pem7001, 0o600);
      const bindGongshu = await sendBotIpc({
        version: 1,
        method: 'github_bot.import_bind',
        payload: {
          profileId: 'gongshu',
          role: 'executor',
          pemSourceMode: 'broker_staged',
          expectedExistingBinding: null,
          appId: 7001,
          installationId: 88001,
          repositories: ['alice/quest'],
        },
      });
      assert.equal(bindGongshu.ok && bindGongshu.method === 'github_bot.import_bind' && bindGongshu.result.status === 'bound', true);

      // Bind mingjian (reviewer, App 8001)
      activeMockAppId = 8001;
      const pem8001 = path.join(stagingDir, 'github-app-8001.pem');
      writeFileSync(pem8001, makePem(), { mode: 0o600 });
      chmodSync(pem8001, 0o600);
      const bindMingjian = await sendBotIpc({
        version: 1,
        method: 'github_bot.import_bind',
        payload: {
          profileId: 'mingjian',
          role: 'reviewer',
          pemSourceMode: 'broker_staged',
          expectedExistingBinding: null,
          appId: 8001,
          installationId: 88002,
          repositories: ['alice/quest'],
        },
      });
      assert.equal(bindMingjian.ok && bindMingjian.method === 'github_bot.import_bind' && bindMingjian.result.status === 'bound', true);
      if (bindMingjian.ok && bindMingjian.method === 'github_bot.import_bind' && bindMingjian.result.status === 'bound') {
        mingjianBindingId = bindMingjian.result.binding.bindingId;
      }

      // Reject executor as fixed reviewer
      await assert.rejects(
        () =>
          run1.injectedStore!.setProjectReviewer({
            projectId: 'proj-1',
            repository: 'alice/quest',
            reviewerProfileId: 'gongshu',
            executorProfileId: 'gongshu',
            expectedRevision: 0,
            assertBeforeCommit: () => {},
          }),
        (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'REVIEWER_NOT_INDEPENDENT',
      );

      // Set mingjian as fixed reviewer
      const setRes = await run1.injectedStore.setProjectReviewer({
        projectId: 'proj-1',
        repository: 'Alice/Quest',
        reviewerProfileId: 'mingjian',
        executorProfileId: 'gongshu',
        expectedRevision: 0,
        assertBeforeCommit: async () => {},
      });
      assert.equal(setRes.revision, 1);
      assert.equal(setRes.pinnedBinding?.appId, 8001);
    } finally {
      await run1.service.close();
    }

    // After service close, injected store handle MUST fail closed with STORE_DISABLED
    assert.equal(closedStoreRef!.enabled, false);
    assert.throws(
      () => closedStoreRef!.getProjectReviewer({ projectId: 'proj-1', repository: 'alice/quest' }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'STORE_DISABLED',
    );

    // Run 2: Restart recovery + pure PEM rotation keeps project reviewer valid + rebind to App 8099 forces re-confirmation
    const run2 = await startFullHost();
    try {
      assert.ok(run2.injectedStore);
      const restored = run2.injectedStore.resolveVerifiedProjectReviewer({
        projectId: 'proj-1',
        repository: 'alice/quest',
        executorProfileId: 'gongshu',
      });
      assert.equal(restored.ok, true);
      if (restored.ok) {
        assert.equal(restored.reviewerProfileId, 'mingjian');
        assert.equal(restored.revision, 1);
        assert.equal(restored.pinnedBinding.appId, 8001);
      }

      // Pure PEM rotation on App 8001 via real bot-host IPC -> fixed reviewer stays valid (ok: true, binding v2)
      activeMockAppId = 8001;
      const pem8001v2 = path.join(stagingDir, 'github-app-8001.pem');
      writeFileSync(pem8001v2, makePem(), { mode: 0o600 });
      chmodSync(pem8001v2, 0o600);
      const rotateRes = await sendBotIpc({
        version: 1,
        method: 'github_bot.rotate_key',
        payload: {
          profileId: 'mingjian',
          bindingId: mingjianBindingId,
          pemSourceMode: 'broker_staged',
          expectedBindingVersion: 1,
          installationId: 88002,
          repositories: ['alice/quest'],
          userConfirmedReplace: true,
        },
      });
      assert.equal(rotateRes.ok && rotateRes.method === 'github_bot.rotate_key' && rotateRes.result.status === 'rotated', true);

      const afterRotate = run2.injectedStore.resolveVerifiedProjectReviewer({
        projectId: 'proj-1',
        repository: 'alice/quest',
        executorProfileId: 'gongshu',
      });
      assert.equal(afterRotate.ok, true);
      if (afterRotate.ok) {
        assert.equal(afterRotate.binding.version, 2);
      }

      // Rebind mingjian to DIFFERENT App 8099 via real bot-host IPC -> MUST require re-confirmation (never silently follow!)
      activeMockAppId = 8099;
      const pem8099 = path.join(stagingDir, 'github-app-8099.pem');
      writeFileSync(pem8099, makePem(), { mode: 0o600 });
      chmodSync(pem8099, 0o600);
      const rebindRes = await sendBotIpc({
        version: 1,
        method: 'github_bot.import_bind',
        payload: {
          profileId: 'mingjian',
          role: 'reviewer',
          pemSourceMode: 'broker_staged',
          expectedExistingBinding: { bindingId: mingjianBindingId, version: 2 },
          userConfirmedReplace: true,
          appId: 8099,
          installationId: 88099,
          repositories: ['alice/quest'],
        },
      });
      assert.equal(rebindRes.ok && rebindRes.method === 'github_bot.import_bind' && rebindRes.result.status === 'bound', true);

      const afterRebind = run2.injectedStore.resolveVerifiedProjectReviewer({
        projectId: 'proj-1',
        repository: 'alice/quest',
        executorProfileId: 'gongshu',
      });
      assert.equal(afterRebind.ok, false);
      if (!afterRebind.ok) {
        assert.equal(afterRebind.reason, 'binding_rebound_confirmation_required');
        assert.equal(afterRebind.pinnedBinding?.appId, 8001);
      }

      // Explicit re-confirmation updates pinned binding to App 8099 (revision 2)
      const reconfirmed = await run2.injectedStore.setProjectReviewer({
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
        run2.injectedStore.resolveVerifiedProjectReviewer({
          projectId: 'proj-1',
          repository: 'alice/quest',
          executorProfileId: 'gongshu',
        }).ok,
        true,
      );

      // Blocker regression 1: closing service DURING await assertBeforeCommit on SET (`proj-close`)
      // MUST fail closed (STORE_DISABLED) with zero disk writes.
      await assert.rejects(
        () =>
          run2.injectedStore!.setProjectReviewer({
            projectId: 'proj-close',
            repository: 'alice/quest',
            reviewerProfileId: 'mingjian',
            executorProfileId: 'gongshu',
            expectedRevision: 0,
            assertBeforeCommit: async () => {
              await run2.service.close();
            },
          }),
        (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'STORE_DISABLED',
      );
    } finally {
      await run2.service.close();
    }

    // Run 3: Verify `proj-close` stayed at revision 0 after restart; then test mid-close during CLEAR on `proj-1`
    const run3 = await startFullHost();
    try {
      assert.ok(run3.injectedStore);
      assert.deepEqual(
        run3.injectedStore.getProjectReviewer({ projectId: 'proj-close', repository: 'alice/quest' }),
        { projectId: 'proj-close', repository: 'alice/quest', revision: 0 },
      );

      // Blocker regression 2: closing service DURING await assertBeforeCommit on CLEAR (`reviewerProfileId: null`)
      // MUST fail closed (STORE_DISABLED) and preserve existing `proj-1` (revision 2, mingjian).
      await assert.rejects(
        () =>
          run3.injectedStore!.setProjectReviewer({
            projectId: 'proj-1',
            repository: 'alice/quest',
            reviewerProfileId: null,
            expectedRevision: 2,
            assertBeforeCommit: async () => {
              await run3.service.close();
            },
          }),
        (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'STORE_DISABLED',
      );
    } finally {
      await run3.service.close();
    }

    // Run 4: Verify `proj-1` still retains revision 2 & mingjian after restart, and normal clear control succeeds
    const run4 = await startFullHost();
    try {
      assert.ok(run4.injectedStore);
      const beforeNormalClear = run4.injectedStore.getProjectReviewer({
        projectId: 'proj-1',
        repository: 'alice/quest',
      });
      assert.equal(beforeNormalClear.reviewerProfileId, 'mingjian');
      assert.equal(beforeNormalClear.revision, 2);

      const normalCleared = await run4.injectedStore.setProjectReviewer({
        projectId: 'proj-1',
        repository: 'alice/quest',
        reviewerProfileId: null,
        expectedRevision: 2,
        assertBeforeCommit: async () => {},
      });
      assert.equal(normalCleared.reviewerProfileId, undefined);
      assert.equal(normalCleared.revision, 3);
    } finally {
      await run4.service.close();
    }

    // Blocker regression 3: partial startup rollback MUST synchronously disable any lent-out protectedReviewerStore handle
    let leakedHandleFromFailedStartup: ProtectedProjectReviewerStore | undefined;
    await assert.rejects(
      () =>
        startStandaloneLinuxBrokerService(fullConfig, {
          securityDeps: makeSecurityDeps(),
          botIsolationGateOverride: syntheticGate,
          runtimeOverrides: {
            botFetchImpl,
            statSecretStoreDir: () => ({ isDirectory: true, isSymbolicLink: false, mode: 0o040700, uid: brokerUid }),
          },
          changeHostFactory: ({ protectedReviewerStore }) => {
            leakedHandleFromFailedStartup = protectedReviewerStore;
            assert.equal(protectedReviewerStore?.enabled, true);
            throw new Error('simulated_change_host_startup_failure');
          },
        }),
      /simulated_change_host_startup_failure/,
    );
    assert.ok(leakedHandleFromFailedStartup);
    assert.equal(leakedHandleFromFailedStartup.enabled, false);
    assert.throws(
      () => leakedHandleFromFailedStartup!.getProjectReviewer({ projectId: 'proj-1', repository: 'alice/quest' }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'STORE_DISABLED',
    );
    await assert.rejects(
      () =>
        leakedHandleFromFailedStartup!.setProjectReviewer({
          projectId: 'proj-close',
          repository: 'alice/quest',
          reviewerProfileId: 'mingjian',
          expectedRevision: 0,
          assertBeforeCommit: async () => {},
        }),
      (err: unknown) => err instanceof ProtectedReviewerStoreError && err.code === 'STORE_DISABLED',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(secretDir, { recursive: true, force: true });
    rmSync(stagingDir, { recursive: true, force: true });
  }
});
