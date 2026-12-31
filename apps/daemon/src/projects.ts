import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectGitHubMergePolicy } from '@quest/protocol';
import { OperationError } from './operations/engine.js';
import { buildSanitizedRuntimeEnv } from './runtime/env.js';

const execFileAsync = promisify(execFile);

const SCP_SSH_PATTERN = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/;
const DEFAULT_CLONE_TIMEOUT_MS = 120_000;
const GIT_DETECT_TIMEOUT_MS = 5_000;

export interface GitRepoInspection {
  isGitRepo: boolean;
  remoteUrl?: string;
}

export interface InspectedProjectDirectory {
  rootPath: string;
  canonicalKey: string;
  defaultName: string;
  isGitRepo: boolean;
  remoteUrl?: string;
}

export function parseGitHubRepositoryFromRemote(remoteUrl?: string): string | undefined {
  const trimmed = typeof remoteUrl === 'string' ? remoteUrl.trim() : '';
  if (!trimmed) return undefined;
  const normalized = trimmed.replace(/\/+$/, '').replace(/\.git$/i, '');
  const match =
    /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)$/i.exec(normalized) ??
    /^ssh:\/\/git@github\.com\/([\w.-]+\/[\w.-]+)$/i.exec(normalized) ??
    /^git@github\.com:([\w.-]+\/[\w.-]+)$/i.exec(normalized);
  if (!match) return undefined;
  const parts = match[1].split('/');
  if (parts.length !== 2 || parts.some((p) => /^\.+$/.test(p))) return undefined;
  return `${parts[0]}/${parts[1]}`;
}

export function isGitHubRemoteUrl(remoteUrl?: string): boolean {
  return Boolean(parseGitHubRepositoryFromRemote(remoteUrl));
}

export function isQuestSelfRepository(remoteUrl?: string): boolean {
  return parseGitHubRepositoryFromRemote(remoteUrl)?.toLowerCase() === 'iwishwp/quest';
}

export function normalizeProjectGitHubMergePolicy(
  raw: unknown,
  opts: {
    isGitRepo: boolean;
    remoteUrl?: string;
    hasProfile: (profileId: string) => boolean;
  },
): ProjectGitHubMergePolicy {
  if (!opts.isGitRepo || !isGitHubRemoteUrl(opts.remoteUrl)) {
    throw new OperationError(
      400,
      'github_project_required',
      '仅支持为已绑定 github.com 远端的 Git 项目配置 GitHub 合入身份策略。',
    );
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OperationError(
      400,
      'invalid_merge_policy',
      '请提供有效的 GitHub 合入身份策略（本人合入或指定智能体合入）。',
    );
  }
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((k) => k !== 'mode' && k !== 'executorProfileId')) {
    throw new OperationError(400, 'invalid_merge_policy', 'GitHub 合入身份策略包含不支持的字段。');
  }
  const mode = record.mode;
  if (mode !== 'human' && mode !== 'agent_profile') {
    throw new OperationError(
      400,
      'invalid_merge_policy',
      '合入身份模式仅支持 human（本人合入）或 agent_profile（指定智能体合入）。',
    );
  }
  if (mode === 'human') {
    if (record.executorProfileId !== undefined && record.executorProfileId !== '') {
      throw new OperationError(
        400,
        'invalid_merge_policy',
        '选择本人合入模式时不得同时指定合入智能体。',
      );
    }
    return { mode: 'human' };
  }
  const executorProfileId =
    typeof record.executorProfileId === 'string' ? record.executorProfileId.trim() : '';
  if (!executorProfileId) {
    throw new OperationError(
      400,
      'invalid_merge_policy',
      '选择指定智能体合入模式时必须明确选择目标智能体身份。',
    );
  }
  if (!opts.hasProfile(executorProfileId)) {
    throw new OperationError(
      400,
      'executor_profile_not_found',
      `指定的合入智能体身份不存在：${executorProfileId}`,
    );
  }
  return { mode: 'agent_profile', executorProfileId };
}

export function resolveDefaultProjectGitHubMergePolicy(
  remoteUrl: string | undefined,
  opts: {
    isGitRepo: boolean;
    isolatedHumanMergeReady: boolean;
  },
): ProjectGitHubMergePolicy | undefined {
  if (!opts.isGitRepo || !opts.isolatedHumanMergeReady) return undefined;
  if (!isQuestSelfRepository(remoteUrl)) return undefined;
  return { mode: 'human' };
}

