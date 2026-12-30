import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DesktopGitHubAuthCoordinator,
  type IsolatedGitHubAuthService,
} from './github-auth-coordinator.js';
import {
  loadDesktopIsolatedGitHubAuthService,
  resolveDesktopClientModulePath,
} from './isolated-github-auth-bridge.js';

test('B1: resolveDesktopClientModulePath and loader never fall back to process.cwd() and reject symlinks', async () => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-b1-empty-install-'));
  const emptyDesktopDist = path.join(emptyRoot, 'apps', 'desktop', 'dist');
  fs.mkdirSync(emptyDesktopDist, { recursive: true });

  try {
    // Even though process.cwd() is the repo root containing apps/daemon/dist/.../desktop-client.js,
    // an empty installation root MUST return undefined / null (fail closed).
    assert.equal(resolveDesktopClientModulePath(emptyDesktopDist), undefined);
    assert.equal(await loadDesktopIsolatedGitHubAuthService({ baseDir: emptyDesktopDist }), null);

    // Symlink at the expected installation path MUST also be rejected.
    const builtClient = resolveDesktopClientModulePath();
    assert.ok(builtClient);
    const symlinkDir = path.join(emptyRoot, 'apps', 'daemon', 'dist', 'credential-broker', 'host');
    fs.mkdirSync(symlinkDir, { recursive: true });
    fs.symlinkSync(builtClient, path.join(symlinkDir, 'desktop-client.js'));
    assert.equal(resolveDesktopClientModulePath(emptyDesktopDist), undefined);
    assert.equal(await loadDesktopIsolatedGitHubAuthService({ baseDir: emptyDesktopDist }), null);
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('M1: uncertain start (lost reply returning unavailable) triggers exact cancel so retry succeeds cleanly', async () => {
  let pendingReqId: string | null = null;
  const terminalStates = new Map<string, 'cancelled' | 'completed'>();
  const cancelCalls: Array<{ requestId: string; sessionId: string }> = [];
  let dropFirstStartReply = true;

  const service: IsolatedGitHubAuthService = {
    async getStatus(ctx) {
      const id = ctx.activeRequestId;
      if (id && pendingReqId === id) {
        return {
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          repositories: [],
          activeFlowRequestId: id,
          activeFlowState: 'pending',
        };
      }
      if (id && terminalStates.has(id)) {
        return {
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          repositories: [],
          activeFlowRequestId: id,
          activeFlowState: terminalStates.get(id),
        };
      }
      return { platform: 'linux', state: 'ready', reason: 'ok', repositories: [] };
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect') {
        if (pendingReqId !== null) return { status: 'failed' };
        pendingReqId = ctx.requestId;
        if (dropFirstStartReply) {
          dropFirstStartReply = false;
          // Simulates IPC reply lost / adapter returning unavailable after host already opened flow.
          return { status: 'unavailable' };
        }
        return { status: 'opened' };
      }
      if (action === 'cancel') {
        if (pendingReqId === ctx.requestId) {
          terminalStates.set(pendingReqId, 'cancelled');
          pendingReqId = null;
          return { status: 'cancelled' };
        }
        return { status: 'failed' };
      }
      return { status: 'failed' };
    },
    async cancelActiveFlow(ctx) {
      cancelCalls.push({ requestId: ctx.requestId, sessionId: ctx.sessionId });
      if (pendingReqId === ctx.requestId) {
        terminalStates.set(pendingReqId, 'cancelled');
        pendingReqId = null;
      }
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_m1_a',
  });

  // 1. Start returns unavailable (never falsely reports opened), exact cancel cleans up orphaned broker flow.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'unavailable' });
  assert.equal(cancelCalls.length, 1);
  assert.equal(cancelCalls[0]?.sessionId, 'sess_m1_a');
  assert.equal(pendingReqId, null, 'orphaned flow must be cancelled by exact requestId');

  // 2. Subsequent retry connect succeeds cleanly with a new requestId.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  assert.ok(pendingReqId);
  assert.notEqual(pendingReqId, cancelCalls[0]?.requestId);
});

test('M1: uncertain start with lost cancel receipt retains pending ownership (authorizationPending) and blocks blind retry until cancelled', async () => {
  let pendingReqId: string | null = null;
  let dropCancel = true;

  const service: IsolatedGitHubAuthService = {
    async getStatus(ctx) {
      if (ctx.activeRequestId && pendingReqId === ctx.activeRequestId) {
        return {
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          repositories: [],
          activeFlowRequestId: pendingReqId,
          activeFlowState: 'pending',
        };
      }
      return { platform: 'linux', state: 'ready', reason: 'ok', repositories: [] };
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect') {
        if (pendingReqId !== null) return { status: 'failed' };
        pendingReqId = ctx.requestId;
        return { status: 'unavailable' };
      }
      if (action === 'cancel') {
        if (!dropCancel) {
          if (pendingReqId === ctx.requestId) {
            pendingReqId = null;
          }
          return { status: 'cancelled' };
        }
        return { status: 'unavailable' };
      }
      return { status: 'failed' };
    },
    async cancelActiveFlow(ctx) {
      if (!dropCancel && pendingReqId === ctx.requestId) {
        pendingReqId = null;
      }
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_m1_b',
  });

  // 1. Start returns unavailable (never opened), reconcile cancel is dropped, probe sees still pending -> retains ownership.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'unavailable' });
  assert.ok(pendingReqId);

  // 2. Next getGitHubAuthStatus surfaces authorizationPending: true so UI restores Cancel button.
  const status = await coordinator.getGitHubAuthStatus();
  assert.equal(status.state, 'ready');
  assert.equal(status.authorizationPending, true);
  assert.equal('activeFlowRequestId' in status, false);

  // 3. Blind duplicate connect is blocked while still pending.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });

  // 4. User cancels while cancel receipt is STILL lost -> returns unavailable, next getStatus re-adopts pending!
  assert.deepEqual(await coordinator.requestGitHubAuthorization('cancel'), { status: 'unavailable' });
  const stillPendingAfterLostCancel = await coordinator.getGitHubAuthStatus();
  assert.equal(stillPendingAfterLostCancel.authorizationPending, true);

  // 5. Once cancel transport recovers, explicit cancel succeeds and clears pending state.
  dropCancel = false;
  assert.deepEqual(await coordinator.requestGitHubAuthorization('cancel'), { status: 'cancelled' });
  assert.equal(pendingReqId, null);
  const afterCancel = await coordinator.getGitHubAuthStatus();
  assert.equal('authorizationPending' in afterCancel, false);
});

