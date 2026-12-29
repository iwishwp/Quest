import { requestScopedInstallationToken } from './github-api.js';
import { validatePermissionsForRole } from './policy.js';
import type { GitHubAppBindingStore } from './store.js';
import {
  GitHubAppSecurityError,
  type GitHubHttpClient,
  type GitHubPermissions,
  type GitHubRepositoryBinding,
  type PublicGitHubAppBinding,
} from './types.js';

const EXPIRY_SAFETY_BUFFER_MS = 60_000;

interface CachedToken {
  readonly bindingId: string;
  readonly token: string;
  readonly expiresAtMs: number;
}

function canonicalPermissionsKey(permissions: GitHubPermissions): string {
  return Object.entries(permissions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v}`)
    .join(',');
}

/**
 * Keeps short-lived GitHub App installation tokens strictly inside the broker.
 * Never returns raw tokens to external callers; always executes work via callback.
 */
export class InstallationTokenManager {
  readonly #store: GitHubAppBindingStore;
  readonly #http: GitHubHttpClient;
  readonly #now: () => number;
  readonly #cache = new Map<string, CachedToken>();
  readonly #bindingEpoch = new Map<string, number>();
  #globalEpoch = 0;

  constructor(options: {
    readonly store: GitHubAppBindingStore;
    readonly http: GitHubHttpClient;
    readonly now?: () => number;
  }) {
    this.#store = options.store;
    this.#http = options.http;
    this.#now = options.now ?? (() => Date.now());
  }

  invalidateBinding(bindingId: string): void {
    this.#bindingEpoch.set(bindingId, (this.#bindingEpoch.get(bindingId) ?? 0) + 1);
    for (const [key, entry] of this.#cache.entries()) {
      if (entry.bindingId === bindingId) {
        this.#cache.delete(key);
      }
    }
  }

  invalidateAll(): void {
    this.#globalEpoch += 1;
    this.#cache.clear();
  }

  getCachedCountForTest(): number {
    return this.#cache.size;
  }

  async withInstallationToken<T>(
    params: {
      readonly bindingId: string;
      readonly expectedVersion?: number;
      readonly expectedFingerprint?: string;
      readonly repositoryFullName: string;
      readonly repositoryNodeId: string;
      readonly permissions: GitHubPermissions;
      readonly requireCheckWrite?: boolean;
    },
    fn: (context: {
      readonly token: string;
      readonly binding: PublicGitHubAppBinding;
      readonly repository: GitHubRepositoryBinding;
    }) => Promise<T>,
  ): Promise<T> {
    const { binding, privateKey } = this.#store.getActiveKeyMaterial(params.bindingId);
    if (params.expectedVersion !== undefined && binding.version !== params.expectedVersion) {
      throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', 'GitHub App 绑定版本已变更，请重新授权');
    }
    if (
      params.expectedFingerprint !== undefined &&
      binding.publicKeyFingerprint !== params.expectedFingerprint
    ) {
      throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', 'GitHub App 密钥指纹已变更，请重新授权');
    }

    const repository = binding.repositories.find(
      (repo) =>
        repo.fullName === params.repositoryFullName && repo.nodeId === params.repositoryNodeId,
    );
    if (!repository) {
      throw new GitHubAppSecurityError(
        'REPOSITORY_MISMATCH',
        '目标仓库或其 immutable ID 不在该 GitHub App 绑定授权范围内',
      );
    }

    const normalizedPerms = validatePermissionsForRole(binding.role, params.permissions, {
      requireCheckWrite: params.requireCheckWrite,
    });

    const cacheKey = [
      binding.bindingId,
      binding.version,
      binding.publicKeyFingerprint,
      binding.installationId,
      repository.id,
      canonicalPermissionsKey(normalizedPerms),
    ].join('|');

    const nowMs = this.#now();
    let cached = this.#cache.get(cacheKey);
    if (!cached || cached.expiresAtMs - EXPIRY_SAFETY_BUFFER_MS <= nowMs) {
      const epochBefore = this.#bindingEpoch.get(binding.bindingId) ?? 0;
      const globalEpochBefore = this.#globalEpoch;

      const issued = await requestScopedInstallationToken(this.#http, {
        issuer: binding.clientId,
        privateKey,
        installationId: binding.installationId,
        role: binding.role,
        permissions: normalizedPerms,
        repositoryIds: [repository.id],
        nowMs,
      });

      // Re-verify binding was NOT disabled, unbound, rotated, or invalidated while minting.
      const epochAfter = this.#bindingEpoch.get(binding.bindingId) ?? 0;
      const latestBinding = this.#store.getBinding(binding.bindingId);
      const stillAuthorizedRepo = latestBinding?.repositories.some(
        (repo) => repo.id === repository.id && repo.nodeId === repository.nodeId,
      );
      if (
        epochAfter !== epochBefore ||
        this.#globalEpoch !== globalEpochBefore ||
        !latestBinding ||
        latestBinding.status !== 'active' ||
        latestBinding.version !== binding.version ||
        latestBinding.publicKeyFingerprint !== binding.publicKeyFingerprint ||
        !stillAuthorizedRepo
      ) {
        throw new GitHubAppSecurityError(
          'BINDING_NOT_ACTIVE',
          '安装令牌签发期间绑定已停用、解绑或轮换，已丢弃令牌并中止操作',
        );
      }

      if (issued.repositories) {
        const matched = issued.repositories.some(
          (repo) => repo.id === repository.id && repo.nodeId === repository.nodeId,
        );
        if (!matched || issued.repositories.length !== 1) {
          throw new GitHubAppSecurityError(
            'REPOSITORY_MISMATCH',
            '签发的安装令牌仓库范围超出或偏离目标仓库',
          );
        }
      }

      cached = {
        bindingId: binding.bindingId,
        token: issued.token,
        expiresAtMs: issued.expiresAtMs,
      };
      this.#cache.set(cacheKey, cached);
    }

    return fn({
      token: cached.token,
      binding,
      repository,
    });
  }
}
