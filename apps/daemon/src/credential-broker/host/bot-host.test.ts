import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyGitHubAppJwt } from '../github-apps/jwt.js';
import type { GitHubHttpClient } from '../github-apps/types.js';
import { createDesktopGitHubBotServiceAdapter } from './bot-desktop-client.js';
import { startIsolatedGitHubBotHost } from './bot-host.js';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
} from './linux-peercred.js';

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

function createSyntheticBotPlatform() {
  const owner = { id: 101, node_id: 'U_owner_101', login: 'acme', type: 'User' as const };
  const repo = {
    id: 4001,
    node_id: 'R_repo_4001',
    full_name: 'acme/quest',
    owner,
    archived: false,
    disabled: false,
  };
  const apps = new Map<string, {
    appId: number;
    appNodeId: string;
    clientId: string;
    slug: string;
    name: string;
    publicKey: KeyObject;
    permissions: Record<string, string>;
    botId: number;
    botNodeId: string;
    installed: boolean;
    installationId: number;
  }>();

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
  }) {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rec = {
      ...spec,
      publicKey: pair.publicKey,
      installed: spec.installed ?? true,
      installationId: spec.installationId ?? 9001,
    };
    apps.set(spec.clientId, rec);
    apps.set(String(spec.appId), rec);
    return {
      rec,
      pem: pair.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString(),
      rotatePem() {
        const next = generateKeyPairSync('rsa', { modulusLength: 2048 });
        rec.publicKey = next.publicKey;
        return next.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
      },
    };
  }

  function authJwt(bearer: string) {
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
    const bearer = (req.headers.Authorization ?? '').replace(/^Bearer\s+/, '');
    const app = authJwt(bearer);
    if (!app) return { status: 401, redirected: false, json: async () => ({ message: 'Bad JWT' }) };

    if (req.method === 'GET' && url.pathname === '/app') {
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
      return {
        status: 200,
        redirected: false,
        json: async () =>
          app.installed
            ? [{
              id: app.installationId,
              app_id: app.appId,
              app_slug: app.slug,
              account: owner,
              repository_selection: 'selected',
              permissions: app.permissions,
              suspended_at: null,
            }]
            : [],
      };
    }
    if (req.method === 'GET' && url.pathname === `/users/${encodeURIComponent(`${app.slug}[bot]`)}`) {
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
    if (req.method === 'GET' && url.pathname === `/app/installations/${app.installationId}`) {
      if (!app.installed) return { status: 404, redirected: false, json: async () => ({}) };
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: app.installationId,
          app_id: app.appId,
          app_slug: app.slug,
          account: owner,
          repository_selection: 'selected',
          permissions: app.permissions,
          suspended_at: null,
        }),
      };
    }
    if (req.method === 'POST' && url.pathname === `/app/installations/${app.installationId}/access_tokens`) {
      const body = JSON.parse(req.body ?? '{}') as { permissions?: Record<string, string> };
      return {
        status: 201,
        redirected: false,
        json: async () => ({
          token: 'ghs_synth_bot_token_1234567890',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: body.permissions ?? app.permissions,
          repository_selection: 'selected',
          repositories: [repo],
        }),
      };
    }
    return { status: 404, redirected: false, json: async () => ({}) };
  };

  return { http, registerApp };
}

test('desktop bot client fails closed on missing socket and on win32/darwin', async () => {
  const linuxDefault = createDesktopGitHubBotServiceAdapter({ platform: 'linux' });
  const linuxStatus = await linuxDefault.getStatus({ platform: 'linux' });
  assert.equal(linuxStatus.state, 'unavailable');
  assert.equal(linuxStatus.reason, 'service_missing');
  assert.deepEqual(linuxStatus.bindings, []);

  const winDefault = createDesktopGitHubBotServiceAdapter({ platform: 'win32' });
  const winStatus = await winDefault.getStatus({ platform: 'win32' });
  assert.equal(winStatus.state, 'unavailable');
  assert.equal(winStatus.reason, 'service_missing');

  const macDefault = createDesktopGitHubBotServiceAdapter({ platform: 'darwin' });
  const macStatus = await macDefault.getStatus({ platform: 'darwin' });
  assert.equal(macStatus.state, 'unavailable');
  assert.equal(macStatus.reason, 'service_missing');
});

