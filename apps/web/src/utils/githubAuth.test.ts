import assert from 'node:assert/strict';
import test from 'node:test';
import type { QuestDesktopBridge } from './desktopBridge';
import {
  canStartGitHubAuthorization,
  describeGitHubAuthStatus,
  getGitHubAuthActionFeedback,
  getGitHubBridgeKind,
  isGitHubAuthBound,
  isValidGitHubAccount,
  isValidGitHubRepository,
  normalizeGitHubAuthRequestResult,
  normalizeGitHubAuthStatus,
  readGitHubAuthStatus,
  triggerGitHubAuthorization,
} from './githubAuth';

test('normal Web without window.questDesktop is treated as unavailable and disables authorization', async () => {
  const snapshot = await readGitHubAuthStatus(undefined);
  assert.equal(snapshot.bridgeKind, 'web');
  assert.equal(snapshot.readFailed, false);
  assert.equal(snapshot.status.state, 'unavailable');
  assert.equal(snapshot.status.reason, 'unsupported');
  assert.equal(canStartGitHubAuthorization(snapshot), false);
  assert.equal(isGitHubAuthBound(snapshot.status), false);

  const view = describeGitHubAuthStatus(snapshot);
  assert.equal(view.badgeLabel, '不可用');
  assert.equal(view.bound, false);
  assert.equal(view.canAuthorize, false);
  assert.match(view.reasonTitle ?? '', /普通 Web/);
  assert.ok(view.nextSteps.length >= 1);

  const req = await triggerGitHubAuthorization('connect', undefined);
  assert.equal(req.status, 'unavailable');
});

test('legacy desktop bridge without GitHub auth methods is treated as unavailable without falling back to safeStorage', async () => {
  const legacyBridge: QuestDesktopBridge = {
    isDesktop: true,
    platform: 'linux',
    getSystemAuthStatus: async () => ({
      platform: 'linux',
      encryptionAvailable: true,
      providerLabel: 'Secret Service',
      detail: 'safeStorage ready',
    }),
  };
  assert.equal(getGitHubBridgeKind(legacyBridge), 'legacy_bridge');
  const snapshot = await readGitHubAuthStatus(legacyBridge);
  assert.equal(snapshot.bridgeKind, 'legacy_bridge');
  assert.equal(snapshot.status.state, 'unavailable');
  assert.equal(snapshot.status.reason, 'service_missing');
  assert.equal(canStartGitHubAuthorization(snapshot), false);

  const view = describeGitHubAuthStatus(snapshot);
  assert.match(view.reasonTitle ?? '', /旧/);
  assert.match(view.nextSteps.join(' '), /Linux/);
});

