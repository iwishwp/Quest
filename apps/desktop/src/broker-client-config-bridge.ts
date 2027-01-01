import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { IsolatedGitHubAuthService } from './github-auth-coordinator.js';
import type { IsolatedGitHubBotService } from './github-bot-coordinator.js';
import {
  loadDesktopIsolatedChangeDecisionClient,
  type IsolatedChangeDecisionClientLike,
} from './isolated-change-decision-bridge.js';
import { loadDesktopIsolatedGitHubAuthService } from './isolated-github-auth-bridge.js';
import { loadDesktopIsolatedGitHubBotService } from './isolated-github-bot-bridge.js';

export interface TrustedDesktopLinuxBrokerClientConfig {
  readonly version: 1;
  readonly brokerUid: number;
  readonly helperBinaryPath: string;
  readonly authSocketPath: string;
  readonly botSocketPath: string;
  readonly changeSocketPath?: string;
  readonly decisionSocketPath?: string;
}

export type DesktopBrokerClientConfigLoadResult =
  | {
      readonly status: 'disabled_platform';
      readonly platform: string;
      readonly reason: 'platform_not_isolated';
    }
  | {
      readonly status: 'missing';
      readonly platform: 'linux';
      readonly configPath: string;
      readonly reason: 'config_missing';
    }
  | {
      readonly status: 'invalid';
      readonly platform: 'linux';
      readonly configPath: string;
      readonly reason: string;
    }
  | {
      readonly status: 'enabled';
      readonly platform: 'linux';
      readonly configPath: string;
      readonly config: TrustedDesktopLinuxBrokerClientConfig;
    };

interface ClientConfigModuleExports {
  loadLinuxBrokerClientConfig?: (options?: Record<string, unknown>) => DesktopBrokerClientConfigLoadResult;
  describeLinuxBrokerClientConfigStatus?: (result: DesktopBrokerClientConfigLoadResult) => string;
}

export interface DesktopBrokerServicesResult {
  readonly configResult: DesktopBrokerClientConfigLoadResult;
  readonly statusSummary: string;
  readonly authService: IsolatedGitHubAuthService | null;
  readonly botService: IsolatedGitHubBotService | null;
  readonly decisionClient: IsolatedChangeDecisionClientLike | null;
}

export interface LoadDesktopBrokerServicesOptions {
  readonly platform?: string;
  readonly baseDir?: string;
  /**
   * Programmatic test seam forwarded ONLY in unit/integration tests.
   * Production callers omit this so `/etc/quest/broker-client.json` is read directly.
   */
  readonly configOptions?: Record<string, unknown>;
}

const DEFAULT_LINUX_CONFIG_PATH = '/etc/quest/broker-client.json';

function createRejectedAuthService(platform: string): IsolatedGitHubAuthService {
  return Object.freeze({
    async getStatus() {
      return {
        platform,
        state: 'unavailable',
        reason: 'isolation_unverified',
        repositories: [],
      };
    },
    async requestAuthorization() {
      return { status: 'unavailable' };
    },
    async cancelActiveFlow() {
      // No-op: untrusted configuration was never activated.
    },
  });
}

function createRejectedBotService(platform: string): IsolatedGitHubBotService {
  const rejectedResult = Object.freeze({
    status: 'unavailable',
    code: 'isolation_unverified',
    message: '受保护 GitHub Bot 凭据配置未通过安全校验，已拒绝启用',
  });
  return Object.freeze({
    async getStatus() {
      return {
        platform,
        state: 'unavailable',
        reason: 'isolation_unverified',
        bindings: [],
      };
    },
    async verifyHuman() {
      return rejectedResult;
    },
    async importAndBind() {
      return rejectedResult;
    },
    async rotateKey() {
      return rejectedResult;
    },
    async unbind() {
      return rejectedResult;
    },
  });
}

function createRejectedDecisionClient(platform: string): IsolatedChangeDecisionClientLike {
  return Object.freeze({
    enabled: false,
    async getStatus() {
      return Object.freeze({
        platform,
        state: 'unavailable' as const,
        reason: 'isolation_unverified' as const,
      });
    },
    async recordDecision() {
      return {
        ok: false as const,
        code: 'isolation_unverified',
        message: '受保护隔离配置未通过安全校验，已拒绝变更决定登记',
      };
    },
    async revokeDecision() {
      return {
        ok: false as const,
        code: 'isolation_unverified',
        message: '受保护隔离配置未通过安全校验',
      };
    },
  });
}

/**
 * Resolves the compiled zero-host-dependency `client-config.js` module strictly
 * relative to the trusted Desktop installation directory (`baseDir`).
 *
 * Security invariants:
 * - NEVER falls back to `process.cwd()` or environment variables.
 * - Rejects symlinks and non-regular files.
 */
export function resolveBrokerClientConfigModulePath(
  baseDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  const candidate = path.resolve(
    baseDir,
    '../../daemon/dist/credential-broker/host/client-config.js',
  );
  try {
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return undefined;
    }
    return candidate;
  } catch {
    return undefined;
  }
}

