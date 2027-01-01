import { createHash, createPublicKey, randomUUID, type KeyObject } from 'node:crypto';
import {
  validateGitHubNodeId,
  validateGitHubSlug,
  validateNonEmptyString,
  validatePermissionsForRole,
  validatePositiveSafeInt,
  validateRepositoryFullName,
} from './policy.js';
import {
  GitHubAppSecurityError,
  type GitHubAppBindingMetadata,
  type GitHubAppRole,
  type GitHubOwnerIdentity,
  type GitHubPermissions,
  type GitHubRepositoryBinding,
  type PublicGitHubAppBinding,
} from './types.js';

export interface PersistedGitHubAppBindingRecord {
  readonly metadata: GitHubAppBindingMetadata;
  readonly privateKey?: KeyObject;
}

export interface GitHubAppBindingPersistence {
  load(): readonly PersistedGitHubAppBindingRecord[];
  save(records: readonly PersistedGitHubAppBindingRecord[]): void;
}

export interface VerifiedAppSnapshot {
  readonly appId: number;
  readonly appNodeId: string;
  readonly clientId: string;
  readonly appSlug: string;
  readonly appName: string;
  readonly owner: GitHubOwnerIdentity;
  readonly botId: number;
  readonly botNodeId: string;
  readonly botLogin: string;
  readonly installationId: number;
  readonly installationAccount: GitHubOwnerIdentity;
  readonly repositorySelection: 'selected' | 'all';
  readonly repositories: readonly GitHubRepositoryBinding[];
  readonly permissions: GitHubPermissions;
}

export interface SaveBindingParams {
  readonly profileId: string;
  readonly role: GitHubAppRole;
  readonly snapshot: VerifiedAppSnapshot;
  readonly privateKey: KeyObject;
  readonly publicKeyFingerprint: string;
  readonly shouldRemindUserToHandleDownload: boolean;
  readonly userConfirmedReplace?: boolean;
  readonly expectedReplacedVersion?: number;
  readonly nowIso?: string;
}

export interface SaveBindingResult {
  readonly binding: PublicGitHubAppBinding;
  readonly replacedBindingId?: string;
  readonly previousPublicKeyFingerprint?: string;
}

export interface RotateKeyParams {
  readonly bindingId: string;
  readonly snapshot: VerifiedAppSnapshot;
  readonly privateKey: KeyObject;
  readonly publicKeyFingerprint: string;
  readonly shouldRemindUserToHandleDownload: boolean;
  readonly userConfirmedReplace: boolean;
  readonly expectedVersion?: number;
  readonly nowIso?: string;
}

export interface RotateKeyResult {
  readonly binding: PublicGitHubAppBinding;
  readonly previousPublicKeyFingerprint: string;
  readonly gitHubRevocationPrompt: string;
}

function freezeBinding(binding: GitHubAppBindingMetadata): PublicGitHubAppBinding {
  return Object.freeze({
    ...binding,
    owner: Object.freeze({ ...binding.owner }),
    installationAccount: Object.freeze({ ...binding.installationAccount }),
    repositories: Object.freeze(binding.repositories.map((repo) => Object.freeze({ ...repo }))),
    permissions: Object.freeze({ ...binding.permissions }),
    originalFileHandling: Object.freeze({ ...binding.originalFileHandling }),
  });
}

function computePublicKeyFingerprint(privateKey: KeyObject): string {
  const publicKey = createPublicKey(privateKey);
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  return `sha256:${createHash('sha256').update(spkiDer).digest('hex')}`;
}

function cloneBinding(binding: GitHubAppBindingMetadata): GitHubAppBindingMetadata {
  return {
    ...binding,
    owner: { ...binding.owner },
    installationAccount: { ...binding.installationAccount },
    repositories: binding.repositories.map((repo) => ({ ...repo })),
    permissions: { ...binding.permissions },
    originalFileHandling: { ...binding.originalFileHandling },
  };
}

