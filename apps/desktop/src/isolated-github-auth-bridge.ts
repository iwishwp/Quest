import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { IsolatedGitHubAuthService } from './github-auth-coordinator.js';

export interface DesktopIsolatedGitHubAuthClientOptions {
  readonly platform?: string;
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
    options?: DesktopIsolatedGitHubAuthClientOptions,
  ) => IsolatedGitHubAuthService;
}

/**
 * Resolves the compiled narrow client-only entrypoint from Track A
 * (`apps/daemon/dist/credential-broker/host/desktop-client.js`).
 *
 * Intentionally does NOT import `@quest/daemon`, broker-host server code,
 * `github-user`, `github-apps`, `ws`, or daemon internals so Desktop main
 * process and independent workspace builds stay strictly decoupled.
 */
export function resolveDesktopClientModulePath(
  baseDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  const candidates = [
    // Compiled apps/desktop/dist -> apps/daemon/dist/credential-broker/host/desktop-client.js
    path.resolve(baseDir, '../../daemon/dist/credential-broker/host/desktop-client.js'),
    // Source apps/desktop/src -> apps/daemon/dist/credential-broker/host/desktop-client.js
    path.resolve(baseDir, '../../daemon/dist/credential-broker/host/desktop-client.js'),
    // Repo-root cwd fallback
    path.resolve(process.cwd(), 'apps/daemon/dist/credential-broker/host/desktop-client.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Dynamically loads Track A's narrow `createDesktopGitHubAuthServiceAdapter`
 * client for Desktop main process.
 *
 * Fail-closed guarantees:
 * - Never reads environment variables or frontend flags to bypass isolation.
 * - Never auto-compiles native helpers.
 * - Returns `null` when the compiled client module is absent or invalid,
 *   keeping DesktopGitHubAuthCoordinator safely disabled (`service_missing`).
 */
export async function loadDesktopIsolatedGitHubAuthService(
  options: DesktopIsolatedGitHubAuthClientOptions = {},
): Promise<IsolatedGitHubAuthService | null> {
  const modulePath = resolveDesktopClientModulePath();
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
