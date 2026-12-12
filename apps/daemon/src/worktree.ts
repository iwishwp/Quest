import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { FileContentResponse, FileTreeNode, WorktreeRef } from '@quest/protocol';

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.quest-data', '.next', 'target']);
const MAX_FILE_BYTES = 256 * 1024;

function slugify(input: string): string {
  const ascii = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return ascii || 'task';
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

export async function createTaskWorktree(opts: {
  taskId: string;
  code: string;
  title: string;
  repoPath: string;
  branch?: string;
  baseRef?: string;
  worktreesRoot?: string;
}): Promise<{ worktree: WorktreeRef; setupRan: boolean }> {
  const repoRoot = (await runGit(opts.repoPath, ['rev-parse', '--show-toplevel'])).trim();
  const repoName = path.basename(repoRoot);
  const worktreesRoot = opts.worktreesRoot ?? path.join(os.homedir(), '.quest', 'worktrees');
  const wtPath = path.join(worktreesRoot, repoName, opts.taskId);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });

  const cleanCode = opts.code.replace(/[^a-zA-Z0-9]/g, '');
  const branch = opts.branch?.trim() || `quest/${cleanCode || opts.taskId}-${slugify(opts.title)}`;

  // Check if branch already exists locally
  let branchExists = false;
  try {
    await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  if (branchExists) {
    await runGit(repoRoot, ['worktree', 'add', wtPath, branch]);
  } else {
    const args = ['worktree', 'add', '-b', branch, wtPath];
    if (opts.baseRef) args.push(opts.baseRef);
    await runGit(repoRoot, args);
  }

  let setupRan = false;
  const setupScript = path.join(wtPath, '.quest', 'setup.sh');
  if (fs.existsSync(setupScript)) {
    await execFileAsync('bash', [setupScript], { cwd: wtPath, timeout: 120_000 });
    setupRan = true;
  }

  return {
    worktree: {
      path: wtPath,
      branch,
      repoPath: repoRoot,
      archived: false,
    },
    setupRan,
  };
}

export async function archiveTaskWorktree(worktree: WorktreeRef): Promise<WorktreeRef> {
  if (!worktree.archived && fs.existsSync(worktree.path)) {
    await runGit(worktree.repoPath, ['worktree', 'remove', '--force', worktree.path]);
  }
  return { ...worktree, archived: true };
}

async function getGitStatusMap(rootDir: string): Promise<Map<string, 'M' | 'A' | 'D' | '?'>> {
  const map = new Map<string, 'M' | 'A' | 'D' | '?'>();
  try {
    const out = await runGit(rootDir, ['status', '--porcelain']);
    for (const line of out.split('\n')) {
      if (line.length < 4) continue;
      const code = line.slice(0, 2);
      const file = line.slice(3).trim().replace(/^"|"$/g, '');
      if (code === '??') map.set(file, '?');
      else if (code.includes('A')) map.set(file, 'A');
      else if (code.includes('D')) map.set(file, 'D');
      else if (code.includes('M') || code.includes('R')) map.set(file, 'M');
    }
  } catch {
    // Not a git repository; return empty status map
  }
  return map;
}

export async function listWorkspaceFiles(rootDir: string, maxDepth = 4): Promise<FileTreeNode[]> {
  if (!fs.existsSync(rootDir)) return [];
  const statusMap = await getGitStatusMap(rootDir);

  const walk = (dir: string, relBase: string, depth: number): FileTreeNode[] => {
    if (depth > maxDepth) return [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }

    const dirs: FileTreeNode[] = [];
    const files: FileTreeNode[] = [];

    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        dirs.push({
          name: entry.name,
          path: relPath,
          kind: 'dir',
          children: walk(fullPath, relPath, depth + 1),
        });
      } else if (entry.isFile()) {
        files.push({
          name: entry.name,
          path: relPath,
          kind: 'file',
          gitStatus: statusMap.get(relPath),
        });
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));
    return [...dirs, ...files];
  };

  return walk(rootDir, '', 0);
}

export async function readWorkspaceFile(rootDir: string, relPath: string): Promise<FileContentResponse> {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new Error('path_outside_workspace');
  }

  const stat = fs.statSync(resolvedTarget);
  if (!stat.isFile()) {
    throw new Error('not_a_file');
  }

  const buf = fs.readFileSync(resolvedTarget);
  const content =
    buf.length > MAX_FILE_BYTES
      ? buf.subarray(0, MAX_FILE_BYTES).toString('utf8') + '\n\n... (file truncated at 256 KiB)'
      : buf.toString('utf8');

  let diff: string | undefined;
  try {
    const d = await runGit(resolvedRoot, ['diff', '--', relPath]);
    if (d.trim()) diff = d;
  } catch {
    // Ignore non-git repos
  }

  const ext = path.extname(relPath).toLowerCase();
  return {
    path: relPath,
    content,
    isMarkdown: ext === '.md' || ext === '.mdx',
    diff,
  };
}

export async function getWorkspaceDiff(rootDir: string): Promise<string> {
  try {
    const out = await runGit(rootDir, ['diff']);
    if (out.length > MAX_FILE_BYTES) {
      return out.slice(0, MAX_FILE_BYTES) + '\n\n... (diff truncated at 256 KiB)';
    }
    return out;
  } catch {
    return '';
  }
}
