import type {
  AgentAvailability,
  AgentProfile,
  AgentRole,
  AgentSession,
  GitHubMergeIdentityMode,
  LegacyDemoDataSummary,
  Project,
  ProjectGitHubMergePolicy,
  Task,
  TaskLink,
  TaskStatus,
} from '@quest/protocol';
import {
  Check,
  Folder,
  FolderGit2,
  FolderPlus,
  GitPullRequest,
  Pencil,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { getAvailabilityMeta } from '../utils/agentDisplay';
import {
  getDistinctBaseAgentLabel,
  resolveTaskMemberName,
} from '../utils/agentProfiles';
import { AgentIcon } from './AgentIcon';
import { CompactSelect } from './CompactSelect';

function isGitHubProjectRemote(remoteUrl?: string): boolean {
  const normalized = (remoteUrl ?? '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  return (
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/i.test(normalized) ||
    /^ssh:\/\/git@github\.com\/[\w.-]+\/[\w.-]+$/i.test(normalized) ||
    /^git@github\.com:[\w.-]+\/[\w.-]+$/i.test(normalized)
  );
}

interface TaskBoardProps {
  projects: Project[];
  activeProject: Project | null;
  unassignedOnly: boolean;
  tasks: Task[];
  allTasksCount: number;
  links: TaskLink[];
  roles: AgentRole[];
  profiles: AgentProfile[];
  agentAvailability: AgentAvailability[];
  recheckingAvailability: boolean;
  onRecheckAvailability: () => Promise<void>;
  legacyDemoData: LegacyDemoDataSummary | null;
  cleaningLegacyDemo: boolean;
  onCleanupLegacyDemo: () => Promise<void>;
  legacyDemoNotice: string | null;
  sessions: AgentSession[];
  onSelectTask: (taskId: string) => void;
  onOpenNewTask: () => void;
  onOpenAddProject: () => void;
  onRenameProject: (projectId: string, name: string) => Promise<void>;
  onUpdateProjectMergePolicy: (projectId: string, policy: ProjectGitHubMergePolicy) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
}

const COLUMNS: Array<{ status: TaskStatus; title: string; dotClass: string }> = [
  { status: 'todo', title: '待开始', dotClass: 'bg-content-tertiary' },
  { status: 'in_progress', title: '进行中', dotClass: 'bg-info' },
  { status: 'waiting_human', title: '待我确认', dotClass: 'bg-accent' },
  { status: 'done', title: '已完成', dotClass: 'bg-success' },
];

export function TaskBoard({
  projects,
  activeProject,
  unassignedOnly,
  tasks,
  allTasksCount,
  links,
  roles,
  profiles,
  agentAvailability,
  recheckingAvailability,
  onRecheckAvailability,
  legacyDemoData,
  cleaningLegacyDemo,
  onCleanupLegacyDemo,
  legacyDemoNotice,
  sessions,
  onSelectTask,
  onOpenNewTask,
  onOpenAddProject,
  onRenameProject,
  onUpdateProjectMergePolicy,
  onRemoveProject,
}: TaskBoardProps) {
  const [viewMode, setViewMode] = useState<'board' | 'list'>('board');
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [editingMergePolicy, setEditingMergePolicy] = useState(false);
  const [mergeModeDraft, setMergeModeDraft] = useState<GitHubMergeIdentityMode>('agent_profile');
  const [mergeExecutorDraft, setMergeExecutorDraft] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [projectActionBusy, setProjectActionBusy] = useState(false);
  const [projectActionError, setProjectActionError] = useState<string | null>(null);

  useEffect(() => {
    setEditingName(false);
    setEditingMergePolicy(false);
    setConfirmRemove(false);
    setProjectActionError(null);
    setNameDraft(activeProject?.name ?? '');
    setMergeModeDraft(activeProject?.githubMergePolicy?.mode ?? 'agent_profile');
    setMergeExecutorDraft(
      activeProject?.githubMergePolicy?.executorProfileId ?? profiles[0]?.id ?? '',
    );
  }, [activeProject?.id, activeProject?.name, activeProject?.githubMergePolicy, profiles]);

  const allAgentsUnavailable =
    agentAvailability.length > 0 &&
    agentAvailability.every((a) => a.status === 'not_found' || a.status === 'unavailable');

  const projectById = new Map(projects.map((p) => [p.id, p]));
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const getChainSummary = (taskId: string): string | null => {
    const upstream = links.filter((l) => l.toTaskId === taskId).map((l) => taskById.get(l.fromTaskId)?.code).filter(Boolean);
    const downstream = links.filter((l) => l.fromTaskId === taskId).map((l) => taskById.get(l.toTaskId)?.code).filter(Boolean);
    const parts: string[] = [];
    if (upstream.length > 0) parts.push(`↳ 来自 ${upstream.join(', ')}`);
    if (downstream.length > 0) parts.push(`→ 派生 ${downstream.join(', ')}`);
    return parts.length > 0 ? parts.join(' · ') : null;
  };

  const handleSaveRename = async () => {
    if (!activeProject || !nameDraft.trim() || projectActionBusy) return;
    setProjectActionBusy(true);
    setProjectActionError(null);
    try {
      await onRenameProject(activeProject.id, nameDraft.trim());
      setEditingName(false);
    } catch (err) {
      setProjectActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setProjectActionBusy(false);
    }
  };

  const handleSaveMergePolicy = async () => {
    if (!activeProject || projectActionBusy) return;
    if (mergeModeDraft === 'agent_profile' && !mergeExecutorDraft.trim()) {
      setProjectActionError('选择指定智能体合入时必须先选择一个智能体身份。');
      return;
    }
    setProjectActionBusy(true);
    setProjectActionError(null);
    try {
      await onUpdateProjectMergePolicy(
        activeProject.id,
        mergeModeDraft === 'human'
          ? { mode: 'human' }
          : { mode: 'agent_profile', executorProfileId: mergeExecutorDraft.trim() },
      );
      setEditingMergePolicy(false);
    } catch (err) {
      setProjectActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setProjectActionBusy(false);
    }
  };

  const handleConfirmRemove = async () => {
    if (!activeProject || projectActionBusy) return;
    setProjectActionBusy(true);
    setProjectActionError(null);
    try {
      await onRemoveProject(activeProject.id);
      setConfirmRemove(false);
    } catch (err) {
      setProjectActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setProjectActionBusy(false);
    }
  };

  return (
    <div className="flex-1 h-full overflow-y-auto bg-surface-bg">
      <div className="max-w-6xl mx-auto w-full px-4 md:px-6 lg:px-8 pt-8 pb-16">
        <div className="flex flex-wrap items-center gap-3 mb-1">
          <h2 className="text-lg font-medium text-content-primary truncate">
            {activeProject
              ? activeProject.name
              : unassignedOnly
                ? '未归属任务'
                : '任务总览'}
          </h2>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setViewMode('board')}
              className={`px-2.5 py-1 rounded-md text-xs border border-divider transition-opacity duration-150 ${
                viewMode === 'board'
                  ? 'bg-brand-subtle text-content-primary font-medium'
                  : 'bg-surface-subtle text-content-secondary hover:text-content-primary'
              }`}
            >
              看板视图
            </button>
            <button
              type="button"
              onClick={() => setViewMode('list')}
              className={`px-2.5 py-1 rounded-md text-xs border border-divider transition-opacity duration-150 ${
                viewMode === 'list'
                  ? 'bg-brand-subtle text-content-primary font-medium'
                  : 'bg-surface-subtle text-content-secondary hover:text-content-primary'
              }`}
            >
              列表视图
            </button>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={onOpenAddProject}
              className="flex items-center gap-1.5 border border-divider rounded-btn px-3 py-1.5 text-sm text-content-secondary hover:text-content-primary bg-surface-bg"
            >
              <FolderPlus className="w-3.5 h-3.5" />
              <span>添加项目</span>
            </button>
            <button
              type="button"
              onClick={onOpenNewTask}
              className="flex items-center gap-1.5 border border-divider rounded-btn px-3 py-1.5 text-sm text-content-secondary hover:text-content-primary bg-surface-bg"
            >
              <GitPullRequest className="w-3.5 h-3.5" />
              <span>新建任务</span>
            </button>
            <span className="hidden sm:flex items-center gap-1.5 border border-divider rounded-btn px-3 py-1.5 text-xs text-content-secondary">
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>
                {activeProject || unassignedOnly
                  ? `${tasks.length} / ${allTasksCount} 个任务`
                  : `${tasks.length} 个任务`}
              </span>
            </span>
          </div>
        </div>
        <p className="text-sm text-content-secondary mb-3">
          {activeProject
            ? '切换项目不会中断任何进行中的任务；新任务默认继承本项目目录，独立 Worktree 优先于项目目录。'
            : '每个 Task 是一个人机协作组，可归属项目或独立存在；点击卡片居中悬浮展开详情。'}
        </p>

        {/* Active Project Context Header */}
        {activeProject ? (
          <div className="mb-4 rounded-card border border-divider bg-surface-panel px-4 py-3 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                {activeProject.isGitRepo ? (
                  <FolderGit2 className="w-4 h-4 text-content-secondary shrink-0" />
                ) : (
                  <Folder className="w-4 h-4 text-content-secondary shrink-0" />
                )}
                {editingName ? (
                  <div className="flex items-center gap-1.5">
                    <input
                      aria-label="项目名称"
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void handleSaveRename();
                        } else if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          setEditingName(false);
                          setNameDraft(activeProject.name);
                        }
                      }}
                      className="border border-divider rounded-md px-2.5 py-1 text-xs bg-surface-bg text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
                    />
                    <button
                      type="button"
                      disabled={projectActionBusy || !nameDraft.trim()}
                      onClick={() => void handleSaveRename()}
                      aria-label="保存项目名称"
                      className="inline-flex items-center gap-1 rounded-btn bg-content-primary text-surface-bg px-2 py-1 text-xs hover:opacity-90 disabled:opacity-40"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>保存</span>
                    </button>
                    <button
                      type="button"
                      disabled={projectActionBusy}
                      onClick={() => {
                        setEditingName(false);
                        setNameDraft(activeProject.name);
                      }}
                      aria-label="取消重命名"
                      className="inline-flex items-center rounded-btn border border-divider bg-surface-bg px-2 py-1 text-xs text-content-secondary hover:text-content-primary"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ) : (
                  <span className="text-sm font-medium text-content-primary truncate">
                    {activeProject.name}
                  </span>
                )}
                <span
                  className={`px-2 py-0.5 rounded-md text-[11px] border border-divider shrink-0 ${
                    activeProject.isGitRepo
                      ? 'bg-surface-card text-content-secondary'
                      : 'bg-surface-subtle text-accent'
                  }`}
                >
                  {activeProject.isGitRepo ? 'Git 仓库' : '普通目录（非 Git）'}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {!editingName ? (
                  <button
                    type="button"
                    onClick={() => {
                      setNameDraft(activeProject.name);
                      setEditingName(true);
                      setConfirmRemove(false);
                    }}
                    className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary hover:bg-surface-subtle"
                  >
                    <Pencil className="w-3 h-3" />
                    <span>重命名</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => {
                    setConfirmRemove((prev) => !prev);
                    setEditingName(false);
                  }}
                  className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-xs text-content-secondary hover:text-danger hover:bg-danger-light"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>移除项目</span>
                </button>
              </div>
            </div>
            <div className="text-xs font-mono text-content-secondary truncate" title={activeProject.rootPath}>
              目录：{activeProject.rootPath}
            </div>
            {activeProject.remoteUrl ? (
              <div className="text-xs font-mono text-content-tertiary truncate" title={activeProject.remoteUrl}>
                远端：{activeProject.remoteUrl}
              </div>
            ) : null}
            {activeProject.isGitRepo && isGitHubProjectRemote(activeProject.remoteUrl) ? (
              <div className="rounded-md border border-divider bg-surface-bg px-3 py-2 flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="text-xs text-content-secondary min-w-0">
                    <span className="font-medium text-content-primary">GitHub 合入身份：</span>
                    {activeProject.githubMergePolicy?.mode === 'human' ? (
                      <span>本人合入（仅明确点击「批准并合入」时由本人授权执行）</span>
                    ) : activeProject.githubMergePolicy?.mode === 'agent_profile' ? (
                      <span>
                        指定智能体合入 ·{' '}
                        {profiles.find((p) => p.id === activeProject.githubMergePolicy?.executorProfileId)?.name ??
                          activeProject.githubMergePolicy.executorProfileId}
                      </span>
                    ) : (
                      <span>未配置（兼容旧流程：按任务指定智能体合入，不静默提权）</span>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={projectActionBusy}
                    onClick={() => {
                      setEditingMergePolicy((prev) => !prev);
                      setConfirmRemove(false);
                      setProjectActionError(null);
                    }}
                    className="shrink-0 rounded-btn border border-divider bg-surface-panel px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary hover:bg-surface-subtle disabled:opacity-40"
                  >
                    {editingMergePolicy ? '收起配置' : '配置合入身份'}
                  </button>
                </div>
                {editingMergePolicy ? (
                  <div className="flex flex-col gap-2 pt-1 border-t border-divider">
                    <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="GitHub 合入身份模式">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={mergeModeDraft === 'human'}
                        disabled={projectActionBusy}
                        onClick={() => setMergeModeDraft('human')}
                        className={`rounded-btn border border-divider px-2.5 py-1 text-xs ${
                          mergeModeDraft === 'human'
                            ? 'bg-brand-subtle text-content-primary font-medium'
                            : 'bg-surface-subtle text-content-secondary hover:text-content-primary'
                        }`}
                      >
                        本人合入
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={mergeModeDraft === 'agent_profile'}
                        disabled={projectActionBusy}
                        onClick={() => setMergeModeDraft('agent_profile')}
                        className={`rounded-btn border border-divider px-2.5 py-1 text-xs ${
                          mergeModeDraft === 'agent_profile'
                            ? 'bg-brand-subtle text-content-primary font-medium'
                            : 'bg-surface-subtle text-content-secondary hover:text-content-primary'
                        }`}
                      >
                        指定智能体合入
                      </button>
                    </div>
                    {mergeModeDraft === 'agent_profile' ? (
                      <div className="max-w-xs">
                        <CompactSelect
                          variant="field"
                          placement="bottom"
                          ariaLabel="指定合入智能体"
                          displayLabel={
                            profiles.find((p) => p.id === mergeExecutorDraft)?.name ?? '选择合入智能体'
                          }
                          value={mergeExecutorDraft}
                          options={profiles.map((p) => ({
                            value: p.id,
                            label: p.name,
                            description: p.id,
                          }))}
                          disabled={projectActionBusy || profiles.length === 0}
                          onChange={(val) => setMergeExecutorDraft(val)}
                        />
                      </div>
                    ) : null}
                    <p className="text-xs text-content-tertiary leading-relaxed">
                      {mergeModeDraft === 'human'
                        ? '公输提交代码并创建 PR，明鉴独立审查；仅在批准卡片明确点击「批准并合入」后，才由隔离服务使用本人授权自动合入。普通批准不扩大权限。'
                        : '公输提交代码并创建 PR，明鉴独立审查；本人批准后，由所选智能体使用独立安装授权自动合入，失效时不回退本人令牌。'}
                    </p>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={
                          projectActionBusy ||
                          (mergeModeDraft === 'agent_profile' && !mergeExecutorDraft.trim())
                        }
                        onClick={() => void handleSaveMergePolicy()}
                        className="rounded-btn bg-content-primary text-surface-bg px-3 py-1 text-xs font-medium hover:opacity-90 disabled:opacity-40"
                      >
                        {projectActionBusy ? '保存中…' : '保存策略'}
                      </button>
                      <button
                        type="button"
                        disabled={projectActionBusy}
                        onClick={() => {
                          setEditingMergePolicy(false);
                          setMergeModeDraft(activeProject.githubMergePolicy?.mode ?? 'agent_profile');
                          setMergeExecutorDraft(
                            activeProject.githubMergePolicy?.executorProfileId ?? profiles[0]?.id ?? '',
                          );
                        }}
                        className="rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary"
                      >
                        取消
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
            {!activeProject.isGitRepo ? (
              <div className="text-xs text-content-secondary">
                非 Git 目录：任务派发与文件浏览正常可用；Worktree 隔离与 Git Diff 暂不可用。
              </div>
            ) : null}
            {confirmRemove ? (
              <div className="rounded-md border border-divider bg-surface-subtle px-3 py-2 flex items-center justify-between gap-3 flex-wrap">
                <span className="text-xs text-content-primary">
                  确认移除「{activeProject.name}」？此操作只解除项目关联，保留本地目录文件与所有任务历史。
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={projectActionBusy}
                    onClick={() => setConfirmRemove(false)}
                    className="rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={projectActionBusy}
                    onClick={() => void handleConfirmRemove()}
                    className="rounded-btn bg-danger text-surface-bg px-2.5 py-1 text-xs font-medium hover:opacity-90 disabled:opacity-40"
                  >
                    {projectActionBusy ? '正在移除…' : '确认移除'}
                  </button>
                </div>
              </div>
            ) : null}
            {projectActionError ? (
              <div
                role="alert"
                className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-danger"
              >
                {projectActionError}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* BaseAgent Availability Strip */}
        {agentAvailability.length > 0 ? (
          <div className="mb-4 rounded-card border border-divider bg-surface-panel px-3.5 py-2.5 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap min-w-0">
                <span className="text-xs font-medium text-content-secondary shrink-0">
                  本机 BaseAgent
                </span>
                {agentAvailability.map((item) => {
                  const meta = getAvailabilityMeta(item.status);
                  const baseBadge = getDistinctBaseAgentLabel(item.roleName, item.runtimeKind);
                  return (
                    <span
                      key={item.roleId}
                      title={item.detail}
                      className="inline-flex items-center gap-1.5 rounded-btn border border-divider bg-surface-card px-2 py-0.5 text-xs text-content-primary"
                    >
                      <AgentIcon
                        roleId={item.roleId}
                        runtimeKind={item.runtimeKind}
                        className="w-3.5 h-3.5 shrink-0"
                      />
                      <span className="font-medium">{item.roleName}</span>
                      {baseBadge ? (
                        <span className="text-[10px] font-mono text-content-tertiary">
                          {baseBadge}
                        </span>
                      ) : null}
                      <span className={`inline-flex items-center gap-1 text-[11px] ${meta.textClass}`}>
                        <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
                        <span>{meta.label}</span>
                      </span>
                    </span>
                  );
                })}
              </div>
              <button
                type="button"
                disabled={recheckingAvailability}
                onClick={() => void onRecheckAvailability()}
                className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary hover:bg-surface-subtle disabled:opacity-40 shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${recheckingAvailability ? 'animate-spin' : ''}`} />
                <span>{recheckingAvailability ? '检测中…' : '重新检测'}</span>
              </button>
            </div>
            {allAgentsUnavailable ? (
              <div
                role="alert"
                className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-danger"
              >
                未检测到可启动的本机 BaseAgent（Codex、Antigravity、Pi）。请在终端安装或修复后点击「重新检测」；在此之前仍可查看历史任务或创建纯记录任务。
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Legacy Demo Data Safe Cleanup Notice */}
        {legacyDemoData?.hasLegacyDemoData &&
        (legacyDemoData.removableTasks.length > 0 || legacyDemoData.removableDemoRole) ? (
          <div className="mb-4 rounded-card border border-divider bg-surface-panel px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap">
            <div className="text-xs text-content-secondary min-w-0">
              检测到旧版演示数据：可安全清理{' '}
              <span className="font-mono text-content-primary">
                {legacyDemoData.removableTasks.length}
              </span>{' '}
              个未修改的旧演示任务
              {legacyDemoData.removableDemoRole ? '及未被引用的 Demo Bot' : ''}
              {legacyDemoData.retainedTasks.length > 0
                ? `（已自动保留 ${legacyDemoData.retainedTasks.length} 个含真实修改或对话的任务）`
                : '（不会影响任何真实任务和历史记录）'}
              。
            </div>
            <button
              type="button"
              disabled={cleaningLegacyDemo}
              onClick={() => void onCleanupLegacyDemo()}
              className="inline-flex items-center gap-1.5 rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-xs text-danger hover:bg-danger-light disabled:opacity-40 shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>{cleaningLegacyDemo ? '正在清理…' : '安全清理旧演示数据'}</span>
            </button>
          </div>
        ) : null}

        {legacyDemoNotice ? (
          <div className="mb-4 rounded-card border border-divider bg-surface-panel px-3.5 py-2 text-xs text-success">
            {legacyDemoNotice}
          </div>
        ) : null}

        {tasks.length === 0 ? (
          <div className="mb-4 rounded-card border border-divider bg-surface-panel px-5 py-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
            <div className="flex flex-col gap-1 min-w-0">
              <div className="text-sm font-medium text-content-primary">当前还没有任务</div>
              <div className="text-xs text-content-secondary">
                正式环境不再自动生成演示任务。点击「新建任务」开始一个真实协作任务。
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenNewTask}
              className="bg-content-primary text-surface-bg rounded-btn px-3.5 py-1.5 text-xs font-medium hover:opacity-90 shrink-0"
            >
              新建任务
            </button>
          </div>
        ) : null}

        {viewMode === 'board' ? (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
            {COLUMNS.map((col) => {
              const colTasks = tasks.filter((t) => t.status === col.status);
              return (
                <div
                  key={col.status}
                  className="bg-surface-panel border border-divider rounded-card p-2.5 flex flex-col gap-2.5 min-h-[320px]"
                >
                  <div className="flex items-center justify-between px-1 py-0.5">
                    <span className="text-xs font-medium text-content-primary">{col.title}</span>
                    <span className="text-xs font-mono text-content-tertiary">{colTasks.length}</span>
                  </div>
                  {colTasks.map((t) => {
                    const doneSteps = t.steps.filter((s) => s.status === 'done').length;
                    const chainSummary = getChainSummary(t.id);
                    const taskSessions = sessions.filter((s) => s.taskId === t.id);
                    const memberNames =
                      t.participants.length > 0
                        ? t.participants
                            .map((p) =>
                              p.type === 'agent_role'
                                ? resolveTaskMemberName(p.id, p.name, {
                                    task: t,
                                    sessions: taskSessions,
                                    roles,
                                    preserveCustomFallback: true,
                                  })
                                : p.name,
                            )
                            .join(' · ')
                        : taskSessions
                            .map((s) =>
                              resolveTaskMemberName(s.roleId, s.roleName, {
                                task: t,
                                sessions: taskSessions,
                                roles,
                              }),
                            )
                            .join(' · ') || '未指派';
                    const highlight = t.status === 'waiting_human';
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => onSelectTask(t.id)}
                        className={`text-left w-full bg-surface-card rounded-card p-3 border transition-colors duration-150 flex flex-col gap-2 ${
                          highlight
                            ? 'border-content-primary'
                            : 'border-divider hover:border-content-secondary/40'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 flex-wrap text-xs font-mono text-content-secondary">
                            <span className={`w-1.5 h-1.5 rounded-full ${col.dotClass}`} />
                            {t.code}
                            {t.tags.map((tag) => (
                              <span
                                key={tag}
                                className="px-1.5 py-0.5 rounded-md text-[10px] font-sans bg-surface-subtle text-content-secondary border border-divider"
                              >
                                {tag}
                              </span>
                            ))}
                          </span>
                          <span className="text-[11px] font-mono text-content-secondary shrink-0">
                            {doneSteps}/{t.steps.length}
                          </span>
                        </div>
                        <div className="text-sm font-medium text-content-primary leading-snug">{t.title}</div>
                        {!activeProject && t.projectId && projectById.get(t.projectId) ? (
                          <div className="inline-flex items-center gap-1 text-[11px] text-content-secondary truncate">
                            {projectById.get(t.projectId)!.isGitRepo ? (
                              <FolderGit2 className="w-3 h-3 shrink-0" />
                            ) : (
                              <Folder className="w-3 h-3 shrink-0" />
                            )}
                            <span className="truncate">{projectById.get(t.projectId)!.name}</span>
                          </div>
                        ) : null}
                        <div className="text-[11px] text-content-secondary truncate">{memberNames}</div>
                        {chainSummary || t.worktree ? (
                          <div className="text-[11px] font-mono text-content-tertiary truncate">
                            {[chainSummary, t.worktree && !t.worktree.archived ? `wt: ${t.worktree.branch}` : null]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {tasks.map((t) => {
              const col = COLUMNS.find((c) => c.status === t.status) ?? COLUMNS[0];
              const doneSteps = t.steps.filter((s) => s.status === 'done').length;
              const chainSummary = getChainSummary(t.id);
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onSelectTask(t.id)}
                  className="text-left w-full bg-surface-card border border-divider hover:border-content-secondary/40 rounded-card px-4 py-3 flex items-center justify-between gap-4"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className={`w-2 h-2 rounded-full shrink-0 ${col.dotClass}`} />
                    <span className="text-xs font-mono text-content-secondary shrink-0">{t.code}</span>
                    {t.tags.map((tag) => (
                      <span
                        key={tag}
                        className="px-1.5 py-0.5 rounded-md text-[11px] bg-surface-subtle text-content-secondary border border-divider shrink-0"
                      >
                        {tag}
                      </span>
                    ))}
                    <span className="text-sm font-medium text-content-primary truncate">{t.title}</span>
                    {!activeProject && t.projectId && projectById.get(t.projectId) ? (
                      <span className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] bg-surface-subtle text-content-secondary border border-divider shrink-0">
                        {projectById.get(t.projectId)!.isGitRepo ? (
                          <FolderGit2 className="w-3 h-3 shrink-0" />
                        ) : (
                          <Folder className="w-3 h-3 shrink-0" />
                        )}
                        <span>{projectById.get(t.projectId)!.name}</span>
                      </span>
                    ) : null}
                    {chainSummary ? (
                      <span className="hidden md:inline text-xs font-mono text-content-tertiary shrink-0">
                        {chainSummary}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-3 shrink-0 text-xs text-content-secondary">
                    <span className="font-mono">
                      {doneSteps}/{t.steps.length}
                    </span>
                    <span>{col.title}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