export function normalizeProjectPath(rawPath: string): string {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) {
    throw new OperationError(400, 'invalid_path', '目录路径不能为空。');
  }
  if (trimmed.includes('\0')) {
    throw new OperationError(400, 'invalid_path', '目录路径包含非法字符。');
  }
  let expanded = trimmed;
  if (expanded === '~') {
    expanded = os.homedir();
  } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = path.join(os.homedir(), expanded.slice(2));
  }
  return path.resolve(expanded);
}

export function canonicalPathKey(resolvedPath: string): string {
  const abs = path.resolve(resolvedPath);
  const realpath = fs.realpathSync.native ? fs.realpathSync.native : fs.realpathSync;
  let current = abs;
  const missingTail: string[] = [];
  let target = abs;
  while (true) {
    try {
      const real = realpath(current);
      target = missingTail.length > 0 ? path.join(real, ...missingTail.reverse()) : real;
      break;
    } catch {
      // Path (or multiple intermediate dirs, e.g. under macOS /var -> /private/var)
      // may not exist yet; walk up to the nearest existing ancestor and rejoin the tail.
      const parent = path.dirname(current);
      if (!parent || parent === current) {
        target = abs;
        break;
      }
      missingTail.push(path.basename(current));
      current = parent;
    }
  }
  return process.platform === 'win32' ? target.toLowerCase() : target;
}

export function defaultProjectNameFromPath(resolvedPath: string): string {
  const base = path.basename(resolvedPath).replace(/\.git$/i, '').trim();
  return base || resolvedPath;
}

export function normalizeProjectName(rawName: string | undefined, fallbackPath?: string): string {
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
  if (trimmed) {
    if (trimmed.length > 120) {
      throw new OperationError(400, 'invalid_project_name', '项目名称不能超过 120 个字符。');
    }
    return trimmed;
  }
  if (fallbackPath) {
    return defaultProjectNameFromPath(fallbackPath);
  }
  throw new OperationError(400, 'invalid_project_name', '项目名称不能为空。');
}

export function sanitizeGitUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed) || /^ssh:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        parsed.username = '';
        parsed.password = '';
      } else if (parsed.protocol === 'ssh:') {
        parsed.password = '';
      }
      return parsed.toString();
    } catch {
      return trimmed.replace(/(https?:\/\/|ssh:\/\/)[^@\s/]+@/gi, '$1[REDACTED]@');
    }
  }
  return trimmed;
}

export function validateCloneUrl(rawUrl: string): { normalizedUrl: string; sanitizedUrl: string } {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new OperationError(400, 'invalid_git_url', 'Git 仓库地址不能为空。');
  }
  if (/[\s\0\r\n]/.test(trimmed) || trimmed.startsWith('-')) {
    throw new OperationError(
      400,
      'invalid_git_url',
      'Git 仓库地址格式无效，不能包含空白字符或以连字符开头。',
    );
  }

  if (/^https:\/\//i.test(trimmed) || /^ssh:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new OperationError(
        400,
        'invalid_git_url',
        'Git 仓库地址无法解析，请提供标准 HTTPS 或 SSH 地址。',
      );
    }
    if (!parsed.hostname || (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:')) {
      throw new OperationError(
        400,
        'invalid_git_url',
        '仅支持标准 HTTPS 或 SSH Git 地址（如 https://...、ssh://... 或 git@host:org/repo.git）。',
      );
    }
    return {
      normalizedUrl: trimmed,
      sanitizedUrl: sanitizeGitUrl(trimmed),
    };
  }

  if (SCP_SSH_PATTERN.test(trimmed)) {
    const colonIdx = trimmed.indexOf(':');
    const repoPart = trimmed.slice(colonIdx + 1);
    if (!repoPart || repoPart.startsWith('-')) {
      throw new OperationError(400, 'invalid_git_url', 'SSH Git 地址缺少仓库路径。');
    }
    return {
      normalizedUrl: trimmed,
      sanitizedUrl: trimmed,
    };
  }

  throw new OperationError(
    400,
    'invalid_git_url',
    '仅支持标准 HTTPS 或 SSH Git 地址（如 https://github.com/org/repo.git 或 git@github.com:org/repo.git）。',
  );
}

export function scrubGitOutput(raw: string, extraSecrets: string[] = []): string {
  let out = raw;
  for (const s of extraSecrets) {
    if (s && s.length >= 4) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  out = out.replace(/(https?:\/\/|ssh:\/\/)[^@\s/]+@/gi, '$1[REDACTED]@');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\b(?:glpat|ghp|gho|ghs|sk)-[A-Za-z0-9_-]{6,}\b/gi, '[REDACTED]');
  return out.trim();
}

