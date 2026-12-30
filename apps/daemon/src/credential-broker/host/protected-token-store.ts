import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  toPublicBindingRef,
  type GitHubUserBindingRef,
  type ProtectedTokenStore,
  type StoredGitHubUserTokenRecord,
} from '../github-user/index.js';

const STORE_FILENAME = 'github-user-tokens.enc.json';
const STORE_AAD = Buffer.from('quest-credential-broker:github-user-store:v1', 'utf8');
const AES_GCM_IV_BYTES = 12;
const AES_256_KEY_BYTES = 32;

interface EncryptedStoreEnvelope {
  readonly version: 1;
  readonly alg: 'aes-256-gcm';
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

export interface FileProtectedTokenStoreOptions {
  readonly secretStoreDir: string;
  /**
   * Direct 32-byte AES-256 key (e.g. from systemd LoadCredential or test harness).
   * Mutually exclusive with `masterKeyFile`.
   */
  readonly masterKey?: Buffer;
  /**
   * Path to a `0600` broker-owned keyfile (raw 32 bytes, 64-char hex, or base64).
   */
  readonly masterKeyFile?: string;
  readonly expectedOwnerUid?: number;
}

function assertStrictOwnerAndMode(
  targetPath: string,
  expectedKind: 'dir' | 'file',
  expectedOwnerUid: number | undefined,
): void {
  if (!path.isAbsolute(targetPath)) {
    throw new Error('secret_store_path_not_absolute');
  }
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    throw new Error('secret_store_symlink_forbidden');
  }
  if (expectedKind === 'dir' && !st.isDirectory()) {
    throw new Error('secret_store_not_directory');
  }
  if (expectedKind === 'file' && !st.isFile()) {
    throw new Error('secret_store_not_regular_file');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error('secret_store_permissions_too_permissive');
  }
  if (expectedOwnerUid !== undefined && st.uid !== expectedOwnerUid) {
    throw new Error('secret_store_owner_mismatch');
  }
}

export function loadProtectedMasterKeyFromFile(
  masterKeyFile: string,
  expectedOwnerUid?: number,
): Buffer {
  assertStrictOwnerAndMode(masterKeyFile, 'file', expectedOwnerUid);
  const raw = readFileSync(masterKeyFile);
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
  throw new Error('secret_store_invalid_master_key');
}

