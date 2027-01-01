import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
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
  writeSync,
} from 'node:fs';
import path from 'node:path';
import {
  assertIsolationBoundary,
  validateRepositoryFullName,
  type PlatformIsolationContext,
  type PublicGitHubAppBinding,
} from '../github-apps/index.js';

const DEFAULT_STORE_FILENAME = 'project-reviewers.enc.json';
const STORE_AAD_PREFIX = 'quest-credential-broker:project-reviewers:v1:';
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const AES_256_KEY_BYTES = 32;
const MAX_STORE_FILE_BYTES = 1024 * 1024;
const SAFE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_FILENAME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export type ProtectedReviewerStoreErrorCode =
  | 'STORE_DISABLED'
  | 'INVALID_INPUT'
  | 'REVISION_CONFLICT'
  | 'REVIEWER_BINDING_INVALID'
  | 'REVIEWER_BINDING_CHANGED'
  | 'REVIEWER_NOT_INDEPENDENT'
  | 'SESSION_INVALID'
  | 'STORAGE_CORRUPTED';

export class ProtectedReviewerStoreError extends Error {
  readonly code: ProtectedReviewerStoreErrorCode;

  constructor(code: ProtectedReviewerStoreErrorCode, message: string) {
    super(message);
    this.name = 'ProtectedReviewerStoreError';
    this.code = code;
  }
}

export interface TrustedReviewerAppsServiceSeam {
  getActiveBindingByProfile(profileId: string): PublicGitHubAppBinding | undefined;
  listBindings(): readonly PublicGitHubAppBinding[];
}

export interface ProtectedProjectReviewerStoreOptions {
  readonly isolation?: PlatformIsolationContext;
  readonly appsService?: TrustedReviewerAppsServiceSeam;
  readonly secretStoreDir?: string;
  /**
   * Direct 32-byte AES-256 master key (e.g. from systemd LoadCredential or test harness).
   * Mutually exclusive with `masterKeyFile`.
   */
  readonly masterKey?: Buffer;
  /**
   * Absolute path to a `0400`/`0600` broker-owned keyfile (raw 32 bytes, 64-char hex, or base64).
   * Mutually exclusive with `masterKey`.
   */
  readonly masterKeyFile?: string;
  /**
   * Expected POSIX owner UID of `secretStoreDir`, `masterKeyFile`, and store file.
   * Defaults to `process.getuid()` on POSIX platforms.
   */
  readonly expectedOwnerUid?: number;
  /**
   * Optional override for encrypted store filename inside `secretStoreDir`.
   * Defaults to `project-reviewers.enc.json`.
   */
  readonly storeFileName?: string;
  /**
   * Optional synchronous lifecycle predicate (e.g. `() => !serviceClosed`).
   * Checked at entry and synchronously right before atomic disk commit (after all
   * `await`s with zero async gap) for both set and clear mutations.
   */
  readonly isLifecycleOpen?: () => boolean;
  readonly now?: () => string;
}

export interface ProtectedProjectReviewerKey {
  readonly projectId: string;
  readonly repository: string;
}

export interface PinnedReviewerBindingIdentity {
  readonly bindingId: string;
  readonly appId: number;
  readonly appNodeId: string;
  readonly botId: number;
  readonly botNodeId: string;
  readonly installationId: number;
}

export interface ProtectedProjectReviewerState {
  readonly projectId: string;
  readonly repository: string;
  readonly reviewerProfileId?: string;
  readonly pinnedBinding?: PinnedReviewerBindingIdentity;
  readonly revision: number;
  readonly updatedAt?: string;
}

export interface SetProjectReviewerInput {
  readonly projectId: string;
  readonly repository: string;
  /**
   * Target reviewer AgentProfile ID, or `null` to explicitly clear the fixed reviewer.
   */
  readonly reviewerProfileId: string | null;
  /**
   * Required optimistic concurrency guard (initial revision is 0).
   */
  readonly expectedRevision: number;
  /**
   * Optional project executor AgentProfile ID for explicit independence verification.
   */
  readonly executorProfileId?: string;
  /**
   * Required pre-commit callback invoked by Track D (`decision.sock`) inside the
   * exclusive write lock right before atomic disk commit to re-verify human session,
   * OS liveness, and high-risk verification. Omitting it fails closed (`SESSION_INVALID`).
   */
  readonly assertBeforeCommit: () => void | Promise<void>;
}

