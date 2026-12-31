import { createHash, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import path, { basename } from 'node:path';
import { GitHubAppSecurityError } from './types.js';

const TRUSTED_PEM_BRAND = Symbol('quest.github-app.trusted-pem-source');
const MAX_PEM_BYTES = 64 * 1024;
const MIN_RSA_MODULUS_BITS = 2048;

export type TrustedPemSourceKind = 'host-file-dialog' | 'manifest-exchange';

export interface TrustedPemSource {
  readonly [TRUSTED_PEM_BRAND]: true;
  readonly sourceKind: TrustedPemSourceKind;
  readonly fileNameHint?: string;
  readonly shouldRemindUserToHandleDownload: boolean;
  readonly readBytes: () => Promise<Buffer>;
}

export interface ImportedPrivateKey {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly publicKeyFingerprint: string;
  readonly modulusLength: number;
  readonly sourceKind: TrustedPemSourceKind;
  readonly shouldRemindUserToHandleDownload: boolean;
  toJSON(): { readonly publicKeyFingerprint: string; readonly modulusLength: number };
}

export function isTrustedPemSource(value: unknown): value is TrustedPemSource {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[TRUSTED_PEM_BRAND] === true &&
    typeof (value as TrustedPemSource).readBytes === 'function'
  );
}

/**
 * Called ONLY by the trusted host layer (e.g. OS file dialog or manifest code exchange).
 * Never expose a wrapper that accepts an arbitrary file path from a model or Agent.
 */
export function createTrustedPemImportFromBytes(
  pemInput: Uint8Array | string,
  options: {
    readonly sourceKind: TrustedPemSourceKind;
    readonly fileNameHint?: string;
  },
): TrustedPemSource {
  const snapshot = Buffer.isBuffer(pemInput)
    ? Buffer.from(pemInput)
    : typeof pemInput === 'string'
      ? Buffer.from(pemInput, 'utf8')
      : Buffer.from(pemInput);

  let consumed = false;
  return Object.freeze({
    [TRUSTED_PEM_BRAND]: true as const,
    sourceKind: options.sourceKind,
    fileNameHint: options.fileNameHint,
    shouldRemindUserToHandleDownload: options.sourceKind === 'host-file-dialog',
    async readBytes(): Promise<Buffer> {
      if (consumed) {
        throw new GitHubAppSecurityError(
          'UNTRUSTED_PEM_SOURCE',
          '一次性 PEM 导入源已消费，请重新通过宿主选择器导入',
        );
      }
      consumed = true;
      const copy = Buffer.from(snapshot);
      snapshot.fill(0);
      return copy;
    },
  });
}

export interface ProtectedPemImportFileOptions {
  /**
   * Optional absolute path to a broker-owned `0700` staging directory.
   * When set, `filePath` MUST reside inside this directory (no symlink or `..` escape).
   */
  readonly allowedBaseDir?: string;
  /**
   * Expected POSIX UID owning the protected import file (and `allowedBaseDir` if set).
   * Defaults to `process.getuid()` on POSIX platforms.
   */
  readonly expectedOwnerUid?: number;
  /**
   * When `true` (default), rejects any group/other permission bits (`(mode & 0o077) !== 0`)
   * on POSIX so overly permissive or world-readable PEM files are never accepted.
   */
  readonly requireStrictPrivateMode?: boolean;
  /**
   * Optional cleanup flag for one-time broker-owned staging copies. Defaults to `false`.
   * Never deletes the user's original downloaded file; only allowed when `allowedBaseDir` is set.
   * When `true`:
   * - `filePath` MUST be a direct `.pem` child of `allowedBaseDir` (subdirectories rejected).
   * - File mode MUST be strictly `0600` (rejects `0700`, `0400`, `0000`, `0644`, etc.).
   * - File contents MUST validate as an unencrypted >=2048-bit RSA PEM BEFORE unlinking.
   * - Re-verifies same `(dev, ino)` non-symlink identity before `unlink` and reports cleanup failure.
   */
  readonly deleteStagingFileAfterRead?: boolean;
  /**
   * Optional callback invoked if post-read staging file cleanup fails.
   */
  readonly onStagingCleanupError?: (error: unknown) => void;
}

