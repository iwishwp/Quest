import { spawn, type ChildProcess } from 'node:child_process';

const SECRET_PATTERNS: RegExp[] = [
  /\bqboot_[a-zA-Z0-9_-]+\b/g,
  /\bqhs_[a-zA-Z0-9_-]+\b/g,
  /\bqag_[a-zA-Z0-9_-]+\b/g,
  /\bqat_[a-zA-Z0-9_-]+\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /([#?&](?:bootstrap|token)=)[^&\s]+/gi,
];

/**
 * Redacts Quest bootstrap codes, session tokens, and Authorization secrets
 * before forwarding daemon output to logs or diagnostic buffers.
 */
export function redactSensitiveText(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) => {
      if (typeof prefix === 'string' && prefix.length > 0 && match.startsWith(prefix)) {
        return `${prefix}[REDACTED]`;
      }
      if (/^Bearer\s+/i.test(match)) {
        return 'Bearer [REDACTED]';
      }
      return '[REDACTED]';
    });
  }
  return out;
}

export function buildSafeDaemonEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: {
    host: string;
    port: number;
    dbPath: string;
    electronRunAsNode?: boolean;
  },
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  // Never leak ambient pairing tokens or Electron-only flags into the standalone daemon.
  delete next.QUEST_PAIRING_TOKEN;
  delete next.QUEST_WEB_ORIGIN;
  if (!overrides.electronRunAsNode) {
    delete next.ELECTRON_RUN_AS_NODE;
  } else {
    next.ELECTRON_RUN_AS_NODE = '1';
  }
  next.QUEST_HOST = overrides.host;
  next.QUEST_PORT = String(overrides.port);
  next.QUEST_DB_PATH = overrides.dbPath;
  return next;
}

export interface TerminateProcessTreeOptions {
  platform?: NodeJS.Platform;
  gracefulTimeoutMs?: number;
  detached?: boolean;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (exited: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('close', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}

function runWindowsTaskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('error', () => resolve());
      killer.once('exit', () => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * Cross-platform process tree termination:
 * - POSIX (Linux/macOS): sends SIGTERM to process group (if detached) or pid,
 *   then escalates to SIGKILL if graceful shutdown times out.
 * - Windows: sends graceful kill signal, then falls back to `taskkill /pid <pid> /T /F`
 *   to prevent orphaned child processes from holding SQLite locks.
 */
export async function terminateProcessTree(
  child: ChildProcess,
  opts: TerminateProcessTreeOptions = {},
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const pid = child.pid;
  if (!pid) {
    return;
  }

  const platform = opts.platform ?? process.platform;
  const gracefulTimeoutMs = opts.gracefulTimeoutMs ?? 4000;
  const detached = opts.detached ?? false;

  if (platform === 'win32') {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore already-exited errors
    }
    const exitedGracefully = await waitForExit(child, gracefulTimeoutMs);
    if (!exitedGracefully) {
      await runWindowsTaskkill(pid);
      await waitForExit(child, 2000);
    }
    return;
  }

  const sendPosixSignal = (signal: NodeJS.Signals) => {
    try {
      if (detached) {
        process.kill(-pid, signal);
      } else {
        process.kill(pid, signal);
      }
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Already exited
      }
    }
  };

  sendPosixSignal('SIGTERM');
  const exitedGracefully = await waitForExit(child, gracefulTimeoutMs);
  if (!exitedGracefully) {
    sendPosixSignal('SIGKILL');
    await waitForExit(child, 2000);
  }
}
