import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { IsolatedGitHubBotService } from './github-bot-coordinator.js';

export interface DesktopIsolatedGitHubBotClientOptions {
  readonly platform?: string;
  readonly baseDir?: string;
  readonly linux?: {
    readonly socketPath?: string;
    readonly expectServerUid?: number;
    readonly helperBinaryPath?: string;
    readonly timeoutMs?: number;
  };
}

interface DesktopBotClientModuleExports {
  createDesktopGitHubBotServiceAdapter?: (
    options?: Omit<DesktopIsolatedGitHubBotClientOptions, 'baseDir'>,
  ) => IsolatedGitHubBotService;
}

/**
 * Resolves the compiled narrow Bot client entrypoint strictly relative to the
 * trusted Desktop installation directory (`baseDir`).
 *
 * Security invariants:
 * - NEVER falls back to `process.cwd()` or environment variables.
 * - Rejects symlinks and non-regular files.
 * - Returns `undefined` when absent so Desktop fails closed (`service_missing`).
 */
export function resolveDesktopBotClientModulePath(
  baseDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  const candidate = path.resolve(
    baseDir,
    '../../daemon/dist/credential-broker/host/bot-desktop-client.js',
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

export async function loadDesktopIsolatedGitHubBotService(
  options: DesktopIsolatedGitHubBotClientOptions = {},
): Promise<IsolatedGitHubBotService | null> {
  const modulePath = resolveDesktopBotClientModulePath(options.baseDir);
  if (!modulePath) {
    return null;
  }

  try {
    const loaded = (await import(pathToFileURL(modulePath).href)) as DesktopBotClientModuleExports;
    if (typeof loaded.createDesktopGitHubBotServiceAdapter !== 'function') {
      return null;
    }
    return loaded.createDesktopGitHubBotServiceAdapter({
      platform: options.platform ?? process.platform,
      linux: options.linux,
    });
  } catch {
    return null;
  }
}
