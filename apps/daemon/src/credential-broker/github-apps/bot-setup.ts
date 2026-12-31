import {
  callGitHubApi,
  verifyGitHubAppInstallation,
} from './github-api.js';
import { signGitHubAppJwt } from './jwt.js';
import {
  createTrustedPemImportFromBytes,
  importTrustedPem,
  isTrustedPemSource,
} from './pem-import.js';
import {
  assertIsolationBoundary,
  ROLE_PERMISSION_POLICIES,
  validateGitHubNodeId,
  validateGitHubSlug,
  validateNonEmptyString,
  validatePermissionsForRole,
  validatePositiveSafeInt,
  validateRepositoryFullName,
} from './policy.js';
import type { GitHubAppsCredentialService } from './service.js';
import {
  GitHubAppSecurityError,
  type ExpectedGitHubAppTarget,
  type GitHubAppRole,
  type GitHubHttpClient,
  type GitHubPermissions,
  type PublicGitHubAppBinding,
} from './types.js';

export interface GitHubBotCommitIdentity {
  readonly name: string;
  readonly email: string;
  readonly botId: number;
  readonly botNodeId: string;
  readonly botLogin: string;
}

export interface GitHubBotRepositoryRef {
  readonly id: number;
  readonly nodeId: string;
  readonly fullName: string;
}

/**
 * Strictly non-secret binding reference exposed to Desktop, Web UI, and downstream
 * consumers (e.g. Track C merge/review attribution). Never contains PEMs, private keys,
 * JWTs, installation tokens, or local file paths.
 */
export interface GitHubBotBindingRef {
  readonly bindingId: string;
  readonly version: number;
  readonly profileId: string;
  readonly role: GitHubAppRole;
  readonly status: 'active' | 'disabled' | 'unbound';
  readonly appId: number;
  readonly appNodeId: string;
  readonly clientId: string;
  readonly appSlug: string;
  readonly appName: string;
  readonly ownerLogin: string;
  readonly ownerNodeId: string;
  readonly installationId: number;
  readonly installationAccountLogin: string;
  readonly installationAccountNodeId: string;
  readonly repositorySelection: 'selected' | 'all';
  readonly repositories: readonly GitHubBotRepositoryRef[];
  readonly permissions: GitHubPermissions;
  readonly publicKeyFingerprint: string;
  readonly commitIdentity: GitHubBotCommitIdentity;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly rotatedAt?: string;
  readonly originalFileReminder: string;
}

export interface GitHubAppRegistrationGuide {
  readonly role: GitHubAppRole;
  readonly roleLabel: string;
  readonly createUrl: string;
  readonly permissions: GitHubPermissions;
  readonly forbiddenPermissions: readonly string[];
  readonly manifest: {
    readonly name: string;
    readonly url: string;
    readonly public: false;
    readonly default_permissions: GitHubPermissions;
    readonly default_events: readonly string[];
    readonly request_oauth_on_install: false;
  };
  readonly steps: readonly string[];
  readonly completionChecks: readonly string[];
}

export interface GitHubAppInstallGuidance {
  readonly appId: number;
  readonly appNodeId: string;
  readonly clientId: string;
  readonly appSlug: string;
  readonly appName: string;
  readonly ownerLogin: string;
  readonly installUrl: string;
  readonly expectedRepositories: readonly string[];
  readonly reason: 'not_installed' | 'installation_not_found' | 'target_owner_not_installed';
  readonly summary: string;
  readonly steps: readonly string[];
}

export interface ExistingAppImportInput {
  readonly profileId: string;
  readonly role: GitHubAppRole;
  readonly pemSource: unknown;
  readonly expectedAppId?: number;
  readonly expectedClientId?: string;
  readonly installationId?: number;
  readonly repositories: readonly {
    readonly fullName: string;
    readonly id?: number;
    readonly nodeId?: string;
  }[];
  readonly userConfirmedReplace?: boolean;
  readonly assertBeforeCommit?: () => void | Promise<void>;
}

