import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { assertIsolationBoundary } from './policy.js';
import {
  GitHubAppsCredentialService,
  type GitHubAppsCredentialServiceOptions,
} from './service.js';
import {
  GitHubAppBindingStore,
  type GitHubAppBindingPersistence,
  type PersistedGitHubAppBindingRecord,
} from './store.js';
import {
  GitHubAppSecurityError,
  type GitHubAppBindingMetadata,
  type GitHubHttpClient,
  type PlatformIsolationContext,
} from './types.js';

const DEFAULT_STORE_FILENAME = 'github-apps-bindings.enc.json';
const STORE_AAD_PREFIX = 'quest-credential-broker:github-apps-store:v1:';
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const AES_256_KEY_BYTES = 32;
const MAX_STORE_FILE_BYTES = 4 * 1024 * 1024;
const SAFE_FILENAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

interface EncryptedBotStoreEnvelope {
  readonly version: 1;
  readonly alg: 'aes-256-gcm';
  readonly revision: number;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

interface SerializedBotBindingRecord {
  readonly metadata: GitHubAppBindingMetadata;
  readonly privateKeyPkcs8Pem?: string;
}

export interface ProtectedGitHubAppBindingPersistenceOptions {
  /**
   * Absolute path to a broker-owned, non-symlink `0700` directory.
   */
  readonly secretStoreDir: string;
  /**
   * Direct 32-byte AES-256 master key (e.g. from systemd LoadCredential or test harness).
   * Mutually exclusive with `masterKeyFile`.
   */
  readonly masterKey?: Buffer;
  /**
   * Absolute path to a `0600` broker-owned keyfile (raw 32 bytes, 64-char hex, or base64).
   * Mutually exclusive with `masterKey`.
   */
  readonly masterKeyFile?: string;
  /**
   * Expected POSIX owner UID of `secretStoreDir`, `masterKeyFile`, and store file.
   * Defaults to `process.getuid()` on POSIX platforms.
   */
  readonly expectedOwnerUid?: number;
  /**
   * Optional override for the encrypted store filename inside `secretStoreDir`.
   * Defaults to `github-apps-bindings.enc.json`.
   */
  readonly storeFileName?: string;
}

export interface ProtectedGitHubAppBindingStoreOptions
  extends ProtectedGitHubAppBindingPersistenceOptions {
  readonly onInvalidate?: (bindingId: string) => void;
}

export interface ProtectedGitHubAppsCredentialServiceOptions
  extends ProtectedGitHubAppBindingPersistenceOptions {
  readonly isolation: PlatformIsolationContext;
  readonly http: GitHubHttpClient;
  readonly now?: () => number;
}

function buildAad(revision: number): Buffer {
  return Buffer.from(`${STORE_AAD_PREFIX}${revision}`, 'utf8');
}

function assertSafeStoreFileName(fileName: string): string {
  if (!SAFE_FILENAME_PATTERN.test(fileName) || fileName === '.' || fileName === '..') {
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储文件名不合法');
  }
  return fileName;
}

function assertStrictOwnerAndMode(
  targetPath: string,
  expectedKind: 'dir' | 'file',
  expectedOwnerUid: number | undefined,
  errorCode: 'STORE_CORRUPTED' | 'STORE_PERSIST_FAILED' = 'STORE_CORRUPTED',
): void {
  if (!path.isAbsolute(targetPath)) {
    throw new GitHubAppSecurityError(errorCode, '凭据存储路径必须为绝对路径');
  }
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    throw new GitHubAppSecurityError(errorCode, '凭据存储禁止使用符号链接');
  }
  if (expectedKind === 'dir' && !st.isDirectory()) {
    throw new GitHubAppSecurityError(errorCode, '凭据存储目录路径不是有效目录');
  }
  if (expectedKind === 'file' && !st.isFile()) {
    throw new GitHubAppSecurityError(errorCode, '凭据存储文件路径不是普通文件');
  }
  if (process.platform !== 'win32') {
    if ((st.mode & 0o077) !== 0) {
      throw new GitHubAppSecurityError(
        errorCode,
        '凭据存储目录或文件权限过于宽松（仅允许所属服务账号独享访问）',
      );
    }
    if (expectedOwnerUid !== undefined && st.uid !== expectedOwnerUid) {
      throw new GitHubAppSecurityError(errorCode, '凭据存储目录或文件属主与服务账号不一致');
    }
  }
  if (expectedKind === 'file' && st.size > MAX_STORE_FILE_BYTES) {
    throw new GitHubAppSecurityError(errorCode, '凭据存储文件超出允许大小上限');
  }
}

