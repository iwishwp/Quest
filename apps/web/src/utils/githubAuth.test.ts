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

  // 4. Reject Quest / GitHub / GitLab / API token shapes in account & repo segments without false positives
  for (const badRepo of [
    'acme/qag_SYNTHETIC_SAMPLE',
    'acme/qhs_SYNTHETIC_SAMPLE',
    'acme/qboot_SYNTHETIC_SAMPLE',
    'acme/gho_SYNTHETIC12345',
    'acme/ghp_SYNTHETIC12345',
    'acme/github_pat_11ABCDEF123456',
    'acme/glpat-1234567890abcdef',
    'acme/sk-proj-1234567890abcdef',
    '/tmp/file.pem',
    'acme/secret.pem',
    'not-a-repo',
    ' acme/quest ',
  ]) {
    assert.equal(isValidGitHubRepository(badRepo), false, `expected repo ${badRepo} to be rejected`);
    const res = normalizeGitHubAuthStatus({
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      account: 'iwishwp',
      repositories: [badRepo],
    });
    assert.equal(res.valid, false, `expected status with ${badRepo} to fail closed`);
    assert.equal(res.status.state, 'unavailable');
    assert.equal(res.status.account, undefined);
    assert.deepEqual(res.status.repositories, []);
  }

  // Reject whitespace-padded and token-like account strings
  assert.equal(isValidGitHubAccount(' synth-human '), false);
  assert.equal(isValidGitHubAccount('qag_SYNTHETIC_SAMPLE'), false);
  assert.equal(isValidGitHubAccount('gho_SYNTHETIC12345'), false);
  assert.equal(isValidGitHubAccount(''), false);
  // Conservative client-side short-code guard (pending trusted service verification)
  assert.equal(
    normalizeGitHubAuthStatus({
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      account: 'WDJB-MJHT',
      repositories: [],
    }).valid,
    false,
  );

  // Positive ordinary hyphenated accounts & repos must NOT be falsely rejected
  assert.equal(isValidGitHubAccount('sk-user'), true);
  assert.equal(isValidGitHubAccount('iwishwp'), true);
  assert.equal(isValidGitHubAccount('synth-human'), true);
  assert.equal(isValidGitHubRepository('acme/sk-user'), true);
  assert.equal(isValidGitHubRepository('sk-team/sk-tools'), true);
  assert.equal(isValidGitHubRepository('acme/glpat-docs'), true);
  assert.equal(isValidGitHubRepository('acme/quest.js'), true);

  const normalHyphenStatus = normalizeGitHubAuthStatus({
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    account: 'sk-user',
    repositories: ['acme/sk-user', 'sk-team/sk-tools'],
  });
  assert.equal(normalHyphenStatus.valid, true);
  assert.equal(normalHyphenStatus.status.account, 'sk-user');
  assert.deepEqual(normalHyphenStatus.status.repositories, ['acme/sk-user', 'sk-team/sk-tools']);
  assert.equal(isGitHubAuthBound(normalHyphenStatus.status), true);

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

test('preserves authorizationPending boolean only on ready/ok and allows 4-4 real login only via trusted desktop bridge provenance', async () => {
  // Untrusted direct normalize still rejects 4-4 short-code shape
  assert.equal(
    normalizeGitHubAuthStatus({
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      account: 'DEMO-2026',
      repositories: ['acme/quest'],
    }).valid,
    false,
  );

  // Trusted desktop bridge (where Track B verified accountSource === 'verified_binding') accepts 4-4 login and authorizationPending
  const trustedBridge: QuestDesktopBridge = {
    isDesktop: true,
    platform: 'linux',
    getGitHubAuthStatus: async () => ({
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      account: 'DEMO-2026',
      repositories: ['acme/quest'],
      authorizationPending: true,
    }),
    requestGitHubAuthorization: async () => ({ status: 'opened' }),
  };

  const snap = await readGitHubAuthStatus(trustedBridge);
  assert.equal(snap.readFailed, false);
  assert.equal(snap.verifiedAccountProvenance, true);
  assert.equal(snap.status.account, 'DEMO-2026');
  assert.equal(snap.status.authorizationPending, true);
  assert.equal(canStartGitHubAuthorization(snap), true);
  const view = describeGitHubAuthStatus(snap);
  assert.equal(view.bound, true);
  assert.equal(view.canAuthorize, true);

  // Non-ready states must never keep authorizationPending unless explicitly interactive-locked
  const lockedPending = normalizeGitHubAuthStatus({
    platform: 'linux',
    state: 'locked',
    reason: 'human_verification_required',
    repositories: [],
    authorizationPending: true,
  });
  assert.equal(lockedPending.valid, true);
  assert.equal('authorizationPending' in lockedPending.status, false);
  assert.equal('interactiveHumanVerificationAvailable' in lockedPending.status, false);
});

