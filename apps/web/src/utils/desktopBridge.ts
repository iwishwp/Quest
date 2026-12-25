export interface QuestDesktopBridge {
  selectDirectory?: (options?: { title?: string; defaultPath?: string }) => Promise<string | null>;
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
