import type {
  AgentAvailability,
  AgentGroup,
  AgentGroupMember,
  AgentProfile,
  AgentProfileRuntimeKind,
  AgentRole,
  AgentRoleModelsResponse,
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

export interface SanitizeMembersResult {
  members: AgentGroupMember[];
  changed: boolean;
  clearedMemberNames: string[];
}

/**
 * Strips stale model or reasoningEffort values that are no longer valid for a member's
 * current BaseAgent model catalog while preserving responsibility and other fields.
 * Only sanitizes once a matching catalog for the member's current runtimeKind is loaded.
 */
export function sanitizeMembersForCatalogs(
  members: AgentGroupMember[],
  roles: AgentRole[],
  modelsByKey: Record<string, AgentRoleModelsResponse> = {},
): SanitizeMembersResult {
  let changed = false;
  const clearedMemberNames: string[] = [];

  const nextMembers = members.map((member) => {
    if (!member.model && !member.reasoningEffort) return member;
    const role = roles.find((r) => r.id === member.roleId);
    if (!role) return member;
    const catalog = modelsByKey[getRoleModelCacheKey(member.roleId)];
    if (
      !catalog ||
      catalog.runtimeKind !== role.runtimeKind ||
      !catalog.supported ||
      catalog.models.length === 0
    ) {
      return member;
    }

    let nextModel = member.model;
    let nextEffort = member.reasoningEffort;
    let memberChanged = false;

    if (nextModel && !catalog.models.some((opt) => opt.id === nextModel)) {
      nextModel = undefined;
      nextEffort = undefined;
      memberChanged = true;
    } else if (nextEffort) {
      const targetModel =
        (nextModel ? catalog.models.find((opt) => opt.id === nextModel) : undefined) ??
        catalog.models.find((opt) => opt.id === catalog.defaultModelId) ??
        catalog.models.find((opt) => opt.isDefault) ??
        catalog.models[0];
      const supportedEfforts = targetModel?.supportedReasoningEfforts;
      if (
        Array.isArray(supportedEfforts) &&
        !supportedEfforts.some((eff) => eff.id === nextEffort)
      ) {
        nextEffort = undefined;
        memberChanged = true;
      }
    }

    if (!memberChanged) return member;
    changed = true;
    clearedMemberNames.push(role.name);
    const cleaned: AgentGroupMember = { roleId: member.roleId };
    if (nextModel) cleaned.model = nextModel;
    if (nextEffort) cleaned.reasoningEffort = nextEffort;
    if (member.responsibility) cleaned.responsibility = member.responsibility;
    return cleaned;
  });

  return { members: nextMembers, changed, clearedMemberNames };
}

export type ValidateGroupCopyResult =
  | {
      ok: true;
      members: AgentGroupMember[];
      clearedMemberNames: string[];
    }
  | {
      ok: false;
      error: string;
      missingRoleIds: string[];
      duplicateBaseAgents: AgentRuntimeKind[];
    };

/**
 * Validates an entire AgentGroup preset before copying into a New Task / Spawn form.
 * Never silently drops colliding or missing members: returns ok=false with an actionable
 * error message so the caller preserves existing form members and drafts.
 */
export function validateAgentGroupForCopy(
  group: AgentGroup,
  roles: AgentRole[],
  modelsByKey: Record<string, AgentRoleModelsResponse> = {},
): ValidateGroupCopyResult {
  if (group.members.length === 0) {
    return {
      ok: false,
      error: `无法复制协作组预设「${group.name}」：该预设暂无成员。已保留当前表单成员，请先在「管理预设」中修复该预设。`,
      missingRoleIds: [],
      duplicateBaseAgents: [],
    };
  }

  const missingRoleIds: string[] = [];
  const membersByRuntime = new Map<AgentRuntimeKind, string[]>();
  const seenRoleIds = new Set<string>();
  const duplicateRoleNames: string[] = [];

  for (const m of group.members) {
    const role = roles.find((r) => r.id === m.roleId);
    if (!role || role.runtimeKind === 'mock') {
      missingRoleIds.push(m.roleId);
      continue;
    }
    if (seenRoleIds.has(role.id)) {
      duplicateRoleNames.push(role.name);
    } else {
      seenRoleIds.add(role.id);
    }
    const list = membersByRuntime.get(role.runtimeKind) ?? [];
    list.push(role.name);
    membersByRuntime.set(role.runtimeKind, list);
  }

  const duplicateBaseAgents: AgentRuntimeKind[] = [];
  const collisionDetails: string[] = [];
  for (const [rt, names] of membersByRuntime.entries()) {
    if (names.length > 1) {
      duplicateBaseAgents.push(rt);
      collisionDetails.push(`${names.join('、')} 均为 ${getBaseAgentLabel(rt) || rt}`);
    }
  }

  if (missingRoleIds.length > 0 || duplicateBaseAgents.length > 0 || duplicateRoleNames.length > 0) {
    const reasons: string[] = [];
    if (missingRoleIds.length > 0) {
      reasons.push(`成员 ${missingRoleIds.join('、')} 已失联或不可用`);
    }
    if (collisionDetails.length > 0) {
      reasons.push(`存在重复基座（${collisionDetails.join('；')}，同一 Task 每种 BaseAgent 最多一位）`);
    }
    return {
      ok: false,
      error: `无法复制协作组预设「${group.name}」：${reasons.join('；')}。已保留当前表单成员，请先在「管理预设」中修复该预设。`,
      missingRoleIds,
      duplicateBaseAgents,
    };
  }

  const copied: AgentGroupMember[] = group.members.map((m) => ({
    roleId: m.roleId,
    ...(m.model ? { model: m.model } : {}),
    ...(m.reasoningEffort ? { reasoningEffort: m.reasoningEffort } : {}),
    ...(m.responsibility ? { responsibility: m.responsibility } : {}),
  }));
  const sanitized = sanitizeMembersForCatalogs(copied, roles, modelsByKey);
  return {
    ok: true,
    members: sanitized.members,
    clearedMemberNames: sanitized.clearedMemberNames,
  };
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
