import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DesktopGitHubBotCoordinator,
  parseGitHubBotImportInput,
  type GitHubBotBindingRef,
  type IsolatedGitHubBotService,
} from './github-bot-coordinator.js';
import { loadDesktopIsolatedGitHubBotService } from './isolated-github-bot-bridge.js';

const SAMPLE_BINDING: GitHubBotBindingRef = {
  bindingId: 'ghapp_test_1',
  version: 1,
  profileId: 'gongshu',
  role: 'executor',
  status: 'active',
  appId: 7001,
  appNodeId: 'APP_7001',
  clientId: 'Iv1.gongshu7001',
  appSlug: 'quest-gongshu',
  appName: 'Quest Gongshu',
  ownerLogin: 'acme',
  ownerNodeId: 'U_acme',
  installationId: 9001,
  installationAccountLogin: 'acme',
  installationAccountNodeId: 'U_acme',
  repositorySelection: 'selected',
  repositories: [{ id: 4001, nodeId: 'R_4001', fullName: 'acme/quest' }],
  permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
  publicKeyFingerprint: `sha256:${'a'.repeat(64)}`,
  commitIdentity: {
    name: 'quest-gongshu[bot]',
    email: '77001+quest-gongshu[bot]@users.noreply.github.com',
    botId: 77001,
    botNodeId: 'BOT_77001',
    botLogin: 'quest-gongshu[bot]',
  },
  createdAt: '2026-12-30T00:00:00.000Z',
  updatedAt: '2026-12-30T00:00:00.000Z',
  originalFileReminder: '本地导入不会删除原 PEM 文件；如需撤销旧密钥，请前往 GitHub App 设置手动撤销。',
};

test('parseGitHubBotImportInput rejects renderer-supplied PEM text or file paths', () => {
  assert.equal(
    parseGitHubBotImportInput({
      profileId: 'gongshu',
      role: 'executor',
      appId: 7001,
      repositories: ['acme/quest'],
      hostSelectedPemPath: '/tmp/evil.pem',
    }),
    null,
  );
  assert.equal(
    parseGitHubBotImportInput({
      profileId: 'gongshu',
      role: 'executor',
      appId: 7001,
      repositories: ['acme/quest'],
      pem: '-----BEGIN RSA PRIVATE KEY-----',
    }),
    null,
  );
  const ok = parseGitHubBotImportInput({
    profileId: 'gongshu',
    role: 'executor',
    appId: 7001,
    repositories: ['acme/quest'],
  });
  assert.ok(ok);
  assert.equal(ok.profileId, 'gongshu');
});

test('coordinator fails closed when service is missing and never opens native file dialog', async () => {
  let pickerOpened = false;
  const coordinator = new DesktopGitHubBotCoordinator({
    platform: 'linux',
    service: null,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess-1',
    selectPemFile: async () => {
      pickerOpened = true;
      return '/tmp/never.pem';
    },
  });

  const status = await coordinator.getGitHubBotStatus();
  assert.equal(status.state, 'unavailable');
  assert.equal(status.reason, 'service_missing');
  assert.deepEqual(status.bindings, []);

  const res = await coordinator.importAndBind({
    profileId: 'gongshu',
    role: 'executor',
    appId: 7001,
    repositories: ['acme/quest'],
  });
  assert.equal(res.status, 'unavailable');
  assert.equal(pickerOpened, false);
});

test('coordinator opens native PEM picker, forwards hostSelectedPemPath to isolated service, and returns non-secret binding ref', async () => {
  let capturedPemPath: string | undefined;
  const service: IsolatedGitHubBotService = {
    async getStatus() {
      return { platform: 'linux', state: 'ready', reason: 'ok', bindings: [] };
    },
    async importAndBind(payload) {
      capturedPemPath = payload.hostSelectedPemPath;
      return { status: 'bound', binding: SAMPLE_BINDING };
    },
    async rotateKey(payload) {
      capturedPemPath = payload.hostSelectedPemPath;
      return {
        status: 'rotated',
        binding: { ...SAMPLE_BINDING, version: 2, publicKeyFingerprint: `sha256:${'b'.repeat(64)}` },
        previousPublicKeyFingerprint: SAMPLE_BINDING.publicKeyFingerprint,
        gitHubRevocationPrompt: '请前往 GitHub App 设置撤销旧密钥',
      };
    },
    async unbind() {
      return {
        status: 'unbound',
        binding: { ...SAMPLE_BINDING, status: 'unbound' },
        gitHubRevocationPrompt: '已完成本地解绑',
      };
    },
  };

  const coordinator = new DesktopGitHubBotCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess-1',
    selectPemFile: async () => '/tmp/host-selected-synth.pem',
  });

  const bound = await coordinator.importAndBind({
    profileId: 'gongshu',
    role: 'executor',
    appId: 7001,
    repositories: ['acme/quest'],
  });
  assert.equal(bound.status, 'bound');
  assert.equal(capturedPemPath, '/tmp/host-selected-synth.pem');
  assert.equal(JSON.stringify(bound).includes('/tmp/host-selected-synth.pem'), false);
  assert.equal(bound.binding.commitIdentity.email, '77001+quest-gongshu[bot]@users.noreply.github.com');

  const rotated = await coordinator.rotateKey({
    bindingId: 'ghapp_test_1',
    profileId: 'gongshu',
    userConfirmedReplace: true,
  });
  assert.equal(rotated.status, 'rotated');
  assert.equal(rotated.binding.version, 2);

  const unbound = await coordinator.unbind({
    bindingId: 'ghapp_test_1',
    profileId: 'gongshu',
  });
  assert.equal(unbound.status, 'unbound');
});

