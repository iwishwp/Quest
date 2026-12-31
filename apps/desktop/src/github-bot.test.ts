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
});
