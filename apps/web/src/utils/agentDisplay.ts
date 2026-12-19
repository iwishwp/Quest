import type { AgentRole } from '@quest/protocol';

const LEGACY_DEFAULT_AGENT_NAMES = new Set([
  'Quest Coder',
  'Quest Coder (agy)',
  'Quest Reviewer',
  'Quest Reviewer (pi)',
  'Demo Bot (本地模拟)',
]);

const LEGACY_PROTOCOL_BADGES = new Set([
  'agy · acp',
  'pi · rpc',
  'acp',
  'pi-rpc',
  'codex',
  'mock',
]);

/**
 * Always resolves the current Agent display name for a roleId (used for sessions & consensus).
 */
export function resolveRoleDisplayName(
  roleId: string | undefined,
  fallbackName: string,
  roles: AgentRole[],
): string {
  if (!roleId) return fallbackName;
  return roles.find((r) => r.id === roleId)?.name ?? fallbackName;
}

/**
 * Resolves legacy default Agent names to the current role name while preserving custom labels (e.g. "产品 AI").
 */
export function resolveParticipantDisplayName(
  roleId: string | undefined,
  fallbackName: string,
  roles: AgentRole[],
): string {
  if (!roleId) return fallbackName;
  if (!fallbackName || LEGACY_DEFAULT_AGENT_NAMES.has(fallbackName)) {
    return roles.find((r) => r.id === roleId)?.name ?? fallbackName;
  }
  return fallbackName;
}

/**
 * Hides legacy protocol badges (such as "agy · acp" or "pi · rpc") on agent participants while keeping semantic badges (such as "spec").
 */
export function filterParticipantBadge(
  badge: string | undefined,
  isAgent: boolean,
): string | undefined {
  if (!badge) return undefined;
  if (isAgent && LEGACY_PROTOCOL_BADGES.has(badge.trim().toLowerCase())) {
    return undefined;
  }
  return badge;
}