test('coordinator cancels cleanly when user cancels native PEM picker', async () => {
  let serviceCalled = false;
  const service: IsolatedGitHubBotService = {
    async getStatus() {
      return { platform: 'linux', state: 'ready', reason: 'ok', bindings: [] };
    },
    async importAndBind() {
      serviceCalled = true;
      return { status: 'bound', binding: SAMPLE_BINDING };
    },
    async rotateKey() {
      return { status: 'failed' };
    },
    async unbind() {
      return { status: 'failed' };
    },
  };

  const coordinator = new DesktopGitHubBotCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess-1',
    selectPemFile: async () => null,
  });

  const res = await coordinator.importAndBind({
    profileId: 'gongshu',
    role: 'executor',
    appId: 7001,
    repositories: ['acme/quest'],
  });
  assert.equal(res.status, 'cancelled');
  assert.equal(serviceCalled, false);
});

test('loadDesktopIsolatedGitHubBotService loads built client and fails closed by default', async () => {
  const service = await loadDesktopIsolatedGitHubBotService({ platform: 'linux' });
  assert.ok(service);
  const status = (await service.getStatus({ platform: 'linux' })) as { state: string; reason: string };
  assert.equal(status.state, 'unavailable');
  assert.equal(status.reason, 'service_missing');
  const verifyRes = (await service.verifyHuman?.({ platform: 'linux' })) as { status: string };
  assert.equal(verifyRes.status, 'unavailable');
});

test('B1: coordinator surfaces interactiveHumanVerificationAvailable strictly on locked+live session, re-reads after verifyHuman, and blocks uncached/revoked/late results', async () => {
  let activeSessionId: string | undefined = 'sess-A';
  let sessionValid = true;
  let windowAlive = true;
  let unlocked = false;
  let verifyCalls = 0;
  let verifyHandler: () => Promise<unknown> = async () => ({ status: 'cancelled' });

  const service: IsolatedGitHubBotService = {
    async getStatus() {
      if (unlocked) {
        return {
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          bindings: [],
          interactiveHumanVerificationAvailable: true, // MUST be stripped on ready
        };
      }
      return {
        platform: 'linux',
        state: 'locked',
        reason: 'human_verification_required',
        bindings: [],
        interactiveHumanVerificationAvailable: true,
      };
    },
    async verifyHuman() {
      verifyCalls += 1;
      return verifyHandler();
    },
    async importAndBind() {
      return { status: 'locked' };
    },
    async rotateKey() {
      return { status: 'locked' };
    },
    async unbind() {
      return { status: 'locked' };
    },
  };

  const coordinator = new DesktopGitHubBotCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => windowAlive,
    getActiveSessionId: () => activeSessionId,
    verifyActiveSession: async () => ({ valid: sessionValid, sessionId: activeSessionId }),
    selectPemFile: async () => null,
  });

  // 1. Passive getStatus never triggers verifyHuman and surfaces interactive flag when session is live
  const stLocked = await coordinator.getGitHubBotStatus();
  assert.equal(stLocked.state, 'locked');
  assert.equal(stLocked.interactiveHumanVerificationAvailable, true);
  assert.equal(verifyCalls, 0);

  // 2. Without live session, interactiveHumanVerificationAvailable is stripped and verifyHuman fails closed
  sessionValid = false;
  const stNoSession = await coordinator.getGitHubBotStatus();
  assert.equal(stNoSession.state, 'locked');
  assert.equal('interactiveHumanVerificationAvailable' in stNoSession, false);
  const verifyNoSession = await coordinator.verifyHuman();
  assert.equal(verifyNoSession.status, 'locked');
  assert.equal(verifyCalls, 0);

  // 3. Cancelled verifyHuman stays locked; uncached verifyHuman (getStatus still locked) does NOT fake success
  sessionValid = true;
  verifyHandler = async () => ({ status: 'cancelled', message: '用户取消' });
  const cancelled = await coordinator.verifyHuman();
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(verifyCalls, 1);

  verifyHandler = async () => ({ status: 'verified' }); // unlocked stays false -> uncached!
  const uncached = await coordinator.verifyHuman();
  assert.equal(uncached.status, 'locked');
  assert.equal(uncached.code, 'routine_verification_not_cached');

  // 4. Mid-flight session invalidation discards late verified response
  let releaseLate!: () => void;
  const hitLate = new Promise<void>((r) => {
    verifyHandler = async () => {
      r();
      await new Promise<void>((res) => {
        releaseLate = res;
      });
      unlocked = true;
      return { status: 'verified' };
    };
  });
  const pendingLate = coordinator.verifyHuman();
  await hitLate;
  // Concurrent duplicate call must be rejected while in-flight
  const dup = await coordinator.verifyHuman();
  assert.equal(dup.status, 'failed');
  assert.equal(dup.code, 'VERIFY_IN_PROGRESS');

  coordinator.handleSessionInvalidated();
  releaseLate();
  const lateResult = await pendingLate;
  assert.equal(lateResult.status, 'cancelled');

  // 5. Positive control: valid retry unlocks status and strips interactiveHumanVerificationAvailable on ready
  unlocked = false;
  verifyHandler = async () => {
    unlocked = true;
    return { status: 'verified' };
  };
  const okRes = await coordinator.verifyHuman();
  assert.equal(okRes.status, 'verified');
  const stReady = await coordinator.getGitHubBotStatus();
  assert.equal(stReady.state, 'ready');
  assert.equal('interactiveHumanVerificationAvailable' in stReady, false);

  windowAlive = false;
});

