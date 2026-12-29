import type { KeyObject } from 'node:crypto';
import { signGitHubAppJwt } from './jwt.js';
import {
  ROLE_PERMISSION_POLICIES,
  validateGitHubNodeId,
  validateGitHubSlug,
  validateNonEmptyString,
  validatePermissionsForRole,
  validatePositiveSafeInt,
  validateRepositoryFullName,
} from './policy.js';
import type { VerifiedAppSnapshot } from './store.js';
import {
  GitHubAppSecurityError,
  type ExpectedGitHubAppTarget,
  type GitHubAppRole,
  type GitHubHttpClient,
  type GitHubOwnerIdentity,
  type GitHubPermissions,
  type GitHubRepositoryBinding,
} from './types.js';

export const GITHUB_API_ORIGIN = 'https://api.github.com';
export const GITHUB_API_VERSION = '2022-11-28';
const DEFAULT_TIMEOUT_MS = 15_000;

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GitHubAppSecurityError('UPSTREAM_ERROR', `GitHub 返回了无效的 ${label} 数据`);
  }
  return value as Record<string, unknown>;
}

function parseOwner(value: unknown, label: string): GitHubOwnerIdentity {
  const obj = asRecord(value, label);
  const type = obj.type;
  if (type !== 'User' && type !== 'Organization') {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', `${label} 类型不受支持`);
  }
  return {
    id: validatePositiveSafeInt(obj.id, `${label}.id`),
    nodeId: validateGitHubNodeId(obj.node_id, `${label}.node_id`),
    login: validateNonEmptyString(obj.login, `${label}.login`),
    type,
  };
}

function parseRepository(value: unknown): GitHubRepositoryBinding & { archived: boolean; disabled: boolean } {
  const obj = asRecord(value, 'repository');
  const owner = parseOwner(obj.owner, 'repository.owner');
  return {
    id: validatePositiveSafeInt(obj.id, 'repository.id'),
    nodeId: validateGitHubNodeId(obj.node_id, 'repository.node_id'),
    fullName: validateRepositoryFullName(validateNonEmptyString(obj.full_name, 'repository.full_name')),
    ownerNodeId: owner.nodeId,
    ownerLogin: owner.login,
    archived: obj.archived === true,
    disabled: obj.disabled === true,
  };
}

