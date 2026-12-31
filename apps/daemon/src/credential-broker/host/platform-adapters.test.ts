import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createLinuxUnixSocketHostAdapter,
  createMacOsXpcHostAdapter,
  createUnsupportedPlatformHostAdapter,
  createWindowsNamedPipeHostAdapter,
  describePlatformHostBoundaries,
} from './platform-adapters.js';
import {
  describePlatformIsolationBoundaries,
  getPlatformIsolationBoundary,
} from './platform-boundaries.js';

test('Windows Named Pipe adapter stays conservatively disabled (fail-closed)', async () => {
  const missing = createWindowsNamedPipeHostAdapter();
  assert.deepEqual(await missing.getGitHubAuthStatus(), {
    platform: 'win32',
    state: 'unavailable',
    reason: 'service_missing',
    repositories: [],
  });
  assert.deepEqual(await missing.requestGitHubAuthorization('connect'), { status: 'unavailable' });

  const unverified = createWindowsNamedPipeHostAdapter({
    pipeName: '\\\\.\\pipe\\quest-credential-broker',
  });
  assert.deepEqual(await unverified.getGitHubAuthStatus(), {
    platform: 'win32',
    state: 'unavailable',
    reason: 'isolation_unverified',
    repositories: [],
  });
  assert.deepEqual(await unverified.requestGitHubAuthorization('reauthenticate'), { status: 'unavailable' });
  assert.deepEqual(await unverified.requestGitHubAuthorization('cancel'), { status: 'unavailable' });
  assert.ok(unverified.deploymentRequirements.length >= 3);
});

test('macOS XPC adapter stays conservatively disabled (fail-closed)', async () => {
  const missing = createMacOsXpcHostAdapter();
  assert.deepEqual(await missing.getGitHubAuthStatus(), {
    platform: 'darwin',
    state: 'unavailable',
    reason: 'service_missing',
    repositories: [],
  });
  assert.deepEqual(await missing.requestGitHubAuthorization('connect'), { status: 'unavailable' });

  const unverified = createMacOsXpcHostAdapter({
    machServiceName: 'dev.quest.credential-broker',
  });
  assert.deepEqual(await unverified.getGitHubAuthStatus(), {
    platform: 'darwin',
    state: 'unavailable',
    reason: 'isolation_unverified',
    repositories: [],
  });
  assert.deepEqual(await unverified.requestGitHubAuthorization('connect'), { status: 'unavailable' });
  assert.ok(unverified.deploymentRequirements.length >= 3);
});

