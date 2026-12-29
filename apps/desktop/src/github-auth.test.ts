import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DesktopGitHubAuthCoordinator,
  sanitizeGitHubAuthActionResult,
  sanitizeGitHubAuthStatus,
  type IsolatedGitHubAuthService,
} from './github-auth-coordinator.js';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('default coordinator without injected service fails closed equally across Linux, macOS, Windows, and unsupported platforms', async () => {
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const coordinator = new DesktopGitHubAuthCoordinator({
      platform,
      isWindowAlive: () => true,
      getActiveSessionId: () => 'sess_synthetic_1',
    });

    const status = await coordinator.getGitHubAuthStatus();
    assert.deepEqual(status, {
      platform,
      state: 'unavailable',
      reason: 'service_missing',
      repositories: [],
    });
    assert.equal('account' in status, false);

    assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), {
      status: 'unavailable',
    });
    assert.deepEqual(await coordinator.requestGitHubAuthorization('reauthenticate'), {
      status: 'unavailable',
    });
    assert.deepEqual(await coordinator.requestGitHubAuthorization('cancel'), {
      status: 'unavailable',
    });
  }

  const unsupported = new DesktopGitHubAuthCoordinator({
    platform: 'freebsd',
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_synthetic_1',
  });
  assert.deepEqual(await unsupported.getGitHubAuthStatus(), {
    platform: 'freebsd',
    state: 'unavailable',
    reason: 'unsupported',
    repositories: [],
  });
  assert.deepEqual(await unsupported.requestGitHubAuthorization('connect'), {
    status: 'unavailable',
  });
});

test('strict whitelist strips secrets, user codes, PEMs, paths, and rejects weak isolation modes', () => {
  // Valid ready response with injected extra secret fields must be strictly whitelisted.
  const sanitizedReady = sanitizeGitHubAuthStatus(
    'darwin',
    {
      platform: 'darwin',
      state: 'ready',
      reason: 'ok',
      account: 'synthetic-human-01',
      repositories: [
        'acme/quest',
        'acme/quest', // duplicate
        'bad repo with spaces',
        'https://github.com/acme/secret',
        '../etc/passwd',
        'acme/docs',
      ],
      // Forbidden extra fields that must NEVER pass through:
      userCode: 'ABCD-1234',
      deviceCode: 'dev_secret_xyz',
      accessToken: 'gho_secret_token',
      pem: '-----BEGIN RSA PRIVATE KEY-----',
      credentialPath: '/home/user/.quest/secret.pem',
      error: 'raw internal error',
    },
    true,
  );

  assert.deepEqual(sanitizedReady, {
    platform: 'darwin',
    state: 'ready',
    reason: 'ok',
    account: 'synthetic-human-01',
    repositories: ['acme/quest', 'acme/docs'],
  });
  assert.deepEqual(Object.keys(sanitizedReady).sort(), [
    'account',
    'platform',
    'reason',
    'repositories',
    'state',
  ]);

  // Weak isolation modes MUST fail closed with isolation_unverified.
  for (const weakPayload of [
    { state: 'ready', reason: 'ok', isolationVerified: false },
    { state: 'ready', reason: 'ok', isRealOsIsolation: false },
    { state: 'ready', reason: 'ok', isolationMode: 'safe-storage-only' },
    { state: 'ready', reason: 'ok', isolationMode: 'same-user-file-permissions' },
    { state: 'ready', reason: 'ok', isolationMode: 'in-process-test-fixture' },
    { state: 'ready', reason: 'ok', isolationMode: 'env-override' },
    { state: 'ready', reason: 'ok', isolationMode: 'frontend-flag' },
    { state: 'ready', reason: 'ok', isolationMode: 'process-only' },
    { state: 'ready', reason: 'ok', osVerificationStatus: 'unverified' },
  ]) {
    assert.deepEqual(sanitizeGitHubAuthStatus('win32', weakPayload, true), {
      platform: 'win32',
      state: 'unavailable',
      reason: 'isolation_unverified',
      repositories: [],
    });
  }

  // Missing live session downgrades ready -> locked / human_verification_required.
  assert.deepEqual(
    sanitizeGitHubAuthStatus(
      'linux',
      {
        state: 'ready',
        reason: 'ok',
        account: 'synthetic-human-01',
        repositories: ['acme/quest'],
      },
      false,
    ),
    {
      platform: 'linux',
      state: 'locked',
      reason: 'human_verification_required',
      repositories: [],
    },
  );

  // Action result sanitizer strips extra fields and rejects 'opened' on cancel.
  const actionOut = sanitizeGitHubAuthActionResult(
    { status: 'opened', userCode: 'SECRET-9999', verificationUri: 'https://github.com/login/device' },
    'connect',
  );
  assert.deepEqual(actionOut, { status: 'opened' });
  assert.deepEqual(Object.keys(actionOut), ['status']);

  assert.deepEqual(
    sanitizeGitHubAuthActionResult({ status: 'opened', isolationVerified: false }, 'connect'),
    { status: 'unavailable' },
  );
  assert.deepEqual(
    sanitizeGitHubAuthActionResult({ status: 'opened' }, 'cancel'),
    { status: 'failed' },
  );
});

