import assert from 'node:assert/strict';
import test from 'node:test';
import { RendererSessionRotationGuard } from './sessionRotation';

test('RendererSessionRotationGuard: strict one-shot rotationId matching, wrong-ID isolation, timeout/fail/revoke/replay rejection, and legacy bridge fallback', () => {
  const guard = new RendererSessionRotationGuard();

  // 1. Start rot1 on gen=1; wrong IDs (missing, mismatched rotated, mismatched failed) MUST NOT write or interrupt rot1
  assert.equal(guard.begin('rot1', 1), true);
  assert.equal(
    guard.consumeRotated({ hasStateProtocol: true, token: 'qhs_bad', currentSessionGen: 1, isLoggedOut: false }).accepted,
    false,
  );
  assert.equal(
    guard.consumeRotated({ hasStateProtocol: true, token: 'qhs_wrong', rotationId: 'rot_other', currentSessionGen: 1, isLoggedOut: false }).accepted,
    false,
  );
  assert.deepEqual(guard.fail('rot_other', 1), { matched: false, shouldResetToPairing: false });
  assert.equal(guard.hasActiveTransition(1), true, 'wrong failed/rotated must not disturb rot1');

  // 2. Old HTTP 401 absorbed during rot1, then exact rot1 succeeds ONCE; duplicate rot1 rejected
  assert.equal(guard.markUnauthorizedObserved(1), true);
  assert.deepEqual(
    guard.consumeRotated({ hasStateProtocol: true, token: 'qhs_new_1', rotationId: 'rot1', currentSessionGen: 1, isLoggedOut: false }),
    { accepted: true, token: 'qhs_new_1' },
  );
  assert.equal(guard.hasActiveTransition(1), false);
  assert.equal(
    guard.consumeRotated({ hasStateProtocol: true, token: 'qhs_new_1', rotationId: 'rot1', currentSessionGen: 2, isLoggedOut: false }).accepted,
    false,
  );
  // Retired rot1 cannot be started again
  assert.equal(guard.begin('rot1', 2), false);

  // 3. Timeout on rot2 (with observed 401 -> reset to pairing): late rotated(rot2) MUST be rejected!
  assert.equal(guard.begin('rot2', 2), true);
  assert.equal(guard.markUnauthorizedObserved(2), true);
  assert.deepEqual(guard.timeout('rot2', 2), { matched: true, shouldResetToPairing: true });
  assert.equal(
    guard.consumeRotated({ hasStateProtocol: true, token: 'qhs_late_2', rotationId: 'rot2', currentSessionGen: 2, isLoggedOut: true }).accepted,
    false,
  );
  assert.equal(
    guard.consumeRotated({ hasStateProtocol: true, token: 'qhs_late_2', rotationId: 'rot2', currentSessionGen: 2, isLoggedOut: false }).accepted,
    false,
  );

  // 4. Failed rot3 -> late rotated(rot3) MUST be rejected!
  assert.equal(guard.begin('rot3', 3), true);
  assert.equal(guard.markUnauthorizedObserved(3), true);
  assert.deepEqual(guard.fail('rot3', 3), { matched: true, shouldResetToPairing: true });
  assert.equal(
    guard.consumeRotated({ hasStateProtocol: true, token: 'qhs_late_3', rotationId: 'rot3', currentSessionGen: 3, isLoggedOut: true }).accepted,
    false,
  );

  // 5. Active revoke / invalidateActive during rot4 -> late rotated(rot4) MUST be rejected!
  assert.equal(guard.begin('rot4', 4), true);
  guard.invalidateActive();
  assert.equal(
    guard.consumeRotated({ hasStateProtocol: true, token: 'qhs_late_4', rotationId: 'rot4', currentSessionGen: 4, isLoggedOut: true }).accepted,
    false,
  );

  // 6. Newer round rot6 supersedes rot5 -> late rotated(rot5) rejected, rot6 still succeeds!
  assert.equal(guard.begin('rot5', 5), true);
  assert.equal(guard.begin('rot6', 5), true);
  assert.equal(
    guard.consumeRotated({ hasStateProtocol: true, token: 'qhs_late_5', rotationId: 'rot5', currentSessionGen: 5, isLoggedOut: false }).accepted,
    false,
  );
  assert.deepEqual(
    guard.consumeRotated({ hasStateProtocol: true, token: 'qhs_ok_6', rotationId: 'rot6', currentSessionGen: 5, isLoggedOut: false }),
    { accepted: true, token: 'qhs_ok_6' },
  );

  // 7. Legacy bridge without state protocol still accepts rotated token without rotationId
  assert.deepEqual(
    guard.consumeRotated({ hasStateProtocol: false, token: 'qhs_legacy_ok', currentSessionGen: 6, isLoggedOut: false }),
    { accepted: true, token: 'qhs_legacy_ok' },
  );
});
