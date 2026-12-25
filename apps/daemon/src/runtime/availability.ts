import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { AgentAvailability, AgentRole } from '@quest/protocol';
import { parseAcpModels } from './acp.js';
import { buildSanitizedRuntimeEnv } from './env.js';

export interface ProbeAgentAvailabilityOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  cwd?: string;
}

const DEFAULT_PROBE_TIMEOUT_MS = 5000;
const AUTH_ERROR_PATTERN =
  /(unauthenticated|unauthorized|not logged in|not authenticated|login required|sign in|please login|auth required|invalid api key|missing api key|no api key|authentication)/i;

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  if (env[targetKey] !== undefined) return env[targetKey];
  const upper = targetKey.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value !== undefined) {
      return value;
    }
  }
  return undefined;
}

type CandidateCheckResult = 'executable' | 'permission_denied' | 'missing';

function checkCandidateFile(filePath: string, isWindows: boolean): CandidateCheckResult {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return 'missing';
    if (!isWindows) {
      try {
        fs.accessSync(filePath, fs.constants.X_OK);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EACCES' || code === 'EPERM') {
          return 'permission_denied';
        }
        return 'missing';
      }
    }
    return 'executable';
  } catch {
    return 'missing';
  }
}

export type ResolveExecutableResult =
  | { kind: 'found'; path: string }
  | { kind: 'permission_denied'; path: string }
  | { kind: 'not_found' };

/**
 * Detailed cross-platform executable resolver:
 * - Continues scanning later PATH entries when an earlier POSIX file lacks X_OK.
 * - Reports `permission_denied` if a matching regular file exists without execute permission and no later executable candidate is found.
 */
