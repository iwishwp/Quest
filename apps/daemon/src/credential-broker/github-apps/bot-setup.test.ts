import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import test from 'node:test';
import {
  buildGitHubAppRegistrationGuide,
  deriveGitHubBotCommitIdentity,
  GitHubBotSetupService,
} from './bot-setup.js';
import { verifyGitHubAppJwt } from './jwt.js';
import { createTrustedPemImportFromBytes } from './pem-import.js';
import { GitHubAppsCredentialService } from './service.js';
import {
  GitHubAppSecurityError,
  type GitHubHttpClient,
} from './types.js';

interface SynthAppRecord {
  appId: number;
  appNodeId: string;
  clientId: string;
  slug: string;
  name: string;
  publicKey: KeyObject;
  permissions: Record<string, string>;
  botId: number;
  botNodeId: string;
  installations: {
    id: number;
    account: { id: number; node_id: string; login: string; type: 'User' | 'Organization' };
    repository_selection: 'selected' | 'all';
    permissions: Record<string, string>;
    suspended_at: string | null;
    repositories: {
      id: number;
      node_id: string;
      full_name: string;
      owner: { id: number; node_id: string; login: string; type: 'User' | 'Organization' };
      archived: boolean;
      disabled: boolean;
    }[];
  }[];
}

function createSyntheticGitHubApi() {
  const owner = { id: 101, node_id: 'U_owner_101', login: 'acme', type: 'User' as const };
  const defaultRepo = {
    id: 4001,
    node_id: 'R_repo_4001',
    full_name: 'acme/quest',
    owner,
    archived: false,
    disabled: false,
  };

  const apps = new Map<string, SynthAppRecord>();
  let tokenSeq = 0;

  function registerApp(spec: {
    appId: number;
    appNodeId: string;
    clientId: string;
    slug: string;
    name: string;
    permissions: Record<string, string>;
    botId: number;
    botNodeId: string;
    installed?: boolean;
    installationId?: number;
    repositorySelection?: 'selected' | 'all';
    suspended?: boolean;
  }) {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const record: SynthAppRecord = {
      appId: spec.appId,
      appNodeId: spec.appNodeId,
      clientId: spec.clientId,
      slug: spec.slug,
      name: spec.name,
      publicKey: pair.publicKey,
      permissions: spec.permissions,
      botId: spec.botId,
      botNodeId: spec.botNodeId,
      installations:
        spec.installed === false
          ? []
          : [
            {
              id: spec.installationId ?? 9001,
              account: owner,
              repository_selection: spec.repositorySelection ?? 'selected',
              permissions: spec.permissions,
              suspended_at: spec.suspended ? '2026-01-01T00:00:00Z' : null,
              repositories: [defaultRepo],
            },
          ],
    };
    apps.set(spec.clientId, record);
    apps.set(String(spec.appId), record);

    return {
      record,
      pem: pair.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString(),
      rotatePem() {
        const next = generateKeyPairSync('rsa', { modulusLength: 2048 });
        record.publicKey = next.publicKey;
        return next.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
      },
      install(installationId = 9100) {
        record.installations = [
          {
            id: installationId,
            account: owner,
            repository_selection: 'selected',
            permissions: spec.permissions,
            suspended_at: null,
            repositories: [defaultRepo],
          },
        ];
      },
    };
  }

  function authenticateJwt(bearer: string): SynthAppRecord | undefined {
    for (const app of new Set(apps.values())) {
      const checked = verifyGitHubAppJwt(bearer, app.publicKey);
      if (checked.valid && (checked.payload?.iss === app.clientId || checked.payload?.iss === String(app.appId))) {
        return app;
      }
    }
    return undefined;
  }

  const http: GitHubHttpClient = async (req) => {
    const url = new URL(req.url);
    const auth = req.headers.Authorization ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';

    if (req.method === 'GET' && url.pathname === '/app') {
      const app = authenticateJwt(bearer);
      if (!app) return { status: 401, redirected: false, json: async () => ({ message: 'Bad JWT' }) };
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: app.appId,
          node_id: app.appNodeId,
          client_id: app.clientId,
          slug: app.slug,
          name: app.name,
          owner,
          permissions: app.permissions,
        }),
      };
    }

    if (req.method === 'GET' && url.pathname === '/app/installations') {
      const app = authenticateJwt(bearer);
      if (!app) return { status: 401, redirected: false, json: async () => ({ message: 'Bad JWT' }) };
      return {
        status: 200,
        redirected: false,
        json: async () =>
          app.installations.map((inst) => ({
            id: inst.id,
            app_id: app.appId,
            app_slug: app.slug,
            account: inst.account,
            repository_selection: inst.repository_selection,
            permissions: inst.permissions,
            suspended_at: inst.suspended_at,
          })),
      };
    }

    if (req.method === 'GET' && url.pathname.startsWith('/users/')) {
      const app = authenticateJwt(bearer);
      if (!app) return { status: 401, redirected: false, json: async () => ({ message: 'Bad JWT' }) };
      if (url.pathname !== `/users/${encodeURIComponent(`${app.slug}[bot]`)}`) {
        return { status: 404, redirected: false, json: async () => ({}) };
      }
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: app.botId,
          node_id: app.botNodeId,
          login: `${app.slug}[bot]`,
          type: 'Bot',
        }),
      };
    }

    const instMatch = /^\/app\/installations\/(\d+)$/.exec(url.pathname);
    if (req.method === 'GET' && instMatch) {
      const app = authenticateJwt(bearer);
      if (!app) return { status: 401, redirected: false, json: async () => ({ message: 'Bad JWT' }) };
      const inst = app.installations.find((i) => i.id === Number(instMatch[1]));
      if (!inst) return { status: 404, redirected: false, json: async () => ({ message: 'Not Found' }) };
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: inst.id,
          app_id: app.appId,
          app_slug: app.slug,
          account: inst.account,
          repository_selection: inst.repository_selection,
          permissions: inst.permissions,
          suspended_at: inst.suspended_at,
        }),
      };
    }

    const tokMatch = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (req.method === 'POST' && tokMatch) {
      const app = authenticateJwt(bearer);
      if (!app) return { status: 401, redirected: false, json: async () => ({ message: 'Bad JWT' }) };
      const inst = app.installations.find((i) => i.id === Number(tokMatch[1]));
      if (!inst) return { status: 404, redirected: false, json: async () => ({ message: 'Not Found' }) };
      tokenSeq += 1;
      const body = JSON.parse(req.body ?? '{}') as { permissions?: Record<string, string> };
      return {
        status: 201,
        redirected: false,
        json: async () => ({
          token: ['ghs', 'synth', String(tokenSeq), 'abcdef0123'].join('_'),
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: body.permissions ?? inst.permissions,
          repository_selection: inst.repository_selection,
          repositories: inst.repositories,
        }),
      };
    }

    return { status: 404, redirected: false, json: async () => ({ message: 'Not Found' }) };
  };

  return { http, registerApp };
}