test('status is always re-read from service and opened does not mutate cached status', async () => {
  let serviceState: 'locked' | 'ready' = 'locked';
  let statusCalls = 0;

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      statusCalls += 1;
      if (serviceState === 'locked') {
        return { state: 'locked', reason: 'human_verification_required', repositories: [] };
      }
      return {
        state: 'ready',
        reason: 'ok',
        account: 'synthetic-user',
        repositories: ['synthetic-org/quest'],
      };
    },
    async requestAuthorization(action) {
      assert.equal(action, 'connect');
      return { status: 'opened', userCode: 'SHOULD-BE-STRIPPED' };
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_1',
  });

  const before = await coordinator.getGitHubAuthStatus();
  assert.equal(before.state, 'locked');
  assert.equal(before.reason, 'human_verification_required');

  const openResult = await coordinator.requestGitHubAuthorization('connect');
  assert.deepEqual(openResult, { status: 'opened' });

  // Immediately re-reading still reflects service's live 'locked' state until isolated flow finishes.
  const stillLocked = await coordinator.getGitHubAuthStatus();
  assert.equal(stillLocked.state, 'locked');
  assert.equal(statusCalls, 2);

  // Once isolated service completes authorization, re-read returns 'ready'.
  serviceState = 'ready';
  const afterComplete = await coordinator.getGitHubAuthStatus();
  assert.deepEqual(afterComplete, {
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    account: 'synthetic-user',
    repositories: ['synthetic-org/quest'],
  });
  assert.equal(statusCalls, 3);
});

test('duplicate concurrent start requests are rejected without double-invoking the service', async () => {
  const pending = createDeferred<{ status: string }>();
  let startInvocations = 0;

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return { state: 'locked', reason: 'human_verification_required', repositories: [] };
    },
    async requestAuthorization(action) {
      if (action === 'connect' || action === 'reauthenticate') {
        startInvocations += 1;
        return pending.promise;
      }
      return { status: 'cancelled' };
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'win32',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_dup',
  });

  const firstPromise = coordinator.requestGitHubAuthorization('connect');
  const duplicateConnect = await coordinator.requestGitHubAuthorization('connect');
  const duplicateReauth = await coordinator.requestGitHubAuthorization('reauthenticate');

  assert.deepEqual(duplicateConnect, { status: 'failed' });
  assert.deepEqual(duplicateReauth, { status: 'failed' });
  assert.equal(startInvocations, 1);

  pending.resolve({ status: 'opened' });
  assert.deepEqual(await firstPromise, { status: 'opened' });
});

test('cancel aborts in-flight start and blocks late opened response', async () => {
  const pendingStart = createDeferred<{ status: string }>();
  const cancelNotifications: string[] = [];
  let startSignalAborted = false;

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return { state: 'locked', reason: 'human_verification_required', repositories: [] };
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect') {
        ctx.signal.addEventListener('abort', () => {
          startSignalAborted = true;
        });
        return pendingStart.promise;
      }
      return { status: 'cancelled' };
    },
    cancelActiveFlow(ctx) {
      cancelNotifications.push(ctx.reason);
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'darwin',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_cancel',
  });

  const startPromise = coordinator.requestGitHubAuthorization('connect');
  const cancelResult = await coordinator.requestGitHubAuthorization('cancel');
  assert.deepEqual(cancelResult, { status: 'cancelled' });
  assert.equal(startSignalAborted, true);
  assert.deepEqual(cancelNotifications, ['user_cancelled']);

  // Late response from the isolated service MUST NOT return 'opened'.
  pendingStart.resolve({ status: 'opened' });
  assert.deepEqual(await startPromise, { status: 'cancelled' });
});

