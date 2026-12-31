import fs from 'node:fs';
import path from 'node:path';

export const BROKER_CLIENT_CONFIG_VERSION = 1 as const;
export const DEFAULT_LINUX_BROKER_CLIENT_CONFIG_PATH = '/etc/quest/broker-client.json';
export const MAX_BROKER_CLIENT_CONFIG_BYTES = 16 * 1024;
export const MAX_LINUX_UNIX_SOCKET_PATH_BYTES = 107;

export interface TrustedLinuxBrokerClientConfig {
  readonly version: 1;
  readonly brokerUid: number;
  readonly helperBinaryPath: string;
  readonly authSocketPath: string;
  readonly botSocketPath: string;
  /**
   * Optional socket endpoint for Daemon's `createIsolatedChangeAccess` client wiring.
   */
  readonly changeSocketPath?: string;
  /**
   * Optional socket endpoint exclusively for Desktop Main's `createIsolatedChangeDecisionClient`.
   * Must be distinct from authSocketPath, botSocketPath, and changeSocketPath.
   * Omitting this keeps decision registration disabled (fail-closed).
   */
  readonly decisionSocketPath?: string;
}

export type LinuxBrokerClientConfigRejectionReason =
  | 'platform_not_isolated'
  | 'config_missing'
  | 'invalid_config_path'
  | 'untrusted_config_parent_dir'
  | 'untrusted_config_file'
  | 'config_read_failed'
  | 'invalid_json'
  | 'invalid_schema'
  | 'unsupported_version'
  | 'unexpected_fields'
  | 'secret_content_detected'
  | 'invalid_broker_uid'
  | 'broker_uid_must_be_non_root'
  | 'same_uid_not_isolated'
  | 'invalid_helper_binary_path'
  | 'untrusted_helper_binary'
  | 'generic_or_dev_helper_rejected'
  | 'invalid_socket_path'
  | 'duplicate_socket_path'
  | 'untrusted_socket_path';

export type LinuxBrokerClientConfigLoadResult =
  | {
      readonly status: 'disabled_platform';
      readonly platform: string;
      readonly reason: 'platform_not_isolated';
    }
  | {
      readonly status: 'missing';
      readonly platform: 'linux';
      readonly configPath: string;
      readonly reason: 'config_missing';
    }
  | {
      readonly status: 'invalid';
      readonly platform: 'linux';
      readonly configPath: string;
      readonly reason: LinuxBrokerClientConfigRejectionReason;
    }
  | {
      readonly status: 'enabled';
      readonly platform: 'linux';
      readonly configPath: string;
      readonly config: TrustedLinuxBrokerClientConfig;
    };

export interface BrokerClientPathStat {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
  readonly isSocket: boolean;
  readonly mode: number;
  readonly uid: number;
  readonly size: number;
}

export interface LoadLinuxBrokerClientConfigOptions {
  readonly platform?: string;
  /**
   * Programmatic test seam only. Production callers MUST omit this so the fixed
   * admin-provisioned `/etc/quest/broker-client.json` path is always used.
   * This module NEVER reads `process.env`, `process.cwd()`, or renderer input.
   */
  readonly configPath?: string;
  readonly currentUid?: number;
  /**
   * Allowed owner UIDs for `/etc/quest/broker-client.json` and its ancestor dirs.
   * Defaults strictly to `[0]` (root).
   */
  readonly trustedConfigOwnerUids?: readonly number[];
  /**
   * Allowed owner UIDs for `helperBinaryPath` and its ancestor dirs.
   * Defaults strictly to `[0]` (root).
   */
  readonly trustedBinaryOwnerUids?: readonly number[];
  /**
   * Test seams for deterministic filesystem / ownership simulation without root.
   */
  readonly statPath?: (targetPath: string) => { readonly ok: true; readonly stat: BrokerClientPathStat } | { readonly ok: false; readonly code?: string };
  readonly readConfigFile?: (targetPath: string, maxBytes: number) => { readonly ok: true; readonly content: string } | { readonly ok: false; readonly code?: string };
  readonly readBinaryMagic?: (targetPath: string) => Buffer | undefined;
}

const ALLOWED_TOP_LEVEL_KEYS = new Set<string>([
  'version',
  'brokerUid',
  'helperBinaryPath',
  'authSocketPath',
  'botSocketPath',
  'changeSocketPath',
  'decisionSocketPath',
]);

