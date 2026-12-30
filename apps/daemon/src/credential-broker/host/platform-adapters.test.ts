import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createLinuxUnixSocketHostAdapter,
  createMacOsXpcHostAdapter,
  createUnsupportedPlatformHostAdapter,
  createWindowsNamedPipeHostAdapter,
  describePlatformHostBoundaries,
} from './platform-adapters.js';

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
