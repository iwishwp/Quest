#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { exportPushRangeEntries, runGit } from '../guards/git-helpers.mjs';
import { hashIdentifier } from '../guards/logger.mjs';
import { runGitleaksOnDir } from '../guards/scanners.mjs';

const SHA_RE = /^[0-9a-f]{40,64}$/i;

function resolveConfigPath(cwd, explicitConfigPath, env = process.env) {
  if (typeof explicitConfigPath === 'string' && explicitConfigPath.trim()) {
    return path.resolve(cwd, explicitConfigPath.trim());
  }
  if (typeof env.QUEST_GITLEAKS_CONFIG === 'string' && env.QUEST_GITLEAKS_CONFIG.trim()) {
    return path.resolve(cwd, env.QUEST_GITLEAKS_CONFIG.trim());
  }
  const defaultPath = path.join(cwd, '.gitleaks.toml');
  return fs.existsSync(defaultPath) ? defaultPath : null;
}

export function runPrGitleaksCheck({
  cwd = process.cwd(),
  baseSha,
  headSha,
  prTitle = '',
  prBody = '',
  headRef = '',
  baseRef = '',
  gitleaksBin,
  configPath,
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

  let tempDir = null;
  try {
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

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-pr-gitleaks-'));

    // Export every commit's metadata and changed file blobs into an isolated temp directory.
    // Because gitleaks runs with --no-git and --ignore-gitleaks-allow against this temp dir
    // and an explicit trusted --config path, PR branches cannot weaken rules.
    const entries = exportPushRangeEntries(cwd, { commits, tags: [], refNames: [] }, tempDir);

    // Export changed file paths as text so secrets embedded in filenames/paths are scanned.
    const uniquePaths = Array.from(
      new Set(
        entries
          .map((entry) => entry.targetPath)
          .filter((p) => typeof p === 'string' && p.length > 0),
      ),
    );
    if (uniquePaths.length > 0) {
      fs.writeFileSync(path.join(tempDir, 'pr-paths.txt'), `${uniquePaths.join('\n')}\n`, 'utf8');
    }

    // Export PR branch/ref names as text so secrets embedded in branch names are scanned.
    const refLines = [
      headRef ? `head_ref: ${headRef}` : '',
      baseRef ? `base_ref: ${baseRef}` : '',
    ].filter(Boolean);
    if (refLines.length > 0) {
      fs.writeFileSync(path.join(tempDir, 'pr-refs.txt'), `${refLines.join('\n')}\n`, 'utf8');
    }

    const prText = [prTitle ? `title: ${prTitle}` : '', prBody ? `body:\n${prBody}` : '']
      .filter(Boolean)
      .join('\n\n');
    if (prText) {
      fs.writeFileSync(path.join(tempDir, 'pr-metadata.txt'), prText, 'utf8');
    }

    const resolvedConfigPath = resolveConfigPath(cwd, configPath, env);
    const scanResult = runGitleaksOnDir(tempDir, {
      gitleaksBin,
      configPath: resolvedConfigPath,
      env,
    });

    return {
      ok: scanResult.status === 'pass',
      status: scanResult.status,
      reasonCodes: scanResult.reasonCodes,
      findings: scanResult.findings.map((finding) => ({
        ruleId: finding.ruleId,
        gitleaksRule: finding.gitleaksRule,
        targetHash: hashIdentifier(finding.targetLabel ?? 'unknown'),
        line: finding.line,
        reasonCode: finding.reasonCode,
        dedupeKey: finding.dedupeKey,
      })),
      checkedCommits: commits.length,
      durationMs: scanResult.durationMs,
      message: scanResult.message,
    };
  } catch {
    return {
      ok: false,
      status: 'error',
      reasonCodes: ['PR_GITLEAKS_SCAN_ERROR'],
      findings: [],
      checkedCommits: 0,
      message: 'PR Gitleaks scan failed unexpectedly; blocked for safety.',
    };
  } finally {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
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
    } else if (arg === '--config' && argv[i + 1]) {
      opts.configPath = argv[++i];
    } else if (arg === '--head-ref' && argv[i + 1]) {
      opts.headRef = argv[++i];
    } else if (arg === '--base-ref' && argv[i + 1]) {
      opts.baseRef = argv[++i];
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
  let headRef = opts.headRef ?? env.PR_HEAD_REF ?? '';
  let baseRef = opts.baseRef ?? env.PR_BASE_REF ?? '';

  const eventPath = opts.eventPath ?? env.GITHUB_EVENT_PATH;
  if (eventPath && fs.existsSync(eventPath)) {
    const payload = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
    if (payload?.pull_request) {
      baseSha = baseSha || String(payload.pull_request.base?.sha ?? '');
      headSha = headSha || String(payload.pull_request.head?.sha ?? '');
      prTitle = String(payload.pull_request.title ?? '');
      prBody = String(payload.pull_request.body ?? '');
      headRef = headRef || String(payload.pull_request.head?.ref ?? '');
      baseRef = baseRef || String(payload.pull_request.base?.ref ?? '');
    }
  }

  return {
    cwd: opts.cwd ?? process.cwd(),
    baseSha: baseSha.trim(),
    headSha: headSha.trim(),
    prTitle,
    prBody,
    headRef: headRef.trim(),
    baseRef: baseRef.trim(),
    gitleaksBin: opts.gitleaksBin,
    configPath: opts.configPath,
    env,
  };
}

function main() {
  let input;
  try {
    input = loadGitleaksPrInput();
  } catch {
    console.error('[gitleaks-pr] FAIL: status=error reasons=PR_GITLEAKS_INPUT_ERROR');
    process.exit(1);
  }

  const result = runPrGitleaksCheck(input);

  if (!result.ok) {
    console.error(
      `[gitleaks-pr] FAIL: status=${result.status} commits=${result.checkedCommits} reasons=${result.reasonCodes.join(',')} - ${result.message}`,
    );
    for (const finding of result.findings) {
      console.error(
        `[gitleaks-pr] finding: rule=${finding.gitleaksRule} targetHash=${finding.targetHash} line=${finding.line} key=${finding.dedupeKey}`,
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
