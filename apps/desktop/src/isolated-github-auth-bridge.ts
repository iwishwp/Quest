import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { IsolatedGitHubAuthService } from './github-auth-coordinator.js';

export interface DesktopIsolatedGitHubAuthClientOptions {
  readonly platform?: string;
  readonly baseDir?: string;
  readonly linux?: {
    readonly socketPath?: string;
    readonly expectServerUid?: number;
    readonly helperBinaryPath?: string;
    readonly timeoutMs?: number;
  };
  readonly win32?: {
    readonly pipeName?: string;
  };
  readonly darwin?: {
    readonly machServiceName?: string;
  };
}

interface DesktopClientModuleExports {
  createDesktopGitHubAuthServiceAdapter?: (
    options?: Omit<DesktopIsolatedGitHubAuthClientOptions, 'baseDir'>,
  ) => IsolatedGitHubAuthService;
}

/**
 * Resolves the compiled narrow client-only entrypoint from Track A strictly
 * relative to the trusted Desktop installation directory (`baseDir`).
 *
 * Security invariants:
 * - NEVER falls back to `process.cwd()` or environment variables.
 * - Rejects symlinks and non-regular files.
 * - Returns `undefined` when the built-in client is absent so Desktop fails closed.
 */
export function resolveDesktopClientModulePath(
  baseDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  const candidate = path.resolve(baseDir, '../../daemon/dist/credential-broker/host/desktop-client.js');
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

/**
 * Dynamically loads Track A's narrow `createDesktopGitHubAuthServiceAdapter`
 * client from the trusted installation location for Desktop main process.
 *
 * Fail-closed guarantees:
 * - Never searches `process.cwd()` or honors environment/frontend overrides.
 * - Never auto-compiles native helpers.
 * - Returns `null` when the trusted built-in client module is absent or invalid,
 *   keeping DesktopGitHubAuthCoordinator safely disabled (`service_missing`).
 */
export async function loadDesktopIsolatedGitHubAuthService(
  options: DesktopIsolatedGitHubAuthClientOptions = {},
): Promise<IsolatedGitHubAuthService | null> {
  const modulePath = resolveDesktopClientModulePath(options.baseDir);
  if (!modulePath) {
    return null;
  }

  try {
    const loaded = (await import(pathToFileURL(modulePath).href)) as DesktopClientModuleExports;
    if (typeof loaded.createDesktopGitHubAuthServiceAdapter !== 'function') {
      return null;
    }
    return loaded.createDesktopGitHubAuthServiceAdapter({
      platform: options.platform ?? process.platform,
      linux: options.linux,
      win32: options.win32,
      darwin: options.darwin,
    });
  } catch {
    return null;
  }
}
