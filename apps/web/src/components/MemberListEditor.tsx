import type {
  AgentAvailability,
  AgentGroup,
  AgentGroupMember,
  AgentRole,
  AgentRoleModelsResponse,
} from '@quest/protocol';
import { Copy, Plus, RefreshCw, Trash2, Users } from 'lucide-react';
import { useEffect, useState } from 'react';
import { getAvailabilityMeta } from '../utils/agentDisplay';
import {
  findDuplicateBaseAgents,
  getBaseAgentLabel,
  getDistinctBaseAgentLabel,
  getRoleModelCacheKey,
  resolveAvailabilityForMember,
  sanitizeMembersForCatalogs,
  validateAgentGroupForCopy,
} from '../utils/agentProfiles';
import { AgentIcon } from './AgentIcon';
import { ModelConfigControls } from './ModelConfigControls';

const RESPONSIBILITY_PRESETS = ['开发', '审查', '方案', '测试'];

interface MemberListEditorProps {
  roles: AgentRole[];
  members: AgentGroupMember[];
  onChange: (next: AgentGroupMember[]) => void;
  modelsByRole: Record<string, AgentRoleModelsResponse>;
  loadingModelsByRole: Record<string, boolean>;
  modelErrorByRole: Record<string, string>;
  onLoadRoleModels: (roleId: string, refresh?: boolean) => Promise<void>;
  availabilityByRole?: Record<string, AgentAvailability>;
  recheckingAvailability?: boolean;
  onRecheckAvailability?: () => Promise<void>;
  agentGroups?: AgentGroup[];
  onOpenManageGroups?: () => void;
  onOpenManageProfiles?: () => void;
  minMembers?: number;
  emptyHint?: string;
}