function encryptRecords(
  records: readonly StoredGitHubUserTokenRecord[],
  key: Buffer,
): EncryptedStoreEnvelope {
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(STORE_AAD);
  const plaintext = Buffer.from(JSON.stringify({ version: 1, records }), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  plaintext.fill(0);
  return {
    version: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

function decryptRecords(
  envelope: unknown,
  key: Buffer,
): StoredGitHubUserTokenRecord[] {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('secret_store_corrupted');
  }
  const obj = envelope as Partial<EncryptedStoreEnvelope>;
  if (
    obj.version !== 1
    || obj.alg !== 'aes-256-gcm'
    || typeof obj.iv !== 'string'
    || typeof obj.tag !== 'string'
    || typeof obj.ciphertext !== 'string'
  ) {
    throw new Error('secret_store_corrupted');
  }
  const iv = Buffer.from(obj.iv, 'base64');
  const tag = Buffer.from(obj.tag, 'base64');
  const ciphertext = Buffer.from(obj.ciphertext, 'base64');
  if (iv.length !== AES_GCM_IV_BYTES || tag.length !== 16) {
    throw new Error('secret_store_corrupted');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(STORE_AAD);
  decipher.setAuthTag(tag);
  let decrypted: Buffer;
  try {
    decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('secret_store_decryption_failed');
  }
  try {
    const parsed = JSON.parse(decrypted.toString('utf8')) as {
      version?: unknown;
      records?: unknown;
    };
    if (parsed.version !== 1 || !Array.isArray(parsed.records)) {
      throw new Error('secret_store_corrupted');
    }
    return parsed.records as StoredGitHubUserTokenRecord[];
  } finally {
    decrypted.fill(0);
  }
}

/**
 * Encrypted, permission-verified file-backed `ProtectedTokenStore` for the
 * isolated Linux credential broker host.
 *
 * Security invariants:
 * - Requires `secretStoreDir` to be an absolute, non-symlink `0700` directory
 *   owned by the broker service UID.
 * - Encrypts all token records at rest with AES-256-GCM + AAD; zero plaintext on disk.
 * - Performs atomic `0600` temp-file write + fsync + rename.
 * - Re-checks directory and file ownership/mode on load and every write; fails closed on tampering.
 */
export function createFileProtectedTokenStore(
  options: FileProtectedTokenStoreOptions,
): ProtectedTokenStore {
  const expectedOwnerUid = options.expectedOwnerUid
    ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);

  assertStrictOwnerAndMode(options.secretStoreDir, 'dir', expectedOwnerUid);

  const key = options.masterKey
    ? Buffer.from(options.masterKey)
    : options.masterKeyFile
      ? loadProtectedMasterKeyFromFile(options.masterKeyFile, expectedOwnerUid)
      : undefined;

  if (!key || key.length !== AES_256_KEY_BYTES) {
    throw new Error('secret_store_invalid_master_key');
  }

  const storePath = path.join(options.secretStoreDir, STORE_FILENAME);
  const records = new Map<string, StoredGitHubUserTokenRecord>();

  // Load existing encrypted store if present
  let storeExists = false;
  try {
    assertStrictOwnerAndMode(storePath, 'file', expectedOwnerUid);
    storeExists = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }

  if (storeExists) {
    const raw = readFileSync(storePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('secret_store_corrupted');
    }
    for (const record of decryptRecords(parsed, key)) {
      records.set(record.bindingId, Object.freeze({
        ...record,
        authorizedRepositories: Object.freeze([...record.authorizedRepositories]),
      }));
    }
  }

  function persist(): void {
    assertStrictOwnerAndMode(options.secretStoreDir, 'dir', expectedOwnerUid);
    const envelope = encryptRecords(Array.from(records.values()), key!);
    const serialized = `${JSON.stringify(envelope)}\n`;
    const tmpName = `.github-user-tokens.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    const tmpPath = path.join(options.secretStoreDir, tmpName);

    const flags =
      fsConstants.O_WRONLY
      | fsConstants.O_CREAT
      | fsConstants.O_EXCL
      | (fsConstants.O_NOFOLLOW ?? 0);

    let fd: number | undefined;
    try {
      fd = openSync(tmpPath, flags, 0o600);
      writeFileSync(fd, serialized, 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmpPath, storePath);
    } catch {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw new Error('secret_store_persist_failed');
    }
  }

  return {
    put(record: StoredGitHubUserTokenRecord): void {
      records.set(record.bindingId, Object.freeze({
        ...record,
        authorizedRepositories: Object.freeze([...record.authorizedRepositories]),
      }));
      persist();
    },

    replace(oldBindingId: string, nextRecord: StoredGitHubUserTokenRecord): boolean {
      const existing = records.get(oldBindingId);
      if (
        !existing
        || existing.sessionId !== nextRecord.sessionId
        || existing.initiatorId !== nextRecord.initiatorId
        || existing.humanId !== nextRecord.humanId
      ) {
        return false;
      }
      records.delete(oldBindingId);
      records.set(nextRecord.bindingId, Object.freeze({
        ...nextRecord,
        authorizedRepositories: Object.freeze([...nextRecord.authorizedRepositories]),
      }));
      persist();
      return true;
    },

    get(bindingId: string): StoredGitHubUserTokenRecord | undefined {
      return records.get(bindingId);
    },

    findBySession(sessionId: string): StoredGitHubUserTokenRecord | undefined {
      for (const record of records.values()) {
        if (record.sessionId === sessionId && record.status !== 'unbound') {
          return record;
        }
      }
      return undefined;
    },

    markReauthRequired(bindingId: string, reason: string): GitHubUserBindingRef | undefined {
      const existing = records.get(bindingId);
      if (!existing) return undefined;
      const updated: StoredGitHubUserTokenRecord = Object.freeze({
        ...existing,
        status: 'reauth_required',
        reauthReason: reason,
      });
      records.set(bindingId, updated);
      persist();
      return toPublicBindingRef(updated);
    },

    addAuthorizedRepository(bindingId: string, repository: string): GitHubUserBindingRef | undefined {
      const existing = records.get(bindingId);
      if (!existing) return undefined;
      const normalized = repository.toLowerCase();
      const hasRepo = existing.authorizedRepositories.some((repo) => repo.toLowerCase() === normalized);
      const authorizedRepositories = hasRepo
        ? existing.authorizedRepositories
        : Object.freeze([...existing.authorizedRepositories, repository]);
      const updated: StoredGitHubUserTokenRecord = Object.freeze({
        ...existing,
        authorizedRepositories,
      });
      records.set(bindingId, updated);
      persist();
      return toPublicBindingRef(updated);
    },

    removeAuthorizedRepository(bindingId: string, repository: string): GitHubUserBindingRef | undefined {
      const existing = records.get(bindingId);
      if (!existing) return undefined;
      const normalized = repository.toLowerCase();
      const authorizedRepositories = Object.freeze(
        existing.authorizedRepositories.filter((repo) => repo.toLowerCase() !== normalized),
      );
      const updated: StoredGitHubUserTokenRecord = Object.freeze({
        ...existing,
        authorizedRepositories,
      });
      records.set(bindingId, updated);
      persist();
      return toPublicBindingRef(updated);
    },

    delete(bindingId: string): boolean {
      const deleted = records.delete(bindingId);
      if (deleted) {
        persist();
      }
      return deleted;
    },

    listRefs(): GitHubUserBindingRef[] {
      return Array.from(records.values(), toPublicBindingRef);
    },
  };
}
