import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { FileGrantJournal, MemoryGrantJournal, type MintGrantInput } from './grant-store.js';
import { buildGrantScopeKey, containsSecretMaterial, hashReviewedContent, redactSensitiveText } from './sanitize.js';

function sampleGrantInput(overrides: Partial<MintGrantInput> = {}): MintGrantInput {
  const base = {
    brokerEpochId: 'epoch-1',
    sessionId: 'sess-human-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    provider: 'github' as const,
    origin: 'https://github.com',
    repository: 'org/repo',
    repositoryId: 'R_repo1',
    number: 42,
    operation: 'approve' as const,
    baseRef: 'main',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    reviewedContentHash: hashReviewedContent({
      title: 'Fix isolation',
      review: 'LGTM from Mingjian',
      impact: 'Broker core only',
      independentReview: 'passed',
    }),
    humanId: 'U_human1',
    executorId: 'BOT_gongshu',
    executorProfileId: 'gongshu',
    bindingRefId: 'ref-human-1',
    bindingRevision: 'rev-1',
    decisionTier: 'routine_one_click' as const,
    expiresAtMs: 10_000,
  };
  const merged = { ...base, ...overrides };
  return {
    ...merged,
    scopeKey: overrides.scopeKey ?? buildGrantScopeKey(merged),
  };
}

test('consumes a one-time grant atomically and rejects replay or expiry', () => {
  const journal = new MemoryGrantJournal('epoch-1');
  const grant = journal.mint(sampleGrantInput({ expiresAtMs: 5_000 }), 1_000);

  const inFlight = journal.beginConsume(grant.grantId, 'epoch-1', 2_000);
  assert.equal(inFlight.state, 'in_flight');

  // Second consumption attempt must be definitively rejected.
  assert.throws(
    () => journal.beginConsume(grant.grantId, 'epoch-1', 2_001),
    ChangeWriteRejected,
  );

  journal.markConfirmed(grant.grantId, 2_010);
  assert.equal(journal.get(grant.grantId)?.state, 'consumed');

  // Minting another grant for the same scopeKey is also blocked.
  assert.throws(
    () => journal.mint(sampleGrantInput({ expiresAtMs: 10_000 }), 2_020),
    ChangeWriteRejected,
  );

  // Expired grant is rejected before dispatch.
  const expiring = journal.mint(
    sampleGrantInput({ operation: 'merge', expiresAtMs: 3_000 }),
    2_500,
  );
  assert.throws(
    () => journal.beginConsume(expiring.grantId, 'epoch-1', 3_001),
    ChangeWriteRejected,
  );
  assert.equal(journal.get(expiring.grantId)?.state, 'expired');
});

test('marks uncertain outcome durably across restart and invalidates stale pre-restart active grants', t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-broker-journal-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const journalPath = path.join(tmpDir, 'grants.json');

  const firstRun = new FileGrantJournal(journalPath, 'epoch-1', 1_000);
  const inFlightGrant = firstRun.mint(sampleGrantInput({ operation: 'approve', expiresAtMs: 50_000 }), 1_000);
  firstRun.beginConsume(inFlightGrant.grantId, 'epoch-1', 1_100);

  const unconsumedGrant = firstRun.mint(sampleGrantInput({ operation: 'merge', expiresAtMs: 50_000 }), 1_200);
  assert.equal(firstRun.get(unconsumedGrant.grantId)?.state, 'active');

  // Simulate broker crash & restart with a new epoch.
  const secondRun = new FileGrantJournal(journalPath, 'epoch-2', 2_000);
  assert.equal(secondRun.get(inFlightGrant.grantId)?.state, 'uncertain');
  assert.equal(secondRun.get(unconsumedGrant.grantId)?.state, 'revoked');

  // Replaying the in-flight approve is blocked because its outcome is uncertain.
  assert.throws(
    () => secondRun.mint(sampleGrantInput({ brokerEpochId: 'epoch-2', operation: 'approve', expiresAtMs: 50_000 }), 2_100),
    ChangeWriteRejected,
  );

  // Old unconsumed merge token cannot be consumed after restart.
  assert.throws(
    () => secondRun.beginConsume(unconsumedGrant.grantId, 'epoch-2', 2_100),
    ChangeWriteRejected,
  );

  // However, since no merge was ever dispatched, a fresh merge grant CAN be minted after live re-verification.
  const freshMerge = secondRun.mint(
    sampleGrantInput({ brokerEpochId: 'epoch-2', operation: 'merge', expiresAtMs: 50_000 }),
    2_200,
  );
  assert.equal(freshMerge.state, 'active');
  assert.equal(secondRun.beginConsume(freshMerge.grantId, 'epoch-2', 2_300).state, 'in_flight');
});

test('revokes active grants by session or binding without altering consumed/uncertain records', () => {
  const journal = new MemoryGrantJournal('epoch-1');
  const active = journal.mint(sampleGrantInput({ operation: 'approve', expiresAtMs: 10_000 }), 1_000);
  const uncertain = journal.mint(sampleGrantInput({ operation: 'merge', expiresAtMs: 10_000 }), 1_000);
  journal.beginConsume(uncertain.grantId, 'epoch-1', 1_100);
  journal.markUncertain(uncertain.grantId, 'network_timeout', 1_200);

  const count = journal.revokeByFilter(r => r.sessionId === 'sess-human-1', 'session_revoked', 1_500);
  assert.equal(count, 1);
  assert.equal(journal.get(active.grantId)?.state, 'revoked');
  assert.equal(journal.get(uncertain.grantId)?.state, 'uncertain');

  // In-flight grant records pre-dispatch revocation and expiry via assertInFlightNotRevokedOrExpired
  // while keeping in_flight state intact if already dispatched.
  const inFlight = journal.mint(sampleGrantInput({ operation: 'approve', headSha: 'e'.repeat(40), expiresAtMs: 5_000 }), 2_000);
  journal.beginConsume(inFlight.grantId, 'epoch-1', 2_100);
  assert.doesNotThrow(() => journal.assertInFlightNotRevokedOrExpired(inFlight.grantId, 'epoch-1', 2_200));
  assert.throws(() => journal.assertInFlightNotRevokedOrExpired(inFlight.grantId, 'epoch-1', 5_001), ChangeWriteRejected);

  const inFlightRevoked = journal.revokeByFilter(r => r.taskId === 'task-1', 'task_revoked', 2_300);
  assert.equal(inFlightRevoked, 1);
  assert.equal(journal.get(inFlight.grantId)?.state, 'in_flight');
  assert.throws(() => journal.assertInFlightNotRevokedOrExpired(inFlight.grantId, 'epoch-1', 2_400), ChangeWriteRejected);
});

test('redacts synthetic PEM keys and token patterns from text', () => {
  const syntheticPem = '-----BEGIN PRIVATE KEY-----\nSYNTHETIC_TEST_ONLY\n-----END PRIVATE KEY-----';
  const syntheticTok = 'ghp_1234567890abcdef1234567890';
  const syntheticGl = 'glpat-1234567890abcdef';
  assert.equal(containsSecretMaterial(syntheticPem), true);
  assert.equal(containsSecretMaterial(syntheticTok), true);
  assert.equal(containsSecretMaterial(syntheticGl), true);
  assert.equal(redactSensitiveText(`err: ${syntheticPem} ${syntheticTok} ${syntheticGl}`), 'err: [REDACTED] [REDACTED] [REDACTED]');
});
