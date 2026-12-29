import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  verifyIsolationBoundary,
  type IsolationCheckResult,
  type IsolationEvidence,
} from '../core/isolation.js';
import type {
  KernelPeerCredentials,
  PeerIsolationDecision,
} from './types.js';

export const LINUX_DEPLOYMENT_REQUIREMENTS: readonly string[] = Object.freeze([
  '以独立非特权系统服务账号（如 quest-broker）运行隔离 broker 宿主，与桌面端和 Agent 所属 OS 用户分离（serverUid !== clientUid）。',
  'broker 凭据目录归属独立服务账号且权限为 0700，确保同用户普通进程与 Agent Shell 无法读取或枚举。',
  '通过 Unix domain socket 与双向内核 SO_PEERCRED 校验对端 UID/GID/PID，并核验桌面主进程为可信宿主入口。',
  '高风险凭据操作需配合系统级真人核验（如 Polkit / PAM），缺少系统核验时保持锁定或禁用。',
]);

export interface LinuxPeerCredClientResult {
  readonly ok: boolean;
  readonly code?:
    | 'service_missing'
    | 'unreachable'
    | 'peercred_failed'
    | 'same_uid_not_isolated'
    | 'unexpected_server_uid'
    | 'write_failed'
    | 'read_failed'
    | 'helper_unavailable'
    | 'invalid_request_frame'
    | 'invalid_socket_path'
    | 'socket_create_failed'
    | 'empty_request';
  readonly serverCred?: KernelPeerCredentials;
  readonly selfCred?: KernelPeerCredentials;
  readonly response?: string;
}

export interface LinuxPeerCredServerHandle {
  readonly socketPath: string;
  readonly selfCred: KernelPeerCredentials;
  close(): Promise<void>;
}

export interface LinuxPeerIsolationPolicyInput {
  readonly platform?: string;
  readonly selfCred: KernelPeerCredentials;
  readonly peerCred: KernelPeerCredentials;
  readonly expectedBrokerUid?: number;
  readonly trustedClientUids?: readonly number[];
  readonly trustedClientExePaths?: readonly string[];
  readonly secretStoreDir?: string;
  readonly humanVerificationVerified: boolean;
  readonly highRiskOsAuthVerified?: boolean;
}

let cachedBinaryPath: string | undefined;
let cachedTempDir: string | undefined;