test('interactive human verification on locked/human_verification_required is enabled ONLY with explicit trusted capability flag', async () => {
  // 1. Desktop bridge returning locked + human_verification_required + interactiveHumanVerificationAvailable: true
  let requestCalls = 0;
  for (const [platform, expectedKeyword] of [
    ['linux', 'Polkit'],
    ['darwin', 'Touch ID'],
    ['win32', 'Windows Hello'],
  ] as const) {
    const bridge: QuestDesktopBridge = {
      isDesktop: true,
      platform,
      getGitHubAuthStatus: async () => ({
        platform,
        state: 'locked',
        reason: 'human_verification_required',
        repositories: [],
        interactiveHumanVerificationAvailable: true,
      }),
      requestGitHubAuthorization: async () => {
        requestCalls += 1;
        return { status: 'opened' };
      },
    };
    const snap = await readGitHubAuthStatus(bridge);
    // Passive read must never invoke requestGitHubAuthorization
    assert.equal(requestCalls, 0);
    assert.equal(snap.readFailed, false);
    assert.equal(snap.status.state, 'locked');
    assert.equal(snap.status.reason, 'human_verification_required');
    assert.equal(snap.status.interactiveHumanVerificationAvailable, true);
    assert.equal(canStartGitHubAuthorization(snap), true);
    assert.equal(isGitHubAuthBound(snap.status), false);

    const view = describeGitHubAuthStatus(snap);
    assert.equal(view.canAuthorize, true);
    assert.equal(view.bound, false);
    assert.equal(view.badgeLabel, '需真人核验');
    assert.equal(view.badgeTone, 'accent');
    assert.ok(view.reasonTitle);
    assert.match(view.reasonSummary, /被动状态刷新不会主动弹出/);
    assert.match(view.nextSteps.join(' '), new RegExp(expectedKeyword));
  }

  // 2. Preserves authorizationPending on interactive-locked state so cancel remains available
  const interactivePending = normalizeGitHubAuthStatus({
    platform: 'linux',
    state: 'locked',
    reason: 'human_verification_required',
    repositories: [],
    interactiveHumanVerificationAvailable: true,
    authorizationPending: true,
  });
  assert.equal(interactivePending.valid, true);
  assert.equal(interactivePending.status.interactiveHumanVerificationAvailable, true);
  assert.equal(interactivePending.status.authorizationPending, true);

  // 3. Plain locked (no flag / false / non-boolean) stays disabled
  for (const flag of [undefined, false, 'true', 1]) {
    const snap = {
      bridgeKind: 'desktop' as const,
      readFailed: false,
      status: {
        platform: 'linux',
        state: 'locked' as const,
        reason: 'human_verification_required' as const,
        repositories: [],
        interactiveHumanVerificationAvailable: flag as unknown as boolean,
      },
    };
    assert.equal(canStartGitHubAuthorization(snap), false);
    assert.equal(describeGitHubAuthStatus(snap).canAuthorize, false);
  }

  // 4. Ordinary Web, legacy_bridge, readFailed, unknown platform, and unavailable states MUST stay disabled even if flag is injected
  const blockedSnapshots = [
    {
      bridgeKind: 'web' as const,
      readFailed: false,
      status: {
        platform: 'linux',
        state: 'locked' as const,
        reason: 'human_verification_required' as const,
        repositories: [],
        interactiveHumanVerificationAvailable: true,
      },
    },
    {
      bridgeKind: 'legacy_bridge' as const,
      readFailed: false,
      status: {
        platform: 'linux',
        state: 'locked' as const,
        reason: 'human_verification_required' as const,
        repositories: [],
        interactiveHumanVerificationAvailable: true,
      },
    },
    {
      bridgeKind: 'desktop' as const,
      readFailed: true,
      status: {
        platform: 'linux',
        state: 'locked' as const,
        reason: 'human_verification_required' as const,
        repositories: [],
        interactiveHumanVerificationAvailable: true,
      },
    },
    {
      bridgeKind: 'desktop' as const,
      readFailed: false,
      status: {
        platform: 'unknown',
        state: 'locked' as const,
        reason: 'human_verification_required' as const,
        repositories: [],
        interactiveHumanVerificationAvailable: true,
      },
    },
    {
      bridgeKind: 'desktop' as const,
      readFailed: false,
      status: {
        platform: 'linux',
        state: 'unavailable' as const,
        reason: 'service_missing' as const,
        repositories: [],
        interactiveHumanVerificationAvailable: true,
      },
    },
    {
      bridgeKind: 'desktop' as const,
      readFailed: false,
      status: {
        platform: 'linux',
        state: 'unavailable' as const,
        reason: 'isolation_unverified' as const,
        repositories: [],
        interactiveHumanVerificationAvailable: true,
      },
    },
  ];
  for (const blocked of blockedSnapshots) {
    assert.equal(canStartGitHubAuthorization(blocked), false);
    assert.equal(describeGitHubAuthStatus(blocked).canAuthorize, false);
  }
});