function toPersistedRecords(
  bindings: ReadonlyMap<string, GitHubAppBindingMetadata>,
  keys: ReadonlyMap<string, KeyObject>,
): readonly PersistedGitHubAppBindingRecord[] {
  const records: PersistedGitHubAppBindingRecord[] = [];
  for (const [bindingId, metadata] of bindings.entries()) {
    const privateKey = metadata.status === 'unbound' ? undefined : keys.get(bindingId);
    records.push({
      metadata: cloneBinding(metadata),
      ...(privateKey ? { privateKey } : {}),
    });
  }
  return records;
}

function validateHydratedRecord(record: PersistedGitHubAppBindingRecord): GitHubAppBindingMetadata {
  const meta = record.metadata;
  if (!meta || typeof meta !== 'object') {
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储记录格式无效');
  }
  const bindingId = validateNonEmptyString(meta.bindingId, 'bindingId');
  const version = validatePositiveSafeInt(meta.version, 'version');
  const profileId = validateNonEmptyString(meta.profileId, 'profileId');
  if (meta.role !== 'executor' && meta.role !== 'reviewer') {
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储包含无效的角色标识');
  }
  if (meta.status !== 'active' && meta.status !== 'disabled' && meta.status !== 'unbound') {
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储包含无效的绑定状态');
  }
  validatePositiveSafeInt(meta.appId, 'appId');
  validateGitHubNodeId(meta.appNodeId, 'appNodeId');
  validateNonEmptyString(meta.clientId, 'clientId');
  validateGitHubSlug(meta.appSlug);
  validateNonEmptyString(meta.appName, 'appName');
  validatePositiveSafeInt(meta.botId, 'botId');
  validateGitHubNodeId(meta.botNodeId, 'botNodeId');
  validateNonEmptyString(meta.botLogin, 'botLogin');
  validatePositiveSafeInt(meta.installationId, 'installationId');
  validateNonEmptyString(meta.publicKeyFingerprint, 'publicKeyFingerprint');
  validateNonEmptyString(meta.createdAt, 'createdAt');
  validateNonEmptyString(meta.updatedAt, 'updatedAt');

  if (!Array.isArray(meta.repositories) || meta.repositories.length === 0) {
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储中的仓库绑定列表无效');
  }
  const repositories: GitHubRepositoryBinding[] = meta.repositories.map((repo) => ({
    id: validatePositiveSafeInt(repo.id, 'repository.id'),
    nodeId: validateGitHubNodeId(repo.nodeId, 'repository.nodeId'),
    fullName: validateRepositoryFullName(repo.fullName),
    ownerNodeId: validateGitHubNodeId(repo.ownerNodeId, 'repository.ownerNodeId'),
    ownerLogin: validateNonEmptyString(repo.ownerLogin, 'repository.ownerLogin'),
  }));

  const permissions = validatePermissionsForRole(
    meta.role,
    meta.permissions as Record<string, unknown>,
  );

  if (meta.status === 'unbound' && record.privateKey !== undefined) {
    throw new GitHubAppSecurityError('STORE_CORRUPTED', '已解绑记录不应包含私钥材料');
  }
  if (meta.status === 'active') {
    if (!record.privateKey || record.privateKey.type !== 'private' || record.privateKey.asymmetricKeyType !== 'rsa') {
      throw new GitHubAppSecurityError('STORE_CORRUPTED', '活跃绑定缺少有效的 RSA 私钥材料');
    }
    const derivedFingerprint = computePublicKeyFingerprint(record.privateKey);
    if (derivedFingerprint !== meta.publicKeyFingerprint) {
      throw new GitHubAppSecurityError('STORE_CORRUPTED', '存储的私钥指纹与绑定元数据不匹配');
    }
  }

  return {
    ...cloneBinding(meta),
    bindingId,
    version,
    profileId,
    repositories,
    permissions,
  };
}

