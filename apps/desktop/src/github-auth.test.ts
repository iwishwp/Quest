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

test('B2: opened retains active flow ownership, blocks sequential duplicate connect, and cancels exact session+request on window destroy', async () => {
  let startCalls = 0;
  let capturedRequestId = '';
  const cancelEvents: Array<{ requestId: string; sessionId: string; reason: string }> = [];

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return {
        platform: 'linux',
        state: 'locked',
        reason: 'human_verification_required',
        repositories: [],
        activeFlowState: 'pending',
      };
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect') {
        startCalls += 1;
        capturedRequestId = ctx.requestId;
        return { status: 'opened' };
      }
      return { status: 'cancelled' };
    },
    cancelActiveFlow(ctx) {
      cancelEvents.push(ctx);
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_flow_1',
  });

  // First connect opens the protected prompt and retains ownership.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  assert.equal(startCalls, 1);
  assert.ok(capturedRequestId.length > 0);

  // Sequential second connect while first flow is still open MUST be rejected without calling service again.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });
  assert.equal(startCalls, 1);

  // Destroying the window MUST cancel the still-open flow by its exact original session+request.
  coordinator.handleWindowDestroyed();
  assert.deepEqual(cancelEvents, [
    {
      requestId: capturedRequestId,
      sessionId: 'sess_flow_1',
      reason: 'window_destroyed',
    },
  ]);
});

test('B2: main document reload and flow timeout cancel opened flow by exact session+request', async () => {
  const startedIds: string[] = [];
  const cancelEvents: Array<{ requestId: string; sessionId: string; reason: string }> = [];

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return {
        platform: 'darwin',
        state: 'locked',
        reason: 'human_verification_required',
        repositories: [],
      };
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect') {
        startedIds.push(ctx.requestId);
        return { status: 'opened' };
      }
      return { status: 'cancelled' };
    },
    cancelActiveFlow(ctx) {
      cancelEvents.push(ctx);
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'darwin',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_reload',
    flowTimeoutMs: 40,
  });

  // 1. Main document reload cancels the opened flow cleanly.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  coordinator.handleMainDocumentReloaded();
  assert.deepEqual(cancelEvents[0], {
    requestId: startedIds[0],
    sessionId: 'sess_reload',
    reason: 'window_reloaded',
  });

  // 2. After reload cancellation, a new flow can start and will auto-cancel on timeout.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(cancelEvents[1], {
    requestId: startedIds[1],
    sessionId: 'sess_reload',
    reason: 'flow_timeout',
  });
});

test('B2: same-account reauthentication completes via terminal activeFlowState without requiring account change', async () => {
  let activeFlowState: 'pending' | 'completed' = 'pending';
  let observedActiveRequestId: string | undefined;
  let reauthCalls = 0;

  const service: IsolatedGitHubAuthService = {
    async getStatus(ctx) {
      observedActiveRequestId = ctx.activeRequestId;
      return {
        platform: 'win32',
        state: 'ready',
        reason: 'ok',
        account: 'same-human-account',
        repositories: ['acme/quest'],
        activeFlowRequestId: ctx.activeRequestId,
        activeFlowState,
      };
    },
    async requestAuthorization(action) {
      if (action === 'reauthenticate') {
        reauthCalls += 1;
        return { status: 'opened' };
      }
      return { status: 'cancelled' };
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'win32',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_reauth',
  });

  assert.deepEqual(await coordinator.requestGitHubAuthorization('reauthenticate'), {
    status: 'opened',
  });
  assert.equal(reauthCalls, 1);

  // While pending, re-reading status keeps the flow owned (duplicate reauth blocked).
  const pendingStatus = await coordinator.getGitHubAuthStatus();
  assert.equal(pendingStatus.account, 'same-human-account');
  assert.ok(observedActiveRequestId);
  assert.equal('activeFlowState' in pendingStatus, false);
  assert.deepEqual(await coordinator.requestGitHubAuthorization('reauthenticate'), {
    status: 'failed',
  });
  assert.equal(reauthCalls, 1);

  // Isolated service reports terminal state for the same account -> flow released cleanly.
  activeFlowState = 'completed';
  const doneStatus = await coordinator.getGitHubAuthStatus();
  assert.equal(doneStatus.account, 'same-human-account');
  assert.equal('activeFlowState' in doneStatus, false);

  // Now a subsequent reauthenticate is allowed again.
  activeFlowState = 'pending';
  assert.deepEqual(await coordinator.requestGitHubAuthorization('reauthenticate'), {
    status: 'opened',
  });
  assert.equal(reauthCalls, 2);
});

