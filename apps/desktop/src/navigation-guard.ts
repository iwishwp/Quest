import { URL } from 'node:url';

/**
 * Ensures the BrowserWindow can only navigate within the local UI bridge origin.
 * Prevents external pages from inheriting `#token` fragments or touching preload IPC.
 */
export function isAllowedDesktopNavigation(targetUrl: string, allowedOrigin: string): boolean {
  try {
    const parsedTarget = new URL(targetUrl);
    const parsedAllowed = new URL(allowedOrigin);
    return parsedTarget.origin === parsedAllowed.origin;
  } catch {
    return false;
  }
}

/**
 * Only allows opening http/https links in the OS external browser.
 * Blocks file:, javascript:, data:, smb:, etc.
 */
export function isSafeExternalUrl(targetUrl: string): boolean {
  try {
    const parsed = new URL(targetUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Builds the initial URL loaded by Electron's BrowserWindow.
 * When a human session token was exchanged in main memory via POST /api/local-bootstrap/exchange,
 * passes it in the URL hash which `apps/web` immediately consumes and strips via history.replaceState.
 */
export function buildInitialWindowUrl(bridgeBaseUrl: string, sessionToken?: string): string {
  const normalizedBase = bridgeBaseUrl.replace(/\/+$/, '');
  if (!sessionToken) {
    return `${normalizedBase}/`;
  }
  return `${normalizedBase}/#token=${encodeURIComponent(sessionToken)}`;
}