export function resolveExecutableDetailed(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolveExecutableResult {
  const trimmed = command.trim();
  if (!trimmed) return { kind: 'not_found' };

  const isWindows = platform === 'win32';
  const hasSeparator = isWindows ? /[\\/]/.test(trimmed) : trimmed.includes('/');

  const rawPathExt = isWindows
    ? getEnvCaseInsensitive(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD'
    : '';
  const pathExts = isWindows
    ? rawPathExt
        .split(';')
        .map((ext) => ext.trim())
        .filter(Boolean)
    : [''];

  const hasKnownExt =
    isWindows &&
    pathExts.some((ext) => trimmed.toLowerCase().endsWith(ext.toLowerCase()));

  const buildCandidates = (basePath: string): string[] => {
    if (!isWindows || hasKnownExt) return [basePath];
    return [basePath, ...pathExts.map((ext) => `${basePath}${ext}`)];
  };

  let firstPermissionDeniedPath: string | null = null;

  if (hasSeparator) {
    for (const candidate of buildCandidates(trimmed)) {
      const check = checkCandidateFile(candidate, isWindows);
      if (check === 'executable') {
        return { kind: 'found', path: candidate };
      }
      if (check === 'permission_denied' && !firstPermissionDeniedPath) {
        firstPermissionDeniedPath = candidate;
      }
    }
    return firstPermissionDeniedPath
      ? { kind: 'permission_denied', path: firstPermissionDeniedPath }
      : { kind: 'not_found' };
  }

  const rawPath = getEnvCaseInsensitive(env, 'PATH') ?? '';
  const delimiter = isWindows ? ';' : ':';
  const dirs = rawPath
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  for (const dir of dirs) {
    const base = path.join(dir, trimmed);
    for (const candidate of buildCandidates(base)) {
      const check = checkCandidateFile(candidate, isWindows);
      if (check === 'executable') {
        return { kind: 'found', path: candidate };
      }
      if (check === 'permission_denied' && !firstPermissionDeniedPath) {
        firstPermissionDeniedPath = candidate;
      }
    }
  }

  return firstPermissionDeniedPath
    ? { kind: 'permission_denied', path: firstPermissionDeniedPath }
    : { kind: 'not_found' };
}

/**
 * Cross-platform executable resolver for Windows (PATHEXT, ; delimiter, quoted entries)
 * and POSIX (Linux/macOS, : delimiter, X_OK check).
 */
export function resolveExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const res = resolveExecutableDetailed(command, env, platform);
  return res.kind === 'found' ? res.path : null;
}

function quoteWinCmdArg(arg: string): string {
  if (!arg) return '""';
  if (!/[\s"&<>|^%]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * Spawns a CLI binary safely across Windows, Linux and macOS with a sanitized environment.
 */
export function spawnCrossPlatform(
  resolvedCommand: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): ChildProcessWithoutNullStreams {
  const platform = opts.platform ?? process.platform;
  const env = buildSanitizedRuntimeEnv(undefined, opts.env ?? process.env);
  const cwd = opts.cwd || process.cwd();

  if (platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedCommand)) {
    const comspec = getEnvCaseInsensitive(env, 'ComSpec') || 'cmd.exe';
    const cmdLine = [quoteWinCmdArg(resolvedCommand), ...args.map(quoteWinCmdArg)].join(' ');
    return spawn(comspec, ['/d', '/s', '/c', `"${cmdLine}"`], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }

  return spawn(resolvedCommand, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/**
 * Resolves and spawns a runtime CLI across Windows (.cmd/.bat/.exe), Linux, and macOS.
 * Falls back to raw spawn(command, args) when not found so callers receive standard ENOENT.
 */
export function spawnCli(
  command: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): ChildProcessWithoutNullStreams {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? buildSanitizedRuntimeEnv();
  const resolved = resolveExecutable(command, env, platform);
  if (resolved) {
    return spawnCrossPlatform(resolved, args, { cwd: opts.cwd, env, platform });
  }
  return spawn(command, args, {
    cwd: opts.cwd || process.cwd(),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function sanitizeVersionLine(output: string): string | undefined {
  const line = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.toLowerCase().startsWith('warning:'));
  if (!line) return undefined;
  const scrubbed = line
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:glpat|ghp|gho|ghs|sk)-[A-Za-z0-9_-]{6,}\b/gi, '[REDACTED]');
  return scrubbed.length > 60 ? `${scrubbed.slice(0, 60)}…` : scrubbed;
}

interface ExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnErrorCode?: string;
}

function runQuickCommand(
  resolvedCommand: string,
  args: string[],
  opts: { cwd?: string; env: NodeJS.ProcessEnv; platform: NodeJS.Platform; timeoutMs: number },
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnCrossPlatform(resolvedCommand, args, {
        cwd: opts.cwd,
        env: opts.env,
        platform: opts.platform,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        spawnErrorCode: code ?? 'SPAWN_ERROR',
      });
      return;
    }

    const finish = (result: ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.exitCode === null && !child.signalCode) {
        child.kill('SIGTERM');
        setTimeout(() => {
          if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
        }, 500).unref();
      }
      finish({ exitCode: null, signal: 'SIGTERM', stdout, stderr, timedOut: true });
    }, opts.timeoutMs);

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (stdout.length < 4096) stdout += String(chunk);
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 4096) stderr += String(chunk);
    });
    child.on('error', (err) => {
      finish({
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        timedOut: false,
        spawnErrorCode: (err as NodeJS.ErrnoException)?.code ?? 'SPAWN_ERROR',
      });
    });
    child.once('exit', (code, signal) => {
      finish({ exitCode: code, signal, stdout, stderr, timedOut });
    });
    child.stdin.end();
  });
}