test('Linux adapter maps missing socket, same-UID rejection, and human verification cleanly without raw errors', async () => {
  const missing = createLinuxUnixSocketHostAdapter();
  assert.deepEqual(await missing.getGitHubAuthStatus(), {
    platform: 'linux',
    state: 'unavailable',
    reason: 'service_missing',
    repositories: [],
  });
  assert.deepEqual(await missing.requestGitHubAuthorization('connect'), { status: 'unavailable' });

  const missingServerUid = createLinuxUnixSocketHostAdapter({
    socketPath: '/tmp/synthetic-broker.sock',
    transport: async () => ({ ok: false, code: 'missing_expected_server_uid' }),
  });
  assert.deepEqual(await missingServerUid.getGitHubAuthStatus(), {
    platform: 'linux',
    state: 'unavailable',
    reason: 'isolation_unverified',
    repositories: [],
  });
  assert.deepEqual(await missingServerUid.requestGitHubAuthorization('connect'), { status: 'unavailable' });

  const sameUid = createLinuxUnixSocketHostAdapter({
    socketPath: '/tmp/synthetic-broker.sock',
    transport: async () => ({ ok: false, code: 'same_uid_not_isolated' }),
  });
  assert.deepEqual(await sameUid.getGitHubAuthStatus(), {
    platform: 'linux',
    state: 'unavailable',
    reason: 'isolation_unverified',
    repositories: [],
  });
  assert.deepEqual(await sameUid.requestGitHubAuthorization('connect'), { status: 'unavailable' });

  const locked = createLinuxUnixSocketHostAdapter({
    socketPath: '/tmp/synthetic-broker.sock',
    transport: async () => ({
      ok: true,
      response: JSON.stringify({
        version: 1,
        ok: false,
        code: 'human_verification_required',
      }),
    }),
  });
  assert.deepEqual(await locked.getGitHubAuthStatus(), {
    platform: 'linux',
    state: 'locked',
    reason: 'human_verification_required',
    repositories: [],
  });

  const lockedInteractive = createLinuxUnixSocketHostAdapter({
    socketPath: '/tmp/synthetic-broker.sock',
    transport: async () => ({
      ok: true,
      response: JSON.stringify({
        version: 1,
        ok: false,
        code: 'human_verification_required',
        interactiveHumanVerificationAvailable: true,
      }),
    }),
  });
  assert.deepEqual(await lockedInteractive.getGitHubAuthStatus(), {
    platform: 'linux',
    state: 'locked',
    reason: 'human_verification_required',
    repositories: [],
    interactiveHumanVerificationAvailable: true,
  });

  // Non-locked error codes MUST strip any forged interactiveHumanVerificationAvailable flag
  const forgedUntrusted = createLinuxUnixSocketHostAdapter({
    socketPath: '/tmp/synthetic-broker.sock',
    transport: async () => ({
      ok: true,
      response: JSON.stringify({
        version: 1,
        ok: false,
        code: 'isolation_unverified',
        interactiveHumanVerificationAvailable: true,
      }),
    }),
  });
  assert.deepEqual(await forgedUntrusted.getGitHubAuthStatus(), {
    platform: 'linux',
    state: 'unavailable',
    reason: 'isolation_unverified',
    repositories: [],
  });
});

test('unsupported platform adapter fails closed and platform boundaries cover all three OSes', async () => {
  const unsupported = createUnsupportedPlatformHostAdapter('freebsd');
  assert.deepEqual(await unsupported.getGitHubAuthStatus(), {
    platform: 'freebsd',
    state: 'unavailable',
    reason: 'unsupported',
    repositories: [],
  });
  assert.deepEqual(await unsupported.requestGitHubAuthorization('connect'), { status: 'unavailable' });

  const boundaries = describePlatformHostBoundaries();
  assert.deepEqual(
    boundaries.map((b) => b.platform),
    ['linux', 'win32', 'darwin'],
  );
  for (const boundary of boundaries) {
    assert.equal(boundary.realOsVerified, false);
    assert.equal(boundary.status.state, 'unavailable');
    assert.ok(boundary.deploymentRequirements.length > 0);
  }
});

test('platform isolation boundaries stay disabled on all three OSes and list wiring, verification and gaps', () => {
  const boundaries = describePlatformIsolationBoundaries();
  assert.deepEqual(boundaries.map((b) => b.platform), ['linux', 'win32', 'darwin']);
  const requiredIds = [
    'service_principal',
    'ipc_peer_auth',
    'trusted_desktop_host',
    'same_user_spoofing_defense',
    'human_verification_routine',
    'human_verification_high_risk',
    'protected_prompt',
    'secret_persistence',
    'controlled_upstream_transport',
  ];
  for (const boundary of boundaries) {
    assert.equal(boundary.enabled, false);
    assert.equal(boundary.realOsVerified, false);
    assert.deepEqual(boundary.components.map((c) => c.id).sort(), [...requiredIds].sort());
    assert.ok(boundary.nextWiring.length > 0);
    assert.ok(boundary.realHostVerification.length > 0);
    assert.ok(boundary.knownGaps.length > 0);
  }
  // Windows / macOS native human verification must not claim to be implemented.
  for (const platform of ['win32', 'darwin'] as const) {
    const b = getPlatformIsolationBoundary(platform)!;
    for (const id of ['ipc_peer_auth', 'human_verification_routine', 'human_verification_high_risk', 'secret_persistence']) {
      assert.notEqual(b.components.find((c) => c.id === id)?.status, 'implemented_synthetic_verified');
    }
  }
  assert.equal(getPlatformIsolationBoundary('freebsd'), undefined);
});