test('B1 concurrency & session-switch regression: Promise.all invokes verifyHuman once, silent A->B switches in precheck/ready/postStatus never pass, and retry succeeds cleanly', async () => {
  let activeSessionId = 'sess-A';
  let unlocked = false;
  let verifyCalls = 0;
  let onGetStatus: (() => Promise<void>) | undefined;

  const service: IsolatedGitHubBotService = {
    async getStatus() {
      if (onGetStatus) {
        await onGetStatus();
      }
      return unlocked
        ? { platform: 'linux', state: 'ready', reason: 'ok', bindings: [] }
        : {
            platform: 'linux',
            state: 'locked',
            reason: 'human_verification_required',
            bindings: [],
            interactiveHumanVerificationAvailable: true,
          };
    },
    async verifyHuman() {
      verifyCalls += 1;
      unlocked = true;
      return { status: 'verified' };
    },
    async importAndBind() {
      return { status: 'locked' };
    },
    async rotateKey() {
      return { status: 'locked' };
    },
    async unbind() {
      return { status: 'locked' };
    },
  };

  const coordinator = new DesktopGitHubBotCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSessionId,
    verifyActiveSession: async () => ({ valid: true, sessionId: activeSessionId }),
    selectPemFile: async () => null,
  });

  // 1. Concurrent Promise.all([verifyHuman(), verifyHuman()]) MUST invoke service.verifyHuman strictly once
  const [r1, r2] = await Promise.all([coordinator.verifyHuman(), coordinator.verifyHuman()]);
  assert.equal(verifyCalls, 1);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, ['failed', 'verified']);
  assert.equal(r1.status === 'failed' ? r1.code : r2.code, 'VERIFY_IN_PROGRESS');

  // 2. Silent A->B session switch (no epoch bump) during initial precheck getStatus (locked) MUST NOT prompt B
  unlocked = false;
  verifyCalls = 0;
  activeSessionId = 'sess-A';
  onGetStatus = async () => {
    activeSessionId = 'sess-B';
    onGetStatus = undefined;
  };
  const switchedInLockedPrecheck = await coordinator.verifyHuman();
  assert.equal(switchedInLockedPrecheck.status, 'locked');
  assert.equal(verifyCalls, 0);

  // 3. Silent A->B session switch during initial precheck getStatus (ready fast-path) MUST NOT return verified for B
  unlocked = true;
  activeSessionId = 'sess-A';
  onGetStatus = async () => {
    activeSessionId = 'sess-B';
    onGetStatus = undefined;
  };
  const switchedInReadyPrecheck = await coordinator.verifyHuman();
  assert.equal(switchedInReadyPrecheck.status, 'locked');
  assert.equal(verifyCalls, 0);

  // 4. Silent A->B session switch during final postStatus getStatus MUST NOT return A's verified to B
  unlocked = false;
  verifyCalls = 0;
  activeSessionId = 'sess-A';
  let statusCallCount = 0;
  onGetStatus = async () => {
    statusCallCount += 1;
    if (statusCallCount === 2) {
      activeSessionId = 'sess-B';
      onGetStatus = undefined;
    }
  };
  const switchedInPostStatus = await coordinator.verifyHuman();
  assert.equal(verifyCalls, 1);
  assert.equal(switchedInPostStatus.status, 'locked');

  // 5. After failure/switch, verifyInFlight is cleanly released and valid retry on sess-B succeeds
  unlocked = false;
  verifyCalls = 0;
  onGetStatus = undefined;
  activeSessionId = 'sess-B';
  const retryOnB = await coordinator.verifyHuman();
  assert.equal(retryOnB.status, 'verified');
  assert.equal(verifyCalls, 1);
});