export type VerifiedProjectReviewerResolution =
  | {
    readonly ok: true;
    readonly projectId: string;
    readonly repository: string;
    readonly reviewerProfileId: string;
    readonly pinnedBinding: PinnedReviewerBindingIdentity;
    readonly revision: number;
    readonly binding: PublicGitHubAppBinding;
  }
  | {
    readonly ok: false;
    readonly projectId: string;
    readonly repository: string;
    readonly reviewerProfileId?: string;
    readonly pinnedBinding?: PinnedReviewerBindingIdentity;
    readonly revision: number;
    readonly reason:
      | 'not_configured'
      | 'binding_missing_or_inactive'
      | 'binding_role_mismatch'
      | 'binding_rebound_confirmation_required'
      | 'repository_not_authorized'
      | 'reviewer_not_independent';
  };

export interface ProtectedProjectReviewerStore {
  readonly enabled: boolean;
  getProjectReviewer(input: ProtectedProjectReviewerKey): ProtectedProjectReviewerState;
  setProjectReviewer(input: SetProjectReviewerInput): Promise<ProtectedProjectReviewerState>;
  resolveVerifiedProjectReviewer(
    input: ProtectedProjectReviewerKey & { readonly executorProfileId?: string },
  ): VerifiedProjectReviewerResolution;
}

interface StoredProjectReviewerRecord {
  readonly projectId: string;
  readonly repository: string;
  readonly reviewerProfileId?: string;
  readonly pinnedBinding?: PinnedReviewerBindingIdentity;
  readonly revision: number;
  readonly updatedAt: string;
}

function extractPinnedBindingIdentity(binding: PublicGitHubAppBinding): PinnedReviewerBindingIdentity {
  return Object.freeze({
    bindingId: binding.bindingId,
    appId: binding.appId,
    appNodeId: binding.appNodeId,
    botId: binding.botId,
    botNodeId: binding.botNodeId,
    installationId: binding.installationId,
  });
}

function isValidPinnedBindingIdentity(raw: unknown): raw is PinnedReviewerBindingIdentity {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Partial<PinnedReviewerBindingIdentity>;
  return (
    typeof obj.bindingId === 'string'
    && SAFE_ID_PATTERN.test(obj.bindingId)
    && typeof obj.appId === 'number'
    && Number.isSafeInteger(obj.appId)
    && obj.appId > 0
    && typeof obj.appNodeId === 'string'
    && obj.appNodeId.trim().length > 0
    && typeof obj.botId === 'number'
    && Number.isSafeInteger(obj.botId)
    && obj.botId > 0
    && typeof obj.botNodeId === 'string'
    && obj.botNodeId.trim().length > 0
    && typeof obj.installationId === 'number'
    && Number.isSafeInteger(obj.installationId)
    && obj.installationId > 0
  );
}

function pinnedBindingIdentitiesEqual(
  a: PinnedReviewerBindingIdentity,
  b: PinnedReviewerBindingIdentity,
): boolean {
  return (
    a.bindingId === b.bindingId
    && a.appId === b.appId
    && a.appNodeId === b.appNodeId
    && a.botId === b.botId
    && a.botNodeId === b.botNodeId
    && a.installationId === b.installationId
  );
}

interface PersistedReviewerStorePayload {
  readonly storeRevision: number;
  readonly entries: Record<string, StoredProjectReviewerRecord>;
}