export async function detectGitRepository(rootPath: string): Promise<GitRepoInspection> {
  const env = buildSanitizedRuntimeEnv({ GIT_TERMINAL_PROMPT: '0' });
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: rootPath,
      env,
      timeout: GIT_DETECT_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    });
    if (stdout.trim() !== 'true') {
      return { isGitRepo: false };
    }
    let remoteUrl: string | undefined;
    try {
      const remoteRes = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
        cwd: rootPath,
        env,
        timeout: GIT_DETECT_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
      });
      const sanitized = sanitizeGitUrl(remoteRes.stdout);
      if (sanitized) remoteUrl = sanitized;
    } catch {
      // Git repo without origin remote is still a valid Git repo
    }
    return {
      isGitRepo: true,
      ...(remoteUrl ? { remoteUrl } : {}),
    };
  } catch {
    return { isGitRepo: false };
  }
}

export async function inspectBindDirectory(rawPath: string): Promise<InspectedProjectDirectory> {
  const rootPath = normalizeProjectPath(rawPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(rootPath);
  } catch {
    throw new OperationError(400, 'directory_not_found', `目录不存在：${rootPath}`);
  }
  if (!stat.isDirectory()) {
    throw new OperationError(400, 'not_a_directory', `所选路径不是目录：${rootPath}`);
  }
  try {
    fs.accessSync(rootPath, fs.constants.R_OK);
  } catch {
    throw new OperationError(403, 'directory_not_readable', `无法读取目录：${rootPath}`);
  }

  const gitInfo = await detectGitRepository(rootPath);
  return {
    rootPath,
    canonicalKey: canonicalPathKey(rootPath),
    defaultName: defaultProjectNameFromPath(rootPath),
    isGitRepo: gitInfo.isGitRepo,
    ...(gitInfo.remoteUrl ? { remoteUrl: gitInfo.remoteUrl } : {}),
  };
}

const activeCloneTargets = new Set<string>();

function cleanupOwnedStagingDir(stagingParent: string): void {
  try {
    if (fs.existsSync(stagingParent)) {
      fs.rmSync(stagingParent, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup of our own unique staging directory only
  }
}

function assertTargetAvailableForClone(targetPath: string): { existsAsEmptyDir: boolean } {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { existsAsEmptyDir: false };
    }
    throw new OperationError(
      409,
      'target_path_conflict',
      `无法访问目标路径（${targetPath}），已保留原文件，请检查权限或更换保存位置后重试。`,
    );
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new OperationError(
      409,
      'target_path_conflict',
      `目标路径已存在同名文件或符号链接（${targetPath}），已保留原文件，请更换保存位置后重试。`,
    );
  }
  const existingEntries = fs.readdirSync(targetPath);
  if (existingEntries.length > 0) {
    throw new OperationError(
      409,
      'target_path_not_empty',
      `目标目录非空（${targetPath}），为保护已有文件已中止克隆，请更换空目录或新路径后重试。`,
    );
  }
  return { existsAsEmptyDir: true };
}

function publishStagedClone(stagingRepoDir: string, targetPath: string): void {
  const { existsAsEmptyDir } = assertTargetAvailableForClone(targetPath);
  try {
    if (existsAsEmptyDir && process.platform === 'win32') {
      // On Windows, rmdirSync atomically refuses non-empty directories (ENOTEMPTY),
      // ensuring any concurrent external file written to targetPath is never removed.
      fs.rmdirSync(targetPath);
    }
    // On POSIX, rename(2) onto an existing empty directory succeeds atomically ONLY if
    // the directory is still empty at syscall time, and fails with ENOTEMPTY/EEXIST/ENOTDIR
    // if any external file was written in the meantime.
    fs.renameSync(stagingRepoDir, targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOTEMPTY') {
      throw new OperationError(
        409,
        'target_path_not_empty',
        `克隆期间目标目录（${targetPath}）写入了外部文件，已保留外部文件并中止绑定，请更换保存位置后重试。`,
      );
    }
    throw new OperationError(
      409,
      'target_path_conflict',
      `克隆期间目标路径（${targetPath}）发生冲突，已保留外部文件，请更换保存位置后重试。`,
    );
  }
}