/**
 * Isolated binding metadata and private-key vault.
 * Supports optional encrypted persistence backend; private keys stay inside #keys
 * and are never serialized or exposed in public binding views.
 */
export class GitHubAppBindingStore {
  #bindings = new Map<string, GitHubAppBindingMetadata>();
  #keys = new Map<string, KeyObject>();
  #activeByProfile = new Map<string, string>();
  readonly #onInvalidate?: (bindingId: string) => void;
  readonly #persistence?: GitHubAppBindingPersistence;

  constructor(options?: {
    readonly onInvalidate?: (bindingId: string) => void;
    readonly persistence?: GitHubAppBindingPersistence;
  }) {
    this.#onInvalidate = options?.onInvalidate;
    this.#persistence = options?.persistence;
    if (this.#persistence) {
      this.#hydrate(this.#persistence.load());
    }
  }

  #hydrate(records: readonly PersistedGitHubAppBindingRecord[]): void {
    const nextBindings = new Map<string, GitHubAppBindingMetadata>();
    const nextKeys = new Map<string, KeyObject>();
    const nextActiveByProfile = new Map<string, string>();
    const activeAppIds = new Set<number>();
    const activeAppNodeIds = new Set<string>();
    const activeBotNodeIds = new Set<string>();

    for (const record of records) {
      let validated: GitHubAppBindingMetadata;
      try {
        validated = validateHydratedRecord(record);
      } catch (error) {
        if (error instanceof GitHubAppSecurityError && error.code === 'STORE_CORRUPTED') {
          throw error;
        }
        throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储内容校验失败，已拒绝加载');
      }

      if (nextBindings.has(validated.bindingId)) {
        throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储包含重复的 bindingId');
      }

      if (validated.status === 'active') {
        if (nextActiveByProfile.has(validated.profileId)) {
          throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储中同一 AgentProfile 存在多个活跃绑定');
        }
        if (
          activeAppIds.has(validated.appId)
          || activeAppNodeIds.has(validated.appNodeId)
          || activeBotNodeIds.has(validated.botNodeId)
        ) {
          throw new GitHubAppSecurityError('STORE_CORRUPTED', '凭据存储中存在跨 Profile 共用的活跃 GitHub App');
        }
        nextActiveByProfile.set(validated.profileId, validated.bindingId);
        activeAppIds.add(validated.appId);
        activeAppNodeIds.add(validated.appNodeId);
        activeBotNodeIds.add(validated.botNodeId);
      }

      nextBindings.set(validated.bindingId, validated);
      if (record.privateKey && validated.status !== 'unbound') {
        nextKeys.set(validated.bindingId, record.privateKey);
      }
    }