interface EncryptedReviewerStoreEnvelope {
  readonly version: 1;
  readonly alg: 'aes-256-gcm';
  readonly storeRevision: number;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

export function normalizeProjectId(projectId: string): string {
  if (typeof projectId !== 'string') {
    throw new ProtectedReviewerStoreError('INVALID_INPUT', 'projectId 必须为非空字符串');
  }
  const trimmed = projectId.trim();
  if (!trimmed || !SAFE_ID_PATTERN.test(trimmed)) {
    throw new ProtectedReviewerStoreError('INVALID_INPUT', 'projectId 格式无效');
  }
  return trimmed;
}

/**
 * Validates and normalizes an exact GitHub `owner/repo` string (case-folded to
 * canonical lowercase `owner/repo` so case variants never split or bypass pinning).
 */
export function normalizeExactRepository(repository: string): string {
  if (typeof repository !== 'string') {
    throw new ProtectedReviewerStoreError('INVALID_INPUT', 'repository 必须为精确的 owner/repo');
  }
  const trimmed = repository.trim();
  let validated: string;
  try {
    validated = validateRepositoryFullName(trimmed);
  } catch {
    throw new ProtectedReviewerStoreError('INVALID_INPUT', 'repository 必须为合法的 owner/repo 格式');
  }
  return validated.toLowerCase();
}

function makeEntryKey(projectId: string, normalizedRepository: string): string {
  return `${projectId}\0${normalizedRepository}`;
}

function buildAad(storeRevision: number): Buffer {
  return Buffer.from(`${STORE_AAD_PREFIX}${storeRevision}`, 'utf8');
}

function assertStrictDir(dirPath: string, expectedOwnerUid: number | undefined): void {
  if (!path.isAbsolute(dirPath)) {
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储目录必须为绝对路径');
  }
  let st;
  try {
    st = lstatSync(dirPath);
  } catch {
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储目录不存在或不可访问');
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储目录不得为符号链接或非目录');
  }
  if (process.platform !== 'win32') {
    if ((st.mode & 0o777) !== 0o700) {
      throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储目录权限必须严格为 0700');
    }
    if (expectedOwnerUid !== undefined && st.uid !== expectedOwnerUid) {
      throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储目录属主不匹配');
    }
  }
}

function loadMasterKeyFromFileStrict(
  masterKeyFile: string,
  expectedOwnerUid: number | undefined,
): Buffer {
  if (!path.isAbsolute(masterKeyFile)) {
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '主密钥文件路径必须为绝对路径');
  }
  let st;
  try {
    st = lstatSync(masterKeyFile);
  } catch {
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '主密钥文件不存在或不可访问');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '主密钥文件不得为符号链接或非普通文件');
  }
  if (process.platform !== 'win32') {
    const perm = st.mode & 0o777;
    if (perm !== 0o400 && perm !== 0o600) {
      throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '主密钥文件权限必须为 0400 或 0600');
    }
    if (expectedOwnerUid !== undefined && st.uid !== expectedOwnerUid) {
      throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '主密钥文件属主不匹配');
    }
  }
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
  throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '主密钥格式无效（需 32 字节）');
}