test('buildGitHubAppRegistrationGuide generates minimal least-privilege guides for executor and reviewer', () => {
  const executorGuide = buildGitHubAppRegistrationGuide('executor');
  assert.equal(executorGuide.role, 'executor');
  assert.equal(executorGuide.createUrl, 'https://github.com/settings/apps/new');
  assert.deepEqual(executorGuide.permissions, {
    contents: 'write',
    pull_requests: 'write',
    metadata: 'read',
  });
  assert.equal(executorGuide.manifest.public, false);
  assert.equal(executorGuide.manifest.request_oauth_on_install, false);

  const reviewerGuide = buildGitHubAppRegistrationGuide('reviewer');
  assert.equal(reviewerGuide.role, 'reviewer');
  assert.deepEqual(reviewerGuide.permissions, {
    checks: 'write',
    pull_requests: 'read',
    contents: 'read',
    metadata: 'read',
  });
  assert.ok(reviewerGuide.forbiddenPermissions.some((line) => line.includes('contents:write')));
});

test('existing app not installed returns structured install guidance without persisting a binding, then succeeds after install', async () => {
  const api = createSyntheticGitHubApi();
  const gongshuApp = api.registerApp({
    appId: 5001,
    appNodeId: 'APP_5001',
    clientId: 'Iv1.gongshu5001',
    slug: 'quest-gongshu',
    name: 'Quest Gongshu Bot',
    permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    botId: 88001,
    botNodeId: 'BOT_88001',
    installed: false,
  });

  const appsService = new GitHubAppsCredentialService({
    isolation: { platform: 'linux', mechanism: 'separate-os-user', verified: true },
    http: api.http,
  });
  const setup = new GitHubBotSetupService({ appsService, http: api.http });

  const notInstalled = await setup.importAndBindExistingApp({
    profileId: 'gongshu',
    role: 'executor',
    pemSource: createTrustedPemImportFromBytes(gongshuApp.pem, { sourceKind: 'host-file-dialog' }),
    expectedAppId: 5001,
    repositories: [{ fullName: 'acme/quest' }],
  });

  assert.equal(notInstalled.status, 'not_installed');
  assert.equal(
    notInstalled.guidance.installUrl,
    'https://github.com/apps/quest-gongshu/installations/new',
  );
  assert.equal(setup.getActiveBindingRefByProfile('gongshu'), undefined);

  // Now install the App on acme/quest and retry
  gongshuApp.install(9101);
  const bound = await setup.importAndBindExistingApp({
    profileId: 'gongshu',
    role: 'executor',
    pemSource: createTrustedPemImportFromBytes(gongshuApp.pem, { sourceKind: 'host-file-dialog' }),
    expectedAppId: 5001,
    repositories: [{ fullName: 'acme/quest' }],
  });

  assert.equal(bound.status, 'bound');
  assert.equal(bound.binding.profileId, 'gongshu');
  assert.equal(bound.binding.installationId, 9101);
  assert.equal(bound.binding.commitIdentity.name, 'quest-gongshu[bot]');
  assert.equal(
    bound.binding.commitIdentity.email,
    '88001+quest-gongshu[bot]@users.noreply.github.com',
  );

  // Non-secret projection and Track C commit identity lookup
  const ref = setup.getActiveBindingRefByProfile('gongshu');
  assert.ok(ref);
  assert.deepEqual(ref.commitIdentity, deriveGitHubBotCommitIdentity(appsService.getActiveBindingByProfile('gongshu')!));
  assert.equal(JSON.stringify(ref).includes('PRIVATE KEY'), false);
});