export type ExistingAppImportOutcome =
  | {
    readonly status: 'bound';
    readonly binding: GitHubBotBindingRef;
    readonly replacedBindingId?: string;
    readonly previousPublicKeyFingerprint?: string;
  }
  | {
    readonly status: 'not_installed';
    readonly guidance: GitHubAppInstallGuidance;
  };

export interface RotateBotKeyInput {
  readonly bindingId: string;
  readonly pemSource: unknown;
  readonly installationId?: number;
  readonly repositories?: readonly {
    readonly fullName: string;
    readonly id?: number;
    readonly nodeId?: string;
  }[];
  readonly userConfirmedReplace: boolean;
  readonly assertBeforeCommit?: () => void | Promise<void>;
}

export interface RotateBotKeyOutcome {
  readonly status: 'rotated';
  readonly binding: GitHubBotBindingRef;
  readonly previousPublicKeyFingerprint: string;
  readonly gitHubRevocationPrompt: string;
}

export interface UnbindBotOutcome {
  readonly status: 'unbound';
  readonly binding: GitHubBotBindingRef;
  readonly gitHubRevocationPrompt: string;
}

/**
 * Derives the standard GitHub App Bot Git commit identity from a verified binding.
 * Format matches GitHub's official bot noreply address:
 *   name:  `<appSlug>[bot]`
 *   email: `<botId>+<appSlug>[bot]@users.noreply.github.com`
 */
export function deriveGitHubBotCommitIdentity(
  binding: Pick<PublicGitHubAppBinding, 'botId' | 'botNodeId' | 'botLogin'>,
): GitHubBotCommitIdentity {
  return Object.freeze({
    name: binding.botLogin,
    email: `${binding.botId}+${binding.botLogin}@users.noreply.github.com`,
    botId: binding.botId,
    botNodeId: binding.botNodeId,
    botLogin: binding.botLogin,
  });
}

/**
 * Projects a verified PublicGitHubAppBinding into a non-secret GitHubBotBindingRef
 * suitable for Desktop/Web display and Track C attribution/binding lookup.
 */
export function toGitHubBotBindingRef(binding: PublicGitHubAppBinding): GitHubBotBindingRef {
  return Object.freeze({
    bindingId: binding.bindingId,
    version: binding.version,
    profileId: binding.profileId,
    role: binding.role,
    status: binding.status,
    appId: binding.appId,
    appNodeId: binding.appNodeId,
    clientId: binding.clientId,
    appSlug: binding.appSlug,
    appName: binding.appName,
    ownerLogin: binding.owner.login,
    ownerNodeId: binding.owner.nodeId,
    installationId: binding.installationId,
    installationAccountLogin: binding.installationAccount.login,
    installationAccountNodeId: binding.installationAccount.nodeId,
    repositorySelection: binding.repositorySelection,
    repositories: Object.freeze(
      binding.repositories.map((repo) =>
        Object.freeze({
          id: repo.id,
          nodeId: repo.nodeId,
          fullName: repo.fullName,
        }),
      ),
    ),
    permissions: Object.freeze({ ...binding.permissions }),
    publicKeyFingerprint: binding.publicKeyFingerprint,
    commitIdentity: deriveGitHubBotCommitIdentity(binding),
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
    ...(binding.rotatedAt ? { rotatedAt: binding.rotatedAt } : {}),
    originalFileReminder: binding.originalFileHandling.gitHubRevocationNote,
  });
}

/**
 * Builds the minimal-permission GitHub App registration wizard data for executor (公输)
 * or reviewer (明鉴). Permissions strictly match ROLE_PERMISSION_POLICIES.
 */