test('M1: late open after unreachable reconcile probe is adopted on next getStatus', async () => {
  let pendingReqId: string | null = null;
  let probeReachable = false;

  const service: IsolatedGitHubAuthService = {
    async getStatus(ctx) {
      if (!probeReachable) {
        const err = new Error('temporary disconnect') as Error & { code?: string };
        err.code = 'ECONNRESET';
        throw err;
      }
      if (ctx.activeRequestId && pendingReqId === ctx.activeRequestId) {
        return {
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          repositories: [],
          activeFlowRequestId: pendingReqId,
          activeFlowState: 'pending',
        };
      }
      return { platform: 'linux', state: 'ready', reason: 'ok', repositories: [] };
    },
    async requestAuthorization(action, ctx) {
      if (action === 'connect') {
        pendingReqId = ctx.requestId;
        return { status: 'unavailable' };
      }
      if (action === 'cancel' && pendingReqId === ctx.requestId) {
        pendingReqId = null;
        return { status: 'cancelled' };
      }
      return { status: 'failed' };
    },
    async cancelActiveFlow() {
      if (!probeReachable) throw new Error('unreachable');
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'sess_m1_c',
  });

  // 1. Start returns unavailable and reconcile probe is unreachable -> records uncertainFlow.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'unavailable' });

  // 2. Host comes back reachable with that exact requestId pending (late open) -> next getStatus adopts it!
  probeReachable = true;
  const recovered = await coordinator.getGitHubAuthStatus();
  assert.equal(recovered.state, 'ready');
  assert.equal(recovered.authorizationPending, true);

  // 3. User can now cancel the adopted late-opened flow cleanly.
  assert.deepEqual(await coordinator.requestGitHubAuthorization('cancel'), { status: 'cancelled' });
  assert.equal(pendingReqId, null);
});

