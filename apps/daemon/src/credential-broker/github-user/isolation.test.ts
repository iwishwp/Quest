import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertIsolationVerified,
  createDefaultDisabledIsolationGuard,
  createPlatformIsolationGuard,
  redactSensitiveText,
} from './isolation.js';
import { GitHubUserCredentialError } from './types.js';

test('default isolation guard fails closed', () => {
  const guard = createDefaultDisabledIsolationGuard('linux');
  const report = guard.evaluate();
  assert.equal(report.verified, false);
  assert.throws(
    () => assertIsolationVerified(guard),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'isolation_disabled',
  );
});

test('safeStorage-only and same-user file permissions are rejected even if marked verified', () => {
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    for (const mechanism of ['safe-storage-only', 'same-user-file-permissions', 'none'] as const) {
      const guard = createPlatformIsolationGuard({ platform, mechanism, verified: true });
      assert.equal(guard.evaluate().verified, false);
      assert.throws(() => assertIsolationVerified(guard), GitHubUserCredentialError);
    }
  }
});

test('cross-platform isolation mechanisms must match OS and be verified', () => {
  assert.equal(
    createPlatformIsolationGuard({ platform: 'linux', mechanism: 'linux-systemd-user-isolated', verified: true }).evaluate().verified,
    true,
  );
  assert.equal(
    createPlatformIsolationGuard({ platform: 'darwin', mechanism: 'macos-launchd-service', verified: true }).evaluate().verified,
    true,
  );
  assert.equal(
    createPlatformIsolationGuard({ platform: 'win32', mechanism: 'windows-appcontainer-service', verified: true }).evaluate().verified,
    true,
  );
  // Mismatched OS mechanism fails closed
  assert.equal(
    createPlatformIsolationGuard({ platform: 'win32', mechanism: 'linux-systemd-user-isolated', verified: true }).evaluate().verified,
    false,
  );
  // Unverified report fails closed
  assert.equal(
    createPlatformIsolationGuard({ platform: 'darwin', mechanism: 'macos-launchd-service', verified: false }).evaluate().verified,
    false,
  );
  // Unsupported platform fails closed
  assert.equal(
    createPlatformIsolationGuard({ platform: 'freebsd', mechanism: 'os-isolated-service', verified: true }).evaluate().verified,
    false,
  );
});

test('redactSensitiveText strips GitHub tokens, auth headers, PEM blocks and explicit secrets', () => {
  const sample = [
    'Authorization: Bearer ghu_syntheticToken1234567890',
    'device=synth_device_code_999999',
    '-----BEGIN RSA PRIVATE KEY-----\nFAKEKEYDATA\n-----END RSA PRIVATE KEY-----',
  ].join(' ');
  const redacted = redactSensitiveText(sample, ['synth_device_code_999999']);
  assert.equal(redacted.includes('ghu_syntheticToken1234567890'), false);
  assert.equal(redacted.includes('synth_device_code_999999'), false);
  assert.equal(redacted.includes('FAKEKEYDATA'), false);
  assert.equal(redacted.includes('[REDACTED]'), true);
});
