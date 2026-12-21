#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { exportPushRangeEntries, runGit } from '../guards/git-helpers.mjs';
import { runGitleaksOnDir } from '../guards/scanners.mjs';

const SHA_RE = /^[0-9a-f]{40,64}$/i;

export function runPrGitleaksCheck({
  cwd = process.cwd(),
  baseSha,
  headSha,
  prTitle = '',
  prBody = '',
  gitleaksBin,
  env = process.env,
}) {
  if (!baseSha || !headSha || !SHA_RE.test(baseSha) || !SHA_RE.test(headSha)) {
    return {
      ok: false,
      status: 'error',
      reasonCodes: ['INVALID_COMMIT_RANGE'],
      findings: [],
      checkedCommits: 0,
      message: 'Valid full base and head commit SHAs are required for PR Gitleaks scan.',
    };
  }

  const baseExists = runGit(['cat-file', '-e', `${baseSha}^{commit}`], { cwd });
  const headExists = runGit(['cat-file', '-e', `${headSha}^{commit}`], { cwd });
  if (baseExists.status !== 0 || headExists.status !== 0) {
    return {
      ok: false,
      status: 'error',
      reasonCodes: ['COMMIT_RANGE_UNAVAILABLE'],
      findings: [],
      checkedCommits: 0,
      message: 'Base or head commit is not available locally. Ensure full git history is fetched.',
    };
  }

  const revList = runGit(['rev-list', `${baseSha}..${headSha}`], { cwd });
  if (revList.status !== 0) {
    return {
      ok: false,
      status: 'error',
      reasonCodes: ['COMMIT_RANGE_ENUM_FAILED'],
      findings: [],
      checkedCommits: 0,
      message: 'Failed to enumerate commits in PR range.',
    };
  }

  const commits = revList.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-pr-gitleaks-'));
  try {
    // Export every commit's metadata and changed file blobs into an isolated temp directory.
    // Because gitleaks runs with --no-git and --ignore-gitleaks-allow against this temp dir,
    // PR branches cannot weaken rules via .gitleaks.toml, .gitleaksignore, or inline allow comments.
    exportPushRangeEntries(cwd, { commits, tags: [], refNames: [] }, tempDir);

    const prText = [prTitle ? `title: ${prTitle}` : '', prBody ? `body:\n${prBody}` : '']
      .filter(Boolean)
      .join('\n\n');
    if (prText) {
      fs.writeFileSync(path.join(tempDir, 'pr-metadata.txt'), prText, 'utf8');
    }

    const scanResult = runGitleaksOnDir(tempDir, { gitleaksBin, env });
    return {
      ok: scanResult.status === 'pass',
      status: scanResult.status,
      reasonCodes: scanResult.reasonCodes,
      findings: scanResult.findings.map((finding) => ({
        ruleId: finding.ruleId,
        gitleaksRule: finding.gitleaksRule,
        targetLabel: finding.targetLabel,
        line: finding.line,
        reasonCode: finding.reasonCode,
        dedupeKey: finding.dedupeKey,
      })),
      checkedCommits: commits.length,
      durationMs: scanResult.durationMs,
      message: scanResult.message,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base' && argv[i + 1]) {
      opts.baseSha = argv[++i];
    } else if (arg === '--head' && argv[i + 1]) {
      opts.headSha = argv[++i];
    } else if (arg === '--event-path' && argv[i + 1]) {
      opts.eventPath = argv[++i];
    } else if (arg === '--gitleaks-bin' && argv[i + 1]) {
      opts.gitleaksBin = argv[++i];
    } else if (arg === '--cwd' && argv[i + 1]) {
      opts.cwd = argv[++i];
    }
  }
  return opts;
}

export function loadGitleaksPrInput(argv = process.argv.slice(2), env = process.env) {
  const opts = parseCliArgs(argv);
  let baseSha = opts.baseSha ?? env.PR_BASE_SHA ?? '';
  let headSha = opts.headSha ?? env.PR_HEAD_SHA ?? '';
  let prTitle = '';
  let prBody = '';

  const eventPath = opts.eventPath ?? env.GITHUB_EVENT_PATH;
  if (eventPath && fs.existsSync(eventPath)) {
    const payload = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
    if (payload?.pull_request) {
      baseSha = baseSha || String(payload.pull_request.base?.sha ?? '');
      headSha = headSha || String(payload.pull_request.head?.sha ?? '');
      prTitle = String(payload.pull_request.title ?? '');
      prBody = String(payload.pull_request.body ?? '');
    }
  }

  return {
    cwd: opts.cwd ?? process.cwd(),
    baseSha: baseSha.trim(),
    headSha: headSha.trim(),
    prTitle,
    prBody,
    gitleaksBin: opts.gitleaksBin,
    env,
  };
}

function main() {
  const input = loadGitleaksPrInput();
  const result = runPrGitleaksCheck(input);

  if (!result.ok) {
    console.error(
      `[gitleaks-pr] FAIL: status=${result.status} commits=${result.checkedCommits} reasons=${result.reasonCodes.join(',')} - ${result.message}`,
    );
    for (const finding of result.findings) {
      console.error(
        `[gitleaks-pr] finding: rule=${finding.gitleaksRule} target=${finding.targetLabel} line=${finding.line} key=${finding.dedupeKey}`,
      );
    }
    process.exit(1);
  }

  console.log(
    `[gitleaks-pr] PASS: scanned ${result.checkedCommits} commit(s) in PR range with generic Gitleaks rules (${result.durationMs}ms).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
