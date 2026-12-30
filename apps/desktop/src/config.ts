import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type DesktopMode = 'stable' | 'dev';

export interface DesktopConfig {
  mode: DesktopMode;
  profile: string;
  platform: NodeJS.Platform;
  repoRoot: string;
  userDataDir: string;
  dataDir: string;
  dbPath: string;
  credentialsPath: string;
  daemonHost: string;
  daemonPort: number;
  externalDaemonUrl?: string;
  daemonEntryPath: string;
  webDistDir: string;
  webDevUrl?: string;
  nodeBinary?: string;
  headless: boolean;
  disableGpu: boolean;
}

export interface ResolveDesktopConfigOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  homeDir?: string;
  repoRoot?: string;
  isPackaged?: boolean;
  resourcesPath?: string;
}

export function sanitizeProfileName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 48) || 'default';
}

export function computeWorkspaceProfileHash(workspacePath: string): string {
  const normalized = path.resolve(workspacePath);
  return createHash('sha256').update(normalized).digest('hex').slice(0, 8);
}

export function resolvePlatformAppDataRoot(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim();
    if (appData) return appData;
    return path.join(homeDir, 'AppData', 'Roaming');
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support');
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) return xdgConfigHome;
  return path.join(homeDir, '.config');
}

export function defaultRepoRoot(): string {
  const currentFile = fileURLToPath(import.meta.url);
  // apps/desktop/src/config.ts or apps/desktop/dist/config.js -> repo root is 3 levels up
  return path.resolve(path.dirname(currentFile), '..', '..', '..');
}

function parseOptionalPort(raw?: string): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid QUEST_PORT value: "${raw}". Expected an integer between 0 and 65535.`);
  }
  return parsed;
}

export function resolveDesktopConfig(opts: ResolveDesktopConfigOptions = {}): DesktopConfig {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const argv = opts.argv ?? process.argv;
  const homeDir = opts.homeDir ?? os.homedir();
  const isPackaged = opts.isPackaged ?? false;
  const repoRoot = path.resolve(opts.repoRoot ?? defaultRepoRoot());

  const envMode = env.QUEST_DESKTOP_MODE?.trim().toLowerCase();
  const hasDevFlag = argv.includes('--dev');
  let mode: DesktopMode;
  if (hasDevFlag) {
    // Explicit --dev CLI flag always forces isolated dev mode, even if QUEST_DESKTOP_MODE=stable is set.
    mode = 'dev';
  } else if (envMode === 'stable') {
    mode = 'stable';
  } else if (envMode === 'dev') {
    mode = 'dev';
  } else {
    mode = isPackaged ? 'stable' : 'dev';
  }

  const explicitProfile = env.QUEST_DESKTOP_PROFILE?.trim();
  const profile = explicitProfile
    ? sanitizeProfileName(explicitProfile)
    : mode === 'stable'
      ? 'stable'
      : `dev-${computeWorkspaceProfileHash(repoRoot)}`;

  const appDataRoot = resolvePlatformAppDataRoot(platform, env, homeDir);

  const userDataDir = env.QUEST_DESKTOP_USER_DATA_DIR?.trim()
    ? path.resolve(env.QUEST_DESKTOP_USER_DATA_DIR.trim())
    : mode === 'stable'
      ? path.join(appDataRoot, 'Quest')
      : path.join(appDataRoot, 'Quest-Dev', profile);

  const stableDefaultDataDir = path.join(homeDir, '.quest');
  const stableDefaultDbPath = path.resolve(path.join(stableDefaultDataDir, 'quest.sqlite'));
  const stableDefaultCredentialsPath = path.resolve(path.join(stableDefaultDataDir, 'credentials.json'));

  let dbPath: string;
  let dataDir: string;
  if (env.QUEST_DB_PATH?.trim()) {
    dbPath = path.resolve(env.QUEST_DB_PATH.trim());
    dataDir = path.dirname(dbPath);
  } else if (env.QUEST_DESKTOP_DATA_DIR?.trim()) {
    dataDir = path.resolve(env.QUEST_DESKTOP_DATA_DIR.trim());
    dbPath = path.join(dataDir, 'quest.sqlite');
  } else if (mode === 'stable') {
    dataDir = stableDefaultDataDir;
    dbPath = stableDefaultDbPath;
  } else {
    dataDir = path.join(userDataDir, 'data');
    dbPath = path.join(dataDir, 'quest.sqlite');
  }

  let credentialsPath: string;
  if (env.QUEST_CREDENTIALS_PATH?.trim()) {
    credentialsPath = path.resolve(env.QUEST_CREDENTIALS_PATH.trim());
  } else if (mode === 'stable') {
    credentialsPath = stableDefaultCredentialsPath;
  } else {
    credentialsPath = path.join(dataDir, 'credentials.json');
  }

  if (mode === 'dev') {
    if (path.resolve(dbPath) === stableDefaultDbPath) {
      throw new Error(
        `Refusing to start dev instance using the stable default SQLite path (${stableDefaultDbPath}).`,
      );
    }
    if (path.resolve(credentialsPath) === stableDefaultCredentialsPath) {
      throw new Error(
        `Refusing to start dev instance using the stable default credentials path (${stableDefaultCredentialsPath}).`,
      );
    }
  }

  const daemonHost = env.QUEST_HOST?.trim() || '127.0.0.1';
  const parsedPort = parseOptionalPort(env.QUEST_PORT);
  // Dev instances default to port 0 (ephemeral loopback port) so restarting dev never collides with stable (4317).
  const daemonPort = parsedPort ?? (mode === 'stable' ? 4317 : 0);

  const externalDaemonUrl = env.QUEST_DESKTOP_DAEMON_URL?.trim().replace(/\/+$/, '') || undefined;
  const webDevUrl = env.QUEST_DESKTOP_WEB_URL?.trim().replace(/\/+$/, '') || undefined;
  const nodeBinary = env.QUEST_NODE_BIN?.trim() || undefined;

  const baseResourceDir = isPackaged && opts.resourcesPath ? opts.resourcesPath : repoRoot;
  const daemonEntryPath = env.QUEST_DESKTOP_DAEMON_ENTRY?.trim()
    ? path.resolve(env.QUEST_DESKTOP_DAEMON_ENTRY.trim())
    : isPackaged
      ? path.join(baseResourceDir, 'daemon', 'dist', 'index.js')
      : path.join(repoRoot, 'apps', 'daemon', 'dist', 'index.js');

  const webDistDir = env.QUEST_DESKTOP_WEB_DIST_DIR?.trim()
    ? path.resolve(env.QUEST_DESKTOP_WEB_DIST_DIR.trim())
    : isPackaged
      ? path.join(baseResourceDir, 'web', 'dist')
      : path.join(repoRoot, 'apps', 'web', 'dist');

  const headless = env.QUEST_DESKTOP_HEADLESS === '1' || argv.includes('--headless');
  const disableGpu = env.QUEST_DESKTOP_DISABLE_GPU?.trim() === '1' || argv.includes('--disable-gpu');

  return {
    mode,
    profile,
    platform,
    repoRoot,
    userDataDir,
    dataDir,
    dbPath,
    credentialsPath,
    daemonHost,
    daemonPort,
    externalDaemonUrl,
    daemonEntryPath,
    webDistDir,
    webDevUrl,
    nodeBinary,
    headless,
    disableGpu,
  };
}