interface ReadRegularPemResult {
  readonly source: TrustedPemSource;
  readonly dev: number;
  readonly ino: number;
}

function assertValidRsaPemBuffer(raw: Buffer): void {
  if (raw.length === 0 || raw.length > MAX_PEM_BYTES) {
    throw new GitHubAppSecurityError('INVALID_PEM', 'PEM 内容大小无效');
  }
  const text = raw.toString('utf8');
  if (text.includes('ENCRYPTED PRIVATE KEY') || text.includes('Proc-Type: 4,ENCRYPTED')) {
    throw new GitHubAppSecurityError(
      'INVALID_PEM',
      '不支持加密口令保护的 PEM，请在 GitHub App 设置生成标准未加密 RSA 私钥',
    );
  }
  if (!/-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(text) || !/-----END (?:RSA )?PRIVATE KEY-----/.test(text)) {
    throw new GitHubAppSecurityError('INVALID_PEM', '文件内容不是有效的 GitHub App RSA 私钥 PEM');
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: raw, format: 'pem' });
  } catch {
    throw new GitHubAppSecurityError('INVALID_PEM', '无法解析 RSA 私钥 PEM，请确认文件完整');
  }
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'rsa') {
    throw new GitHubAppSecurityError('INVALID_PEM', 'GitHub App 凭据仅支持 RSA 私钥');
  }
  const modulusLength = privateKey.asymmetricKeyDetails?.modulusLength ?? 0;
  if (modulusLength < MIN_RSA_MODULUS_BITS) {
    throw new GitHubAppSecurityError('INVALID_PEM', 'RSA 私钥长度不足 2048 位，已拒绝导入');
  }
}

async function readRegularPemFileNoFollow(
  filePath: string,
  options?: {
    readonly expectedOwnerUid?: number;
    readonly requireStrictPrivateMode?: boolean;
    readonly requireExact0600Mode?: boolean;
    readonly validatePemBeforeReturn?: boolean;
  },
): Promise<ReadRegularPemResult> {
  if (typeof filePath !== 'string' || !filePath.trim() || !path.isAbsolute(filePath)) {
    throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '导入的 PEM 文件路径必须为绝对路径');
  }

  // Pre-check with lstat for platforms where O_NOFOLLOW is unavailable (e.g. Windows).
  let preStat;
  try {
    preStat = await lstat(filePath);
  } catch {
    throw new GitHubAppSecurityError('INVALID_PEM', '无法读取所选 PEM 文件');
  }
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '拒绝导入符号链接或非普通文件');
  }

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(filePath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '拒绝导入符号链接或非普通文件');
    }
    throw new GitHubAppSecurityError('INVALID_PEM', '无法读取所选 PEM 文件');
  }

  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '拒绝导入符号链接或非普通文件');
    }
    if (process.platform !== 'win32') {
      const filePerm = stats.mode & 0o777;
      if (options?.requireExact0600Mode) {
        if (filePerm !== 0o600) {
          throw new GitHubAppSecurityError(
            'UNTRUSTED_PEM_SOURCE',
            '暂存 PEM 导入副本权限必须严格为 0600，已拒绝读取与清理',
          );
        }
      } else if (options?.requireStrictPrivateMode && filePerm !== 0o600 && filePerm !== 0o400) {
        throw new GitHubAppSecurityError(
          'UNTRUSTED_PEM_SOURCE',
          '受保护 PEM 导入源权限不合规（仅允许 0600/0400，禁止 0000、执行位或组/他人权限）',
        );
      }
      if (options?.expectedOwnerUid !== undefined && stats.uid !== options.expectedOwnerUid) {
        throw new GitHubAppSecurityError(
          'UNTRUSTED_PEM_SOURCE',
          '受保护 PEM 导入源属主与受信服务账号不一致，已拒绝读取',
        );
      }
    }
    if (stats.size <= 0 || stats.size > MAX_PEM_BYTES) {
      throw new GitHubAppSecurityError('INVALID_PEM', 'PEM 文件大小超出允许范围');
    }

    const buffer = Buffer.alloc(stats.size);
    try {
      const { bytesRead } = await handle.read(buffer, 0, stats.size, 0);
      const slice = buffer.subarray(0, bytesRead);
      if (options?.validatePemBeforeReturn) {
        assertValidRsaPemBuffer(slice);
      }
      const source = createTrustedPemImportFromBytes(slice, {
        sourceKind: 'host-file-dialog',
        fileNameHint: basename(filePath),
      });
      return {
        source,
        dev: stats.dev,
        ino: stats.ino,
      };
    } finally {
      buffer.fill(0);
    }
  } finally {
    await handle.close();
  }
}

