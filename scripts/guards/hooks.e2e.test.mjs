import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInstallCommand } from './install-hooks.mjs';
import { getEventsFilePath, readGuardEvents } from './logger.mjs';
import { summarizeEvents } from './summarize-logs.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function git(cwd, args, env = process.env) {
  const res = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.error) {
    throw res.error;
  }
  return res;
}

function createFakeGitleaksBinary(dir) {
  const binPath = path.join(dir, 'fake-gitleaks.mjs');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const sourceIdx = args.indexOf('--source');
const reportIdx = args.indexOf('--report-path');
const sourceDir = sourceIdx !== -1 ? args[sourceIdx + 1] : '';
const reportPath = reportIdx !== -1 ? args[reportIdx + 1] : '';

function walk(dir) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const findings = [];
for (const file of walk(sourceDir)) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\\n');
  lines.forEach((line, idx) => {
    if (line.includes('FAKE_GITLEAKS_SECRET_TOKEN')) {
      findings.push({
        RuleID: 'fake-generic-token',
        File: file,
        StartLine: idx + 1,
        Secret: 'FAKE_GITLEAKS_SECRET_TOKEN',
      });
    }
  });
}

if (reportPath) {
  fs.writeFileSync(reportPath, JSON.stringify(findings), 'utf8');
}
process.exit(findings.length > 0 ? 2 : 0);
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, 'fake-gitleaks.cmd');
    fs.writeFileSync(cmdPath, `@"${process.execPath}" "${binPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  return binPath;
}

function setupTempRepoWithGuards(baseDir) {
  const repoDir = path.join(baseDir, 'repo');
  const bareDir = path.join(baseDir, 'remote.git');
  const logDir = path.join(baseDir, 'logs');
  const watchlistPath = path.join(baseDir, 'watchlist.json');
  const gitleaksBin = createFakeGitleaksBinary(baseDir);

  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(bareDir, { recursive: true });

  fs.writeFileSync(
    watchlistPath,
    JSON.stringify({
      version: 1,
      terms: [
        { id: 'internal-host', value: 'secret-host.example.invalid' },
        { id: 'corp-email', pattern: '@corp\\.example\\.invalid\\b', flags: 'i' },
      ],
    }),
    'utf8',
  );

  // Copy .githooks and scripts/guards into the temp repo so hooks run inside it.
  fs.cpSync(path.join(REPO_ROOT, '.githooks'), path.join(repoDir, '.githooks'), {
    recursive: true,
  });
  fs.cpSync(
    path.join(REPO_ROOT, 'scripts', 'guards'),
    path.join(repoDir, 'scripts', 'guards'),
    { recursive: true },
  );

  assert.equal(git(bareDir, ['init', '--bare']).status, 0);
  assert.equal(git(repoDir, ['init', '-b', 'main']).status, 0);
  assert.equal(git(repoDir, ['config', 'user.name', 'Test User']).status, 0);
  assert.equal(git(repoDir, ['config', 'user.email', 'dev@example.test']).status, 0);
  assert.equal(git(repoDir, ['remote', 'add', 'origin', bareDir]).status, 0);

  const env = {
    ...process.env,
    QUEST_GUARDS_LOG_DIR: logDir,
    QUEST_GUARDS_WATCHLIST: watchlistPath,
    QUEST_GITLEAKS_BIN: gitleaksBin,
  };

  // Enable hooks explicitly using our installer in the temp repo.
  const installRes = runInstallCommand(['--enable'], { cwd: repoDir });
  assert.equal(installRes.exitCode, 0, installRes.output);

  return { repoDir, bareDir, logDir, watchlistPath, gitleaksBin, env };
}

test('pre-commit scans staged content (not working tree), blocks secrets/watchlist/missing-config, and redacts output', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-e2e-precommit-'));
  try {
    const { repoDir, logDir, env } = setupTempRepoWithGuards(baseDir);

    // 1. Clean staged file + dirty unstaged working tree -> should PASS.
    const appFile = path.join(repoDir, 'app.txt');
    fs.writeFileSync(appFile, 'hello clean world\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'app.txt'], env).status, 0);
    fs.writeFileSync(appFile, 'unstaged secret-host.example.invalid\n', 'utf8');

    const passCommit = git(
      repoDir,
      ['commit', '-m', 'Add app\n\nDoc-Impact: Unaffected - test fixture'],
      env,
    );
    assert.equal(passCommit.status, 0, passCommit.stderr);

    // 2. Stage watchlist term -> BLOCKED, and term never appears in output or logs.
    assert.equal(git(repoDir, ['add', 'app.txt'], env).status, 0);
    const blockedWl = git(
      repoDir,
      ['commit', '-m', 'Leak host\n\nDoc-Impact: Unaffected - test'],
      env,
    );
    assert.notEqual(blockedWl.status, 0);
    assert.ok(blockedWl.stderr.includes('sec.watchlist'));
    assert.ok(!blockedWl.stderr.includes('secret-host.example.invalid'));

    // 3. Stage Gitleaks secret -> BLOCKED, and token never appears in output or logs.
    fs.writeFileSync(appFile, 'token = FAKE_GITLEAKS_SECRET_TOKEN\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'app.txt'], env).status, 0);
    const blockedGl = git(
      repoDir,
      ['commit', '-m', 'Leak token\n\nDoc-Impact: Unaffected - test'],
      env,
    );
    assert.notEqual(blockedGl.status, 0);
    assert.ok(blockedGl.stderr.includes('sec.gitleaks'));
    assert.ok(!blockedGl.stderr.includes('FAKE_GITLEAKS_SECRET_TOKEN'));

    // 4. Fail-closed when watchlist is missing or gitleaks is missing.
    fs.writeFileSync(appFile, 'clean again\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'app.txt'], env).status, 0);

    const missingWl = git(
      repoDir,
      ['commit', '-m', 'Clean\n\nDoc-Impact: Unaffected - test'],
      { ...env, QUEST_GUARDS_WATCHLIST: path.join(baseDir, 'nonexistent.json') },
    );
    assert.notEqual(missingWl.status, 0);
    assert.ok(missingWl.stderr.includes('sec.watchlist'));

    const missingGl = git(
      repoDir,
      ['commit', '-m', 'Clean\n\nDoc-Impact: Unaffected - test'],
      { ...env, QUEST_GITLEAKS_BIN: path.join(baseDir, 'no-such-gitleaks') },
    );
    assert.notEqual(missingGl.status, 0);
    assert.ok(missingGl.stderr.includes('sec.gitleaks'));

    // Verify logs stay outside repo and contain no sensitive strings.
    const rawLog = fs.readFileSync(getEventsFilePath(logDir), 'utf8');
    assert.ok(!rawLog.includes('secret-host.example.invalid'));
    assert.ok(!rawLog.includes('FAKE_GITLEAKS_SECRET_TOKEN'));
    assert.ok(!rawLog.includes(repoDir));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('commit-msg enforces Doc-Impact, supports Observe/Warn/Block, correlates retries, and links post-commit SHA', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-e2e-commitmsg-'));
  try {
    const { repoDir, logDir, env } = setupTempRepoWithGuards(baseDir);

    const f1 = path.join(repoDir, 'feature.txt');
    fs.writeFileSync(f1, 'v1\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'feature.txt'], env).status, 0);

    // 1. Missing Doc-Impact -> BLOCKED.
    const noDoc = git(repoDir, ['commit', '-m', 'Add feature without doc impact'], env);
    assert.notEqual(noDoc.status, 0);
    assert.ok(noDoc.stderr.includes('doc.impact-declaration'));

    // 2. Bare Unaffected without reason -> BLOCKED.
    const bareUnaffected = git(
      repoDir,
      ['commit', '-m', 'Add feature\n\nDoc-Impact: Unaffected'],
      env,
    );
    assert.notEqual(bareUnaffected.status, 0);

    // 3. Commit message containing watchlist term -> BLOCKED.
    const msgLeak = git(
      repoDir,
      ['commit', '-m', 'Contact dev@corp.example.invalid\n\nDoc-Impact: Unaffected - note'],
      env,
    );
    assert.notEqual(msgLeak.status, 0);
    assert.ok(!msgLeak.stderr.includes('dev@corp.example.invalid'));

    // 4. Retry with valid Doc-Impact -> PASSES and links commitSha to same changeId!
    const retryPass = git(
      repoDir,
      ['commit', '-m', 'Add feature\n\nDoc-Impact: Updated docs/spec.md - add feature'],
      env,
    );
    assert.equal(retryPass.status, 0, retryPass.stderr);

    const eventsAfterRetry = readGuardEvents({ logDir });
    const blockedDocEvent = eventsAfterRetry.find(
      (e) => e.ruleId === 'doc.impact-declaration' && e.action === 'block',
    );
    const linkEvent = eventsAfterRetry.find((e) => e.stage === 'post-commit');
    assert.ok(blockedDocEvent, 'expected blocked doc-impact event');
    assert.ok(linkEvent && linkEvent.commitSha, 'expected post-commit link event with commitSha');
    assert.equal(blockedDocEvent.changeId, linkEvent.changeId);

    // 5. Warn mode allows missing Doc-Impact with warning.
    fs.writeFileSync(f1, 'v2\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'feature.txt'], env).status, 0);
    const warnCommit = git(repoDir, ['commit', '-m', 'Warn mode commit'], {
      ...env,
      QUEST_GUARDS_DOC_IMPACT_LEVEL: 'warn',
    });
    assert.equal(warnCommit.status, 0, warnCommit.stderr);
    assert.ok(warnCommit.stderr.includes('[WARN]'));

    // 6. Observe mode allows missing Doc-Impact silently.
    fs.writeFileSync(f1, 'v3\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'feature.txt'], env).status, 0);
    const observeCommit = git(repoDir, ['commit', '-m', 'Observe mode commit'], {
      ...env,
      QUEST_GUARDS_DOC_IMPACT_LEVEL: 'observe',
    });
    assert.equal(observeCommit.status, 0, observeCommit.stderr);
    assert.ok(!observeCommit.stderr.includes('[WARN]'));
    assert.ok(!observeCommit.stderr.includes('[BLOCK]'));

    const summary = summarizeEvents(readGuardEvents({ logDir }));
    assert.ok(summary.byAction.block >= 1);
    assert.ok(summary.byAction.warn >= 1);
    assert.ok(summary.linkedCommitCount >= 3);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('pre-push blocks direct push to main, catches intermediate commit secrets, and catches metadata leaks', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-e2e-prepush-'));
  try {
    const { repoDir, env } = setupTempRepoWithGuards(baseDir);

    // Initial clean commit on main.
    const baseFile = path.join(repoDir, 'README.txt');
    fs.writeFileSync(baseFile, 'initial\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'README.txt'], env).status, 0);
    assert.equal(
      git(repoDir, ['commit', '-m', 'Initial\n\nDoc-Impact: Unaffected - init'], env).status,
      0,
    );

    // 1. Direct push to main -> BLOCKED.
    const pushMain = git(repoDir, ['push', '-u', 'origin', 'main'], env);
    assert.notEqual(pushMain.status, 0);
    assert.ok(pushMain.stderr.includes('git.no-direct-push-main'));

    // 2. Clean feature branch push -> PASSES.
    assert.equal(git(repoDir, ['checkout', '-b', 'dev/clean-branch'], env).status, 0);
    const pushClean = git(repoDir, ['push', '-u', 'origin', 'dev/clean-branch'], env);
    assert.equal(pushClean.status, 0, pushClean.stderr);

    // 3. Intermediate commit adds a secret, later commit removes it -> pre-push STILL BLOCKS!
    assert.equal(git(repoDir, ['checkout', '-b', 'dev/intermediate-leak'], env).status, 0);
    fs.writeFileSync(baseFile, 'intermediate secret-host.example.invalid\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'README.txt'], env).status, 0);
    assert.equal(
      git(repoDir, ['commit', '--no-verify', '-m', 'Bypassed leak'], env).status,
      0,
    );
    fs.writeFileSync(baseFile, 'removed again\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'README.txt'], env).status, 0);
    assert.equal(
      git(repoDir, ['commit', '-m', 'Clean up\n\nDoc-Impact: Unaffected - cleanup'], env).status,
      0,
    );

    const pushIntermediate = git(
      repoDir,
      ['push', '-u', 'origin', 'dev/intermediate-leak'],
      env,
    );
    assert.notEqual(pushIntermediate.status, 0);
    assert.ok(pushIntermediate.stderr.includes('sec.watchlist'));
    assert.ok(!pushIntermediate.stderr.includes('secret-host.example.invalid'));

    // 4. Commit metadata (author email) contains private domain -> pre-push BLOCKS!
    assert.equal(git(repoDir, ['checkout', 'dev/clean-branch'], env).status, 0);
    assert.equal(git(repoDir, ['checkout', '-b', 'dev/meta-leak'], env).status, 0);
    fs.writeFileSync(baseFile, 'clean file content\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'README.txt'], env).status, 0);
    assert.equal(
      git(
        repoDir,
        ['commit', '-m', 'Meta test\n\nDoc-Impact: Unaffected - test'],
        {
          ...env,
          GIT_AUTHOR_EMAIL: 'alice@corp.example.invalid',
        },
      ).status,
      0,
    );

    const pushMeta = git(repoDir, ['push', '-u', 'origin', 'dev/meta-leak'], env);
    assert.notEqual(pushMeta.status, 0);
    assert.ok(pushMeta.stderr.includes('sec.watchlist'));
    assert.ok(!pushMeta.stderr.includes('alice@corp.example.invalid'));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('install-hooks refuses to mutate shared repo config from a linked worktree and supports dry-run/disable', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-e2e-installer-'));
  try {
    const repoDir = path.join(baseDir, 'main-repo');
    const wtDir = path.join(baseDir, 'linked-wt');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, '.githooks'), path.join(repoDir, '.githooks'), {
      recursive: true,
    });

    assert.equal(git(repoDir, ['init', '-b', 'main']).status, 0);
    assert.equal(git(repoDir, ['config', 'user.name', 'Test User']).status, 0);
    assert.equal(git(repoDir, ['config', 'user.email', 'dev@example.test']).status, 0);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'init\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'a.txt']).status, 0);
    assert.equal(git(repoDir, ['commit', '-m', 'init']).status, 0);

    // Dry-run does not modify config.
    const dry = runInstallCommand(['--enable', '--dry-run'], { cwd: repoDir });
    assert.equal(dry.exitCode, 0);
    assert.equal(git(repoDir, ['config', '--get', 'core.hooksPath']).status, 1);

    // Linked worktree refuses shared config mutation.
    assert.equal(git(repoDir, ['worktree', 'add', '-b', 'wt-branch', wtDir]).status, 0);
    const wtEnable = runInstallCommand(['--enable'], { cwd: wtDir });
    assert.equal(wtEnable.exitCode, 1);
    assert.ok(wtEnable.output.includes('linked worktree'));
    assert.equal(git(repoDir, ['config', '--get', 'core.hooksPath']).status, 1);

    // Main repo enable and disable work cleanly.
    const en = runInstallCommand(['--enable'], { cwd: repoDir });
    assert.equal(en.exitCode, 0);
    assert.equal(git(repoDir, ['config', '--get', 'core.hooksPath']).stdout.trim(), '.githooks');

    const dis = runInstallCommand(['--disable'], { cwd: repoDir });
    assert.equal(dis.exitCode, 0);
    assert.equal(git(repoDir, ['config', '--get', 'core.hooksPath']).status, 1);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('pre-push catches evil-merge new sensitive file (B1) and first push to local path/URL remote (B2)', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-e2e-b1-b2-'));
  try {
    const { repoDir, env } = setupTempRepoWithGuards(baseDir);

    // Base commit on main.
    fs.writeFileSync(path.join(repoDir, 'base.txt'), 'base\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'base.txt'], env).status, 0);
    assert.equal(
      git(repoDir, ['commit', '-m', 'Base\n\nDoc-Impact: Unaffected - init'], env).status,
      0,
    );

    // Create two clean branches A and B.
    assert.equal(git(repoDir, ['checkout', '-b', 'dev/branch-a'], env).status, 0);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'clean a\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'a.txt'], env).status, 0);
    assert.equal(
      git(repoDir, ['commit', '-m', 'Branch A\n\nDoc-Impact: Unaffected - test'], env).status,
      0,
    );

    assert.equal(git(repoDir, ['checkout', 'main'], env).status, 0);
    assert.equal(git(repoDir, ['checkout', '-b', 'dev/branch-b'], env).status, 0);
    fs.writeFileSync(path.join(repoDir, 'b.txt'), 'clean b\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'b.txt'], env).status, 0);
    assert.equal(
      git(repoDir, ['commit', '-m', 'Branch B\n\nDoc-Impact: Unaffected - test'], env).status,
      0,
    );

    // B1: Evil merge introduces a new sensitive file only in the merge commit.
    assert.equal(git(repoDir, ['merge', '--no-commit', '--no-ff', 'dev/branch-a'], env).status, 0);
    fs.writeFileSync(
      path.join(repoDir, 'merge-only.txt'),
      'added only in merge: secret-host.example.invalid\n',
      'utf8',
    );
    assert.equal(git(repoDir, ['add', 'merge-only.txt'], env).status, 0);
    assert.equal(
      git(repoDir, ['commit', '--no-verify', '-m', 'Evil merge'], env).status,
      0,
    );

    const pushEvilMerge = git(repoDir, ['push', '-u', 'origin', 'dev/branch-b'], env);
    assert.notEqual(pushEvilMerge.status, 0);
    assert.ok(pushEvilMerge.stderr.includes('sec.watchlist'));
    assert.ok(!pushEvilMerge.stderr.includes('secret-host.example.invalid'));

    // B2: Commit already tracked by origin is pushed to a brand-new bare repo via local path.
    assert.equal(git(repoDir, ['checkout', '-b', 'dev/tracked-leak', 'dev/branch-a'], env).status, 0);
    fs.writeFileSync(path.join(repoDir, 'leak.txt'), 'secret-host.example.invalid\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'leak.txt'], env).status, 0);
    assert.equal(
      git(repoDir, ['commit', '--no-verify', '-m', 'Tracked leak'], env).status,
      0,
    );
    // Simulate commit already present on origin (using --no-verify on origin push so refs/remotes/origin/dev/tracked-leak exists).
    assert.equal(
      git(repoDir, ['push', '--no-verify', '-u', 'origin', 'dev/tracked-leak'], env).status,
      0,
    );

    const secondBareDir = path.join(baseDir, 'second-remote.git');
    fs.mkdirSync(secondBareDir, { recursive: true });
    assert.equal(git(secondBareDir, ['init', '--bare'], env).status, 0);

    const pushToPathRemote = git(repoDir, ['push', secondBareDir, 'dev/tracked-leak'], env);
    assert.notEqual(pushToPathRemote.status, 0);
    assert.ok(pushToPathRemote.stderr.includes('sec.watchlist'));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('sensitive filenames blocked and redacted in pre-commit and pre-push (B4, M1), and annotated tags/blobs covered (B5)', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-e2e-b4-b5-m1-'));
  try {
    const { repoDir, logDir, env } = setupTempRepoWithGuards(baseDir);

    // Clean initial commit on main.
    fs.writeFileSync(path.join(repoDir, 'clean.txt'), 'clean\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'clean.txt'], env).status, 0);
    assert.equal(
      git(repoDir, ['commit', '-m', 'Initial clean\n\nDoc-Impact: Unaffected - init'], env).status,
      0,
    );

    // B4 + M1 (pre-commit): clean content, sensitive filename -> blocked & filename redacted from stderr and log.
    assert.equal(git(repoDir, ['checkout', '-b', 'dev/path-leak'], env).status, 0);
    const sensitiveName = 'config-secret-host.example.invalid.txt';
    fs.writeFileSync(path.join(repoDir, sensitiveName), 'completely clean content\n', 'utf8');
    assert.equal(git(repoDir, ['add', sensitiveName], env).status, 0);
    const blockedPathCommit = git(
      repoDir,
      ['commit', '-m', 'Add file\n\nDoc-Impact: Unaffected - test'],
      env,
    );
    assert.notEqual(blockedPathCommit.status, 0);
    assert.ok(blockedPathCommit.stderr.includes('sec.watchlist'));
    assert.ok(!blockedPathCommit.stderr.includes('secret-host.example.invalid'));
    assert.ok(!blockedPathCommit.stderr.includes(sensitiveName));

    // B4 + M1 (pre-push): commit bypassed with --no-verify, then pushed -> blocked & filename redacted.
    assert.equal(
      git(repoDir, ['commit', '--no-verify', '-m', 'Bypassed path leak'], env).status,
      0,
    );
    const blockedPathPush = git(repoDir, ['push', '-u', 'origin', 'dev/path-leak'], env);
    assert.notEqual(blockedPathPush.status, 0);
    assert.ok(blockedPathPush.stderr.includes('sec.watchlist'));
    assert.ok(!blockedPathPush.stderr.includes('secret-host.example.invalid'));
    assert.ok(!blockedPathPush.stderr.includes(sensitiveName));

    // B5: Annotated tag with sensitive annotation message -> blocked on pre-push & redacted.
    assert.equal(git(repoDir, ['checkout', '-b', 'dev/clean-tags', 'main'], env).status, 0);
    assert.equal(
      git(
        repoDir,
        ['tag', '-a', 'v1.0.0', '-m', 'Release from secret-host.example.invalid'],
        env,
      ).status,
      0,
    );
    const blockedTagPush = git(repoDir, ['push', 'origin', 'v1.0.0'], env);
    assert.notEqual(blockedTagPush.status, 0);
    assert.ok(blockedTagPush.stderr.includes('sec.watchlist'));
    assert.ok(!blockedTagPush.stderr.includes('secret-host.example.invalid'));

    // B5: Annotated tag pointing to a raw blob (unsupported non-commit object) -> blocked.
    const blobSha = git(repoDir, ['hash-object', '-w', 'clean.txt'], env).stdout.trim();
    assert.equal(
      git(repoDir, ['tag', '-a', 'blob-tag', blobSha, '-m', 'clean tag message'], env).status,
      0,
    );
    const blockedBlobTagPush = git(repoDir, ['push', 'origin', 'blob-tag'], env);
    assert.notEqual(blockedBlobTagPush.status, 0);
    assert.ok(blockedBlobTagPush.stderr.includes('unsupported Git object'));

    // B5 nested tags: inner annotated tag has sensitive text, outer annotated tag has clean text.
    // Pushing only the outer tag must walk the full tag chain and block.
    assert.equal(
      git(
        repoDir,
        ['tag', '-a', 'inner-secret-tag', 'HEAD', '-m', 'Inner note secret-host.example.invalid'],
        env,
      ).status,
      0,
    );
    assert.equal(
      git(
        repoDir,
        ['tag', '-a', 'outer-clean-tag', 'inner-secret-tag', '-m', 'Clean outer tag'],
        env,
      ).status,
      0,
    );
    const blockedNestedTagPush = git(repoDir, ['push', 'origin', 'outer-clean-tag'], env);
    assert.notEqual(blockedNestedTagPush.status, 0);
    assert.ok(blockedNestedTagPush.stderr.includes('sec.watchlist'));
    assert.ok(!blockedNestedTagPush.stderr.includes('secret-host.example.invalid'));

    const rawLog = fs.readFileSync(getEventsFilePath(logDir), 'utf8');
    assert.ok(!rawLog.includes('secret-host.example.invalid'));
    assert.ok(!rawLog.includes(sensitiveName));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('commit-msg scans # lines (M4), worktrees isolate state (M2/M3), main stays protected (M5), and log failure warns without bypassing block (M6)', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-e2e-m2-m6-'));
  try {
    const { repoDir, logDir, env } = setupTempRepoWithGuards(baseDir);

    // M4: `git commit -m "# secret..."` preserves # lines; security scan must block it.
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'clean\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'a.txt'], env).status, 0);
    const hashLineLeak = git(
      repoDir,
      ['commit', '-m', '# secret-host.example.invalid\n\nDoc-Impact: Unaffected - test'],
      env,
    );
    assert.notEqual(hashLineLeak.status, 0);
    assert.ok(hashLineLeak.stderr.includes('sec.watchlist'));
    assert.ok(!hashLineLeak.stderr.includes('secret-host.example.invalid'));

    // Make a clean base commit so we can test worktrees and pre-push.
    assert.equal(
      git(repoDir, ['commit', '-m', 'Base\n\nDoc-Impact: Unaffected - init'], env).status,
      0,
    );

    // M5: QUEST_GUARDS_PROTECTED_BRANCHES=release still blocks main AND blocks release.
    const pushMainStillBlocked = git(repoDir, ['push', 'origin', 'main'], {
      ...env,
      QUEST_GUARDS_PROTECTED_BRANCHES: 'release',
    });
    assert.notEqual(pushMainStillBlocked.status, 0);
    assert.ok(pushMainStillBlocked.stderr.includes('git.no-direct-push-main'));

    // M2/M3: Linked worktree state is isolated from main checkout and filenames are hashed.
    const wtDir = path.join(baseDir, 'wt-isolated');
    assert.equal(git(repoDir, ['worktree', 'add', '-b', 'dev/wt-test', wtDir], env).status, 0);
    // In real repos .githooks and scripts/guards are tracked in git; copy them into the temp worktree.
    fs.cpSync(path.join(repoDir, '.githooks'), path.join(wtDir, '.githooks'), { recursive: true });
    fs.cpSync(path.join(repoDir, 'scripts', 'guards'), path.join(wtDir, 'scripts', 'guards'), {
      recursive: true,
    });

    // Fail a commit in main repo -> creates changeId for main repo.
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'main v2\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'a.txt'], env).status, 0);
    assert.notEqual(git(repoDir, ['commit', '-m', 'Missing doc impact in main'], env).status, 0);

    // Succeed a commit in linked worktree -> must NOT consume main repo's changeId.
    fs.writeFileSync(path.join(wtDir, 'wt.txt'), 'wt v1\n', 'utf8');
    assert.equal(git(wtDir, ['add', 'wt.txt'], env).status, 0);
    const wtCommit = git(
      wtDir,
      ['commit', '-m', 'WT commit\n\nDoc-Impact: Unaffected - wt test'],
      env,
    );
    assert.equal(wtCommit.status, 0, wtCommit.stderr);

    // Now succeed the retry in main repo -> should link to main repo's failed attempt!
    const mainRetry = git(
      repoDir,
      ['commit', '-m', 'Main retry\n\nDoc-Impact: Unaffected - main retry'],
      env,
    );
    assert.equal(mainRetry.status, 0, mainRetry.stderr);

    const events = readGuardEvents({ logDir });
    const mainFail = events.find(
      (e) => e.ruleId === 'doc.impact-declaration' && e.action === 'block',
    );
    const postCommits = events.filter((e) => e.stage === 'post-commit');
    assert.ok(mainFail);
    assert.equal(postCommits.length, 3); // base + wt + mainRetry
    assert.notEqual(postCommits[1].changeId, mainFail.changeId, 'worktree commit must have its own changeId');
    assert.equal(postCommits[2].changeId, mainFail.changeId, 'main retry must correlate to main failure');

    // M6: Unwritable log dir (file instead of dir) emits sanitized warning and still blocks secret!
    const blockedLogPath = path.join(baseDir, 'not-a-directory');
    fs.writeFileSync(blockedLogPath, 'occupying path\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'secret-host.example.invalid\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'a.txt'], env).status, 0);
    const unwritableLogCommit = git(
      repoDir,
      ['commit', '-m', 'Leak with bad log dir\n\nDoc-Impact: Unaffected - test'],
      { ...env, QUEST_GUARDS_LOG_DIR: blockedLogPath },
    );
    assert.notEqual(unwritableLogCommit.status, 0);
    assert.ok(unwritableLogCommit.stderr.includes('LOG_WRITE_FAILED'));
    assert.ok(unwritableLogCommit.stderr.includes('sec.watchlist'));
    assert.ok(!unwritableLogCommit.stderr.includes(blockedLogPath));
    assert.ok(!unwritableLogCommit.stderr.includes('secret-host.example.invalid'));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('termId/custom-ref redaction (M1 residual) and unwritable state subdir visibility (M6 residual)', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-e2e-m1-m6-residual-'));
  try {
    const { repoDir, env } = setupTempRepoWithGuards(baseDir);

    // M1 residual: watchlist term id itself equals the fictional sensitive domain; stderr must hash it.
    const sensitiveTermIdWl = path.join(baseDir, 'wl-sensitive-id.json');
    fs.writeFileSync(
      sensitiveTermIdWl,
      JSON.stringify({
        version: 1,
        terms: [{ id: 'secret-host.example.invalid', value: 'secret-host.example.invalid' }],
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(repoDir, 'x.txt'), 'secret-host.example.invalid\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'x.txt'], env).status, 0);
    const termIdLeak = git(
      repoDir,
      ['commit', '-m', 'Test term id\n\nDoc-Impact: Unaffected - test'],
      { ...env, QUEST_GUARDS_WATCHLIST: sensitiveTermIdWl },
    );
    assert.notEqual(termIdLeak.status, 0);
    assert.ok(termIdLeak.stderr.includes('termHash='));
    assert.ok(!termIdLeak.stderr.includes('secret-host.example.invalid'));

    // M1 residual: custom protected branch name containing sensitive term must not echo verbatim.
    fs.writeFileSync(path.join(repoDir, 'x.txt'), 'clean\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'x.txt'], env).status, 0);
    assert.equal(
      git(repoDir, ['commit', '-m', 'Clean\n\nDoc-Impact: Unaffected - init'], env).status,
      0,
    );
    const customBranch = 'secret-host.example.invalid';
    assert.equal(git(repoDir, ['checkout', '-b', customBranch], env).status, 0);
    const customProtectedPush = git(repoDir, ['push', 'origin', customBranch], {
      ...env,
      QUEST_GUARDS_PROTECTED_BRANCHES: customBranch,
    });
    assert.notEqual(customProtectedPush.status, 0);
    assert.ok(customProtectedPush.stderr.includes('refHash='));
    assert.ok(!customProtectedPush.stderr.includes(customBranch));

    // M6 residual: logDir is writable, but logDir/state is a regular file.
    // Commit emits sanitized state warning and post-commit records missing_evidence (not COMMIT_LINKED).
    const partialLogDir = path.join(baseDir, 'partial-logs');
    fs.mkdirSync(partialLogDir, { recursive: true });
    fs.writeFileSync(path.join(partialLogDir, 'state'), 'blocking state subdir\n', 'utf8');

    fs.writeFileSync(path.join(repoDir, 'x.txt'), 'clean v2\n', 'utf8');
    assert.equal(git(repoDir, ['add', 'x.txt'], env).status, 0);
    const partialLogCommit = git(
      repoDir,
      ['commit', '-m', 'Clean v2\n\nDoc-Impact: Unaffected - test'],
      { ...env, QUEST_GUARDS_LOG_DIR: partialLogDir },
    );
    assert.equal(partialLogCommit.status, 0, partialLogCommit.stderr);
    assert.ok(partialLogCommit.stderr.includes('meta.change-state'));
    assert.ok(!partialLogCommit.stderr.includes(partialLogDir));

    const partialEvents = readGuardEvents({ logDir: partialLogDir });
    const postEvent = partialEvents.find((e) => e.stage === 'post-commit');
    assert.ok(postEvent);
    assert.equal(postEvent.status, 'missing_evidence');
    assert.ok(!postEvent.reasonCodes.includes('COMMIT_LINKED'));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