export function resolveLinuxPeerCredHelperSourcePath(): string | undefined {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(currentDir, 'native', 'linux-peercred-helper.c'),
    // Fallback when running compiled JS from apps/daemon/dist/credential-broker/host/
    path.resolve(currentDir, '../../../../src/credential-broker/host/native/linux-peercred-helper.c'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Compiles the standalone C SO_PEERCRED helper into a temporary private directory
 * (never installs into system directories and never requires root).
 */
export function ensureLinuxPeerCredHelperBinary(options?: {
  readonly buildDir?: string;
  readonly forceRebuild?: boolean;
}): { readonly ok: true; readonly binaryPath: string } | { readonly ok: false; readonly reason: string } {
  if (process.platform !== 'linux') {
    return { ok: false, reason: 'not_linux' };
  }

  if (!options?.forceRebuild && !options?.buildDir && cachedBinaryPath && existsSync(cachedBinaryPath)) {
    return { ok: true, binaryPath: cachedBinaryPath };
  }

  const sourcePath = resolveLinuxPeerCredHelperSourcePath();
  if (!sourcePath) {
    return { ok: false, reason: 'source_missing' };
  }

  const targetDir = options?.buildDir ?? mkdtempSync(path.join(tmpdir(), 'quest-peercred-'));
  if (!options?.buildDir) {
    cachedTempDir = targetDir;
  }
  const binaryPath = path.join(targetDir, 'linux-peercred-helper');

  const compilers = ['gcc', 'cc', 'clang'];
  let compiled = false;
  for (const compiler of compilers) {
    try {
      execFileSync(
        compiler,
        ['-O2', '-Wall', '-Wextra', '-Werror', sourcePath, '-o', binaryPath],
        { stdio: 'pipe', timeout: 15_000 },
      );
      compiled = true;
      break;
    } catch {
      // Try next compiler
    }
  }

  if (!compiled || !existsSync(binaryPath)) {
    return { ok: false, reason: 'compile_failed' };
  }

  if (!options?.buildDir) {
    cachedBinaryPath = binaryPath;
  }
  return { ok: true, binaryPath };
}

export function cleanupCachedLinuxPeerCredHelper(): void {
  if (cachedTempDir) {
    try {
      rmSync(cachedTempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
    cachedTempDir = undefined;
    cachedBinaryPath = undefined;
  }
}

function isValidKernelCred(cred: unknown): cred is KernelPeerCredentials {
  if (typeof cred !== 'object' || cred === null) return false;
  const record = cred as Record<string, unknown>;
  return (
    typeof record.pid === 'number'
    && Number.isInteger(record.pid)
    && record.pid > 0
    && typeof record.uid === 'number'
    && Number.isInteger(record.uid)
    && record.uid >= 0
    && typeof record.gid === 'number'
    && Number.isInteger(record.gid)
    && record.gid >= 0
  );
}

/**
 * Evaluates real Linux OS isolation using kernel SO_PEERCRED credentials,
 * dedicated service principal separation, secret store ownership, and
 * delegates final verification to core/isolation.ts verifyIsolationBoundary().
 *
 * Strictly fail-closed:
 * - Same-UID client (peerCred.uid === selfCred.uid) is ALWAYS rejected.
 * - Forged payload claims are never accepted as input here.
 * - No environment variable or frontend flag can bypass this check.
 */
export function evaluateLinuxPeerIsolation(
  input: LinuxPeerIsolationPolicyInput,
): {
  readonly decision: PeerIsolationDecision;
  readonly coreCheck: IsolationCheckResult;
  readonly evidence: IsolationEvidence;
} {
  const platform = input.platform ?? process.platform;
  const credsValid = isValidKernelCred(input.selfCred) && isValidKernelCred(input.peerCred);
  const distinctPrincipal = credsValid && input.selfCred.uid !== input.peerCred.uid;
  const brokerPrincipalMatches =
    input.expectedBrokerUid === undefined || (credsValid && input.selfCred.uid === input.expectedBrokerUid);

  const clientUidTrusted =
    !input.trustedClientUids
    || (credsValid && input.trustedClientUids.includes(input.peerCred.uid));
  const clientExeTrusted =
    !input.trustedClientExePaths
    || (credsValid && typeof input.peerCred.exe === 'string' && input.trustedClientExePaths.includes(input.peerCred.exe));
  const peerTrusted = credsValid && clientUidTrusted && clientExeTrusted;

  let secretStorageIsolated = false;
  if (distinctPrincipal && brokerPrincipalMatches) {
    if (input.secretStoreDir) {
      try {
        const st = statSync(input.secretStoreDir);
        const ownerOnly = (st.mode & 0o077) === 0;
        const ownedByBroker = st.uid === input.selfCred.uid && st.uid !== input.peerCred.uid;
        secretStorageIsolated = st.isDirectory() && ownerOnly && ownedByBroker;
      } catch {
        secretStorageIsolated = false;
      }
    } else {
      secretStorageIsolated = true;
    }
  }

  const isRealOsIsolation =
    platform === 'linux'
    && distinctPrincipal
    && brokerPrincipalMatches
    && peerTrusted
    && secretStorageIsolated;

  const evidence: IsolationEvidence = Object.freeze({
    platform,
    mode: isRealOsIsolation ? 'os-isolated' : distinctPrincipal ? 'unisolated' : 'same-user-file-permissions',
    isRealOsIsolation,
    peerAuthVerified: credsValid && peerTrusted,
    secretStorageIsolated,
    sameUserShellCannotBypass: distinctPrincipal && secretStorageIsolated,
    osVerificationStatus: isRealOsIsolation ? 'verified' : 'unverified',
    highRiskOsAuthVerified: input.highRiskOsAuthVerified === true,
    probeSummary: isRealOsIsolation
      ? 'Linux Unix socket bidirectional SO_PEERCRED with dedicated service principal verified'
      : 'Linux real OS principal isolation not verified (same-UID or untrusted peer)',
  });

  const coreCheck = verifyIsolationBoundary(evidence);

  if (!coreCheck.allowed) {
    const reason: PeerIsolationDecision['reason'] =
      !peerTrusted && distinctPrincipal
        ? 'peer_untrusted'
        : platform !== 'linux'
          ? 'unsupported'
          : 'isolation_unverified';
    return {
      decision: {
        allowed: false,
        reason,
        humanVerified: false,
      },
      coreCheck,
      evidence,
    };
  }

  if (input.humanVerificationVerified !== true) {
    return {
      decision: {
        allowed: false,
        reason: 'human_verification_required',
        humanVerified: false,
      },
      coreCheck,
      evidence,
    };
  }

  return {
    decision: {
      allowed: true,
      reason: 'ok',
      humanVerified: true,
    },
    coreCheck,
    evidence,
  };
}

export async function startLinuxPeerCredServer(options: {
  readonly socketPath: string;
  readonly socketModeOctal?: string;
  readonly helperBinaryPath?: string;
  readonly onRequest: (input: {
    readonly payload: string;
    readonly peerCred: KernelPeerCredentials;
    readonly selfCred: KernelPeerCredentials;
  }) => Promise<string> | string;
}): Promise<LinuxPeerCredServerHandle> {
  const binaryPath = options.helperBinaryPath ?? (() => {
    const compiled = ensureLinuxPeerCredHelperBinary();
    if (!compiled.ok) {
      throw new Error(`linux_peercred_helper_unavailable:${compiled.reason}`);
    }
    return compiled.binaryPath;
  })();

  const args = ['server', options.socketPath];
  if (options.socketModeOctal) {
    args.push('--mode', options.socketModeOctal);
  }

  const child: ChildProcessWithoutNullStreams = spawn(binaryPath, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rl = createInterface({ input: child.stdout });
  let closed = false;

  const readyCred = await new Promise<KernelPeerCredentials>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('linux_peercred_server_start_timeout'));
    }, 5_000);

    const onError = (err: Error) => {
      clearTimeout(timer);
      reject(err);
    };
    const onExit = (code: number | null) => {
      clearTimeout(timer);
      reject(new Error(`linux_peercred_server_exited:${String(code)}`));
    };

    child.once('error', onError);
    child.once('exit', onExit);

    rl.once('line', (line) => {
      clearTimeout(timer);
      child.off('error', onError);
      child.off('exit', onExit);
      try {
        const parsed = JSON.parse(line) as { ready?: boolean; selfCred?: unknown; code?: string };
        if (parsed.ready === true && isValidKernelCred(parsed.selfCred)) {
          resolve(parsed.selfCred);
          return;
        }
        child.kill('SIGTERM');
        reject(new Error(`linux_peercred_server_not_ready:${parsed.code ?? 'unknown'}`));
      } catch {
        child.kill('SIGTERM');
        reject(new Error('linux_peercred_server_invalid_ready_frame'));
      }
    });
  });

  let queue = Promise.resolve();
  rl.on('line', (line) => {
    queue = queue.then(async () => {
      if (closed) return;
      let parsed: { type?: string; peerCred?: unknown; selfCred?: unknown; payload?: unknown };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        return;
      }
      if (
        parsed.type !== 'request'
        || !isValidKernelCred(parsed.peerCred)
        || !isValidKernelCred(parsed.selfCred)
        || typeof parsed.payload !== 'string'
      ) {
        return;
      }

      let responseLine: string;
      try {
        responseLine = await options.onRequest({
          payload: parsed.payload,
          peerCred: parsed.peerCred,
          selfCred: parsed.selfCred,
        });
      } catch {
        responseLine = JSON.stringify({ version: 1, ok: false, code: 'failed' });
      }

      if (!closed && child.stdin.writable) {
        child.stdin.write(`${responseLine.replace(/\r?\n/g, '')}\n`);
      }
    });
  });

  return {
    socketPath: options.socketPath,
    selfCred: readyCred,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      rl.close();
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      if (child.exitCode === null && !child.killed) {
        await new Promise<void>((resolve) => {
          const killTimer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 2_000);
          child.once('exit', () => {
            clearTimeout(killTimer);
            resolve();
          });
          child.kill('SIGTERM');
        });
      }
    },
  };
}