test('B2: old session invalidation and late cancel never affect a new session active flow', async () => {
  let activeSessionId: string | undefined = 'sess_1';
  const started: Array<{ requestId: string; sessionId: string }> = [];
  const cancelCalls: Array<{ requestId: string; sessionId: string; reason: string }> = [];
  const slowCancelForSess1 = createDeferred<void>();

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return {
        platform: 'linux',
        state: 'locked',
        reason: 'human_verification_required',
        repositories: [],
      };
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect') {
        started.push({ requestId: ctx.requestId, sessionId: ctx.sessionId });
        return { status: 'opened' };
      }
      return { status: 'cancelled' };
    },
    async cancelActiveFlow(ctx) {
      cancelCalls.push(ctx);
      if (ctx.sessionId === 'sess_1') {
        await slowCancelForSess1.promise;
      }
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSessionId,
  });

  // Session 1 opens flow 1.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  assert.equal(started[0].sessionId, 'sess_1');

  // Session 1 is invalidated (starts slow cancel for sess_1 + req_1).
  coordinator.handleSessionInvalidated();
  assert.deepEqual(cancelCalls[0], {
    requestId: started[0].requestId,
    sessionId: 'sess_1',
    reason: 'session_invalidated',
  });

  // Session 2 becomes active and opens flow 2.
  activeSessionId = 'sess_2';
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  assert.equal(started[1].sessionId, 'sess_2');

  // Late completion of sess_1's cancel MUST NOT affect sess_2's active flow.
  slowCancelForSess1.resolve();
  await Promise.resolve();

  // Session 2's flow is still owned (duplicate connect rejected).
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });

  // Explicit cancel on Session 2 cancels ONLY sess_2 + req_2.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('cancel'), { status: 'cancelled' });
  assert.deepEqual(cancelCalls[1], {
    requestId: started[1].requestId,
    sessionId: 'sess_2',
    reason: 'user_cancelled',
  });
});

test('M1: sanitizeGitHubAuthStatus blocks explicit token patterns, platform mismatch, malformed structures, and unverified short-code accounts without false positives', () => {
  // 1. Explicit token patterns in repositories are stripped (never passed through).
  const repoSanitized = sanitizeGitHubAuthStatus(
    'linux',
    {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      account: 'synthetic-human',
      repositories: [
        'acme/ghu_SYNTHETIC_SAMPLE',
        'acme/qhs_SYNTHETIC_SAMPLE',
        'acme/ghp_SYNTHETIC_TOKEN',
        'acme/github_pat_SYNTHETIC_TOKEN',
        'acme/qboot_SYNTHETIC_CODE',
        'acme/valid-repo',
      ],
    },
    true,
  );
  assert.deepEqual(repoSanitized, {
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    account: 'synthetic-human',
    repositories: ['acme/valid-repo'],
  });

  // 2. Unverified device user-code-shaped account (ABCD-EFGH) is rejected.
  assert.deepEqual(
    sanitizeGitHubAuthStatus(
      'linux',
      {
        platform: 'linux',
        state: 'ready',
        reason: 'ok',
        account: 'ABCD-EFGH',
        repositories: ['acme/quest'],
      },
      true,
    ),
    {
      platform: 'linux',
      state: 'unavailable',
      reason: 'unreachable',
      repositories: [],
    },
  );

  // 3. Explicit device_flow_prompt source or matching userCode is always rejected.
  assert.deepEqual(
    sanitizeGitHubAuthStatus(
      'linux',
      {
        platform: 'linux',
        state: 'ready',
        reason: 'ok',
        account: 'normal-user',
        accountSource: 'device_flow_prompt',
        repositories: ['acme/quest'],
      },
      true,
    ),
    {
      platform: 'linux',
      state: 'unavailable',
      reason: 'unreachable',
      repositories: [],
    },
  );

  // 4. Verified binding provenance allows legitimate 4-4 uppercase account without false positive,
  //    while still stripping provenance metadata.
  const verifiedAccount = sanitizeGitHubAuthStatus(
    'linux',
    {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      account: 'ABCD-EFGH',
      accountSource: 'verified_binding',
      repositories: ['acme/quest'],
    },
    true,
  );
  assert.deepEqual(verifiedAccount, {
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    account: 'ABCD-EFGH',
    repositories: ['acme/quest'],
  });
  assert.equal('accountSource' in verifiedAccount, false);

  // 5. Platform mismatch fails closed.
  assert.deepEqual(
    sanitizeGitHubAuthStatus(
      'linux',
      {
        platform: 'win32',
        state: 'ready',
        reason: 'ok',
        account: 'synthetic-human',
        repositories: ['acme/quest'],
      },
      true,
    ),
    {
      platform: 'linux',
      state: 'unavailable',
      reason: 'unreachable',
      repositories: [],
    },
  );

  // 6. Malformed structures (non-array repositories, non-string account, Date/Map objects) fail closed.
  for (const malformed of [
    { platform: 'linux', state: 'ready', reason: 'ok', repositories: 'acme/quest' },
    { platform: 'linux', state: 'ready', reason: 'ok', account: { login: 'x' }, repositories: [] },
    new Date(),
    new Map(),
  ]) {
    assert.deepEqual(sanitizeGitHubAuthStatus('linux', malformed, true), {
      platform: 'linux',
      state: 'unavailable',
      reason: 'unreachable',
      repositories: [],
    });
  }
});

