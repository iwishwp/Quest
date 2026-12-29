import { randomUUID, type KeyObject } from 'node:crypto';
import {
  GitHubAppSecurityError,
  type GitHubAppBindingMetadata,
  type GitHubAppRole,
  type GitHubOwnerIdentity,
  type GitHubPermissions,
  type GitHubRepositoryBinding,
  type PublicGitHubAppBinding,
} from './types.js';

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

/**
 * Isolated in-memory binding metadata and private-key vault.
 * Private keys stay inside #keys and are never serialized or exposed in public binding views.
 */
export class GitHubAppBindingStore {
  readonly #bindings = new Map<string, GitHubAppBindingMetadata>();
  readonly #keys = new Map<string, KeyObject>();
  readonly #activeByProfile = new Map<string, string>();
  readonly #onInvalidate?: (bindingId: string) => void;

  constructor(options?: { readonly onInvalidate?: (bindingId: string) => void }) {
    this.#onInvalidate = options?.onInvalidate;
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
      this.#bindings.set(existing.bindingId, {
        ...existing,
        status: 'unbound',
        version: existing.version + 1,
        updatedAt: nowIso,
        unboundAt: nowIso,
      });
      this.#keys.delete(existing.bindingId);
      this.#onInvalidate?.(existing.bindingId);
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

    this.#bindings.set(bindingId, binding);
    this.#keys.set(bindingId, params.privateKey);
    this.#activeByProfile.set(profileId, bindingId);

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

    this.#bindings.set(existing.bindingId, updated);
    this.#keys.set(existing.bindingId, params.privateKey);
    this.#onInvalidate?.(existing.bindingId);

    return {
      binding: freezeBinding(updated),
      previousPublicKeyFingerprint,
      gitHubRevocationPrompt: updated.originalFileHandling.gitHubRevocationNote,
    };
  }

  disableBinding(bindingId: string, nowIso = new Date().toISOString()): PublicGitHubAppBinding {
    const existing = this.#bindings.get(bindingId);
    if (!existing) {
      throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '未找到指定的 GitHub App 绑定');
    }
    if (existing.status === 'unbound') {
      throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '已解绑的凭据不可再次停用');
    }

    const updated: GitHubAppBindingMetadata = {
      ...existing,
      status: 'disabled',
      version: existing.version + 1,
      updatedAt: nowIso,
      disabledAt: nowIso,
    };
    this.#bindings.set(bindingId, updated);
    if (this.#activeByProfile.get(existing.profileId) === bindingId) {
      this.#activeByProfile.delete(existing.profileId);
    }
    this.#onInvalidate?.(bindingId);
    return freezeBinding(updated);
  }

  unbindBinding(bindingId: string, nowIso = new Date().toISOString()): {
    readonly binding: PublicGitHubAppBinding;
    readonly gitHubRevocationPrompt: string;
  } {
    const existing = this.#bindings.get(bindingId);
    if (!existing) {
      throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '未找到指定的 GitHub App 绑定');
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
    this.#bindings.set(bindingId, updated);
    this.#keys.delete(bindingId);
    if (this.#activeByProfile.get(existing.profileId) === bindingId) {
      this.#activeByProfile.delete(existing.profileId);
    }
    this.#onInvalidate?.(bindingId);

    return {
      binding: freezeBinding(updated),
      gitHubRevocationPrompt,
    };
  }
}
