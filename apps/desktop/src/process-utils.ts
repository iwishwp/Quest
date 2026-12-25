import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';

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
    credentialsPath?: string;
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
  if (overrides.credentialsPath) {
    next.QUEST_CREDENTIALS_PATH = overrides.credentialsPath;
  } else {
    delete next.QUEST_CREDENTIALS_PATH;
  }
  return next;
}

export interface TerminateProcessTreeOptions {
  platform?: NodeJS.Platform;
  gracefulTimeoutMs?: number;
  detached?: boolean;
}

function isChildExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (isChildExited(child)) {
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
    const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
    timer.unref();
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}

export function isPosixProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means at least one process in the group exists; ESRCH means the entire group is gone.
    if (code !== 'EPERM') {
      return false;
    }
  }

  // On Linux containers/sandboxes without a reaping PID 1, killed descendants can remain as zombies ('Z'),
  // for which kill(-pgid, 0) still succeeds. Inspect /proc when available to ignore zombies.
  if (process.platform === 'linux') {
    try {
      const entries = fs.readdirSync('/proc');
      let foundNonZombie = false;
      for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
          const rparen = stat.lastIndexOf(')');
          if (rparen === -1) continue;
          const fields = stat.slice(rparen + 2).split(' ');
          // After ") ": [0]=state, [1]=ppid, [2]=pgrp
          const state = fields[0];
          const pgrp = Number(fields[2]);
          if (pgrp === pgid && state !== 'Z' && state !== 'X') {
            foundNonZombie = true;
            break;
          }
        } catch {
          // Process exited mid-scan
        }
      }
      return foundNonZombie;
    } catch {
      // Fall back to kill(-pgid, 0) result if /proc is unavailable.
    }
  }

  return true;
}

async function waitForPosixProcessGroupExit(pgid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (isPosixProcessGroupAlive(pgid)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return true;
}

function runWindowsTaskkill(pid: number, force: boolean): Promise<void> {
  return new Promise((resolve) => {
    try {
      const args = force
        ? ['/pid', String(pid), '/T', '/F']
        : ['/pid', String(pid), '/T'];
      const killer = spawn('taskkill', args, {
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
 * Cross-platform managed process tree termination:
 * - POSIX (Linux/macOS): when detached, signals the entire process group (-pid) with SIGTERM,
 *   waits for BOTH the root child AND all descendants in the process group to exit (even if the
 *   parent exited early), and escalates to SIGKILL for the entire group on timeout.
 * - Windows: invokes `taskkill /pid <pid> /T` first (graceful tree termination without killing
 *   only the parent first, which would orphan descendants), and escalates to `taskkill /T /F`
 *   if the process tree does not exit within gracefulTimeoutMs.
 */
export async function terminateProcessTree(
  child: ChildProcess,
  opts: TerminateProcessTreeOptions = {},
): Promise<void> {
  const pid = child.pid;
  if (!pid) {
    return;
  }

  const platform = opts.platform ?? process.platform;
  const gracefulTimeoutMs = opts.gracefulTimeoutMs ?? 4000;
  const detached = opts.detached ?? false;

  if (platform === 'win32') {
    if (isChildExited(child)) {
      return;
    }
    await runWindowsTaskkill(pid, false);
    const exitedGracefully = await waitForExit(child, gracefulTimeoutMs);
    if (!exitedGracefully) {
      await runWindowsTaskkill(pid, true);
      await waitForExit(child, 2000);
    }
    return;
  }

  // On POSIX detached groups, descendants may still be alive even after the root process exits.
  if (isChildExited(child) && (!detached || !isPosixProcessGroupAlive(pid))) {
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

  const gracefulDeadline = Date.now() + gracefulTimeoutMs;
  sendPosixSignal('SIGTERM');

  const parentExited = await waitForExit(child, gracefulTimeoutMs);
  const remainingMs = Math.max(0, gracefulDeadline - Date.now());
  const groupExited = detached ? await waitForPosixProcessGroupExit(pid, remainingMs) : true;

  if (!parentExited || !groupExited) {
    sendPosixSignal('SIGKILL');
    await waitForExit(child, 2000);
    if (detached) {
      await waitForPosixProcessGroupExit(pid, 2000);
    }
  }
}