test('B1-async: session switch A->B while getStatus/connect are pending with verifyActiveSession blocks stale ready/opened and cancels old flow', async () => {
  let currentSession = 'sess_A';
  const pendingStatusA = createDeferred<unknown>();
  const pendingConnectA = createDeferred<unknown>();
  const cancelCalls: Array<{ requestId: string; sessionId: string; reason: string }> = [];
  let reqA = '';

  const service: IsolatedGitHubAuthService = {
    async getStatus(ctx) {
      if (ctx.sessionId === 'sess_A') {
        return pendingStatusA.promise;
      }
      return {
        platform: 'linux',
        state: 'ready',
        reason: 'ok',
        account: 'user-b',
        repositories: ['acme/b'],
      };
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect' && ctx.sessionId === 'sess_A') {
        reqA = ctx.requestId;
        return pendingConnectA.promise;
      }
      return { status: 'opened' };
    },
    cancelActiveFlow(ctx) {
      cancelCalls.push(ctx);
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => currentSession,
    verifyActiveSession: async () => ({ valid: true, sessionId: currentSession }),
  });

  // Start both status and connect under sess_A (both enter service and suspend).
  const statusPromiseA = coordinator.getGitHubAuthStatus();
  const connectPromiseA = coordinator.requestGitHubAuthorization('connect');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(reqA.length > 0);

  // Switch active session A -> B without calling handleSessionInvalidated.
  currentSession = 'sess_B';

  // Release service promises for A.
  pendingStatusA.resolve({
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    account: 'user-a',
    repositories: ['acme/a'],
  });
  pendingConnectA.resolve({ status: 'opened' });

  const statusA = await statusPromiseA;
  assert.notEqual(statusA.state, 'ready');
  assert.equal(statusA.account, undefined);

  const connectA = await connectPromiseA;
  assert.deepEqual(connectA, { status: 'failed' });
  assert.deepEqual(cancelCalls, [
    {
      requestId: reqA,
      sessionId: 'sess_A',
      reason: 'session_invalidated',
    },
  ]);

  // Session B works cleanly immediately after.
  assert.deepEqual(await coordinator.getGitHubAuthStatus(), {
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    account: 'user-b',
    repositories: ['acme/b'],
  });
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
});

