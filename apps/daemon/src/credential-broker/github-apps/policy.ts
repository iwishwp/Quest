import {
  GitHubAppSecurityError,
  type GitHubAppRole,
  type GitHubPermissionLevel,
  type GitHubPermissions,
  type PlatformIsolationContext,
  type SupportedPlatform,
  type TrustedIsolationMechanism,
} from './types.js';

const SUPPORTED_PLATFORMS = new Set<SupportedPlatform>(['linux', 'darwin', 'win32']);

const TRUSTED_ISOLATION_MECHANISMS = new Set<TrustedIsolationMechanism>([
  'separate-os-user',
  'os-sandbox',
  'container',
  'broker-process-verified',
]);

const PERMISSION_RANK: Record<GitHubPermissionLevel, number> = {
  read: 1,
  write: 2,
  admin: 3,
};

export const ROLE_PERMISSION_POLICIES: Readonly<
  Record<
    GitHubAppRole,
    {
      readonly maxAllowed: GitHubPermissions;
      readonly required: GitHubPermissions;
    }
  >
> = Object.freeze({
  executor: Object.freeze({
    maxAllowed: Object.freeze({
      contents: 'write',
      pull_requests: 'write',
      metadata: 'read',
    }),
    required: Object.freeze({
      contents: 'write',
      pull_requests: 'write',
    }),
  }),
  reviewer: Object.freeze({
    maxAllowed: Object.freeze({
      checks: 'write',
      pull_requests: 'read',
      contents: 'read',
      metadata: 'read',
    }),
    required: Object.freeze({
      checks: 'write',
      pull_requests: 'read',
    }),
  }),
});

export function assertIsolationBoundary(context: PlatformIsolationContext): void {
  if (!SUPPORTED_PLATFORMS.has(context.platform as SupportedPlatform)) {
    throw new GitHubAppSecurityError(
      'ISOLATION_UNAVAILABLE',
      '当前操作系统平台未在受支持隔离范围内，已禁用 GitHub App 凭据托管',
    );
  }
  if (!context.verified || !TRUSTED_ISOLATION_MECHANISMS.has(context.mechanism as TrustedIsolationMechanism)) {
    throw new GitHubAppSecurityError(
      'ISOLATION_UNAVAILABLE',
      '未建立可验证的隔离边界（单靠同用户文件权限或 safeStorage 不构成隔离），已禁用 GitHub App 凭据托管',
    );
  }
}

export function validatePermissionsForRole(
  role: GitHubAppRole,
  granted: Record<string, unknown>,
  options?: { readonly requireCheckWrite?: boolean },
): GitHubPermissions {
  const policy = ROLE_PERMISSION_POLICIES[role];
  const normalized: Record<string, GitHubPermissionLevel> = {};

  for (const [key, rawLevel] of Object.entries(granted)) {
    if (rawLevel !== 'read' && rawLevel !== 'write' && rawLevel !== 'admin') {
      throw new GitHubAppSecurityError(
        'PERMISSION_ESCALATION',
        `权限 ${key} 包含未知级别，已拒绝绑定`,
      );
    }
    const maxLevel = policy.maxAllowed[key];
    if (!maxLevel || PERMISSION_RANK[rawLevel] > PERMISSION_RANK[maxLevel]) {
      throw new GitHubAppSecurityError(
        'PERMISSION_ESCALATION',
        `角色 ${role} 不允许授予权限 ${key}:${rawLevel}，超出最小权限边界`,
      );
    }
    normalized[key] = rawLevel;
  }

  for (const [reqKey, reqLevel] of Object.entries(policy.required)) {
    if (role === 'reviewer' && reqKey === 'checks' && options?.requireCheckWrite === false) {
      const actual = normalized[reqKey];
      if (!actual || PERMISSION_RANK[actual] < PERMISSION_RANK.read) {
        throw new GitHubAppSecurityError(
          'PERMISSION_MISSING',
          `角色 ${role} 缺少必需权限 checks:read`,
        );
      }
      continue;
    }
    const actual = normalized[reqKey];
    if (!actual || PERMISSION_RANK[actual] < PERMISSION_RANK[reqLevel]) {
      throw new GitHubAppSecurityError(
        'PERMISSION_MISSING',
        `角色 ${role} 缺少必需权限 ${reqKey}:${reqLevel}`,
      );
    }
  }

  return Object.freeze(normalized);
}

export function validateRepositoryFullName(value: string): string {
  if (typeof value !== 'string') {
    throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', '仓库标识无效');
  }
  const trimmed = value.trim();
  const parts = trimmed.split('/');
  if (
    parts.length !== 2 ||
    !parts.every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..')
  ) {
    throw new GitHubAppSecurityError('REPOSITORY_MISMATCH', 'GitHub 仓库名必须为 owner/repo 格式');
  }
  return trimmed;
}

export function validateGitHubNodeId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || /[\s\r\n\0]/.test(value)) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', `缺少有效的 ${label} immutable ID`);
  }
  return value;
}

export function validatePositiveSafeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', `缺少有效的 ${label} 数值标识`);
  }
  return value;
}

export function validateNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', `缺少有效的 ${label}`);
  }
  return value.trim();
}

export function validateGitHubSlug(value: unknown): string {
  const slug = validateNonEmptyString(value, 'App slug');
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(slug)) {
    throw new GitHubAppSecurityError('IDENTITY_MISMATCH', 'App slug 格式无效');
  }
  return slug;
}

export function validateSha(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/.test(value) || /^0+$/.test(value)) {
    throw new GitHubAppSecurityError('REQUEST_FORBIDDEN', '提交 SHA 格式无效');
  }
  return value;
}

export function redactSecrets(input: string): string {
  return input
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PEM]')
    .replace(/\b(?:ghs|ghp|gho|ghu|ghr|github_pat)_[A-Za-z0-9_]{8,}\b/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/(Authorization\s*:\s*Bearer\s+)[^\s,;]+/gi, '$1[REDACTED_TOKEN]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._-]{16,}\b/gi, '$1[REDACTED_TOKEN]');
}

export function sanitizeErrorMessage(error: unknown, fallback = '凭据服务拒绝了该操作'): string {
  if (error instanceof GitHubAppSecurityError) {
    return redactSecrets(error.message);
  }
  return fallback;
}
