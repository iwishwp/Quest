import type {
  AgentAvailability,
  AgentGroupMember,
  AgentProfile,
  AgentProfileRuntimeKind,
  AgentRole,
  AgentRuntimeKind,
  AgentSession,
  CreateAgentProfileInput,
  Task,
  UpdateAgentProfileInput,
} from '@quest/protocol';
import {
  resolveParticipantDisplayName,
  resolveRoleDisplayName,
} from './agentDisplay';

export type {
  AgentProfile,
  AgentProfileRuntimeKind,
  CreateAgentProfileInput,
  UpdateAgentProfileInput,
};

export type ProfileApiErrorKind =
  | 'unsupported'
  | 'conflict'
  | 'validation'
  | 'forbidden'
  | 'network'
  | 'unknown';

export interface ProfileApiError extends Error {
  kind: ProfileApiErrorKind;
  status?: number;
  rawMessage: string;
}

export interface ProfileClient {
  listProfiles(): Promise<AgentProfile[]>;
  createProfile(
    input: CreateAgentProfileInput & { idempotencyKey?: string },
  ): Promise<AgentProfile>;
  updateProfile(
    profileId: string,
    input: UpdateAgentProfileInput & { idempotencyKey?: string },
  ): Promise<AgentProfile>;
}

export interface BaseAgentOption {
  runtimeKind: AgentProfileRuntimeKind;
  label: string;
  description: string;
}

export const BASE_AGENT_OPTIONS: readonly BaseAgentOption[] = [
  {
    runtimeKind: 'codex',
    label: 'Codex',
    description: 'OpenAI Codex CLI 基座',
  },
  {
    runtimeKind: 'acp',
    label: 'Antigravity',
    description: 'Antigravity (ACP) 基座',
  },
  {
    runtimeKind: 'pi-rpc',
    label: 'Pi',
    description: 'Pi (RPC) 基座',
  },
] as const;

/**
 * Builds a Task-scoped cache key for role model catalogs, loading states, errors,
 * and request sequence numbers. Global (new task / spawn / group) requests use
 * `global::<roleId>`; pinned task member requests use `<taskId>::<roleId>`.
 */
export function getRoleModelCacheKey(roleId: string, taskId?: string): string {
  const cleanTaskId = taskId?.trim();
  return cleanTaskId ? `${cleanTaskId}::${roleId}` : `global::${roleId}`;
}

export function getBaseAgentLabel(runtimeKind: AgentRuntimeKind | undefined): string {
  switch (runtimeKind) {
    case 'codex':
      return 'Codex';
    case 'acp':
      return 'Antigravity';
    case 'pi-rpc':
      return 'Pi';
    case 'mock':
      return 'Demo Mock';
    default:
      return '';
  }
}

/**
 * Returns the BaseAgent label to display alongside an identity name when the two differ
 * (e.g. identity "公输" running on "Codex" -> "Codex"; default "Codex" on "Codex" -> undefined).
 */
export function getDistinctBaseAgentLabel(
  identityName: string | undefined,
  runtimeKind: AgentRuntimeKind | undefined,
): string | undefined {
  const baseLabel = getBaseAgentLabel(runtimeKind);
  if (!baseLabel) return undefined;
  const normalizedName = (identityName ?? '').trim().toLowerCase();
  if (!normalizedName || normalizedName === baseLabel.toLowerCase()) {
    return undefined;
  }
  return baseLabel;
}

export function isAgentProfileRuntimeKind(value: unknown): value is AgentProfileRuntimeKind {
  return value === 'codex' || value === 'acp' || value === 'pi-rpc';
}

export function isAgentProfile(value: unknown): value is AgentProfile {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    record.id.trim().length > 0 &&
    typeof record.name === 'string' &&
    record.name.trim().length > 0 &&
    isAgentProfileRuntimeKind(record.runtimeKind) &&
    typeof record.revision === 'number' &&
    Number.isFinite(record.revision) &&
    record.revision >= 0
  );
}

