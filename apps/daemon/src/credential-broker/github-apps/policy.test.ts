import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertIsolationBoundary,
  redactSecrets,
  sanitizeErrorMessage,
  validatePermissionsForRole,
  validateRepositoryFullName,
} from './policy.js';
import { GitHubAppSecurityError } from './types.js';

test('isolation boundary accepts verified isolated mechanisms across linux/darwin/win32', () => {
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    assert.doesNotThrow(() =>
      assertIsolationBoundary({
        platform,
        mechanism: 'separate-os-user',
        verified: true,
      }),
    );
  }
});

test('isolation boundary rejects same-user file permissions, safeStorage-only, unverified, or unknown platforms', () => {
  const rejected = [
    { platform: 'linux', mechanism: 'same-user-file-permissions' as const, verified: true },
    { platform: 'darwin', mechanism: 'safe-storage-only' as const, verified: true },
    { platform: 'win32', mechanism: 'none' as const, verified: true },
    { platform: 'linux', mechanism: 'os-sandbox' as const, verified: false },
    { platform: 'freebsd', mechanism: 'os-sandbox' as const, verified: true },
  ];

  for (const ctx of rejected) {
    assert.throws(
      () => assertIsolationBoundary(ctx),
      (err: unknown) =>
        err instanceof GitHubAppSecurityError && err.code === 'ISOLATION_UNAVAILABLE',
    );
  }
});

test('permission policy enforces least privilege for executor and reviewer', () => {
  const executorPerms = validatePermissionsForRole('executor', {
    contents: 'write',
    pull_requests: 'write',
    metadata: 'read',
  });
  assert.deepEqual(executorPerms, {
    contents: 'write',
    pull_requests: 'write',
    metadata: 'read',
  });

  // Executor cannot have administration or checks:write
  assert.throws(
    () =>
      validatePermissionsForRole('executor', {
        contents: 'write',
        pull_requests: 'write',
        administration: 'write',
      }),
    (err: unknown) =>
      err instanceof GitHubAppSecurityError && err.code === 'PERMISSION_ESCALATION',
  );

  // Reviewer cannot have contents:write or pull_requests:write
  assert.throws(
    () =>
      validatePermissionsForRole('reviewer', {
        checks: 'write',
        pull_requests: 'write',
      }),
    (err: unknown) =>
      err instanceof GitHubAppSecurityError && err.code === 'PERMISSION_ESCALATION',
  );

  // Reviewer missing checks:write is rejected by default
  assert.throws(
    () =>
      validatePermissionsForRole('reviewer', {
        pull_requests: 'read',
      }),
    (err: unknown) =>
      err instanceof GitHubAppSecurityError && err.code === 'PERMISSION_MISSING',
  );

  const reviewerPerms = validatePermissionsForRole('reviewer', {
    checks: 'write',
    pull_requests: 'read',
    metadata: 'read',
  });
  assert.deepEqual(reviewerPerms, {
    checks: 'write',
    pull_requests: 'read',
    metadata: 'read',
  });
});

test('repository full name validator rejects traversal and malformed inputs', () => {
  assert.equal(validateRepositoryFullName('acme/quest'), 'acme/quest');
  assert.throws(() => validateRepositoryFullName('../etc/passwd'));
  assert.throws(() => validateRepositoryFullName('acme/quest/extra'));
  assert.throws(() => validateRepositoryFullName('acme/..'));
  assert.throws(() => validateRepositoryFullName('acme/quest?foo=bar'));
});

test('secret redaction strips PEM, GitHub tokens, JWTs, and Bearer headers', () => {
  const fakePem = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEAtest', '-----END RSA PRIVATE KEY-----'].join('\n');
  const fakeToken = ['ghs', '1234567890abcdef', '1234567890abcdef'].join('_');
  const fakeJwt = ['eyJhbGciOiJSUzI1NiJ9', 'eyJpc3MiOiIxMjM0NSJ9', 'c2lnbmF0dXJlMTIzNDU2'].join('.');
  const fakeBearer = ['super', 'secret', 'value', '123456'].join('_');
  const sample = [
    fakePem,
    `token=${fakeToken}`,
    `jwt=${fakeJwt}`,
    `Authorization: Bearer ${fakeBearer}`,
  ].join(' ');

  const redacted = redactSecrets(sample);
  assert.ok(!redacted.includes('MIIEowIBAAKCAQEAtest'));
  assert.ok(!redacted.includes('1234567890abcdef'));
  assert.ok(!redacted.includes('eyJhbGciOiJSUzI1NiJ9'));
  assert.ok(!redacted.includes(fakeBearer));
  assert.ok(redacted.includes('[REDACTED_PEM]'));
  assert.ok(redacted.includes('[REDACTED_GITHUB_TOKEN]'));
  assert.ok(redacted.includes('[REDACTED_JWT]'));

  // Generic errors never leak raw message
  const generic = new Error(`raw leak ${fakeToken}`);
  assert.equal(sanitizeErrorMessage(generic), '凭据服务拒绝了该操作');
});
