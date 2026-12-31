import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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

export type WorktreeErrorCode =
  | 'worktree_git_failed'
  | 'worktree_setup_failed'
  | 'worktree_setup_timeout'
  | 'worktree_setup_script_requires_human'
  | 'worktree_path_conflict'
  | 'worktree_branch_conflict'
  | 'worktree_invalid_ref'
  | 'worktree_dirty_requires_human'
  | 'worktree_archive_unverified_state'
  | 'worktree_archive_failed';

export class WorktreeError extends Error {
  constructor(
    readonly code: WorktreeErrorCode,
    readonly publicMessage: string,
  ) {
    super(`${code}: ${publicMessage}`);
    this.name = 'WorktreeError';
  }
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

function canonicalizeExistingPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let real = resolved;
  try {
    real = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    real = resolved;
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

async function isRegisteredWorktree(repoRoot: string, wtPath: string): Promise<boolean> {
  // Never treat a symlink leaf or non-directory at wtPath as a reusable worktree,
  // even if the symlink points to another registered worktree.
  let wtStat: fs.Stats;
  try {
    wtStat = fs.lstatSync(wtPath);
  } catch {
    return false;
  }
  if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) {
    return false;
  }

  try {
    const out = await runGit(repoRoot, ['worktree', 'list', '--porcelain']);
    const repoKey = canonicalizeExistingPath(repoRoot);
    const targetKey = canonicalizeExistingPath(wtPath);
    if (targetKey === repoKey) return false;
    for (const line of out.split(/\r?\n/)) {
      if (!line.startsWith('worktree ')) continue;
      const listed = line.slice('worktree '.length).trim();
      if (!listed) continue;
      const listedKey = canonicalizeExistingPath(listed);
      if (listedKey === targetKey) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function validateGitRefInput(value: string, kind: 'branch' | 'baseRef'): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('-') || /[\s\0\r\n]/.test(trimmed)) {
    throw new WorktreeError(
      'worktree_invalid_ref',
      `无效的 Git ${kind === 'branch' ? '分支名' : '基准引用'}，不能以连字符开头或包含空白字符。`,
    );
  }
  if (
    kind === 'branch' &&
    (trimmed.includes('..') ||
      trimmed.includes('@{') ||
      trimmed.includes('\\') ||
      trimmed.startsWith('/') ||
      trimmed.endsWith('/'))
  ) {
    throw new WorktreeError(
      'worktree_invalid_ref',
      '无效的 Git 分支名格式，请检查后重试。',
    );
  }
  return trimmed;
}

export function hasSetupScriptInDir(dirPath: string): boolean {
  try {
    return fs.existsSync(path.join(dirPath, '.quest', 'setup.sh'));
  } catch {
    return false;
  }
}

async function hasSetupScriptInGitRef(repoRoot: string, ref: string): Promise<boolean> {
  try {
    await runGit(repoRoot, ['cat-file', '-e', `${ref}:.quest/setup.sh`]);
    return true;
  } catch {
    return false;
  }
}

const SENSITIVE_PATH_PATTERN =
  /(^|[/\\])(\.env(\..+)?|\.(npmrc|netrc|pypirc)|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*(secret|token|passwd|password|credential|private[_-]?key).*|[^/\\]+\.(pem|key|p12|pfx))$/i;

function sanitizeDirtyPathForDisplay(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/');
  if (SENSITIVE_PATH_PATTERN.test(normalized)) {
    return '[REDACTED_SENSITIVE_PATH]';
  }
  return relPath;
}

export async function resolveGitRepoRoot(repoPath: string): Promise<string | undefined> {
  try {
    const out = (await runGit(repoPath, ['rev-parse', '--show-toplevel'])).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

export async function inspectGitWorktreeBase(repoPath: string): Promise<{
  repoRoot: string;
  baseRef: string;
  baseCommit: string;
}> {
  let repoRoot: string;
  try {
    repoRoot = (await runGit(repoPath, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    throw new WorktreeError(
      'worktree_git_failed',
      '无法识别有效的 Git 仓库根目录，请确认项目目录后重试。',
    );
  }
  let baseCommit: string;
  try {
    baseCommit = (await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'])).trim();
  } catch {
    throw new WorktreeError(
      'worktree_git_failed',
      '当前 Git 仓库尚无可用提交（HEAD 无效），无法创建独立 Worktree，请先提交初始版本或改选共享项目原目录。',
    );
  }
  let baseRef = 'HEAD';
  try {
    const sym = (await runGit(repoRoot, ['symbolic-ref', '-q', 'HEAD'])).trim();
    if (sym) baseRef = sym;
  } catch {
    // Detached HEAD keeps 'HEAD'
  }
  return { repoRoot, baseRef, baseCommit };
}

export async function resolveWorktreeCreateTarget(opts: {
  taskId: string;
  code: string;
  title: string;
  repoPath: string;
  branch?: string;
  baseRef?: string;
  worktreesRoot?: string;
}): Promise<{
  repoRoot: string;
  wtPath: string;
  branch: string;
  baseRef?: string;
}> {
  const normalizedBranch = opts.branch ? validateGitRefInput(opts.branch, 'branch') : '';
  const normalizedBaseRef = opts.baseRef ? validateGitRefInput(opts.baseRef, 'baseRef') : '';

  let repoRoot: string;
  try {
    repoRoot = (await runGit(opts.repoPath, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    throw new WorktreeError(
      'worktree_git_failed',
      '无法识别有效的 Git 仓库根目录，请确认项目目录后重试。',
    );
  }
  const repoName = path.basename(repoRoot);
  const worktreesRoot = opts.worktreesRoot ?? path.join(os.homedir(), '.quest', 'worktrees');
  const wtPath = path.join(worktreesRoot, repoName, opts.taskId);
  const cleanCode = opts.code.replace(/[^a-zA-Z0-9]/g, '');
  const branch = normalizedBranch || `quest/${cleanCode || opts.taskId}-${slugify(opts.title)}`;

  return {
    repoRoot,
    wtPath,
    branch,
    ...(normalizedBaseRef ? { baseRef: normalizedBaseRef } : {}),
  };
}

export async function inspectWorktreeDirtyState(wtPath: string): Promise<{
  verified: boolean;
  dirty: boolean;
  files: string[];
  ignoredCount: number;
}> {
  if (!fs.existsSync(wtPath)) {
    return { verified: true, dirty: false, files: [], ignoredCount: 0 };
  }
  try {
    const out = await runGit(wtPath, [
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignored=matching',
    ]);
    const files: string[] = [];
    let ignoredCount = 0;
    const tokens = out.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const relPath = entry.slice(3);
      if (xy.includes('R') || xy.includes('C')) {
        // Rename/copy records carry a second NUL-terminated original path token.
        i += 1;
      }
      if (xy === '!!') {
        ignoredCount += 1;
      } else if (relPath) {
        files.push(sanitizeDirtyPathForDisplay(relPath));
      }
    }
    return {
      verified: true,
      dirty: files.length > 0 || ignoredCount > 0,
      files,
      ignoredCount,
    };
  } catch {
    return { verified: false, dirty: true, files: [], ignoredCount: 0 };
  }
}

export async function assertSafeAgentWorktreeArchive(worktree: WorktreeRef): Promise<void> {
  if (worktree.archived || !fs.existsSync(worktree.path)) {
    return;
  }
  const registered = await isRegisteredWorktree(worktree.repoPath, worktree.path);
  if (!registered) {
    throw new WorktreeError(
      'worktree_archive_unverified_state',
      'Worktree 目录不是已注册的受管 Git Worktree，Agent 归档已拒绝；请由人类核查目录状态后处理。',
    );
  }
  const state = await inspectWorktreeDirtyState(worktree.path);
  if (!state.verified) {
    throw new WorktreeError(
      'worktree_archive_unverified_state',
      '无法核实 Worktree 是否存在未提交或被忽略的文件，Agent 归档已拒绝；请由人类核查 Git 状态后处理。',
    );
  }
  if (state.dirty) {
    const parts: string[] = [];
    if (state.files.length > 0) parts.push(`${state.files.length} 个未提交/未跟踪项`);
    if (state.ignoredCount > 0) parts.push(`${state.ignoredCount} 个被忽略文件或目录`);
    throw new WorktreeError(
      'worktree_dirty_requires_human',
      `Worktree 存在本地未提交或被忽略内容（${parts.join('、')}），Agent 归档已拒绝以防丢失文件；请先提交或清理后重试，或由人类通过人类入口确认归档。`,
    );
  }
}

export interface WorktreeRuntimeState {
  registered: boolean;
  repoRoot?: string;
  wtPath?: string;
  branch?: string;
  headCommit?: string;
}

export async function inspectWorktreeRuntimeState(opts: {
  repoRoot: string;
  wtPath: string;
}): Promise<WorktreeRuntimeState> {
  let wtStat: fs.Stats;
  try {
    wtStat = fs.lstatSync(opts.wtPath);
  } catch {
    return { registered: false };
  }
  if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) {
    return { registered: false };
  }
  const registered = await isRegisteredWorktree(opts.repoRoot, opts.wtPath);
  if (!registered) {
    return { registered: false };
  }
  try {
    const [wtTop, wtCommon, repoCommon, symRef, headCommit] = await Promise.all([
      runGit(opts.wtPath, ['rev-parse', '--show-toplevel']).then((s) => s.trim()),
      runGit(opts.wtPath, ['rev-parse', '--git-common-dir']).then((s) => s.trim()),
      runGit(opts.repoRoot, ['rev-parse', '--git-common-dir']).then((s) => s.trim()),
      runGit(opts.wtPath, ['symbolic-ref', '-q', 'HEAD']).then((s) => s.trim()).catch(() => ''),
      runGit(opts.wtPath, ['rev-parse', '--verify', 'HEAD']).then((s) => s.trim()),
    ]);
    const wtCommonAbs = path.resolve(opts.wtPath, wtCommon);
    const repoCommonAbs = path.resolve(opts.repoRoot, repoCommon);
    if (canonicalizeExistingPath(wtCommonAbs) !== canonicalizeExistingPath(repoCommonAbs)) {
      return { registered: false };
    }
    if (canonicalizeExistingPath(wtTop) !== canonicalizeExistingPath(opts.wtPath)) {
      return { registered: false };
    }
    const branch = symRef.startsWith('refs/heads/') ? symRef.slice('refs/heads/'.length) : undefined;
    return {
      registered: true,
      repoRoot: opts.repoRoot,
      wtPath: wtTop,
      branch,
      headCommit,
    };
  } catch {
    return { registered: false };
  }
}

export async function createTaskWorktree(opts: {
  taskId: string;
  code: string;
  title: string;
  repoPath: string;
  branch?: string;
  baseRef?: string;
  worktreesRoot?: string;
  setupScriptPolicy?: 'run' | 'reject';
  createPolicy?: 'reuse' | 'strict_new';
}): Promise<{ worktree: WorktreeRef; setupRan: boolean }> {
  const setupScriptPolicy = opts.setupScriptPolicy ?? 'run';
  const createPolicy = opts.createPolicy ?? 'reuse';
  const normalizedBranch = opts.branch ? validateGitRefInput(opts.branch, 'branch') : '';
  const normalizedBaseRef = opts.baseRef ? validateGitRefInput(opts.baseRef, 'baseRef') : '';

  let repoRoot: string;
  try {
    repoRoot = (await runGit(opts.repoPath, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    throw new WorktreeError(
      'worktree_git_failed',
      '无法识别有效的 Git 仓库根目录，请确认项目目录后重试。',
    );
  }
  const repoName = path.basename(repoRoot);
  const worktreesRoot = opts.worktreesRoot ?? path.join(os.homedir(), '.quest', 'worktrees');
  const wtPath = path.join(worktreesRoot, repoName, opts.taskId);

  const cleanCode = opts.code.replace(/[^a-zA-Z0-9]/g, '');
  const branch = normalizedBranch || `quest/${cleanCode || opts.taskId}-${slugify(opts.title)}`;

  let targetExists = false;
  try {
    fs.lstatSync(wtPath);
    targetExists = true;
  } catch {
    targetExists = false;
  }

  let branchExists = false;
  try {
    await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  if (createPolicy === 'strict_new') {
    if (targetExists) {
      throw new WorktreeError(
        'worktree_path_conflict',
        'Worktree 目标路径已被占用，已保留原有文件与目录，未创建独立 Worktree。',
      );
    }
    if (branchExists) {
      throw new WorktreeError(
        'worktree_branch_conflict',
        '目标 Git 分支已存在，已保留原有分支，未创建独立 Worktree。',
      );
    }
  }

  fs.mkdirSync(path.dirname(wtPath), { recursive: true });

  if (setupScriptPolicy === 'reject') {
    const refToCheck = branchExists ? branch : normalizedBaseRef || 'HEAD';
    const hasScript =
      hasSetupScriptInDir(repoRoot) ||
      (targetExists && hasSetupScriptInDir(wtPath)) ||
      (await hasSetupScriptInGitRef(repoRoot, refToCheck));
    if (hasScript) {
      throw new WorktreeError(
        'worktree_setup_script_requires_human',
        '仓库包含初始化脚本（.quest/setup.sh），Agent 入口不会自动执行未经审批的脚本；请由人类核查脚本后通过人类入口创建 Worktree。',
      );
    }
  }

  if (targetExists) {
    const registered = await isRegisteredWorktree(repoRoot, wtPath);
    if (!registered) {
      throw new WorktreeError(
        'worktree_path_conflict',
        'Worktree 目标路径已存在非受管文件或目录，已保留原文件，请清理冲突后重试。',
      );
    }
    // Already registered as a valid Git worktree for this repo (e.g. retrying after setup.sh failure):
    // reuse it without deleting any existing files!
  } else {
    try {
      if (branchExists) {
        await runGit(repoRoot, ['worktree', 'add', wtPath, branch]);
      } else {
        const args = ['worktree', 'add', '-b', branch, wtPath];
        if (normalizedBaseRef) args.push(normalizedBaseRef);
        await runGit(repoRoot, args);
      }
    } catch {
      throw new WorktreeError(
        'worktree_git_failed',
        '创建 Git Worktree 失败，请检查分支状态与仓库权限后重试。',
      );
    }
  }

  let setupRan = false;
  const setupScript = path.join(wtPath, '.quest', 'setup.sh');
  if (fs.existsSync(setupScript)) {
    if (setupScriptPolicy === 'reject') {
      throw new WorktreeError(
        'worktree_setup_script_requires_human',
        '仓库包含初始化脚本（.quest/setup.sh），Agent 入口不会自动执行未经审批的脚本；请由人类核查脚本后通过人类入口创建 Worktree。',
      );
    }
    try {
      await execFileAsync('bash', [setupScript], { cwd: wtPath, timeout: 120_000 });
      setupRan = true;
    } catch (err) {
      const e = err as { killed?: boolean; signal?: string };
      if (e?.killed || e?.signal === 'SIGTERM') {
        throw new WorktreeError(
          'worktree_setup_timeout',
          'Worktree 初始化脚本（.quest/setup.sh）执行超时，请检查脚本后重试。',
        );
      }
      throw new WorktreeError(
        'worktree_setup_failed',
        'Worktree 初始化脚本（.quest/setup.sh）执行失败，请排查脚本后重试。',
      );
    }
  }

  return {
    worktree: {
      instanceId: `wt-${randomUUID().slice(0, 12)}`,
      path: wtPath,
      branch,
      repoPath: repoRoot,
      archived: false,
    },
    setupRan,
  };
}

export async function archiveTaskWorktree(
  worktree: WorktreeRef,
  opts?: { force?: boolean },
): Promise<WorktreeRef> {
  const force = opts?.force ?? true;
  if (!worktree.archived && fs.existsSync(worktree.path)) {
    if (!force) {
      await assertSafeAgentWorktreeArchive(worktree);
    }
    try {
      const args = force
        ? ['worktree', 'remove', '--force', worktree.path]
        : ['worktree', 'remove', worktree.path];
      await runGit(worktree.repoPath, args);
    } catch {
      throw new WorktreeError(
        'worktree_archive_failed',
        '归档清理 Worktree 失败，请检查目录占用或 Git 状态后重试。',
      );
    }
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
