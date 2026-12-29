import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  GITLAB_PERSONAL_PAT_RETIRED_CODE,
  GitLabCredentialStore,
  GitLabPersonalPatRetiredError,
  hasNonEmptyPersonalPat,
} from './credentials.js';

test('GitLabCredentialStore rejects non-empty personalPat without partial writes and preserves legacy entries read-only', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-gitlab-creds-'));
  const credsPath = path.join(tmpDir, 'credentials.json');
  const legacyPat = 'synth_legacy_readonly_pat';
  const initialBot = 'synth_initial_coder_bot';
  const updatedBot = 'synth_updated_coder_bot';

  try {
    // Seed a synthetic pre-existing credentials file containing a legacy personalPat
    fs.writeFileSync(
      credsPath,
      JSON.stringify(
        {
          baseUrl: 'https://gitlab.legacy.invalid',
          projectId: 'legacy/repo',
          personalPat: legacyPat,
          roleBotTokens: { 'role-agy-coder': initialBot },
        },
        null,
        2,
      ),
      { encoding: 'utf8', mode: 0o600 },
    );

    const store = new GitLabCredentialStore(credsPath);
    assert.equal(store.getPersonalPat(), legacyPat);
    assert.equal(store.getPublicView([]).hasPersonalPat, true);

    const beforeRaw = fs.readFileSync(credsPath, 'utf8');

    // Non-empty string personalPat must be rejected with zero partial writes and no secret echo
    const attemptedPat = 'synth_new_forbidden_pat';
    assert.throws(
      () =>
        store.update({
          baseUrl: 'https://gitlab.mutated.invalid',
          projectId: 'mutated/repo',
          personalPat: attemptedPat,
          roleBotTokens: { 'role-agy-coder': 'synth_should_not_save_bot' },
        }),
      (err: unknown) => {
        assert.ok(err instanceof GitLabPersonalPatRetiredError);
        assert.equal(err.code, GITLAB_PERSONAL_PAT_RETIRED_CODE);
        assert.equal(err.status, 403);
        assert.ok(!err.message.includes(attemptedPat));
        return true;
      },
    );

    // Non-string personalPat must also be rejected atomically
    assert.throws(
      () =>
        store.update({
          baseUrl: 'https://gitlab.mutated.invalid',
          projectId: 'mutated/repo',
          personalPat: ['synth_array_pat'] as unknown as string,
        }),
      GitLabPersonalPatRetiredError,
    );

    // Verify zero mutation in memory and on disk
    assert.equal(fs.readFileSync(credsPath, 'utf8'), beforeRaw);
    assert.equal(store.getRaw().baseUrl, 'https://gitlab.legacy.invalid');
    assert.equal(store.getRaw().projectId, 'legacy/repo');
    assert.equal(store.getRoleBotToken('role-agy-coder'), initialBot);
    assert.equal(store.getPersonalPat(), legacyPat);

    // Normal update (without personalPat or with blank/whitespace personalPat) succeeds and preserves legacy personalPat
    store.update({
      baseUrl: 'https://gitlab.updated.invalid/',
      projectId: 'team/quest',
      personalPat: '   ',
      roleBotTokens: { 'role-agy-coder': updatedBot },
    });

    const reloaded = new GitLabCredentialStore(credsPath);
    assert.equal(reloaded.getRaw().baseUrl, 'https://gitlab.updated.invalid');
    assert.equal(reloaded.getRaw().projectId, 'team/quest');
    assert.equal(reloaded.getRoleBotToken('role-agy-coder'), updatedBot);
    assert.equal(reloaded.getPersonalPat(), legacyPat, 'existing personalPat must not be deleted');
    assert.equal(reloaded.getPublicView([]).hasPersonalPat, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hasNonEmptyPersonalPat distinguishes omitted/blank values from non-empty or malformed payloads', () => {
  assert.equal(hasNonEmptyPersonalPat(undefined), false);
  assert.equal(hasNonEmptyPersonalPat(null), false);
  assert.equal(hasNonEmptyPersonalPat(''), false);
  assert.equal(hasNonEmptyPersonalPat('   \t\n '), false);
  assert.equal(hasNonEmptyPersonalPat('a'), true);
  assert.equal(hasNonEmptyPersonalPat('glpat-123'), true);
  assert.equal(hasNonEmptyPersonalPat(123), true);
  assert.equal(hasNonEmptyPersonalPat({ token: 'x' }), true);
});
