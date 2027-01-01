import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LinuxBrokerStartupError,
  parseLinuxBrokerHostCliArgs,
  runLinuxBrokerPreflightCheck,
  startStandaloneLinuxBrokerService,
  type LinuxBrokerPreflightDeps,
  type StandaloneLinuxBrokerServiceHandle,
  type StandaloneLinuxBrokerServiceOptions,
} from './linux-deploy-runtime.js';

export interface BrokerHostEntryDeps {
  readonly platform?: string;
  readonly writeStdout?: (line: string) => void;
  readonly serviceOptions?: StandaloneLinuxBrokerServiceOptions;
  readonly preflightDeps?: LinuxBrokerPreflightDeps;
  readonly registerSignals?: boolean;
  readonly exitProcess?: (code: number) => void;
}

export interface BrokerHostEntryRunResult {
  readonly exitCode: number;
  readonly service?: StandaloneLinuxBrokerServiceHandle;
}

/**
 * Entrypoint runner for the standalone isolated Linux credential broker host.
 *
 * Strictly fail-closed in production:
 * - Refuses non-Linux platforms (`unsupported`).
 * - Refuses startup when required config or trusted prerequisites are missing/untrusted.
 * - Uses pre-provisioned `helperBinaryPath` (never auto-compiles from PATH).
 * - Never reads bypass flags or secrets from environment variables.
 * - Keeps Bot host and Change IPC disabled unless real B/D factories are explicitly wired.
 * - Rolls back partial startup on failure and cleans up all sockets on SIGTERM/SIGINT.
 */
export async function runBrokerHostEntry(
  argv: readonly string[],
  deps: BrokerHostEntryDeps = {},
): Promise<BrokerHostEntryRunResult> {
  const platform = deps.platform ?? process.platform;
  const writeStdout = deps.writeStdout ?? ((line: string) => {
    process.stdout.write(line);
  });

  if (platform !== 'linux') {
    writeStdout(`${JSON.stringify({ ready: false, reason: 'unsupported' })}\n`);
    return { exitCode: 1 };
  }

  const config = parseLinuxBrokerHostCliArgs(argv);

  if (config.preflightOnly) {
    const report = runLinuxBrokerPreflightCheck(config, {
      platform,
      ...deps.preflightDeps,
    });
    writeStdout(
      `${JSON.stringify({
        preflight: true,
        ok: report.ok,
        platform: report.platform,
        checks: report.checks,
        blockingIssues: report.blockingIssues,
        warnings: report.warnings,
      })}\n`,
    );
    return { exitCode: report.ok ? 0 : 2 };
  }

  let service: StandaloneLinuxBrokerServiceHandle;
  try {
    service = await startStandaloneLinuxBrokerService(config, {
      platform,
      ...deps.serviceOptions,
    });
  } catch (error) {
    if (error instanceof LinuxBrokerStartupError) {
      writeStdout(
        `${JSON.stringify({
          ready: false,
          reason: error.reason,
          blockingIssues: error.blockingIssues,
        })}\n`,
      );
      return { exitCode: error.reason === 'unsupported' ? 1 : 2 };
    }
    writeStdout(`${JSON.stringify({ ready: false, reason: 'startup_failed' })}\n`);
    return { exitCode: 1 };
  }

  writeStdout(
    `${JSON.stringify({
      ready: true,
      platform,
      pid: process.pid,
      serverPid: service.authHost.selfCred.pid,
      botServerPid: service.botHost?.selfCred.pid ?? null,
      readiness: service.readiness,
    })}\n`,
  );

  if (deps.registerSignals ?? true) {
    const exitProcess = deps.exitProcess ?? ((code: number) => process.exit(code));
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      await service.close();
      exitProcess(0);
    };

    process.once('SIGTERM', () => {
      void shutdown();
    });
    process.once('SIGINT', () => {
      void shutdown();
    });
  }

  return { exitCode: 0, service };
}

function isDirectMainExecution(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(entryPath);
  } catch {
    return false;
  }
}

if (isDirectMainExecution()) {
  void runBrokerHostEntry(process.argv.slice(2)).then((result) => {
    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  });
}