function encryptPayload(
  payload: PersistedReviewerStorePayload,
  key: Buffer,
): EncryptedReviewerStoreEnvelope {
  const iv = randomBytes(AES_GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(buildAad(payload.storeRevision));
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  plaintext.fill(0);
  return {
    version: 1,
    alg: 'aes-256-gcm',
    storeRevision: payload.storeRevision,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptPayload(rawText: string, key: Buffer): PersistedReviewerStorePayload {
  let envelope: unknown;
  try {
    envelope = JSON.parse(rawText);
  } catch {
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储文件 JSON 损坏');
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储信封格式无效');
  }
  const env = envelope as Partial<EncryptedReviewerStoreEnvelope>;
  if (
    env.version !== 1
    || env.alg !== 'aes-256-gcm'
    || typeof env.storeRevision !== 'number'
    || !Number.isSafeInteger(env.storeRevision)
    || env.storeRevision < 0
    || typeof env.iv !== 'string'
    || typeof env.tag !== 'string'
    || typeof env.ciphertext !== 'string'
  ) {
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储信封字段不完整');
  }

  const iv = Buffer.from(env.iv, 'base64');
  const tag = Buffer.from(env.tag, 'base64');
  const ciphertext = Buffer.from(env.ciphertext, 'base64');
  if (iv.length !== AES_GCM_IV_BYTES || tag.length !== AES_GCM_TAG_BYTES) {
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储加密参数无效');
  }

  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(buildAad(env.storeRevision));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储解密或完整性校验失败');
  }

  try {
    const parsed = JSON.parse(plaintext.toString('utf8')) as Partial<PersistedReviewerStorePayload>;
    if (
      !parsed
      || typeof parsed !== 'object'
      || parsed.storeRevision !== env.storeRevision
      || !parsed.entries
      || typeof parsed.entries !== 'object'
      || Array.isArray(parsed.entries)
    ) {
      throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储内容格式无效');
    }
    const entries: Record<string, StoredProjectReviewerRecord> = {};
    for (const [k, rawRec] of Object.entries(parsed.entries)) {
      if (!rawRec || typeof rawRec !== 'object' || Array.isArray(rawRec)) {
        throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者记录损坏');
      }
      const rec = rawRec as Partial<StoredProjectReviewerRecord>;
      if (
        typeof rec.projectId !== 'string'
        || typeof rec.repository !== 'string'
        || typeof rec.revision !== 'number'
        || !Number.isSafeInteger(rec.revision)
        || rec.revision < 0
        || typeof rec.updatedAt !== 'string'
        || (rec.reviewerProfileId !== undefined && typeof rec.reviewerProfileId !== 'string')
        || (rec.pinnedBinding !== undefined && !isValidPinnedBindingIdentity(rec.pinnedBinding))
      ) {
        throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者记录字段无效');
      }
      entries[k] = {
        projectId: rec.projectId,
        repository: rec.repository,
        ...(rec.reviewerProfileId !== undefined ? { reviewerProfileId: rec.reviewerProfileId } : {}),
        ...(rec.pinnedBinding !== undefined ? { pinnedBinding: Object.freeze({ ...rec.pinnedBinding }) } : {}),
        revision: rec.revision,
        updatedAt: rec.updatedAt,
      };
    }
    return {
      storeRevision: parsed.storeRevision,
      entries,
    };
  } finally {
    plaintext.fill(0);
  }
}

function readEncryptedStoreFile(
  storeFilePath: string,
  expectedOwnerUid: number | undefined,
  key: Buffer,
): PersistedReviewerStorePayload {
  let fd: number;
  try {
    fd = openSync(storeFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { storeRevision: 0, entries: {} };
    }
    if (code === 'ELOOP') {
      throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储文件不得为符号链接');
    }
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '无法读取受保护审查者存储文件');
  }

  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储目标非普通文件');
    }
    if (process.platform !== 'win32') {
      if ((st.mode & 0o777) !== 0o600) {
        throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储文件权限必须严格为 0600');
      }
      if (expectedOwnerUid !== undefined && st.uid !== expectedOwnerUid) {
        throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储文件属主不匹配');
      }
    }
    if (st.size > MAX_STORE_FILE_BYTES) {
      throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储文件大小超限');
    }
    const content = readFileSync(fd, 'utf8');
    return decryptPayload(content, key);
  } finally {
    closeSync(fd);
  }
}

function writeEncryptedStoreFileAtomic(
  secretStoreDir: string,
  storeFilePath: string,
  payload: PersistedReviewerStorePayload,
  key: Buffer,
): void {
  const envelopeJson = `${JSON.stringify(encryptPayload(payload, key))}\n`;
  const tempPath = path.join(secretStoreDir, `.${path.basename(storeFilePath)}.tmp-${process.pid}-${randomUUID()}`);
  const flags =
    fsConstants.O_CREAT
    | fsConstants.O_EXCL
    | fsConstants.O_WRONLY
    | (fsConstants.O_NOFOLLOW ?? 0);

  let fd: number | undefined;
  try {
    fd = openSync(tempPath, flags, 0o600);
    writeSync(fd, envelopeJson, 0, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, storeFilePath);
    try {
      const dirFd = openSync(secretStoreDir, fsConstants.O_RDONLY);
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {
      // Best-effort directory fsync on platforms/filesystems that disallow directory fsync.
    }
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore
    }
    if (error instanceof ProtectedReviewerStoreError) throw error;
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '受保护审查者存储原子落盘失败');
  }
}

