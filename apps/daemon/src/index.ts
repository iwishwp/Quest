import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChangeAccess } from './change-flow/contracts.js';
import { createIsolatedChangeAccess } from './credential-broker/change-ipc/client.js';
import {
  describeLinuxBrokerClientConfigStatus,
  loadLinuxBrokerClientConfig,
  type LinuxBrokerClientConfigLoadResult,
  type LoadLinuxBrokerClientConfigOptions,
} from './credential-broker/host/client-config.js';
import { createCrossProcessBotIdentitySource } from './credential-broker/integration/bot-identity-bridge.js';
import type { AsyncTrustedBotIdentitySource } from './runtime/commit-identity.js';
import { startDaemonServer } from './server.js';
import { QuestStore } from './store.js';

export interface DaemonChangeAccessEndpointConfig {
  readonly platform: 'linux';
  readonly socketPath: string;
  readonly expectServerUid: number;
  readonly helperBinaryPath: string;
}

export interface DaemonBrokerClientWiring {
  readonly configResult: LinuxBrokerClientConfigLoadResult;
  readonly trustedBotIdentitySource?: AsyncTrustedBotIdentitySource;
  /**
   * Non-secret change-IPC endpoint parsed from `/etc/quest/broker-client.json`
   * when `changeSocketPath` is configured.
   */
  readonly changeAccessEndpoint?: DaemonChangeAccessEndpointConfig;
  /**
   * Isolated `ChangeAccess` client wired from `changeSocketPath` (never includes
   * `createIsolatedChangeDecisionClient`, which is exclusive to Desktop Main).
   */
  readonly changeAccess?: ChangeAccess;
  readonly statusSummary: string;
}

function createFailClosedBotIdentitySource(): AsyncTrustedBotIdentitySource {
  return Object.freeze({
    async getBindingRefForProfile() {
      return undefined;
    },
    async getCommitIdentityForProfile() {
      return undefined;
    },
  });
}

/**
 * Resolves the Daemon's production credential-broker client wiring strictly from
 * the admin-provisioned non-secret Linux config (`/etc/quest/broker-client.json`).
 *
 * Behavior:
 * - Windows/macOS (`disabled_platform`) or absent Linux config (`missing`):
 *   leaves `trustedBotIdentitySource` unset to preserve existing pre-broker behavior.
 * - Present but invalid/untrusted Linux config (`invalid`):
 *   fails closed with a deny-all `trustedBotIdentitySource` (`blocked_no_fallback`)
 *   so GitHub commits never silently fall back to personal identity.
 * - Valid Linux config (`enabled`):
 *   wires `createCrossProcessBotIdentitySource` with pinned `expectServerUid`,
 *   `helperBinaryPath`, `botSocketPath`, and `forbidSameUid: true` (default).
 *   If the broker service later disconnects, lookups return `undefined` -> `blocked_no_fallback`.
 */
export function resolveDaemonBrokerClientWiring(
  options?: LoadLinuxBrokerClientConfigOptions,
): DaemonBrokerClientWiring {
  const configResult = loadLinuxBrokerClientConfig(options);
  const statusSummary = describeLinuxBrokerClientConfigStatus(configResult);

  if (configResult.status === 'disabled_platform' || configResult.status === 'missing') {
    return Object.freeze({
      configResult,
      statusSummary,
    });
  }

  if (configResult.status === 'invalid') {
    return Object.freeze({
      configResult,
      trustedBotIdentitySource: createFailClosedBotIdentitySource(),
      statusSummary,
    });
  }

  const { config } = configResult;
  const trustedBotIdentitySource = createCrossProcessBotIdentitySource({
    platform: 'linux',
    linux: {
      socketPath: config.botSocketPath,
      expectServerUid: config.brokerUid,
      helperBinaryPath: config.helperBinaryPath,
    },
  });

  const changeAccessEndpoint = config.changeSocketPath
    ? Object.freeze({
        platform: 'linux' as const,
        socketPath: config.changeSocketPath,
        expectServerUid: config.brokerUid,
        helperBinaryPath: config.helperBinaryPath,
      })
    : undefined;

  const changeAccess = changeAccessEndpoint
    ? createIsolatedChangeAccess({
        platform: 'linux',
        changeSocketPath: changeAccessEndpoint.socketPath,
        brokerUid: changeAccessEndpoint.expectServerUid,
        helperBinaryPath: changeAccessEndpoint.helperBinaryPath,
      })
    : undefined;

  return Object.freeze({
    configResult,
    trustedBotIdentitySource,
    ...(changeAccessEndpoint ? { changeAccessEndpoint } : {}),
    ...(changeAccess ? { changeAccess } : {}),
    statusSummary,
  });
}

function isDirectEntrypoint(): boolean {
  const arg1 = process.argv[1];
  if (!arg1) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(arg1) === fs.realpathSync(selfPath);
  } catch {
    return path.resolve(arg1) === path.resolve(selfPath);
  }
}

async function runDaemonEntrypoint(): Promise<void> {
  const host = process.env.QUEST_HOST ?? '127.0.0.1';
  const port = Number(process.env.QUEST_PORT ?? '4317');
  const dbPath =
    process.env.QUEST_DB_PATH ?? path.join(os.homedir(), '.quest', 'quest.sqlite');
  const credentialsPath = process.env.QUEST_CREDENTIALS_PATH?.trim() || undefined;
  const explicitPairingToken = process.env.QUEST_PAIRING_TOKEN?.trim() || undefined;
  // Scrub pairing credential from process.env immediately after reading so no child process inherits it.
  delete process.env.QUEST_PAIRING_TOKEN;
  const webOrigin = process.env.QUEST_WEB_ORIGIN?.trim().replace(/\/+$/, '') || undefined;

  const brokerWiring = resolveDaemonBrokerClientWiring();
  const store = new QuestStore({ dbPath, pairingToken: explicitPairingToken });
  const daemon = await startDaemonServer({
    host,
    port,
    store,
    credentialsPath,
    trustedBotIdentitySource: brokerWiring.trustedBotIdentitySource,
    changeAccess: brokerWiring.changeAccess,
  });

  console.log(`[quest-daemon] listening on ${daemon.baseUrl}`);
  console.log(`[quest-daemon] sqlite db: ${dbPath}`);
  console.log(`[quest-daemon] credential broker client: ${brokerWiring.statusSummary}`);
  console.log(`[quest-daemon] one-time bootstrap code: ${daemon.bootstrapCode}`);
  if (webOrigin) {
    console.log(`[quest-daemon] web bootstrap URL: ${webOrigin}/#bootstrap=${daemon.bootstrapCode}`);
  } else {
    console.log('[quest-daemon] open your Quest Web origin and paste the one-time bootstrap code above (or set QUEST_WEB_ORIGIN)');
  }
  console.log('[quest-daemon] note: GET /api/local-bootstrap is disabled; exchange one-time code via POST /api/local-bootstrap/exchange');

  const shutdown = async () => {
    console.log('\n[quest-daemon] shutting down...');
    await daemon.close();
    store.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (isDirectEntrypoint()) {
  void runDaemonEntrypoint();
}
