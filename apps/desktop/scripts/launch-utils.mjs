import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

function hasExplicitOzoneArg(args) {
  return args.some(
    (arg) =>
      arg === '--ozone-platform' ||
      arg.startsWith('--ozone-platform=') ||
      arg === '--ozone-platform-hint' ||
      arg.startsWith('--ozone-platform-hint='),
  );
}

function hasExplicitDisableGpuArg(args) {
  return args.includes('--disable-gpu');
}

/**
 * Returns true when running on Linux inside a Wayland session (and not an explicit X11 session).
 */
export function isLinuxWaylandSession(platform = process.platform, env = process.env) {
  if (platform !== 'linux') {
    return false;
  }
  const sessionType = env.XDG_SESSION_TYPE?.trim().toLowerCase();
  if (sessionType === 'x11') {
    return false;
  }
  return Boolean(env.WAYLAND_DISPLAY?.trim()) || sessionType === 'wayland';
}

/**
 * Builds minimal, opt-out-friendly display compatibility flags for Electron.
 *
 * - On Linux Wayland sessions, defaults to `--ozone-platform-hint=auto` so Electron 35
 *   uses native Wayland with GPU acceleration instead of falling through XWayland GLX,
 *   while still respecting explicit user `--ozone-platform*` CLI args or
 *   `ELECTRON_OZONE_PLATFORM_HINT`.
 * - Never unconditionally disables GPU acceleration; only forwards `--disable-gpu`
 *   when explicitly requested via `QUEST_DESKTOP_DISABLE_GPU=1`.
 * - Never disables the Chromium sandbox.
 */
export function buildElectronDisplayArgs({
  platform = process.platform,
  env = process.env,
  extraArgs = [],
} = {}) {
  const displayArgs = [];

  if (
    isLinuxWaylandSession(platform, env) &&
    !env.ELECTRON_OZONE_PLATFORM_HINT?.trim() &&
    !hasExplicitOzoneArg(extraArgs)
  ) {
    displayArgs.push('--ozone-platform-hint=auto');
  }

  if (env.QUEST_DESKTOP_DISABLE_GPU?.trim() === '1' && !hasExplicitDisableGpuArg(extraArgs)) {
    displayArgs.push('--disable-gpu');
  }

  return displayArgs;
}

export function buildElectronLaunchArgs({
  baseArgs = ['.'],
  platform = process.platform,
  env = process.env,
  extraArgs = [],
} = {}) {
  return [
    ...baseArgs,
    ...buildElectronDisplayArgs({ platform, env, extraArgs }),
    ...extraArgs,
  ];
}

export function spawnElectronDesktop({
  baseArgs = ['.'],
  desktopRoot,
  env = process.env,
  extraArgs = [],
  label = 'desktop',
}) {
  const require = createRequire(import.meta.url);
  const electronBinary = require('electron');
  const launchArgs = buildElectronLaunchArgs({
    baseArgs,
    platform: process.platform,
    env,
    extraArgs,
  });

  const child = spawn(electronBinary, launchArgs, {
    cwd: desktopRoot,
    env,
    stdio: 'inherit',
  });

  child.on('error', (err) => {
    console.error(`[quest-desktop] failed to launch Electron ${label} instance: ${err.message}`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.exit(1);
    }
    process.exit(code ?? 0);
  });
}
