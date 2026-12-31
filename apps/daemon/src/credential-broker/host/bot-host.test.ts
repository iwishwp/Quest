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

test('B1 regression: omitting isHighRiskHumanVerified fails closed for import/replace/rotate/unbind even when routine humanVerified is true', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true, compiled.ok ? '' : compiled.reason);
  const helperBinaryPath = compiled.binaryPath;
  const dir = mkdtempSync(path.join(tmpdir(), 'quest-bot-b1-'));
  const socketPath = path.join(dir, 'bot.sock');
  const pemPath = path.join(dir, 'gongshu.pem');

  const api = createSyntheticBotPlatform();
  const gongshuApp = api.registerApp({
    appId: 7101,
    appNodeId: 'APP_7101',
    clientId: 'Iv1.gongshu7101',
    slug: 'quest-gongshu-b1',
    name: 'Quest Gongshu B1',
    permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    botId: 77101,
    botNodeId: 'BOT_77101',
  });
  writeFileSync(pemPath, gongshuApp.pem, { mode: 0o600 });

  // Intentionally omit `isHighRiskHumanVerified`, while routine `humanVerified: true` and live session are active.
  const host = await startIsolatedGitHubBotHost({
    socketPath,
    helperBinaryPath,
    http: api.http,
    evaluatePeerPolicy: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
    resolvePeerSession: () => ({ sessionId: 'sess-routine', initiatorId: 'human-1' }),
    isSessionLive: () => true,
  });

  try {
    const client = createDesktopGitHubBotServiceAdapter({
      platform: 'linux',
      linux: { socketPath, helperBinaryPath, forbidSameUid: false },
    });

    // Routine status read is allowed
    const status = await client.getStatus({ platform: 'linux' });
    assert.equal(status.state, 'ready');
    assert.equal(status.reason, 'ok');

    // High-risk import/replace MUST be denied even with userConfirmedReplace: true
    const importRes = await client.importAndBind(
      {
        profileId: 'gongshu',
        role: 'executor',
        appId: 7101,
        repositories: ['acme/quest'],
        userConfirmedReplace: true,
        hostSelectedPemPath: pemPath,
      },
      { platform: 'linux' },
    );
    assert.equal(importRes.status, 'locked');
    assert.equal(importRes.code, 'human_verification_required');
    assert.equal(host.getBindingRefForProfile('gongshu'), undefined);

    // High-risk rotate and unbind MUST also fail closed
    const rotateRes = await client.rotateKey(
      {
        bindingId: 'ghapp_nonexistent',
        profileId: 'gongshu',
        userConfirmedReplace: true,
        hostSelectedPemPath: pemPath,
      },
      { platform: 'linux' },
    );
    assert.equal(rotateRes.status, 'locked');

    const unbindRes = await client.unbind(
      {
        bindingId: 'ghapp_nonexistent',
        profileId: 'gongshu',
      },
      { platform: 'linux' },
    );
    assert.equal(unbindRes.status, 'locked');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B2 regression: mid-flight session revoke, initiator switch, isolation loss, and host close block commit and preserve old binding', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true, compiled.ok ? '' : compiled.reason);
  const helperBinaryPath = compiled.binaryPath;
  const dir = mkdtempSync(path.join(tmpdir(), 'quest-bot-b2-'));
  const socketPath = path.join(dir, 'bot.sock');
  const pem1Path = path.join(dir, 'gongshu-v1.pem');
  const pem2Path = path.join(dir, 'gongshu-v2.pem');

  const api = createSyntheticBotPlatform();
  const gongshuApp = api.registerApp({
    appId: 7201,
    appNodeId: 'APP_7201',
    clientId: 'Iv1.gongshu7201',
    slug: 'quest-gongshu-b2',
    name: 'Quest Gongshu B2',
    permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    botId: 77201,
    botNodeId: 'BOT_77201',
  });
  writeFileSync(pem1Path, gongshuApp.pem, { mode: 0o600 });

  let pauseOnTokenExchange: (() => Promise<void>) | null = null;
  const gatedHttp: GitHubHttpClient = async (req) => {
    if (req.method === 'POST' && req.url.includes('/access_tokens') && pauseOnTokenExchange) {
      const hook = pauseOnTokenExchange;
      pauseOnTokenExchange = null;
      await hook();
    }
    return api.http(req);
  };

  let isolationAllowed = true;
  let currentSession = { sessionId: 'sess-A', initiatorId: 'human-A' };
  let sessionLive = true;
  let highRiskAllowed = true;

  const host = await startIsolatedGitHubBotHost({
    socketPath,
    helperBinaryPath,
    http: gatedHttp,
    evaluatePeerPolicy: () =>
      isolationAllowed
        ? { allowed: true, reason: 'ok', humanVerified: true }
        : { allowed: false, reason: 'isolation_unverified', humanVerified: false },
    isHighRiskHumanVerified: () => highRiskAllowed,
    resolvePeerSession: () => currentSession,
    isSessionLive: () => sessionLive,
  });

  const client = createDesktopGitHubBotServiceAdapter({
    platform: 'linux',
    linux: { socketPath, helperBinaryPath, forbidSameUid: false },
  });

  try {
    // 1. Mid-flight session revoke during initial import_bind -> MUST NOT create binding
    let releaseRevoke!: () => void;
    const hitRevoke = new Promise<void>((resolve) => {
      pauseOnTokenExchange = () => {
        resolve();
        return new Promise<void>((r) => {
          releaseRevoke = r;
        });
      };
    });
    const pendingImport = client.importAndBind(
      {
        profileId: 'gongshu',
        role: 'executor',
        appId: 7201,
        repositories: ['acme/quest'],
        hostSelectedPemPath: pem1Path,
      },
      { platform: 'linux' },
    );
    await hitRevoke;
    host.revokeSession('sess-A');
    releaseRevoke();
    const revokedImportRes = await pendingImport;
    assert.equal(revokedImportRes.status, 'locked');
    assert.equal(host.getBindingRefForProfile('gongshu'), undefined);

    // 2. Positive control: fresh session binds cleanly
    currentSession = { sessionId: 'sess-B', initiatorId: 'human-A' };
    const boundRes = await client.importAndBind(
      {
        profileId: 'gongshu',
        role: 'executor',
        appId: 7201,
        repositories: ['acme/quest'],
        hostSelectedPemPath: pem1Path,
      },
      { platform: 'linux' },
    );
    assert.equal(boundRes.status, 'bound');
    const originalBindingId = boundRes.binding.bindingId;
    const originalFingerprint = boundRes.binding.publicKeyFingerprint;

    // Prepare v2 PEM for rotation tests
    const pem2 = gongshuApp.rotatePem();
    writeFileSync(pem2Path, pem2, { mode: 0o600 });

    // 3. Mid-flight initiator switch (human-A -> human-B) during rotate_key -> old binding stays intact
    let releaseSwitch!: () => void;
    const hitSwitch = new Promise<void>((resolve) => {
      pauseOnTokenExchange = () => {
        resolve();
        return new Promise<void>((r) => {
          releaseSwitch = r;
        });
      };
    });
    const pendingRotateSwitch = client.rotateKey(
      {
        bindingId: originalBindingId,
        profileId: 'gongshu',
        userConfirmedReplace: true,
        hostSelectedPemPath: pem2Path,
      },
      { platform: 'linux' },
    );
    await hitSwitch;
    currentSession = { sessionId: 'sess-B', initiatorId: 'human-B' };
    releaseSwitch();
    const switchRes = await pendingRotateSwitch;
    assert.equal(switchRes.status, 'locked');
    const afterSwitch = host.getBindingRefForProfile('gongshu');
    assert.equal(afterSwitch?.version, 1);
    assert.equal(afterSwitch?.publicKeyFingerprint, originalFingerprint);

    // 4. Mid-flight isolation loss during rotate_key -> old binding stays intact
    currentSession = { sessionId: 'sess-B', initiatorId: 'human-A' };
    let releaseIso!: () => void;
    const hitIso = new Promise<void>((resolve) => {
      pauseOnTokenExchange = () => {
        resolve();
        return new Promise<void>((r) => {
          releaseIso = r;
        });
      };
    });
    const pendingRotateIso = client.rotateKey(
      {
        bindingId: originalBindingId,
        profileId: 'gongshu',
        userConfirmedReplace: true,
        hostSelectedPemPath: pem2Path,
      },
      { platform: 'linux' },
    );
    await hitIso;
    isolationAllowed = false;
    releaseIso();
    const isoRes = await pendingRotateIso;
    assert.equal(isoRes.status, 'unavailable');
    const afterIso = host.getBindingRefForProfile('gongshu');
    assert.equal(afterIso?.version, 1);
    assert.equal(afterIso?.publicKeyFingerprint, originalFingerprint);

    // 5. Positive control: restore isolation and rotate succeeds cleanly
    isolationAllowed = true;
    const rotatedOk = await client.rotateKey(
      {
        bindingId: originalBindingId,
        profileId: 'gongshu',
        userConfirmedReplace: true,
        hostSelectedPemPath: pem2Path,
      },
      { platform: 'linux' },
    );
    assert.equal(rotatedOk.status, 'rotated');
    assert.equal(rotatedOk.binding.version, 2);
    assert.notEqual(rotatedOk.binding.publicKeyFingerprint, originalFingerprint);

    // 6. Mid-flight host.close() during rotate_key -> MUST NOT mutate binding
    const pem3 = gongshuApp.rotatePem();
    const pem3Path = path.join(dir, 'gongshu-v3.pem');
    writeFileSync(pem3Path, pem3, { mode: 0o600 });
    let releaseClose!: () => void;
    const hitClose = new Promise<void>((resolve) => {
      pauseOnTokenExchange = () => {
        resolve();
        return new Promise<void>((r) => {
          releaseClose = r;
        });
      };
    });
    const pendingRotateClose = client.rotateKey(
      {
        bindingId: originalBindingId,
        profileId: 'gongshu',
        userConfirmedReplace: true,
        hostSelectedPemPath: pem3Path,
      },
      { platform: 'linux' },
    );
    await hitClose;
    const closePromise = host.close();
    releaseClose();
    await Promise.allSettled([pendingRotateClose, closePromise]);
    const afterClose = host.getBindingRefForProfile('gongshu');
    assert.equal(afterClose?.version, 2);
    assert.equal(afterClose?.publicKeyFingerprint, rotatedOk.binding.publicKeyFingerprint);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B1: real Unix socket Bot interactive routine verification unlocks getStatus without bypassing high-risk checks or faking uncached success', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Linux SO_PEERCRED test');
    return;
  }
  const compiled = compileLinuxPeerCredHelperForTest();
  if (!compiled.ok) {
    t.skip(`SO_PEERCRED helper compile skipped: ${compiled.reason}`);
    return;
  }

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-bot-b1-verify-'));
  const socketPath = path.join(dir, 'bot.sock');
  const pemPath = path.join(dir, 'gongshu.pem');
  const platform = createSyntheticBotPlatform();
  const gongshuApp = platform.registerApp({
    appId: 9101,
    appNodeId: 'APP_9101',
    clientId: 'Iv1.gongshu9101',
    slug: 'quest-gongshu-b1',
    name: 'Quest Gongshu B1',
    permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    botId: 79101,
    botNodeId: 'BOT_79101',
    installed: true,
    installationId: 9501,
  });
  writeFileSync(pemPath, gongshuApp.pem, { mode: 0o600 });

  let routineCached = false;
  let persistRoutineCache = true;
  let interactiveRoutineOutcome: 'ok' | 'cancelled' | 'denied' = 'cancelled';
  let highRiskOutcome: 'ok' | 'denied' = 'denied';
  let interactiveRoutineCalls = 0;
  let highRiskCalls = 0;
  let invalidationEpoch = 0;

  const isolationGate = {
    async verifyPeerForBotOperation(req: {
      readonly tier: 'routine' | 'high_risk';
      readonly action: string;
      readonly allowUserInteraction?: boolean;
    }) {
      const baseAttestation = {
        attested: true,
        session: {
          sessionId: 'linux-logind:1000:s1',
          initiatorId: 'linux-user:1000:tester',
          desktopSessionId: 's1',
          startTimeTicks: '100',
          subjectPid: process.pid,
          subjectStartTimeTicks: '100',
        },
        assessment: {
          riskLevel: 'mitigated' as const,
          trusted: true,
          requiresOsHumanVerification: true,
          findings: [] as const,
          summary: 'ok',
        },
      };

      const okCoreCheck = (highRiskVerified: boolean) => ({
        allowed: true as const,
        platform: 'linux' as const,
        mode: 'os-isolated' as const,
        highRiskVerified,
      });
      const deniedCoreCheck = {
        allowed: false as const,
        code: 'high_risk_os_auth_required' as const,
        reason: 'human_verification_required',
        remediation: 'verify',
      };

      if (req.tier === 'high_risk') {
        highRiskCalls += 1;
        const ok = highRiskOutcome === 'ok';
        return {
          allowed: ok,
          decision: {
            allowed: ok,
            reason: ok ? ('ok' as const) : ('human_verification_required' as const),
            humanVerified: ok,
          },
          coreCheck: ok ? okCoreCheck(true) : deniedCoreCheck,
          assessment: baseAttestation.assessment,
          attestation: baseAttestation,
          humanVerification: {
            verified: ok,
            backend: 'polkit' as const,
            tier: 'high_risk' as const,
            reason: ok ? ('ok' as const) : ('denied' as const),
          },
          invalidationEpoch,
        };
      }

      if (routineCached) {
        return {
          allowed: true,
          decision: { allowed: true, reason: 'ok' as const, humanVerified: true },
          coreCheck: okCoreCheck(false),
          assessment: baseAttestation.assessment,
          attestation: baseAttestation,
          humanVerification: {
            verified: true,
            backend: 'polkit' as const,
            tier: 'routine' as const,
            reason: 'ok' as const,
            cached: true,
          },
          invalidationEpoch,
        };
      }

      if (!req.allowUserInteraction) {
        return {
          allowed: false,
          decision: {
            allowed: false,
            reason: 'human_verification_required' as const,
            humanVerified: false,
          },
          coreCheck: deniedCoreCheck,
          assessment: baseAttestation.assessment,
          attestation: baseAttestation,
          humanVerification: {
            verified: false,
            backend: 'polkit' as const,
            tier: 'routine' as const,
            reason: 'interaction_required' as const,
          },
          invalidationEpoch,
        };
      }

      interactiveRoutineCalls += 1;
      if (interactiveRoutineOutcome === 'ok') {
        if (persistRoutineCache) {
          routineCached = true;
        }
        return {
          allowed: true,
          decision: { allowed: true, reason: 'ok' as const, humanVerified: true },
          coreCheck: okCoreCheck(false),
          assessment: baseAttestation.assessment,
          attestation: baseAttestation,
          humanVerification: {
            verified: true,
            backend: 'polkit' as const,
            tier: 'routine' as const,
            reason: 'ok' as const,
          },
          invalidationEpoch,
        };
      }

      return {
        allowed: false,
        decision: {
          allowed: false,
          reason: 'human_verification_required' as const,
          humanVerified: false,
        },
        coreCheck: deniedCoreCheck,
        assessment: baseAttestation.assessment,
        attestation: baseAttestation,
        humanVerification: {
          verified: false,
          backend: 'polkit' as const,
          tier: 'routine' as const,
          reason: interactiveRoutineOutcome === 'cancelled' ? ('cancelled' as const) : ('denied' as const),
        },
        invalidationEpoch,
      };
    },
    async reverifyLiveSubjectForBotWrite() {
      return { allowed: true, reason: 'ok' as const };
    },
    invalidateSession() {
      invalidationEpoch += 1;
      routineCached = false;
    },
  };

  const host = await startIsolatedGitHubBotHost({
    socketPath,
    helperBinaryPath: compiled.binaryPath,
    isolationGate,
    http: platform.http,
  });

  const client = createDesktopGitHubBotServiceAdapter({
    platform: 'linux',
    linux: {
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      expectServerUid: process.getuid?.(),
      forbidSameUid: false,
    },
  });

  try {
    // 1. Passive getStatus never triggers interactive verification and advertises interactiveHumanVerificationAvailable: true
    const st1 = await client.getStatus({ platform: 'linux' });
    assert.equal(st1.state, 'locked');
    assert.equal(st1.reason, 'human_verification_required');
    assert.equal(st1.interactiveHumanVerificationAvailable, true);
    assert.equal(interactiveRoutineCalls, 0);

    // 2. Cancelled interactive verification returns cancelled and keeps status locked
    interactiveRoutineOutcome = 'cancelled';
    const cancelledRes = await client.verifyHuman({ platform: 'linux' });
    assert.equal(cancelledRes.status, 'cancelled');
    assert.equal(interactiveRoutineCalls, 1);
    const stAfterCancel = await client.getStatus({ platform: 'linux' });
    assert.equal(stAfterCancel.state, 'locked');
    assert.equal(stAfterCancel.interactiveHumanVerificationAvailable, true);

    // 3. Routine verification with uncached policy (TTL=0) must NOT report fake verified
    interactiveRoutineOutcome = 'ok';
    persistRoutineCache = false;
    const uncachedRes = await client.verifyHuman({ platform: 'linux' });
    assert.equal(uncachedRes.status, 'locked');
    assert.equal(uncachedRes.code, 'routine_verification_not_cached');

    // 4. Retry with cached routine verification succeeds and unlocks getStatus
    persistRoutineCache = true;
    const verifiedRes = await client.verifyHuman({ platform: 'linux' });
    assert.equal(verifiedRes.status, 'verified');
    const stReady = await client.getStatus({ platform: 'linux' });
    assert.equal(stReady.state, 'ready');
    assert.equal(stReady.reason, 'ok');
    assert.equal('interactiveHumanVerificationAvailable' in stReady, false);

    // 5. High-risk import_bind STILL requires independent high_risk check even after routine verifyHuman!
    highRiskOutcome = 'denied';
    const importDenied = await client.importAndBind(
      {
        profileId: 'gongshu',
        role: 'executor',
        appId: 9101,
        repositories: ['acme/quest'],
        hostSelectedPemPath: pemPath,
      },
      { platform: 'linux' },
    );
    assert.equal(importDenied.status, 'locked');
    assert.equal(highRiskCalls, 1);

    // 6. Session revocation immediately locks status and strips interactiveHumanVerificationAvailable
    host.revokeSession('linux-logind:1000:s1');
    const stRevoked = await client.getStatus({ platform: 'linux' });
    assert.equal(stRevoked.state, 'locked');
    assert.equal('interactiveHumanVerificationAvailable' in stRevoked, false);
  } finally {
    await host.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
