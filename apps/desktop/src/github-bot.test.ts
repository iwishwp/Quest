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
