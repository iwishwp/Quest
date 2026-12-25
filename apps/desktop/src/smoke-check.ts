export interface RendererSmokeSnapshot {
  title: string;
  origin: string;
  hashCleared: boolean;
  hasRequire: boolean;
  hasProcess: boolean;
  hasDesktopBridge: boolean;
  bridgePlatform: string | null;
  hasPairingPrompt: boolean;
  hasErrorBanner: boolean;
  hasStoredHumanToken: boolean;
  hasAuthenticatedBoard: boolean;
  bodyLength: number;
}

export interface SmokeCheckInput {
  daemonManaged: boolean;
  daemonConnected: boolean;
  dbIsolated: boolean;
  credentialsIsolated: boolean;
  renderer: Partial<RendererSmokeSnapshot>;
}

export interface SmokeEvaluation {
  passed: boolean;
  failureReasons: string[];
}

/**
 * Strictly validates that the desktop Electron shell loaded the authenticated
 * Quest workbench board (not merely any page containing the word "Quest"),
 * consumed the one-time token hash, kept Node APIs disabled, and isolated dev storage.
 */
export function evaluateSmokeResult(input: SmokeCheckInput): SmokeEvaluation {
  const reasons: string[] = [];
  if (!input.daemonManaged) reasons.push('daemon_not_managed');
  if (!input.daemonConnected) reasons.push('daemon_not_connected');
  if (!input.dbIsolated) reasons.push('db_not_isolated');
  if (!input.credentialsIsolated) reasons.push('credentials_not_isolated');

  const r = input.renderer;
  if (r.hashCleared !== true) reasons.push('url_hash_not_cleared');
  if (r.hasRequire !== false) reasons.push('renderer_exposed_require');
  if (r.hasProcess !== false) reasons.push('renderer_exposed_process');
  if (r.hasDesktopBridge !== true) reasons.push('desktop_bridge_missing');
  if (r.hasPairingPrompt !== false) reasons.push('stuck_on_pairing_prompt');
  if (r.hasErrorBanner !== false) reasons.push('error_banner_visible');
  if (r.hasStoredHumanToken !== true) reasons.push('human_session_token_missing');
  if (r.hasAuthenticatedBoard !== true) reasons.push('authenticated_board_not_loaded');

  return {
    passed: reasons.length === 0,
    failureReasons: reasons,
  };
}