test('bridge errors never leak raw error messages, secrets, short codes, or paths', async () => {
  const leakingBridge: QuestDesktopBridge = {
    isDesktop: true,
    platform: 'darwin',
    getGitHubAuthStatus: async () => {
      throw new Error('gho_SUPERSECRET_TOKEN /Users/alice/.quest/private.pem ABCD-1234');
    },
    requestGitHubAuthorization: async () => {
      throw new Error('BEGIN RSA PRIVATE KEY /tmp/secret.key WXYZ-9876');
    },
  };

  const snapshot = await readGitHubAuthStatus(leakingBridge);
  assert.equal(snapshot.readFailed, true);
  assert.equal(snapshot.status.state, 'unavailable');
  assert.equal(snapshot.status.reason, 'unreachable');
  const view = describeGitHubAuthStatus(snapshot);
  const rendered = [view.badgeLabel, view.reasonTitle ?? '', view.reasonSummary, ...view.nextSteps].join(' ');
  assert.doesNotMatch(rendered, /gho_|SUPERSECRET|private\.pem|ABCD-1234|\/Users\//);

  const req = await triggerGitHubAuthorization('connect', leakingBridge);
  assert.equal(req.status, 'failed');
  const feedback = getGitHubAuthActionFeedback('connect', req.status);
  assert.doesNotMatch(feedback.message, /PRIVATE KEY|secret\.key|WXYZ-9876/);
});

test('fail closed on ready/ok with unknown platform, missing repositories, or sensitive/malformed account & repos', () => {
  // 1. ready/ok + unknown platform -> must fail closed and disallow authorization
  const unknownPlatform = normalizeGitHubAuthStatus({
    platform: 'unknown',
    state: 'ready',
    reason: 'ok',
    repositories: [],
  });
  assert.equal(unknownPlatform.valid, false);
  assert.equal(unknownPlatform.status.state, 'unavailable');
  assert.equal(unknownPlatform.status.reason, 'unsupported');
  const unknownDirectView = describeGitHubAuthStatus({
    bridgeKind: 'desktop',
    readFailed: false,
    status: {
      platform: 'unknown',
      state: 'ready',
      reason: 'ok',
      repositories: [],
    },
  });
  assert.equal(unknownDirectView.canAuthorize, false);
  assert.equal(unknownDirectView.bound, false);

  // 2. ready/ok missing repositories array -> must fail closed
  const missingRepos = normalizeGitHubAuthStatus({
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
  });
  assert.equal(missingRepos.valid, false);
  assert.equal(missingRepos.status.state, 'unavailable');
  assert.equal(
    canStartGitHubAuthorization({
      bridgeKind: 'desktop',
      readFailed: false,
      status: { platform: 'linux', state: 'ready', reason: 'ok' } as unknown as {
        platform: string;
        state: 'ready';
        reason: 'ok';
        repositories: string[];
      },
    }),
    false,
  );

  // 3. sensitive account token & local path repository -> fail closed, zero echo, not bound, cannot authorize
  const sensitivePayload = normalizeGitHubAuthStatus({
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    account: 'qhs_SYNTHETIC_SAMPLE',
    repositories: ['/tmp/file.pem'],
  });
  assert.equal(sensitivePayload.valid, false);
  assert.equal(sensitivePayload.status.state, 'unavailable');
  assert.equal(sensitivePayload.status.account, undefined);
  assert.deepEqual(sensitivePayload.status.repositories, []);

  // Even direct describeGitHubAuthStatus / isGitHubAuthBound calls fail closed without echoing raw text
  const rawSensitiveStatus = {
    platform: 'linux',
    state: 'ready' as const,
    reason: 'ok' as const,
    account: 'qhs_SYNTHETIC_SAMPLE',
    repositories: ['/tmp/file.pem'],
  };
  assert.equal(isGitHubAuthBound(rawSensitiveStatus), false);
  const directView = describeGitHubAuthStatus({
    bridgeKind: 'desktop',
    readFailed: false,
    status: rawSensitiveStatus,
  });
  assert.equal(directView.bound, false);
  assert.equal(directView.canAuthorize, false);
  const text = [directView.badgeLabel, directView.reasonTitle ?? '', directView.reasonSummary, ...directView.nextSteps].join(' ');
  assert.doesNotMatch(text, /qhs_SYNTHETIC_SAMPLE|file\.pem/);

  // 4. Device Flow short-code as account or invalid repo formats -> rejected
  assert.equal(isValidGitHubAccount('WDJB-MJHT'), false);
  assert.equal(isValidGitHubAccount('gho_fake123'), false);
  assert.equal(isValidGitHubAccount(''), false);
  assert.equal(isValidGitHubAccount('synth-human'), true);
  assert.equal(isValidGitHubRepository('/tmp/file.pem'), false);
  assert.equal(isValidGitHubRepository('acme/secret.pem'), false);
  assert.equal(isValidGitHubRepository('not-a-repo'), false);
  assert.equal(isValidGitHubRepository('acme/quest.js'), true);

  // 5. Unbound ready/ok cannot claim non-empty repositories
  const unboundWithRepos = normalizeGitHubAuthStatus({
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    repositories: ['acme/quest'],
  });
  assert.equal(unboundWithRepos.valid, false);
  assert.equal(unboundWithRepos.status.state, 'unavailable');
});

test('fail closed: non-ok ready state or locked/unavailable with stale account never reports bound', () => {
  const badReady = normalizeGitHubAuthStatus({
    platform: 'win32',
    state: 'ready',
    reason: 'isolation_unverified',
    account: 'octocat-synth',
    repositories: ['org/repo'],
  });
  assert.equal(badReady.valid, false);
  assert.equal(badReady.status.state, 'unavailable');
  assert.equal(badReady.status.account, undefined);
  assert.deepEqual(badReady.status.repositories, []);

  const lockedWithStaleAccount = normalizeGitHubAuthStatus({
    platform: 'darwin',
    state: 'locked',
    reason: 'human_verification_required',
    account: 'octocat-synth',
    repositories: ['org/repo'],
  });
  assert.equal(lockedWithStaleAccount.valid, true);
  assert.equal(lockedWithStaleAccount.status.state, 'locked');
  assert.equal(lockedWithStaleAccount.status.account, undefined);
  assert.deepEqual(lockedWithStaleAccount.status.repositories, []);
  assert.equal(isGitHubAuthBound(lockedWithStaleAccount.status), false);
});

test('provides platform-specific honest guidance without instructing installation of undelivered services', () => {
  for (const [platform, expectedKeyword] of [
    ['win32', 'Windows Hello'],
    ['darwin', 'Touch ID'],
    ['linux', 'Polkit'],
  ] as const) {
    const view = describeGitHubAuthStatus({
      bridgeKind: 'desktop',
      readFailed: false,
      status: {
        platform,
        state: 'locked',
        reason: 'human_verification_required',
        repositories: [],
      },
    });
    assert.equal(view.canAuthorize, false);
    assert.equal(view.bound, false);
    assert.match(view.nextSteps.join(' '), new RegExp(expectedKeyword));
  }

  for (const [platform, expectedLabel] of [
    ['win32', 'Windows'],
    ['darwin', 'macOS'],
    ['linux', 'Linux'],
  ] as const) {
    const view = describeGitHubAuthStatus({
      bridgeKind: 'desktop',
      readFailed: false,
      status: {
        platform,
        state: 'unavailable',
        reason: 'service_missing',
        repositories: [],
      },
    });
    assert.equal(view.platformLabel, expectedLabel);
    assert.equal(view.canAuthorize, false);
    const stepsText = view.nextSteps.join(' ');
    assert.match(stepsText, new RegExp(expectedLabel));
    assert.match(stepsText, /无需手动安装/);
  }
});

test('ready + ok distinguishes legal unbound vs bound and states approval-only scope accurately', () => {
  const unbound = normalizeGitHubAuthStatus({
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    repositories: [],
  });
  assert.equal(unbound.valid, true);
  assert.equal(isGitHubAuthBound(unbound.status), false);
  const unboundView = describeGitHubAuthStatus({
    bridgeKind: 'desktop',
    readFailed: false,
    status: unbound.status,
  });
  assert.equal(unboundView.badgeLabel, '未绑定');
  assert.equal(unboundView.canAuthorize, true);
  assert.equal(unboundView.bound, false);

  const bound = normalizeGitHubAuthStatus({
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    account: 'synth-human',
    repositories: ['acme/quest', 'acme/quest', 'acme/docs'],
  });
  assert.equal(bound.valid, true);
  assert.equal(bound.status.account, 'synth-human');
  assert.deepEqual(bound.status.repositories, ['acme/quest', 'acme/docs']);
  assert.equal(isGitHubAuthBound(bound.status), true);

  const boundView = describeGitHubAuthStatus({
    bridgeKind: 'desktop',
    readFailed: false,
    status: bound.status,
  });
  assert.equal(boundView.bound, true);
  assert.equal(boundView.canAuthorize, true);
  assert.match(boundView.reasonSummary, /批准/);
  assert.doesNotMatch(boundView.reasonSummary, /合入/);
  assert.match(boundView.reasonSummary, /不代表对特定仓库拥有批准权限/);

  const openedFeedback = getGitHubAuthActionFeedback('connect', 'opened');
  assert.equal(openedFeedback.awaitingWindow, true);
  assert.match(openedFeedback.message, /受保护/);
  assert.match(openedFeedback.message, /短码/);
  assert.equal(normalizeGitHubAuthRequestResult({ status: 'weird' }).status, 'failed');
});
