import type {
  AgentGroup,
  AgentGroupMember,
  AgentRole,
  AgentRoleModelsResponse,
} from '@quest/protocol';
import { Copy, Plus, Trash2, Users } from 'lucide-react';
import { useEffect } from 'react';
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
  agentGroups?: AgentGroup[];
  onOpenManageGroups?: () => void;
  minMembers?: number;
}

export function MemberListEditor({
  roles,
  members,
  onChange,
  modelsByRole,
  loadingModelsByRole,
  modelErrorByRole,
  onLoadRoleModels,
  agentGroups,
  onOpenManageGroups,
  minMembers = 1,
}: MemberListEditorProps) {
  useEffect(() => {
    for (const member of members) {
      if (member.roleId) {
        void onLoadRoleModels(member.roleId);
      }
    }
  }, [members, onLoadRoleModels]);

  const usedRoleIds = new Set(members.map((m) => m.roleId));
  const usedBaseAgents = new Set(
    members
      .map((m) => roles.find((r) => r.id === m.roleId)?.runtimeKind)
      .filter((k): k is AgentRole['runtimeKind'] => Boolean(k)),
  );
  const availableRoles = roles.filter(
    (r) => !usedRoleIds.has(r.id) && !usedBaseAgents.has(r.runtimeKind),
  );

  const handleCopyGroup = (group: AgentGroup) => {
    const copied: AgentGroupMember[] = [];
    const seenBase = new Set<string>();
    for (const m of group.members) {
      const role = roles.find((r) => r.id === m.roleId);
      if (!role || seenBase.has(role.runtimeKind)) continue;
      seenBase.add(role.runtimeKind);
      copied.push({
        roleId: m.roleId,
        ...(m.model ? { model: m.model } : {}),
        ...(m.reasoningEffort ? { reasoningEffort: m.reasoningEffort } : {}),
        ...(m.responsibility ? { responsibility: m.responsibility } : {}),
      });
    }
    if (copied.length > 0) {
      onChange(copied);
    }
  };

  const handleAddRole = (role: AgentRole) => {
    onChange([...members, { roleId: role.id }]);
  };

  const handleUpdateMember = (index: number, patch: Partial<AgentGroupMember>) => {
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
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        {members.map((member, index) => {
          const role = roles.find((r) => r.id === member.roleId);
          return (
            <div
              key={member.roleId}
              className="rounded-md border border-divider bg-surface-bg p-2.5 flex flex-col gap-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <AgentIcon roleId={member.roleId} runtimeKind={role?.runtimeKind} />
                  <span className="text-xs font-medium text-content-primary truncate">
                    {role?.name ?? member.roleId}
                  </span>
                  {role ? (
                    <span className="px-1.5 py-0.5 rounded-md text-[10px] font-mono bg-surface-subtle text-content-tertiary border border-divider shrink-0">
                      {role.runtimeKind}
                    </span>
                  ) : null}
                </div>
                {members.length > minMembers ? (
                  <button
                    type="button"
                    aria-label={`移除成员 ${role?.name ?? member.roleId}`}
                    onClick={() => handleRemoveMember(index)}
                    className="p-1 rounded-btn text-content-tertiary hover:text-danger hover:bg-surface-subtle"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                ) : null}
              </div>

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

              <ModelConfigControls
                variant="field"
                placement="bottom"
                modelAriaLabel={`${role?.name ?? member.roleId} 模型`}
                effortAriaLabel={`${role?.name ?? member.roleId} 思考档位`}
                catalog={modelsByRole[member.roleId]}
                loading={loadingModelsByRole[member.roleId]}
                error={modelErrorByRole[member.roleId]}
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
            </div>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5">
        {availableRoles.length > 0 ? (
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] text-content-tertiary">添加 BaseAgent：</span>
            {availableRoles.map((role) => (
              <button
                key={role.id}
                type="button"
                onClick={() => handleAddRole(role)}
                className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2 py-1 text-xs text-content-secondary hover:text-content-primary hover:bg-surface-subtle transition-colors"
              >
                <Plus className="w-3 h-3" />
                <AgentIcon roleId={role.id} runtimeKind={role.runtimeKind} />
                <span>{role.name}</span>
              </button>
            ))}
          </div>
        ) : (
          <span className="text-[11px] text-content-tertiary">
            已添加全部可用 BaseAgent（同一 Task 每种 BaseAgent 最多一位）
          </span>
        )}
      </div>
    </div>
  );
}