function classifyGitCloneError(
  err: unknown,
  sanitizedUrl: string,
  extraSecrets: string[],
): OperationError {
  const e = err as {
    code?: string | number;
    killed?: boolean;
    signal?: string;
    stderr?: string;
    stdout?: string;
    message?: string;
  };
  const combined = scrubGitOutput(
    [e?.stderr ?? '', e?.stdout ?? '', e?.message ?? ''].filter(Boolean).join('\n'),
    extraSecrets,
  );
  const lower = combined.toLowerCase();

  if (e?.killed || e?.signal === 'SIGTERM' || lower.includes('timed out')) {
    return new OperationError(
      504,
      'git_clone_timeout',
      `克隆仓库超时（${sanitizedUrl}），原文件未受影响，请检查网络或重试。`,
    );
  }

  if (
    lower.includes('authentication failed') ||
    lower.includes('could not read username') ||
    lower.includes('terminal prompts disabled') ||
    lower.includes('permission denied') ||
    lower.includes('publickey') ||
    lower.includes('access denied') ||
    lower.includes('returned error: 401') ||
    lower.includes('returned error: 403') ||
    lower.includes('host key verification failed')
  ) {
    return new OperationError(
      422,
      'git_auth_failed',
      `Git 认证失败，请检查本机已授权的 Git 凭据或 SSH 密钥配置后重试（${sanitizedUrl}）。`,
    );
  }

  if (lower.includes('enoent') && lower.includes('git')) {
    return new OperationError(
      500,
      'git_not_available',
      '本机未检测到可用的 git 命令，请先安装 Git 后重试。',
    );
  }

  const firstDetail = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const suffix = firstDetail ? `：${firstDetail.slice(0, 180)}` : '';
  return new OperationError(
    502,
    'git_clone_failed',
    `Git 克隆失败，原文件未受影响，请检查地址与权限后重试${suffix}`,
  );
}

export type GitCommandRunner = (
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

const defaultGitRunner: GitCommandRunner = (args, options) =>
  execFileAsync('git', args, options);

export async function cloneGitRepository(opts: {
  remoteUrl: string;
  targetPath: string;
  timeoutMs?: number;
  gitRunner?: GitCommandRunner;
}): Promise<InspectedProjectDirectory> {
  const { normalizedUrl, sanitizedUrl } = validateCloneUrl(opts.remoteUrl);
  const targetPath = normalizeProjectPath(opts.targetPath);

  const parentDir = path.dirname(targetPath);
  let parentStat: fs.Stats;
  try {
    parentStat = fs.statSync(parentDir);
  } catch {
    throw new OperationError(
      400,
      'parent_directory_not_found',
      `保存位置的上级目录不存在：${parentDir}`,
    );
  }
  if (!parentStat.isDirectory()) {
    throw new OperationError(
      400,
      'parent_not_a_directory',
      `保存位置的上级路径不是目录：${parentDir}`,
    );
  }

  const lockKey = canonicalPathKey(targetPath);
  if (activeCloneTargets.has(lockKey)) {
    throw new OperationError(
      409,
      'target_path_busy',
      `目标路径（${targetPath}）正在执行另一个克隆任务，已保护现有操作，请稍候或更换保存位置。`,
    );
  }

  // Pre-check target before creating staging dir or running git
  assertTargetAvailableForClone(targetPath);

  activeCloneTargets.add(lockKey);
  let stagingParent: string | null = null;

  try {
    // Always clone into a unique sibling staging directory owned exclusively by this request.
    // Cleanup ONLY ever removes stagingParent, so targetPath and any external files are never touched.
    stagingParent = fs.mkdtempSync(path.join(parentDir, '.quest-clone-'));
    const stagingRepoDir = path.join(stagingParent, 'repo');

    const env = buildSanitizedRuntimeEnv({ GIT_TERMINAL_PROMPT: '0' });
    const extraSecrets: string[] = [];
    if (normalizedUrl !== sanitizedUrl) {
      extraSecrets.push(normalizedUrl);
    }

    const runGit = opts.gitRunner ?? defaultGitRunner;
    try {
      await runGit(['clone', '--', normalizedUrl, stagingRepoDir], {
        cwd: stagingParent,
        env,
        timeout: opts.timeoutMs ?? DEFAULT_CLONE_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (err) {
      throw classifyGitCloneError(err, sanitizedUrl, extraSecrets);
    }

    const gitInfo = await detectGitRepository(stagingRepoDir);
    if (!gitInfo.isGitRepo) {
      throw new OperationError(
        502,
        'git_clone_failed',
        '克隆完成后未检测到有效的 Git 仓库，已清理临时目录，请重试。',
      );
    }

    // Re-verify targetPath and atomically publish staged repo into targetPath
    publishStagedClone(stagingRepoDir, targetPath);

    return {
      rootPath: targetPath,
      canonicalKey: canonicalPathKey(targetPath),
      defaultName: defaultProjectNameFromPath(targetPath),
      isGitRepo: true,
      remoteUrl: sanitizedUrl,
    };
  } finally {
    if (stagingParent) {
      cleanupOwnedStagingDir(stagingParent);
    }
    activeCloneTargets.delete(lockKey);
  }
}