export function loadGitHubAppsMasterKeyFromFile(
  masterKeyFile: string,
  expectedOwnerUid?: number,
): Buffer {
  try {
    assertStrictOwnerAndMode(masterKeyFile, 'file', expectedOwnerUid, 'STORE_CORRUPTED');
  } catch (error) {
    if (error instanceof GitHubAppSecurityError) throw error;
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '无法读取受保护主密钥文件');
  }

  let raw: Buffer;
  try {
    raw = readFileSync(masterKeyFile);
  } catch {
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '无法读取受保护主密钥文件');
  }

  try {
    if (raw.length === AES_256_KEY_BYTES) {
      return Buffer.from(raw);
    }
    const text = raw.toString('utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(text)) {
      return Buffer.from(text, 'hex');
    }
    const fromBase64 = Buffer.from(text, 'base64');
    if (fromBase64.length === AES_256_KEY_BYTES) {
      return fromBase64;
    }
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '主密钥格式无效，必须为 32 字节 AES-256 密钥');
  } finally {
    raw.fill(0);
  }
}

function resolveMasterKey(
  options: ProtectedGitHubAppBindingPersistenceOptions,
  expectedOwnerUid: number | undefined,
): Buffer {
  const hasBuffer = options.masterKey !== undefined;
  const hasFile = options.masterKeyFile !== undefined;
  if (hasBuffer === hasFile) {
    throw new GitHubAppSecurityError(
      'STORE_CORRUPTED',
      '必须且仅可提供 masterKey 或 masterKeyFile 之一以初始化受保护存储',
    );
  }
  const key = hasBuffer
    ? Buffer.from(options.masterKey!)
    : loadGitHubAppsMasterKeyFromFile(options.masterKeyFile!, expectedOwnerUid);
  if (key.length !== AES_256_KEY_BYTES) {
    key.fill(0);
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '主密钥长度无效，必须为 32 字节 AES-256 密钥');
  }
  return key;
}

function parseEnvelope(raw: unknown): EncryptedBotStoreEnvelope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储密文信封损坏');
  }
  const obj = raw as Partial<EncryptedBotStoreEnvelope>;
  if (
    obj.version !== 1
    || obj.alg !== 'aes-256-gcm'
    || typeof obj.revision !== 'number'
    || !Number.isSafeInteger(obj.revision)
    || obj.revision <= 0
    || typeof obj.iv !== 'string'
    || typeof obj.tag !== 'string'
    || typeof obj.ciphertext !== 'string'
  ) {
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储密文信封格式无效');
  }
  return {
    version: 1,
    alg: 'aes-256-gcm',
    revision: obj.revision,
    iv: obj.iv,
    tag: obj.tag,
    ciphertext: obj.ciphertext,
  };
}

function serializeRecords(
  records: readonly PersistedGitHubAppBindingRecord[],
): SerializedBotBindingRecord[] {
  return records.map((record) => {
    const metadata = record.metadata;
    if (metadata.status === 'unbound' || !record.privateKey) {
      return { metadata };
    }
    const pem = record.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString('utf8');
    return {
      metadata,
      privateKeyPkcs8Pem: pem,
    };
  });
}

function encryptRecords(
  records: readonly PersistedGitHubAppBindingRecord[],
  revision: number,
  key: Buffer,
): EncryptedBotStoreEnvelope {
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(buildAad(revision));

  const serialized = serializeRecords(records);
  const plaintext = Buffer.from(
    JSON.stringify({ version: 1, revision, records: serialized }),
    'utf8',
  );
  try {
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      version: 1,
      alg: 'aes-256-gcm',
      revision,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: encrypted.toString('base64'),
    };
  } finally {
    plaintext.fill(0);
  }
}

