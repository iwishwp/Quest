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

export interface QuestDesktopBridge {
  readonly isDesktop: true;
  readonly platform: string;
  selectDirectory(options?: SelectDirectoryOptions): Promise<string | null>;
  getRuntimeInfo(): Promise<DesktopRuntimeInfo>;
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
});

contextBridge.exposeInMainWorld('questDesktop', bridge);