function terminateChild(child: ChildProcessWithoutNullStreams): void {
  try {
    if (child.stdin.writable) child.stdin.end();
  } catch {
    // ignore
  }
  if (child.exitCode === null && !child.signalCode) {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    setTimeout(() => {
      if (child.exitCode === null && !child.signalCode) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 500).unref();
  }
}

async function probeCodex(
  role: AgentRole,
  resolvedPath: string,
  version: string | undefined,
  opts: { cwd?: string; env: NodeJS.ProcessEnv; platform: NodeJS.Platform; timeoutMs: number },
): Promise<Omit<AgentAvailability, 'roleId' | 'roleName' | 'runtimeKind' | 'command' | 'resolvedPath' | 'version' | 'checkedAt'>> {
  const loginRes = await runQuickCommand(resolvedPath, ['login', 'status'], opts);
  const combined = `${loginRes.stdout}\n${loginRes.stderr}`;

  if (loginRes.timedOut) {
    return {
      status: 'unverified',
      reasonCode: 'login_probe_timeout',
      detail: '已检测到 Codex CLI，但登录状态检查超时，请确认已登录',
    };
  }
  if (loginRes.exitCode === 0 && !AUTH_ERROR_PATTERN.test(combined)) {
    return {
      status: 'available',
      detail: version ? `Codex CLI 已就绪 (${version})` : 'Codex CLI 已就绪',
    };
  }
  if (AUTH_ERROR_PATTERN.test(combined)) {
    return {
      status: 'unverified',
      reasonCode: 'auth_required',
      detail: '已检测到 Codex CLI，但尚未登录或凭据无效，请在终端执行 codex login 后重新检测',
    };
  }
  return {
    status: 'unverified',
    reasonCode: 'login_unverified',
    detail: '已检测到 Codex CLI 并可启动，但登录状态待确认',
  };
}

async function probeAcp(
  role: AgentRole,
  resolvedPath: string,
  version: string | undefined,
  opts: { cwd?: string; env: NodeJS.ProcessEnv; platform: NodeJS.Platform; timeoutMs: number },
): Promise<Omit<AgentAvailability, 'roleId' | 'roleName' | 'runtimeKind' | 'command' | 'resolvedPath' | 'version' | 'checkedAt'>> {
  return new Promise((resolve) => {
    let settled = false;
    let stderrTail = '';
    let child: ChildProcessWithoutNullStreams;

    try {
      child = spawnCrossPlatform(resolvedPath, role.args, {
        cwd: opts.cwd,
        env: opts.env,
        platform: opts.platform,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      resolve({
        status: 'unavailable',
        reasonCode: code === 'EACCES' ? 'permission_denied' : 'runtime_start_failed',
        detail: code === 'EACCES'
          ? `无法执行 ${role.command}，请检查可执行权限`
          : `已找到 ${role.command}，但无法启动 ACP 运行时`,
      });
      return;
    }

    const finish = (
      result: Omit<
        AgentAvailability,
        'roleId' | 'roleName' | 'runtimeKind' | 'command' | 'resolvedPath' | 'version' | 'checkedAt'
      >,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      terminateChild(child);
      resolve(result);
    };

    const timer = setTimeout(() => {
      if (AUTH_ERROR_PATTERN.test(stderrTail)) {
        finish({
          status: 'unverified',
          reasonCode: 'auth_required',
          detail: `已检测到 ${role.command}，但尚未登录或认证已失效，请在终端完成登录后重新检测`,
        });
        return;
      }
      finish({
        status: 'unverified',
        reasonCode: 'probe_timeout',
        detail: `已检测到 ${role.command}，但 ACP 握手超时，登录与运行时状态待确认`,
      });
    }, opts.timeoutMs);

    child.stderr.on('data', (chunk: Buffer | string) => {
      const next = stderrTail + String(chunk);
      stderrTail = next.length > 2048 ? next.slice(-2048) : next;
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits immediately before reading stdin; exit handler reports status.
    });

    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      finish({
        status: 'unavailable',
        reasonCode: code === 'EACCES' ? 'permission_denied' : 'runtime_start_failed',
        detail: `已找到 ${role.command}，但无法启动 ACP 运行时`,
      });
    });

    child.once('exit', (code) => {
      if (AUTH_ERROR_PATTERN.test(stderrTail)) {
        finish({
          status: 'unverified',
          reasonCode: 'auth_required',
          detail: `已检测到 ${role.command}，但尚未登录或认证已失效，请在终端完成登录后重新检测`,
        });
        return;
      }
      finish({
        status: 'unavailable',
        reasonCode: 'runtime_start_failed',
        detail: `已找到 ${role.command}，但 ACP 运行时启动失败（exit=${code ?? 'signal'}）`,
      });
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      try {
        const msg = JSON.parse(trimmed) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { code?: number; message?: string };
        };
        if (msg.id === 1) {
          if (msg.error) {
            const errMsg = msg.error.message ?? '';
            if (AUTH_ERROR_PATTERN.test(errMsg) || AUTH_ERROR_PATTERN.test(stderrTail)) {
              finish({
                status: 'unverified',
                reasonCode: 'auth_required',
                detail: `已检测到 ${role.command}，但尚未登录或认证已失效，请在终端完成登录后重新检测`,
              });
            } else {
              finish({
                status: 'unavailable',
                reasonCode: 'runtime_start_failed',
                detail: `已找到 ${role.command}，但 ACP 初始化失败`,
              });
            }
            return;
          }
          child.stdin.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/new',
              params: { cwd: opts.cwd || process.cwd(), mcpServers: [] },
            }) + '\n',
          );
          return;
        }
        if (msg.id === 2) {
          if (msg.error) {
            const errMsg = msg.error.message ?? '';
            if (AUTH_ERROR_PATTERN.test(errMsg) || AUTH_ERROR_PATTERN.test(stderrTail)) {
              finish({
                status: 'unverified',
                reasonCode: 'auth_required',
                detail: `已检测到 ${role.command}，但尚未登录或认证已失效，请在终端完成登录后重新检测`,
              });
            } else {
              finish({
                status: 'unverified',
                reasonCode: 'runtime_unverified',
                detail: `已检测到 ${role.command}，但 ACP 会话就绪状态待确认`,
              });
            }
            return;
          }
          const models = parseAcpModels((msg.result ?? {}) as Parameters<typeof parseAcpModels>[0]);
          const hasSessionId = typeof msg.result?.sessionId === 'string' && msg.result.sessionId.length > 0;
          if (hasSessionId && models.length > 0) {
            finish({
              status: 'available',
              detail: version
                ? `Antigravity (ACP) 已就绪 (${version})`
                : 'Antigravity (ACP) 已就绪',
            });
          } else {
            finish({
              status: 'unverified',
              reasonCode: 'models_unverified',
              detail: '已检测到 Antigravity (ACP)，但未发现可用模型，登录状态待确认',
            });
          }
        }
      } catch {
        // Ignore non-JSON lines
      }
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'quest-daemon', version: '0.1.0' },
        },
      }) + '\n',
      () => {},
    );
  });
}

