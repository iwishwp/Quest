import os from 'node:os';
import path from 'node:path';

export const SEVERITIES = Object.freeze(['observe', 'warn', 'block']);
export const STATUSES = Object.freeze([
  'pass',
  'fail',
  'error',
  'skip',
  'missing_evidence',
]);
export const ACTIONS = Object.freeze(['allow', 'warn', 'block']);

export const RULES = Object.freeze({
  GITLEAKS: Object.freeze({
    id: 'sec.gitleaks',
    version: '1.0.0',
    defaultSeverity: 'block',
    enforcedBlock: true,
  }),
  WATCHLIST: Object.freeze({
    id: 'sec.watchlist',
    version: '1.0.0',
    defaultSeverity: 'block',
    enforcedBlock: true,
  }),
  NO_DIRECT_PUSH_MAIN: Object.freeze({
    id: 'git.no-direct-push-main',
    version: '1.0.0',
    defaultSeverity: 'block',
    enforcedBlock: true,
  }),
  DOC_IMPACT: Object.freeze({
    id: 'doc.impact-declaration',
    version: '1.0.0',
    defaultSeverity: 'block',
    enforcedBlock: false,
  }),
  COMMIT_LINK: Object.freeze({
    id: 'meta.commit-link',
    version: '1.0.0',
    defaultSeverity: 'observe',
    enforcedBlock: false,
  }),
});

export function getDefaultConfigDir(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const base = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'quest-guards');
  }
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'quest-guards');
  }
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'quest-guards');
}

export function getDefaultLogDir(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'quest-guards', 'logs');
  }
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'quest-guards', 'logs');
  }
  const base = env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'quest-guards', 'logs');
}

export function resolveWatchlistPath(env = process.env, platform = process.platform) {
  if (env.QUEST_GUARDS_WATCHLIST && env.QUEST_GUARDS_WATCHLIST.trim() !== '') {
    return path.resolve(env.QUEST_GUARDS_WATCHLIST.trim());
  }
  return path.join(getDefaultConfigDir(env, platform), 'watchlist.json');
}

export function resolveLogDir(env = process.env, platform = process.platform) {
  if (env.QUEST_GUARDS_LOG_DIR && env.QUEST_GUARDS_LOG_DIR.trim() !== '') {
    return path.resolve(env.QUEST_GUARDS_LOG_DIR.trim());
  }
  return getDefaultLogDir(env, platform);
}

export function resolveGitleaksBinary(env = process.env) {
  if (env.QUEST_GITLEAKS_BIN && env.QUEST_GITLEAKS_BIN.trim() !== '') {
    return env.QUEST_GITLEAKS_BIN.trim();
  }
  return 'gitleaks';
}

export function resolveProtectedBranches(env = process.env) {
  const branches = ['main'];
  if (env.QUEST_GUARDS_PROTECTED_BRANCHES && env.QUEST_GUARDS_PROTECTED_BRANCHES.trim() !== '') {
    for (const branch of env.QUEST_GUARDS_PROTECTED_BRANCHES.split(',')) {
      const trimmed = branch.trim();
      if (trimmed) {
        branches.push(trimmed);
      }
    }
  }
  return Array.from(new Set(branches));
}

export function resolveRuleSeverity(rule, env = process.env) {
  if (rule.enforcedBlock) {
    return 'block';
  }
  if (rule.id === RULES.DOC_IMPACT.id && env.QUEST_GUARDS_DOC_IMPACT_LEVEL) {
    const requested = env.QUEST_GUARDS_DOC_IMPACT_LEVEL.trim().toLowerCase();
    if (SEVERITIES.includes(requested)) {
      return requested;
    }
  }
  return rule.defaultSeverity;
}

export function decideAction(severity, status) {
  if (status === 'pass' || status === 'skip') {
    return 'allow';
  }
  if (severity === 'block') {
    return 'block';
  }
  if (severity === 'warn') {
    return 'warn';
  }
  return 'allow';
}