test('Desktop coordinator -> real bot-host Unix socket IPC: broker_staged protected confirmation, cancel without delete, import, rotate, unbind, and rejection cases', { skip: process.platform !== 'linux' }, async () => {
  const { generateKeyPairSync, randomBytes } = await import('node:crypto');
  const { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { fileURLToPath, pathToFileURL } = await import('node:url');

  const daemonHostDistUrl = pathToFileURL(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../daemon/dist/credential-broker/host/index.js',
    ),
  ).href;

  const hostMod = (await import(daemonHostDistUrl)) as {
    compileLinuxPeerCredHelperForTest: () => { ok: boolean; binaryPath?: string };
    cleanupCachedLinuxPeerCredHelper: () => void;
    parseLinuxBrokerHostCliArgs: (argv: readonly string[]) => unknown;
    startStandaloneLinuxBrokerService: (config: unknown, opts: unknown) => Promise<{
      readiness: { botHost: { enabled: boolean } };
      close: () => Promise<void>;
    }>;
    createDesktopGitHubBotServiceAdapter: (opts: unknown) => unknown;
  };

  const compiled = hostMod.compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);
  const helperBin = compiled.binaryPath!;

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-desktop-bot-ipc-'));
  const secretDir = mkdtempSync(path.join(tmpdir(), 'quest-desktop-bot-secrets-'));
  const stagingDir = mkdtempSync(path.join(tmpdir(), 'quest-desktop-bot-staging-'));
  chmodSync(dir, 0o700);
  chmodSync(secretDir, 0o700);
  chmodSync(stagingDir, 0o700);

  const masterKeyFile = path.join(dir, 'master.key');
  writeFileSync(masterKeyFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  chmodSync(masterKeyFile, 0o600);

  const authSocket = path.join(dir, 'auth.sock');
  const botSocket = path.join(dir, 'bot.sock');
  const brokerUid = process.getuid!();
  const desktopUid = brokerUid + 1;

  const { privateKey: key1 } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem1 = key1.export({ type: 'pkcs1', format: 'pem' }).toString();
  const { privateKey: key2 } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem2 = key2.export({ type: 'pkcs1', format: 'pem' }).toString();

  const botFetchImpl = async (input: string) => {
    const url = new URL(input);
    const respond = (status: number, body: unknown) => ({
      status,
      redirected: false,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
      async text() {
        return JSON.stringify(body);
      },
    });
    if (url.pathname === '/app') {
      return respond(200, {
        id: 7001,
        node_id: 'APP_node_7001',
        client_id: 'Iv1.7001gongshu',
        slug: 'gongshu-ai',
        name: 'Gongshu AI',
        owner: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
        permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
      });
    }
    if (url.pathname === '/users/gongshu-ai%5Bbot%5D') {
      return respond(200, {
        id: 9001,
        node_id: 'BOT_node_9001',
        login: 'gongshu-ai[bot]',
        type: 'Bot',
      });
    }
    if (url.pathname === '/app/installations/88001') {
      return respond(200, {
        id: 88001,
        app_id: 7001,
        app_slug: 'gongshu-ai',
        suspended_at: null,
        repository_selection: 'selected',
        account: { id: 101, node_id: 'U_owner_101', login: 'alice', type: 'User' },
        permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
      });
    }
    if (url.pathname === '/app/installations/88001/access_tokens') {
      return respond(201, {
        token: `ghs_${randomBytes(12).toString('hex')}`,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        repository_selection: 'selected',
        permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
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

  let allowHighRiskGate = true;
  const syntheticGate = {
    async verifyPeerForBotOperation(req: { tier: string; highRiskOperation?: string }) {
      const isHighRisk = req.highRiskOperation !== undefined || req.tier === 'high_risk';
      if (isHighRisk && !allowHighRiskGate) {
        return Object.freeze({
          allowed: false,
          decision: { allowed: false, reason: 'human_verification_required', humanVerified: false },
          coreCheck: {
            allowed: false,
            code: 'high_risk_os_auth_required',
            reason: 'high_risk_denied',
            remediation: 'verify',
          },
          assessment: {
            riskLevel: 'mitigated',
            trusted: true,
            requiresOsHumanVerification: true,
            findings: [],
            summary: 'denied',
          },
          attestation: { attested: true, assessment: { riskLevel: 'mitigated', trusted: true, requiresOsHumanVerification: true, findings: [], summary: 'denied' } },
          invalidationEpoch: 0,
        });
      }
      return Object.freeze({
        allowed: true,
        decision: { allowed: true, reason: 'ok', humanVerified: true },
        coreCheck: { allowed: true, platform: 'linux', mode: 'os-isolated', highRiskVerified: isHighRisk },
        assessment: { riskLevel: 'mitigated', trusted: true, requiresOsHumanVerification: false, findings: [], summary: 'ok' },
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
          assessment: { riskLevel: 'mitigated', trusted: true, requiresOsHumanVerification: false, findings: [], summary: 'ok' },
        },
        invalidationEpoch: 0,
      });
    },
    async reverifyLiveSubjectForBotWrite() {
      return Object.freeze({ allowed: true, reason: 'ok' });
    },
    invalidateSession() {},
  };

  const config = hostMod.parseLinuxBrokerHostCliArgs([
    '--auth-socket', authSocket,
    '--bot-socket', botSocket,
    '--bot-pem-staging-dir', stagingDir,
    '--enable-github-bot-transport',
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

  const service = await hostMod.startStandaloneLinuxBrokerService(config, {
    securityDeps: {
      platform: 'linux',
      currentUid: brokerUid,
      statPath(targetPath: string) {
        const rootFiles = new Set([helperBin, '/usr/lib/quest/quest-desktop', '/usr/bin/loginctl', '/usr/bin/pkcheck']);
        if (rootFiles.has(targetPath)) {
          return { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100755, uid: 0 };
        }
        if (targetPath === secretDir || targetPath === stagingDir) {
          return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040700, uid: brokerUid };
        }
        if (targetPath === masterKeyFile) {
          return { isFile: true, isDirectory: false, isSymbolicLink: false, mode: 0o100600, uid: brokerUid };
        }
        if (targetPath === dir) {
          return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040750, uid: brokerUid };
        }
        return { isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o040755, uid: 0 };
      },
      isExecutable(targetPath: string) {
        return new Set([helperBin, '/usr/lib/quest/quest-desktop', '/usr/bin/loginctl', '/usr/bin/pkcheck']).has(targetPath);
      },
    },
    botIsolationGateOverride: syntheticGate,
    runtimeOverrides: {
      botFetchImpl,
      statSecretStoreDir: () => ({ isDirectory: true, isSymbolicLink: false, mode: 0o040700, uid: brokerUid }),
    },
  });

  try {
    const botClient = hostMod.createDesktopGitHubBotServiceAdapter({
      platform: 'linux',
      linux: {
        socketPath: botSocket,
        helperBinaryPath: helperBin,
        forbidSameUid: false,
      },
    }) as import('./github-bot-coordinator.js').IsolatedGitHubBotService;

    // 1. Missing confirmStagedPemHandoff MUST fail closed (no silent import)
    const noConfirmCoordinator = new DesktopGitHubBotCoordinator({
      platform: 'linux',
      service: botClient,
      isWindowAlive: () => true,
      getActiveSessionId: () => 'sess-desktop-1',
      verifyActiveSession: async () => ({ valid: true, sessionId: 'sess-desktop-1' }),
      selectPemFile: async () => {
        throw new Error('selectPemFile must not be called in broker_staged_app_id mode');
      },
    });
    const noConfirmRes = await noConfirmCoordinator.importAndBind({
      profileId: 'gongshu',
      role: 'executor',
      appId: 7001,
      repositories: ['alice/quest'],
    });
    assert.equal(noConfirmRes.status, 'unavailable');
    assert.equal(noConfirmRes.code, 'confirmation_unavailable');

    // 2. Full Desktop coordinator with protected confirmation dialog
    const confirmRequests: Array<{ operation: string; profileId: string; appId: number; expectedStagedFileName: string; appSlug?: string }> = [];
    let confirmDecision = false;
    let filePickerCalled = false;

    const coordinator = new DesktopGitHubBotCoordinator({
      platform: 'linux',
      service: botClient,
      isWindowAlive: () => true,
      getActiveSessionId: () => 'sess-desktop-1',
      verifyActiveSession: async () => ({ valid: true, sessionId: 'sess-desktop-1' }),
      selectPemFile: async () => {
        filePickerCalled = true;
        return null;
      },
      confirmStagedPemHandoff: async (req) => {
        confirmRequests.push({
          operation: req.operation,
          profileId: req.profileId,
          appId: req.appId,
          appSlug: req.appSlug,
          expectedStagedFileName: req.expectedStagedFileName,
        });
        return confirmDecision;
      },
    });

    const status = await coordinator.getGitHubBotStatus();
    assert.equal(status.state, 'ready');
    assert.equal(status.pemHandoffMode, 'broker_staged_app_id');

    // 2a. Renderer attempting to inject arbitrary path/filename MUST be rejected before confirmation
    const injectedRes = await coordinator.importAndBind({
      profileId: 'gongshu',
      role: 'executor',
      appId: 7001,
      repositories: ['alice/quest'],
      hostSelectedPemPath: '/etc/passwd',
    });
    assert.equal(injectedRes.status, 'rejected');
    assert.equal(confirmRequests.length, 0);

    // 2b. Missing appId in broker_staged_app_id mode MUST be rejected
    const missingAppIdRes = await coordinator.importAndBind({
      profileId: 'gongshu',
      role: 'executor',
      clientId: 'Iv1.7001gongshu',
      repositories: ['alice/quest'],
    });
    assert.equal(missingAppIdRes.status, 'rejected');
    assert.equal(confirmRequests.length, 0);

    // 2c. User cancels protected confirmation -> staged github-app-7001.pem MUST NOT be deleted
    const stagedPemPath = path.join(stagingDir, 'github-app-7001.pem');
    writeFileSync(stagedPemPath, pem1, { mode: 0o600 });
    chmodSync(stagedPemPath, 0o600);
    confirmDecision = false;
    const cancelRes = await coordinator.importAndBind({
      profileId: 'gongshu',
      role: 'executor',
      appId: 7001,
      repositories: ['alice/quest'],
    });
    assert.equal(cancelRes.status, 'cancelled');
    assert.equal(existsSync(stagedPemPath), true, 'cancelled import MUST NOT delete staged file');
    assert.equal(confirmRequests.length, 1);
    assert.deepEqual(confirmRequests[0], {
      operation: 'import_bind',
      profileId: 'gongshu',
      appId: 7001,
      appSlug: undefined,
      expectedStagedFileName: 'github-app-7001.pem',
    });

    // 2d. High-risk OS verification denied inside broker -> locked, staged file MUST NOT be deleted
    confirmDecision = true;
    allowHighRiskGate = false;
    const deniedGateRes = await coordinator.importAndBind({
      profileId: 'gongshu',
      role: 'executor',
      appId: 7001,
      repositories: ['alice/quest'],
    });
    assert.equal(deniedGateRes.status, 'locked');
    assert.equal(existsSync(stagedPemPath), true, 'denied OS high-risk auth MUST NOT delete staged file');

    // 2e. Confirmed import + verified OS high-risk auth -> binds via real bot-host IPC and deletes staged copy
    allowHighRiskGate = true;
    const bindRes = await coordinator.importAndBind({
      profileId: 'gongshu',
      role: 'executor',
      appId: 7001,
      installationId: 88001,
      repositories: ['alice/quest'],
    });
    assert.equal(bindRes.status, 'bound');
    assert.equal(filePickerCalled, false);
    assert.equal(existsSync(stagedPemPath), false, 'staged github-app-7001.pem MUST be deleted after import');
    const bindingId = bindRes.status === 'bound' ? bindRes.binding.bindingId : '';
    assert.ok(bindingId.length > 0);

    // 2f. Rotate key: missing staged file returns clear guidance naming github-app-7001.pem
    const missingRotateRes = await coordinator.rotateKey({
      profileId: 'gongshu',
      bindingId,
      userConfirmedReplace: true,
    });
    assert.equal(missingRotateRes.status, 'rejected');
    if (missingRotateRes.status === 'rejected') {
      assert.match(missingRotateRes.message ?? '', /github-app-7001\.pem/);
    }

    // 2g. Rotate key with staged github-app-7001.pem -> server resolves appId=7001 from existing binding, rotates to v2
    writeFileSync(stagedPemPath, pem2, { mode: 0o600 });
    chmodSync(stagedPemPath, 0o600);
    const rotateRes = await coordinator.rotateKey({
      profileId: 'gongshu',
      bindingId,
      userConfirmedReplace: true,
    });
    assert.equal(rotateRes.status, 'rotated');
    if (rotateRes.status === 'rotated') {
      assert.equal(rotateRes.binding.version, 2);
    }
    assert.equal(existsSync(stagedPemPath), false);
    assert.equal(confirmRequests[confirmRequests.length - 1]!.operation, 'rotate_key');
    assert.equal(confirmRequests[confirmRequests.length - 1]!.appSlug, 'gongshu-ai');
    assert.equal(confirmRequests[confirmRequests.length - 1]!.expectedStagedFileName, 'github-app-7001.pem');

    // 2h. Unbind via real bot-host IPC
    const unbindRes = await coordinator.unbind({
      profileId: 'gongshu',
      bindingId,
    });
    assert.equal(unbindRes.status, 'unbound');
    const finalStatus = await coordinator.getGitHubBotStatus();
    assert.equal(finalStatus.state, 'ready');
    assert.equal(finalStatus.bindings.length, 0);
  } finally {
    await service.close();
    hostMod.cleanupCachedLinuxPeerCredHelper();
    rmSync(dir, { recursive: true, force: true });
    rmSync(secretDir, { recursive: true, force: true });
    rmSync(stagingDir, { recursive: true, force: true });
  }
});

test('B1 & B2 regression: silent A->B session switch blocks import/rotate/unbind with zero dispatch, late switch reports re-check, and replace/version drift is blocked before touching staging', async () => {
  let activeSessionId = 'sess-A';
  let dispatchImportCalls = 0;
  let dispatchRotateCalls = 0;
  let dispatchUnbindCalls = 0;
  let lastImportPayload: Record<string, unknown> | undefined;
  let lastRotatePayload: Record<string, unknown> | undefined;
  let precheckBindings: Array<Record<string, unknown>> = [];
  let onImportDispatch: (() => void) | undefined;

  const existingBindingFixture = {
    bindingId: 'bind-existing-1',
    version: 3,
    profileId: 'gongshu',
    role: 'executor',
    status: 'active',
    appId: 7001,
    appNodeId: 'APP_node_7001',
    clientId: 'Iv1.7001gongshu',
    appSlug: 'gongshu-ai',
    appName: 'Gongshu AI',
    ownerLogin: 'alice',
    ownerNodeId: 'U_owner_101',
    installationId: 88001,
    installationAccountLogin: 'alice',
    installationAccountNodeId: 'U_owner_101',
    repositorySelection: 'selected',
    repositories: [{ id: 5001, nodeId: 'R_repo_5001', fullName: 'alice/quest' }],
    permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    publicKeyFingerprint: `sha256:${'a'.repeat(64)}`,
    commitIdentity: {
      name: 'gongshu-ai[bot]',
      email: '9001+gongshu-ai[bot]@users.noreply.github.com',
      botId: 9001,
      botNodeId: 'BOT_node_9001',
      botLogin: 'gongshu-ai[bot]',
    },
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    originalFileReminder: '原文件不会被删除',
  };

  let confirmHook: ((req: import('./github-bot-coordinator.js').StagedPemHandoffConfirmRequest) => Promise<boolean>) | undefined;
  const confirmedRequests: Array<import('./github-bot-coordinator.js').StagedPemHandoffConfirmRequest> = [];

  const mockService: import('./github-bot-coordinator.js').IsolatedGitHubBotService = {
    async getStatus() {
      return {
        platform: 'linux',
        state: 'ready',
        reason: 'ok',
        bindings: precheckBindings,
        pemHandoffMode: 'broker_staged_app_id',
      };
    },
    async importAndBind(payload) {
      dispatchImportCalls += 1;
      lastImportPayload = payload as unknown as Record<string, unknown>;
      onImportDispatch?.();
      return {
        status: 'bound',
        binding: existingBindingFixture,
      };
    },
    async rotateKey(payload) {
      dispatchRotateCalls += 1;
      lastRotatePayload = payload as unknown as Record<string, unknown>;
      return {
        status: 'rotated',
        binding: { ...existingBindingFixture, version: 4 },
        previousPublicKeyFingerprint: `sha256:${'a'.repeat(64)}`,
        gitHubRevocationPrompt: '请手动撤销旧密钥',
      };
    },
    async unbind() {
      dispatchUnbindCalls += 1;
      return {
        status: 'unbound',
        binding: { ...existingBindingFixture, status: 'unbound', version: 4 },
        gitHubRevocationPrompt: '请手动撤销旧密钥',
      };
    },
  };

  const coordinator = new DesktopGitHubBotCoordinator({
    platform: 'linux',
    service: mockService,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSessionId,
    verifyActiveSession: async () => ({ valid: true, sessionId: activeSessionId }),
    selectPemFile: async () => null,
    confirmStagedPemHandoff: async (req) => {
      confirmedRequests.push(req);
      return confirmHook ? confirmHook(req) : true;
    },
  });

  // B1-1: Silent A->B switch during confirmStagedPemHandoff in importAndBind (without epoch bump) -> ZERO dispatch!
  activeSessionId = 'sess-A';
  precheckBindings = [];
  confirmHook = async () => {
    activeSessionId = 'sess-B';
    return true;
  };
  const switchedImport = await coordinator.importAndBind({
    profileId: 'gongshu',
    role: 'executor',
    appId: 7001,
    repositories: ['alice/quest'],
  });
  assert.equal(switchedImport.status, 'locked');
  assert.equal(dispatchImportCalls, 0);

  // B1-2: Silent A->B switch during confirmStagedPemHandoff in rotateKey -> ZERO dispatch!
  activeSessionId = 'sess-A';
  precheckBindings = [existingBindingFixture];
  confirmHook = async () => {
    activeSessionId = 'sess-B';
    return true;
  };
  const switchedRotate = await coordinator.rotateKey({
    profileId: 'gongshu',
    bindingId: 'bind-existing-1',
    userConfirmedReplace: true,
  });
  assert.equal(switchedRotate.status, 'locked');
  assert.equal(dispatchRotateCalls, 0);

  // B1-3: Silent A->B switch during precheck in unbind -> ZERO dispatch!
  activeSessionId = 'sess-A';
  const origGetStatus = mockService.getStatus;
  mockService.getStatus = async (ctx) => {
    activeSessionId = 'sess-B';
    return origGetStatus(ctx);
  };
  const switchedUnbind = await coordinator.unbind({
    profileId: 'gongshu',
    bindingId: 'bind-existing-1',
  });
  assert.equal(switchedUnbind.status, 'locked');
  assert.equal(dispatchUnbindCalls, 0);
  mockService.getStatus = origGetStatus;

  // B1-4: Late session switch AFTER dispatch -> reports truthful SESSION_CHANGED_AFTER_DISPATCH (not misleading cancelled)
  activeSessionId = 'sess-A';
  precheckBindings = [];
  confirmHook = async () => true;
  onImportDispatch = () => {
    activeSessionId = 'sess-B';
    onImportDispatch = undefined;
  };
  const lateSwitchRes = await coordinator.importAndBind({
    profileId: 'gongshu',
    role: 'executor',
    appId: 7001,
    repositories: ['alice/quest'],
  });
  assert.equal(lateSwitchRes.status, 'failed');
  assert.equal(lateSwitchRes.code, 'SESSION_CHANGED_AFTER_DISPATCH');
  assert.match(lateSwitchRes.message ?? '', /核对/);
  assert.equal(dispatchImportCalls, 1);

  // B2-1: Precheck has NO existing binding, renderer tries to pass userConfirmedReplace: true
  //       -> confirmation shows first import + repositories, strips userConfirmedReplace to false, sends expectedExistingBinding: null!
  activeSessionId = 'sess-A';
  precheckBindings = [];
  confirmedRequests.length = 0;
  const firstImportRes = await coordinator.importAndBind({
    profileId: 'gongshu',
    role: 'executor',
    appId: 7001,
    repositories: ['alice/quest'],
    userConfirmedReplace: true,
  });
  assert.equal(firstImportRes.status, 'bound');
  assert.equal(confirmedRequests[0]!.operation, 'import_bind');
  assert.deepEqual(confirmedRequests[0]!.repositories, ['alice/quest']);
  assert.match(confirmedRequests[0]!.detail, /alice\/quest/);
  assert.equal(lastImportPayload?.userConfirmedReplace, false);
  assert.equal(lastImportPayload?.expectedExistingBinding, null);

  // B2-2: Precheck HAS existing binding (v3) -> confirmation shows replace_bind, old App + version + repositories + overwrite warning,
  //       and sends expectedExistingBinding: { bindingId, version: 3 } + userConfirmedReplace: true!
  precheckBindings = [existingBindingFixture];
  confirmedRequests.length = 0;
  const replaceImportRes = await coordinator.importAndBind({
    profileId: 'gongshu',
    role: 'executor',
    appId: 7002,
    repositories: ['alice/quest'],
    userConfirmedReplace: false,
  });
  assert.equal(replaceImportRes.status, 'bound');
  assert.equal(confirmedRequests[0]!.operation, 'replace_bind');
  assert.deepEqual(confirmedRequests[0]!.existingBinding, {
    bindingId: 'bind-existing-1',
    version: 3,
    appId: 7001,
    appSlug: 'gongshu-ai',
  });
  assert.match(confirmedRequests[0]!.detail, /覆盖|替换/);
  assert.match(confirmedRequests[0]!.detail, /gongshu-ai/);
  assert.match(confirmedRequests[0]!.detail, /alice\/quest/);
  assert.equal(lastImportPayload?.userConfirmedReplace, true);
  assert.deepEqual(lastImportPayload?.expectedExistingBinding, {
    bindingId: 'bind-existing-1',
    version: 3,
  });

  // B2-3: rotateKey sends expectedBindingVersion: 3 and displays repositories & old version in confirmation
  confirmedRequests.length = 0;
  const rotateRes = await coordinator.rotateKey({
    profileId: 'gongshu',
    bindingId: 'bind-existing-1',
    userConfirmedReplace: true,
  });
  assert.equal(rotateRes.status, 'rotated');
  assert.equal(lastRotatePayload?.expectedBindingVersion, 3);
  assert.deepEqual(confirmedRequests[0]!.repositories, ['alice/quest']);
  assert.match(confirmedRequests[0]!.detail, /v3/);
});