function decryptRecords(
  envelope: EncryptedBotStoreEnvelope,
  key: Buffer,
): { readonly revision: number; readonly records: PersistedGitHubAppBindingRecord[] } {
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  if (iv.length !== AES_GCM_IV_BYTES || tag.length !== AES_GCM_TAG_BYTES) {
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储密文参数无效');
  }

  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(buildAad(envelope.revision));
  decipher.setAuthTag(tag);

  let decrypted: Buffer;
  try {
    decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储解密校验失败（密文损坏或主密钥不匹配）');
  }

  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(decrypted.toString('utf8'));
    } catch {
      throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储明文负载损坏');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储负载结构无效');
    }
    const payload = parsed as {
      version?: unknown;
      revision?: unknown;
      records?: unknown;
    };
    if (
      payload.version !== 1
      || payload.revision !== envelope.revision
      || !Array.isArray(payload.records)
    ) {
      throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储负载版本或修订号不一致');
    }

    const hydrated: PersistedGitHubAppBindingRecord[] = [];
    for (const item of payload.records) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储记录项格式无效');
      }
      const rec = item as Record<string, unknown>;
      // Short-lived tokens or JWTs must NEVER appear in persistent storage.
      if (
        'token' in rec
        || 'accessToken' in rec
        || 'installationToken' in rec
        || 'jwt' in rec
      ) {
        throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储包含禁止持久化的短期票据字段');
      }

      const metadata = rec.metadata as GitHubAppBindingMetadata;
      let privateKey: KeyObject | undefined;
      if (rec.privateKeyPkcs8Pem !== undefined) {
        if (typeof rec.privateKeyPkcs8Pem !== 'string' || !rec.privateKeyPkcs8Pem.trim()) {
          throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储私钥格式无效');
        }
        const pemBuf = Buffer.from(rec.privateKeyPkcs8Pem, 'utf8');
        try {
          privateKey = createPrivateKey({ key: pemBuf, format: 'pem' });
        } catch {
          throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储私钥解析失败');
        } finally {
          pemBuf.fill(0);
        }
      }
      hydrated.push({
        metadata,
        ...(privateKey ? { privateKey } : {}),
      });
    }

    return { revision: envelope.revision, records: hydrated };
  } finally {
    decrypted.fill(0);
  }
}

/**
 * Encrypted, permission-verified file-backed persistence for GitHub App Bot bindings
 * and private keys inside the isolated credential broker service.
 *
 * Security invariants:
 * - Reuses Node.js AES-256-GCM + AAD (same scheme as `host/protected-token-store.ts`).
 * - Requires `secretStoreDir` to be an absolute, non-symlink `0700` directory owned by
 *   the broker service UID, and rejects any permission drift or symlink replacement.
 * - Zero plaintext PEM / private key material on disk; never persists short-lived
 *   installation tokens or JWTs.
 * - Enforces monotonic store revision checks against on-disk envelope to detect
 *   concurrent/external overwrites (`VERSION_CONFLICT`).
 * - Performs atomic `0600` temp-file write + `fsync` + `rename`.
 */
