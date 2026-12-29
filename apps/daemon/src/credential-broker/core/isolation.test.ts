import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDefaultFailClosedIsolationGuard,
  createInProcessFixtureEvidence,
  describePlatformIsolationDesigns,
  getOsIsolationDesign,
  verifyIsolationBoundary,
  type IsolationEvidence,
  type SupportedPlatform,
} from './isolation.js';

function verifiedEvidence(platform: SupportedPlatform, highRiskOsAuthVerified = false): IsolationEvidence {
  return {
    platform,
    mode: 'os-isolated',
    isRealOsIsolation: true,
    peerAuthVerified: true,
    secretStorageIsolated: true,
    sameUserShellCannotBypass: true,
    osVerificationStatus: 'verified',
    highRiskOsAuthVerified,
  };
}

test('defines explicit isolation designs for Windows, Linux and macOS with realHardwareVerified=false', () => {
  const designs = describePlatformIsolationDesigns();
  assert.deepEqual(designs.map(d => d.platform), ['linux', 'darwin', 'win32']);
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const design = getOsIsolationDesign(platform);
    assert.equal(design.realHardwareVerified, false);
    assert.ok(design.ipcTransport.length > 0);
    assert.ok(design.peerAuthPrimitive.length > 0);
    assert.ok(design.secretStorageBoundary.length > 0);
    assert.ok(design.highRiskVerificationPrimitive.length > 0);
    assert.ok(design.rejectedWeakBoundaries.length >= 3);
  }
});

test('default isolation guard fails closed on all platforms', () => {
  for (const platform of ['linux', 'darwin', 'win32', 'freebsd']) {
    const guard = createDefaultFailClosedIsolationGuard(platform);
    const result = guard.verify();
    assert.equal(result.allowed, false);
  }
});

test('rejects in-process test fixtures as not real OS isolation', () => {
  const fixture = createInProcessFixtureEvidence('linux');
  const result = verifyIsolationBoundary(fixture);
  assert.equal(result.allowed, false);
  if (!result.allowed) {
    assert.equal(result.code, 'test_fixture_not_real_isolation');
  }
});

test('rejects same-user file permissions, safeStorage-only, and unverified OS isolation', () => {
  const weakCases: Array<{ evidence: IsolationEvidence; expectedCode: string }> = [
    {
      evidence: { ...verifiedEvidence('linux'), mode: 'same-user-file-permissions' },
      expectedCode: 'weak_same_user_file_permissions',
    },
    {
      evidence: { ...verifiedEvidence('darwin'), mode: 'safe-storage-only' },
      expectedCode: 'weak_safe_storage_only',
    },
    {
      evidence: { ...verifiedEvidence('win32'), osVerificationStatus: 'unverified' },
      expectedCode: 'unverified_platform_isolation',
    },
    {
      evidence: { ...verifiedEvidence('linux'), peerAuthVerified: false },
      expectedCode: 'peer_auth_unverified',
    },
    {
      evidence: { ...verifiedEvidence('darwin'), secretStorageIsolated: false },
      expectedCode: 'secret_storage_not_isolated',
    },
    {
      evidence: { ...verifiedEvidence('win32'), sameUserShellCannotBypass: false },
      expectedCode: 'same_user_shell_bypass_possible',
    },
    {
      evidence: { ...verifiedEvidence('linux'), platform: 'sunos' },
      expectedCode: 'unsupported_platform',
    },
  ];

  for (const { evidence, expectedCode } of weakCases) {
    const result = verifyIsolationBoundary(evidence);
    assert.equal(result.allowed, false);
    if (!result.allowed) {
      assert.equal(result.code, expectedCode);
    }
  }
});

test('allows routine operations when OS isolation is verified, and requires OS auth for high-risk ops', () => {
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const routine = verifyIsolationBoundary(verifiedEvidence(platform, false));
    assert.equal(routine.allowed, true);

    const highRiskDenied = verifyIsolationBoundary(verifiedEvidence(platform, false), {
      highRiskOperation: 'rotate_key',
    });
    assert.equal(highRiskDenied.allowed, false);
    if (!highRiskDenied.allowed) {
      assert.equal(highRiskDenied.code, 'high_risk_os_auth_required');
    }

    const highRiskAllowed = verifyIsolationBoundary(verifiedEvidence(platform, true), {
      highRiskOperation: 'rotate_key',
    });
    assert.equal(highRiskAllowed.allowed, true);
  }
});