test('window destruction prevents late status/action responses from succeeding', async () => {
  const pendingStart = createDeferred<{ status: string }>();
  const pendingStatus = createDeferred<unknown>();
  const cancelReasons: string[] = [];
  let windowAlive = true;

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return pendingStatus.promise;
    },
    async requestAuthorization() {
      return pendingStart.promise;
    },
    cancelActiveFlow(ctx) {
      cancelReasons.push(ctx.reason);
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => windowAlive,
    getActiveSessionId: () => 'sess_win',
  });

  const statusPromise = coordinator.getGitHubAuthStatus();
  const startPromise = coordinator.requestGitHubAuthorization('connect');

  windowAlive = false;
  coordinator.handleWindowDestroyed();
  assert.deepEqual(cancelReasons, ['window_destroyed']);

  // Late resolutions after window destruction must be discarded.
  pendingStatus.resolve({
    state: 'ready',
    reason: 'ok',
    account: 'stale-user',
    repositories: ['acme/stale'],
  });
  pendingStart.resolve({ status: 'opened' });

  assert.deepEqual(await statusPromise, {
    platform: 'linux',
    state: 'unavailable',
    reason: 'unreachable',
    repositories: [],
  });
  assert.deepEqual(await startPromise, { status: 'failed' });
});

test('session invalidation prevents late writes and blocks ready/opened until new session', async () => {
  const pendingStart = createDeferred<{ status: string }>();
  const pendingStatus = createDeferred<unknown>();
  let activeSessionId: string | undefined = 'sess_old';

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return pendingStatus.promise;
    },
    async requestAuthorization() {
      return pendingStart.promise;
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'win32',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSessionId,
  });

  const statusPromise = coordinator.getGitHubAuthStatus();
  const startPromise = coordinator.requestGitHubAuthorization('reauthenticate');

  activeSessionId = undefined;
  coordinator.handleSessionInvalidated();

  pendingStatus.resolve({
    state: 'ready',
    reason: 'ok',
    account: 'old-session-user',
    repositories: ['acme/repo'],
  });
  pendingStart.resolve({ status: 'opened' });

  assert.deepEqual(await statusPromise, {
    platform: 'win32',
    state: 'locked',
    reason: 'human_verification_required',
    repositories: [],
  });
  assert.deepEqual(await startPromise, { status: 'failed' });

  // New action while session is invalid is rejected without calling service.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), {
    status: 'failed',
  });
});

test('service disconnect and raw exceptions never leak raw error text and block late writes', async () => {
  const pendingStart = createDeferred<{ status: string }>();
  const pendingStatus = createDeferred<unknown>();

  const disconnectingService: IsolatedGitHubAuthService = {
    async getStatus() {
      return pendingStatus.promise;
    },
    async requestAuthorization() {
      return pendingStart.promise;
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service: disconnectingService,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_disc',
  });

  const statusPromise = coordinator.getGitHubAuthStatus();
  const startPromise = coordinator.requestGitHubAuthorization('connect');

  coordinator.handleServiceDisconnected();

  pendingStatus.resolve({
    state: 'ready',
    reason: 'ok',
    account: 'ghost-user',
    repositories: ['acme/ghost'],
  });
  pendingStart.resolve({ status: 'opened' });

  assert.deepEqual(await statusPromise, {
    platform: 'linux',
    state: 'unavailable',
    reason: 'unreachable',
    repositories: [],
  });
  assert.deepEqual(await startPromise, { status: 'unavailable' });

  // Service throwing raw secret/path error must return strictly whitelisted status with zero raw text.
  const secretThrowingService: IsolatedGitHubAuthService = {
    async getStatus() {
      throw new Error('ECONNREFUSED /run/user/1000/secret.sock token=gho_SUPERSECRET123');
    },
    async requestAuthorization() {
      const err = new Error('Socket broken: PEM -----BEGIN PRIVATE KEY-----') as Error & { code?: string };
      err.code = 'ECONNRESET';
      throw err;
    },
  };
  coordinator.setService(secretThrowingService);

  const errStatus = await coordinator.getGitHubAuthStatus();
  assert.deepEqual(errStatus, {
    platform: 'linux',
    state: 'unavailable',
    reason: 'unreachable',
    repositories: [],
  });
  assert.equal(JSON.stringify(errStatus).includes('SECRET'), false);
  assert.equal(JSON.stringify(errStatus).includes('/run/user'), false);

  const errAction = await coordinator.requestGitHubAuthorization('connect');
  assert.deepEqual(errAction, { status: 'unavailable' });
  assert.equal(JSON.stringify(errAction).includes('PRIVATE KEY'), false);
});