export function createProtectedGitHubAppBindingPersistence(
  options: ProtectedGitHubAppBindingPersistenceOptions,
): GitHubAppBindingPersistence {
  const expectedOwnerUid =
    options.expectedOwnerUid
    ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);

  try {
    assertStrictOwnerAndMode(options.secretStoreDir, 'dir', expectedOwnerUid, 'STORE_CORRUPTED');
  } catch (error) {
    if (error instanceof GitHubAppSecurityError) throw error;
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '受保护凭据存储目录不可用');
  }

  const key = resolveMasterKey(options, expectedOwnerUid);
  const storeFileName = assertSafeStoreFileName(options.storeFileName ?? DEFAULT_STORE_FILENAME);
  const storePath = path.join(options.secretStoreDir, storeFileName);
  const lockPath = path.join(options.secretStoreDir, `.${storeFileName}.lock`);
  let currentRevision = 0;

  /**
   * Acquires an atomic cross-process lockfile via `O_CREAT | O_EXCL | O_NOFOLLOW`.
   * Strictly conservative: NEVER steals an existing lock by timeout; any existing
   * lockfile (active concurrent writer or unrecovered crash) fails closed with
   * `VERSION_CONFLICT`.
   */
  function acquireWriteLock(): () => void {
    const lockFlags =
      fsConstants.O_WRONLY
      | fsConstants.O_CREAT
      | fsConstants.O_EXCL
      | (fsConstants.O_NOFOLLOW ?? 0);

    let lockFd: number;
    try {
      lockFd = openSync(lockPath, lockFlags, 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        try {
          if (lstatSync(lockPath).isSymbolicLink()) {
            throw new GitHubAppSecurityError('STORE_PERSIST_FAILED', '凭据存储锁文件禁止使用符号链接');
          }
        } catch (lstatErr) {
          if (lstatErr instanceof GitHubAppSecurityError) throw lstatErr;
        }
        throw new GitHubAppSecurityError(
          'VERSION_CONFLICT',
          '受保护凭据存储正在被其他进程写入或存在未清理的写入锁，已拒绝并发覆盖',
        );
      }
      if (code === 'ELOOP') {
        throw new GitHubAppSecurityError('STORE_PERSIST_FAILED', '凭据存储锁文件禁止使用符号链接');
      }
      throw new GitHubAppSecurityError('STORE_PERSIST_FAILED', '无法获取受保护凭据存储写入锁');
    }

    let lockIno: number | undefined;
    let lockDev: number | undefined;
    try {
      const st = fstatSync(lockFd);
      lockIno = st.ino;
      lockDev = st.dev;
      const meta = `${JSON.stringify({ version: 1, pid: process.pid, createdAt: new Date().toISOString() })}\n`;
      writeFileSync(lockFd, meta, 'utf8');
      fsyncSync(lockFd);
    } catch {
      try {
        closeSync(lockFd);
      } catch {
        // ignore
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore
      }
      throw new GitHubAppSecurityError('STORE_PERSIST_FAILED', '初始化受保护凭据存储写入锁失败');
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        closeSync(lockFd);
      } catch {
        // ignore
      }
      try {
        const currentStat = lstatSync(lockPath);
        const sameFile =
          !currentStat.isSymbolicLink()
          && currentStat.isFile()
          && (lockIno === undefined || currentStat.ino === lockIno)
          && (lockDev === undefined || currentStat.dev === lockDev);
        if (sameFile) {
          unlinkSync(lockPath);
        }
      } catch {
        // ignore
      }
    };
  }

  function readOnDiskEnvelopeIfExists(
    errorCode: 'STORE_CORRUPTED' | 'STORE_PERSIST_FAILED',
  ): EncryptedBotStoreEnvelope | undefined {
    try {
      assertStrictOwnerAndMode(storePath, 'file', expectedOwnerUid, errorCode);
    } catch (error) {
      if (error instanceof GitHubAppSecurityError) throw error;
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return undefined;
      }
      throw new GitHubAppSecurityError(errorCode, '无法访问受保护凭据存储文件');
    }

    let raw: string;
    try {
      raw = readFileSync(storePath, 'utf8');
    } catch {
      throw new GitHubAppSecurityError(errorCode, '无法读取受保护凭据存储文件');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储文件 JSON 格式损坏');
    }
    return parseEnvelope(parsed);
  }

  return {
    load(): readonly PersistedGitHubAppBindingRecord[] {
      try {
        assertStrictOwnerAndMode(options.secretStoreDir, 'dir', expectedOwnerUid, 'STORE_CORRUPTED');
      } catch (error) {
        if (error instanceof GitHubAppSecurityError) throw error;
        throw new GitHubAppSecurityError('STORE_CORRUPTED', '受保护凭据存储目录不可用');
      }

      const envelope = readOnDiskEnvelopeIfExists('STORE_CORRUPTED');
      if (!envelope) {
        currentRevision = 0;
        return [];
      }
      const decrypted = decryptRecords(envelope, key);
      currentRevision = decrypted.revision;
      return decrypted.records;
    },

    save(records: readonly PersistedGitHubAppBindingRecord[]): void {
      try {
        assertStrictOwnerAndMode(
          options.secretStoreDir,
          'dir',
          expectedOwnerUid,
          'STORE_PERSIST_FAILED',
        );
      } catch (error) {
        if (error instanceof GitHubAppSecurityError) throw error;
        throw new GitHubAppSecurityError('STORE_PERSIST_FAILED', '受保护凭据存储目录校验失败，已阻止写入');
      }

      const releaseLock = acquireWriteLock();
      try {
        // Re-verify directory integrity inside the lock before reading & committing.
        try {
          assertStrictOwnerAndMode(
            options.secretStoreDir,
            'dir',
            expectedOwnerUid,
            'STORE_PERSIST_FAILED',
          );
        } catch (error) {
          if (error instanceof GitHubAppSecurityError) throw error;
          throw new GitHubAppSecurityError('STORE_PERSIST_FAILED', '受保护凭据存储目录校验失败，已阻止写入');
        }

        // Check on-disk revision inside the cross-process lock to prevent lost updates.
        const onDisk = readOnDiskEnvelopeIfExists('STORE_PERSIST_FAILED');
        const onDiskRevision = onDisk?.revision ?? 0;
        if (onDiskRevision !== currentRevision) {
          throw new GitHubAppSecurityError(
            'VERSION_CONFLICT',
            '受保护凭据存储已被其他实例修改，存在版本冲突，已拒绝覆盖',
          );
        }

        const nextRevision = currentRevision + 1;
        const tmpName = `.${storeFileName}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
        const tmpPath = path.join(options.secretStoreDir, tmpName);
        const flags =
          fsConstants.O_WRONLY
          | fsConstants.O_CREAT
          | fsConstants.O_EXCL
          | (fsConstants.O_NOFOLLOW ?? 0);

        let fd: number | undefined;
        let tmpCreated = false;
        try {
          const envelope = encryptRecords(records, nextRevision, key);
          const serialized = `${JSON.stringify(envelope)}\n`;
          fd = openSync(tmpPath, flags, 0o600);
          tmpCreated = true;
          writeFileSync(fd, serialized, 'utf8');
          fsyncSync(fd);
          closeSync(fd);
          fd = undefined;
          renameSync(tmpPath, storePath);
          tmpCreated = false;
          currentRevision = nextRevision;
        } catch (error) {
          if (fd !== undefined) {
            try {
              closeSync(fd);
            } catch {
              // ignore
            }
          }
          if (tmpCreated) {
            try {
              unlinkSync(tmpPath);
            } catch {
              // ignore
            }
          }
          if (error instanceof GitHubAppSecurityError) throw error;
          throw new GitHubAppSecurityError('STORE_PERSIST_FAILED', '写入受保护凭据存储失败');
        }
      } finally {
        releaseLock();
      }
    },
  };
}

/**
 * Factory creating a restart-capable, encrypted `GitHubAppBindingStore` backed by
 * `createProtectedGitHubAppBindingPersistence`.
 */
export function createProtectedGitHubAppBindingStore(
  options: ProtectedGitHubAppBindingStoreOptions,
): GitHubAppBindingStore {
  const persistence = createProtectedGitHubAppBindingPersistence(options);
  return new GitHubAppBindingStore({
    onInvalidate: options.onInvalidate,
    persistence,
  });
}

/**
 * Factory creating a restart-capable `GitHubAppsCredentialService` backed by the
 * encrypted file store, ready for composition by Track A (`host/bot-host.ts` /
 * `host/linux-deploy-runtime.ts`).
 *
 * Fail-closed: validates `isolation` before touching the secret store directory or key.
 */
export function createProtectedGitHubAppsCredentialService(
  options: ProtectedGitHubAppsCredentialServiceOptions,
): GitHubAppsCredentialService {
  assertIsolationBoundary(options.isolation);
  const storePersistence = createProtectedGitHubAppBindingPersistence({
    secretStoreDir: options.secretStoreDir,
    masterKey: options.masterKey,
    masterKeyFile: options.masterKeyFile,
    expectedOwnerUid: options.expectedOwnerUid,
    storeFileName: options.storeFileName,
  });
  const serviceOptions: GitHubAppsCredentialServiceOptions = {
    isolation: options.isolation,
    http: options.http,
    now: options.now,
    storePersistence,
  };
  return new GitHubAppsCredentialService(serviceOptions);
}
