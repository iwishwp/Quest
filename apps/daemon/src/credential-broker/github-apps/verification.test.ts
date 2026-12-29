import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { verifyGitHubAppJwt } from './jwt.js';
import { verifyGitHubAppInstallation } from './github-api.js';
import { GitHubAppBindingStore } from './store.js';
import { InstallationTokenManager } from './token-manager.js';
import {
  GitHubAppSecurityError,
  type GitHubHttpClient,
  type GitHubHttpRequest,
} from './types.js';

interface MockAppConfig {
  appId: number;
  appNodeId: string;
  clientId: string;
  slug: string;
  publicKey: KeyObject;
  owner: { id: number; node_id: string; login: string; type: 'User' | 'Organization' };
  bot: { id: number; node_id: string; login: string; type: string };
  installation: {
    id: number;
    app_id: number;
    app_slug: string;
    account: { id: number; node_id: string; login: string; type: 'User' | 'Organization' };
    repository_selection: 'selected' | 'all';
    permissions: Record<string, string>;
    suspended_at: string | null;
  };
  repo: {
    id: number;
    node_id: string;
    full_name: string;
    owner: { id: number; node_id: string; login: string; type: 'User' | 'Organization' };
    archived: boolean;
    disabled: boolean;
  };
  appPermissions: Record<string, string>;
}

function createMockGitHub(config: MockAppConfig, options?: { nowMs?: () => number; onTokenIssued?: () => void }): {
  http: GitHubHttpClient;
  requests: GitHubHttpRequest[];
} {
  const requests: GitHubHttpRequest[] = [];
  let tokenSeq = 0;

  const http: GitHubHttpClient = async (req) => {
    requests.push(req);
    const url = new URL(req.url);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(req.redirect, 'error');
    assert.equal(req.cache, 'no-store');
    assert.equal(req.headers['X-GitHub-Api-Version'], '2022-11-28');

    const auth = req.headers.Authorization ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';

    const requireJwt = () => {
      const checked = verifyGitHubAppJwt(bearer, config.publicKey);
      if (!checked.valid) {
        return { status: 401, redirected: false, json: async () => ({ message: 'Bad credentials' }) };
      }
      return undefined;
    };

    if (req.method === 'GET' && url.pathname === '/app') {
      const err = requireJwt();
      if (err) return err;
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: config.appId,
          node_id: config.appNodeId,
          client_id: config.clientId,
          slug: config.slug,
          name: 'Synthetic App',
          owner: config.owner,
          permissions: config.appPermissions,
        }),
      };
    }

    if (req.method === 'GET' && url.pathname === `/users/${encodeURIComponent(`${config.slug}[bot]`)}`) {
      const err = requireJwt();
      if (err) return err;
      return {
        status: 200,
        redirected: false,
        json: async () => config.bot,
      };
    }

    if (req.method === 'GET' && url.pathname === `/app/installations/${config.installation.id}`) {
      const err = requireJwt();
      if (err) return err;
      return {
        status: 200,
        redirected: false,
        json: async () => config.installation,
      };
    }

    if (req.method === 'POST' && url.pathname === `/app/installations/${config.installation.id}/access_tokens`) {
      const err = requireJwt();
      if (err) return err;
      tokenSeq += 1;
      options?.onTokenIssued?.();
      const body = JSON.parse(req.body ?? '{}') as { permissions?: Record<string, string> };
      const nowMs = options?.nowMs ? options.nowMs() : Date.now();
      return {
        status: 201,
        redirected: false,
        json: async () => ({
          token: ['ghs', 'synthetic', String(tokenSeq), '0123456789'].join('_'),
          expires_at: new Date(nowMs + 3600_000).toISOString(),
          permissions: body.permissions ?? config.installation.permissions,
          repository_selection: 'selected',
          repositories: [config.repo],
        }),
      };
    }

    return { status: 404, redirected: false, json: async () => ({ message: 'Not Found' }) };
  };

  return { http, requests };
}

