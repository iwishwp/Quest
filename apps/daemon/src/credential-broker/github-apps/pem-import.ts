import { createHash, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { basename } from 'node:path';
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

/**
 * Reads a user-chosen PEM file exclusively from a trusted host file picker.
 * Rejects symlinks, non-regular files, and oversized files. Never deletes or modifies the source file.
 */
export async function createTrustedPemImportFromHostSelectedFile(
  filePath: string,
): Promise<TrustedPemSource> {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '缺少宿主选择的文件路径');
  }

  let stats;
  try {
    stats = await lstat(filePath);
  } catch {
    throw new GitHubAppSecurityError('INVALID_PEM', '无法读取所选 PEM 文件');
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new GitHubAppSecurityError('UNTRUSTED_PEM_SOURCE', '拒绝导入符号链接或非普通文件');
  }
  if (stats.size <= 0 || stats.size > MAX_PEM_BYTES) {
    throw new GitHubAppSecurityError('INVALID_PEM', 'PEM 文件大小超出允许范围');
  }

  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(stats.size);
    const { bytesRead } = await handle.read(buffer, 0, stats.size, 0);
    const slice = buffer.subarray(0, bytesRead);
    const source = createTrustedPemImportFromBytes(slice, {
      sourceKind: 'host-file-dialog',
      fileNameHint: basename(filePath),
    });
    buffer.fill(0);
    return source;
  } finally {
    await handle.close();
  }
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