export async function sendLinuxPeerCredRequest(options: {
  readonly socketPath: string;
  readonly payload: string;
  readonly forbidSameUid?: boolean;
  readonly expectServerUid?: number;
  readonly helperBinaryPath?: string;
  readonly timeoutMs?: number;
}): Promise<LinuxPeerCredClientResult> {
  const binaryPath = options.helperBinaryPath ?? (() => {
    const compiled = ensureLinuxPeerCredHelperBinary();
    return compiled.ok ? compiled.binaryPath : undefined;
  })();

  if (!binaryPath) {
    return { ok: false, code: 'helper_unavailable' };
  }

  // Fail-closed default: forbid same-UID server unless explicitly overridden in isolated tests.
  const forbidSameUid = options.forbidSameUid ?? true;
  const args = ['client', options.socketPath];
  if (forbidSameUid) {
    args.push('--forbid-same-uid');
  }
  if (options.expectServerUid !== undefined) {
    args.push('--expect-server-uid', String(options.expectServerUid));
  }

  return new Promise<LinuxPeerCredClientResult>((resolve) => {
    const child = spawn(binaryPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let settled = false;
    const finish = (result: LinuxPeerCredClientResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ ok: false, code: 'unreachable' });
    }, options.timeoutMs ?? 5_000);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });

    child.once('error', () => {
      finish({ ok: false, code: 'helper_unavailable' });
    });

    child.once('close', () => {
      const firstLine = stdout.split('\n')[0]?.trim();
      if (!firstLine) {
        finish({ ok: false, code: 'unreachable' });
        return;
      }
      try {
        const parsed = JSON.parse(firstLine) as {
          ok?: boolean;
          code?: LinuxPeerCredClientResult['code'];
          serverCred?: unknown;
          selfCred?: unknown;
          response?: unknown;
        };
        finish({
          ok: parsed.ok === true,
          code: parsed.code,
          serverCred: isValidKernelCred(parsed.serverCred) ? parsed.serverCred : undefined,
          selfCred: isValidKernelCred(parsed.selfCred) ? parsed.selfCred : undefined,
          response: typeof parsed.response === 'string' ? parsed.response : undefined,
        });
      } catch {
        finish({ ok: false, code: 'unreachable' });
      }
    });

    child.stdin.write(`${options.payload.replace(/\r?\n/g, '')}\n`);
    child.stdin.end();
  });
}
