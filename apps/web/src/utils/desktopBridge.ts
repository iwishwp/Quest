export interface DesktopSystemAuthStatus {
  platform: string;
  encryptionAvailable: boolean;
  providerLabel: string;
  detail: string;
}

export interface QuestDesktopBridge {
  readonly isDesktop?: true;
  readonly platform?: string;
  selectDirectory?: (options?: { title?: string; defaultPath?: string }) => Promise<string | null>;
  getSystemAuthStatus?: () => Promise<DesktopSystemAuthStatus>;
}

declare global {
  interface Window {
    questDesktop?: QuestDesktopBridge;
  }
}

export function hasDesktopDirectoryPicker(): boolean {
  return typeof window !== 'undefined' && typeof window.questDesktop?.selectDirectory === 'function';
}

export async function pickDesktopDirectory(options?: {
  title?: string;
  defaultPath?: string;
}): Promise<string | null> {
  if (!hasDesktopDirectoryPicker()) return null;
  const selected = await window.questDesktop!.selectDirectory!(options);
  return typeof selected === 'string' && selected.trim() ? selected.trim() : null;
}

export async function getDesktopSystemAuthStatus(): Promise<DesktopSystemAuthStatus | null> {
  if (typeof window === 'undefined' || typeof window.questDesktop?.getSystemAuthStatus !== 'function') {
    return null;
  }
  try {
    return await window.questDesktop.getSystemAuthStatus();
  } catch {
    return null;
  }
}