test('real Unix socket SO_PEERCRED bot host supports bind, rotate, unbind, rejects symlinks and missing high-risk verification', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true, compiled.ok ? '' : compiled.reason);
  const helperBinaryPath = compiled.binaryPath;
  const dir = mkdtempSync(path.join(tmpdir(), 'quest-bot-host-'));
  const socketPath = path.join(dir, 'bot.sock');
  const pemPath = path.join(dir, 'gongshu.pem');
  const rotatedPemPath = path.join(dir, 'gongshu-v2.pem');
  const symlinkPemPath = path.join(dir, 'gongshu-link.pem');

  const api = createSyntheticBotPlatform();
  const gongshuApp = api.registerApp({
    appId: 7001,
    appNodeId: 'APP_7001',
    clientId: 'Iv1.gongshu7001',
    slug: 'quest-gongshu',
    name: 'Quest Gongshu',
    permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    botId: 77001,
    botNodeId: 'BOT_77001',
  });
  writeFileSync(pemPath, gongshuApp.pem, { mode: 0o600 });
  symlinkSync(pemPath, symlinkPemPath);

  let highRiskVerified = false;
  let sessionLive = true;

  const host = await startIsolatedGitHubBotHost({
    socketPath,
    helperBinaryPath,
    http: api.http,
    evaluatePeerPolicy: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
    isHighRiskHumanVerified: () => highRiskVerified,
    resolvePeerSession: () => ({ sessionId: 'sess-1', initiatorId: 'human-1' }),
    isSessionLive: () => sessionLive,
  });

  try {
    const client = createDesktopGitHubBotServiceAdapter({
      platform: 'linux',
      linux: {
        socketPath,
        helperBinaryPath,
        forbidSameUid: false,
      },
    });

    const initialStatus = await client.getStatus({ platform: 'linux' });
    assert.equal(initialStatus.state, 'ready');
    assert.equal(initialStatus.reason, 'ok');
    assert.equal(initialStatus.bindings.length, 0);

    // High-risk verification missing => locked
    const lockedRes = await client.importAndBind(
      {
        profileId: 'gongshu',
        role: 'executor',
        appId: 7001,
        repositories: ['acme/quest'],
        hostSelectedPemPath: pemPath,
      },
      { platform: 'linux' },
    );
    assert.equal(lockedRes.status, 'locked');

    // Enable high-risk verification
    highRiskVerified = true;

    // Symlink PEM must be rejected
    const symlinkRes = await client.importAndBind(
      {
        profileId: 'gongshu',
        role: 'executor',
        appId: 7001,
        repositories: ['acme/quest'],
        hostSelectedPemPath: symlinkPemPath,
      },
      { platform: 'linux' },
    );
    assert.equal(symlinkRes.status, 'rejected');
    assert.equal(symlinkRes.code, 'UNTRUSTED_PEM_SOURCE');

    // Valid bind
    const boundRes = await client.importAndBind(
      {
        profileId: 'gongshu',
        role: 'executor',
        appId: 7001,
        repositories: ['acme/quest'],
        hostSelectedPemPath: pemPath,
      },
      { platform: 'linux' },
    );
    assert.equal(boundRes.status, 'bound');
    assert.equal(boundRes.binding.profileId, 'gongshu');
    assert.equal(boundRes.binding.commitIdentity.name, 'quest-gongshu[bot]');
    assert.equal(
      boundRes.binding.commitIdentity.email,
      '77001+quest-gongshu[bot]@users.noreply.github.com',
    );
    assert.equal(JSON.stringify(boundRes).includes('PRIVATE KEY'), false);
    assert.equal(JSON.stringify(boundRes).includes(pemPath), false);

    // Verify Track C direct lookups on host
    assert.equal(host.getCommitIdentityForProfile('gongshu')?.email, '77001+quest-gongshu[bot]@users.noreply.github.com');

    // Rotate key
    const pemV2 = gongshuApp.rotatePem();
    writeFileSync(rotatedPemPath, pemV2, { mode: 0o600 });
    const rotateRes = await client.rotateKey(
      {
        bindingId: boundRes.binding.bindingId,
        profileId: 'gongshu',
        userConfirmedReplace: true,
        hostSelectedPemPath: rotatedPemPath,
      },
      { platform: 'linux' },
    );
    assert.equal(rotateRes.status, 'rotated');
    assert.equal(rotateRes.binding.version, 2);
    assert.notEqual(rotateRes.binding.publicKeyFingerprint, boundRes.binding.publicKeyFingerprint);

    // Unbind
    const unbindRes = await client.unbind(
      {
        bindingId: boundRes.binding.bindingId,
        profileId: 'gongshu',
      },
      { platform: 'linux' },
    );
    assert.equal(unbindRes.status, 'unbound');
    assert.equal(host.getBindingRefForProfile('gongshu'), undefined);

    // Revoked session => locked
    sessionLive = false;
    const afterRevoke = await client.getStatus({ platform: 'linux' });
    assert.equal(afterRevoke.state, 'locked');
    assert.equal(afterRevoke.reason, 'human_verification_required');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
