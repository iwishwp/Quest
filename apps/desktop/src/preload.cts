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

export interface QuestDesktopBridge {
  readonly isDesktop: true;
  readonly platform: string;
  selectDirectory(options?: SelectDirectoryOptions): Promise<string | null>;
  getRuntimeInfo(): Promise<DesktopRuntimeInfo>;
  getSystemAuthStatus(): Promise<DesktopSystemAuthStatus>;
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
});

contextBridge.exposeInMainWorld('questDesktop', bridge);
