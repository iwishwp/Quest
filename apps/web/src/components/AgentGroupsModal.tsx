import type {
  AgentAvailability,
  AgentGroup,
  AgentGroupMember,
  AgentRole,
  AgentRoleModelsResponse,
} from '@quest/protocol';
import { Plus, Trash2, Users, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { pickDefaultNewMembers } from '../utils/agentDisplay';
import {
  findDuplicateBaseAgents,
  sanitizeMembersForCatalogs,
} from '../utils/agentProfiles';
import { MemberListEditor } from './MemberListEditor';

interface AgentGroupsModalProps {
  roles: AgentRole[];
  agentAvailability: AgentAvailability[];
  recheckingAvailability?: boolean;
  onRecheckAvailability?: () => Promise<void>;
  groups: AgentGroup[];
  modelsByRole: Record<string, AgentRoleModelsResponse>;
  loadingModelsByRole: Record<string, boolean>;
  modelErrorByRole: Record<string, string>;
  onLoadRoleModels: (roleId: string, refresh?: boolean) => Promise<void>;
  onCreateGroup: (input: {
    name: string;
    description?: string;
    members: AgentGroupMember[];
  }) => Promise<AgentGroup>;
  onUpdateGroup: (
    groupId: string,
    input: { name?: string; description?: string; members?: AgentGroupMember[] },
  ) => Promise<AgentGroup>;
  onDeleteGroup: (groupId: string) => Promise<void>;
  onClose: () => void;
}

export function AgentGroupsModal({
  roles,
  agentAvailability,
  recheckingAvailability = false,
  onRecheckAvailability,
  groups,
  modelsByRole,
  loadingModelsByRole,
  modelErrorByRole,
  onLoadRoleModels,
  onCreateGroup,
  onUpdateGroup,
  onDeleteGroup,
  onClose,
}: AgentGroupsModalProps) {
  const availabilityByRole = Object.fromEntries(agentAvailability.map((a) => [a.roleId, a]));
  const pickInitial = () => {
    const picked = pickDefaultNewMembers(roles, agentAvailability);
    if (picked.length > 0) return [{ ...picked[0], responsibility: '开发' }];
    return roles[0] ? [{ roleId: roles[0].id, responsibility: '开发' }] : [];
  };
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [members, setMembers] = useState<AgentGroupMember[]>(pickInitial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [remoteUpdatedGroup, setRemoteUpdatedGroup] = useState<AgentGroup | null>(null);
  const loadedGroupRef = useRef<AgentGroup | null>(null);
  const memberRuntimeRef = useRef<Record<string, AgentRole['runtimeKind']>>({});

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  // Clear stale model/effort when a member's global BaseAgent switches while editor is open
  useEffect(() => {
    const prevRuntimes = memberRuntimeRef.current;
    const nextRuntimes: Record<string, AgentRole['runtimeKind']> = {};
    const changedRoleIds: string[] = [];
    for (const m of members) {
      const role = roles.find((r) => r.id === m.roleId);
      if (!role) continue;
      nextRuntimes[m.roleId] = role.runtimeKind;
      if (prevRuntimes[m.roleId] && prevRuntimes[m.roleId] !== role.runtimeKind) {
        changedRoleIds.push(m.roleId);
      }
    }
    memberRuntimeRef.current = nextRuntimes;
    if (changedRoleIds.length > 0) {
      const changedSet = new Set(changedRoleIds);
      setMembers((prev) =>
        prev.map((m) => {
          if (!changedSet.has(m.roleId)) return m;
          const next = { ...m };
          delete next.model;
          delete next.reasoningEffort;
          return next;
        }),
      );
      const changedNames = changedRoleIds
        .map((id) => roles.find((r) => r.id === id)?.name ?? id)
        .join('、');
      setSyncNotice(
        `智能体「${changedNames}」默认基座已在外部变更，已清除原模型与思考档位并保留原分工。`,
      );
      for (const id of changedRoleIds) {
        void onLoadRoleModels(id, true);
      }
    }
  }, [members, roles, onLoadRoleModels]);

  // Sync live agent_group.upserted / agent_group.deleted updates without clobbering local drafts
  useEffect(() => {
    if (!editingId) return;
    const remote = groups.find((g) => g.id === editingId);
    const loaded = loadedGroupRef.current;
    if (!remote) {
      setEditingId(null);
      loadedGroupRef.current = null;
      setRemoteUpdatedGroup(null);
      setError('该协作组预设已在其他入口被删除，你的草稿已保留，可重新创建为新预设。');
      return;
    }
    if (!loaded || remote.updatedAt === loaded.updatedAt) return;

    const isDirty =
      name !== loaded.name ||
      description !== (loaded.description ?? '') ||
      JSON.stringify(members) !== JSON.stringify(loaded.members);

    if (!isDirty) {
      loadedGroupRef.current = remote;
      setName(remote.name);
      setDescription(remote.description ?? '');
      setMembers(remote.members.map((m) => ({ ...m })));
      setRemoteUpdatedGroup(null);
      setSyncNotice(`已同步协作组预设「${remote.name}」的最新变更。`);
    } else {
      setRemoteUpdatedGroup(remote);
    }
  }, [groups, editingId, name, description, members]);

  const startCreate = () => {
    setEditingId(null);
    loadedGroupRef.current = null;
    memberRuntimeRef.current = {};
    setName('');
    setDescription('');
    setMembers(pickInitial());
    setError('');
    setSyncNotice(null);
    setRemoteUpdatedGroup(null);
  };

  const startEdit = (group: AgentGroup) => {
    setEditingId(group.id);
    loadedGroupRef.current = group;
    memberRuntimeRef.current = {};
    setName(group.name);
    setDescription(group.description ?? '');
    setMembers(group.members.map((m) => ({ ...m })));
    setError('');
    setSyncNotice(null);
    setRemoteUpdatedGroup(null);
  };

  const hasDuplicateBaseAgents = findDuplicateBaseAgents(members, roles).length > 0;
  const hasMissingMembers = members.some((m) => !roles.some((r) => r.id === m.roleId));

  const handleSave = async () => {
    if (!name.trim() || members.length === 0 || hasDuplicateBaseAgents || hasMissingMembers) {
      setError(
        hasDuplicateBaseAgents
          ? '同一 Task 每种 BaseAgent 最多一位，请先移除重复基座的成员'
          : hasMissingMembers
            ? '预设包含已失联或停用的成员，请先移除后再保存'
            : '请填写预设名称并至少保留一位成员',
      );
      return;
    }
    const sanitized = sanitizeMembersForCatalogs(members, roles, modelsByRole);
    const membersToSave = sanitized.members;
    if (sanitized.changed) {
      setMembers(membersToSave);
    }
    setSaving(true);
    setError('');
    setSyncNotice(null);
    try {
      if (editingId) {
        const updated = await onUpdateGroup(editingId, {
          name: name.trim(),
          description: description.trim(),
          members: membersToSave,
        });
        loadedGroupRef.current = updated;
        setRemoteUpdatedGroup(null);
      } else {
        const created = await onCreateGroup({
          name: name.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
          members: membersToSave,
        });
        loadedGroupRef.current = created;
        setEditingId(created.id);
        setRemoteUpdatedGroup(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (groupId: string) => {
    setSaving(true);
    setError('');
    try {
      await onDeleteGroup(groupId);
      if (editingId === groupId) {
        startCreate();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-content-primary/25 flex items-center justify-center p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-3xl max-h-[88vh] bg-surface-card border border-divider rounded-card shadow-lg flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-divider flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Users className="w-4 h-4 text-content-secondary shrink-0" />
            <h3 className="text-base font-medium text-content-primary truncate">协作组预设 (AgentGroup)</h3>
          </div>
          <button
            type="button"
            aria-label="关闭协作组预设"
            onClick={onClose}
            className="p-1 rounded-btn text-content-secondary hover:text-content-primary"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-2 bg-surface-subtle/60 border-b border-divider text-[11px] text-content-secondary">
          新建 Task 时可复制预设成员、模型、思考档位与默认分工；修改或删除预设不会影响已创建的 Task，也不复用会话历史。
        </div>

        <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
          {/* Left: Existing presets */}
          <div className="w-full md:w-[240px] shrink-0 border-b md:border-b-0 md:border-r border-divider p-3 flex flex-col gap-2 overflow-y-auto bg-surface-panel/50">
            <button
              type="button"
              onClick={startCreate}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-btn border border-divider bg-surface-bg px-2.5 py-1.5 text-xs font-medium text-content-primary hover:bg-surface-subtle"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>新建预设</span>
            </button>

            {groups.length === 0 ? (
              <div className="text-xs text-content-tertiary py-4 text-center">暂无预设</div>
            ) : (
              groups.map((g) => {
                const active = editingId === g.id;
                return (
                  <div
                    key={g.id}
                    className={`rounded-btn border px-2.5 py-2 flex items-start justify-between gap-1.5 transition-colors ${
                      active
                        ? 'bg-brand-subtle border-divider text-content-primary'
                        : 'bg-surface-bg border-divider/70 text-content-secondary hover:text-content-primary'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => startEdit(g)}
                      className="flex-1 min-w-0 text-left flex flex-col gap-0.5"
                    >
                      <span className="text-xs font-medium text-content-primary truncate">
                        {g.name}
                      </span>
                      <span className="text-[11px] text-content-tertiary truncate">
                        {g.members.length} 位成员
                        {g.description ? ` · ${g.description}` : ''}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`删除预设 ${g.name}`}
                      disabled={saving}
                      onClick={() => void handleDelete(g.id)}
                      className="p-1 rounded-btn text-content-tertiary hover:text-danger shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })
            )}
          </div>

          {/* Right: Preset editor */}
          <div className="flex-1 min-w-0 p-4 overflow-y-auto flex flex-col gap-3">
            <div className="text-xs font-medium text-content-primary">
              {editingId ? '编辑预设' : '创建新预设'}
            </div>

            {error ? (
              <div
                role="alert"
                className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-danger"
              >
                {error}
              </div>
            ) : null}

            {remoteUpdatedGroup ? (
              <div
                role="alert"
                className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-content-secondary flex items-center justify-between gap-2 flex-wrap"
              >
                <span className="min-w-0">
                  协作组预设「{remoteUpdatedGroup.name}」已在其他入口更新，已保留你的本地草稿。
                </span>
                <button
                  type="button"
                  onClick={() => startEdit(remoteUpdatedGroup)}
                  className="text-[11px] text-content-primary underline shrink-0"
                >
                  加载最新预设
                </button>
              </div>
            ) : null}

            {syncNotice ? (
              <div
                role="status"
                className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-content-secondary"
              >
                {syncNotice}
              </div>
            ) : null}

            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">预设名称</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：个人项目双人组 / 公司代码审查组"
                className="border border-divider rounded-md px-3 py-1.5 text-sm bg-surface-bg text-content-primary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">适用场景说明（可选）</label>
              <input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="例如：Codex 开发，Antigravity 负责审查"
                className="border border-divider rounded-md px-3 py-1.5 text-xs bg-surface-bg text-content-primary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
              />
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">预设成员与默认分工</label>
              <MemberListEditor
                roles={roles}
                members={members}
                onChange={setMembers}
                modelsByRole={modelsByRole}
                loadingModelsByRole={loadingModelsByRole}
                modelErrorByRole={modelErrorByRole}
                onLoadRoleModels={onLoadRoleModels}
                availabilityByRole={availabilityByRole}
                recheckingAvailability={recheckingAvailability}
                onRecheckAvailability={onRecheckAvailability}
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-divider">
              <button
                type="button"
                onClick={onClose}
                className="border border-divider rounded-btn px-3.5 py-1.5 text-xs text-content-secondary hover:text-content-primary"
              >
                关闭
              </button>
              <button
                type="button"
                disabled={
                  saving ||
                  !name.trim() ||
                  members.length === 0 ||
                  hasDuplicateBaseAgents ||
                  hasMissingMembers
                }
                onClick={() => void handleSave()}
                className="bg-content-primary text-surface-bg rounded-btn px-4 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-40"
              >
                {editingId ? '保存修改' : '创建预设'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