test('M1-consecutive-unreachable: preserves original requestId across multiple non-throwing unreachable status reads, blocks blind retry, recovers pending or terminal cleanly, and isolates session switches', async () => {
  const UNREACHABLE_STATUS = {
    platform: 'linux',
    state: 'unavailable',
    reason: 'unreachable',
    repositories: [],
  } as const;

  let reachable = false;
  let pendingReqId: string | null = null;
  let pendingOwnerSession: string | null = null;
  const terminalStates = new Map<string, 'cancelled' | 'completed'>();
  let connectCalls = 0;
  let activeSessionId = 'sess_A';
  const queriedIdsBySession: Array<{ sessionId?: string; activeRequestId?: string }> = [];

  const service: IsolatedGitHubAuthService = {
    async getStatus(ctx) {
      queriedIdsBySession.push({ sessionId: ctx.sessionId, activeRequestId: ctx.activeRequestId });
      if (!reachable) {
        // Real desktop-client.ts format on disconnect: returns object, does NOT throw.
        return { ...UNREACHABLE_STATUS, repositories: [] };
      }
      if (ctx.activeRequestId && pendingReqId === ctx.activeRequestId && pendingOwnerSession === ctx.sessionId) {
        return {
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          repositories: [],
          activeFlowRequestId: pendingReqId,
          activeFlowState: 'pending',
        };
      }
      if (ctx.activeRequestId && terminalStates.has(ctx.activeRequestId)) {
        return {
          platform: 'linux',
          state: 'ready',
          reason: 'ok',
          repositories: [],
          activeFlowRequestId: ctx.activeRequestId,
          activeFlowState: terminalStates.get(ctx.activeRequestId),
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
        connectCalls += 1;
        if (!reachable) {
          // Host recorded flow under original requestId before reply was lost.
          pendingReqId = ctx.requestId;
          pendingOwnerSession = ctx.sessionId;
          return { status: 'unavailable' };
        }
        if (pendingReqId !== null && pendingOwnerSession === ctx.sessionId) {
          return { status: 'failed' };
        }
        pendingReqId = ctx.requestId;
        pendingOwnerSession = ctx.sessionId;
        return { status: 'opened' };
      }
      if (action === 'cancel') {
        if (!reachable) {
          return { status: 'unavailable' };
        }
        if (pendingReqId === ctx.requestId && pendingOwnerSession === ctx.sessionId) {
          terminalStates.set(pendingReqId, 'cancelled');
          pendingReqId = null;
          pendingOwnerSession = null;
        }
        return { status: 'cancelled' };
      }
      return { status: 'failed' };
    },
    async cancelActiveFlow(ctx) {
      if (!reachable) {
        return; // Exact cancel lost while unreachable
      }
      if (pendingReqId === ctx.requestId && pendingOwnerSession === ctx.sessionId) {
        terminalStates.set(pendingReqId, 'cancelled');
        pendingReqId = null;
        pendingOwnerSession = null;
      }
    },
  };

  const coordinator = new DesktopGitHubAuthCoordinator({
    platform: 'linux',
    service,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSessionId,
  });

  // 1. Start connect while unreachable -> host records original ID, returns unavailable (connectCalls = 1).
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'unavailable' });
  assert.equal(connectCalls, 1);
  const originalReqId = pendingReqId;
  assert.ok(originalReqId);

  // 2. Two consecutive getGitHubAuthStatus reads return real non-throwing unreachable object -> MUST retain originalReqId!
  for (let i = 0; i < 2; i += 1) {
    const s = await coordinator.getGitHubAuthStatus();
    assert.deepEqual(s, UNREACHABLE_STATUS);
    assert.equal(queriedIdsBySession.at(-1)?.activeRequestId, originalReqId);
  }

  // 3. Direct retry connect while STILL unreachable -> MUST NOT send a 2nd connect or overwrite originalReqId!
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'unavailable' });
  assert.equal(connectCalls, 1, 'direct retry while unreachable must not invoke service.requestAuthorization(connect)');
  assert.equal(pendingReqId, originalReqId);

  // 4. Session switch to sess_B while sess_A has uncertainFlow -> sess_B is isolated and does NOT query sess_A's ID.
  activeSessionId = 'sess_B';
  reachable = true;
  const statusB = await coordinator.getGitHubAuthStatus();
  assert.equal(statusB.state, 'ready');
  assert.equal('authorizationPending' in statusB, false);
  assert.equal(queriedIdsBySession.at(-1)?.activeRequestId, undefined);

  // 5. Switch back to sess_A (now reachable, originalReqId still pending) -> queries originalReqId & restores authorizationPending: true!
  activeSessionId = 'sess_A';
  const recoveredA = await coordinator.getGitHubAuthStatus();
  assert.equal(recoveredA.state, 'ready');
  assert.equal(recoveredA.authorizationPending, true);
  assert.equal(queriedIdsBySession.at(-1)?.activeRequestId, originalReqId);
  assert.equal(connectCalls, 1);

  // 6. Direct retry while adopted pending -> blocked (connectCalls still 1).
  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });
  assert.equal(connectCalls, 1);

  // 7. Cancel receipt lost + consecutive unreachable read -> recovers pending again, then clean cancel allows new connect!
  reachable = false;
  assert.deepEqual(await coordinator.requestGitHubAuthorization('cancel'), { status: 'unavailable' });
  assert.deepEqual(await coordinator.getGitHubAuthStatus(), UNREACHABLE_STATUS);
  assert.equal(queriedIdsBySession.at(-1)?.activeRequestId, originalReqId);

  reachable = true;
  const recoveredAfterLostCancel = await coordinator.getGitHubAuthStatus();
  assert.equal(recoveredAfterLostCancel.authorizationPending, true);

  // Now host cancels cleanly -> matching terminal state clears flow, subsequent connect succeeds cleanly (connectCalls = 2)!
  assert.deepEqual(await coordinator.requestGitHubAuthorization('cancel'), { status: 'cancelled' });
  assert.equal(pendingReqId, null);
  const cleanAfterCancel = await coordinator.getGitHubAuthStatus();
  assert.equal('authorizationPending' in cleanAfterCancel, false);

  assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  assert.equal(connectCalls, 2);
});