test('B1-async: late handleSessionInvalidated("A") and expired verification never revoke or cancel session B', async () => {
  let currentSession = 'sess_A';
  const slowVerifyA = createDeferred<{ valid: boolean; sessionId?: string; revoked?: boolean }>();
  let useSlowVerify = false;
  const cancelCalls: Array<{ requestId: string; sessionId: string; reason: string }> = [];

  const service: IsolatedGitHubAuthService = {
    async getStatus(ctx) {
      return {
        platform: 'darwin',
        state: 'ready',
        reason: 'ok',
        account: ctx.sessionId === 'sess_B' ? 'user-b' : 'user-a',
        repositories: ['acme/quest'],
      };
    },
    async requestAuthorization() {
      return { status: 'opened' };
    },
    cancelActiveFlow(ctx) {
      cancelCalls.push(ctx);
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'darwin',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => currentSession,
    verifyActiveSession: async () => {
      if (useSlowVerify) {
        useSlowVerify = false;
        return slowVerifyA.promise;
      }
      return { valid: true, sessionId: currentSession };
    },
  });

  // 1. Read status once under sess_A, then start a slow verification that will expire.
  assert.equal((await coordinator.getGitHubAuthStatus()).account, 'user-a');
  useSlowVerify = true;
  const staleVerifyStatusPromise = coordinator.getGitHubAuthStatus();

  // 2. Switch to sess_B and start B's flow.
  currentSession = 'sess_B';
  coordinator.handleMainDocumentReloaded();
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });

  // 3. Late targeted invalidation for "sess_A" MUST NOT revoke or cancel sess_B!
  coordinator.handleSessionInvalidated('sess_A');
  assert.equal(cancelCalls.length, 0);

  // 4. Expired verification from old epoch resolving { valid: false, revoked: true } MUST NOT affect sess_B!
  slowVerifyA.resolve({ valid: false, revoked: true, sessionId: 'sess_A' });
  await staleVerifyStatusPromise;
  assert.equal(cancelCalls.length, 0);

  // Session B remains ready and its active flow is still intact (duplicate connect still blocked).
  assert.equal((await coordinator.getGitHubAuthStatus()).account, 'user-b');
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });
});

test('B2-async: stale cancel awaiting verifyActiveSession across reload never cancels new same-session flow or sends duplicate cancel', async () => {
  const startedRequestIds: string[] = [];
  const cancelActiveFlowCalls: Array<{ requestId: string; sessionId: string; reason: string }> = [];
  const cancelActionCalls: string[] = [];
  const pendingVerifyForOldCancel = createDeferred<{ valid: boolean; sessionId?: string }>();
  let holdNextVerify = false;

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return {
        platform: 'linux',
        state: 'locked',
        reason: 'human_verification_required',
        repositories: [],
      };
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect') {
        startedRequestIds.push(ctx.requestId);
        return { status: 'opened' };
      }
      cancelActionCalls.push(ctx.requestId);
      return { status: 'cancelled' };
    },
    cancelActiveFlow(ctx) {
      cancelActiveFlowCalls.push(ctx);
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_A',
    verifyActiveSession: async () => {
      if (holdNextVerify) {
        holdNextVerify = false;
        return pendingVerifyForOldCancel.promise;
      }
      return { valid: true, sessionId: 'sess_A' };
    },
  });

  // 1. Session A opens req1.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  const req1 = startedRequestIds[0];

  // 2. Start cancel whose verifyActiveSession hangs.
  holdNextVerify = true;
  const staleCancelPromise = coordinator.requestGitHubAuthorization('cancel');

  // 3. Reload cancels req1 via window_reloaded.
  coordinator.handleMainDocumentReloaded();
  assert.deepEqual(cancelActiveFlowCalls, [
    { requestId: req1, sessionId: 'sess_A', reason: 'window_reloaded' },
  ]);

  // 4. Same session A opens a new flow req2.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  const req2 = startedRequestIds[1];
  assert.notEqual(req2, req1);

  // 5. Release the stale cancel's verification: MUST NOT cancel req2 or send duplicate cancel!
  pendingVerifyForOldCancel.resolve({ valid: true, sessionId: 'sess_A' });
  assert.deepEqual(await staleCancelPromise, { status: 'failed' });
  assert.equal(cancelActiveFlowCalls.length, 1);
  assert.equal(cancelActionCalls.length, 0);

  // 6. req2 is still owned (duplicate connect rejected).
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });
});

