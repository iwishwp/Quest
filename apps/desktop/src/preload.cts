import { contextBridge, ipcRenderer } from 'electron';

export interface SelectDirectoryOptions {
  title?: string;
  defaultPath?: string;
}

export interface DesktopRuntimeInfo {
  mode: 'stable' | 'dev';
  profile: string;
  platform: string;
}

export interface DesktopSystemAuthStatus {
  platform: string;
  encryptionAvailable: boolean;
  providerLabel: string;
  detail: string;
}

export type GitHubAuthState = 'unavailable' | 'locked' | 'ready';

export type GitHubAuthReason =
  | 'unsupported'
  | 'service_missing'
  | 'isolation_unverified'
  | 'human_verification_required'
  | 'unreachable'
  | 'ok';

export interface GitHubAuthStatus {
  platform: string;
  state: GitHubAuthState;
  reason: GitHubAuthReason;
  account?: string;
  repositories: string[];
  authorizationPending?: boolean;
}

export type GitHubAuthAction = 'connect' | 'reauthenticate' | 'cancel';

export type GitHubAuthActionStatus = 'opened' | 'cancelled' | 'unavailable' | 'failed';

export interface GitHubAuthActionResult {
  status: GitHubAuthActionStatus;
}

export interface QuestDesktopBridge {
  readonly isDesktop: true;
  readonly platform: string;
  selectDirectory(options?: SelectDirectoryOptions): Promise<string | null>;
  getRuntimeInfo(): Promise<DesktopRuntimeInfo>;
  getSystemAuthStatus(): Promise<DesktopSystemAuthStatus>;
  getGitHubAuthStatus(): Promise<GitHubAuthStatus>;
  requestGitHubAuthorization(action: GitHubAuthAction): Promise<GitHubAuthActionResult>;
}

function isAllowedGitHubAuthAction(action: unknown): action is GitHubAuthAction {
  return action === 'connect' || action === 'reauthenticate' || action === 'cancel';
}

const bridge: QuestDesktopBridge = Object.freeze({
  isDesktop: true,
  platform: process.platform,
  selectDirectory: (options?: SelectDirectoryOptions): Promise<string | null> => {
    const safeOptions: SelectDirectoryOptions = {};
    if (options && typeof options.title === 'string') {
      safeOptions.title = options.title.slice(0, 120);
    }
    if (options && typeof options.defaultPath === 'string') {
      safeOptions.defaultPath = options.defaultPath.slice(0, 1024);
    }
    return ipcRenderer.invoke('quest:select-directory', safeOptions) as Promise<string | null>;
  },
  getRuntimeInfo: (): Promise<DesktopRuntimeInfo> =>
    ipcRenderer.invoke('quest:runtime-info') as Promise<DesktopRuntimeInfo>,
  getSystemAuthStatus: (): Promise<DesktopSystemAuthStatus> =>
    ipcRenderer.invoke('quest:system-auth-status') as Promise<DesktopSystemAuthStatus>,
  getGitHubAuthStatus: (): Promise<GitHubAuthStatus> =>
    ipcRenderer.invoke('quest:github-auth-status') as Promise<GitHubAuthStatus>,
  requestGitHubAuthorization: (action: GitHubAuthAction): Promise<GitHubAuthActionResult> => {
    if (!isAllowedGitHubAuthAction(action)) {
      return Promise.reject(new Error('Invalid authorization action'));
    }
    return ipcRenderer.invoke(
      'quest:github-auth-request',
      action,
    ) as Promise<GitHubAuthActionResult>;
  },
});

contextBridge.exposeInMainWorld('questDesktop', bridge);
