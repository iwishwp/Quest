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