export async function loadDesktopLinuxBrokerClientConfig(
  options: LoadDesktopBrokerServicesOptions = {},
): Promise<{
  readonly result: DesktopBrokerClientConfigLoadResult;
  readonly statusSummary: string;
}> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') {
    const result: DesktopBrokerClientConfigLoadResult = Object.freeze({
      status: 'disabled_platform',
      platform,
      reason: 'platform_not_isolated',
    });
    return {
      result,
      statusSummary: `disabled (platform=${platform}, reason=platform_not_isolated)`,
    };
  }

  const modulePath = resolveBrokerClientConfigModulePath(options.baseDir);
  if (!modulePath) {
    const result: DesktopBrokerClientConfigLoadResult = Object.freeze({
      status: 'missing',
      platform: 'linux',
      configPath: DEFAULT_LINUX_CONFIG_PATH,
      reason: 'config_missing',
    });
    return {
      result,
      statusSummary: 'not configured (client-config module absent; keeping fail-closed defaults)',
    };
  }

  try {
    const loaded = (await import(pathToFileURL(modulePath).href)) as ClientConfigModuleExports;
    if (typeof loaded.loadLinuxBrokerClientConfig !== 'function') {
      const result: DesktopBrokerClientConfigLoadResult = Object.freeze({
        status: 'invalid',
        platform: 'linux',
        configPath: DEFAULT_LINUX_CONFIG_PATH,
        reason: 'config_read_failed',
      });
      return {
        result,
        statusSummary: 'rejected (invalid client-config module export; failing closed)',
      };
    }

    const result = loaded.loadLinuxBrokerClientConfig({
      ...(options.configOptions ?? {}),
      platform,
    });
    const statusSummary =
      typeof loaded.describeLinuxBrokerClientConfigStatus === 'function'
        ? loaded.describeLinuxBrokerClientConfigStatus(result)
        : result.status;
    return { result, statusSummary };
  } catch {
    const result: DesktopBrokerClientConfigLoadResult = Object.freeze({
      status: 'invalid',
      platform: 'linux',
      configPath: DEFAULT_LINUX_CONFIG_PATH,
      reason: 'config_read_failed',
    });
    return {
      result,
      statusSummary: 'rejected (failed to load client-config module; failing closed)',
    };
  }
}

/**
 * Loads the Desktop main-process personal GitHub Auth and GitHub Bot narrow
 * client bridges using the admin-provisioned non-secret Linux client config.
 *
 * Security invariants:
 * - Main process NEVER loads private keys or broker host runtime.
 * - Windows/macOS and missing Linux config stay in conservative fail-closed defaults (`service_missing`).
 * - Present-but-invalid Linux config is strictly rejected with `isolation_unverified`.
 * - Valid Linux config wires pinned `expectServerUid`, `helperBinaryPath`, and distinct
 *   `authSocketPath` / `botSocketPath` (with `forbidSameUid: true` enforced inside the adapters).
 */
export async function createDesktopBrokerServices(
  options: LoadDesktopBrokerServicesOptions = {},
): Promise<DesktopBrokerServicesResult> {
  const platform = options.platform ?? process.platform;
  const { result: configResult, statusSummary } = await loadDesktopLinuxBrokerClientConfig(options);

  if (configResult.status === 'invalid') {
    return Object.freeze({
      configResult,
      statusSummary,
      authService: createRejectedAuthService(platform),
      botService: createRejectedBotService(platform),
      decisionClient: createRejectedDecisionClient(platform),
    });
  }

  const authLinux =
    configResult.status === 'enabled'
      ? {
          socketPath: configResult.config.authSocketPath,
          expectServerUid: configResult.config.brokerUid,
          helperBinaryPath: configResult.config.helperBinaryPath,
        }
      : undefined;

  const botLinux =
    configResult.status === 'enabled'
      ? {
          socketPath: configResult.config.botSocketPath,
          expectServerUid: configResult.config.brokerUid,
          helperBinaryPath: configResult.config.helperBinaryPath,
        }
      : undefined;

  const decisionConfig =
    configResult.status === 'enabled' && configResult.config.decisionSocketPath
      ? {
          decisionSocketPath: configResult.config.decisionSocketPath,
          brokerUid: configResult.config.brokerUid,
          helperBinaryPath: configResult.config.helperBinaryPath,
        }
      : undefined;

  const [authService, botService, decisionClient] = await Promise.all([
    loadDesktopIsolatedGitHubAuthService({
      platform,
      baseDir: options.baseDir,
      linux: authLinux,
    }),
    loadDesktopIsolatedGitHubBotService({
      platform,
      baseDir: options.baseDir,
      linux: botLinux,
    }),
    loadDesktopIsolatedChangeDecisionClient({
      platform,
      baseDir: options.baseDir,
      ...decisionConfig,
    }),
  ]);

  return Object.freeze({
    configResult,
    statusSummary,
    authService,
    botService,
    decisionClient,
  });
}