export async function callGitHubApi(
  http: GitHubHttpClient,
  params: {
    readonly path: string;
    readonly method: 'GET' | 'POST' | 'PUT';
    readonly bearerToken: string;
    readonly body?: Record<string, unknown>;
    readonly expectedStatuses: readonly number[];
    readonly timeoutMs?: number;
  },
): Promise<unknown> {
  if (!params.path.startsWith('/') || params.path.includes('..') || params.path.includes('\\')) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '拒绝非法的 GitHub API 路径');
  }
  const url = `${GITHUB_API_ORIGIN}${params.path}`;
  const parsed = new URL(url);
  if (parsed.origin !== GITHUB_API_ORIGIN) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '仅允许访问 https://api.github.com');
  }

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${params.bearerToken}`,
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
    'User-Agent': 'Quest-Credential-Broker/1.0',
  };
  let serializedBody: string | undefined;
  if (params.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(params.body);
  }

  let response;
  try {
    response = await http({
      url,
      method: params.method,
      headers,
      body: serializedBody,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(params.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof GitHubAppSecurityError) throw error;
    throw new GitHubAppSecurityError('UPSTREAM_ERROR', '无法连接 GitHub API，请稍后重试');
  }

  if (response.redirected) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', 'GitHub API 返回了不允许的重定向');
  }
  if (!params.expectedStatuses.includes(response.status)) {
    if (response.status === 401 || response.status === 403) {
      throw new GitHubAppSecurityError('IDENTITY_MISMATCH', 'GitHub App 密钥或安装权限校验未通过');
    }
    if (response.status === 404) {
      throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '未找到目标 GitHub App、安装或仓库');
    }
    throw new GitHubAppSecurityError('UPSTREAM_ERROR', `GitHub API 返回异常状态 (${response.status})`);
  }

  try {
    return await response.json();
  } catch {
    throw new GitHubAppSecurityError('UPSTREAM_ERROR', '无法解析 GitHub API 响应');
  }
}

export interface IssuedInstallationToken {
  readonly token: string;
  readonly expiresAtMs: number;
  readonly permissions: GitHubPermissions;
  readonly repositorySelection: 'selected' | 'all';
  readonly repositories?: readonly (GitHubRepositoryBinding & { archived: boolean; disabled: boolean })[];
}

export async function requestScopedInstallationToken(
  http: GitHubHttpClient,
  params: {
    readonly issuer: string;
    readonly privateKey: KeyObject;
    readonly installationId: number;
    readonly role: GitHubAppRole;
    readonly permissions: GitHubPermissions;
    readonly repositoryIds?: readonly number[];
    readonly repositoryNames?: readonly string[];
    readonly nowMs?: number;
  },
): Promise<IssuedInstallationToken> {
  const jwt = signGitHubAppJwt({
    issuer: params.issuer,
    privateKey: params.privateKey,
    nowMs: params.nowMs,
  });

  const body: Record<string, unknown> = {
    permissions: params.permissions,
  };
  if (params.repositoryIds && params.repositoryIds.length > 0) {
    body.repository_ids = [...params.repositoryIds];
  } else if (params.repositoryNames && params.repositoryNames.length > 0) {
    body.repositories = [...params.repositoryNames];
  } else {
    throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '签发安装令牌必须显式限定目标仓库');
  }

  const raw = asRecord(
    await callGitHubApi(http, {
      path: `/app/installations/${validatePositiveSafeInt(params.installationId, 'installationId')}/access_tokens`,
      method: 'POST',
      bearerToken: jwt,
      body,
      expectedStatuses: [201],
    }),
    'installation access token',
  );

  const token = validateNonEmptyString(raw.token, 'installation token');
  const expiresAtStr = validateNonEmptyString(raw.expires_at, 'expires_at');
  const expiresAtMs = Date.parse(expiresAtStr);
  const nowMs = params.nowMs ?? Date.now();
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new GitHubAppSecurityError('UPSTREAM_ERROR', '安装令牌过期时间无效');
  }

  const grantedPerms = validatePermissionsForRole(
    params.role,
    asRecord(raw.permissions, 'token.permissions'),
    { requireCheckWrite: params.permissions.checks === 'write' },
  );

  const selection = raw.repository_selection;
  if (selection !== 'selected' && selection !== 'all') {
    throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '安装令牌仓库选择范围无效');
  }

  const repositories = Array.isArray(raw.repositories)
    ? raw.repositories.map(parseRepository)
    : undefined;

  return {
    token,
    expiresAtMs,
    permissions: grantedPerms,
    repositorySelection: selection,
    repositories,
  };
}

export async function verifyGitHubAppInstallation(
  http: GitHubHttpClient,
  params: {
    readonly role: GitHubAppRole;
    readonly privateKey: KeyObject;
    readonly target: ExpectedGitHubAppTarget;
    readonly nowMs?: number;
  },
): Promise<VerifiedAppSnapshot> {
  const { target, role } = params;
  if (!target.repositories || target.repositories.length === 0) {
    throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '必须至少指定一个授权目标仓库');
  }

  const issuer = target.expectedClientId?.trim() || (target.expectedAppId ? String(target.expectedAppId) : '');
  if (!issuer) {
    throw new GitHubAppSecurityError(
      'IDENTITY_MISMATCH',
      '导入已有 GitHub App 时必须提供 App ID 或 Client ID 以核对密钥归属',
    );
  }

  const jwt = signGitHubAppJwt({
    issuer,
    privateKey: params.privateKey,
    nowMs: params.nowMs,
  });

  // 1. Verify /app metadata, owner, permissions, and immutable IDs
  const appRaw = asRecord(
    await callGitHubApi(http, {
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
  const owner = parseOwner(appRaw.owner, 'app.owner');

  if (target.expectedAppId !== undefined && appId !== target.expectedAppId) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '私钥对应的 App ID 与预期不符');
  }
  if (target.expectedClientId !== undefined && clientId !== target.expectedClientId) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '私钥对应的 Client ID 与预期不符');
  }
  if (target.expectedOwnerNodeId !== undefined && owner.nodeId !== target.expectedOwnerNodeId) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', 'GitHub App 所有者 immutable ID 与预期不符');
  }
  if (target.expectedOwnerLogin !== undefined && owner.login !== target.expectedOwnerLogin) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', 'GitHub App 所有者账号与预期不符');
  }

  validatePermissionsForRole(role, asRecord(appRaw.permissions, 'app.permissions'));

  // 2. Verify Bot user immutable node_id (matches GraphQL mergedBy { ... on Bot { id } })
  const expectedBotLogin = `${appSlug}[bot]`;
  const botRaw = asRecord(
    await callGitHubApi(http, {
      path: `/users/${encodeURIComponent(expectedBotLogin)}`,
      method: 'GET',
      bearerToken: jwt,
      expectedStatuses: [200],
    }),
    'bot user',
  );
  if (botRaw.type !== 'Bot' || botRaw.login !== expectedBotLogin) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '无法核实 GitHub App Bot 身份');
  }
  const botId = validatePositiveSafeInt(botRaw.id, 'bot.id');
  const botNodeId = validateGitHubNodeId(botRaw.node_id, 'bot.node_id');

  // 3. Verify installation ownership, active status, repository selection, and permissions
  const installationId = validatePositiveSafeInt(target.installationId, 'installationId');
  const instRaw = asRecord(
    await callGitHubApi(http, {
      path: `/app/installations/${installationId}`,
      method: 'GET',
      bearerToken: jwt,
      expectedStatuses: [200],
    }),
    'installation',
  );

  if (instRaw.id !== installationId || instRaw.app_id !== appId || instRaw.app_slug !== appSlug) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '安装记录与当前 GitHub App 不匹配');
  }
  if (instRaw.suspended_at !== null && instRaw.suspended_at !== undefined) {
    throw new GitHubAppSecurityError('INSTALLATION_SUSPENDED', '该 GitHub App 安装已被暂停，拒绝启用');
  }

  const installationAccount = parseOwner(instRaw.account, 'installation.account');
  if (
    target.expectedInstallationAccountNodeId !== undefined &&
    installationAccount.nodeId !== target.expectedInstallationAccountNodeId
  ) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '安装目标账号 immutable ID 与预期不符');
  }
  if (
    target.expectedInstallationAccountLogin !== undefined &&
    installationAccount.login !== target.expectedInstallationAccountLogin
  ) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', '安装目标账号与预期不符');
  }

  const repositorySelection = instRaw.repository_selection;
  if (repositorySelection !== 'selected' && repositorySelection !== 'all') {
    throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '未知的仓库安装范围');
  }
  if (repositorySelection === 'all' && target.allowAllRepositoriesSelection !== true) {
    throw new GitHubAppSecurityError(
      'PERMISSION_ESCALATION',
      '默认拒绝安装范围为“全部仓库”的 GitHub App，请改为仅授权指定仓库',
    );
  }

  const installationPermissions = validatePermissionsForRole(
    role,
    asRecord(instRaw.permissions, 'installation.permissions'),
  );

  // 4. Verify scoped installation token and immutable repository IDs
  const normalizedTargets = target.repositories.map((repo) => ({
    fullName: validateRepositoryFullName(repo.fullName),
    id: repo.id,
    nodeId: repo.nodeId,
  }));

  const allHaveIds = normalizedTargets.every((repo) => repo.id !== undefined);
  const issued = await requestScopedInstallationToken(http, {
    issuer: clientId,
    privateKey: params.privateKey,
    installationId,
    role,
    permissions: ROLE_PERMISSION_POLICIES[role].required,
    repositoryIds: allHaveIds ? normalizedTargets.map((r) => r.id!) : undefined,
    repositoryNames: allHaveIds ? undefined : normalizedTargets.map((r) => r.fullName.split('/')[1]),
    nowMs: params.nowMs,
  });

  const verifiedRepos: GitHubRepositoryBinding[] = [];
  const tokenRepoByName = new Map(
    (issued.repositories ?? []).map((repo) => [repo.fullName, repo]),
  );

  for (const expectedRepo of normalizedTargets) {
    const [repoOwner, repoName] = expectedRepo.fullName.split('/');
    let resolved = tokenRepoByName.get(expectedRepo.fullName);
    if (!resolved) {
      const repoRaw = await callGitHubApi(http, {
        path: `/repos/${encodeURIComponent(repoOwner)}/${encodeURIComponent(repoName)}`,
        method: 'GET',
        bearerToken: issued.token,
        expectedStatuses: [200],
      });
      resolved = parseRepository(repoRaw);
    }

    if (resolved.fullName !== expectedRepo.fullName) {
      throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '仓库全名与预期不符');
    }
    if (expectedRepo.id !== undefined && resolved.id !== expectedRepo.id) {
      throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '仓库数字 ID 与预期不符');
    }
    if (expectedRepo.nodeId !== undefined && resolved.nodeId !== expectedRepo.nodeId) {
      throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '仓库 immutable node_id 与预期不符');
    }
    if (resolved.ownerNodeId !== installationAccount.nodeId) {
      throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '仓库所有者与安装账号不一致');
    }
    if (resolved.archived || resolved.disabled) {
      throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '目标仓库已归档或被禁用');
    }

    verifiedRepos.push({
      id: resolved.id,
      nodeId: resolved.nodeId,
      fullName: resolved.fullName,
      ownerNodeId: resolved.ownerNodeId,
      ownerLogin: resolved.ownerLogin,
    });
  }

  return {
    appId,
    appNodeId,
    clientId,
    appSlug,
    appName,
    owner,
    botId,
    botNodeId,
    botLogin: expectedBotLogin,
    installationId,
    installationAccount,
    repositorySelection,
    repositories: verifiedRepos,
    permissions: installationPermissions,
  };
}