test('B1: handleSessionInvalidated locks out stale sessionId even if getter still returns old value until new session arrives', async () => {
  let activeSessionId: string | undefined = 'sess_old';
  let requestCalls = 0;

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return {
        platform: 'linux',
        state: 'ready',
        reason: 'ok',
        account: 'synthetic-user',
        repositories: ['acme/quest'],
      };
    },
    async requestAuthorization() {
      requestCalls += 1;
      return { status: 'opened' };
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSessionId,
  });

  // Before invalidation, sess_old is active.
  const initialStatus = await coordinator.getGitHubAuthStatus();
  assert.equal(initialStatus.state, 'ready');

  // Invalidate without clearing the stale getter (simulating cached startup ID).
  coordinator.handleSessionInvalidated();

  const afterInvalidationStatus = await coordinator.getGitHubAuthStatus();
  assert.deepEqual(afterInvalidationStatus, {
    platform: 'linux',
    state: 'locked',
    reason: 'human_verification_required',
    repositories: [],
  });
  const afterInvalidationConnect = await coordinator.requestGitHubAuthorization('connect');
  assert.deepEqual(afterInvalidationConnect, { status: 'failed' });
  assert.equal(requestCalls, 0);

  // Only a genuinely new non-revoked session ID unlocks the coordinator.
  activeSessionId = 'sess_new';
  const recoveredStatus = await coordinator.getGitHubAuthStatus();
  assert.equal(recoveredStatus.state, 'ready');
  assert.equal(recoveredStatus.account, 'synthetic-user');
});

test('B1: verifyActiveSession fails closed when live session is revoked or unconfirmable', async () => {
  let verificationResult: { valid: boolean; sessionId?: string; revoked?: boolean } = {
    valid: true,
    sessionId: 'sess_live_1',
  };

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return {
        platform: 'darwin',
        state: 'ready',
        reason: 'ok',
        account: 'synthetic-user',
        repositories: ['acme/quest'],
      };
    },
    async requestAuthorization() {
      return { status: 'opened' };
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'darwin',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_live_1',
    verifyActiveSession: async () => verificationResult,
  });

  assert.equal((await coordinator.getGitHubAuthStatus()).state, 'ready');

  // Cannot confirm session (e.g., daemon unreachable): must fail closed.
  verificationResult = { valid: false };
  assert.deepEqual(await coordinator.getGitHubAuthStatus(), {
    platform: 'darwin',
    state: 'locked',
    reason: 'human_verification_required',
    repositories: [],
  });
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), {
    status: 'failed',
  });

  // Explicit revocation locks out sess_live_1 permanently even if verification later claims it is valid again.
  verificationResult = { valid: false, revoked: true, sessionId: 'sess_live_1' };
  await coordinator.getGitHubAuthStatus();

  verificationResult = { valid: true, sessionId: 'sess_live_1' };
  assert.deepEqual(await coordinator.getGitHubAuthStatus(), {
    platform: 'darwin',
    state: 'locked',
    reason: 'human_verification_required',
    repositories: [],
  });
});

test('B1: replacing non-null service A with non-null service B invalidates pending responses from A', async () => {
  const pendingStatusA = createDeferred<unknown>();
  const pendingActionA = createDeferred<unknown>();
  const cancelledOnA: Array<{ requestId: string; sessionId: string; reason: string }> = [];

  const serviceA: IsolatedGitHubAuthService = {
    async getStatus() {
      return pendingStatusA.promise;
    },
    async requestAuthorization() {
      return pendingActionA.promise;
    },
    cancelActiveFlow(ctx) {
      cancelledOnA.push(ctx);
    },
  };

  const serviceB: IsolatedGitHubAuthService = {
    async getStatus() {
      return {
        platform: 'win32',
        state: 'ready',
        reason: 'ok',
        account: 'service-b-user',
        repositories: ['acme/service-b'],
      };
    },
    async requestAuthorization() {
      return { status: 'opened' };
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'win32',
    service: serviceA,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_switch',
  });

  const statusPromiseA = coordinator.getGitHubAuthStatus();
  const actionPromiseA = coordinator.requestGitHubAuthorization('connect');

  // Switch directly from non-null serviceA to non-null serviceB.
  coordinator.setService(serviceB);
  assert.equal(cancelledOnA.length, 1);
  assert.equal(cancelledOnA[0].reason, 'service_replaced');
  assert.equal(cancelledOnA[0].sessionId, 'sess_switch');

  // Late responses from A must NOT leak previous status or opened result.
  pendingStatusA.resolve({
    platform: 'win32',
    state: 'ready',
    reason: 'ok',
    account: 'previous-service-a',
    repositories: ['acme/previous'],
  });
  pendingActionA.resolve({ status: 'opened' });

  assert.deepEqual(await statusPromiseA, {
    platform: 'win32',
    state: 'unavailable',
    reason: 'unreachable',
    repositories: [],
  });
  assert.deepEqual(await actionPromiseA, { status: 'unavailable' });

  // New queries against serviceB work cleanly.
  const statusB = await coordinator.getGitHubAuthStatus();
  assert.deepEqual(statusB, {
    platform: 'win32',
    state: 'ready',
    reason: 'ok',
    account: 'service-b-user',
    repositories: ['acme/service-b'],
  });
});
