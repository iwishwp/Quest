import type { AgentAvailability } from '@quest/protocol';
import { AlertTriangle, Bot, Plus, RefreshCw, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { getAvailabilityMeta } from '../utils/agentDisplay';
import {
  BASE_AGENT_OPTIONS,
  classifyProfileError,
  getBaseAgentLabel,
  resolveAvailabilityForMember,
  type AgentProfile,
  type AgentProfileRuntimeKind,
  type ProfileApiError,
} from '../utils/agentProfiles';
import { AgentBotBindingSection } from './AgentBotBindingSection';
import { AgentIcon } from './AgentIcon';

interface ProfileDraft {
  name: string;
  runtimeKind: AgentProfileRuntimeKind;
  baseRevision?: number;
}

interface AgentProfilesModalProps {
  profiles: AgentProfile[];
  loading: boolean;
  loadError: ProfileApiError | null;
  agentAvailability: AgentAvailability[];
  onReload: () => Promise<AgentProfile[]>;
  onCreateProfile: (input: {
    name: string;
    runtimeKind: AgentProfileRuntimeKind;
  }) => Promise<AgentProfile>;
  onUpdateProfile: (input: {
    id: string;
    name: string;
    runtimeKind: AgentProfileRuntimeKind;
    expectedRevision: number;
  }) => Promise<AgentProfile>;
  onClose: () => void;
}

const NEW_DRAFT_KEY = '__new__';

function pickDefaultRuntimeKind(availability: AgentAvailability[]): AgentProfileRuntimeKind {
  const ready = BASE_AGENT_OPTIONS.find(
    (opt) => availability.find((a) => a.runtimeKind === opt.runtimeKind)?.status === 'available',
  );
  if (ready) return ready.runtimeKind;
  return 'codex';
}

export function AgentProfilesModal({
  profiles,
  loading,
  loadError,
  agentAvailability,
  onReload,
  onCreateProfile,
  onUpdateProfile,
  onClose,
}: AgentProfilesModalProps) {
  const [selectedId, setSelectedId] = useState<string | null>(() => profiles[0]?.id ?? null);
  const [draftsByKey, setDraftsByKey] = useState<Record<string, ProfileDraft>>({});
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState<ProfileApiError | null>(null);
  const [successNotice, setSuccessNotice] = useState<string | null>(null);
  const [conflictRefreshedNotice, setConflictRefreshedNotice] = useState<string | null>(null);

  const isUnsupported = loadError?.kind === 'unsupported';

  // Auto-select first profile after initial load if nothing is selected and user hasn't started a new draft
  useEffect(() => {
    if (selectedId && !profiles.some((p) => p.id === selectedId)) {
      setSelectedId(profiles[0]?.id ?? null);
    } else if (selectedId === null && profiles.length > 0 && !(NEW_DRAFT_KEY in draftsByKey)) {
      setSelectedId(profiles[0].id);
    }
  }, [profiles, selectedId, draftsByKey]);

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

  const editingProfile = selectedId ? profiles.find((p) => p.id === selectedId) ?? null : null;
  const activeKey = editingProfile ? editingProfile.id : NEW_DRAFT_KEY;
  const defaultDraft: ProfileDraft = editingProfile
    ? {
        name: editingProfile.name,
        runtimeKind: editingProfile.runtimeKind,
        baseRevision: editingProfile.revision,
      }
    : { name: '', runtimeKind: pickDefaultRuntimeKind(agentAvailability) };
  const storedDraft = draftsByKey[activeKey];
  const currentDraft = storedDraft ?? defaultDraft;
  const draftBaseRevision = editingProfile
    ? (storedDraft?.baseRevision ?? editingProfile.revision)
    : undefined;
  const hasRemoteRevisionAdvance = Boolean(
    editingProfile &&
      storedDraft &&
      typeof storedDraft.baseRevision === 'number' &&
      storedDraft.baseRevision !== editingProfile.revision,
  );

  const updateCurrentDraft = (patch: Partial<ProfileDraft>) => {
    setDraftsByKey((prev) => ({
      ...prev,
      [activeKey]: {
        ...(prev[activeKey] ?? defaultDraft),
        ...patch,
      },
    }));
    setSuccessNotice(null);
  };

  const clearDraftForKey = (key: string) => {
    setDraftsByKey((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleSelectProfile = (profileId: string) => {
    setSelectedId(profileId);
    setSubmitError(null);
    setSuccessNotice(null);
    setConflictRefreshedNotice(null);
  };

  const handleStartCreate = () => {
    setSelectedId(null);
    setDraftsByKey((prev) =>
      NEW_DRAFT_KEY in prev
        ? prev
        : {
            ...prev,
            [NEW_DRAFT_KEY]: {
              name: '',
              runtimeKind: pickDefaultRuntimeKind(agentAvailability),
            },
          },
    );
    setSubmitError(null);
    setSuccessNotice(null);
    setConflictRefreshedNotice(null);
  };

  const handleRefresh = async (fromConflict = false) => {
    setSuccessNotice(null);
    setConflictRefreshedNotice(null);
    try {
      const latestList = await onReload();
      if (fromConflict && editingProfile) {
        const refreshed = latestList.find((p) => p.id === editingProfile.id);
        setSubmitError(null);
        if (refreshed) {
          setDraftsByKey((prev) => {
            const existing = prev[editingProfile.id];
            if (!existing) return prev;
            return {
              ...prev,
              [editingProfile.id]: {
                ...existing,
                baseRevision: refreshed.revision,
              },
            };
          });
          setConflictRefreshedNotice(
            `已同步服务端最新配置（v${refreshed.revision}：${refreshed.name} · ${getBaseAgentLabel(refreshed.runtimeKind)}）。你的修改草稿已保留，可直接重新保存或放弃草稿。`,
          );
        }
      }
    } catch {
      // Load error is surfaced through loadError prop
    }
  };

  const trimmedName = currentDraft.name.trim();
  const hasChanges = editingProfile
    ? trimmedName !== editingProfile.name ||
      currentDraft.runtimeKind !== editingProfile.runtimeKind
    : trimmedName.length > 0;
  const runtimeChanged = Boolean(
    editingProfile && currentDraft.runtimeKind !== editingProfile.runtimeKind,
  );
  const nameChanged = Boolean(editingProfile && trimmedName !== editingProfile.name);

  const handleSave = async () => {
    if (isUnsupported || saving) return;
    if (!trimmedName) {
      setSubmitError(classifyProfileError(new Error('请填写智能体名称（400）')));
      return;
    }
    setSaving(true);
    setSubmitError(null);
    setSuccessNotice(null);
    setConflictRefreshedNotice(null);
    try {
      if (editingProfile) {
        const updated = await onUpdateProfile({
          id: editingProfile.id,
          name: trimmedName,
          runtimeKind: currentDraft.runtimeKind,
          expectedRevision: draftBaseRevision ?? editingProfile.revision,
        });
        clearDraftForKey(editingProfile.id);
        setSelectedId(updated.id);
        setSuccessNotice(
          `已更新「${updated.name}」（默认基座：${getBaseAgentLabel(updated.runtimeKind)}，v${updated.revision}）。仅新建任务生效，已有任务保持原配置。`,
        );
      } else {
        const created = await onCreateProfile({
          name: trimmedName,
          runtimeKind: currentDraft.runtimeKind,
        });
        clearDraftForKey(NEW_DRAFT_KEY);
        setSelectedId(created.id);
        setSuccessNotice(
          `已创建智能体「${created.name}」（默认基座：${getBaseAgentLabel(created.runtimeKind)}）。`,
        );
      }
    } catch (err) {
      // Keep currentDraft intact so user never loses edits on conflict or error
      setSubmitError(classifyProfileError(err));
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
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-profiles-modal-title"
        className="w-full max-w-3xl max-h-[88vh] bg-surface-card border border-divider rounded-card shadow-lg flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-divider flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Bot className="w-4 h-4 text-content-secondary shrink-0" />
            <h3
              id="agent-profiles-modal-title"
              className="text-base font-medium text-content-primary truncate"
            >
              智能体管理 (AgentProfile)
            </h3>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={loading || saving}
              onClick={() => void handleRefresh(false)}
              className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary hover:bg-surface-subtle disabled:opacity-40"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
              <span>{loading ? '同步中…' : '刷新'}</span>
            </button>
            <button
              type="button"
              aria-label="关闭智能体管理"
              onClick={onClose}
              className="p-1 rounded-btn text-content-secondary hover:text-content-primary"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Impact Explanation Banner */}
        <div className="px-5 py-2 bg-surface-subtle/60 border-b border-divider text-[11px] text-content-secondary leading-relaxed">
          智能体身份跨任务保持稳定，可改名或切换默认 BaseAgent。变更仅作用于新建任务；已有任务固定原成员配置、分工、会话与历史署名，不复用不兼容的原生线程，且同一任务每种 BaseAgent 仍最多一位。
        </div>

        {/* Unsupported Old Backend State */}
        {isUnsupported ? (
          <div className="p-5 flex flex-col gap-3">
            <div
              role="alert"
              className="rounded-md border border-divider bg-danger-light px-3.5 py-3 flex items-start gap-2.5 text-xs text-danger"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="flex flex-col gap-1 min-w-0">
                <span className="font-medium">当前后端暂不支持智能体管理</span>
                <span className="text-content-secondary">{loadError.message}</span>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={loading}
                onClick={() => void handleRefresh(false)}
                className="border border-divider rounded-btn px-3 py-1.5 text-xs text-content-secondary hover:text-content-primary bg-surface-bg disabled:opacity-40"
              >
                重新检测
              </button>
              <button
                type="button"
                onClick={onClose}
                className="bg-content-primary text-surface-bg rounded-btn px-3.5 py-1.5 text-xs font-medium hover:opacity-90"
              >
                关闭
              </button>
            </div>
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
            {/* Left: Profile List */}
            <div className="w-full md:w-[250px] shrink-0 border-b md:border-b-0 md:border-r border-divider p-3 flex flex-col gap-2 overflow-y-auto bg-surface-panel/50">
              <button
                type="button"
                disabled={loading}
                onClick={handleStartCreate}
                className={`w-full inline-flex items-center justify-center gap-1.5 rounded-btn border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-40 ${
                  selectedId === null
                    ? 'bg-brand-subtle border-divider text-content-primary'
                    : 'bg-surface-bg border-divider text-content-primary hover:bg-surface-subtle'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>新建智能体</span>
              </button>

              {loading && profiles.length === 0 ? (
                <div className="text-xs text-content-tertiary py-4 text-center">
                  正在加载智能体列表…
                </div>
              ) : profiles.length === 0 ? (
                <div className="text-xs text-content-tertiary py-4 text-center">
                  暂无智能体配置
                </div>
              ) : (
                profiles.map((profile) => {
                  const active = selectedId === profile.id;
                  const avail = resolveAvailabilityForMember(
                    profile.id,
                    profile.runtimeKind,
                    agentAvailability,
                  );
                  const availMeta = avail ? getAvailabilityMeta(avail.status) : null;
                  const hasUnsavedDraft =
                    profile.id in draftsByKey &&
                    (draftsByKey[profile.id].name.trim() !== profile.name ||
                      draftsByKey[profile.id].runtimeKind !== profile.runtimeKind);

                  return (
                    <button
                      key={profile.id}
                      type="button"
                      onClick={() => handleSelectProfile(profile.id)}
                      className={`w-full text-left rounded-btn border px-2.5 py-2 flex flex-col gap-1 transition-colors ${
                        active
                          ? 'bg-brand-subtle border-divider text-content-primary'
                          : 'bg-surface-bg border-divider/70 text-content-secondary hover:text-content-primary hover:bg-surface-subtle'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <AgentIcon
                            roleId={profile.id}
                            runtimeKind={profile.runtimeKind}
                            className="w-3.5 h-3.5 shrink-0"
                          />
                          <span className="text-xs font-medium text-content-primary truncate">
                            {profile.name}
                          </span>
                        </div>
                        <span className="text-[10px] font-mono text-content-tertiary shrink-0">
                          {hasUnsavedDraft ? '未保存 · ' : ''}v{profile.revision}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-1.5 text-[11px] text-content-tertiary min-w-0">
                        <span className="truncate">
                          基座：{getBaseAgentLabel(profile.runtimeKind)}
                        </span>
                        {availMeta ? (
                          <span
                            className={`inline-flex items-center gap-1 shrink-0 ${availMeta.textClass}`}
                          >
                            <span className={`w-1.5 h-1.5 rounded-full ${availMeta.dotClass}`} />
                            <span>{availMeta.label}</span>
                          </span>
                        ) : null}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Right: Profile Editor */}
            <div className="flex-1 min-w-0 p-4 overflow-y-auto flex flex-col gap-3.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="text-xs font-medium text-content-primary">
                  {editingProfile ? '编辑智能体身份' : '创建新智能体身份'}
                </div>
                {editingProfile ? (
                  <span className="text-[11px] font-mono text-content-tertiary">
                    ID: {editingProfile.id} · v{editingProfile.revision}
                  </span>
                ) : null}
              </div>

              {loadError && !isUnsupported ? (
                <div
                  role="alert"
                  className="rounded-md border border-divider bg-danger-light px-3 py-2 text-xs text-danger"
                >
                  {loadError.message}
                </div>
              ) : null}

              {submitError ? (
                <div
                  role="alert"
                  className="rounded-md border border-divider bg-danger-light px-3 py-2.5 text-xs text-danger flex flex-col gap-2"
                >
                  <span>{submitError.message}</span>
                  {submitError.kind === 'conflict' && editingProfile ? (
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        disabled={loading}
                        onClick={() => void handleRefresh(true)}
                        className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-[11px] text-content-primary hover:bg-surface-subtle disabled:opacity-40"
                      >
                        <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
                        <span>刷新最新配置（保留草稿）</span>
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {hasRemoteRevisionAdvance && editingProfile && !submitError ? (
                <div
                  role="alert"
                  className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-content-secondary flex items-center justify-between gap-2 flex-wrap"
                >
                  <span className="min-w-0">
                    该智能体已在其他入口更新为 v{editingProfile.revision}（{editingProfile.name} ·{' '}
                    {getBaseAgentLabel(editingProfile.runtimeKind)}）。你的草稿基于 v
                    {draftBaseRevision}，直接保存将触发 409 冲突保护。
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleRefresh(true)}
                      className="text-[11px] text-content-primary underline"
                    >
                      同步版本号（保留草稿）
                    </button>
                    <button
                      type="button"
                      onClick={() => clearDraftForKey(editingProfile.id)}
                      className="text-[11px] text-content-secondary hover:text-content-primary underline"
                    >
                      放弃草稿
                    </button>
                  </div>
                </div>
              ) : null}

              {conflictRefreshedNotice ? (
                <div className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-content-secondary flex items-center justify-between gap-2 flex-wrap">
                  <span className="min-w-0">{conflictRefreshedNotice}</span>
                  {editingProfile ? (
                    <button
                      type="button"
                      onClick={() => {
                        clearDraftForKey(editingProfile.id);
                        setConflictRefreshedNotice(null);
                      }}
                      className="text-[11px] text-content-primary underline shrink-0"
                    >
                      放弃草稿
                    </button>
                  ) : null}
                </div>
              ) : null}

              {successNotice ? (
                <div className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-success">
                  {successNotice}
                </div>
              ) : null}

              {/* Identity Name */}
              <div className="flex flex-col gap-1">
                <label
                  htmlFor="agent-profile-name"
                  className="text-xs text-content-secondary"
                >
                  身份名称（跨任务保持稳定，与实际基座区分展示）
                </label>
                <input
                  id="agent-profile-name"
                  value={currentDraft.name}
                  maxLength={64}
                  disabled={saving}
                  onChange={(e) => updateCurrentDraft({ name: e.target.value })}
                  onKeyDown={(e) => {
                    if (
                      e.key === 'Enter' &&
                      !e.nativeEvent.isComposing &&
                      trimmedName &&
                      hasChanges &&
                      !saving
                    ) {
                      e.preventDefault();
                      void handleSave();
                    }
                  }}
                  placeholder="例如：公输、明鉴、架构助手"
                  className="border border-divider rounded-md px-3 py-1.5 text-sm bg-surface-bg text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25 disabled:opacity-50"
                />
              </div>

              {/* Default BaseAgent */}
              <div className="flex flex-col gap-1.5">
                <span className="text-xs text-content-secondary">
                  默认 BaseAgent（实际执行基座）
                </span>
                <div
                  role="radiogroup"
                  aria-label="选择默认 BaseAgent"
                  className="grid grid-cols-1 sm:grid-cols-3 gap-2"
                >
                  {BASE_AGENT_OPTIONS.map((opt) => {
                    const selected = currentDraft.runtimeKind === opt.runtimeKind;
                    const avail = resolveAvailabilityForMember(
                      undefined,
                      opt.runtimeKind,
                      agentAvailability,
                    );
                    const availMeta = avail ? getAvailabilityMeta(avail.status) : null;
                    return (
                      <button
                        key={opt.runtimeKind}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={saving}
                        onClick={() => updateCurrentDraft({ runtimeKind: opt.runtimeKind })}
                        className={`text-left rounded-btn border p-2.5 flex flex-col gap-1 transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25 disabled:opacity-50 ${
                          selected
                            ? 'bg-brand-subtle border-content-primary/40 text-content-primary'
                            : 'bg-surface-bg border-divider text-content-secondary hover:text-content-primary hover:bg-surface-subtle'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-content-primary">
                            <AgentIcon runtimeKind={opt.runtimeKind} className="w-3.5 h-3.5" />
                            <span>{opt.label}</span>
                          </span>
                          <span className="text-[10px] font-mono text-content-tertiary">
                            {opt.runtimeKind}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-1 text-[11px] text-content-tertiary">
                          <span className="truncate">{opt.description}</span>
                          {availMeta ? (
                            <span
                              className={`inline-flex items-center gap-1 shrink-0 ${availMeta.textClass}`}
                              title={avail?.detail}
                            >
                              <span className={`w-1.5 h-1.5 rounded-full ${availMeta.dotClass}`} />
                              <span>{availMeta.label}</span>
                            </span>
                          ) : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Contextual Impact Notice */}
              <div className="rounded-md border border-divider bg-surface-panel px-3 py-2 text-[11px] text-content-secondary leading-relaxed">
                {editingProfile ? (
                  runtimeChanged ? (
                    <span>
                      切换默认基座（
                      <strong className="font-medium text-content-primary">
                        {getBaseAgentLabel(editingProfile.runtimeKind)}
                      </strong>{' '}
                      →{' '}
                      <strong className="font-medium text-content-primary">
                        {getBaseAgentLabel(currentDraft.runtimeKind)}
                      </strong>
                      ）后，新建任务将使用新基座；已有任务仍保持原基座、分工、模型与原生会话，不会复用不兼容线程。
                    </span>
                  ) : nameChanged ? (
                    <span>
                      改名仅更新后续新建任务与管理列表中的身份名称，已有任务仍保留原成员配置与历史署名。
                    </span>
                  ) : (
                    <span>
                      更换默认基座后，该身份已绑定的 GitHub Bot 引用会自动保留且不扩大权限；暂不提供删除身份或修改已有任务基座。
                    </span>
                  )
                ) : (
                  <span>
                    创建后可在新建任务与协作组预设中选用该身份；同一任务中每种 BaseAgent 仍最多加入一位成员。
                  </span>
                )}
              </div>

              {/* GitHub Bot Binding Section (for existing AgentProfile) */}
              {editingProfile ? (
                <AgentBotBindingSection
                  profile={editingProfile}
                  runtimeChanged={runtimeChanged}
                />
              ) : null}

              {/* Footer Actions */}
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-divider mt-auto">
                <button
                  type="button"
                  onClick={onClose}
                  className="border border-divider rounded-btn px-3.5 py-1.5 text-xs text-content-secondary hover:text-content-primary bg-surface-bg"
                >
                  关闭
                </button>
                <button
                  type="button"
                  disabled={saving || !trimmedName || !hasChanges}
                  onClick={() => void handleSave()}
                  className="bg-content-primary text-surface-bg rounded-btn px-4 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-40"
                >
                  {saving
                    ? '保存中…'
                    : editingProfile
                      ? '保存修改'
                      : '创建智能体'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
