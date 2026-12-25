/**
 * Builds a sanitized child-process environment for agent runtimes and model discovery.
 * Strips Quest bootstrap / pairing / tool credentials so child processes (Codex, ACP, Pi)
 * never inherit human pairing credentials via process.env.
 */
const SENSITIVE_QUEST_ENV_KEYS = new Set([
  'QUEST_PAIRING_TOKEN',
  'QUEST_TOOL_TOKEN',
  'QUEST_BOOTSTRAP_CODE',
  'QUEST_HUMAN_TOKEN',
]);

const SENSITIVE_QUEST_ENV_PATTERN = /^QUEST_.*(?:TOKEN|SECRET|CREDENTIAL|BOOTSTRAP)$/i;

export function buildSanitizedRuntimeEnv(
  extra?: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_QUEST_ENV_KEYS.has(key) || SENSITIVE_QUEST_ENV_PATTERN.test(key)) {
      continue;
    }
    env[key] = value;
  }
  if (extra) {
    Object.assign(env, extra);
  }
  return env;
}
