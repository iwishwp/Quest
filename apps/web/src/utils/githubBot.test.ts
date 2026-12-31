import assert from 'node:assert/strict';
import test from 'node:test';
import type { GitHubBotBindingRef } from './desktopBridge';
import {
  describeGitHubBotStatus,
  formatGitHubBotCommitIdentity,
  getRoleRegistrationGuide,
  normalizeGitHubBotOperationResult,
  normalizeGitHubBotStatus,
  parseRepositoryListInput,
  readGitHubBotStatus,
  suggestBotRoleForProfile,
  triggerGitHubBotHumanVerification,
} from './githubBot';

const VALID_BINDING: GitHubBotBindingRef = {
  bindingId: 'ghapp_demo_1',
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
  originalFileReminder: '本地导入不会删除原 PEM 文件。',
};

test('ordinary web browser is fail-closed disabled', async () => {
  const snapshot = await readGitHubBotStatus(undefined);
  assert.equal(snapshot.bridgeKind, 'web');
  assert.equal(snapshot.status.state, 'unavailable');
  const presentation = describeGitHubBotStatus(snapshot, null);
  assert.equal(presentation.canManage, false);
  assert.equal(presentation.badgeLabel, '不可用');
});

test('normalizeGitHubBotStatus rejects malformed or secret-bearing binding payloads', () => {
  const valid = normalizeGitHubBotStatus(
    { platform: 'linux', state: 'ready', reason: 'ok', bindings: [VALID_BINDING] },
    'linux',
  );
  assert.equal(valid.valid, true);
  assert.equal(valid.status.bindings.length, 1);

  const leakedPem = normalizeGitHubBotStatus(
    {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      bindings: [{ ...VALID_BINDING, appName: '-----BEGIN RSA PRIVATE KEY-----' }],
    },
    'linux',
  );
  assert.equal(leakedPem.valid, false);
  assert.equal(leakedPem.status.state, 'unavailable');
});

test('normalizeGitHubBotOperationResult validates not_installed installUrl strictly', () => {
  const badUrl = normalizeGitHubBotOperationResult({
    status: 'not_installed',
    guidance: {
      appId: 7001,
      appNodeId: 'APP_7001',
      clientId: 'Iv1.gongshu7001',
      appSlug: 'quest-gongshu',
      appName: 'Quest Gongshu',
      ownerLogin: 'acme',
      installUrl: 'https://evil.example/apps/quest-gongshu/installations/new',
      expectedRepositories: ['acme/quest'],
      reason: 'not_installed',
      summary: '未安装',
      steps: ['打开安装页'],
    },
  });
  assert.equal(badUrl.status, 'failed');

  const goodUrl = normalizeGitHubBotOperationResult({
    status: 'not_installed',
    guidance: {
      appId: 7001,
      appNodeId: 'APP_7001',
      clientId: 'Iv1.gongshu7001',
      appSlug: 'quest-gongshu',
      appName: 'Quest Gongshu',
      ownerLogin: 'acme',
      installUrl: 'https://github.com/apps/quest-gongshu/installations/new',
      expectedRepositories: ['acme/quest'],
      reason: 'not_installed',
      summary: '未安装',
      steps: ['打开安装页'],
    },
  });
  assert.equal(goodUrl.status, 'not_installed');
});

test('registration guide, role suggestion, repo parser, and commit identity formatting', () => {
  assert.equal(suggestBotRoleForProfile({ id: 'gongshu', name: '公输' }), 'executor');
  assert.equal(suggestBotRoleForProfile({ id: 'mingjian', name: '明鉴' }), 'reviewer');

  const execGuide = getRoleRegistrationGuide('executor', '公输');
  assert.deepEqual(execGuide.permissions, { contents: 'write', pull_requests: 'write', metadata: 'read' });
  const revGuide = getRoleRegistrationGuide('reviewer', '明鉴');
  assert.deepEqual(revGuide.permissions, {
    checks: 'write',
    pull_requests: 'read',
    contents: 'read',
    metadata: 'read',
  });

  const parsed = parseRepositoryListInput('acme/quest, bad repo\nacme/docs');
  assert.deepEqual(parsed.repositories, ['acme/quest', 'acme/docs']);
  assert.deepEqual(parsed.invalidEntries, ['bad', 'repo']);

  assert.equal(
    formatGitHubBotCommitIdentity(VALID_BINDING.commitIdentity),
    'quest-gongshu[bot] <77001+quest-gongshu[bot]@users.noreply.github.com>',
  );
});