function acquireExclusiveLock(lockFilePath: string): () => void {
  const flags =
    fsConstants.O_CREAT
    | fsConstants.O_EXCL
    | fsConstants.O_WRONLY
    | (fsConstants.O_NOFOLLOW ?? 0);

  let fd: number;
  try {
    fd = openSync(lockFilePath, flags, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      throw new ProtectedReviewerStoreError(
        'REVISION_CONFLICT',
        '受保护审查者存储存在并发写入锁冲突，已拒绝覆盖（绝不偷锁）',
      );
    }
    throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', '无法获取受保护审查者存储独占锁');
  }

  try {
    writeSync(fd, `${JSON.stringify({ pid: process.pid, ts: Date.now() })}\n`, 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      unlinkSync(lockFilePath);
    } catch {
      // ignore cleanup error
    }
  };
}

function verifyTrustedReviewerBinding(params: {
  readonly appsService: TrustedReviewerAppsServiceSeam;
  readonly reviewerProfileId: string;
  readonly normalizedRepository: string;
  readonly executorProfileId?: string;
}):
  | { readonly ok: true; readonly binding: PublicGitHubAppBinding }
  | {
    readonly ok: false;
    readonly errorCode: 'REVIEWER_BINDING_INVALID' | 'REVIEWER_NOT_INDEPENDENT';
    readonly resolutionReason:
      | 'binding_missing_or_inactive'
      | 'binding_role_mismatch'
      | 'repository_not_authorized'
      | 'reviewer_not_independent';
    readonly message: string;
  } {
  if (
    params.executorProfileId !== undefined
    && params.executorProfileId.trim() === params.reviewerProfileId
  ) {
    return {
      ok: false,
      errorCode: 'REVIEWER_NOT_INDEPENDENT',
      resolutionReason: 'reviewer_not_independent',
      message: '固定审查者不得与项目执行者使用同一 AgentProfile',
    };
  }

  const binding = params.appsService.getActiveBindingByProfile(params.reviewerProfileId);
  if (!binding || binding.status !== 'active') {
    return {
      ok: false,
      errorCode: 'REVIEWER_BINDING_INVALID',
      resolutionReason: 'binding_missing_or_inactive',
      message: '目标审查者缺少活跃的受保护 GitHub App 绑定',
    };
  }

  if (binding.role !== 'reviewer') {
    return {
      ok: false,
      errorCode: 'REVIEWER_BINDING_INVALID',
      resolutionReason: 'binding_role_mismatch',
      message: '目标 AgentProfile 的 GitHub App 绑定角色不是 reviewer',
    };
  }

  const hasExactRepo = binding.repositories.some(
    (repo) => repo.fullName.trim().toLowerCase() === params.normalizedRepository,
  );
  if (!hasExactRepo) {
    return {
      ok: false,
      errorCode: 'REVIEWER_BINDING_INVALID',
      resolutionReason: 'repository_not_authorized',
      message: '目标审查者绑定未授权该精确仓库',
    };
  }

  // Verify strict GitHub App / Bot identity independence against any active executor binding.
  for (const other of params.appsService.listBindings()) {
    if (other.status !== 'active') continue;
    if (other.profileId === params.reviewerProfileId) continue;
    const isConflictRole =
      other.role === 'executor'
      || (params.executorProfileId !== undefined && other.profileId === params.executorProfileId.trim());
    if (!isConflictRole) continue;
    if (
      other.appId === binding.appId
      || other.appNodeId === binding.appNodeId
      || other.botNodeId === binding.botNodeId
    ) {
      return {
        ok: false,
        errorCode: 'REVIEWER_NOT_INDEPENDENT',
        resolutionReason: 'reviewer_not_independent',
        message: '目标审查者与执行者共享同一 GitHub App 或 Bot 身份，违反独立审查要求',
      };
    }
  }

  return { ok: true, binding };
}

function createDisabledReviewerStore(reason: string): ProtectedProjectReviewerStore {
  const fail = (): never => {
    throw new ProtectedReviewerStoreError('STORE_DISABLED', reason);
  };
  return Object.freeze({
    enabled: false,
    getProjectReviewer: fail,
    setProjectReviewer: async () => fail(),
    resolveVerifiedProjectReviewer: fail,
  });
}