async function probePiRpc(
  role: AgentRole,
  resolvedPath: string,
  version: string | undefined,
  opts: { cwd?: string; env: NodeJS.ProcessEnv; platform: NodeJS.Platform; timeoutMs: number },
): Promise<Omit<AgentAvailability, 'roleId' | 'roleName' | 'runtimeKind' | 'command' | 'resolvedPath' | 'version' | 'checkedAt'>> {
  return new Promise((resolve) => {
    let settled = false;
    let stderrTail = '';
    let sawCommandsOk = false;
    let sawModelsResp = false;
    let hasAvailableModels = false;
    let child: ChildProcessWithoutNullStreams;

    try {
      child = spawnCrossPlatform(resolvedPath, role.args, {
        cwd: opts.cwd,
        env: opts.env,
        platform: opts.platform,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      resolve({
        status: 'unavailable',
        reasonCode: code === 'EACCES' ? 'permission_denied' : 'runtime_start_failed',
        detail: `已找到 ${role.command}，但无法以 Pi RPC 模式启动`,
      });
      return;
    }

    const finish = (
      result: Omit<
        AgentAvailability,
        'roleId' | 'roleName' | 'runtimeKind' | 'command' | 'resolvedPath' | 'version' | 'checkedAt'
      >,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      terminateChild(child);
      resolve(result);
    };

    const maybeComplete = () => {
      if (!sawModelsResp && !sawCommandsOk) return;
      if (hasAvailableModels) {
        finish({
          status: 'available',
          detail: version ? `Pi (RPC) 已就绪 (${version})` : 'Pi (RPC) 已就绪',
        });
      } else if (sawModelsResp && sawCommandsOk) {
        finish({
          status: 'unverified',
          reasonCode: 'auth_unverified',
          detail: '已检测到 Pi Coding Agent 并可启动，但未检测到已配置的模型凭据，登录状态待确认',
        });
      }
    };

    const timer = setTimeout(() => {
      if (sawCommandsOk) {
        finish({
          status: 'unverified',
          reasonCode: 'auth_unverified',
          detail: '已检测到 Pi Coding Agent 并可启动，但模型凭据/登录状态待确认',
        });
        return;
      }
      finish({
        status: 'unverified',
        reasonCode: 'probe_timeout',
        detail: `已找到 ${role.command}，但 Pi RPC 探测超时，状态待确认`,
      });
    }, opts.timeoutMs);

    child.stderr.on('data', (chunk: Buffer | string) => {
      const next = stderrTail + String(chunk);
      stderrTail = next.length > 2048 ? next.slice(-2048) : next;
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits immediately before reading stdin; exit handler reports status.
    });

    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      finish({
        status: 'unavailable',
        reasonCode: code === 'EACCES' ? 'permission_denied' : 'runtime_start_failed',
        detail: `已找到 ${role.command}，但无法以 Pi RPC 模式启动`,
      });
    });

    child.once('exit', (code) => {
      if (AUTH_ERROR_PATTERN.test(stderrTail)) {
        finish({
          status: 'unverified',
          reasonCode: 'auth_required',
          detail: '已检测到 Pi CLI，但尚未配置认证/模型凭据，请完成登录后重新检测',
        });
        return;
      }
      finish({
        status: 'unavailable',
        reasonCode: 'runtime_start_failed',
        detail: `已找到 ${role.command}，但无法以 Pi RPC 模式启动（exit=${code ?? 'signal'}，请确认安装的是 Pi Coding Agent）`,
      });
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      try {
        const ev = JSON.parse(trimmed) as {
          type?: string;
          id?: string;
          command?: string;
          success?: boolean;
          data?: { models?: unknown[]; commands?: unknown[] } | unknown[];
        };
        if (ev.type === 'response' && ev.id === 'quest-avail-cmd') {
          if (ev.success === true) {
            sawCommandsOk = true;
          }
          maybeComplete();
          return;
        }
        if (ev.type === 'response' && ev.id === 'quest-avail-models') {
          sawModelsResp = true;
          if (ev.success === true) {
            const modelsList = Array.isArray(ev.data)
              ? ev.data
              : Array.isArray(ev.data?.models)
                ? ev.data.models
                : [];
            if (modelsList.length > 0) {
              hasAvailableModels = true;
            }
          }
          maybeComplete();
        }
      } catch {
        // Non-JSON line
      }
    });

    child.stdin.write(
      JSON.stringify({ id: 'quest-avail-cmd', type: 'get_commands' }) + '\n',
      () => {},
    );
    child.stdin.write(
      JSON.stringify({ id: 'quest-avail-models', type: 'get_available_models' }) + '\n',
      () => {},
    );
  });
}

