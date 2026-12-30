import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DesktopGitHubAuthCoordinator,
  type IsolatedGitHubAuthService,
} from './github-auth-coordinator.js';
import {
  loadDesktopIsolatedGitHubAuthService,
  resolveDesktopClientModulePath,
} from './isolated-github-auth-bridge.js';

test('loadDesktopIsolatedGitHubAuthService wires Track A desktop-client and fails closed by default across all three platforms', async () => {
  const resolved = resolveDesktopClientModulePath();
  assert.ok(resolved, 'compiled desktop-client.js should be resolvable after daemon build');

  for (const platform of ['linux', 'win32', 'darwin'] as const) {
    const service = await loadDesktopIsolatedGitHubAuthService({ platform });
    assert.ok(service, `expected narrow client adapter for ${platform}`);

    const coordinator = new DesktopGitHubAuthCoordinator({
      platform,
      service,
      isWindowAlive: () => true,
      getActiveSessionId: () => 'qhs_test_session_1',
    });

    const status = await coordinator.getGitHubAuthStatus();
    assert.deepEqual(status, {
      platform,
      state: 'unavailable',
      reason: 'service_missing',
      repositories: [],
    });
    assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), {
      status: 'unavailable',
    });
  }
});

test('coordinator exposes only non-secret authorizationPending boolean while flow is pending and releases on matching terminal state', async () => {
  let activeReqId: string | undefined;
  let flowState: 'pending' | 'completed' = 'pending';

  const mockService: IsolatedGitHubAuthService = {
    async getStatus(ctx) {
      if (ctx.activeRequestId && ctx.activeRequestId === activeReqId) {
        return {
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          account: flowState === 'completed' ? 'DEMO-2026' : undefined,
          accountSource: flowState === 'completed' ? 'verified_binding' : undefined,
          repositories: flowState === 'completed' ? ['acme/quest'] : [],
          activeFlowRequestId: activeReqId,
          activeFlowState: flowState,
        };
      }
      return {
        platform: 'linux',
        state: 'ready',
        reason: 'ok',
        repositories: [],
      };
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect') {
        activeReqId = ctx.requestId;
        flowState = 'pending';
        return { status: 'opened' };
      }
      if (action === 'cancel') {
        return { status: 'cancelled' };
      }
      return { status: 'failed' };
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service: mockService,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'qhs_session_a',
  });

  // 1. Before connect: no authorizationPending field
  const initial = await coordinator.getGitHubAuthStatus();
  assert.deepEqual(initial, {
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    repositories: [],
  });
  assert.equal('authorizationPending' in initial, false);

  // 2. Connect -> opened
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  assert.ok(activeReqId);

  // 3. Early status refresh while still pending -> authorizationPending: true, ZERO requestId/flowId/accountSource leaked
  const pendingStatus = await coordinator.getGitHubAuthStatus();
  assert.deepEqual(pendingStatus, {
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    repositories: [],
    authorizationPending: true,
  });
  assert.equal(JSON.stringify(pendingStatus).includes(activeReqId!), false);
  assert.equal('activeFlowRequestId' in pendingStatus, false);
  assert.equal('activeFlowState' in pendingStatus, false);
  assert.equal('accountSource' in pendingStatus, false);

  // 4. Duplicate connect while pending MUST fail
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });

  // 5. Complete flow with verified 4-4 real login DEMO-2026 -> matching terminal state releases activeFlow and clears authorizationPending
  flowState = 'completed';
  const completedStatus = await coordinator.getGitHubAuthStatus();
  assert.deepEqual(completedStatus, {
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    account: 'DEMO-2026',
    repositories: ['acme/quest'],
  });
  assert.equal('authorizationPending' in completedStatus, false);
});
