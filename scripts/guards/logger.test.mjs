import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  decideAction,
  resolveProtectedBranches,
  resolveRuleSeverity,
  RULES,
} from './config.mjs';
import {
  appendGuardEvent,
  buildDedupeKey,
  consumeActiveChangeId,
  getEventsFilePath,
  getOrCreateActiveChangeId,
  getStateFilePath,
  readGuardEvents,
} from './logger.mjs';
import { summarizeEvents } from './summarize-logs.mjs';

test('enforced security rules always stay at block severity', () => {
  assert.equal(resolveRuleSeverity(RULES.GITLEAKS, {}), 'block');
  assert.equal(resolveRuleSeverity(RULES.WATCHLIST, {}), 'block');
  assert.equal(resolveRuleSeverity(RULES.NO_DIRECT_PUSH_MAIN, {}), 'block');
  assert.equal(
    resolveRuleSeverity(RULES.DOC_IMPACT, { QUEST_GUARDS_DOC_IMPACT_LEVEL: 'observe' }),
    'observe',
  );
  assert.equal(
    resolveRuleSeverity(RULES.DOC_IMPACT, { QUEST_GUARDS_DOC_IMPACT_LEVEL: 'warn' }),
    'warn',
  );
  assert.equal(resolveRuleSeverity(RULES.DOC_IMPACT, {}), 'block');
});

test('decideAction maps observe, warn, and block severities correctly', () => {
  assert.equal(decideAction('observe', 'fail'), 'allow');
  assert.equal(decideAction('warn', 'fail'), 'warn');
  assert.equal(decideAction('block', 'fail'), 'block');
  assert.equal(decideAction('block', 'error'), 'block');
  assert.equal(decideAction('block', 'pass'), 'allow');
  assert.equal(decideAction('block', 'skip'), 'allow');
});

test('logger correlates retries to one changeId, links commitSha, deduplicates, and stores outside repo', () => {
  const tempLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-guards-log-'));
  try {
    const repoKey = '/tmp/fake-repo-path/.git';
    const firstChangeId = getOrCreateActiveChangeId(repoKey, { logDir: tempLogDir });
    const retryChangeId = getOrCreateActiveChangeId(repoKey, { logDir: tempLogDir });
    assert.equal(firstChangeId, retryChangeId);

    const dupKey = buildDedupeKey('sec.watchlist', 'WATCHLIST_MATCH', 'fileA:term1');
    appendGuardEvent(
      {
        repoId: repoKey,
        stage: 'pre-commit',
        changeId: firstChangeId,
        ruleId: RULES.WATCHLIST.id,
        ruleVersion: RULES.WATCHLIST.version,
        severity: 'block',
        status: 'fail',
        action: 'block',
        durationMs: 12,
        reasonCodes: ['WATCHLIST_MATCH', 'WATCHLIST_MATCH'],
        dedupeKeys: [dupKey, dupKey],
      },
      { logDir: tempLogDir },
    );

    const linkedChangeId = consumeActiveChangeId(repoKey, { logDir: tempLogDir });
    assert.equal(linkedChangeId, firstChangeId);

    appendGuardEvent(
      {
        repoId: repoKey,
        stage: 'post-commit',
        changeId: linkedChangeId,
        commitSha: '0123456789abcdef0123456789abcdef01234567',
        ruleId: RULES.COMMIT_LINK.id,
        ruleVersion: RULES.COMMIT_LINK.version,
        severity: 'observe',
        status: 'pass',
        action: 'allow',
        durationMs: 2,
        reasonCodes: ['COMMIT_LINKED'],
      },
      { logDir: tempLogDir },
    );

    const nextChangeId = getOrCreateActiveChangeId(repoKey, { logDir: tempLogDir });
    assert.notEqual(nextChangeId, firstChangeId);

    const rawLog = fs.readFileSync(getEventsFilePath(tempLogDir), 'utf8');
    assert.ok(!rawLog.includes('fake-repo-path'), 'log must not contain raw file paths');

    const events = readGuardEvents({ logDir: tempLogDir });
    assert.equal(events.length, 2);
    assert.deepEqual(events[0].reasonCodes, ['WATCHLIST_MATCH']);
    assert.equal(events[0].dedupeKeys.length, 1);
    assert.equal(events[0].findingCount, 1);

    const summary = summarizeEvents(events);
    assert.equal(summary.totalEvents, 2);
    assert.equal(summary.linkedCommitCount, 1);
    assert.equal(summary.byAction.block, 1);
    assert.equal(summary.byRule['sec.watchlist@1.0.0'].uniqueFindings, 1);
  } finally {
    fs.rmSync(tempLogDir, { recursive: true, force: true });
  }
});

test('resolveProtectedBranches always keeps main and only appends extra branches (M5)', () => {
  assert.deepEqual(resolveProtectedBranches({}), ['main']);
  assert.deepEqual(
    resolveProtectedBranches({ QUEST_GUARDS_PROTECTED_BRANCHES: 'release, staging' }),
    ['main', 'release', 'staging'],
  );
  assert.deepEqual(
    resolveProtectedBranches({ QUEST_GUARDS_PROTECTED_BRANCHES: 'main, release' }),
    ['main', 'release'],
  );
});

test('state file paths are hashed and isolated per worktree key (M2/M3)', () => {
  const tempLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-guards-wt-state-'));
  try {
    const wtA = '/tmp/secret-repo-name/.git/worktrees/wt-a';
    const wtB = '/tmp/secret-repo-name/.git/worktrees/wt-b';
    const statePathA = getStateFilePath(tempLogDir, wtA);
    assert.ok(!statePathA.includes('secret-repo-name'), 'state path must not contain raw repo path');
    assert.match(path.basename(statePathA), /^[a-f0-9]{16}\.json$/);

    const idA = getOrCreateActiveChangeId(wtA, { logDir: tempLogDir });
    const idB = getOrCreateActiveChangeId(wtB, { logDir: tempLogDir });
    assert.notEqual(idA, idB);

    const consumedB = consumeActiveChangeId(wtB, { logDir: tempLogDir });
    assert.equal(consumedB, idB);
    assert.equal(getOrCreateActiveChangeId(wtA, { logDir: tempLogDir }), idA);
  } finally {
    fs.rmSync(tempLogDir, { recursive: true, force: true });
  }
});