const FORBIDDEN_PATH_PREFIXES: readonly string[] = Object.freeze([
  '/tmp/',
  '/var/tmp/',
  '/dev/shm/',
  '/home/',
  '/root/',
  '/run/user/',
  '/proc/',
  '/sys/',
]);

const FORBIDDEN_DEV_SEGMENTS = new Set<string>([
  'node_modules',
  'dist',
  'src',
  '.git',
  '.herdr',
  'worktrees',
  'tmp',
  'temp',
  '.cache',
  '.local',
]);

const FORBIDDEN_HELPER_BASENAMES = new Set<string>([
  'node',
  'nodejs',
  'electron',
  'tsx',
  'ts-node',
  'bun',
  'deno',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'python',
  'python2',
  'python3',
  'perl',
  'ruby',
  'php',
  'sh',
  'bash',
  'dash',
  'zsh',
  'fish',
  'ksh',
  'csh',
  'tcsh',
  'ash',
  'busybox',
  'env',
  'sudo',
  'su',
  'pkexec',
  'doas',
  'socat',
  'nc',
  'ncat',
  'netcat',
  'curl',
  'wget',
]);

const FORBIDDEN_HELPER_EXTENSIONS: readonly string[] = Object.freeze([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.sh',
  '.bash',
  '.py',
  '.pl',
  '.rb',
  '.php',
  '.json',
]);

const SECRET_PATTERNS: readonly RegExp[] = Object.freeze([
  /-----BEGIN\b/i,
  /(?:^|[^A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}/i,
  /(?:^|[^A-Za-z0-9])github_pat_[A-Za-z0-9_]{12,}/i,
  /(?:^|[^A-Za-z0-9])(?:qboot|qhs|qag|qat)_[A-Za-z0-9_-]{4,}/i,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
]);

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidUid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;
}

function isCanonicalAbsolutePosixPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length < 2 || value.length > 4096) return false;
  if (value.includes('\0') || value.includes('\\')) return false;
  if (!value.startsWith('/') || value.endsWith('/')) return false;
  if (path.posix.normalize(value) !== value) return false;
  const segments = value.split('/').slice(1);
  return segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

