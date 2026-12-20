#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  decideAction,
  resolveProtectedBranches,
  resolveRuleSeverity,
  RULES,
} from './config.mjs';
import { stripGitComments, validateDocImpactMessage } from './doc-impact.mjs';
import {
  checkProtectedBranches,
  collectPushCommits,
  exportPushRangeEntries,
  exportStagedEntries,
  getHeadSha,
  getRepoCommonDir,
  parsePrePushStdin,
} from './git-helpers.mjs';
import {
  appendGuardEvent,
  consumeActiveChangeId,
  createChangeId,
  getOrCreateActiveChangeId,
} from './logger.mjs';
import { runGitleaksOnDir, scanEntriesWithWatchlist } from './scanners.mjs';

function formatRedactedFindings(result) {
  if (!result.findings || result.findings.length === 0) {
    return '';
  }
  const lines = [];
  for (const finding of result.findings.slice(0, 10)) {
    if (finding.ruleId === RULES.GITLEAKS.id) {
      lines.push(`  - target=${finding.targetLabel} line=${finding.line} rule=${finding.gitleaksRule}`);
    } else if (finding.ruleId === RULES.WATCHLIST.id) {
      lines.push(`  - target=${finding.targetLabel} line=${finding.line} term=${finding.termId}`);
    } else if (finding.remoteRef) {
      lines.push(`  - ref=${finding.remoteRef}`);
    } else if (finding.reasonCode) {
      lines.push(`  - reason=${finding.reasonCode}${finding.line ? ` line=${finding.line}` : ''}`);
    }
  }
  if (result.findings.length > 10) {
    lines.push(`  - ...and ${result.findings.length - 10} more finding(s)`);
  }
  return lines.join('\n');
}

function recordAndEvaluate(result, context) {
  const severity = resolveRuleSeverity(result.rule, context.env);
  const action = decideAction(severity, result.status);

  try {
    appendGuardEvent(
      {
        repoId: context.repoId,
        stage: context.stage,
        changeId: context.changeId,
        commitSha: context.commitSha ?? null,
        source: 'git-hook',
        ruleId: result.rule.id,
        ruleVersion: result.rule.version,
        severity,
        status: result.status,
        action,
        durationMs: result.durationMs ?? 0,
        reasonCodes: result.reasonCodes ?? [],
        findingCount: result.findings?.length ?? 0,
        dedupeKeys: result.dedupeKeys ?? [],
      },
      { env: context.env },
    );
  } catch {
    // Logging failure must never suppress a security block or leak sensitive details.
  }

  if (action === 'warn') {
    const details = formatRedactedFindings(result);
    process.stderr.write(
      `[quest-guards][WARN] ${result.rule.id}: ${result.message}\n${details ? `${details}\n` : ''}`,
    );
  } else if (action === 'block') {
    const details = formatRedactedFindings(result);
    process.stderr.write(
      `[quest-guards][BLOCK] ${result.rule.id}: ${result.message}\n${details ? `${details}\n` : ''}`,
    );
  }

  return action;
}