/**
 * Reads a user-chosen PEM file exclusively from a trusted host file picker.
 * Rejects relative paths, symlinks (with O_NOFOLLOW + fstat), non-regular files,
 * and oversized files. Never deletes or modifies the source file.
 */
export async function createTrustedPemImportFromHostSelectedFile(
  filePath: string,
): Promise<TrustedPemSource> {
  const { source } = await readRegularPemFileNoFollow(filePath);
  return source;
}

/**
 * Reads a broker-protected PEM import source strictly inside the trusted isolated service.
 * Enforces:
 * - Absolute path, non-symlink (`O_NOFOLLOW` + `fstat`), regular file, size limit.
 * - On POSIX: strict private permissions (`0600`/`0400`) and broker UID ownership
 *   so importing never requires broadening the original `.pem` file's permissions.
 * - Optional `allowedBaseDir` confinement (must itself be a non-symlink `0700` dir
 *   owned by `expectedOwnerUid`).
 */
export async function createTrustedPemImportFromProtectedFile(
  filePath: string,
  options: ProtectedPemImportFileOptions = {},
): Promise<TrustedPemSource> {
  const expectedOwnerUid =
    options.expectedOwnerUid
    ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  const requireStrictPrivateMode = options.requireStrictPrivateMode ?? true;

  if (options.deleteStagingFileAfterRead && !options.allowedBaseDir) {
    throw new GitHubAppSecurityError(
      'UNTRUSTED_PEM_SOURCE',
      '仅允许在受限 staging 目录内启用读取后清理，禁止删除原文件',
    );
  }

  if (typeof filePath !== 'string' || !filePath.trim() || !path.isAbsolute(filePath)) {
    throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '受保护 PEM 导入路径必须为绝对路径');
  }

  if (options.allowedBaseDir !== undefined) {
    if (!path.isAbsolute(options.allowedBaseDir)) {
      throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '受保护导入目录必须为绝对路径');
    }
    let dirStat;
    try {
      dirStat = await lstat(options.allowedBaseDir);
    } catch {
      throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '受保护导入目录不存在或不可访问');
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '受保护导入目录不得为符号链接或非目录');
    }
    if (process.platform !== 'win32') {
      if ((dirStat.mode & 0o777) !== 0o700) {
        throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '受保护导入目录权限必须严格为 0700');
      }
      if (expectedOwnerUid !== undefined && dirStat.uid !== expectedOwnerUid) {
        throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '受保护导入目录属主与受信服务账号不一致');
      }
    }

    const canonicalBase = await realpath(options.allowedBaseDir);
    const parentDir = path.dirname(filePath);
    let canonicalParent: string;
    try {
      canonicalParent = await realpath(parentDir);
    } catch {
      throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '受保护导入文件父目录不可访问');
    }
    const relative = path.relative(canonicalBase, canonicalParent);
    if (options.deleteStagingFileAfterRead) {
      // Staging mode: ONLY direct `.pem` files immediately inside `allowedBaseDir` (no subdirectories).
      const fileName = basename(filePath);
      if (
        relative !== ''
        || !fileName.toLowerCase().endsWith('.pem')
        || fileName.startsWith('.')
        || fileName.length <= 4
      ) {
        throw new GitHubAppSecurityError(
          'UNTRUSTED_PEM_SOURCE',
          '暂存导入仅允许专用暂存目录直属的合规 .pem 文件，拒绝子目录或非 .pem 文件',
        );
      }
    } else if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '受保护导入文件超出允许的导入目录边界');
    }
  }

  const readResult = await readRegularPemFileNoFollow(filePath, {
    expectedOwnerUid,
    requireStrictPrivateMode,
    requireExact0600Mode: options.deleteStagingFileAfterRead === true,
    validatePemBeforeReturn: options.deleteStagingFileAfterRead === true,
  });

  if (options.deleteStagingFileAfterRead) {
    // Verify the path still points to the exact same regular non-symlink file (same dev+ino)
    // before unlinking, preventing TOCTOU file-replacement deletion.
    let currentStat;
    try {
      currentStat = await lstat(filePath);
    } catch (error) {
      options.onStagingCleanupError?.(error);
      throw new GitHubAppSecurityError(
        'ISOLATION_UNAVAILABLE',
        '暂存 PEM 文件清理前校验失败，无法确认原文件未被替换',
      );
    }
    if (
      currentStat.isSymbolicLink()
      || !currentStat.isFile()
      || currentStat.dev !== readResult.dev
      || currentStat.ino !== readResult.ino
    ) {
      throw new GitHubAppSecurityError(
        'UNTRUSTED_PEM_SOURCE',
        '暂存 PEM 文件在读取期间被替换，已中止清理并拒绝导入',
      );
    }
    try {
      await unlink(filePath);
    } catch (error) {
      options.onStagingCleanupError?.(error);
      throw new GitHubAppSecurityError(
        'ISOLATION_UNAVAILABLE',
        '已读取暂存 PEM 但清理暂存副本失败，请检查暂存目录权限',
      );
    }
  }

  return readResult.source;
}

