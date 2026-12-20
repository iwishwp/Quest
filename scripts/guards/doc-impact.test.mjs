import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDocImpactMessage } from './doc-impact.mjs';
import { checkProtectedBranches, parseNameStatusZ, parsePrePushStdin, ZERO_SHA } from './git-helpers.mjs';

test('doc-impact accepts Updated, Unaffected with reason, Superseded, and combined declarations', () => {
  const updated = validateDocImpactMessage(
    'Add local guard hooks\n\nDoc-Impact: Updated docs/engineering/git-guards.md - add hook usage guide\n',
  );
  assert.equal(updated.status, 'pass');

  const unaffected = validateDocImpactMessage(
    'Fix edge case\n\nDoc-Impact: Unaffected - behavior already matches existing spec\n',
  );
  assert.equal(unaffected.status, 'pass');

  const superseded = validateDocImpactMessage(
    'Replace old design\n\nDoc-Impact: Superseded docs/old.md -> docs/new.md\n',
  );
  assert.equal(superseded.status, 'pass');

  const combined = validateDocImpactMessage(
    'Multi-doc change\n\nDoc-Impact: Updated docs/a.md - add flag\nDoc-Impact: Unaffected - protocol unchanged\n# git comment ignored\n',
  );
  assert.equal(combined.status, 'pass');
  assert.equal(combined.declarations.length, 2);
});

test('doc-impact rejects missing declaration, bare Unaffected without reason, and invalid type', () => {
  const missing = validateDocImpactMessage('Fix typo\n\n# Doc-Impact: Unaffected - commented out\n');
  assert.equal(missing.status, 'fail');
  assert.deepEqual(missing.reasonCodes, ['DOC_IMPACT_MISSING']);

  const bareUnaffected = validateDocImpactMessage('Fix typo\n\nDoc-Impact: Unaffected\n');
  assert.equal(bareUnaffected.status, 'fail');
  assert.deepEqual(bareUnaffected.reasonCodes, ['DOC_IMPACT_UNAFFECTED_NO_REASON']);

  const bareUnaffectedDash = validateDocImpactMessage('Fix typo\n\nDoc-Impact: Unaffected -   \n');
  assert.equal(bareUnaffectedDash.status, 'fail');
  assert.deepEqual(bareUnaffectedDash.reasonCodes, ['DOC_IMPACT_UNAFFECTED_NO_REASON']);

  const invalidType = validateDocImpactMessage('Fix typo\n\nDoc-Impact: None - whatever\n');
  assert.equal(invalidType.status, 'fail');
  assert.deepEqual(invalidType.reasonCodes, ['DOC_IMPACT_INVALID_TYPE']);
});

test('doc-impact skips standard merge commits', () => {
  const mergeRes = validateDocImpactMessage("Merge branch 'dev/feature' into main\n");
  assert.equal(mergeRes.status, 'skip');
  assert.deepEqual(mergeRes.reasonCodes, ['MERGE_COMMIT']);
});

test('checkProtectedBranches blocks direct push to main and allows feature branches', () => {
  const blocked = checkProtectedBranches(
    parsePrePushStdin(`refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main ${ZERO_SHA}\n`),
    ['main'],
  );
  assert.equal(blocked.status, 'fail');
  assert.deepEqual(blocked.reasonCodes, ['DIRECT_PUSH_PROTECTED_BRANCH']);

  const allowed = checkProtectedBranches(
    parsePrePushStdin(`refs/heads/dev/phase3 1111111111111111111111111111111111111111 refs/heads/dev/phase3 ${ZERO_SHA}\n`),
    ['main'],
  );
  assert.equal(allowed.status, 'pass');
});

test('parseNameStatusZ handles added, modified, deleted, and renamed files with spaces', () => {
  const raw = 'A\0my file.txt\0R100\0old name.txt\0new name.txt\0D\0gone.txt\0';
  const parsed = parseNameStatusZ(raw);
  assert.deepEqual(parsed, [
    { status: 'A', path: 'my file.txt' },
    { status: 'R', oldPath: 'old name.txt', path: 'new name.txt' },
    { status: 'D', path: 'gone.txt' },
  ]);
});
