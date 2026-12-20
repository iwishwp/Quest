import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RULES } from './config.mjs';
import { buildDedupeKey } from './logger.mjs';

export const ZERO_SHA = '0000000000000000000000000000000000000000';

export function runGit(args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: options.cwd ?? process.cwd(),
    encoding: options.buffer ? undefined : 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: options.env ?? process.env,
  });
  if (result.error) {
    throw result.error;
  }
  return result;
}

export function getRepoCommonDir(cwd = process.cwd()) {
  const res = runGit(['rev-parse', '--git-common-dir'], { cwd });
  if (res.status !== 0) {
    return path.resolve(cwd);
  }
  return path.resolve(cwd, res.stdout.trim());
}

export function getHeadSha(cwd = process.cwd()) {
  const res = runGit(['rev-parse', 'HEAD'], { cwd });
  if (res.status !== 0) {
    return null;
  }
  return res.stdout.trim();
}

export function parseNameStatusZ(rawOutput) {
  if (!rawOutput) {
    return [];
  }
  const tokens = rawOutput.split('\0');
  const changes = [];
  let i = 0;
  while (i < tokens.length) {
    const statusToken = tokens[i];
    if (!statusToken) {
      i += 1;
      continue;
    }
    const statusCode = statusToken[0];
    if (statusCode === 'R' || statusCode === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (newPath) {
        changes.push({ status: statusCode, oldPath, path: newPath });
      }
      i += 3;
    } else {
      const filePath = tokens[i + 1];
      if (filePath) {
        changes.push({ status: statusCode, path: filePath });
      }
      i += 2;
    }
  }
  return changes;
}

function safeWriteTempFile(baseDir, relativePath, content) {
  const normalized = relativePath
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join(path.sep);
  const fullPath = path.join(baseDir, normalized || 'file');
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
  return fullPath;
}

export function exportStagedEntries(cwd, tempDir) {
  const diffRes = runGit(['diff', '--cached', '--name-status', '-z'], { cwd });
  if (diffRes.status !== 0) {
    throw new Error('Failed to inspect staged files.');
  }

  const changes = parseNameStatusZ(diffRes.stdout);
  const entries = [];

  for (const change of changes) {
    if (change.status === 'D') {
      continue;
    }
    const blobRes = runGit(['show', `:${change.path}`], { cwd, buffer: true });
    if (blobRes.status !== 0) {
      throw new Error(`Failed to read staged blob.`);
    }
    safeWriteTempFile(tempDir, change.path, blobRes.stdout);
    entries.push({
      targetKind: 'staged-file',
      targetLabel: change.path,
      content: blobRes.stdout,
    });
  }

  return entries;
}

export function parsePrePushStdin(stdinText) {
  const updates = [];
  for (const rawLine of String(stdinText ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length >= 4) {
      updates.push({
        localRef: parts[0],
        localSha: parts[1],
        remoteRef: parts[2],
        remoteSha: parts[3],
      });
    }
  }
  return updates;
}

export function checkProtectedBranches(updates, protectedBranches = ['main']) {
  const startedAt = Date.now();
  const protectedSet = new Set(protectedBranches.map((b) => `refs/heads/${b}`));
  const blockedRefs = [];

  for (const update of updates) {
    if (protectedSet.has(update.remoteRef)) {
      blockedRefs.push(update.remoteRef);
    }
  }

  if (blockedRefs.length > 0) {
    const dedupeKeys = blockedRefs.map((ref) =>
      buildDedupeKey(RULES.NO_DIRECT_PUSH_MAIN.id, 'DIRECT_PUSH_PROTECTED_BRANCH', ref),
    );
    return {
      rule: RULES.NO_DIRECT_PUSH_MAIN,
      status: 'fail',
      durationMs: Date.now() - startedAt,
      reasonCodes: ['DIRECT_PUSH_PROTECTED_BRANCH'],
      findings: blockedRefs.map((ref, idx) => ({
        remoteRef: ref,
        reasonCode: 'DIRECT_PUSH_PROTECTED_BRANCH',
        dedupeKey: dedupeKeys[idx],
      })),
      dedupeKeys,
      message: `Direct push to protected branch (${blockedRefs.join(', ')}) is blocked. Use a PR or MR instead.`,
    };
  }

  return {
    rule: RULES.NO_DIRECT_PUSH_MAIN,
    status: 'pass',
    durationMs: Date.now() - startedAt,
    reasonCodes: [],
    findings: [],
    dedupeKeys: [],
    message: 'Protected branch check passed.',
  };
}

export function collectPushCommits(cwd, remoteName, updates) {
  const seen = new Set();
  const commits = [];

  for (const update of updates) {
    if (!update.localSha || update.localSha === ZERO_SHA) {
      continue;
    }

    let revArgs;
    if (update.remoteSha && update.remoteSha !== ZERO_SHA) {
      revArgs = ['rev-list', `${update.remoteSha}..${update.localSha}`];
    } else if (remoteName && /^[a-zA-Z0-9._-]+$/.test(remoteName)) {
      revArgs = ['rev-list', update.localSha, '--not', `--remotes=${remoteName}`];
    } else {
      revArgs = ['rev-list', update.localSha, '--not', '--remotes'];
    }

    const res = runGit(revArgs, { cwd });
    if (res.status !== 0) {
      throw new Error('Failed to enumerate commits in push range.');
    }

    for (const line of res.stdout.split('\n')) {
      const sha = line.trim();
      if (sha && !seen.has(sha)) {
        seen.add(sha);
        commits.push(sha);
      }
    }
  }

  return commits;
}

export function exportPushRangeEntries(cwd, commitShas, tempDir) {
  const entries = [];

  for (const sha of commitShas) {
    const metaRes = runGit(
      ['show', '-s', '--format=author_name: %an%nauthor_email: %ae%ncommitter_name: %cn%ncommitter_email: %ce%nsubject: %s%n%b', sha],
      { cwd },
    );
    if (metaRes.status !== 0) {
      throw new Error('Failed to read commit metadata.');
    }

    const shortSha = sha.slice(0, 8);
    safeWriteTempFile(tempDir, path.join('commits', sha, 'metadata.txt'), metaRes.stdout);
    entries.push({
      targetKind: 'commit-metadata',
      targetLabel: `${shortSha}:metadata`,
      content: metaRes.stdout,
    });

    const treeRes = runGit(
      ['diff-tree', '--root', '-r', '--no-commit-id', '--name-status', '-z', sha],
      { cwd },
    );
    if (treeRes.status !== 0) {
      throw new Error('Failed to inspect commit file changes.');
    }

    const changes = parseNameStatusZ(treeRes.stdout);
    for (const change of changes) {
      if (change.status === 'D') {
        continue;
      }
      const blobRes = runGit(['show', `${sha}:${change.path}`], { cwd, buffer: true });
      if (blobRes.status !== 0) {
        throw new Error('Failed to read commit file blob.');
      }
      safeWriteTempFile(
        tempDir,
        path.join('commits', sha, 'files', change.path),
        blobRes.stdout,
      );
      entries.push({
        targetKind: 'commit-content',
        targetLabel: `${shortSha}:${change.path}`,
        content: blobRes.stdout,
      });
    }
  }

  return entries;
}