export function makeProfileIdempotencyKey(action: 'create' | 'update'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `profile-${action}-${crypto.randomUUID()}`;
  }
  return `profile-${action}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function createProfileApiError(
  kind: ProfileApiErrorKind,
  message: string,
  rawMessage: string,
  status?: number,
): ProfileApiError {
  const err = new Error(message) as ProfileApiError;
  err.name = 'ProfileApiError';
  err.kind = kind;
  err.status = status;
  err.rawMessage = rawMessage;
  return err;
}

function extractHttpStatus(message: string): number | undefined {
  const match = message.match(/\((\d{3})\)/);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function classifyProfileError(err: unknown): ProfileApiError {
  if (
    err instanceof Error &&
    'kind' in err &&
    typeof (err as ProfileApiError).kind === 'string'
  ) {
    return err as ProfileApiError;
  }

  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  const status = extractHttpStatus(raw);

  if (
    status === 409 ||
    lower.includes('expectedrevision') ||
    lower.includes('revision mismatch') ||
    lower.includes('stale revision') ||
    lower.includes('conflict') ||
    raw.includes('版本冲突')
  ) {
    return createProfileApiError(
      'conflict',
      '该智能体配置已在其他地方更新（409 版本冲突）。你的修改草稿已保留，请先刷新最新配置后再保存。',
      raw,
      status ?? 409,
    );
  }

  if (
    status === 404 ||
    status === 501 ||
    lower.includes('unknown operation') ||
    lower.includes('unsupported operation') ||
    lower.includes('invalid operationid') ||
    lower.includes('operation not found') ||
    lower.includes('not implemented') ||
    raw.includes('不支持的操作') ||
    raw.includes('未注册操作')
  ) {
    return createProfileApiError(
      'unsupported',
      '当前连接的 Quest Daemon 暂不支持智能体身份管理（缺少 profile.* 操作），请升级后端后再试。',
      raw,
      status,
    );
  }

  if (
    status === 403 ||
    lower.includes('forbidden') ||
    lower.includes('denied') ||
    lower.includes('human only') ||
    raw.includes('仅允许人类')
  ) {
    return createProfileApiError(
      'forbidden',
      '当前身份无权修改智能体配置（仅人类会话可管理智能体）。',
      raw,
      status ?? 403,
    );
  }

  if (status === 400 || status === 422) {
    return createProfileApiError(
      'validation',
      `智能体配置校验失败：${raw}`,
      raw,
      status,
    );
  }

  if (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('econnrefused') ||
    lower.includes('not connected')
  ) {
    return createProfileApiError(
      'network',
      '无法连接 Quest Daemon，请确认本地服务正常运行后重试。',
      raw,
      status,
    );
  }

  return createProfileApiError(
    'unknown',
    raw || '操作智能体配置失败，请稍后重试。',
    raw,
    status,
  );
}

export async function listAgentProfiles(client: ProfileClient): Promise<AgentProfile[]> {
  try {
    const result = await client.listProfiles();
    if (!Array.isArray(result) || !result.every(isAgentProfile)) {
      throw createProfileApiError(
        'unsupported',
        '后端返回的智能体数据结构不符合约定，请确认 Quest Daemon 版本。',
        'Invalid profile.list result payload',
      );
    }
    return result;
  } catch (err) {
    throw classifyProfileError(err);
  }
}

export async function createAgentProfile(
  client: ProfileClient,
  input: CreateAgentProfileInput & { idempotencyKey?: string },
): Promise<AgentProfile> {
  const name = input.name.trim();
  if (!name) {
    throw createProfileApiError('validation', '请填写智能体名称。', 'Empty profile name', 400);
  }
  try {
    const result = await client.createProfile({
      name,
      runtimeKind: input.runtimeKind,
      idempotencyKey: input.idempotencyKey ?? makeProfileIdempotencyKey('create'),
    });
    if (!isAgentProfile(result)) {
      throw createProfileApiError(
        'unsupported',
        '后端返回的智能体数据不完整，无法确认创建结果。',
        'Invalid profile.create result payload',
      );
    }
    return result;
  } catch (err) {
    throw classifyProfileError(err);
  }
}

export async function updateAgentProfile(
  client: ProfileClient,
  profileId: string,
  input: UpdateAgentProfileInput & { idempotencyKey?: string },
): Promise<AgentProfile> {
  const name = input.name.trim();
  if (!name) {
    throw createProfileApiError('validation', '请填写智能体名称。', 'Empty profile name', 400);
  }
  try {
    const result = await client.updateProfile(profileId, {
      name,
      runtimeKind: input.runtimeKind,
      expectedRevision: input.expectedRevision,
      idempotencyKey: input.idempotencyKey ?? makeProfileIdempotencyKey('update'),
    });
    if (!isAgentProfile(result)) {
      throw createProfileApiError(
        'unsupported',
        '后端返回的智能体数据不完整，无法确认更新结果。',
        'Invalid profile.update result payload',
      );
    }
    return result;
  } catch (err) {
    throw classifyProfileError(err);
  }
}

export function upsertRoleInList(roles: AgentRole[], role: AgentRole): AgentRole[] {
  const idx = roles.findIndex((r) => r.id === role.id);
  if (idx === -1) return [...roles, role];
  const next = [...roles];
  next[idx] = role;
  return next;
}

export function upsertProfileInList(
  profiles: AgentProfile[],
  profile: AgentProfile,
): AgentProfile[] {
  const idx = profiles.findIndex((p) => p.id === profile.id);
  if (idx === -1) return [...profiles, profile];
  const next = [...profiles];
  next[idx] = profile;
  return next;
}

/**
 * Fallback helper to keep the in-memory Snapshot.roles compatibility view aligned
 * if a background snapshot refresh fails after a successful profile write.
 */
export function mergeProfileIntoRoles(roles: AgentRole[], profile: AgentProfile): AgentRole[] {
  const idx = roles.findIndex((r) => r.id === profile.id);
  if (idx !== -1) {
    const next = [...roles];
    next[idx] = {
      ...next[idx],
      name: profile.name,
      runtimeKind: profile.runtimeKind,
    };
    return next;
  }
  const commandMap: Record<AgentProfileRuntimeKind, string> = {
    codex: 'codex',
    acp: 'agy',
    'pi-rpc': 'pi',
  };
  return [
    ...roles,
    {
      id: profile.id,
      name: profile.name,
      runtimeKind: profile.runtimeKind,
      command: commandMap[profile.runtimeKind],
      args: [],
    },
  ];
}

/**
 * Detects duplicate BaseAgent runtimeKinds among selected members (e.g. after a remote
 * profile.upserted switched one selected member's BaseAgent to match another member).
 */
export function findDuplicateBaseAgents(
  members: AgentGroupMember[],
  roles: AgentRole[],
): AgentRuntimeKind[] {
  const seen = new Set<AgentRuntimeKind>();
  const duplicates = new Set<AgentRuntimeKind>();
  for (const m of members) {
    const rt = roles.find((r) => r.id === m.roleId)?.runtimeKind;
    if (!rt) continue;
    if (seen.has(rt)) duplicates.add(rt);
    else seen.add(rt);
  }
  return [...duplicates];
}

export function getTaskPinnedProfiles(task: Task | undefined): AgentProfile[] {
  if (!task || !Array.isArray(task.memberProfiles)) return [];
  return task.memberProfiles.filter(isAgentProfile);
}

export function getTaskPinnedProfile(
  task: Task | undefined,
  roleId: string | undefined,
): AgentProfile | undefined {
  if (!task || !roleId) return undefined;
  return getTaskPinnedProfiles(task).find((p) => p.id === roleId);
}

export interface TaskMemberResolutionContext {
  task?: Task;
  memberProfiles?: AgentProfile[];
  sessions?: AgentSession[];
  roles: AgentRole[];
}

function findPinnedInContext(
  roleId: string | undefined,
  ctx: TaskMemberResolutionContext,
): AgentProfile | undefined {
  if (!roleId) return undefined;
  if (ctx.memberProfiles && ctx.memberProfiles.length > 0) {
    const found = ctx.memberProfiles.find((p) => p.id === roleId);
    if (found) return found;
  }
  return getTaskPinnedProfile(ctx.task, roleId);
}

/**
 * Resolves the effective BaseAgent runtimeKind for a member inside a Task.
 * Priority: task.memberProfiles (pinned) > task AgentSession > global Snapshot.roles.
 */
export function resolveTaskMemberRuntimeKind(
  roleId: string | undefined,
  ctx: TaskMemberResolutionContext,
): AgentRuntimeKind | undefined {
  if (!roleId) return undefined;
  const pinned = findPinnedInContext(roleId, ctx);
  if (pinned) return pinned.runtimeKind;
  const session = ctx.sessions?.find((s) => s.roleId === roleId);
  if (session?.runtimeKind) return session.runtimeKind;
  return ctx.roles.find((r) => r.id === roleId)?.runtimeKind;
}

/**
 * Resolves the display name for a member inside a Task.
 * Priority: task.memberProfiles (pinned) > fallback / global roles (legacy compat).
 */
export function resolveTaskMemberName(
  roleId: string | undefined,
  fallbackName: string,
  ctx: TaskMemberResolutionContext & { preserveCustomFallback?: boolean },
): string {
  if (!roleId) return fallbackName;
  const pinned = findPinnedInContext(roleId, ctx);
  if (pinned) return pinned.name;
  if (ctx.preserveCustomFallback) {
    return resolveParticipantDisplayName(roleId, fallbackName, ctx.roles);
  }
  const session = ctx.sessions?.find((s) => s.roleId === roleId);
  return resolveRoleDisplayName(roleId, fallbackName || session?.roleName || roleId, ctx.roles);
}

/**
 * Matches local BaseAgent availability for a member, preferring exact runtimeKind match
 * when a task member is pinned to a different BaseAgent than the global profile's current default.
 */
export function resolveAvailabilityForMember(
  roleId: string | undefined,
  runtimeKind: AgentRuntimeKind | undefined,
  availability: AgentAvailability[],
): AgentAvailability | undefined {
  if (!roleId && !runtimeKind) return undefined;
  if (roleId) {
    const exact = availability.find((a) => a.roleId === roleId);
    if (exact && (!runtimeKind || exact.runtimeKind === runtimeKind)) {
      return exact;
    }
  }
  if (runtimeKind) {
    return availability.find((a) => a.runtimeKind === runtimeKind);
  }
  return undefined;
}