export function buildGitHubAppRegistrationGuide(
  role: GitHubAppRole,
  options?: { readonly appNameSuggestion?: string },
): GitHubAppRegistrationGuide {
  const isExecutor = role === 'executor';
  const permissions = ROLE_PERMISSION_POLICIES[role].maxAllowed;
  const defaultName = isExecutor ? 'quest-gongshu-bot' : 'quest-mingjian-bot';
  const appName = options?.appNameSuggestion?.trim() || defaultName;

  return Object.freeze({
    role,
    roleLabel: isExecutor ? '公输（执行者）' : '明鉴（独立审查者）',
    createUrl: 'https://github.com/settings/apps/new',
    permissions: Object.freeze({ ...permissions }),
    forbiddenPermissions: Object.freeze(
      isExecutor
        ? [
          '禁止授予 checks:write（审查检查归明鉴独立拥有）',
          '禁止授予 administration、workflows 或组织级写权限',
          '禁止在安装时选择 All repositories（仅选目标仓库）',
        ]
        : [
          '禁止授予 contents:write 或 pull_requests:write（合入与代码写入归公输拥有）',
          '禁止授予 administration、workflows 或组织级写权限',
          '禁止在安装时选择 All repositories（仅选目标仓库）',
        ],
    ),
    manifest: Object.freeze({
      name: appName,
      url: 'https://github.com/iwishwp/Quest',
      public: false as const,
      default_permissions: Object.freeze({ ...permissions }),
      default_events: Object.freeze([]),
      request_oauth_on_install: false as const,
    }),
    steps: Object.freeze([
      `打开 GitHub App 创建页（https://github.com/settings/apps/new），为「${isExecutor ? '公输' : '明鉴'}」创建独立私有 App（不与人类账号或其他智能体共用）。`,
      isExecutor
        ? '在 Repository permissions 中仅开启 Contents: Read and write、Pull requests: Read and write、Metadata: Read-only；取消 Webhook（非必需）。'
        : '在 Repository permissions 中仅开启 Checks: Read and write、Pull requests: Read-only、Contents: Read-only、Metadata: Read-only；取消 Webhook（非必需）。',
      '创建完成后进入 Private keys 区域点击 Generate a private key 下载 .pem 私钥文件，并记录 App ID 或 Client ID。',
      '在 Install App 页面将该 App 安装到目标账号/组织，且仅勾选「Only select repositories」并选中需要授权的目标仓库。',
      '返回 Quest 智能体管理，填入 App ID（或 Client ID）与目标仓库，通过系统文件选择器导入 .pem 完成核验绑定。',
    ]),
    completionChecks: Object.freeze([
      '已获取 App ID 或 Client ID',
      '已生成并下载未加密的 RSA .pem 私钥文件',
      '已在目标仓库完成安装且选择范围为 Only select repositories',
    ]),
  });
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GitHubAppSecurityError('UPSTREAM_ERROR', `GitHub 返回了无效的 ${label} 数据`);
  }
  return value as Record<string, unknown>;
}

interface DiscoveredInstallation {
  readonly id: number;
  readonly appId: number;
  readonly appSlug: string;
  readonly accountLogin: string;
  readonly accountNodeId: string;
  readonly suspended: boolean;
}

function parseInstallationListItem(raw: unknown): DiscoveredInstallation | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const account = obj.account as Record<string, unknown> | undefined;
  if (
    typeof obj.id !== 'number'
    || !Number.isSafeInteger(obj.id)
    || obj.id <= 0
    || typeof obj.app_id !== 'number'
    || typeof obj.app_slug !== 'string'
    || !account
    || typeof account.login !== 'string'
    || typeof account.node_id !== 'string'
  ) {
    return undefined;
  }
  return {
    id: obj.id,
    appId: obj.app_id,
    appSlug: obj.app_slug,
    accountLogin: account.login,
    accountNodeId: account.node_id,
    suspended: obj.suspended_at !== null && obj.suspended_at !== undefined,
  };
}

/**
 * Facade over the existing GitHubAppsCredentialService that adds:
 * - Installation discovery & structured "not installed" guidance (never fake success)
 * - Non-secret GitHubBotBindingRef & GitHubBotCommitIdentity projections for UI and Track C
 * - Minimal-permission registration wizard helpers
 *
 * Does NOT alter merge or review execution flows.
 */
export class GitHubBotSetupService {
  readonly #appsService: GitHubAppsCredentialService;
  readonly #http: GitHubHttpClient;
  readonly #now: () => number;