test('B2-async: concurrent duplicate cancels for the same flow send cancel only once', async () => {
  const cancelActiveFlowCalls: string[] = [];
  const cancelActionCalls: string[] = [];
  const v1 = createDeferred<{ valid: boolean; sessionId?: string }>();
  const v2 = createDeferred<{ valid: boolean; sessionId?: string }>();
  let holdCancels = false;
  let cancelVerifyIndex = 0;

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return {
        platform: 'win32',
        state: 'locked',
        reason: 'human_verification_required',
        repositories: [],
      };
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect') return { status: 'opened' };
      cancelActionCalls.push(ctx.requestId);
      return { status: 'cancelled' };
    },
    cancelActiveFlow(ctx) {
      cancelActiveFlowCalls.push(ctx.requestId);
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'win32',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_dup_cancel',
    verifyActiveSession: async () => {
      if (holdCancels) {
        cancelVerifyIndex += 1;
        if (cancelVerifyIndex === 1) return v1.promise;
        if (cancelVerifyIndex === 2) return v2.promise;
      }
      return { valid: true, sessionId: 'sess_dup_cancel' };
    },
  });

  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });

  holdCancels = true;
  const c1 = coordinator.requestGitHubAuthorization('cancel');
  const c2 = coordinator.requestGitHubAuthorization('cancel');
  v1.resolve({ valid: true, sessionId: 'sess_dup_cancel' });
  v2.resolve({ valid: true, sessionId: 'sess_dup_cancel' });

  const [r1, r2] = await Promise.all([c1, c2]);
  assert.deepEqual(r1, { status: 'cancelled' });
  assert.deepEqual(r2, { status: 'failed' });
  assert.equal(cancelActiveFlowCalls.length, 1);
  assert.equal(cancelActionCalls.length, 1);
});

test('M1-flow: isTerminalFlowReported releases ONLY when both activeFlowRequestId and terminal activeFlowState strictly match', async () => {
  let connectCalls = 0;
  let statusPayload: Record<string, unknown> = {
    platform: 'linux',
    state: 'locked',
    reason: 'human_verification_required',
    repositories: [],
    activeFlowRequestId: 'other-request-id',
    activeFlowState: 'pending',
  };
  let capturedReqId = '';

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return statusPayload;
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect' || action === 'reauthenticate') {
        connectCalls += 1;
        capturedReqId = ctx.requestId;
        return { status: 'opened' };
      }
      return { status: 'cancelled' };
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_m1',
    verifyActiveSession: async () => ({ valid: true, sessionId: 'sess_m1' }),
  });

  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  assert.equal(connectCalls, 1);

  // None of these partial/mismatched/null payloads may release our active flow:
  const nonReleasingPayloads: Array<Record<string, unknown>> = [
    { activeFlowRequestId: 'other-request-id', activeFlowState: 'pending' },
    { activeFlowRequestId: 'other-request-id', activeFlowState: 'completed' },
    { activeFlowRequestId: null },
    { activeFlowRequestId: null, activeFlowState: 'completed' },
    { activeFlowState: 'completed' }, // standalone state without matching activeFlowRequestId
    { activeFlowRequestId: capturedReqId, activeFlowState: 'pending' },
    { activeFlowRequestId: capturedReqId }, // matching ID without terminal state
  ];

  for (const extra of nonReleasingPayloads) {
    statusPayload = {
      platform: 'linux',
      state: 'locked',
      reason: 'human_verification_required',
      repositories: [],
      ...extra,
    };
    await coordinator.getGitHubAuthStatus();
    assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });
    assert.equal(connectCalls, 1);
  }

  // Only when BOTH activeFlowRequestId === capturedReqId AND activeFlowState is terminal does it release.
  statusPayload = {
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    account: 'synthetic-user',
    repositories: ['acme/quest'],
    activeFlowRequestId: capturedReqId,
    activeFlowState: 'completed',
  };
  await coordinator.getGitHubAuthStatus();
  assert.deepEqual(await coordinator.requestGitHubAuthorization('reauthenticate'), {
    status: 'opened',
  });
  assert.equal(connectCalls, 2);
});