test('Major: re-verifies live session & concurrency lock after reconcilePriorUncertainBeforeStart (zero stale start on A->B switch/invalidation, no stale pending adoption blocking B, positive same-user control)', async () => {
  const UNREACHABLE = {
    platform: 'linux',
    state: 'unavailable',
    reason: 'unreachable',
    repositories: [],
  } as const;

  // --- Subcase 1: A->B switch without epoch bump while reconcile probe awaits (probe returns cancelled) -> ZERO 2nd connect! ---
  {
    let currentSession: string | undefined = 'sess_A';
    let reachable = false;
    let holdProbe = false;
    let releaseProbe: (() => void) | undefined;
    let origReqId: string | undefined;
    const connectInvocations: Array<{ liveSession: string | undefined; passedSession: string }> = [];

    const service: IsolatedGitHubAuthService = {
      async getStatus(ctx) {
        if (!reachable) return { ...UNREACHABLE, repositories: [] };
        if (holdProbe) {
          holdProbe = false;
          await new Promise<void>((r) => {
            releaseProbe = r;
          });
        }
        if (ctx.activeRequestId && ctx.activeRequestId === origReqId) {
          return {
            platform: 'linux',
            state: 'ready',
            reason: 'ok',
            repositories: [],
            activeFlowRequestId: origReqId,
            activeFlowState: 'cancelled',
          };
        }
        return { platform: 'linux', state: 'ready', reason: 'ok', repositories: [] };
      },
      async requestAuthorization(action, ctx) {
        if (action === 'connect') {
          connectInvocations.push({ liveSession: currentSession, passedSession: ctx.sessionId });
          if (!reachable) {
            origReqId = ctx.requestId;
            return { status: 'unavailable' };
          }
          return { status: 'opened' };
        }
        return { status: 'cancelled' };
      },
      async cancelActiveFlow() {},
    };

    const coordinator = new DesktopGitHubAuthCoordinator({
      platform: 'linux',
      service,
      isWindowAlive: () => true,
      getActiveSessionId: () => currentSession,
      verifyActiveSession: async () =>
        currentSession ? { valid: true, sessionId: currentSession } : { valid: false },
    });

    // 1. A's first connect fails while unreachable -> records uncertainFlow.
    assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'unavailable' });
    assert.equal(connectInvocations.length, 1);

    // 2. Service becomes reachable; A retries connect, probe pauses; concurrent connect is blocked; current switches A->B with NO epoch bump.
    reachable = true;
    holdProbe = true;
    const retryPromise = coordinator.requestGitHubAuthorization('connect');
    await new Promise((r) => setTimeout(r, 15));

    // Concurrent connect while reconciling MUST fail immediately without calling service.
    assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'failed' });

    // Switch live session A -> B without calling handleSessionInvalidated / epoch bump.
    currentSession = 'sess_B';
    releaseProbe?.();

    assert.deepEqual(await retryPromise, { status: 'failed' });
    assert.equal(
      connectInvocations.length,
      1,
      'must NOT invoke service.requestAuthorization(connect) after A->B switch during reconcile',
    );

    // B can immediately start its own clean connect!
    assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
    assert.equal(connectInvocations.length, 2);
    assert.deepEqual(connectInvocations[1], { liveSession: 'sess_B', passedSession: 'sess_B' });
  }

  // --- Subcase 2: A->B switch while reconcile probe returns stale `pending` -> MUST NOT adopt A's flow or block B ---
  {
    let currentSession: string | undefined = 'sess_A';
    let reachable = false;
    let holdProbe = false;
    let releaseProbe: (() => void) | undefined;
    let origReqId: string | undefined;

    const service: IsolatedGitHubAuthService = {
      async getStatus(ctx) {
        if (!reachable) return { ...UNREACHABLE, repositories: [] };
        if (holdProbe) {
          holdProbe = false;
          await new Promise<void>((r) => {
            releaseProbe = r;
          });
        }
        if (ctx.activeRequestId && ctx.activeRequestId === origReqId) {
          return {
            platform: 'linux',
            state: 'ready',
            reason: 'ok',
            repositories: [],
            activeFlowRequestId: origReqId,
            activeFlowState: 'pending',
          };
        }
        return { platform: 'linux', state: 'ready', reason: 'ok', repositories: [] };
      },
      async requestAuthorization(action, ctx) {
        if (action === 'connect') {
          if (!reachable) {
            origReqId = ctx.requestId;
            return { status: 'unavailable' };
          }
          return { status: 'opened' };
        }
        return { status: 'cancelled' };
      },
      async cancelActiveFlow() {},
    };

    const coordinator = new DesktopGitHubAuthCoordinator({
      platform: 'linux',
      service,
      isWindowAlive: () => true,
      getActiveSessionId: () => currentSession,
      verifyActiveSession: async () =>
        currentSession ? { valid: true, sessionId: currentSession } : { valid: false },
    });

    assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'unavailable' });
    reachable = true;
    holdProbe = true;
    const retryA = coordinator.requestGitHubAuthorization('connect');
    await new Promise((r) => setTimeout(r, 15));
    currentSession = 'sess_B';
    releaseProbe?.();
    assert.deepEqual(await retryA, { status: 'failed' });

    // B MUST NOT be blocked by A's stale pending flow.
    assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
  }

  // --- Subcase 3: A becomes invalid during reconcile -> ZERO 2nd connect; Positive same-user control -> succeeds ---
  {
    let sessionValid = true;
    let reachable = false;
    let holdProbe = false;
    let releaseProbe: (() => void) | undefined;
    let origReqId: string | undefined;
    let connectCount = 0;

    const service: IsolatedGitHubAuthService = {
      async getStatus(ctx) {
        if (!reachable) return { ...UNREACHABLE, repositories: [] };
        if (holdProbe) {
          holdProbe = false;
          await new Promise<void>((r) => {
            releaseProbe = r;
          });
        }
        if (ctx.activeRequestId && ctx.activeRequestId === origReqId) {
          return {
            platform: 'linux',
            state: 'ready',
            reason: 'ok',
            repositories: [],
            activeFlowRequestId: origReqId,
            activeFlowState: 'cancelled',
          };
        }
        return { platform: 'linux', state: 'ready', reason: 'ok', repositories: [] };
      },
      async requestAuthorization(action, ctx) {
        if (action === 'connect') {
          connectCount += 1;
          if (!reachable) {
            origReqId = ctx.requestId;
            return { status: 'unavailable' };
          }
          return { status: 'opened' };
        }
        return { status: 'cancelled' };
      },
      async cancelActiveFlow() {},
    };

    const coordinator = new DesktopGitHubAuthCoordinator({
      platform: 'linux',
      service,
      isWindowAlive: () => true,
      getActiveSessionId: () => 'sess_A',
      verifyActiveSession: async () =>
        sessionValid ? { valid: true, sessionId: 'sess_A' } : { valid: false },
    });

    assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'unavailable' });
    assert.equal(connectCount, 1);

    // Invalidate session during reconcile -> zero 2nd connect!
    reachable = true;
    holdProbe = true;
    const retryInvalid = coordinator.requestGitHubAuthorization('connect');
    await new Promise((r) => setTimeout(r, 15));
    sessionValid = false;
    releaseProbe?.();
    assert.deepEqual(await retryInvalid, { status: 'failed' });
    assert.equal(connectCount, 1);

    // Positive same-user control: re-enable live session A -> clean connect succeeds!
    sessionValid = true;
    assert.deepEqual(await coordinator.requestGitHubAuthorization('connect'), { status: 'opened' });
    assert.equal(connectCount, 2);
  }
});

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