export function runPreCommit(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const repoId = getRepoCommonDir(cwd);
  const changeId = getOrCreateActiveChangeId(repoId, { env });
  const ctx = { repoId, stage: 'pre-commit', changeId, env };

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-precommit-'));
  try {
    const entries = exportStagedEntries(cwd, tempDir);
    const gitleaksResult = runGitleaksOnDir(tempDir, { env });
    const watchlistResult = scanEntriesWithWatchlist(entries, { env });

    const actions = [
      recordAndEvaluate(gitleaksResult, ctx),
      recordAndEvaluate(watchlistResult, ctx),
    ];
    return actions.includes('block') ? 1 : 0;
  } catch {
    const errResult = {
      rule: RULES.GITLEAKS,
      status: 'error',
      durationMs: 0,
      reasonCodes: ['PRE_COMMIT_SCAN_ERROR'],
      findings: [],
      dedupeKeys: [],
      message: 'Failed to export or scan staged content; commit blocked for safety.',
    };
    recordAndEvaluate(errResult, ctx);
    return 1;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export function runCommitMsg(msgFilePath, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const repoId = getRepoCommonDir(cwd);
  const changeId = getOrCreateActiveChangeId(repoId, { env });
  const ctx = { repoId, stage: 'commit-msg', changeId, env };

  if (!msgFilePath || !fs.existsSync(msgFilePath)) {
    recordAndEvaluate(
      {
        rule: RULES.DOC_IMPACT,
        status: 'error',
        durationMs: 0,
        reasonCodes: ['COMMIT_MSG_FILE_MISSING'],
        findings: [],
        dedupeKeys: [],
        message: 'Commit message file not found.',
      },
      ctx,
    );
    return 1;
  }

  const rawMessage = fs.readFileSync(msgFilePath, 'utf8');
  const strippedMessage = stripGitComments(rawMessage);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-commitmsg-'));

  try {
    fs.writeFileSync(path.join(tempDir, 'commit-msg.txt'), strippedMessage, 'utf8');

    const gitleaksResult = runGitleaksOnDir(tempDir, { env });
    const watchlistResult = scanEntriesWithWatchlist(
      [
        {
          targetKind: 'commit-message',
          targetLabel: 'commit-msg',
          content: strippedMessage,
        },
      ],
      { env },
    );
    const docImpactResult = validateDocImpactMessage(rawMessage);

    const actions = [
      recordAndEvaluate(gitleaksResult, ctx),
      recordAndEvaluate(watchlistResult, ctx),
      recordAndEvaluate(docImpactResult, ctx),
    ];
    return actions.includes('block') ? 1 : 0;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export function runPostCommit(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const repoId = getRepoCommonDir(cwd);
  const changeId = consumeActiveChangeId(repoId, { env });
  const commitSha = getHeadSha(cwd);

  recordAndEvaluate(
    {
      rule: RULES.COMMIT_LINK,
      status: commitSha ? 'pass' : 'missing_evidence',
      durationMs: 0,
      reasonCodes: [commitSha ? 'COMMIT_LINKED' : 'HEAD_SHA_MISSING'],
      findings: [],
      dedupeKeys: [],
      message: 'Linked commit SHA to change ID.',
    },
    { repoId, stage: 'post-commit', changeId, commitSha, env },
  );
  return 0;
}

export function runPrePush(remoteName, stdinText, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const repoId = getRepoCommonDir(cwd);
  const changeId = createChangeId();
  const ctx = { repoId, stage: 'pre-push', changeId, env };

  const updates = parsePrePushStdin(stdinText);
  const branchResult = checkProtectedBranches(updates, resolveProtectedBranches(env));
  const actions = [recordAndEvaluate(branchResult, ctx)];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-prepush-'));
  try {
    const commits = collectPushCommits(cwd, remoteName, updates);
    const entries = exportPushRangeEntries(cwd, commits, tempDir);

    const gitleaksResult = runGitleaksOnDir(tempDir, { env });
    const watchlistResult = scanEntriesWithWatchlist(entries, { env });

    actions.push(recordAndEvaluate(gitleaksResult, ctx));
    actions.push(recordAndEvaluate(watchlistResult, ctx));
    return actions.includes('block') ? 1 : 0;
  } catch {
    recordAndEvaluate(
      {
        rule: RULES.GITLEAKS,
        status: 'error',
        durationMs: 0,
        reasonCodes: ['PRE_PUSH_SCAN_ERROR'],
        findings: [],
        dedupeKeys: [],
        message: 'Failed to export or scan push range; push blocked for safety.',
      },
      ctx,
    );
    return 1;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function main() {
  const [hookName, ...rest] = process.argv.slice(2);
  if (hookName === 'pre-commit') {
    process.exit(runPreCommit());
  }
  if (hookName === 'commit-msg') {
    process.exit(runCommitMsg(rest[0]));
  }
  if (hookName === 'post-commit') {
    process.exit(runPostCommit());
  }
  if (hookName === 'pre-push') {
    const stdinText = fs.readFileSync(0, 'utf8');
    process.exit(runPrePush(rest[0] ?? '', stdinText));
  }
  process.stderr.write(`Usage: hook-runner.mjs <pre-commit|commit-msg|post-commit|pre-push> [args...]\n`);
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