  constructor(options: {
    readonly appsService: GitHubAppsCredentialService;
    readonly http: GitHubHttpClient;
    readonly now?: () => number;
  }) {
    this.#appsService = options.appsService;
    this.#http = options.http;
    this.#now = options.now ?? (() => Date.now());
  }

  getActiveBindingRefByProfile(profileId: string): GitHubBotBindingRef | undefined {
    const binding = this.#appsService.getActiveBindingByProfile(profileId);
    return binding ? toGitHubBotBindingRef(binding) : undefined;
  }

  getCommitIdentityByProfile(profileId: string): GitHubBotCommitIdentity | undefined {
    const binding = this.#appsService.getActiveBindingByProfile(profileId);
    return binding ? deriveGitHubBotCommitIdentity(binding) : undefined;
  }

  listActiveBindingRefs(): readonly GitHubBotBindingRef[] {
    return Object.freeze(
      this.#appsService
        .listBindings()
        .filter((b) => b.status === 'active')
        .map(toGitHubBotBindingRef),
    );
  }

  /**
   * Verifies an existing GitHub App via trusted PEM source:
   * - Validates isolation, PEM format, App identity, role permissions, and installations.
   * - If the App is not yet installed for the target owner/installationId, returns
   *   `{ status: 'not_installed', guidance }` without persisting any binding.
   * - If installed, delegates to `GitHubAppsCredentialService.importAndBind` to verify
   *   scoped installation token, immutable repo IDs, and store the binding.
   */
  async importAndBindExistingApp(input: ExistingAppImportInput): Promise<ExistingAppImportOutcome> {
    assertIsolationBoundary(this.#appsService.getIsolationContext());

    if (!isTrustedPemSource(input.pemSource)) {
      throw new GitHubAppSecurityError(
        'UNTRUSTED_PEM_SOURCE',
        '仅允许经受信宿主文件选择器导入 PEM，拒绝普通进程或渲染层传入私钥文本或路径',
      );
    }

    if (!input.repositories || input.repositories.length === 0) {
      throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '请至少指定一个目标仓库（owner/repo）');
    }

    const normalizedRepos = input.repositories.map((repo) => ({
      fullName: validateRepositoryFullName(repo.fullName),
      id: repo.id,
      nodeId: repo.nodeId,
    }));

    const targetOwners = new Set(normalizedRepos.map((r) => r.fullName.split('/')[0].toLowerCase()));
    if (targetOwners.size !== 1) {
      throw new GitHubAppSecurityError(
        'REPOSITORY_MISMATCH',
        '单次绑定的目标仓库必须属于同一个 GitHub 账号或组织安装',
      );
    }
    const targetOwnerLower = [...targetOwners][0];

    const issuer = input.expectedClientId?.trim() || (input.expectedAppId ? String(input.expectedAppId) : '');
    if (!issuer) {
      throw new GitHubAppSecurityError(
        'IDENTITY_MISMATCH',
        '导入已有 GitHub App 时必须提供 App ID 或 Client ID',
      );
    }

    await input.assertBeforeCommit?.();

    const rawBytes = await input.pemSource.readBytes();
    try {
      await input.assertBeforeCommit?.();
      const probeSource = createTrustedPemImportFromBytes(rawBytes, {
        sourceKind: input.pemSource.sourceKind,
        fileNameHint: input.pemSource.fileNameHint,
      });
      const imported = await importTrustedPem(probeSource);

      const jwt = signGitHubAppJwt({
        issuer,
        privateKey: imported.privateKey,
        nowMs: this.#now(),
      });

      // 1. Inspect /app to verify identity, owner, and role permissions before checking installations.
      const appRaw = asRecord(
        await callGitHubApi(this.#http, {
          path: '/app',
          method: 'GET',
          bearerToken: jwt,
          expectedStatuses: [200],
        }),
        'app',
      );

      const appId = validatePositiveSafeInt(appRaw.id, 'app.id');
      const appNodeId = validateGitHubNodeId(appRaw.node_id, 'app.node_id');
      const clientId = validateNonEmptyString(appRaw.client_id, 'app.client_id');
      const appSlug = validateGitHubSlug(appRaw.slug);
      const appName = validateNonEmptyString(appRaw.name, 'app.name');
      const ownerObj = asRecord(appRaw.owner, 'app.owner');
      const ownerLogin = validateNonEmptyString(ownerObj.login, 'app.owner.login');

      if (input.expectedAppId !== undefined && appId !== input.expectedAppId) {
        throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '私钥对应的 App ID 与输入不符');
      }
      if (input.expectedClientId !== undefined && clientId !== input.expectedClientId) {
        throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '私钥对应的 Client ID 与输入不符');
      }

      // Enforce least-privilege permissions at App level immediately.
      validatePermissionsForRole(input.role, asRecord(appRaw.permissions, 'app.permissions'));

      // 2. Discover or verify installation existence.
      let resolvedInstallationId = input.installationId;
      if (resolvedInstallationId === undefined) {
        const installationsRaw = await callGitHubApi(this.#http, {
          path: '/app/installations',
          method: 'GET',
          bearerToken: jwt,
          expectedStatuses: [200],
        });
        const items = Array.isArray(installationsRaw)
          ? installationsRaw
            .map(parseInstallationListItem)
            .filter((item): item is DiscoveredInstallation => item !== undefined && item.appId === appId)
          : [];

        if (items.length === 0) {
          return {
            status: 'not_installed',
            guidance: buildInstallGuidance({
              appId,
              appNodeId,
              clientId,
              appSlug,
              appName,
              ownerLogin,
              expectedRepositories: normalizedRepos.map((r) => r.fullName),
              reason: 'not_installed',
            }),
          };
        }

        const matched = items.find((item) => item.accountLogin.toLowerCase() === targetOwnerLower);
        if (!matched) {
          return {
            status: 'not_installed',
            guidance: buildInstallGuidance({
              appId,
              appNodeId,
              clientId,
              appSlug,
              appName,
              ownerLogin,
              expectedRepositories: normalizedRepos.map((r) => r.fullName),
              reason: 'target_owner_not_installed',
            }),
          };
        }
        if (matched.suspended) {
          throw new GitHubAppSecurityError('INSTALLATION_SUSPENDED', '该 GitHub App 安装已被暂停，拒绝启用');
        }
        resolvedInstallationId = matched.id;
      } else {
        // Explicit installationId provided: check if it exists before full bind so 404 yields install guidance.
        try {
          await callGitHubApi(this.#http, {
            path: `/app/installations/${validatePositiveSafeInt(resolvedInstallationId, 'installationId')}`,
            method: 'GET',
            bearerToken: jwt,
            expectedStatuses: [200],
          });
        } catch (error) {
          if (error instanceof GitHubAppSecurityError && error.code === 'REPOSITORY_MISMATCH') {
            return {
              status: 'not_installed',
              guidance: buildInstallGuidance({
                appId,
                appNodeId,
                clientId,
                appSlug,
                appName,
                ownerLogin,
                expectedRepositories: normalizedRepos.map((r) => r.fullName),
                reason: 'installation_not_found',
              }),
            };
          }
          throw error;
        }
      }

      // 3. Delegate to the existing GitHubAppsCredentialService.importAndBind for full verification & binding.
      const bindSource = createTrustedPemImportFromBytes(rawBytes, {
        sourceKind: input.pemSource.sourceKind,
        fileNameHint: input.pemSource.fileNameHint,
      });
      const target: ExpectedGitHubAppTarget = {
        expectedAppId: input.expectedAppId ?? appId,
        expectedClientId: input.expectedClientId ?? clientId,
        installationId: resolvedInstallationId,
        repositories: normalizedRepos,
      };
      const saved = await this.#appsService.importAndBind({
        profileId: input.profileId,
        role: input.role,
        pemSource: bindSource,
        target,
        userConfirmedReplace: input.userConfirmedReplace,
        assertBeforeCommit: input.assertBeforeCommit,
      });

      return {
        status: 'bound',
        binding: toGitHubBotBindingRef(saved.binding),
        replacedBindingId: saved.replacedBindingId,
        previousPublicKeyFingerprint: saved.previousPublicKeyFingerprint,
      };
    } finally {
      rawBytes.fill(0);
    }
  }

  async rotateBindingKey(input: RotateBotKeyInput): Promise<RotateBotKeyOutcome> {
    assertIsolationBoundary(this.#appsService.getIsolationContext());
    await input.assertBeforeCommit?.();
    const existing = this.#appsService.getBinding(input.bindingId);
    if (!existing || existing.status !== 'active') {
      throw new GitHubAppSecurityError('BINDING_NOT_ACTIVE', '仅可轮换处于活跃状态的绑定密钥');
    }

    const target: ExpectedGitHubAppTarget = {
      expectedAppId: existing.appId,
      expectedClientId: existing.clientId,
      expectedOwnerNodeId: existing.owner.nodeId,
      installationId: input.installationId ?? existing.installationId,
      repositories:
        input.repositories && input.repositories.length > 0
          ? input.repositories
          : existing.repositories.map((repo) => ({
            fullName: repo.fullName,
            id: repo.id,
            nodeId: repo.nodeId,
          })),
    };

    const rotated = await this.#appsService.rotateBindingKey({
      bindingId: input.bindingId,
      pemSource: input.pemSource,
      target,
      userConfirmedReplace: input.userConfirmedReplace,
      assertBeforeCommit: input.assertBeforeCommit,
    });

    return {
      status: 'rotated',
      binding: toGitHubBotBindingRef(rotated.binding),
      previousPublicKeyFingerprint: rotated.previousPublicKeyFingerprint,
      gitHubRevocationPrompt: rotated.gitHubRevocationPrompt,
    };
  }

  unbindBinding(
    bindingId: string,
    options?: { readonly assertBeforeCommit?: () => void },
  ): UnbindBotOutcome {
    assertIsolationBoundary(this.#appsService.getIsolationContext());
    const result = this.#appsService.unbindBinding(bindingId, options);
    return {
      status: 'unbound',
      binding: toGitHubBotBindingRef(result.binding),
      gitHubRevocationPrompt: result.gitHubRevocationPrompt,
    };
  }
}