function hasForbiddenPrefixOrDevSegment(posixPath: string): boolean {
  for (const prefix of FORBIDDEN_PATH_PREFIXES) {
    if (posixPath === prefix.slice(0, -1) || posixPath.startsWith(prefix)) {
      return true;
    }
  }
  const segments = posixPath.split('/').slice(1);
  for (const seg of segments) {
    if (FORBIDDEN_DEV_SEGMENTS.has(seg.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function listAncestorDirs(posixPath: string): string[] {
  const dirs: string[] = ['/'];
  const parent = path.posix.dirname(posixPath);
  if (parent === '/') return dirs;
  const parts = parent.split('/').filter(Boolean);
  let current = '';
  for (const part of parts) {
    current += `/${part}`;
    dirs.push(current);
  }
  return dirs;
}

function defaultStatPath(
  targetPath: string,
): { readonly ok: true; readonly stat: BrokerClientPathStat } | { readonly ok: false; readonly code?: string } {
  try {
    const st = fs.lstatSync(targetPath);
    return {
      ok: true,
      stat: {
        isFile: st.isFile(),
        isDirectory: st.isDirectory(),
        isSymbolicLink: st.isSymbolicLink(),
        isSocket: st.isSocket(),
        mode: st.mode,
        uid: st.uid,
        size: st.size,
      },
    };
  } catch (err) {
    return {
      ok: false,
      code: (err as NodeJS.ErrnoException | undefined)?.code,
    };
  }
}

function readRealConfigFileNoFollow(
  targetPath: string,
  maxBytes: number,
  trustedOwnerUids: readonly number[],
): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly reason: LinuxBrokerClientConfigRejectionReason } {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(targetPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: 'untrusted_config_file' };
    }
    if (!trustedOwnerUids.includes(st.uid)) {
      return { ok: false, reason: 'untrusted_config_file' };
    }
    if ((st.mode & 0o022) !== 0) {
      return { ok: false, reason: 'untrusted_config_file' };
    }
    if (st.size <= 0 || st.size > maxBytes) {
      return { ok: false, reason: 'untrusted_config_file' };
    }

    const buf = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total === 0 || total > maxBytes) {
      return { ok: false, reason: 'untrusted_config_file' };
    }
    return { ok: true, content: buf.subarray(0, total).toString('utf8') };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return { ok: false, reason: 'config_missing' };
    }
    if (code === 'ELOOP' || code === 'EISDIR') {
      return { ok: false, reason: 'untrusted_config_file' };
    }
    return { ok: false, reason: 'config_read_failed' };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function readRealBinaryMagicNoFollow(
  targetPath: string,
  trustedOwnerUids: readonly number[],
): { readonly ok: true; readonly magic: Buffer } | { readonly ok: false; readonly reason: LinuxBrokerClientConfigRejectionReason } {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(targetPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: 'untrusted_helper_binary' };
    }
    if (!trustedOwnerUids.includes(st.uid)) {
      return { ok: false, reason: 'untrusted_helper_binary' };
    }
    if ((st.mode & 0o022) !== 0 || (st.mode & 0o6000) !== 0 || (st.mode & 0o111) === 0) {
      return { ok: false, reason: 'untrusted_helper_binary' };
    }
    const buf = Buffer.alloc(4);
    const n = fs.readSync(fd, buf, 0, 4, 0);
    if (n < 4) {
      return { ok: false, reason: 'untrusted_helper_binary' };
    }
    return { ok: true, magic: buf };
  } catch {
    return { ok: false, reason: 'untrusted_helper_binary' };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function validateHelperBinary(
  helperPath: unknown,
  trustedBinaryOwnerUids: readonly number[],
  statPath: NonNullable<LoadLinuxBrokerClientConfigOptions['statPath']>,
  readBinaryMagic?: LoadLinuxBrokerClientConfigOptions['readBinaryMagic'],
  useRealFs: boolean = true,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: LinuxBrokerClientConfigRejectionReason } {
  if (!isCanonicalAbsolutePosixPath(helperPath)) {
    return { ok: false, reason: 'invalid_helper_binary_path' };
  }
  if (hasForbiddenPrefixOrDevSegment(helperPath)) {
    return { ok: false, reason: 'generic_or_dev_helper_rejected' };
  }

  const base = path.posix.basename(helperPath).toLowerCase();
  if (FORBIDDEN_HELPER_BASENAMES.has(base)) {
    return { ok: false, reason: 'generic_or_dev_helper_rejected' };
  }
  for (const ext of FORBIDDEN_HELPER_EXTENSIONS) {
    if (base.endsWith(ext)) {
      return { ok: false, reason: 'generic_or_dev_helper_rejected' };
    }
  }

  for (const ancestor of listAncestorDirs(helperPath)) {
    const res = statPath(ancestor);
    if (!res.ok) {
      return { ok: false, reason: 'untrusted_helper_binary' };
    }
    const st = res.stat;
    if (
      st.isSymbolicLink
      || !st.isDirectory
      || !trustedBinaryOwnerUids.includes(st.uid)
      || (st.mode & 0o022) !== 0
    ) {
      return { ok: false, reason: 'untrusted_helper_binary' };
    }
  }

  const binStatRes = statPath(helperPath);
  if (!binStatRes.ok) {
    return { ok: false, reason: 'untrusted_helper_binary' };
  }
  const binStat = binStatRes.stat;
  if (
    binStat.isSymbolicLink
    || !binStat.isFile
    || !trustedBinaryOwnerUids.includes(binStat.uid)
    || (binStat.mode & 0o022) !== 0
    || (binStat.mode & 0o6000) !== 0
    || (binStat.mode & 0o111) === 0
  ) {
    return { ok: false, reason: 'untrusted_helper_binary' };
  }

  let magic: Buffer | undefined;
  if (readBinaryMagic) {
    magic = readBinaryMagic(helperPath);
  } else if (useRealFs) {
    const realMagic = readRealBinaryMagicNoFollow(helperPath, trustedBinaryOwnerUids);
    if (!realMagic.ok) {
      return realMagic;
    }
    magic = realMagic.magic;
  }

  if (magic !== undefined) {
    if (magic.length >= 2 && magic[0] === 0x23 && magic[1] === 0x21) {
      // Reject `#!` shebang scripts masquerading as a native SO_PEERCRED helper binary.
      return { ok: false, reason: 'generic_or_dev_helper_rejected' };
    }
    if (magic.length < 4 || !magic.subarray(0, 4).equals(ELF_MAGIC)) {
      return { ok: false, reason: 'untrusted_helper_binary' };
    }
  }

  return { ok: true, value: helperPath };
}

function validateSocketPath(
  socketPath: unknown,
  brokerUid: number,
  currentUid: number,
  trustedRootUids: readonly number[],
  statPath: NonNullable<LoadLinuxBrokerClientConfigOptions['statPath']>,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: LinuxBrokerClientConfigRejectionReason } {
  if (!isCanonicalAbsolutePosixPath(socketPath)) {
    return { ok: false, reason: 'invalid_socket_path' };
  }
  if (Buffer.byteLength(socketPath, 'utf8') > MAX_LINUX_UNIX_SOCKET_PATH_BYTES) {
    return { ok: false, reason: 'invalid_socket_path' };
  }
  if (hasForbiddenPrefixOrDevSegment(socketPath)) {
    return { ok: false, reason: 'untrusted_socket_path' };
  }

  const allowedParentUids = new Set<number>([...trustedRootUids, brokerUid]);
  for (const ancestor of listAncestorDirs(socketPath)) {
    const res = statPath(ancestor);
    if (!res.ok) {
      if (res.code === 'ENOENT') {
        // Broker service RuntimeDirectory (e.g. /run/quest-broker) may be absent while stopped.
        break;
      }
      return { ok: false, reason: 'untrusted_socket_path' };
    }
    const st = res.stat;
    if (
      st.isSymbolicLink
      || !st.isDirectory
      || (st.mode & 0o022) !== 0
      || !allowedParentUids.has(st.uid)
      || st.uid === currentUid
    ) {
      return { ok: false, reason: 'untrusted_socket_path' };
    }
  }

  const sockStatRes = statPath(socketPath);
  if (sockStatRes.ok) {
    const st = sockStatRes.stat;
    if (
      st.isSymbolicLink
      || !st.isSocket
      || st.uid !== brokerUid
      || st.uid === currentUid
    ) {
      return { ok: false, reason: 'untrusted_socket_path' };
    }
  } else if (sockStatRes.code !== 'ENOENT' && sockStatRes.code !== 'ENOTDIR') {
    return { ok: false, reason: 'untrusted_socket_path' };
  }

  return { ok: true, value: socketPath };
}

/**
 * Loads and strictly validates the admin-provisioned non-secret Linux broker
 * client configuration (`/etc/quest/broker-client.json`).
 *
 * Security invariants:
 * - Zero dependency on broker host, daemon server, store, or Electron.
 * - Disabled on Windows/macOS/other platforms where OS isolation is not verified.
 * - NEVER reads `process.env`, `process.cwd()`, or renderer-provided paths.
 * - Rejects symlinks, non-root config/binary ownership, group/world-writable dirs/files,
 *   path traversal, generic Node/shell/script/dev helper impersonation, and same-UID brokers.
 * - Distinguishes `missing` (keeps original pre-broker behavior) from `invalid`
 *   (tampered/misconfigured config -> fail closed, never fall back to personal identity).
 */
export function loadLinuxBrokerClientConfig(
  options: LoadLinuxBrokerClientConfigOptions = {},
): LinuxBrokerClientConfigLoadResult {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') {
    return Object.freeze({
      status: 'disabled_platform',
      platform,
      reason: 'platform_not_isolated',
    });
  }

  const configPath = options.configPath ?? DEFAULT_LINUX_BROKER_CLIENT_CONFIG_PATH;
  if (!isCanonicalAbsolutePosixPath(configPath)) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'invalid_config_path',
    });
  }

  const currentUid = options.currentUid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  if (!isValidUid(currentUid)) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'invalid_broker_uid',
    });
  }

  const trustedConfigOwnerUids = options.trustedConfigOwnerUids ?? [0];
  const trustedBinaryOwnerUids = options.trustedBinaryOwnerUids ?? [0];
  const statPath = options.statPath ?? defaultStatPath;
  const useRealFs = !options.statPath && !options.readConfigFile;

  // 1. Walk ancestors first to detect missing directory tree, symlink substitution,
  //    or an untrusted dedicated config directory (e.g. `/etc/quest` existing with 0777
  //    or non-root ownership). Upper system ancestors (`/`, `/etc`) defer UID/mode
  //    enforcement until a config file is observed so user-namespace containers where
  //    `/etc/quest` is absent still report `missing`.
  const dedicatedParentDir = path.posix.dirname(configPath);
  const ancestorStats: BrokerClientPathStat[] = [];
  for (const ancestor of listAncestorDirs(configPath)) {
    const res = statPath(ancestor);
    if (!res.ok) {
      if (res.code === 'ENOENT') {
        return Object.freeze({
          status: 'missing',
          platform: 'linux',
          configPath,
          reason: 'config_missing',
        });
      }
      return Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath,
        reason: 'untrusted_config_parent_dir',
      });
    }
    if (res.stat.isSymbolicLink || !res.stat.isDirectory) {
      return Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath,
        reason: 'untrusted_config_parent_dir',
      });
    }
    if (
      ancestor === dedicatedParentDir
      && dedicatedParentDir !== '/'
      && (!trustedConfigOwnerUids.includes(res.stat.uid) || (res.stat.mode & 0o022) !== 0)
    ) {
      return Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath,
        reason: 'untrusted_config_parent_dir',
      });
    }
    ancestorStats.push(res.stat);
  }

  // 2. Check whether the config file itself exists before enforcing upper-ancestor UID/mode.
  const initialFileStat = statPath(configPath);
  if (!initialFileStat.ok) {
    if (initialFileStat.code === 'ENOENT') {
      return Object.freeze({
        status: 'missing',
        platform: 'linux',
        configPath,
        reason: 'config_missing',
      });
    }
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'untrusted_config_file',
    });
  }
  if (initialFileStat.stat.isSymbolicLink) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'untrusted_config_file',
    });
  }

  for (const st of ancestorStats) {
    if (!trustedConfigOwnerUids.includes(st.uid) || (st.mode & 0o022) !== 0) {
      return Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath,
        reason: 'untrusted_config_parent_dir',
      });
    }
  }

  // 3. Validate and read the config file itself (NOFOLLOW on real FS to prevent TOCTOU).
  //    Because step 2 already observed `configPath` existing, any subsequent disappearance
  //    (ENOENT) is treated as `invalid` (`config_read_failed`), NEVER `missing`.
  let rawText: string;
  if (useRealFs) {
    const readRes = readRealConfigFileNoFollow(
      configPath,
      MAX_BROKER_CLIENT_CONFIG_BYTES,
      trustedConfigOwnerUids,
    );
    if (!readRes.ok) {
      return Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath,
        reason: readRes.reason === 'config_missing' ? 'config_read_failed' : readRes.reason,
      });
    }
    rawText = readRes.content;
  } else {
    const st = initialFileStat.stat;
    if (
      st.isSymbolicLink
      || !st.isFile
      || !trustedConfigOwnerUids.includes(st.uid)
      || (st.mode & 0o022) !== 0
      || st.size <= 0
      || st.size > MAX_BROKER_CLIENT_CONFIG_BYTES
    ) {
      return Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath,
        reason: 'untrusted_config_file',
      });
    }

    const readRes = options.readConfigFile
      ? options.readConfigFile(configPath, MAX_BROKER_CLIENT_CONFIG_BYTES)
      : (() => {
          try {
            return { ok: true as const, content: fs.readFileSync(configPath, 'utf8') };
          } catch (err) {
            return { ok: false as const, code: (err as NodeJS.ErrnoException | undefined)?.code };
          }
        })();
    if (!readRes.ok) {
      return Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath,
        reason: 'config_read_failed',
      });
    }
    if (Buffer.byteLength(readRes.content, 'utf8') > MAX_BROKER_CLIENT_CONFIG_BYTES) {
      return Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath,
        reason: 'untrusted_config_file',
      });
    }
    rawText = readRes.content;
  }

  // 3. Reject accidental secret material in non-secret config.
  if (SECRET_PATTERNS.some((pattern) => pattern.test(rawText))) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'secret_content_detected',
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'invalid_json',
    });
  }

  if (!isPlainRecord(parsed)) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'invalid_schema',
    });
  }

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      return Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath,
        reason: 'unexpected_fields',
      });
    }
  }

  if (parsed.version !== BROKER_CLIENT_CONFIG_VERSION) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'unsupported_version',
    });
  }

  if (!isValidUid(parsed.brokerUid)) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'invalid_broker_uid',
    });
  }
  if (parsed.brokerUid === 0) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'broker_uid_must_be_non_root',
    });
  }
  if (parsed.brokerUid === currentUid) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'same_uid_not_isolated',
    });
  }

  const helperRes = validateHelperBinary(
    parsed.helperBinaryPath,
    trustedBinaryOwnerUids,
    statPath,
    options.readBinaryMagic,
    useRealFs,
  );
  if (!helperRes.ok) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: helperRes.reason,
    });
  }

  const authSockRes = validateSocketPath(
    parsed.authSocketPath,
    parsed.brokerUid,
    currentUid,
    trustedConfigOwnerUids,
    statPath,
  );
  if (!authSockRes.ok) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: authSockRes.reason,
    });
  }

  const botSockRes = validateSocketPath(
    parsed.botSocketPath,
    parsed.brokerUid,
    currentUid,
    trustedConfigOwnerUids,
    statPath,
  );
  if (!botSockRes.ok) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: botSockRes.reason,
    });
  }

  let changeSocketPath: string | undefined;
  if (parsed.changeSocketPath !== undefined) {
    const changeSockRes = validateSocketPath(
      parsed.changeSocketPath,
      parsed.brokerUid,
      currentUid,
      trustedConfigOwnerUids,
      statPath,
    );
    if (!changeSockRes.ok) {
      return Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath,
        reason: changeSockRes.reason,
      });
    }
    changeSocketPath = changeSockRes.value;
  }

  let decisionSocketPath: string | undefined;
  if (parsed.decisionSocketPath !== undefined) {
    const decisionSockRes = validateSocketPath(
      parsed.decisionSocketPath,
      parsed.brokerUid,
      currentUid,
      trustedConfigOwnerUids,
      statPath,
    );
    if (!decisionSockRes.ok) {
      return Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath,
        reason: decisionSockRes.reason,
      });
    }
    decisionSocketPath = decisionSockRes.value;
  }

  const socketSet = new Set<string>([authSockRes.value, botSockRes.value]);
  if (socketSet.size < 2) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'duplicate_socket_path',
    });
  }
  if (changeSocketPath !== undefined) {
    if (socketSet.has(changeSocketPath)) {
      return Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath,
        reason: 'duplicate_socket_path',
      });
    }
    socketSet.add(changeSocketPath);
  }
  if (decisionSocketPath !== undefined && socketSet.has(decisionSocketPath)) {
    return Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath,
      reason: 'duplicate_socket_path',
    });
  }

  const config: TrustedLinuxBrokerClientConfig = Object.freeze({
    version: 1,
    brokerUid: parsed.brokerUid,
    helperBinaryPath: helperRes.value,
    authSocketPath: authSockRes.value,
    botSocketPath: botSockRes.value,
    ...(changeSocketPath !== undefined ? { changeSocketPath } : {}),
    ...(decisionSocketPath !== undefined ? { decisionSocketPath } : {}),
  });

  return Object.freeze({
    status: 'enabled',
    platform: 'linux',
    configPath,
    config,
  });
}

/**
 * Formats a concise, non-secret diagnostic summary for startup logs.
 */
export function describeLinuxBrokerClientConfigStatus(
  result: LinuxBrokerClientConfigLoadResult,
): string {
  switch (result.status) {
    case 'disabled_platform':
      return `disabled (platform=${result.platform}, reason=${result.reason})`;
    case 'missing':
      return `not configured (${result.configPath} absent; keeping default fail-closed behavior)`;
    case 'invalid':
      return `rejected (${result.configPath} failed trust validation: ${result.reason}; failing closed without fallback)`;
    case 'enabled':
      return `enabled (brokerUid=${result.config.brokerUid}, changeSocket=${result.config.changeSocketPath ? 'configured' : 'unconfigured'}, decisionSocket=${result.config.decisionSocketPath ? 'configured' : 'unconfigured'})`;
  }
}
