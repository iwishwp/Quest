import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnElectronDesktop } from './launch-utils.mjs';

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

export {
  buildElectronDisplayArgs,
  buildElectronLaunchArgs,
  isLinuxWaylandSession,
} from './launch-utils.mjs';

function runCli() {
  const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const env = buildDevLaunchEnv(process.env);
  const extraArgs = process.argv.slice(2);

  spawnElectronDesktop({
    baseArgs: ['.', '--dev'],
    desktopRoot,
    env,
    extraArgs,
    label: 'dev',
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli();
}