test('M2-timeout: start request timeout cancels original flow exactly once without misreporting cancelled or affecting new flow', async () => {
  const startedRequestIds: string[] = [];
  const cancelCalls: Array<{ requestId: string; sessionId: string; reason: string }> = [];
  let slowFirstCall = true;

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      return {
        platform: 'linux',
        state: 'locked',
        reason: 'human_verification_required',
        repositories: [],
      };
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect') {
        startedRequestIds.push(ctx.requestId);
        if (slowFirstCall) {
          slowFirstCall = false;
          // Ignore ctx.signal and resolve late after requestTimeoutMs (25ms).
          await new Promise((r) => setTimeout(r, 60));
          return { status: 'opened' };
        }
        return { status: 'opened' };
      }
      return { status: 'cancelled' };
    },
    cancelActiveFlow(ctx) {
      cancelCalls.push(ctx);
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_timeout',
    verifyActiveSession: async () => ({ valid: true, sessionId: 'sess_timeout' }),
    requestTimeoutMs: 25,
  });

  // First connect times out at 25ms -> returns 'unavailable' (NOT 'cancelled') and cancels exact req1.
  const firstResult = await coordinator.requestGitHubAuthorization('connect');
  assert.deepEqual(firstResult, { status: 'unavailable' });
  const req1 = startedRequestIds[0];
  assert.deepEqual(cancelCalls, [
    {
      requestId: req1,
      sessionId: 'sess_timeout',
      reason: 'flow_timeout',
    },
  ]);

  // A new connect succeeds immediately and is NOT disturbed when req1's ignored promise resolves at 60ms.
  const secondResult = await coordinator.requestGitHubAuthorization('connect');
  assert.deepEqual(secondResult, { status: 'opened' });
  const req2 = startedRequestIds[1];
  assert.notEqual(req2, req1);

  await new Promise((r) => setTimeout(r, 60));
  // Still only the single timeout cancel for req1; req2 remains active (duplicate connect rejected).
  assert.equal(cancelCalls.length, 1);
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });
});

test('interactiveHumanVerificationAvailable is surfaced strictly on locked/human_verification_required with live session and verified isolation', async () => {
  // 1. Live session + explicit boolean true -> surfaced
  assert.deepEqual(
    sanitizeGitHubAuthStatus(
      'linux',
      {
        platform: 'linux',
        state: 'locked',
        reason: 'human_verification_required',
        repositories: [],
        interactiveHumanVerificationAvailable: true,
      },
      true,
    ),
    {
      platform: 'linux',
      state: 'locked',
      reason: 'human_verification_required',
      repositories: [],
      interactiveHumanVerificationAvailable: true,
    },
  );

  // 2. Missing live session -> stripped even if service sent true
  const noSession = sanitizeGitHubAuthStatus(
    'linux',
    {
      platform: 'linux',
      state: 'locked',
      reason: 'human_verification_required',
      repositories: [],
      interactiveHumanVerificationAvailable: true,
    },
    false,
  );
  assert.equal(noSession.state, 'locked');
  assert.equal('interactiveHumanVerificationAvailable' in noSession, false);

  // 3. Omitted / false / non-boolean -> stripped
  for (const val of [undefined, false, 'true', 1, {}]) {
    const res = sanitizeGitHubAuthStatus(
      'linux',
      {
        platform: 'linux',
        state: 'locked',
        reason: 'human_verification_required',
        repositories: [],
        interactiveHumanVerificationAvailable: val,
      },
      true,
    );
    assert.equal(res.state, 'locked');
    assert.equal('interactiveHumanVerificationAvailable' in res, false);
  }

  // 4. Unverified isolation -> fails closed to unavailable/isolation_unverified without flag
  const unverified = sanitizeGitHubAuthStatus(
    'linux',
    {
      platform: 'linux',
      state: 'locked',
      reason: 'human_verification_required',
      repositories: [],
      isolationVerified: false,
      interactiveHumanVerificationAvailable: true,
    },
    true,
  );
  assert.deepEqual(unverified, {
    platform: 'linux',
    state: 'unavailable',
    reason: 'isolation_unverified',
    repositories: [],
  });

  // 5. Ready or unavailable -> never surfaces interactiveHumanVerificationAvailable
  const ready = sanitizeGitHubAuthStatus(
    'linux',
    {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      repositories: [],
      interactiveHumanVerificationAvailable: true,
    },
    true,
  );
  assert.equal('interactiveHumanVerificationAvailable' in ready, false);

  const unavailable = sanitizeGitHubAuthStatus(
    'linux',
    {
      platform: 'linux',
      state: 'unavailable',
      reason: 'service_missing',
      repositories: [],
      interactiveHumanVerificationAvailable: true,
    },
    true,
  );
  assert.equal('interactiveHumanVerificationAvailable' in unavailable, false);
});

