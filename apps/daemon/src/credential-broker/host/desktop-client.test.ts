import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  GitHubHttpRequest,
  GitHubHttpResponse,
} from '../github-user/index.js';
import { startIsolatedBrokerHost } from './broker-host.js';
import { createDesktopGitHubAuthServiceAdapter } from './desktop-client.js';
import {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
} from './linux-peercred.js';
import { createLinuxUnixSocketHostAdapter } from './platform-adapters.js';

const HOST_DIR = path.dirname(fileURLToPath(import.meta.url));

test.after(() => {
  cleanupCachedLinuxPeerCredHelper();
});

function createSyntheticTransport(options: {
  readonly accessToken: string;
  readonly deviceCode: string;
  readonly userCode: string;
  readonly login: string;
  readonly repository: string;
  readonly approvedRef: { approved: boolean };
}) {
  let tokenSeq = 0;
  return async (req: GitHubHttpRequest): Promise<GitHubHttpResponse> => {
    const jsonResp = (status: number, body: unknown): GitHubHttpResponse => ({
      status,
      redirected: false,
      async json() {
        return body;
      },
    });

    if (req.url === 'https://github.com/login/device/code' && req.method === 'POST') {
      return jsonResp(200, {
        device_code: options.deviceCode,
        user_code: options.userCode,
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 1,
      });
    }

    if (req.url === 'https://github.com/login/oauth/access_token' && req.method === 'POST') {
      if (!options.approvedRef.approved) {
        return jsonResp(200, { error: 'authorization_pending' });
      }
      tokenSeq += 1;
      return jsonResp(200, {
        access_token: `${options.accessToken}_${tokenSeq}`,
        token_type: 'bearer',
        scope: 'repo',
        expires_in: 28_800,
      });
    }

    if (req.url === 'https://api.github.com/user' && req.method === 'GET') {
      return jsonResp(200, {
        id: 424242,
        node_id: 'U_synth_424242',
        login: options.login,
        type: 'User',
      });
    }

    if (req.url === `https://api.github.com/repos/${options.repository}` && req.method === 'GET') {
      return jsonResp(200, {
        id: 990011,
        node_id: 'R_synth_990011',
        full_name: options.repository,
        archived: false,
        disabled: false,
        permissions: {
          admin: false,
          maintain: true,
          push: true,
          triage: true,
          pull: true,
        },
      });
    }

    return jsonResp(404, { message: 'not_found' });
  };
}

