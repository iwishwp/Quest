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
import { validateDocImpactMessage } from './doc-impact.mjs';
import {
  checkProtectedBranches,
  collectPushObjects,
  exportPushRangeEntries,
  exportStagedEntries,
  getHeadSha,
  getRepoCommonDir,
  getWorktreeGitDir,
  parsePrePushStdin,
} from './git-helpers.mjs';
import {
  acquireActiveChangeState,
  appendGuardEvent,
  consumeActiveChangeState,
  createChangeId,
  hashIdentifier,
} from './logger.mjs';
import { runGitleaksOnDir, scanEntriesWithWatchlist } from './scanners.mjs';

function formatRedactedFindings(result) {
  if (!result.findings || result.findings.length === 0) {
    return '';
  }
  const lines = [];
  for (const finding of result.findings.slice(0, 10)) {
    if (finding.ruleId === RULES.GITLEAKS.id) {
      const targetHash = hashIdentifier(finding.targetLabel ?? 'unknown');
      lines.push(
        `  - kind=${finding.targetKind ?? 'gitleaks-target'} targetHash=${targetHash} line=${finding.line} rule=${finding.gitleaksRule}`,
      );
    } else if (finding.ruleId === RULES.WATCHLIST.id) {
      const targetHash = hashIdentifier(finding.targetLabel ?? 'unknown');
      const termHash = hashIdentifier(finding.termId ?? 'unknown');
      const commitPart = finding.commitShortSha ? ` commit=${finding.commitShortSha}` : '';
      lines.push(
        `  - kind=${finding.targetKind}${commitPart} targetHash=${targetHash} line=${finding.line} termHash=${termHash}`,
      );
    } else if (finding.safeRefLabel || finding.remoteRef) {
      const refLabel =
        finding.safeRefLabel ??
        (finding.remoteRef === 'refs/heads/main'
          ? 'refs/heads/main'
          : `refHash=${hashIdentifier(finding.remoteRef)}`);
      lines.push(`  - ref=${refLabel}`);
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
    // M6: Emit a sanitized warning without exposing paths/OS details, while preserving security block.
    if (!context.logWarned) {
      context.logWarned = true;
      process.stderr.write(
        '[quest-guards][WARN] meta.audit-log: Failed to write sanitized audit log (LOG_WRITE_FAILED). Security checks still apply.\n',
      );
    }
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

function warnStateFailure(reasonCode) {
  process.stderr.write(
    `[quest-guards][WARN] meta.change-state: Change correlation state unavailable (${reasonCode}). Security checks still apply.\n`,
  );
}

function resolveRepoGitleaksConfig(cwd) {
  const candidate = path.join(cwd, '.gitleaks.toml');
  return fs.existsSync(candidate) ? candidate : null;
}

export function runPreCommit(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const repoId = getRepoCommonDir(cwd);
  const worktreeKey = getWorktreeGitDir(cwd);
  const stateRes = acquireActiveChangeState(worktreeKey, { env });
  if (!stateRes.ok) {
    warnStateFailure(stateRes.reasonCode);
  }
  const changeId = stateRes.changeId;
  const ctx = { repoId, stage: 'pre-commit', changeId, env, logWarned: false };

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-precommit-'));
  try {
    const entries = exportStagedEntries(cwd, tempDir);
    const configPath = resolveRepoGitleaksConfig(cwd);
    const gitleaksResult = runGitleaksOnDir(tempDir, { env, configPath });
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
  const worktreeKey = getWorktreeGitDir(cwd);
  const stateRes = acquireActiveChangeState(worktreeKey, { env });
  if (!stateRes.ok) {
    warnStateFailure(stateRes.reasonCode);
  }
  const changeId = stateRes.changeId;
  const ctx = { repoId, stage: 'commit-msg', changeId, env, logWarned: false };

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
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-commitmsg-'));

  try {
    // M4: Security scanners inspect the raw commit message (including # lines preserved by `git commit -m`).
    fs.writeFileSync(path.join(tempDir, 'commit-msg.txt'), rawMessage, 'utf8');

    const configPath = resolveRepoGitleaksConfig(cwd);
    const gitleaksResult = runGitleaksOnDir(tempDir, { env, configPath });
    const watchlistResult = scanEntriesWithWatchlist(
      [
        {
          targetKind: 'commit-message',
          targetLabel: 'commit-msg',
          content: rawMessage,
        },
      ],
      { env },
    );
    // Doc-Impact parser strips git comments so commented templates do not satisfy the declaration.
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
  const worktreeKey = getWorktreeGitDir(cwd);
  const stateRes = consumeActiveChangeState(worktreeKey, { env });
  const commitSha = getHeadSha(cwd);

  if (!stateRes.ok) {
    warnStateFailure(stateRes.reasonCode);
  }

  let status = 'pass';
  const reasonCodes = [];
  if (!commitSha) {
    status = 'missing_evidence';
    reasonCodes.push('HEAD_SHA_MISSING');
  }
  if (!stateRes.ok || !stateRes.linked) {
    status = 'missing_evidence';
    reasonCodes.push(stateRes.reasonCode ?? 'CHANGE_STATE_MISSING');
  }
  if (status === 'pass') {
    reasonCodes.push('COMMIT_LINKED');
  }

  recordAndEvaluate(
    {
      rule: RULES.COMMIT_LINK,
      status,
      durationMs: 0,
      reasonCodes,
      findings: [],
      dedupeKeys: [],
      message:
        status === 'pass'
          ? 'Linked commit SHA to change ID.'
          : 'Commit correlation evidence is missing.',
    },
    { repoId, stage: 'post-commit', changeId: stateRes.changeId, commitSha, env, logWarned: false },
  );
  return 0;
}

export function runPrePush(remoteName, stdinText, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const repoId = getRepoCommonDir(cwd);
  const changeId = createChangeId();
  const ctx = { repoId, stage: 'pre-push', changeId, env, logWarned: false };

  const updates = parsePrePushStdin(stdinText);
  const branchResult = checkProtectedBranches(updates, resolveProtectedBranches(env));
  const actions = [recordAndEvaluate(branchResult, ctx)];

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-prepush-'));
  try {
    const pushObjects = collectPushObjects(cwd, updates);
    const entries = exportPushRangeEntries(cwd, pushObjects, tempDir);

    const configPath = resolveRepoGitleaksConfig(cwd);
    const gitleaksResult = runGitleaksOnDir(tempDir, { env, configPath });
    const watchlistResult = scanEntriesWithWatchlist(entries, { env });

    actions.push(recordAndEvaluate(gitleaksResult, ctx));
    actions.push(recordAndEvaluate(watchlistResult, ctx));
    return actions.includes('block') ? 1 : 0;
  } catch (err) {
    const isUnsupported = err instanceof Error && err.message === 'UNSUPPORTED_PUSH_OBJECT';
    recordAndEvaluate(
      {
        rule: RULES.GITLEAKS,
        status: 'error',
        durationMs: 0,
        reasonCodes: [isUnsupported ? 'UNSUPPORTED_PUSH_OBJECT' : 'PRE_PUSH_SCAN_ERROR'],
        findings: [],
        dedupeKeys: [],
        message: isUnsupported
          ? 'Push includes an unsupported Git object type that cannot be safely scanned; push blocked.'
          : 'Failed to export or scan push range; push blocked for safety.',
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