test('interactive verification lifecycle: passive refresh never prompts, supports connect/pending/cancel/failure/reauthenticate and session isolation', async () => {
  let activeSession: string | undefined = 'sess_interactive';
  let statusCalls = 0;
  const authActions: Array<{ action: string; requestId: string; sessionId: string }> = [];
  const cancelHooks: Array<{ requestId: string; sessionId: string; reason: string }> = [];
  let mode: 'locked_interactive' | 'pending_locked' | 'ready_bound' = 'locked_interactive';
  let nextConnectResult: { status: string } = { status: 'opened' };
  let activeRequestId: string | undefined;

  const service: IsolatedGitHubAuthService = {
    async getStatus() {
      statusCalls += 1;
      if (mode === 'locked_interactive') {
        return {
          platform: 'linux',
          state: 'locked',
          reason: 'human_verification_required',
          repositories: [],
          interactiveHumanVerificationAvailable: true,
        };
      }
      if (mode === 'pending_locked') {
        return {
          platform: 'linux',
          state: 'locked',
          reason: 'human_verification_required',
          repositories: [],
          interactiveHumanVerificationAvailable: true,
          activeFlowRequestId: activeRequestId,
          activeFlowState: 'pending',
        };
      }
      return {
        platform: 'linux',
        state: 'ready',
        reason: 'ok',
        account: 'synth-human',
        repositories: ['acme/quest'],
        activeFlowRequestId: activeRequestId,
        activeFlowState: 'completed',
      };
    },
    async requestAuthorization(action, ctx) {
      authActions.push({ action, requestId: ctx.requestId, sessionId: ctx.sessionId });
      if (action === 'connect' || action === 'reauthenticate') {
        if (nextConnectResult.status === 'opened') {
          activeRequestId = ctx.requestId;
        }
        return nextConnectResult;
      }
      return { status: 'cancelled' };
    },
    cancelActiveFlow(ctx) {
      cancelHooks.push(ctx);
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSession,
    verifyActiveSession: async () =>
      activeSession ? { valid: true, sessionId: activeSession } : { valid: false },
  });

  // 1. Passive refresh returns locked + interactiveHumanVerificationAvailable without calling requestAuthorization.
  const initial = await coordinator.getGitHubAuthStatus();
  assert.deepEqual(initial, {
    platform: 'linux',
    state: 'locked',
    reason: 'human_verification_required',
    repositories: [],
    interactiveHumanVerificationAvailable: true,
  });
  assert.equal(statusCalls, 1);
  assert.equal(authActions.length, 0);

  // 2. Denied/failed interactive verification releases flow cleanly so user can retry.
  nextConnectResult = { status: 'cancelled' };
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'cancelled' });
  nextConnectResult = { status: 'failed' };
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });

  // 3. Successful connect opens flow, blocks duplicate connect, and preserves authorizationPending while locked.
  nextConnectResult = { status: 'opened' };
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });

  mode = 'pending_locked';
  const pendingStatus = await coordinator.getGitHubAuthStatus();
  assert.deepEqual(pendingStatus, {
    platform: 'linux',
    state: 'locked',
    reason: 'human_verification_required',
    repositories: [],
    interactiveHumanVerificationAvailable: true,
    authorizationPending: true,
  });

  // 4. Cancel works and clears pending flow.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('cancel'), { status: 'cancelled' });
  mode = 'locked_interactive';
  const afterCancel = await coordinator.getGitHubAuthStatus();
  assert.equal(afterCancel.authorizationPending, undefined);

  // 5. Re-connect -> completes to ready_bound -> reauthenticate works.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  mode = 'ready_bound';
  const boundStatus = await coordinator.getGitHubAuthStatus();
  assert.equal(boundStatus.state, 'ready');
  assert.equal(boundStatus.account, 'synth-human');
  assert.equal('interactiveHumanVerificationAvailable' in boundStatus, false);
  assert.deepEqual(await coordinator.requestGitHubAuthorization('reauthenticate'), { status: 'opened' });

  // 6. Session invalidation cancels active flow and strips interactiveHumanVerificationAvailable.
  const openedReq = activeRequestId;
  activeSession = undefined;
  coordinator.handleSessionInvalidated('sess_interactive');
  assert.ok(cancelHooks.some((c) => c.requestId === openedReq && c.reason === 'session_invalidated'));

  mode = 'locked_interactive';
  const invalidatedStatus = await coordinator.getGitHubAuthStatus();
  assert.deepEqual(invalidatedStatus, {
    platform: 'linux',
    state: 'locked',
    reason: 'human_verification_required',
    repositories: [],
  });
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });
});