test('B1: interactive Bot routine verification is strictly gated, passive read never triggers it, and supports cancel/retry', async () => {
  // 1. Web / missing bridge -> disabled
  const webVerify = await triggerGitHubBotHumanVerification(undefined);
  assert.equal(webVerify.status, 'unavailable');

  // 2. Forged interactiveHumanVerificationAvailable on ready/unavailable/non-boolean is stripped
  const onReady = normalizeGitHubBotStatus({
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    bindings: [],
    interactiveHumanVerificationAvailable: true,
  });
  assert.equal('interactiveHumanVerificationAvailable' in onReady.status, false);

  const onUnavailable = normalizeGitHubBotStatus({
    platform: 'linux',
    state: 'unavailable',
    reason: 'service_missing',
    bindings: [],
    interactiveHumanVerificationAvailable: true,
  });
  assert.equal('interactiveHumanVerificationAvailable' in onUnavailable.status, false);

  // 3. Desktop bridge with locked + human_verification_required + interactiveHumanVerificationAvailable: true
  let verifyCalls = 0;
  let nextVerifyResult: { status: 'cancelled' | 'locked' | 'verified'; code?: string; message?: string } = {
    status: 'cancelled',
    message: '已取消',
  };
  let unlocked = false;

  const bridge = {
    isDesktop: true as const,
    platform: 'linux',
    getGitHubBotStatus: async () =>
      unlocked
        ? { platform: 'linux', state: 'ready' as const, reason: 'ok' as const, bindings: [] }
        : {
            platform: 'linux',
            state: 'locked' as const,
            reason: 'human_verification_required' as const,
            bindings: [],
            interactiveHumanVerificationAvailable: true,
          },
    verifyGitHubBotHuman: async () => {
      verifyCalls += 1;
      if (nextVerifyResult.status === 'verified') {
        unlocked = true;
      }
      return nextVerifyResult;
    },
    importGitHubBotBinding: async () => ({ status: 'locked' as const }),
    rotateGitHubBotKey: async () => ({ status: 'locked' as const }),
    unbindGitHubBotBinding: async () => ({ status: 'locked' as const }),
  };

  // Passive read NEVER invokes verifyGitHubBotHuman
  const snapLocked = await readGitHubBotStatus(bridge);
  assert.equal(verifyCalls, 0);
  const presLocked = describeGitHubBotStatus(snapLocked, null);
  assert.equal(presLocked.canManage, false);
  assert.equal(presLocked.canVerifyHuman, true);

  // Without interactiveHumanVerificationAvailable, canVerifyHuman MUST be false
  const presNoFlag = describeGitHubBotStatus(
    {
      ...snapLocked,
      status: { platform: 'linux', state: 'locked', reason: 'human_verification_required', bindings: [] },
    },
    null,
  );
  assert.equal(presNoFlag.canVerifyHuman, false);

  // Cancelled -> stays locked, retry succeeds -> ready
  const cancelRes = await triggerGitHubBotHumanVerification(bridge);
  assert.equal(cancelRes.status, 'cancelled');
  assert.equal(verifyCalls, 1);

  nextVerifyResult = { status: 'verified' };
  const okRes = await triggerGitHubBotHumanVerification(bridge);
  assert.equal(okRes.status, 'verified');
  assert.equal(verifyCalls, 2);

  const snapReady = await readGitHubBotStatus(bridge);
  const presReady = describeGitHubBotStatus(snapReady, null);
  assert.equal(presReady.canManage, true);
  assert.equal(presReady.canVerifyHuman, false);
});
