import { isAllowedDesktopNavigation } from './navigation-guard.js';

export type GitHubAuthAction = 'connect' | 'reauthenticate' | 'cancel';

const ALLOWED_GITHUB_AUTH_ACTIONS = new Set<string>(['connect', 'reauthenticate', 'cancel']);

export interface IpcFrameLike {
  readonly url: string;
  readonly parent: unknown;
  readonly routingId: number;
  readonly processId?: number;
}

export interface IpcSenderLike {
  readonly id: number;
  readonly mainFrame: IpcFrameLike | null;
  isDestroyed(): boolean;
  getURL(): string;
}

export interface IpcEventLike {
  readonly sender: IpcSenderLike;
  readonly senderFrame: IpcFrameLike | null;
}

export interface TrustedMainWindowContext {
  readonly allowedOrigin: string | null | undefined;
  readonly mainWindowAlive: boolean;
  readonly mainWindowWebContentsId: number | null | undefined;
}

/**
 * Strictly validates that an IPC invoke event originated from the active main
 * BrowserWindow's top-level frame on the trusted local UI bridge origin.
 *
 * Rejects:
 * - subframes / iframes (senderFrame.parent !== null or routingId !== mainFrame.routingId)
 * - external or secondary windows (sender.id !== mainWindowWebContentsId)
 * - destroyed windows or webContents
 * - external origins, non-http(s) schemes, or mismatched navigation URLs
 */
export function isTrustedMainWindowIpcEvent(
  event: IpcEventLike | null | undefined,
  context: TrustedMainWindowContext,
): boolean {
  if (!event || !event.sender || !event.senderFrame) {
    return false;
  }
  if (!context.allowedOrigin || typeof context.allowedOrigin !== 'string') {
    return false;
  }
  if (!context.mainWindowAlive || typeof context.mainWindowWebContentsId !== 'number') {
    return false;
  }

  const { sender, senderFrame } = event;
  try {
    if (sender.isDestroyed()) {
      return false;
    }
  } catch {
    return false;
  }

  if (sender.id !== context.mainWindowWebContentsId) {
    return false;
  }

  const mainFrame = sender.mainFrame;
  if (!mainFrame) {
    return false;
  }

  // Reject any subframe / iframe regardless of origin.
  if (senderFrame.parent !== null && senderFrame.parent !== undefined) {
    return false;
  }
  if (senderFrame.routingId !== mainFrame.routingId) {
    return false;
  }
  if (
    typeof senderFrame.processId === 'number' &&
    typeof mainFrame.processId === 'number' &&
    senderFrame.processId !== mainFrame.processId
  ) {
    return false;
  }

  let senderUrl = '';
  try {
    senderUrl = sender.getURL();
  } catch {
    return false;
  }

  if (!isAllowedDesktopNavigation(senderFrame.url, context.allowedOrigin)) {
    return false;
  }
  if (!isAllowedDesktopNavigation(mainFrame.url, context.allowedOrigin)) {
    return false;
  }
  if (!isAllowedDesktopNavigation(senderUrl, context.allowedOrigin)) {
    return false;
  }

  return true;
}

/**
 * Strict whitelist parser for GitHub human authorization actions.
 * Rejects unknown actions (including bot import, arbitrary strings, objects, etc.).
 */
export function parseGitHubAuthAction(raw: unknown): GitHubAuthAction | null {
  if (typeof raw !== 'string') {
    return null;
  }
  if (!ALLOWED_GITHUB_AUTH_ACTIONS.has(raw)) {
    return null;
  }
  return raw as GitHubAuthAction;
}