function makeFixture() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const owner = { id: 10, node_id: 'U_owner_10', login: 'acme-owner', type: 'User' as const };
  const config: MockAppConfig = {
    appId: 1001,
    appNodeId: 'APP_node_gongshu',
    clientId: 'Iv1.gongshu0001',
    slug: 'gongshu-bot',
    publicKey,
    owner,
    bot: { id: 2001, node_id: 'BOT_node_gongshu', login: 'gongshu-bot[bot]', type: 'Bot' },
    installation: {
      id: 3001,
      app_id: 1001,
      app_slug: 'gongshu-bot',
      account: owner,
      repository_selection: 'selected',
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
      suspended_at: null,
    },
    repo: {
      id: 4001,
      node_id: 'R_repo_4001',
      full_name: 'acme-owner/quest',
      owner,
      archived: false,
      disabled: false,
    },
    appPermissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
  };
  return { privateKey, publicKey, config };
}

test('verifyGitHubAppInstallation verifies app, owner, bot, installation, repo, permissions, and immutable IDs', async () => {
  const { privateKey, config } = makeFixture();
  const { http } = createMockGitHub(config);

  const snapshot = await verifyGitHubAppInstallation(http, {
    role: 'executor',
    privateKey,
    target: {
      expectedAppId: 1001,
      expectedClientId: 'Iv1.gongshu0001',
      expectedOwnerNodeId: 'U_owner_10',
      expectedInstallationAccountNodeId: 'U_owner_10',
      installationId: 3001,
      repositories: [{ fullName: 'acme-owner/quest', id: 4001, nodeId: 'R_repo_4001' }],
    },
  });

  assert.equal(snapshot.appId, 1001);
  assert.equal(snapshot.appNodeId, 'APP_node_gongshu');
  assert.equal(snapshot.botNodeId, 'BOT_node_gongshu');
  assert.equal(snapshot.repositories.length, 1);
  assert.equal(snapshot.repositories[0].nodeId, 'R_repo_4001');
});

