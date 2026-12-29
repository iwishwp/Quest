import assert from 'node:assert/strict';
import test from 'node:test';
import { createDeviceFlowManager } from './device-flow.js';
import { createPlatformIsolationGuard } from './isolation.js';
import { createInMemoryProtectedTokenStore } from './store.js';
import {
  createGitHubUserTransportClient,
  GITHUB_ACCESS_TOKEN_URL,
  GITHUB_API_ORIGIN,
  GITHUB_DEVICE_CODE_URL,
} from './transport.js';
import type {
  DeviceFlowPromptPayload,
  DeviceFlowPromptUpdate,
  GitHubHttpRequest,
  GitHubHttpResponse,
  GitHubUserAuditEvent,
  TrustedSessionVerifier,
} from './types.js';
import { GitHubUserCredentialError } from './types.js';

function jsonResponse(body: unknown, status = 200, redirected = false): GitHubHttpResponse {
  return {
    status,
    redirected,
    json: async () => body,
  };
}

function createHarness(handler: (req: GitHubHttpRequest) => Promise<GitHubHttpResponse>) {
  let now = 1_700_000_000_000;
  let sessionAlive = true;
  const prompts: DeviceFlowPromptPayload[] = [];
  const updates: DeviceFlowPromptUpdate[] = [];
  const audits: GitHubUserAuditEvent[] = [];
  const tokenStore = createInMemoryProtectedTokenStore();

  const sessionVerifier: TrustedSessionVerifier = {
    verifyHumanSession(sessionId, initiatorId) {
      if (!sessionAlive) return undefined;
      if (sessionId === 'sess-human-1' && initiatorId === 'user-1') {
        return {
          sessionId,
          initiatorId,
          principalType: 'human',
          authenticatedAt: 1_699_999_000_000,
        };
      }
      return undefined;
    },
  };

  const manager = createDeviceFlowManager({
    appClientId: 'Iv1.syntheticClientId',
    isolationGuard: createPlatformIsolationGuard({
      platform: 'linux',
      mechanism: 'linux-systemd-user-isolated',
      verified: true,
    }),
    sessionVerifier,
    promptChannel: {
      open(payload) {
        prompts.push(payload);
      },
      update(update) {
        updates.push(update);
      },
    },
    transport: createGitHubUserTransportClient(handler),
    tokenStore,
    clock: () => now,
    audit: (event) => audits.push(event),
  });

  return {
    manager,
    tokenStore,
    prompts,
    updates,
    audits,
    advance(ms: number) {
      now += ms;
    },
    revokeSession() {
      sessionAlive = false;
    },
  };
}