export async function importTrustedPem(source: unknown): Promise<ImportedPrivateKey> {
  if (!isTrustedPemSource(source)) {
    throw new GitHubAppSecurityError(
      'UNTRUSTED_PEM_SOURCE',
      '仅允许经受信宿主导入 PEM，拒绝模型或普通客户端提供的任意路径或原始文本',
    );
  }

  const raw = await source.readBytes();
  try {
    if (raw.length === 0 || raw.length > MAX_PEM_BYTES) {
      throw new GitHubAppSecurityError('INVALID_PEM', 'PEM 内容大小无效');
    }

    const text = raw.toString('utf8');
    if (text.includes('ENCRYPTED PRIVATE KEY') || text.includes('Proc-Type: 4,ENCRYPTED')) {
      throw new GitHubAppSecurityError(
        'INVALID_PEM',
        '不支持加密口令保护的 PEM，请在 GitHub App 设置生成标准未加密 RSA 私钥',
      );
    }
    if (!/-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(text) || !/-----END (?:RSA )?PRIVATE KEY-----/.test(text)) {
      throw new GitHubAppSecurityError('INVALID_PEM', '文件内容不是有效的 GitHub App RSA 私钥 PEM');
    }

    let privateKey: KeyObject;
    try {
      privateKey = createPrivateKey({ key: raw, format: 'pem' });
    } catch {
      throw new GitHubAppSecurityError('INVALID_PEM', '无法解析 RSA 私钥 PEM，请确认文件完整');
    }

    if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'rsa') {
      throw new GitHubAppSecurityError('INVALID_PEM', 'GitHub App 凭据仅支持 RSA 私钥');
    }

    const modulusLength = privateKey.asymmetricKeyDetails?.modulusLength ?? 0;
    if (modulusLength < MIN_RSA_MODULUS_BITS) {
      throw new GitHubAppSecurityError('INVALID_PEM', 'RSA 私钥长度不足 2048 位，已拒绝导入');
    }

    const publicKey = createPublicKey(privateKey);
    const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
    const publicKeyFingerprint = `sha256:${createHash('sha256').update(spkiDer).digest('hex')}`;

    return Object.freeze({
      privateKey,
      publicKey,
      publicKeyFingerprint,
      modulusLength,
      sourceKind: source.sourceKind,
      shouldRemindUserToHandleDownload: source.shouldRemindUserToHandleDownload,
      toJSON() {
        return { publicKeyFingerprint, modulusLength };
      },
    });
  } finally {
    raw.fill(0);
  }
}