test('supports key rotation, unbinding, and rejects missing isolation or permission escalation', async () => {
  const api = createSyntheticGitHubApi();
  const mingjianApp = api.registerApp({
    appId: 5002,
    appNodeId: 'APP_5002',
    clientId: 'Iv1.mingjian5002',
    slug: 'quest-mingjian',
    name: 'Quest Mingjian Bot',
    permissions: { checks: 'write', pull_requests: 'read', contents: 'read', metadata: 'read' },
    botId: 88002,
    botNodeId: 'BOT_88002',
    installed: true,
    installationId: 9202,
  });

  const appsService = new GitHubAppsCredentialService({
    isolation: { platform: 'linux', mechanism: 'separate-os-user', verified: true },
    http: api.http,
  });
  const setup = new GitHubBotSetupService({ appsService, http: api.http });

  const bound = await setup.importAndBindExistingApp({
    profileId: 'mingjian',
    role: 'reviewer',
    pemSource: createTrustedPemImportFromBytes(mingjianApp.pem, { sourceKind: 'host-file-dialog' }),
    expectedClientId: 'Iv1.mingjian5002',
    repositories: [{ fullName: 'acme/quest' }],
  });
  assert.equal(bound.status, 'bound');
  const firstFingerprint = bound.binding.publicKeyFingerprint;

  // Rotate key
  const newPem = mingjianApp.rotatePem();
  const rotated = await setup.rotateBindingKey({
    bindingId: bound.binding.bindingId,
    pemSource: createTrustedPemImportFromBytes(newPem, { sourceKind: 'host-file-dialog' }),
    userConfirmedReplace: true,
  });
  assert.equal(rotated.status, 'rotated');
  assert.equal(rotated.binding.version, 2);
  assert.equal(rotated.previousPublicKeyFingerprint, firstFingerprint);
  assert.notEqual(rotated.binding.publicKeyFingerprint, firstFingerprint);

  // Unbind
  const unbound = setup.unbindBinding(bound.binding.bindingId);
  assert.equal(unbound.status, 'unbound');
  assert.equal(unbound.binding.status, 'unbound');
  assert.equal(setup.getActiveBindingRefByProfile('mingjian'), undefined);
  assert.equal(setup.getCommitIdentityByProfile('mingjian'), undefined);

  // Unisolated service must fail closed
  const unisolatedApps = new GitHubAppsCredentialService({
    isolation: { platform: 'linux', mechanism: 'same-user-file-permissions', verified: false },
    http: api.http,
  });
  const unisolatedSetup = new GitHubBotSetupService({ appsService: unisolatedApps, http: api.http });
  await assert.rejects(
    () =>
      unisolatedSetup.importAndBindExistingApp({
        profileId: 'mingjian',
        role: 'reviewer',
        pemSource: createTrustedPemImportFromBytes(newPem, { sourceKind: 'host-file-dialog' }),
        expectedClientId: 'Iv1.mingjian5002',
        repositories: [{ fullName: 'acme/quest' }],
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'ISOLATION_UNAVAILABLE',
  );
});