test('desktop client adapter supports requestId correlation, same-account reauth, late-cancel protection, and cross-session isolation over real Unix socket', { skip: process.platform !== 'linux' }, async () => {
  const compiled = compileLinuxPeerCredHelperForTest();
  assert.equal(compiled.ok, true);

  const dir = mkdtempSync(path.join(tmpdir(), 'quest-desktop-adapter-'));
  chmodSync(dir, 0o700);
  const socketPath = path.join(dir, 'broker.sock');

  const syntheticToken = 'ghu_synthetic_desktop_adapter_token';
  const syntheticDeviceCode = 'dev_synthetic_desktop_device_code_99';
  const syntheticUserCode = 'ABCD-9876';
  const approvedRef = { approved: false };
  let nowMs = 1_700_000_000_000;
  let resolvedSession = { sessionId: 'session-A', initiatorId: 'human-A' };

  const host = await startIsolatedBrokerHost({
    socketPath,
    helperBinaryPath: compiled.binaryPath,
    appClientId: 'Iv1.synthetic000002',
    httpTransport: createSyntheticTransport({
      accessToken: syntheticToken,
      deviceCode: syntheticDeviceCode,
      userCode: syntheticUserCode,
      login: 'alice-synth',
      repository: 'acme/quest-demo',
      approvedRef,
    }),
    promptChannel: {
      open() {},
      update() {},
    },
    clock: () => nowMs,
    resolvePeerSession: () => resolvedSession,
    isSessionLive: () => true,
    evaluatePeerPolicy: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
  });

  const service = createDesktopGitHubAuthServiceAdapter({
    platform: 'linux',
    adapter: createLinuxUnixSocketHostAdapter({
      socketPath,
      helperBinaryPath: compiled.binaryPath,
      forbidSameUid: false,
    }),
  });

  const observedOutputs: unknown[] = [];
  const internalFlowIds: string[] = [];

  try {
    const controller = new AbortController();

    // 1. Start connect with req-connect-1
    const connect1 = await service.requestAuthorization('connect', {
      platform: 'linux',
      requestId: 'req-connect-1',
      sessionId: 'session-A',
      signal: controller.signal,
    });
    observedOutputs.push(connect1);
    assert.deepEqual(connect1, { status: 'opened' });
    const flowId1 = host.activeFlowId();
    assert.ok(flowId1);
    internalFlowIds.push(flowId1);

    // 2. Duplicate connect with req-connect-2 MUST fail without overwriting req-connect-1
    const dupConnect = await service.requestAuthorization('connect', {
      platform: 'linux',
      requestId: 'req-connect-2',
      sessionId: 'session-A',
      signal: controller.signal,
    });
    observedOutputs.push(dupConnect);
    assert.deepEqual(dupConnect, { status: 'failed' });
    assert.equal(host.activeFlowId(), flowId1);

    // 3. Pending status reports activeFlowRequestId & activeFlowState='pending'
    const pendingStatus = await service.getStatus({
      platform: 'linux',
      sessionId: 'session-A',
      activeRequestId: 'req-connect-1',
      signal: controller.signal,
    });
    observedOutputs.push(pendingStatus);
    assert.deepEqual(pendingStatus, {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      repositories: [],
      activeFlowRequestId: 'req-connect-1',
      activeFlowState: 'pending',
    });

    // 4. Complete req-connect-1 & verify repository
    approvedRef.approved = true;
    nowMs += 6_000;
    await host.pollActiveFlowOnce();
    assert.equal(
      await host.verifyRepositoryAccess('acme/quest-demo', {
        sessionId: 'session-A',
        initiatorId: 'human-A',
      }),
      true,
    );

    const completedStatus = await service.getStatus({
      platform: 'linux',
      sessionId: 'session-A',
      activeRequestId: 'req-connect-1',
      signal: controller.signal,
    });
    observedOutputs.push(completedStatus);
    assert.deepEqual(completedStatus, {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      account: 'alice-synth',
      accountSource: 'verified_binding',
      repositories: ['acme/quest-demo'],
      activeFlowRequestId: null,
      activeFlowState: 'completed',
    });

    // 5. Same-account reauthentication: pending -> completed with explicit terminal state
    approvedRef.approved = false;
    const reauth1 = await service.requestAuthorization('reauthenticate', {
      platform: 'linux',
      requestId: 'req-reauth-1',
      sessionId: 'session-A',
      signal: controller.signal,
    });
    observedOutputs.push(reauth1);
    assert.deepEqual(reauth1, { status: 'opened' });
    const flowIdReauth = host.activeFlowId();
    assert.ok(flowIdReauth);
    internalFlowIds.push(flowIdReauth);

    const reauthPending = await service.getStatus({
      platform: 'linux',
      sessionId: 'session-A',
      activeRequestId: 'req-reauth-1',
      signal: controller.signal,
    });
    observedOutputs.push(reauthPending);
    assert.deepEqual(reauthPending, {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      account: 'alice-synth',
      accountSource: 'verified_binding',
      repositories: ['acme/quest-demo'],
      activeFlowRequestId: 'req-reauth-1',
      activeFlowState: 'pending',
    });

    approvedRef.approved = true;
    nowMs += 6_000;
    await host.pollActiveFlowOnce();

    const reauthCompleted = await service.getStatus({
      platform: 'linux',
      sessionId: 'session-A',
      activeRequestId: 'req-reauth-1',
      signal: controller.signal,
    });
    observedOutputs.push(reauthCompleted);
    assert.equal(reauthCompleted.state, 'ready');
    assert.equal(reauthCompleted.account, 'alice-synth');
    assert.equal(reauthCompleted.activeFlowRequestId, null);
    assert.equal(reauthCompleted.activeFlowState, 'completed');

    // 6. Late old cancel MUST NOT cancel a newer active flow
    approvedRef.approved = false;
    const reauthNew = await service.requestAuthorization('reauthenticate', {
      platform: 'linux',
      requestId: 'req-reauth-new',
      sessionId: 'session-A',
      signal: controller.signal,
    });
    assert.deepEqual(reauthNew, { status: 'opened' });
    const flowIdNew = host.activeFlowId();
    assert.ok(flowIdNew);
    internalFlowIds.push(flowIdNew);

    // Late cancelActiveFlow for older req-reauth-1 -> MUST NOT affect req-reauth-new
    await service.cancelActiveFlow({
      requestId: 'req-reauth-1',
      sessionId: 'session-A',
      reason: 'flow_timeout',
    });
    assert.equal(host.activeFlowId(), flowIdNew, 'late cancelActiveFlow must not touch newer flow');

    const lateCancelResp = await service.requestAuthorization('cancel', {
      platform: 'linux',
      requestId: 'req-reauth-1',
      sessionId: 'session-A',
      signal: controller.signal,
    });
    assert.deepEqual(lateCancelResp, { status: 'failed' });
    assert.equal(host.activeFlowId(), flowIdNew, 'late cancel request must not touch newer flow');

    // 7. Cross-session isolation: Session B spoofing sessionId='session-A' & activeRequestId='req-reauth-new'
    //    MUST NOT see Session A's account/flow and MUST NOT cancel Session A's flow!
    resolvedSession = { sessionId: 'session-B', initiatorId: 'human-B' };
    const crossSessionStatus = await service.getStatus({
      platform: 'linux',
      sessionId: 'session-A',
      activeRequestId: 'req-reauth-new',
      signal: controller.signal,
    });
    observedOutputs.push(crossSessionStatus);
    assert.deepEqual(crossSessionStatus, {
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      repositories: [],
      activeFlowRequestId: null,
    });
    assert.equal('account' in crossSessionStatus, false);

    await service.cancelActiveFlow({
      requestId: 'req-reauth-new',
      sessionId: 'session-A',
      reason: 'user_cancelled',
    });
    assert.equal(host.activeFlowId(), flowIdNew, 'Session B must not cancel Session A flow');

    // 8. Session A cancels its own req-reauth-new cleanly -> terminal cancelled state reported
    resolvedSession = { sessionId: 'session-A', initiatorId: 'human-A' };
    await service.cancelActiveFlow({
      requestId: 'req-reauth-new',
      sessionId: 'session-A',
      reason: 'user_cancelled',
    });
    assert.equal(host.activeFlowId(), undefined);

    const cancelledStatus = await service.getStatus({
      platform: 'linux',
      sessionId: 'session-A',
      activeRequestId: 'req-reauth-new',
      signal: controller.signal,
    });
    observedOutputs.push(cancelledStatus);
    assert.equal(cancelledStatus.activeFlowRequestId, null);
    assert.equal(cancelledStatus.activeFlowState, 'cancelled');

    // 9. Zero leakage of tokens, device codes, user codes, internal flowIds, PEMs, or socket paths
    const serialized = JSON.stringify(observedOutputs);
    assert.equal(serialized.includes(syntheticToken), false);
    assert.equal(serialized.includes(syntheticDeviceCode), false);
    assert.equal(serialized.includes(syntheticUserCode), false);
    assert.equal(serialized.includes(socketPath), false);
    assert.equal(serialized.includes('PRIVATE KEY'), false);
    for (const flowId of internalFlowIds) {
      assert.equal(serialized.includes(flowId), false, 'internal flowId must never leak');
    }
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop client adapter fails safely when service is missing, unverified, on Windows/macOS, or aborted', async () => {
  const controller = new AbortController();

  // Linux missing socketPath -> service_missing
  const missingLinux = createDesktopGitHubAuthServiceAdapter({ platform: 'linux' });
  assert.deepEqual(
    await missingLinux.getStatus({ platform: 'linux', signal: controller.signal }),
    { platform: 'linux', state: 'unavailable', reason: 'service_missing', repositories: [] },
  );
  assert.deepEqual(
    await missingLinux.requestAuthorization('connect', {
      platform: 'linux',
      requestId: 'req-1',
      sessionId: 'sess-1',
      signal: controller.signal,
    }),
    { status: 'unavailable' },
  );
  await missingLinux.cancelActiveFlow({
    requestId: 'req-1',
    sessionId: 'sess-1',
    reason: 'service_disconnected',
  });

  // Linux socketPath without helperBinaryPath/expectServerUid -> isolation_unverified
  const unverifiedLinux = createDesktopGitHubAuthServiceAdapter({
    platform: 'linux',
    linux: { socketPath: '/tmp/nonexistent-broker.sock' },
  });
  assert.deepEqual(
    await unverifiedLinux.getStatus({ platform: 'linux', signal: controller.signal }),
    { platform: 'linux', state: 'unavailable', reason: 'isolation_unverified', repositories: [] },
  );

  // Windows & macOS conservative fail-closed defaults
  for (const os of ['win32', 'darwin'] as const) {
    const adapter = createDesktopGitHubAuthServiceAdapter({ platform: os });
    assert.deepEqual(
      await adapter.getStatus({ platform: os, signal: controller.signal }),
      { platform: os, state: 'unavailable', reason: 'service_missing', repositories: [] },
    );
    assert.deepEqual(
      await adapter.requestAuthorization('connect', {
        platform: os,
        requestId: 'req-1',
        sessionId: 'sess-1',
        signal: controller.signal,
      }),
      { status: 'unavailable' },
    );
  }

  // Aborted signal returns fail-closed without calling transport
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(
    await missingLinux.getStatus({ platform: 'linux', signal: aborted.signal }),
    { platform: 'linux', state: 'unavailable', reason: 'unreachable', repositories: [] },
  );
  assert.deepEqual(
    await missingLinux.requestAuthorization('connect', {
      platform: 'linux',
      requestId: 'req-1',
      sessionId: 'sess-1',
      signal: aborted.signal,
    }),
    { status: 'failed' },
  );
});

test('desktop-client module graph does not import broker host implementation, daemon internals, or @quest/desktop', () => {
  const clientFiles = [
    'desktop-client.ts',
    'restricted-client.ts',
    'platform-adapters.ts',
    'protocol.ts',
    'linux-peercred.ts',
    'types.ts',
  ];
  const forbiddenImports = [
    'broker-host',
    'github-user',
    'github-apps',
    'change-providers',
    'change-flow',
    '@quest/desktop',
    'electron',
    "'ws'",
    '"ws"',
    '/server.js',
    '/store.js',
  ];

  const importSpecifierRe = /(?:(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+|import\s*\(\s*)['"]([^'"]+)['"]/g;
  for (const file of clientFiles) {
    const content = readFileSync(path.join(HOST_DIR, file), 'utf8');
    const specifiers = Array.from(content.matchAll(importSpecifierRe), (m) => m[1] ?? '');
    for (const spec of specifiers) {
      for (const forbidden of forbiddenImports) {
        assert.equal(
          spec.includes(forbidden),
          false,
          `${file} must not import ${spec} (forbidden: ${forbidden})`,
        );
      }
    }
  }
});