export function MemberListEditor({
  roles,
  members,
  onChange,
  modelsByRole,
  loadingModelsByRole,
  modelErrorByRole,
  onLoadRoleModels,
  availabilityByRole,
  recheckingAvailability = false,
  onRecheckAvailability,
  agentGroups,
  onOpenManageGroups,
  onOpenManageProfiles,
  minMembers = 1,
  emptyHint = '当前未选择 Agent 成员（可从下方添加 BaseAgent，或先创建纯记录任务待环境就绪后再添加成员）。',
}: MemberListEditorProps) {
  const availabilityList = Object.values(availabilityByRole ?? {});
  const [groupCopyError, setGroupCopyError] = useState<string | null>(null);
  const [staleModelNotice, setStaleModelNotice] = useState<string | null>(null);

  useEffect(() => {
    for (const member of members) {
      if (member.roleId && roles.some((r) => r.id === member.roleId)) {
        void onLoadRoleModels(member.roleId);
      }
    }
  }, [members, roles, onLoadRoleModels]);

  // Strip stale model/effort once a matching catalog for the member's current runtimeKind loads
  useEffect(() => {
    const sanitized = sanitizeMembersForCatalogs(members, roles, modelsByRole);
    if (sanitized.changed) {
      setStaleModelNotice(
        `成员「${sanitized.clearedMemberNames.join('、')}」的原模型或思考档位与当前基座不兼容，已自动清除并保留原分工。`,
      );
      onChange(sanitized.members);
    }
  }, [members, roles, modelsByRole, onChange]);

  const usedRoleIds = new Set(members.map((m) => m.roleId));
  const usedBaseAgents = new Set(
    members
      .map((m) => roles.find((r) => r.id === m.roleId)?.runtimeKind)
      .filter((k): k is AgentRole['runtimeKind'] => Boolean(k)),
  );
  const duplicateBaseAgents = findDuplicateBaseAgents(members, roles);
  const availableRoles = roles.filter(
    (r) => !usedRoleIds.has(r.id) && !usedBaseAgents.has(r.runtimeKind),
  );

  const handleCopyGroup = (group: AgentGroup) => {
    const res = validateAgentGroupForCopy(group, roles, modelsByRole);
    if (!res.ok) {
      setGroupCopyError(res.error);
      return;
    }
    setGroupCopyError(null);
    if (res.clearedMemberNames.length > 0) {
      setStaleModelNotice(
        `预设「${group.name}」中成员「${res.clearedMemberNames.join('、')}」的原模型或思考档位与当前基座不兼容，已自动清除并保留原分工。`,
      );
    } else {
      setStaleModelNotice(null);
    }
    onChange(res.members);
  };

  const handleAddRole = (role: AgentRole) => {
    setGroupCopyError(null);
    onChange([...members, { roleId: role.id }]);
  };

  const handleUpdateMember = (index: number, patch: Partial<AgentGroupMember>) => {
    setGroupCopyError(null);
    onChange(
      members.map((m, idx) => {
        if (idx !== index) return m;
        const next: AgentGroupMember = { ...m, ...patch };
        if (!next.model) delete next.model;
        if (!next.reasoningEffort) delete next.reasoningEffort;
        if (!next.responsibility) delete next.responsibility;
        return next;
      }),
    );
  };

  const handleRemoveMember = (index: number) => {
    if (members.length <= minMembers) return;
    setGroupCopyError(null);
    onChange(members.filter((_, idx) => idx !== index));
  };

  return (
    <div className="flex flex-col gap-2.5">
      {agentGroups && (agentGroups.length > 0 || onOpenManageGroups) ? (
        <div className="flex flex-col gap-1.5 rounded-md border border-divider bg-surface-subtle/60 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-content-secondary">
              <Users className="w-3.5 h-3.5" />
              <span>从协作组预设复制（修改仅作用于本任务）</span>
            </span>
            {onOpenManageGroups || onOpenManageProfiles ? (
              <div className="flex items-center gap-2.5 shrink-0">
                {onOpenManageProfiles ? (
                  <button
                    type="button"
                    onClick={onOpenManageProfiles}
                    className="text-[11px] text-content-secondary hover:text-content-primary underline shrink-0"
                  >
                    管理智能体
                  </button>
                ) : null}
                {onOpenManageGroups ? (
                  <button
                    type="button"
                    onClick={onOpenManageGroups}
                    className="text-[11px] text-content-secondary hover:text-content-primary underline shrink-0"
                  >
                    管理预设
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          {agentGroups.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {agentGroups.map((group) => (
                <button
                  key={group.id}
                  type="button"
                  onClick={() => handleCopyGroup(group)}
                  className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2 py-1 text-xs text-content-secondary hover:text-content-primary hover:bg-surface-subtle transition-colors"
                  title={group.description || `复制预设：${group.name}`}
                >
                  <Copy className="w-3 h-3 shrink-0" />
                  <span className="truncate max-w-[180px]">{group.name}</span>
                  <span className="text-[10px] font-mono text-content-tertiary">
                    ({group.members.length})
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <div className="text-[11px] text-content-tertiary">暂无协作组预设，可点击右侧创建</div>
          )}
          {groupCopyError ? (
            <div
              role="alert"
              className="rounded-md border border-divider bg-danger-light px-2.5 py-2 text-xs text-danger flex items-center justify-between gap-2 flex-wrap"
            >
              <span className="min-w-0">{groupCopyError}</span>
              {onOpenManageGroups ? (
                <button
                  type="button"
                  onClick={onOpenManageGroups}
                  className="rounded-btn border border-divider bg-surface-bg px-2 py-0.5 text-[11px] text-content-primary hover:bg-surface-subtle shrink-0"
                >
                  修复预设
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        {staleModelNotice ? (
          <div
            role="status"
            className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-content-secondary"
          >
            {staleModelNotice}
          </div>
        ) : null}
        {duplicateBaseAgents.length > 0 ? (
          <div
            role="alert"
            className="rounded-md border border-divider bg-danger-light px-3 py-2 text-xs text-danger"
          >
            同一 Task 每种 BaseAgent 最多一位：当前所选成员包含重复基座（
            {duplicateBaseAgents.map((rt) => getBaseAgentLabel(rt) || rt).join('、')}
            ），请调整成员后再继续。
          </div>
        ) : null}
        {members.length === 0 ? (
          <div className="rounded-md border border-divider bg-surface-subtle/60 px-3 py-2 text-xs text-content-secondary">
            {emptyHint}
          </div>
        ) : null}
        {members.map((member, index) => {
          const role = roles.find((r) => r.id === member.roleId);
          const isLegacyDisabled = !role;
          const avail = resolveAvailabilityForMember(
            member.roleId,
            role?.runtimeKind,
            availabilityList,
          );
          const availMeta = avail ? getAvailabilityMeta(avail.status) : null;
          const baseBadge = role ? getDistinctBaseAgentLabel(role.name, role.runtimeKind) : undefined;
          return (
            <div
              key={member.roleId}
              className="rounded-md border border-divider bg-surface-bg p-2.5 flex flex-col gap-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                  <AgentIcon roleId={member.roleId} runtimeKind={role?.runtimeKind} />
                  <span className="text-xs font-medium text-content-primary truncate">
                    {role?.name ?? (member.roleId === 'role-demo-bot' ? 'Demo Bot' : member.roleId)}
                  </span>
                  {baseBadge ? (
                    <span
                      className="px-1.5 py-0.5 rounded-md text-[10px] font-mono bg-surface-subtle text-content-secondary border border-divider shrink-0"
                      title={`默认 BaseAgent：${baseBadge}`}
                    >
                      {baseBadge}
                    </span>
                  ) : null}
                  {isLegacyDisabled ? (
                    <span className="px-1.5 py-0.5 rounded-md text-[10px] bg-danger-light text-danger border border-divider shrink-0">
                      已停用（旧 Mock）
                    </span>
                  ) : availMeta ? (
                    <span
                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] bg-surface-subtle border border-divider shrink-0 ${availMeta.textClass}`}
                      title={avail?.detail}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${availMeta.dotClass}`} />
                      <span>{availMeta.label}</span>
                    </span>
                  ) : null}
                </div>
                {members.length > minMembers || isLegacyDisabled ? (
                  <button
                    type="button"
                    aria-label={`移除成员 ${role?.name ?? member.roleId}`}
                    onClick={() => handleRemoveMember(index)}
                    className="p-1 rounded-btn text-content-tertiary hover:text-danger hover:bg-surface-subtle shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                ) : null}
              </div>

              {isLegacyDisabled ? (
                <div role="alert" className="text-[11px] text-danger">
                  正式环境不再提供 Demo Bot / Mock，请移除该旧成员并改选真实 BaseAgent。
                </div>
              ) : avail && avail.status !== 'available' ? (
                <div className="text-[11px] text-content-secondary">{avail.detail}</div>
              ) : null}

              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-[11px] text-content-secondary">分工</label>
                  <div className="flex items-center gap-1 flex-wrap">
                    {RESPONSIBILITY_PRESETS.map((preset) => {
                      const active = member.responsibility === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          onClick={() =>
                            handleUpdateMember(index, {
                              responsibility: active ? '' : preset,
                            })
                          }
                          className={`px-1.5 py-0.5 rounded-md text-[10px] border transition-colors ${
                            active
                              ? 'bg-brand-subtle border-divider text-content-primary font-medium'
                              : 'bg-surface-subtle/60 border-divider text-content-tertiary hover:text-content-primary'
                          }`}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <input
                  value={member.responsibility ?? ''}
                  onChange={(e) => handleUpdateMember(index, { responsibility: e.target.value })}
                  placeholder="可选：默认分工（如 开发、审查、方案）"
                  className="border border-divider rounded-md px-2.5 py-1 text-xs bg-surface-card text-content-primary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
                />
              </div>

              {!isLegacyDisabled ? (
                <ModelConfigControls
                  variant="field"
                  placement="bottom"
                  modelAriaLabel={`${role?.name ?? member.roleId} 模型`}
                  effortAriaLabel={`${role?.name ?? member.roleId} 思考档位`}
                  catalog={modelsByRole[getRoleModelCacheKey(member.roleId)]}
                  loading={loadingModelsByRole[getRoleModelCacheKey(member.roleId)]}
                  error={modelErrorByRole[getRoleModelCacheKey(member.roleId)]}
                  modelValue={member.model ?? ''}
                  effortValue={member.reasoningEffort ?? ''}
                  onModelChange={(nextModel, resetEffort) =>
                    handleUpdateMember(index, {
                      model: nextModel,
                      ...(resetEffort ? { reasoningEffort: '' } : {}),
                    })
                  }
                  onEffortChange={(nextEffort) =>
                    handleUpdateMember(index, { reasoningEffort: nextEffort })
                  }
                  onRetry={() => void onLoadRoleModels(member.roleId, true)}
                />
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
        {availableRoles.length > 0 ? (
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] text-content-tertiary">添加智能体：</span>
            {availableRoles.map((role) => {
              const avail = resolveAvailabilityForMember(
                role.id,
                role.runtimeKind,
                availabilityList,
              );
              const meta = avail ? getAvailabilityMeta(avail.status) : null;
              const baseBadge = getDistinctBaseAgentLabel(role.name, role.runtimeKind);
              return (
                <button
                  key={role.id}
                  type="button"
                  onClick={() => handleAddRole(role)}
                  title={
                    avail?.detail ||
                    `${role.name}（基座：${getBaseAgentLabel(role.runtimeKind) || role.runtimeKind}）`
                  }
                  className="inline-flex items-center gap-1.5 rounded-btn border border-divider bg-surface-bg px-2 py-1 text-xs text-content-secondary hover:text-content-primary hover:bg-surface-subtle transition-colors"
                >
                  <Plus className="w-3 h-3 shrink-0" />
                  <AgentIcon roleId={role.id} runtimeKind={role.runtimeKind} />
                  <span>{role.name}</span>
                  {baseBadge ? (
                    <span className="text-[10px] font-mono text-content-tertiary">
                      {baseBadge}
                    </span>
                  ) : null}
                  {meta ? (
                    <span className={`inline-flex items-center gap-1 text-[10px] ${meta.textClass}`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
                      <span>{meta.label}</span>
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : (
          <span className="text-[11px] text-content-tertiary">
            已无可添加成员（同一 Task 每种 BaseAgent 最多一位）
          </span>
        )}
        {onRecheckAvailability ? (
          <button
            type="button"
            disabled={recheckingAvailability}
            onClick={() => void onRecheckAvailability()}
            className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2 py-1 text-[11px] text-content-secondary hover:text-content-primary hover:bg-surface-subtle disabled:opacity-40 shrink-0"
          >
            <RefreshCw className={`w-3 h-3 ${recheckingAvailability ? 'animate-spin' : ''}`} />
            <span>{recheckingAvailability ? '检测中…' : '重新检测'}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
