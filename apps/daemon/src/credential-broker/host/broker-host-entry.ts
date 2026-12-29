import { startIsolatedBrokerHost } from './broker-host.js';
import type { GitHubHttpTransport } from '../github-user/index.js';

function parseCliArgs(argv: readonly string[]): {
  readonly socketPath?: string;
  readonly secretStoreDir?: string;
  readonly expectedBrokerUid?: number;
  readonly trustedClientUids?: number[];
  readonly helperBinaryPath?: string;
} {
  let socketPath: string | undefined;
  let secretStoreDir: string | undefined;
  let expectedBrokerUid: number | undefined;
  let helperBinaryPath: string | undefined;
  const trustedClientUids: number[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--socket' && next) {
      socketPath = next;
      i += 1;
    } else if (arg === '--secret-dir' && next) {
      secretStoreDir = next;
      i += 1;
    } else if (arg === '--expected-broker-uid' && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isInteger(parsed) && parsed >= 0) {
        expectedBrokerUid = parsed;
      }
      i += 1;
    } else if (arg === '--trusted-client-uid' && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isInteger(parsed) && parsed >= 0) {
        trustedClientUids.push(parsed);
      }
      i += 1;
    } else if (arg === '--helper-bin' && next) {
      helperBinaryPath = next;
      i += 1;
    }
  }

  return {
    socketPath,
    secretStoreDir,
    expectedBrokerUid,
    trustedClientUids: trustedClientUids.length > 0 ? trustedClientUids : undefined,
    helperBinaryPath,
  };
}

// Fail-closed transport placeholder: standalone entrypoint never sends real upstream
// GitHub authorization requests until real platform app configuration is provisioned.
const DISABLED_UPSTREAM_TRANSPORT: GitHubHttpTransport = async () => {
  throw new Error('upstream_github_transport_not_configured');
};

async function main(): Promise<void> {
  if (process.platform !== 'linux') {
    process.stdout.write(`${JSON.stringify({ ready: false, reason: 'unsupported' })}\n`);
    process.exitCode = 1;
    return;
  }

  const args = parseCliArgs(process.argv.slice(2));
  if (!args.socketPath || !args.helperBinaryPath) {
    process.stdout.write(`${JSON.stringify({ ready: false, reason: 'missing_required_config' })}\n`);
    process.exitCode = 2;
    return;
  }

  // Strictly fail-closed production host:
  // - Uses pre-provisioned helperBinaryPath (never auto-compiles from PATH).
  // - Uses real kernel SO_PEERCRED isolation check (never honors env bypass flags).
  // - Rejects same-UID clients, missing positive evidence, missing trustedHostAttested, and missing human verification.
  const host = await startIsolatedBrokerHost({
    socketPath: args.socketPath,
    secretStoreDir: args.secretStoreDir,
    expectedBrokerUid: args.expectedBrokerUid,
    trustedClientUids: args.trustedClientUids,
    helperBinaryPath: args.helperBinaryPath,
    appClientId: 'quest-unconfigured-client',
    httpTransport: DISABLED_UPSTREAM_TRANSPORT,
    isTrustedHostAttested: () => false,
    isHumanVerificationVerified: () => false,
  });

  process.stdout.write(
    `${JSON.stringify({ ready: true, platform: process.platform, pid: process.pid, serverPid: host.selfCred.pid })}\n`,
  );

  const shutdown = async () => {
    await host.close();
    process.exit(0);
  };

  process.once('SIGTERM', () => {
    void shutdown();
  });
  process.once('SIGINT', () => {
    void shutdown();
  });
}

void main();