    this.#bindings = nextBindings;
    this.#keys = nextKeys;
    this.#activeByProfile = nextActiveByProfile;
  }

  getBinding(bindingId: string): PublicGitHubAppBinding | undefined {
    const binding = this.#bindings.get(bindingId);
    return binding ? freezeBinding(binding) : undefined;
  }

  getActiveBindingByProfile(profileId: string): PublicGitHubAppBinding | undefined {
    const id = this.#activeByProfile.get(profileId);
    if (!id) return undefined;
    const binding = this.#bindings.get(id);
    if (!binding || binding.status !== 'active') return undefined;
    return freezeBinding(binding);
  }

  listBindings(): readonly PublicGitHubAppBinding[] {
    return Object.freeze([...this.#bindings.values()].map(freezeBinding));
  }

  /**
   * Internal-only accessor for active private keys inside the credential service.
   */
  getActiveKeyMaterial(bindingId: string): {
    readonly binding: PublicGitHubAppBinding;
    readonly privateKey: KeyObject;
  } {
    const binding = this.#bindings.get(bindingId);
    if (!binding || binding.status !== 'active') {
      throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', 'GitHub App 绑定不存在或已停用/解绑');
    }
    const privateKey = this.#keys.get(bindingId);
    if (!privateKey) {
      throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', 'GitHub App 私钥材料不可用，请重新导入');
    }
    return { binding: freezeBinding(binding), privateKey };
  }

  saveBinding(params: SaveBindingParams): SaveBindingResult {
    const profileId = params.profileId.trim();
    if (!profileId) {
      throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '缺少有效的 AgentProfile ID');
    }

    // Prevent binding the same GitHub App / Bot identity to two different active profiles.
    for (const existing of this.#bindings.values()) {
      if (existing.status !== 'active') continue;
      if (existing.profileId === profileId) continue;
      if (
        existing.appId === params.snapshot.appId ||
        existing.appNodeId === params.snapshot.appNodeId ||
        existing.botNodeId === params.snapshot.botNodeId
      ) {
        throw new GitHubAppSecurityError(
          'PROFILE_CONFLICT',
          '该 GitHub App 已绑定到其他 AgentProfile，禁止公输与明鉴或其他成员共享同一 App 身份',
        );
      }
    }

    const existingId = this.#activeByProfile.get(profileId);
    const existing = existingId ? this.#bindings.get(existingId) : undefined;
    let replacedBindingId: string | undefined;
    let previousPublicKeyFingerprint: string | undefined;

    if (params.expectedReplacedVersion !== undefined) {
      if (!existing || existing.status !== 'active' || existing.version !== params.expectedReplacedVersion) {
        throw new GitHubAppSecurityError(
          'VERSION_CONFLICT',
          '目标 AgentProfile 的现有绑定版本已变更，存在版本冲突，已拒绝替换',
        );
      }
    }

    const nextBindings = new Map(this.#bindings);
    const nextKeys = new Map(this.#keys);
    const nextActiveByProfile = new Map(this.#activeByProfile);

    if (existing && existing.status === 'active') {
      if (!params.userConfirmedReplace) {
        throw new GitHubAppSecurityError(
          'CONFIRMATION_REQUIRED',
          '该 AgentProfile 已存在活跃 GitHub App 绑定，需要用户明确确认后才可替换',
        );
      }
      replacedBindingId = existing.bindingId;
      previousPublicKeyFingerprint = existing.publicKeyFingerprint;
      const nowIso = params.nowIso ?? new Date().toISOString();
      nextBindings.set(existing.bindingId, {
        ...existing,
        status: 'unbound',
        version: existing.version + 1,
        updatedAt: nowIso,
        unboundAt: nowIso,
      });
      nextKeys.delete(existing.bindingId);
    }

    const nowIso = params.nowIso ?? new Date().toISOString();
    const bindingId = `ghapp_${randomUUID()}`;
    const binding: GitHubAppBindingMetadata = {
      bindingId,
      version: 1,
      profileId,
      role: params.role,
      status: 'active',
      appId: params.snapshot.appId,
      appNodeId: params.snapshot.appNodeId,
      clientId: params.snapshot.clientId,
      appSlug: params.snapshot.appSlug,
      appName: params.snapshot.appName,
      owner: { ...params.snapshot.owner },
      botId: params.snapshot.botId,
      botNodeId: params.snapshot.botNodeId,
      botLogin: params.snapshot.botLogin,
      installationId: params.snapshot.installationId,
      installationAccount: { ...params.snapshot.installationAccount },
      repositorySelection: params.snapshot.repositorySelection,
      repositories: params.snapshot.repositories.map((repo) => ({ ...repo })),
      permissions: { ...params.snapshot.permissions },
      publicKeyFingerprint: params.publicKeyFingerprint,
      createdAt: nowIso,
      updatedAt: nowIso,
      originalFileHandling: {
        originalDeleted: false,
        shouldRemindUserToHandleDownload: params.shouldRemindUserToHandleDownload,
        gitHubRevocationNote:
          '本地导入不会删除原 PEM 文件；如需撤销旧密钥，请前往 GitHub App 设置手动撤销。',
      },
    };

    nextBindings.set(bindingId, binding);
    nextKeys.set(bindingId, params.privateKey);
    nextActiveByProfile.set(profileId, bindingId);

    // Granting/replacing mutation: persist durably BEFORE publishing in-memory state.
    if (this.#persistence) {
      this.#persistence.save(toPersistedRecords(nextBindings, nextKeys));
    }

    this.#bindings = nextBindings;
    this.#keys = nextKeys;
    this.#activeByProfile = nextActiveByProfile;
    if (replacedBindingId) {
      this.#onInvalidate?.(replacedBindingId);
    }

    return {
      binding: freezeBinding(binding),
      replacedBindingId,
      previousPublicKeyFingerprint,
    };
  }

  rotateKey(params: RotateKeyParams): RotateKeyResult {
    if (!params.userConfirmedReplace) {
      throw new GitHubAppSecurityError(
        'CONFIRMATION_REQUIRED',
        '轮换 GitHub App 私钥需要用户明确确认',
      );
    }

    const existing = this.#bindings.get(params.bindingId);
    if (!existing || existing.status !== 'active') {
      throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '仅可轮换处于活跃状态的绑定密钥');
    }

    if (params.expectedVersion !== undefined && existing.version !== params.expectedVersion) {
      throw new GitHubAppSecurityError(
        'VERSION_CONFLICT',
        'GitHub App 绑定版本已变更，存在版本冲突，已拒绝轮换',
      );
    }

    if (
      existing.appId !== params.snapshot.appId ||
      existing.appNodeId !== params.snapshot.appNodeId ||
      existing.botNodeId !== params.snapshot.botNodeId ||
      existing.owner.nodeId !== params.snapshot.owner.nodeId
    ) {
      throw new GitHubAppSecurityError(
        'IDENTITY_MISMATCH',
        '新密钥对应的 GitHub App 身份与原绑定不一致，已拒绝轮换',
      );
    }

    const previousPublicKeyFingerprint = existing.publicKeyFingerprint;
    const nowIso = params.nowIso ?? new Date().toISOString();
    const updated: GitHubAppBindingMetadata = {
      ...existing,
      version: existing.version + 1,
      clientId: params.snapshot.clientId,
      appSlug: params.snapshot.appSlug,
      appName: params.snapshot.appName,
      installationId: params.snapshot.installationId,
      installationAccount: { ...params.snapshot.installationAccount },
      repositorySelection: params.snapshot.repositorySelection,
      repositories: params.snapshot.repositories.map((repo) => ({ ...repo })),
      permissions: { ...params.snapshot.permissions },
      publicKeyFingerprint: params.publicKeyFingerprint,
      updatedAt: nowIso,
      rotatedAt: nowIso,
      originalFileHandling: {
        originalDeleted: false,
        shouldRemindUserToHandleDownload: params.shouldRemindUserToHandleDownload,
        gitHubRevocationNote:
          '新密钥已验证并生效，请前往 GitHub App 设置（Credentials -> Key pairs）撤销旧密钥；本地不会自动删除原 PEM 文件。',
      },
    };

    const nextBindings = new Map(this.#bindings);
    const nextKeys = new Map(this.#keys);
    nextBindings.set(existing.bindingId, updated);
    nextKeys.set(existing.bindingId, params.privateKey);

    // Rotating mutation: persist durably BEFORE publishing in-memory state.
    if (this.#persistence) {
      this.#persistence.save(toPersistedRecords(nextBindings, nextKeys));
    }

    this.#bindings = nextBindings;
    this.#keys = nextKeys;
    this.#onInvalidate?.(existing.bindingId);

    return {
      binding: freezeBinding(updated),
      previousPublicKeyFingerprint,
      gitHubRevocationPrompt: updated.originalFileHandling.gitHubRevocationNote,
    };
  }

  disableBinding(
    bindingId: string,
    nowIso = new Date().toISOString(),
    options?: { readonly expectedVersion?: number },
  ): PublicGitHubAppBinding {
    const existing = this.#bindings.get(bindingId);
    if (!existing) {
      throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '未找到指定的 GitHub App 绑定');
    }
    if (existing.status === 'unbound') {
      throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '已解绑的凭据不可再次停用');
    }
    if (options?.expectedVersion !== undefined && existing.version !== options.expectedVersion) {
      throw new GitHubAppSecurityError(
        'VERSION_CONFLICT',
        'GitHub App 绑定版本已变更，存在版本冲突，已拒绝停用',
      );
    }

    const updated: GitHubAppBindingMetadata = {
      ...existing,
      status: 'disabled',
      version: existing.version + 1,
      updatedAt: nowIso,
      disabledAt: nowIso,
    };
    const nextBindings = new Map(this.#bindings);
    const nextActiveByProfile = new Map(this.#activeByProfile);
    nextBindings.set(bindingId, updated);
    if (nextActiveByProfile.get(existing.profileId) === bindingId) {
      nextActiveByProfile.delete(existing.profileId);
    }

    // Revoking mutation: narrow in-memory state & invalidate tokens immediately,
    // then persist durably (throwing on persist failure so caller never sees fake durable success).
    this.#bindings = nextBindings;
    this.#activeByProfile = nextActiveByProfile;
    this.#onInvalidate?.(bindingId);
    if (this.#persistence) {
      this.#persistence.save(toPersistedRecords(this.#bindings, this.#keys));
    }
    return freezeBinding(updated);
  }

  unbindBinding(
    bindingId: string,
    nowIso = new Date().toISOString(),
    options?: { readonly expectedVersion?: number },
  ): {
    readonly binding: PublicGitHubAppBinding;
    readonly gitHubRevocationPrompt: string;
  } {
    const existing = this.#bindings.get(bindingId);
    if (!existing) {
      throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '未找到指定的 GitHub App 绑定');
    }
    if (options?.expectedVersion !== undefined && existing.version !== options.expectedVersion) {
      throw new GitHubAppSecurityError(
        'VERSION_CONFLICT',
        'GitHub App 绑定版本已变更，存在版本冲突，已拒绝解绑',
      );
    }

    const gitHubRevocationPrompt =
      '已完成本地解绑并清除隔离存储中的私钥；本地不会删除磁盘原 PEM 文件，如需彻底撤销请前往 GitHub App 设置删除对应私钥或卸载安装。';
    const updated: GitHubAppBindingMetadata = {
      ...existing,
      status: 'unbound',
      version: existing.version + 1,
      updatedAt: nowIso,
      unboundAt: nowIso,
      originalFileHandling: {
        originalDeleted: false,
        shouldRemindUserToHandleDownload: existing.originalFileHandling.shouldRemindUserToHandleDownload,
        gitHubRevocationNote: gitHubRevocationPrompt,
      },
    };
    const nextBindings = new Map(this.#bindings);
    const nextKeys = new Map(this.#keys);
    const nextActiveByProfile = new Map(this.#activeByProfile);
    nextBindings.set(bindingId, updated);
    nextKeys.delete(bindingId);
    if (nextActiveByProfile.get(existing.profileId) === bindingId) {
      nextActiveByProfile.delete(existing.profileId);
    }

    // Revoking mutation: delete key & invalidate tokens immediately, then persist durably.
    this.#bindings = nextBindings;
    this.#keys = nextKeys;
    this.#activeByProfile = nextActiveByProfile;
    this.#onInvalidate?.(bindingId);
    if (this.#persistence) {
      this.#persistence.save(toPersistedRecords(this.#bindings, this.#keys));
    }

    return {
      binding: freezeBinding(updated),
      gitHubRevocationPrompt,
    };
  }
}
