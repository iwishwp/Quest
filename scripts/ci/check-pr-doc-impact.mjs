#!/usr/bin/env node
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { validateDocImpactMessage } from '../guards/doc-impact.mjs';
import { runGit } from '../guards/git-helpers.mjs';

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const DOC_IMPACT_LINE_RE = /^\s*Doc-Impact\s*:\s*(.+?)\s*$/i;
const PLACEHOLDER_RE = /<[^>\n]{2,}>/;
const SHA_RE = /^[0-9a-f]{40,64}$/i;

export function stripHtmlComments(text) {
  return String(text ?? '').replace(HTML_COMMENT_RE, '');
}

export function validatePrBodyDocImpact(rawBody) {
  const cleaned = stripHtmlComments(rawBody);
  const result = validateDocImpactMessage(cleaned, { allowMergeSkip: false });
  if (result.status !== 'pass') {
    return result;
  }

  const lines = cleaned.replace(/\r\n/g, '\n').split('\n');
  const placeholderFindings = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = DOC_IMPACT_LINE_RE.exec(lines[i]);
    if (match && PLACEHOLDER_RE.test(match[1])) {
      placeholderFindings.push({
        reasonCode: 'DOC_IMPACT_TEMPLATE_PLACEHOLDER',
        line: i + 1,
      });
    }
  }

  if (placeholderFindings.length > 0) {
    return {
      ...result,
      status: 'fail',
      reasonCodes: ['DOC_IMPACT_TEMPLATE_PLACEHOLDER'],
      findings: placeholderFindings,
      message:
        'PR description still contains template placeholders in Doc-Impact. Replace <...> with the actual impact.',
    };
  }

  return result;
}

export function validatePrRangeDocImpact({ cwd = process.cwd(), baseSha, headSha, prBody = '' }) {
  if (!baseSha || !headSha || !SHA_RE.test(baseSha) || !SHA_RE.test(headSha)) {
    return {
      ok: false,
      reasonCodes: ['INVALID_COMMIT_RANGE'],
      commitResults: [],
      prBodyResult: null,
      message: 'Valid full base and head commit SHAs are required for PR Doc-Impact check.',
    };
  }

  const baseExists = runGit(['cat-file', '-e', `${baseSha}^{commit}`], { cwd });
  const headExists = runGit(['cat-file', '-e', `${headSha}^{commit}`], { cwd });
  if (baseExists.status !== 0 || headExists.status !== 0) {
    return {
      ok: false,
      reasonCodes: ['COMMIT_RANGE_UNAVAILABLE'],
      commitResults: [],
      prBodyResult: null,
      message: 'Base or head commit is not available locally. Ensure full git history is fetched.',
    };
  }

  const revList = runGit(['rev-list', '--no-merges', `${baseSha}..${headSha}`], { cwd });
  if (revList.status !== 0) {
    return {
      ok: false,
      reasonCodes: ['COMMIT_RANGE_ENUM_FAILED'],
      commitResults: [],
      prBodyResult: null,
      message: 'Failed to enumerate non-merge commits in PR range.',
    };
  }

  const commits = revList.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const commitResults = [];
  const failedReasons = new Set();

  for (const sha of commits) {
    const msgRes = runGit(['show', '-s', '--format=%B', sha], { cwd });
    if (msgRes.status !== 0) {
      failedReasons.add('COMMIT_MESSAGE_READ_FAILED');
      commitResults.push({
        sha: sha.slice(0, 8),
        status: 'error',
        reasonCodes: ['COMMIT_MESSAGE_READ_FAILED'],
      });
      continue;
    }

    // Commits from `rev-list --no-merges` are single-parent commits and must never be skipped by title.
    const res = validateDocImpactMessage(msgRes.stdout, { allowMergeSkip: false });
    commitResults.push({
      sha: sha.slice(0, 8),
      status: res.status,
      reasonCodes: res.reasonCodes,
    });
    if (res.status !== 'pass') {
      for (const code of res.reasonCodes) {
        failedReasons.add(code);
      }
    }
  }

  const prBodyResult = validatePrBodyDocImpact(prBody);
  if (prBodyResult.status !== 'pass') {
    for (const code of prBodyResult.reasonCodes) {
      failedReasons.add(code);
    }
  }

  const failedCommits = commitResults.filter((c) => c.status !== 'pass');
  const ok = failedCommits.length === 0 && prBodyResult.status === 'pass';

  return {
    ok,
    checkedCommits: commits.length,
    failedCommits,
    commitResults,
    prBodyResult: {
      status: prBodyResult.status,
      reasonCodes: prBodyResult.reasonCodes,
      message: prBodyResult.message,
    },
    reasonCodes: Array.from(failedReasons),
    message: ok
      ? `Doc-Impact check passed (${commits.length} non-merge commit(s) and PR description verified).`
      : 'Doc-Impact check failed. Ensure both PR description and every non-merge commit include valid Doc-Impact declarations.',
  };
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
    } else if (arg === '--pr-body-file' && argv[i + 1]) {
      opts.prBodyFile = argv[++i];
    } else if (arg === '--cwd' && argv[i + 1]) {
      opts.cwd = argv[++i];
    }
  }
  return opts;
}

export function loadPrInput(argv = process.argv.slice(2), env = process.env) {
  const opts = parseCliArgs(argv);
  let baseSha = opts.baseSha ?? env.PR_BASE_SHA ?? '';
  let headSha = opts.headSha ?? env.PR_HEAD_SHA ?? '';
  let prBody = '';

  const eventPath = opts.eventPath ?? env.GITHUB_EVENT_PATH;
  if (eventPath && fs.existsSync(eventPath)) {
    const payload = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
    if (payload?.pull_request) {
      baseSha = baseSha || String(payload.pull_request.base?.sha ?? '');
      headSha = headSha || String(payload.pull_request.head?.sha ?? '');
      prBody = String(payload.pull_request.body ?? '');
    }
  }

  if (opts.prBodyFile) {
    prBody = fs.readFileSync(opts.prBodyFile, 'utf8');
  } else if (typeof env.PR_BODY === 'string') {
    prBody = env.PR_BODY;
  }

  return {
    cwd: opts.cwd ?? process.cwd(),
    baseSha: baseSha.trim(),
    headSha: headSha.trim(),
    prBody,
  };
}

function main() {
  let input;
  try {
    input = loadPrInput();
  } catch {
    console.error('[doc-impact] FAIL: status=error reasons=PR_DOC_IMPACT_INPUT_ERROR');
    process.exit(1);
  }
  const result = validatePrRangeDocImpact(input);

  if (!result.ok) {
    console.error(`[doc-impact] FAIL: ${result.message}`);
    if (result.prBodyResult && result.prBodyResult.status !== 'pass') {
      console.error(
        `[doc-impact] PR description: status=${result.prBodyResult.status} reasons=${result.prBodyResult.reasonCodes.join(',')}`,
      );
    }
    for (const commit of result.failedCommits ?? []) {
      console.error(
        `[doc-impact] commit ${commit.sha}: status=${commit.status} reasons=${commit.reasonCodes.join(',')}`,
      );
    }
    process.exit(1);
  }

  console.log(`[doc-impact] PASS: ${result.message}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
