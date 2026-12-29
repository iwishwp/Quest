import type {
  IsolationMechanism,
  PlatformIsolationGuard,
  PlatformIsolationReport,
  SupportedPlatform,
} from './types.js';
import { GitHubUserCredentialError } from './types.js';

const SUPPORTED_PLATFORMS = new Set<SupportedPlatform>(['linux', 'darwin', 'win32']);

const VERIFIED_MECHANISMS_BY_PLATFORM: Record<SupportedPlatform, ReadonlySet<IsolationMechanism>> = {
  linux: new Set<IsolationMechanism>(['os-isolated-service', 'linux-systemd-user-isolated']),
  darwin: new Set<IsolationMechanism>(['os-isolated-service', 'macos-launchd-service']),
  win32: new Set<IsolationMechanism>(['os-isolated-service', 'windows-appcontainer-service']),
};

const INSUFFICIENT_MECHANISMS = new Set<IsolationMechanism>([
  'safe-storage-only',
  'same-user-file-permissions',
  'none',
]);

export function createPlatformIsolationGuard(report: PlatformIsolationReport): PlatformIsolationGuard {
  const snapshot = Object.freeze({ ...report });
  return {
    evaluate(): PlatformIsolationReport {
      if (!SUPPORTED_PLATFORMS.has(snapshot.platform as SupportedPlatform)) {
        return {
          platform: snapshot.platform,
          mechanism: snapshot.mechanism,
          verified: false,
          reason: '当前操作系统平台未在受支持范围内，已禁用 GitHub 用户凭据托管',
        };
      }
      if (INSUFFICIENT_MECHANISMS.has(snapshot.mechanism)) {
        return {
          platform: snapshot.platform,
          mechanism: snapshot.mechanism,
          verified: false,
          reason: '仅靠同用户文件权限或 safeStorage 无法构成可靠隔离，已禁用 GitHub 用户凭据托管',
        };
      }
      const allowed = VERIFIED_MECHANISMS_BY_PLATFORM[snapshot.platform as SupportedPlatform];
      if (!allowed.has(snapshot.mechanism)) {
        return {
          platform: snapshot.platform,
          mechanism: snapshot.mechanism,
          verified: false,
          reason: '隔离机制与当前操作系统不匹配，已禁用 GitHub 用户凭据托管',
        };
      }
      if (snapshot.verified !== true) {
        return {
          platform: snapshot.platform,
          mechanism: snapshot.mechanism,
          verified: false,
          reason: snapshot.reason ?? '隔离边界尚未通过验证，已禁用 GitHub 用户凭据托管',
        };
      }
      return snapshot;
    },
  };
}

// Fail-closed default when the host has not injected a verified isolation boundary.
export function createDefaultDisabledIsolationGuard(
  platform: NodeJS.Platform = process.platform,
): PlatformIsolationGuard {
  return createPlatformIsolationGuard({
    platform,
    mechanism: 'none',
    verified: false,
    reason: '尚未接入经验证的系统级凭据隔离服务，默认禁用 GitHub 用户授权',
  });
}

export function assertIsolationVerified(guard: PlatformIsolationGuard): PlatformIsolationReport {
  const report = guard.evaluate();
  if (!report.verified) {
    throw new GitHubUserCredentialError(
      'isolation_disabled',
      report.reason ?? '隔离边界未验证，已禁用 GitHub 用户凭据托管',
    );
  }
  return report;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]{10,}/g,
  /github_pat_[A-Za-z0-9_]{10,}/g,
  /Bearer\s+[^\s"']+/gi,
  /token\s+[^\s"']+/gi,
  /-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g,
];

export function redactSensitiveText(input: string, extraSecrets: readonly (string | undefined)[] = []): string {
  let output = input;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, '[REDACTED]');
  }
  return output;
}
