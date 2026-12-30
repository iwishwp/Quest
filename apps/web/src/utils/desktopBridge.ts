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

export type GitHubAuthRequestStatus = 'opened' | 'cancelled' | 'unavailable' | 'failed';

export interface GitHubAuthRequestResult {
  status: GitHubAuthRequestStatus;
}

export interface QuestDesktopBridge {
  readonly isDesktop?: true;
  readonly platform?: string;
  selectDirectory?: (options?: { title?: string; defaultPath?: string }) => Promise<string | null>;
  getSystemAuthStatus?: () => Promise<DesktopSystemAuthStatus>;
  getGitHubAuthStatus?: () => Promise<GitHubAuthStatus>;
  requestGitHubAuthorization?: (action: GitHubAuthAction) => Promise<GitHubAuthRequestResult>;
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
