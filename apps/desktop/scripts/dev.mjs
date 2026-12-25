import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const INHERITED_STABLE_ENV_KEYS = [
  'QUEST_DB_PATH',
  'QUEST_CREDENTIALS_PATH',
  'QUEST_PORT',
  'QUEST_DESKTOP_DATA_DIR',
  'QUEST_DESKTOP_USER_DATA_DIR',
  'QUEST_DESKTOP_DAEMON_URL',
];

/**
 * Builds a cross-platform isolated dev environment so `npm run dev:desktop`
 * works identically on Windows cmd/PowerShell, Linux, and macOS without
 * accidentally inheriting stable data directories, credentials, or port 4317.
 */
export function buildDevLaunchEnv(baseEnv = process.env) {
  const next = { ...baseEnv };
  if (next.QUEST_DESKTOP_DEV_KEEP_ENV !== '1') {
    for (const key of INHERITED_STABLE_ENV_KEYS) {
      delete next[key];
    }
  }
  next.QUEST_DESKTOP_MODE = 'dev';
  return next;
}

function runCli() {
  const require = createRequire(import.meta.url);
  const electronBinary = require('electron');
  const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const env = buildDevLaunchEnv(process.env);
  const extraArgs = process.argv.slice(2);

  const child = spawn(electronBinary, ['.', '--dev', ...extraArgs], {
    cwd: desktopRoot,
    env,
    stdio: 'inherit',
  });

  child.on('error', (err) => {
    console.error(`[quest-desktop] failed to launch Electron dev instance: ${err.message}`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.exit(1);
    }
    process.exit(code ?? 0);
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli();
}
