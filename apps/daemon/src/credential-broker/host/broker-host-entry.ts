import { startIsolatedBrokerHost } from './broker-host.js';
import {
  buildLinuxBrokerHostRuntime,
  parseLinuxBrokerHostCliArgs,
} from './linux-deploy-runtime.js';

async function main(): Promise<void> {
  if (process.platform !== 'linux') {
    process.stdout.write(`${JSON.stringify({ ready: false, reason: 'unsupported' })}\n`);
    process.exitCode = 1;
    return;
  }

  const config = parseLinuxBrokerHostCliArgs(process.argv.slice(2));
  if (!config.socketPath || !config.helperBinaryPath) {
    process.stdout.write(`${JSON.stringify({ ready: false, reason: 'missing_required_config' })}\n`);
    process.exitCode = 2;
    return;
  }

  // Strictly fail-closed production host:
  // - Uses pre-provisioned helperBinaryPath (never auto-compiles from PATH).
  // - Uses real kernel SO_PEERCRED isolation check (never honors env bypass flags).
  // - Keeps upstream GitHub transport, human verification, session attestation, and
  //   protected prompt disabled until explicitly provisioned via CLI arguments.
  const runtime = buildLinuxBrokerHostRuntime(config);
  const host = await startIsolatedBrokerHost(runtime.options);

  process.stdout.write(
    `${JSON.stringify({
      ready: true,
      platform: process.platform,
      pid: process.pid,
      serverPid: host.selfCred.pid,
      readiness: runtime.readiness,
    })}\n`,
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