/**
 * Protected Project Fixed-Reviewer Store (Track A host module, injected by Track D `decision.sock`).
 *
 * Security invariants:
 * - Fail-closed disabled (`enabled: false`) whenever verified OS isolation, trusted `appsService`,
 *   `secretStoreDir`, or `masterKey`/`masterKeyFile` is missing.
 * - Keyed strictly by `projectId` + canonical exact `owner/repo` (initial `revision: 0`).
 * - Writes require `expectedRevision` + Track D's `assertBeforeCommit()` callback + live trusted
 *   `appsService` verification (active `reviewer` binding + exact repo + independence from executor).
 * - Uses exclusive `O_CREAT | O_EXCL | O_NOFOLLOW` lockfile + AES-256-GCM + atomic temp/fsync/rename.
 * - NEVER auto-switches reviewer when an existing binding is disabled, unbound, or loses repo scope.
 */
export function createProtectedProjectReviewerStore(
  options: ProtectedProjectReviewerStoreOptions = {},
): ProtectedProjectReviewerStore {
  if (!options.isolation || !options.appsService || !options.secretStoreDir) {
    return createDisabledReviewerStore('受保护项目固定审查者存储缺少必需依赖，已默认禁用');
  }
  if (!options.masterKey && !options.masterKeyFile) {
    return createDisabledReviewerStore('受保护项目固定审查者存储缺少主密钥配置，已默认禁用');
  }
  if (options.masterKey && options.masterKeyFile) {
    return createDisabledReviewerStore('masterKey 与 masterKeyFile 不得同时配置');
  }
  try {
    assertIsolationBoundary(options.isolation);
  } catch {
    return createDisabledReviewerStore('未通过受保护隔离边界校验，项目固定审查者存储保持禁用');
  }

  const storeFileName = options.storeFileName ?? DEFAULT_STORE_FILENAME;
  if (!SAFE_FILENAME_PATTERN.test(storeFileName)) {
    throw new ProtectedReviewerStoreError('INVALID_INPUT', 'storeFileName 格式无效');
  }

  const expectedOwnerUid =
    options.expectedOwnerUid
    ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  const secretStoreDir = options.secretStoreDir;
  const storeFilePath = path.join(secretStoreDir, storeFileName);
  const lockFilePath = path.join(secretStoreDir, `.${storeFileName}.lock`);
  const appsService = options.appsService;
  const now = options.now ?? (() => new Date().toISOString());
  const isLifecycleOpen = options.isLifecycleOpen;
  const assertLifecycleOpen = (): void => {
    if (isLifecycleOpen && isLifecycleOpen() !== true) {
      throw new ProtectedReviewerStoreError(
        'STORE_DISABLED',
        '独立凭据服务已关闭或启动回滚，受保护项目固定审查者存储已停用',
      );
    }
  };

  assertStrictDir(secretStoreDir, expectedOwnerUid);
  let masterKey: Buffer;
  if (options.masterKey) {
    if (!Buffer.isBuffer(options.masterKey) || options.masterKey.length !== AES_256_KEY_BYTES) {
      throw new ProtectedReviewerStoreError('STORAGE_CORRUPTED', 'masterKey 必须为 32 字节 Buffer');
    }
    masterKey = Buffer.from(options.masterKey);
  } else {
    masterKey = loadMasterKeyFromFileStrict(options.masterKeyFile!, expectedOwnerUid);
  }

  // Validate existing persisted store on startup (fails closed on corruption/wrong key/bad perms).
  readEncryptedStoreFile(storeFilePath, expectedOwnerUid, masterKey);

  function readState(projectId: string, normalizedRepository: string): ProtectedProjectReviewerState {
    assertStrictDir(secretStoreDir, expectedOwnerUid);
    const payload = readEncryptedStoreFile(storeFilePath, expectedOwnerUid, masterKey);
    const record = payload.entries[makeEntryKey(projectId, normalizedRepository)];
    if (!record) {
      return Object.freeze({
        projectId,
        repository: normalizedRepository,
        revision: 0,
      });
    }
    return Object.freeze({
      projectId: record.projectId,
      repository: record.repository,
      ...(record.reviewerProfileId !== undefined ? { reviewerProfileId: record.reviewerProfileId } : {}),
      ...(record.pinnedBinding !== undefined ? { pinnedBinding: Object.freeze({ ...record.pinnedBinding }) } : {}),
      revision: record.revision,
      updatedAt: record.updatedAt,
    });
  }

  return Object.freeze({
    get enabled(): boolean {
      return isLifecycleOpen ? isLifecycleOpen() === true : true;
    },

    getProjectReviewer(input: ProtectedProjectReviewerKey): ProtectedProjectReviewerState {
      assertLifecycleOpen();
      const projectId = normalizeProjectId(input.projectId);
      const normalizedRepository = normalizeExactRepository(input.repository);
      return readState(projectId, normalizedRepository);
    },

    resolveVerifiedProjectReviewer(
      input: ProtectedProjectReviewerKey & { readonly executorProfileId?: string },
    ): VerifiedProjectReviewerResolution {
      assertLifecycleOpen();
      const projectId = normalizeProjectId(input.projectId);
      const normalizedRepository = normalizeExactRepository(input.repository);
      const current = readState(projectId, normalizedRepository);
      if (!current.reviewerProfileId) {
        return Object.freeze({
          ok: false,
          projectId,
          repository: normalizedRepository,
          revision: current.revision,
          reason: 'not_configured',
        });
      }
      const check = verifyTrustedReviewerBinding({
        appsService,
        reviewerProfileId: current.reviewerProfileId,
        normalizedRepository,
        executorProfileId: input.executorProfileId,
      });
      if (!check.ok) {
        // NEVER auto-switch reviewer when existing binding becomes invalid or loses repo scope.
        return Object.freeze({
          ok: false,
          projectId,
          repository: normalizedRepository,
          reviewerProfileId: current.reviewerProfileId,
          ...(current.pinnedBinding ? { pinnedBinding: current.pinnedBinding } : {}),
          revision: current.revision,
          reason: check.resolutionReason,
        });
      }
      const liveIdentity = extractPinnedBindingIdentity(check.binding);
      if (!current.pinnedBinding || !pinnedBindingIdentitiesEqual(current.pinnedBinding, liveIdentity)) {
        // Same reviewerProfileId was rebound to a different GitHub App or installation;
        // NEVER silently follow the new App — require explicit re-confirmation.
        return Object.freeze({
          ok: false,
          projectId,
          repository: normalizedRepository,
          reviewerProfileId: current.reviewerProfileId,
          ...(current.pinnedBinding ? { pinnedBinding: current.pinnedBinding } : {}),
          revision: current.revision,
          reason: 'binding_rebound_confirmation_required',
        });
      }
      return Object.freeze({
        ok: true,
        projectId,
        repository: normalizedRepository,
        reviewerProfileId: current.reviewerProfileId,
        pinnedBinding: liveIdentity,
        revision: current.revision,
        binding: check.binding,
      });
    },

    async setProjectReviewer(input: SetProjectReviewerInput): Promise<ProtectedProjectReviewerState> {
      assertLifecycleOpen();
      const projectId = normalizeProjectId(input.projectId);
      const normalizedRepository = normalizeExactRepository(input.repository);
      if (
        typeof input.expectedRevision !== 'number'
        || !Number.isSafeInteger(input.expectedRevision)
        || input.expectedRevision < 0
      ) {
        throw new ProtectedReviewerStoreError('INVALID_INPUT', 'expectedRevision 必须为非负整数');
      }
      if (typeof input.assertBeforeCommit !== 'function') {
        throw new ProtectedReviewerStoreError('SESSION_INVALID', '缺少写前会话与高风险核验复查回调');
      }

      let targetReviewerId: string | undefined;
      if (input.reviewerProfileId !== null) {
        if (typeof input.reviewerProfileId !== 'string') {
          throw new ProtectedReviewerStoreError('INVALID_INPUT', 'reviewerProfileId 必须为字符串或 null');
        }
        const trimmed = input.reviewerProfileId.trim();
        if (!trimmed || !SAFE_ID_PATTERN.test(trimmed)) {
          throw new ProtectedReviewerStoreError('INVALID_INPUT', 'reviewerProfileId 格式无效');
        }
        targetReviewerId = trimmed;
      }

      if (input.executorProfileId !== undefined) {
        normalizeProjectId(input.executorProfileId);
      }

      // Pre-check trusted AppsService binding and pin its immutable identity BEFORE acquiring lock / awaiting.
      let preAwaitPinnedIdentity: PinnedReviewerBindingIdentity | undefined;
      if (targetReviewerId !== undefined) {
        const preCheck = verifyTrustedReviewerBinding({
          appsService,
          reviewerProfileId: targetReviewerId,
          normalizedRepository,
          executorProfileId: input.executorProfileId,
        });
        if (!preCheck.ok) {
          throw new ProtectedReviewerStoreError(preCheck.errorCode, preCheck.message);
        }
        preAwaitPinnedIdentity = extractPinnedBindingIdentity(preCheck.binding);
      }

      assertStrictDir(secretStoreDir, expectedOwnerUid);
      const releaseLock = acquireExclusiveLock(lockFilePath);
      try {
        // Reload authoritative state inside exclusive lock and check expectedRevision.
        const currentPayload = readEncryptedStoreFile(storeFilePath, expectedOwnerUid, masterKey);
        const key = makeEntryKey(projectId, normalizedRepository);
        const existing = currentPayload.entries[key];
        const currentRevision = existing?.revision ?? 0;
        if (currentRevision !== input.expectedRevision) {
          throw new ProtectedReviewerStoreError(
            'REVISION_CONFLICT',
            `固定审查者版本冲突（期望 revision=${input.expectedRevision}，实际 revision=${currentRevision}）`,
          );
        }

        // Re-verify human session & OS high-risk verification right before commit.
        try {
          await input.assertBeforeCommit();
        } catch (error) {
          if (error instanceof ProtectedReviewerStoreError) throw error;
          throw new ProtectedReviewerStoreError('SESSION_INVALID', '写前会话或高风险核验复查未通过，已阻止写入');
        }

        // Re-verify trusted AppsService binding, independence, AND unchanged immutable binding identity
        // across the async assertBeforeCommit() boundary (allows same-App PEM key rotation, blocks rebind to another App).
        let finalPinnedIdentity: PinnedReviewerBindingIdentity | undefined;
        if (targetReviewerId !== undefined) {
          const liveCheck = verifyTrustedReviewerBinding({
            appsService,
            reviewerProfileId: targetReviewerId,
            normalizedRepository,
            executorProfileId: input.executorProfileId,
          });
          if (!liveCheck.ok) {
            throw new ProtectedReviewerStoreError(liveCheck.errorCode, liveCheck.message);
          }
          finalPinnedIdentity = extractPinnedBindingIdentity(liveCheck.binding);
          if (
            !preAwaitPinnedIdentity
            || !pinnedBindingIdentitiesEqual(preAwaitPinnedIdentity, finalPinnedIdentity)
          ) {
            throw new ProtectedReviewerStoreError(
              'REVIEWER_BINDING_CHANGED',
              '写前核验期间该审查者已换绑至其他 GitHub App 或安装实例，请重新明确确认',
            );
          }
        }

        const nextRevision = currentRevision + 1;
        const updatedAt = now();
        const nextRecord: StoredProjectReviewerRecord = {
          projectId,
          repository: normalizedRepository,
          ...(targetReviewerId !== undefined ? { reviewerProfileId: targetReviewerId } : {}),
          ...(finalPinnedIdentity !== undefined ? { pinnedBinding: finalPinnedIdentity } : {}),
          revision: nextRevision,
          updatedAt,
        };

        const nextPayload: PersistedReviewerStorePayload = {
          storeRevision: currentPayload.storeRevision + 1,
          entries: {
            ...currentPayload.entries,
            [key]: nextRecord,
          },
        };

        // Final synchronous lifecycle check AFTER all awaits and right BEFORE atomic disk commit
        // (zero async gap; covers both setting and clearing a fixed reviewer).
        assertLifecycleOpen();

        writeEncryptedStoreFileAtomic(secretStoreDir, storeFilePath, nextPayload, masterKey);

        return Object.freeze({
          projectId,
          repository: normalizedRepository,
          ...(targetReviewerId !== undefined ? { reviewerProfileId: targetReviewerId } : {}),
          ...(finalPinnedIdentity !== undefined ? { pinnedBinding: finalPinnedIdentity } : {}),
          revision: nextRevision,
          updatedAt,
        });
      } finally {
        releaseLock();
      }
    },
  });
}