test('verifyGitHubAppInstallation rejects suspended installation, over-privileged app, all-repos selection, and mismatched IDs', async () => {
  const { privateKey, config } = makeFixture();

  // Suspended installation
  const suspended = structuredClone(config);
  suspended.installation.suspended_at = '2026-12-01T00:00:00Z';
  await assert.rejects(
    () =>
      verifyGitHubAppInstallation(createMockGitHub(suspended).http, {
        role: 'executor',
        privateKey,
        target: {
          expectedAppId: 1001,
          installationId: 3001,
          repositories: [{ fullName: 'acme-owner/quest', id: 4001, nodeId: 'R_repo_4001' }],
        },
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'INSTALLATION_SUSPENDED',
  );

  // Over-privileged installation
  const overPriv = structuredClone(config);
  overPriv.installation.permissions = {
    contents: 'write',
    pull_requests: 'write',
    administration: 'write',
  };
  await assert.rejects(
    () =>
      verifyGitHubAppInstallation(createMockGitHub(overPriv).http, {
        role: 'executor',
        privateKey,
        target: {
          expectedAppId: 1001,
          installationId: 3001,
          repositories: [{ fullName: 'acme-owner/quest', id: 4001, nodeId: 'R_repo_4001' }],
        },
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'PERMISSION_ESCALATION',
  );

  // All-repositories selection rejected by default
  const allRepos = structuredClone(config);
  allRepos.installation.repository_selection = 'all';
  await assert.rejects(
    () =>
      verifyGitHubAppInstallation(createMockGitHub(allRepos).http, {
        role: 'executor',
        privateKey,
        target: {
          expectedAppId: 1001,
          installationId: 3001,
          repositories: [{ fullName: 'acme-owner/quest', id: 4001, nodeId: 'R_repo_4001' }],
        },
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'PERMISSION_ESCALATION',
  );

  // Mismatched immutable repo node_id
  await assert.rejects(
    () =>
      verifyGitHubAppInstallation(createMockGitHub(config).http, {
        role: 'executor',
        privateKey,
        target: {
          expectedAppId: 1001,
          installationId: 3001,
          repositories: [{ fullName: 'acme-owner/quest', id: 4001, nodeId: 'R_repo_WRONG' }],
        },
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'REPOSITORY_MISMATCH',
  );
});

test('InstallationTokenManager caches short-lived tokens internally, expires, and purges on disable/unbind', async () => {
  const { privateKey, config } = makeFixture();
  let nowMs = Date.UTC(2026, 11, 29, 9, 0, 0);
  let issuedCount = 0;
  const { http } = createMockGitHub(config, {
    nowMs: () => nowMs,
    onTokenIssued: () => {
      issuedCount += 1;
    },
  });

  let tokenManager!: InstallationTokenManager;
  const store = new GitHubAppBindingStore({
    onInvalidate: (id) => tokenManager.invalidateBinding(id),
  });
  tokenManager = new InstallationTokenManager({ store, http, now: () => nowMs });

  const snapshot = await verifyGitHubAppInstallation(http, {
    role: 'executor',
    privateKey,
    target: {
      expectedAppId: 1001,
      installationId: 3001,
      repositories: [{ fullName: 'acme-owner/quest', id: 4001, nodeId: 'R_repo_4001' }],
    },
    nowMs,
  });
  issuedCount = 0; // reset after initial verification

  const { binding } = store.saveBinding({
    profileId: 'profile-gongshu',
    role: 'executor',
    snapshot,
    privateKey,
    publicKeyFingerprint: 'sha256:test',
    shouldRemindUserToHandleDownload: true,
  });

  // First call mints token, second call reuses cache
  await tokenManager.withInstallationToken(
    {
      bindingId: binding.bindingId,
      repositoryFullName: 'acme-owner/quest',
      repositoryNodeId: 'R_repo_4001',
      permissions: { contents: 'write', pull_requests: 'write' },
    },
    async ({ token }) => {
      assert.ok(token.startsWith(['ghs', 'synthetic'].join('_')));
    },
  );
  await tokenManager.withInstallationToken(
    {
      bindingId: binding.bindingId,
      repositoryFullName: 'acme-owner/quest',
      repositoryNodeId: 'R_repo_4001',
      permissions: { contents: 'write', pull_requests: 'write' },
    },
    async () => undefined,
  );
  assert.equal(issuedCount, 1);
  assert.equal(tokenManager.getCachedCountForTest(), 1);

  // Advance clock near expiry -> refreshes token
  nowMs += 3550_000;
  await tokenManager.withInstallationToken(
    {
      bindingId: binding.bindingId,
      repositoryFullName: 'acme-owner/quest',
      repositoryNodeId: 'R_repo_4001',
      permissions: { contents: 'write', pull_requests: 'write' },
    },
    async () => undefined,
  );
  assert.equal(issuedCount, 2);

  // Disabling binding immediately purges cached tokens and blocks further calls
  store.disableBinding(binding.bindingId);
  assert.equal(tokenManager.getCachedCountForTest(), 0);
  await assert.rejects(
    () =>
      tokenManager.withInstallationToken(
        {
          bindingId: binding.bindingId,
          repositoryFullName: 'acme-owner/quest',
          repositoryNodeId: 'R_repo_4001',
          permissions: { contents: 'write', pull_requests: 'write' },
        },
        async () => undefined,
      ),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'BINDING_NOT_ACTIVE',
  );
});

test('B1: InstallationTokenManager discards token and never backfills cache when binding is unbound mid-mint', async () => {
  const { privateKey, config } = makeFixture();
  let onTokenMint: (() => void) | undefined;
  const { http } = createMockGitHub(config, {
    onTokenIssued: () => onTokenMint?.(),
  });

  let tokenManager!: InstallationTokenManager;
  const store = new GitHubAppBindingStore({
    onInvalidate: (id) => tokenManager.invalidateBinding(id),
  });
  tokenManager = new InstallationTokenManager({ store, http });

  const snapshot = await verifyGitHubAppInstallation(http, {
    role: 'executor',
    privateKey,
    target: {
      expectedAppId: 1001,
      installationId: 3001,
      repositories: [{ fullName: 'acme-owner/quest', id: 4001, nodeId: 'R_repo_4001' }],
    },
  });

  const { binding } = store.saveBinding({
    profileId: 'profile-gongshu',
    role: 'executor',
    snapshot,
    privateKey,
    publicKeyFingerprint: 'sha256:test',
    shouldRemindUserToHandleDownload: true,
  });

  onTokenMint = () => {
    store.unbindBinding(binding.bindingId);
  };

  let callbackRan = false;
  await assert.rejects(
    () =>
      tokenManager.withInstallationToken(
        {
          bindingId: binding.bindingId,
          expectedVersion: binding.version,
          repositoryFullName: 'acme-owner/quest',
          repositoryNodeId: 'R_repo_4001',
          permissions: { contents: 'write', pull_requests: 'write' },
        },
        async () => {
          callbackRan = true;
        },
      ),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'BINDING_NOT_ACTIVE',
  );

  assert.equal(callbackRan, false);
  assert.equal(tokenManager.getCachedCountForTest(), 0);
});
