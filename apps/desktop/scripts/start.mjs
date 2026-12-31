import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnElectronDesktop } from './launch-utils.mjs';

export {
  buildElectronDisplayArgs,
  buildElectronLaunchArgs,
  isLinuxWaylandSession,
} from './launch-utils.mjs';

function runCli() {
  const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const extraArgs = process.argv.slice(2);

  spawnElectronDesktop({
    baseArgs: ['.'],
    desktopRoot,
    env: process.env,
    extraArgs,
    label: 'desktop',
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runCli();
}
