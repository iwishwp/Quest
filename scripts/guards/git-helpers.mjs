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

export function getWorktreeGitDir(cwd = process.cwd()) {
  const res = runGit(['rev-parse', '--git-dir'], { cwd });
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
      throw new Error('Failed to read staged blob.');
    }
    safeWriteTempFile(tempDir, change.path, blobRes.stdout);
    entries.push({
      targetKind: 'staged-file',
      targetLabel: change.path,
      targetPath: change.path,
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
    const safeLabels = blockedRefs.map((ref) =>
      ref === 'refs/heads/main' ? ref : `refHash=${buildDedupeKey(RULES.NO_DIRECT_PUSH_MAIN.id, 'REF', ref)}`,
    );
    return {
      rule: RULES.NO_DIRECT_PUSH_MAIN,
      status: 'fail',
      durationMs: Date.now() - startedAt,
      reasonCodes: ['DIRECT_PUSH_PROTECTED_BRANCH'],
      findings: blockedRefs.map((ref, idx) => ({
        remoteRef: ref,
        safeRefLabel: safeLabels[idx],
        reasonCode: 'DIRECT_PUSH_PROTECTED_BRANCH',
        dedupeKey: dedupeKeys[idx],
      })),
      dedupeKeys,
      message: `Direct push to protected branch (${safeLabels.join(', ')}) is blocked. Use a PR or MR instead.`,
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

function getGitObjectType(cwd, sha) {
  const res = runGit(['cat-file', '-t', sha], { cwd });
  if (res.status !== 0) {
    return null;
  }
  return res.stdout.trim();
}

function isLocalCommit(cwd, sha) {
  const res = runGit(['cat-file', '-e', `${sha}^{commit}`], { cwd });
  return res.status === 0;
}

function parseTagTargetSha(tagContent) {
  const match = /^object ([0-9a-f]{40,64})$/m.exec(String(tagContent ?? ''));
  return match ? match[1] : null;
}

export function collectPushObjects(cwd, updates) {
  const seenCommits = new Set();
  const commits = [];
  const seenTags = new Set();
  const tags = [];
  const refNames = [];

  for (const update of updates) {
    if (!update.localSha || update.localSha === ZERO_SHA) {
      continue;
    }

    if (update.remoteRef) {
      refNames.push(update.remoteRef);
    }

    let currentSha = update.localSha;
    let commitTargetSha = null;
    const chainVisited = new Set();
    const MAX_TAG_DEPTH = 32;

    for (let depth = 0; depth <= MAX_TAG_DEPTH; depth += 1) {
      if (chainVisited.has(currentSha)) {
        throw new Error('UNSUPPORTED_PUSH_OBJECT');
      }
      chainVisited.add(currentSha);

      const objType = getGitObjectType(cwd, currentSha);
      if (objType === 'commit') {
        commitTargetSha = currentSha;
        break;
      }

      if (objType === 'tag') {
        if (depth === MAX_TAG_DEPTH) {
          throw new Error('UNSUPPORTED_PUSH_OBJECT');
        }
        if (!seenTags.has(currentSha)) {
          seenTags.add(currentSha);
          tags.push(currentSha);
        }
        const tagRes = runGit(['cat-file', '-p', currentSha], { cwd });
        if (tagRes.status !== 0) {
          throw new Error('UNSUPPORTED_PUSH_OBJECT');
        }
        const nextSha = parseTagTargetSha(tagRes.stdout);
        if (!nextSha) {
          throw new Error('UNSUPPORTED_PUSH_OBJECT');
        }
        currentSha = nextSha;
        continue;
      }

      throw new Error('UNSUPPORTED_PUSH_OBJECT');
    }

    if (!commitTargetSha) {
      throw new Error('UNSUPPORTED_PUSH_OBJECT');
    }

    // B2: Never narrow a first push (remoteSha === ZERO_SHA) using local remote-tracking refs.
    // Only use remoteSha..commitTargetSha when remoteSha is provided by the remote AND exists locally as a commit.
    const useRange =
      update.remoteSha &&
      update.remoteSha !== ZERO_SHA &&
      isLocalCommit(cwd, update.remoteSha);

    const revArgs = useRange
      ? ['rev-list', `${update.remoteSha}..${commitTargetSha}`]
      : ['rev-list', commitTargetSha];

    const res = runGit(revArgs, { cwd });
    if (res.status !== 0) {
      throw new Error('Failed to enumerate commits in push range.');
    }

    for (const line of res.stdout.split('\n')) {
      const sha = line.trim();
      if (sha && !seenCommits.has(sha)) {
        seenCommits.add(sha);
        commits.push(sha);
      }
    }
  }

  return { commits, tags, refNames };
}

export function collectPushCommits(cwd, _remoteName, updates) {
  return collectPushObjects(cwd, updates).commits;
}

export function exportPushRangeEntries(cwd, pushObjects, tempDir) {
  const { commits, tags, refNames } = Array.isArray(pushObjects)
    ? { commits: pushObjects, tags: [], refNames: [] }
    : pushObjects;

  const entries = [];

  // Scan pushed ref names (branch/tag names) against watchlist.
  for (const refName of refNames) {
    entries.push({
      targetKind: 'push-ref',
      targetLabel: refName,
      targetPath: refName,
      content: '',
    });
  }

  // B5: Export annotated tag objects (tagger metadata + annotation message).
  for (const tagSha of tags) {
    const tagRes = runGit(['cat-file', '-p', tagSha], { cwd });
    if (tagRes.status !== 0) {
      throw new Error('Failed to read annotated tag object.');
    }
    const shortSha = tagSha.slice(0, 8);
    safeWriteTempFile(tempDir, path.join('tags', tagSha, 'tag.txt'), tagRes.stdout);
    entries.push({
      targetKind: 'tag-object',
      targetLabel: `tag:${shortSha}`,
      commitShortSha: shortSha,
      content: tagRes.stdout,
    });
  }

  for (const sha of commits) {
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
      commitShortSha: shortSha,
      content: metaRes.stdout,
    });

    // B1: Use -m so merge commits (including evil merges introducing new files) are diffed against each parent.
    const treeRes = runGit(
      ['diff-tree', '--root', '-m', '-r', '--no-commit-id', '--name-status', '-z', sha],
      { cwd },
    );
    if (treeRes.status !== 0) {
      throw new Error('Failed to inspect commit file changes.');
    }

    const changes = parseNameStatusZ(treeRes.stdout);
    const seenPaths = new Set();
    for (const change of changes) {
      if (change.status === 'D' || seenPaths.has(change.path)) {
        continue;
      }
      seenPaths.add(change.path);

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
        targetPath: change.path,
        commitShortSha: shortSha,
        content: blobRes.stdout,
      });
    }
  }

  return entries;
}