function buildInstallGuidance(params: {
  readonly appId: number;
  readonly appNodeId: string;
  readonly clientId: string;
  readonly appSlug: string;
  readonly appName: string;
  readonly ownerLogin: string;
  readonly expectedRepositories: readonly string[];
  readonly reason: GitHubAppInstallGuidance['reason'];
}): GitHubAppInstallGuidance {
  const installUrl = `https://github.com/apps/${encodeURIComponent(params.appSlug)}/installations/new`;
  const repoSummary = params.expectedRepositories.join('、');
  const summary =
    params.reason === 'installation_not_found'
      ? `已核验私钥与 App「${params.appName}」(${params.appSlug}) 归属，但未找到指定的 Installation ID，请确认安装记录后重试。`
      : params.reason === 'target_owner_not_installed'
        ? `已核验私钥与 App「${params.appName}」(${params.appSlug}) 归属，但尚未安装到目标仓库所属账号/组织（${repoSummary}）。`
        : `已核验私钥与 App「${params.appName}」(${params.appSlug}) 归属，但该 App 尚未完成安装，无法启用绑定。`;

  return Object.freeze({
    appId: params.appId,
    appNodeId: params.appNodeId,
    clientId: params.clientId,
    appSlug: params.appSlug,
    appName: params.appName,
    ownerLogin: params.ownerLogin,
    installUrl,
    expectedRepositories: Object.freeze([...params.expectedRepositories]),
    reason: params.reason,
    summary,
    steps: Object.freeze([
      '点击「前往 GitHub 安装 App」打开官方安装页面。',
      '选择目标仓库所属的 GitHub 账号或组织。',
      `在 Repository access 中选择「Only select repositories」，仅勾选：${repoSummary}。`,
      '点击 Install 完成安装后，返回 Quest 点击「重新选择 PEM 并核验绑定」。',
    ]),
  });
}

// Re-export helper type for convenience without touching github-api.ts
export { verifyGitHubAppInstallation };
