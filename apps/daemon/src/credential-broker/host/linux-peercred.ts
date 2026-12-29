import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants as fsConstants, accessSync, existsSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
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
  '以独立非特权系统服务账号（如 quest-broker）运行隔离 broker 宿主，与桌面端和 Agent 所属 OS 用户分离（serverUid !== clientUid），并在客户端固定校验 expectedServerUid。',
  'broker 凭据目录归属独立服务账号、非符号链接且权限为 0700，套接字父目录由同服务账号独占且不可被组或其他用户写入。',
  '通过预置受信任的原生 SO_PEERCRED 二进制（禁止生产自动从 PATH 编译）完成双向内核对端校验，并由独立可信宿主证明确认请求来自桌面主进程（单靠客户端 helper 进程的 SO_PEERCRED 不构成 Electron 主进程证明）。',
  '高风险凭据操作与真人核验需接入 Polkit / PAM，缺少隔离证明或真人核验时保持关闭或锁定。',
]);

export interface LinuxPeerCredClientResult {
  readonly ok: boolean;
  readonly code?:
    | 'service_missing'
    | 'unreachable'
    | 'peercred_failed'
    | 'same_uid_not_isolated'
    | 'unexpected_server_uid'
    | 'missing_expected_server_uid'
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

export interface SecretStoreDirStat {
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
  readonly mode: number;
  readonly uid: number;
}

export interface LinuxPeerIsolationPolicyInput {
  readonly platform?: string;
  readonly selfCred: KernelPeerCredentials;
  readonly peerCred: KernelPeerCredentials;
  readonly expectedBrokerUid?: number;
  readonly trustedClientUids?: readonly number[];
  readonly trustedClientExePaths?: readonly string[];
  readonly secretStoreDir?: string;
  /**
   * Positive attestation that the calling desktop host (e.g. Electron main process)
   * itself is verified outside the spawned client helper process.
   * Kernel SO_PEERCRED on a spawned client helper only attests the helper binary,
   * never Electron main by itself; missing attestation MUST fail closed.
   */
  readonly trustedHostAttested?: boolean;
  readonly humanVerificationVerified: boolean;
  readonly highRiskOsAuthVerified?: boolean;
  /**
   * Test-only directory stat hook for unit testing distinct-UID ownership without root.
   */
  readonly statSecretStoreDir?: (dir: string) => SecretStoreDirStat | undefined;
}

let cachedTestBinaryPath: string | undefined;
let cachedTestTempDir: string | undefined;

export function resolveLinuxPeerCredHelperSourcePath(): string | undefined {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(currentDir, 'native', 'linux-peercred-helper.c'),
    // Fallback when running compiled JS from apps/daemon/dist/credential-broker/host/
    path.resolve(currentDir, '../../../src/credential-broker/host/native/linux-peercred-helper.c'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function isUsableHelperBinary(binaryPath: string | undefined): binaryPath is string {
  if (!binaryPath || !path.isAbsolute(binaryPath)) {
    return false;
  }
  try {
    const st = lstatSync(binaryPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return false;
    }
    accessSync(binaryPath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Test/harness-only compiler for the standalone C SO_PEERCRED helper.
 * Production runtime MUST NEVER auto-compile trust roots from PATH into temp dirs;
 * callers must inject a pre-provisioned trusted helperBinaryPath.
 */
export function compileLinuxPeerCredHelperForTest(options?: {
  readonly buildDir?: string;
  readonly forceRebuild?: boolean;
}): { readonly ok: true; readonly binaryPath: string } | { readonly ok: false; readonly reason: string } {
  if (process.platform !== 'linux') {
    return { ok: false, reason: 'not_linux' };
  }

  if (!options?.forceRebuild && !options?.buildDir && cachedTestBinaryPath && isUsableHelperBinary(cachedTestBinaryPath)) {
    return { ok: true, binaryPath: cachedTestBinaryPath };
  }

  const sourcePath = resolveLinuxPeerCredHelperSourcePath();
  if (!sourcePath) {
    return { ok: false, reason: 'source_missing' };
  }

  const targetDir = options?.buildDir ?? mkdtempSync(path.join(tmpdir(), 'quest-peercred-test-'));
  if (!options?.buildDir) {
    cachedTestTempDir = targetDir;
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

  if (!compiled || !isUsableHelperBinary(binaryPath)) {
    return { ok: false, reason: 'compile_failed' };
  }

  if (!options?.buildDir) {
    cachedTestBinaryPath = binaryPath;
  }
  return { ok: true, binaryPath };
}

export function cleanupCachedLinuxPeerCredHelper(): void {
  if (cachedTestTempDir) {
    try {
      rmSync(cachedTestTempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
    cachedTestTempDir = undefined;
    cachedTestBinaryPath = undefined;
  }
}

function isValidUid(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isValidKernelCred(cred: unknown): cred is KernelPeerCredentials {
  if (typeof cred !== 'object' || cred === null) return false;
  const record = cred as Record<string, unknown>;
  return (
    typeof record.pid === 'number'
    && Number.isInteger(record.pid)
    && record.pid > 0
    && isValidUid(record.uid)
    && isValidUid(record.gid)
  );
}

function defaultStatSecretStoreDir(dir: string): SecretStoreDirStat | undefined {
  try {
    const st = lstatSync(dir);
    return {
      isDirectory: st.isDirectory(),
      isSymbolicLink: st.isSymbolicLink(),
      mode: st.mode,
      uid: st.uid,
    };
  } catch {
    return undefined;
  }
}

/**
 * Evaluates real Linux OS isolation using positive evidence only.
 * Strictly fail-closed:
 * - Missing expectedBrokerUid, trustedClientUids, trustedClientExePaths, secretStoreDir,
 *   or trustedHostAttested is ALWAYS rejected.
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

  // Positive verification: expectedBrokerUid MUST be explicitly provided and match selfCred.uid.
  const brokerPrincipalMatches =
    credsValid
    && isValidUid(input.expectedBrokerUid)
    && input.selfCred.uid === input.expectedBrokerUid;

  // Positive verification: trustedClientUids and trustedClientExePaths MUST be non-empty and match peerCred.
  const hasTrustedClientUids =
    Array.isArray(input.trustedClientUids)
    && input.trustedClientUids.length > 0
    && input.trustedClientUids.every(isValidUid);
  const clientUidTrusted =
    credsValid && hasTrustedClientUids && input.trustedClientUids!.includes(input.peerCred.uid);

  const hasTrustedClientExePaths =
    Array.isArray(input.trustedClientExePaths)
    && input.trustedClientExePaths.length > 0
    && input.trustedClientExePaths.every((p) => typeof p === 'string' && path.isAbsolute(p));
  const clientExeTrusted =
    credsValid
    && hasTrustedClientExePaths
    && typeof input.peerCred.exe === 'string'
    && input.trustedClientExePaths!.includes(input.peerCred.exe);

  // Positive verification: kernel SO_PEERCRED on a helper process is NOT sufficient by itself
  // to attest Electron main process; explicit trustedHostAttested is required.
  const trustedHostAttested = input.trustedHostAttested === true;
  const peerTrusted = credsValid && clientUidTrusted && clientExeTrusted && trustedHostAttested;

  // Positive verification: secretStoreDir MUST be provided, absolute, real directory (non-symlink),
  // mode 0700 (no group/world bits), owned by broker UID and distinct from peer UID.
  let secretStorageIsolated = false;
  if (
    distinctPrincipal
    && brokerPrincipalMatches
    && typeof input.secretStoreDir === 'string'
    && path.isAbsolute(input.secretStoreDir)
  ) {
    const statFn = input.statSecretStoreDir ?? defaultStatSecretStoreDir;
    const st = statFn(input.secretStoreDir);
    if (st && st.isDirectory && !st.isSymbolicLink) {
      const ownerOnly = (st.mode & 0o077) === 0;
      const ownedByBroker = st.uid === input.selfCred.uid && st.uid !== input.peerCred.uid;
      secretStorageIsolated = ownerOnly && ownedByBroker;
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
      ? 'Linux Unix socket bidirectional SO_PEERCRED with dedicated service principal and trusted host attestation verified'
      : 'Linux real OS principal isolation not verified (missing positive evidence, same-UID, or untrusted peer)',
  });

  const coreCheck = verifyIsolationBoundary(evidence);

  if (!coreCheck.allowed) {
    const reason: PeerIsolationDecision['reason'] =
      platform !== 'linux'
        ? 'unsupported'
        : distinctPrincipal && brokerPrincipalMatches && secretStorageIsolated && !peerTrusted
          ? 'peer_untrusted'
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
  readonly helperBinaryPath: string;
  readonly onRequest: (input: {
    readonly payload: string;
    readonly peerCred: KernelPeerCredentials;
    readonly selfCred: KernelPeerCredentials;
  }) => Promise<string> | string;
}): Promise<LinuxPeerCredServerHandle> {
  if (!isUsableHelperBinary(options.helperBinaryPath)) {
    throw new Error('linux_peercred_helper_unavailable');
  }

  const args = ['server', options.socketPath];
  if (options.socketModeOctal) {
    args.push('--mode', options.socketModeOctal);
  }

  const child: ChildProcessWithoutNullStreams = spawn(options.helperBinaryPath, args, {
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
    const onClose = (code: number | null) => {
      clearTimeout(timer);
      reject(new Error(`linux_peercred_server_exited:${String(code)}`));
    };

    child.once('error', onError);
    child.once('close', onClose);

    rl.once('line', (line) => {
      clearTimeout(timer);
      child.off('error', onError);
      child.off('close', onClose);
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
  // Never auto-compile from PATH; require an explicit pre-provisioned binary.
  if (!isUsableHelperBinary(options.helperBinaryPath)) {
    return { ok: false, code: 'helper_unavailable' };
  }

  // Fail-closed default: forbid same-UID server AND require pinned expected server UID.
  const forbidSameUid = options.forbidSameUid ?? true;
  if (forbidSameUid) {
    const selfUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (!isValidUid(options.expectServerUid) || (selfUid !== undefined && options.expectServerUid === selfUid)) {
      return { ok: false, code: 'missing_expected_server_uid' };
    }
  }

  const args = ['client', options.socketPath];
  if (forbidSameUid) {
    args.push('--forbid-same-uid');
  }
  if (isValidUid(options.expectServerUid)) {
    args.push('--expect-server-uid', String(options.expectServerUid));
  }

  return new Promise<LinuxPeerCredClientResult>((resolve) => {
    const child = spawn(options.helperBinaryPath!, args, {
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