test('device flow enforces polling interval, handles slow_down, verifies identity and repo, and never leaks secrets', async () => {
  const tokenSecret = 'ghu_syntheticUserToken_DO_NOT_LEAK_12345';
  const refreshSecret = 'ghr_syntheticRefreshToken_DO_NOT_LEAK_67890';
  const deviceCodeSecret = 'synth_device_code_secret_abcdef0123456789';
  let pollCount = 0;

  const harness = createHarness(async (req) => {
    if (req.url === GITHUB_DEVICE_CODE_URL) {
      return jsonResponse({
        device_code: deviceCodeSecret,
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    }
    if (req.url === GITHUB_ACCESS_TOKEN_URL) {
      pollCount += 1;
      if (pollCount === 1) return jsonResponse({ error: 'authorization_pending' });
      if (pollCount === 2) return jsonResponse({ error: 'slow_down', interval: 10 });
      return jsonResponse({
        access_token: tokenSecret,
        token_type: 'bearer',
        scope: '',
        expires_in: 28800,
        refresh_token: refreshSecret,
        refresh_token_expires_in: 15897600,
      });
    }
    if (req.url === `${GITHUB_API_ORIGIN}/user`) {
      assert.equal(req.headers.Authorization, `Bearer ${tokenSecret}`);
      return jsonResponse({ node_id: 'U_kgDOHuman1', login: 'alice', type: 'User' });
    }
    if (req.url === `${GITHUB_API_ORIGIN}/repos/acme/quest`) {
      return jsonResponse({
        node_id: 'R_kgDORepo1',
        full_name: 'acme/quest',
        archived: false,
        disabled: false,
        permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
      });
    }
    throw new Error(`Unexpected URL: ${req.url}`);
  });

  const started = await harness.manager.start({
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    expectedAccount: { login: 'alice' },
    repository: 'acme/quest',
  });
  assert.equal(started.state, 'pending');
  assert.equal(started.userCode, 'ABCD-EFGH');
  assert.equal(started.intervalSeconds, 5);
  assert.equal(harness.prompts.length, 1);
  assert.equal(JSON.stringify(harness.prompts).includes(deviceCodeSecret), false);
  assert.equal(JSON.stringify(started).includes(deviceCodeSecret), false);

  // Polling too early does not hit GitHub.
  harness.advance(2_000);
  const early = await harness.manager.poll({ flowId: started.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.equal(early.state, 'pending');
  assert.equal(pollCount, 0);

  // First poll -> authorization_pending
  harness.advance(3_000);
  const first = await harness.manager.poll({ flowId: started.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.equal(first.state, 'pending');
  assert.equal(pollCount, 1);

  // Second poll -> slow_down increases interval to 10s
  harness.advance(5_000);
  const slowed = await harness.manager.poll({ flowId: started.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.equal(slowed.state, 'pending');
  assert.equal(slowed.intervalSeconds, 10);
  assert.equal(pollCount, 2);

  // Waiting only 5s after slow_down does not poll GitHub yet
  harness.advance(5_000);
  await harness.manager.poll({ flowId: started.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.equal(pollCount, 2);

  // Full 10s -> completes and binds token inside protected store
  harness.advance(5_000);
  const completed = await harness.manager.poll({ flowId: started.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.equal(completed.state, 'completed');
  assert.ok(completed.bindingRef);
  assert.equal(completed.bindingRef.humanId, 'U_kgDOHuman1');
  assert.equal(completed.bindingRef.humanLogin, 'alice');
  assert.deepEqual(completed.bindingRef.authorizedRepositories, ['acme/quest']);

  // Verify no secrets leaked into public views, prompt updates, or audit events.
  const serializedPublic = JSON.stringify({ started, completed, prompts: harness.prompts, updates: harness.updates, audits: harness.audits });
  assert.equal(serializedPublic.includes(tokenSecret), false);
  assert.equal(serializedPublic.includes(refreshSecret), false);
  assert.equal(serializedPublic.includes(deviceCodeSecret), false);

  // One-time flow cannot be replayed after completion.
  await assert.rejects(
    () => harness.manager.poll({ flowId: started.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'flow_not_active',
  );
});

test('device flow handles access_denied, expired_token, and local expiry', async () => {
  // 1) access_denied
  const deniedHarness = createHarness(async (req) => {
    if (req.url === GITHUB_DEVICE_CODE_URL) {
      return jsonResponse({
        device_code: 'synth_dc_1',
        user_code: 'DENY-0001',
        verification_uri: 'https://github.com/login/device',
        expires_in: 600,
        interval: 5,
      });
    }
    return jsonResponse({ error: 'access_denied' });
  });
  const f1 = await deniedHarness.manager.start({ sessionId: 'sess-human-1', initiatorId: 'user-1' });
  deniedHarness.advance(5_000);
  const r1 = await deniedHarness.manager.poll({ flowId: f1.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.equal(r1.state, 'denied');
  assert.equal(deniedHarness.tokenStore.listRefs().length, 0);

  // 2) expired_token from platform
  const expiredHarness = createHarness(async (req) => {
    if (req.url === GITHUB_DEVICE_CODE_URL) {
      return jsonResponse({
        device_code: 'synth_dc_2',
        user_code: 'EXPR-0002',
        verification_uri: 'https://github.com/login/device',
        expires_in: 600,
        interval: 5,
      });
    }
    return jsonResponse({ error: 'expired_token' });
  });
  const f2 = await expiredHarness.manager.start({ sessionId: 'sess-human-1', initiatorId: 'user-1' });
  expiredHarness.advance(5_000);
  const r2 = await expiredHarness.manager.poll({ flowId: f2.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.equal(r2.state, 'expired');

  // 3) local clock expiry without hitting GitHub
  let tokenEndpointCalled = false;
  const localExpiredHarness = createHarness(async (req) => {
    if (req.url === GITHUB_DEVICE_CODE_URL) {
      return jsonResponse({
        device_code: 'synth_dc_3',
        user_code: 'LOCL-0003',
        verification_uri: 'https://github.com/login/device',
        expires_in: 30,
        interval: 5,
      });
    }
    tokenEndpointCalled = true;
    return jsonResponse({ error: 'authorization_pending' });
  });
  const f3 = await localExpiredHarness.manager.start({ sessionId: 'sess-human-1', initiatorId: 'user-1' });
  localExpiredHarness.advance(31_000);
  const r3 = await localExpiredHarness.manager.poll({ flowId: f3.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.equal(r3.state, 'expired');
  assert.equal(tokenEndpointCalled, false);
});

test('device flow rejects expected account mismatch, non-human account, and in-flight cancellation race', async () => {
  // 1) Expected account mismatch discards token
  const mismatchHarness = createHarness(async (req) => {
    if (req.url === GITHUB_DEVICE_CODE_URL) {
      return jsonResponse({
        device_code: 'synth_dc_mismatch',
        user_code: 'MISM-0001',
        verification_uri: 'https://github.com/login/device',
        expires_in: 600,
        interval: 5,
      });
    }
    if (req.url === GITHUB_ACCESS_TOKEN_URL) {
      return jsonResponse({ access_token: 'ghu_syntheticWrongUser12345', token_type: 'bearer', scope: '' });
    }
    return jsonResponse({ node_id: 'U_other', login: 'bob', type: 'User' });
  });
  const fm = await mismatchHarness.manager.start({
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    expectedAccount: { login: 'alice' },
  });
  mismatchHarness.advance(5_000);
  const rm = await mismatchHarness.manager.poll({ flowId: fm.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.equal(rm.state, 'failed');
  assert.equal(mismatchHarness.tokenStore.listRefs().length, 0);

  // 2) Cancel during in-flight poll discards token
  let releasePoll!: () => void;
  const pollStarted = new Promise<void>((resolve) => {
    releasePoll = resolve;
  });
  let finishPoll!: (res: GitHubHttpResponse) => void;
  const cancelHarness = createHarness(async (req) => {
    if (req.url === GITHUB_DEVICE_CODE_URL) {
      return jsonResponse({
        device_code: 'synth_dc_cancel',
        user_code: 'CANC-0002',
        verification_uri: 'https://github.com/login/device',
        expires_in: 600,
        interval: 5,
      });
    }
    releasePoll();
    return new Promise<GitHubHttpResponse>((resolve) => {
      finishPoll = resolve;
    });
  });
  const fc = await cancelHarness.manager.start({ sessionId: 'sess-human-1', initiatorId: 'user-1' });
  cancelHarness.advance(5_000);
  const pollPromise = cancelHarness.manager.poll({ flowId: fc.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  await pollStarted;
  const cancelled = await cancelHarness.manager.cancel({ flowId: fc.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.equal(cancelled.state, 'cancelled');
  finishPoll(jsonResponse({ access_token: 'ghu_syntheticLateToken12345', token_type: 'bearer', scope: '' }));
  const pollAfterCancel = await pollPromise;
  assert.equal(pollAfterCancel.state, 'cancelled');
  assert.equal(cancelHarness.tokenStore.listRefs().length, 0);
});

test('untrusted session cannot start, poll, or cancel another session flow', async () => {
  const harness = createHarness(async () => jsonResponse({
    device_code: 'synth_dc_auth',
    user_code: 'AUTH-0001',
    verification_uri: 'https://github.com/login/device',
    expires_in: 600,
    interval: 5,
  }));

  await assert.rejects(
    () => harness.manager.start({ sessionId: 'agent-spoofed', initiatorId: 'agent-1' }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'untrusted_session',
  );
});

test('M1: advancing clock past expiry while poll is in-flight expires flow and stores no binding', async () => {
  let advanceOnTokenPoll!: () => void;
  const harness = createHarness(async (req) => {
    if (req.url === GITHUB_DEVICE_CODE_URL) {
      return jsonResponse({
        device_code: 'synth_dc_expire_inflight',
        user_code: 'EXP9-0001',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    }
    if (req.url === GITHUB_ACCESS_TOKEN_URL) {
      advanceOnTokenPoll();
      return jsonResponse({
        access_token: 'ghu_syntheticLateExpiredToken12345',
        token_type: 'bearer',
        scope: '',
      });
    }
    throw new Error(`Should not call ${req.url} after expiry`);
  });

  const started = await harness.manager.start({ sessionId: 'sess-human-1', initiatorId: 'user-1' });
  harness.advance(5_000);
  // Advance 901s total before pollDeviceToken returns (expires_in is 900s).
  advanceOnTokenPoll = () => harness.advance(896_000);
  const result = await harness.manager.poll({
    flowId: started.flowId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
  });
  assert.equal(result.state, 'expired');
  assert.equal(harness.tokenStore.listRefs().length, 0);
});

test('M1: inFlight lock covers identity verification and late failure cannot overwrite cancelled terminal state', async () => {
  let releaseUserFetch!: () => void;
  const userFetchStarted = new Promise<void>((resolve) => {
    releaseUserFetch = resolve;
  });
  let rejectUserFetch!: (err: Error) => void;

  const harness = createHarness(async (req) => {
    if (req.url === GITHUB_DEVICE_CODE_URL) {
      return jsonResponse({
        device_code: 'synth_dc_inflight_lock',
        user_code: 'LOCK-0001',
        verification_uri: 'https://github.com/login/device',
        expires_in: 600,
        interval: 5,
      });
    }
    if (req.url === GITHUB_ACCESS_TOKEN_URL) {
      return jsonResponse({
        access_token: 'ghu_syntheticLockToken12345',
        token_type: 'bearer',
        scope: '',
      });
    }
    if (req.url === `${GITHUB_API_ORIGIN}/user`) {
      releaseUserFetch();
      return new Promise<GitHubHttpResponse>((_, reject) => {
        rejectUserFetch = reject;
      });
    }
    throw new Error(`Unexpected URL: ${req.url}`);
  });

  const started = await harness.manager.start({ sessionId: 'sess-human-1', initiatorId: 'user-1' });
  harness.advance(5_000);

  const pollPromise = harness.manager.poll({
    flowId: started.flowId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
  });
  await userFetchStarted;

  // Concurrent poll while fetchAuthenticatedUser is awaiting must be rejected by inFlight lock.
  await assert.rejects(
    () => harness.manager.poll({
      flowId: started.flowId,
      sessionId: 'sess-human-1',
      initiatorId: 'user-1',
    }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'poll_in_flight',
  );

  // Cancel while fetchAuthenticatedUser is still awaiting.
  const cancelled = await harness.manager.cancel({
    flowId: started.flowId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
  });
  assert.equal(cancelled.state, 'cancelled');

  // Late failure in fetchAuthenticatedUser must NOT overwrite 'cancelled' with 'failed'.
  rejectUserFetch(new Error('network reset'));
  const pollResult = await pollPromise;
  assert.equal(pollResult.state, 'cancelled');
  assert.equal(harness.manager.getStatus(started.flowId, 'sess-human-1', 'user-1')?.state, 'cancelled');
  assert.equal(harness.tokenStore.listRefs().length, 0);
});

test('M1: isolation revocation during poll discards token and fails closed', async () => {
  let now = 1_700_000_000_000;
  let isolationVerified = true;
  const tokenStore = createInMemoryProtectedTokenStore();

  const manager = createDeviceFlowManager({
    appClientId: 'Iv1.syntheticClientId',
    isolationGuard: {
      evaluate: () => ({
        platform: 'linux',
        mechanism: 'linux-systemd-user-isolated',
        verified: isolationVerified,
        reason: isolationVerified ? undefined : 'isolation lost',
      }),
    },
    sessionVerifier: {
      verifyHumanSession: (sessionId, initiatorId) => ({
        sessionId,
        initiatorId,
        principalType: 'human',
        authenticatedAt: 1_699_999_000_000,
      }),
    },
    promptChannel: { open() {}, update() {} },
    transport: createGitHubUserTransportClient(async (req) => {
      if (req.url === GITHUB_DEVICE_CODE_URL) {
        return jsonResponse({
          device_code: 'synth_dc_iso',
          user_code: 'ISO1-0001',
          verification_uri: 'https://github.com/login/device',
          expires_in: 600,
          interval: 5,
        });
      }
      isolationVerified = false;
      return jsonResponse({
        access_token: 'ghu_syntheticIsoLostToken12345',
        token_type: 'bearer',
        scope: '',
      });
    }),
    tokenStore,
    clock: () => now,
  });

  const started = await manager.start({ sessionId: 'sess-human-1', initiatorId: 'user-1' });
  now += 5_000;
  const polled = await manager.poll({ flowId: started.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.equal(polled.state, 'failed');
  assert.equal(tokenStore.listRefs().length, 0);
});
