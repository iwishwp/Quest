import type {
  AgentAvailability,
  AgentAvailabilityStatus,
  AgentGroupMember,
  AgentRole,
} from '@quest/protocol';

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

export function getAvailabilityMeta(status: AgentAvailabilityStatus | undefined): {
  label: string;
  dotClass: string;
  textClass: string;
} {
  switch (status) {
    case 'available':
      return { label: '可用', dotClass: 'bg-success', textClass: 'text-success' };
    case 'unverified':
      return { label: '状态待确认', dotClass: 'bg-accent', textClass: 'text-accent' };
    case 'unavailable':
      return { label: '无法启动', dotClass: 'bg-danger', textClass: 'text-danger' };
    case 'not_found':
    default:
      return { label: '未找到', dotClass: 'bg-content-tertiary', textClass: 'text-content-tertiary' };
  }
}

export function pickDefaultNewMembers(
  roles: AgentRole[],
  availability: AgentAvailability[],
): AgentGroupMember[] {
  if (roles.length === 0) return [];
  const byId = new Map(availability.map((a) => [a.roleId, a]));
  const ready = roles.find((r) => byId.get(r.id)?.status === 'available');
  if (ready) return [{ roleId: ready.id }];
  const unverified = roles.find((r) => byId.get(r.id)?.status === 'unverified');
  if (unverified) return [{ roleId: unverified.id }];
  return [];
}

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