/**
 * Probes local availability of a BaseAgent without making billable LLM requests or reading user secrets.
 * Strictly separates: not_found, unavailable, unverified (binary exists but auth/login unconfirmed), and available.
 */
export async function probeAgentAvailability(
  role: AgentRole,
  opts: ProbeAgentAvailabilityOptions = {},
): Promise<AgentAvailability> {
  const checkedAt = Date.now();
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const env = buildSanitizedRuntimeEnv(undefined, opts.env ?? process.env);
  const cwd = opts.cwd || process.cwd();

  if (role.runtimeKind === 'mock') {
    return {
      roleId: role.id,
      roleName: role.name,
      runtimeKind: role.runtimeKind,
      command: role.command,
      status: 'unavailable',
      reasonCode: 'mock_disabled',
      detail: '正式环境已禁用 Demo Bot / Mock 运行时',
      checkedAt,
    };
  }

  const resolved = resolveExecutableDetailed(role.command, env, platform);
  if (resolved.kind === 'not_found') {
    return {
      roleId: role.id,
      roleName: role.name,
      runtimeKind: role.runtimeKind,
      command: role.command,
      status: 'not_found',
      reasonCode: 'binary_not_found',
      detail: `未在 PATH 中找到 ${role.command}，请安装后点击重新检测`,
      checkedAt,
    };
  }
  if (resolved.kind === 'permission_denied') {
    return {
      roleId: role.id,
      roleName: role.name,
      runtimeKind: role.runtimeKind,
      command: role.command,
      status: 'unavailable',
      reasonCode: 'permission_denied',
      detail: `无法执行 ${role.command}（权限不足），请检查可执行权限`,
      resolvedPath: resolved.path,
      checkedAt,
    };
  }
  const resolvedPath = resolved.path;

  // Step 1: Verify executable can launch via non-billable --version
  const verRes = await runQuickCommand(resolvedPath, ['--version'], {
    cwd,
    env,
    platform,
    timeoutMs: Math.min(timeoutMs, 3000),
  });
  if (verRes.spawnErrorCode) {
    const isPerm = verRes.spawnErrorCode === 'EACCES';
    return {
      roleId: role.id,
      roleName: role.name,
      runtimeKind: role.runtimeKind,
      command: role.command,
      status: 'unavailable',
      reasonCode: isPerm ? 'permission_denied' : 'launch_failed',
      detail: isPerm
        ? `无法执行 ${role.command}（权限不足），请检查可执行权限`
        : `无法启动 ${role.command}（${verRes.spawnErrorCode}）`,
      resolvedPath,
      checkedAt,
    };
  }
  if (verRes.timedOut) {
    return {
      roleId: role.id,
      roleName: role.name,
      runtimeKind: role.runtimeKind,
      command: role.command,
      status: 'unavailable',
      reasonCode: 'probe_timeout',
      detail: `启动 ${role.command} --version 超时，请检查本地 CLI 状态`,
      resolvedPath,
      checkedAt,
    };
  }
  if (verRes.exitCode !== 0) {
    return {
      roleId: role.id,
      roleName: role.name,
      runtimeKind: role.runtimeKind,
      command: role.command,
      status: 'unavailable',
      reasonCode: 'launch_failed',
      detail: `无法正常启动 ${role.command}（exit=${verRes.exitCode ?? 'signal'}）`,
      resolvedPath,
      checkedAt,
    };
  }

  const version = sanitizeVersionLine(verRes.stdout || verRes.stderr);

  // Step 2: Runtime-specific non-billable readiness probe (never equate binary existence with logged-in)
  let detailRes: Omit<
    AgentAvailability,
    'roleId' | 'roleName' | 'runtimeKind' | 'command' | 'resolvedPath' | 'version' | 'checkedAt'
  >;

  if (role.runtimeKind === 'codex') {
    detailRes = await probeCodex(role, resolvedPath, version, { cwd, env, platform, timeoutMs });
  } else if (role.runtimeKind === 'acp') {
    detailRes = await probeAcp(role, resolvedPath, version, { cwd, env, platform, timeoutMs });
  } else if (role.runtimeKind === 'pi-rpc') {
    detailRes = await probePiRpc(role, resolvedPath, version, { cwd, env, platform, timeoutMs });
  } else {
    detailRes = {
      status: 'unverified',
      reasonCode: 'unknown_runtime',
      detail: `已检测到 ${role.command}，但运行时状态待确认`,
    };
  }

  return {
    roleId: role.id,
    roleName: role.name,
    runtimeKind: role.runtimeKind,
    command: role.command,
    resolvedPath,
    ...(version ? { version } : {}),
    ...detailRes,
    checkedAt,
  };
}
