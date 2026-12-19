import type {
  AgentRole,
  AgentRoleModelsResponse,
  AgentSession,
  ChannelMessage,
  FileContentResponse,
  FileTreeNode,
  Task,
  TaskLink,
} from '@quest/protocol';
import {
  AlertCircle,
  Archive,
  ArrowUp,
  Brain,
  Check,
  CheckCircle2,
  ChevronRight,
  Circle,
  Cpu,
  FolderTree,
  GitBranchPlus,
  MessageSquare,
  Scale,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { AgentIcon } from './AgentIcon';
import { CompactSelect } from './CompactSelect';
import { ConsensusCard } from './ConsensusCard';
import { FilePreviewPane } from './FilePreviewPane';
import { TagPicker } from './TagPicker';
import {
  filterParticipantBadge,
  resolveParticipantDisplayName,
  resolveRoleDisplayName,
} from '../utils/agentDisplay';

interface TaskPanelProps {
  task: Task;
  allTasks: Task[];
  links: TaskLink[];
  roles: AgentRole[];
  sessions: AgentSession[];
  modelsByRole: Record<string, AgentRoleModelsResponse>;
  loadingModelsByRole: Record<string, boolean>;
  modelErrorByRole: Record<string, string>;
  onLoadRoleModels: (roleId: string, refresh?: boolean) => Promise<void>;
  onUpdateSessionConfig: (
    roleId: string,
    config: { model?: string; reasoningEffort?: string },
  ) => Promise<void>;
  messages: ChannelMessage[];
  streamingText: string;
  onCollapse: () => void;
  onSelectTask: (taskId: string) => void;
  onSpawnDownstream: (input: {
    title: string;
    description?: string;
    tags: string[];
    roleId: string;
    model?: string;
    reasoningEffort?: string;
    createWorktree: boolean;
  }) => Promise<void>;
  onStartConsensus: (topic: string, roleIds: string[]) => Promise<void>;
  onCreateWorktree: () => Promise<void>;
  onArchiveWorktree: () => Promise<void>;
  onLoadFileTree: (taskId: string) => Promise<{ root: string; tree: FileTreeNode[] }>;
  onReadFile: (taskId: string, filePath: string) => Promise<FileContentResponse>;
  onLoadDiff: (taskId: string) => Promise<{ diff: string }>;
  onInterrupt: (roleId: string, turnId: string) => Promise<void>;
  onSendMessage: (content: string, targetRoleId: string, steerTurnId?: string) => Promise<void>;
  onResolveApproval: (messageId: string, approved: boolean) => Promise<void>;
}

function formatControlError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const jsonStart = raw.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart)) as { error?: string };
      if (parsed.error) return parsed.error;
    } catch {
      // fall back to raw error message
    }
  }
  return raw;
}

function pickInitialRoleId(sessions: AgentSession[], roles: AgentRole[]): string {
  const active = sessions.find((s) => Boolean(s.activeTurnId) || s.status === 'working');
  if (active) return active.roleId;
  if (sessions.length > 0) {
    const latest = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return latest.roleId;
  }
  return roles[0]?.id ?? 'role-demo-bot';
}

export function TaskPanel({
  task,
  allTasks,
  links,
  roles,
  sessions,
  modelsByRole,
  loadingModelsByRole,
  modelErrorByRole,
  onLoadRoleModels,
  onUpdateSessionConfig,
  messages,
  streamingText,
  onCollapse,
  onSelectTask,
  onSpawnDownstream,
  onStartConsensus,
  onCreateWorktree,
  onArchiveWorktree,
  onLoadFileTree,
  onReadFile,
  onLoadDiff,
  onInterrupt,
  onSendMessage,
  onResolveApproval,
}: TaskPanelProps) {
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [selectedRoleId, setSelectedRoleId] = useState<string>(() => pickInitialRoleId(sessions, roles));
  const [leftView, setLeftView] = useState<'chat' | 'files'>('chat');
  const [previewFilePath, setPreviewFilePath] = useState<string | null>(null);
  const [mobileTab, setMobileTab] = useState<'chat' | 'desc' | 'progress'>('chat');
  const [showSpawnModal, setShowSpawnModal] = useState(false);
  const [spawnTitle, setSpawnTitle] = useState('');
  const [spawnDesc, setSpawnDesc] = useState('');
  const [spawnTags, setSpawnTags] = useState<string[]>(['开发']);
  const [spawnRoleId, setSpawnRoleId] = useState('role-agy-coder');
  const [spawnModel, setSpawnModel] = useState('');
  const [spawnReasoningEffort, setSpawnReasoningEffort] = useState('');
  const [spawnWorktree, setSpawnWorktree] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [controlError, setControlError] = useState('');
  const [stopping, setStopping] = useState(false);
  const selected = sessions.find(s => s.roleId === selectedRoleId);
  const turnId = selected?.activeTurnId;
  const starting = turnId?.startsWith('starting-');

  useEffect(() => {
    if (!turnId) setStopping(false);
  }, [turnId]);

  useEffect(() => {
    setStopping(false);
    setControlError('');
    if (selectedRoleId) {
      void onLoadRoleModels(selectedRoleId);
    }
  }, [selectedRoleId, onLoadRoleModels]);

  useEffect(() => {
    if (showSpawnModal && spawnRoleId) {
      void onLoadRoleModels(spawnRoleId);
    }
  }, [showSpawnModal, spawnRoleId, onLoadRoleModels]);

  const selectedRole = roles.find((r) => r.id === selectedRoleId);
  const roleCatalog = modelsByRole[selectedRoleId];
  const roleModels = roleCatalog?.models ?? [];
  const selectedModelValue = selected?.model ?? '';
  const selectedEffortValue = selected?.reasoningEffort ?? '';
  const defaultRoleModel = roleModels.find((m) => m.isDefault) ?? roleModels[0];
  const effectiveModel =
    roleModels.find((m) => m.id === selectedModelValue) ?? defaultRoleModel;
  const roleEfforts = effectiveModel?.supportedReasoningEfforts ?? [];
  const effectiveEffort =
    roleEfforts.find((ef) => ef.id === selectedEffortValue) ??
    roleEfforts.find((ef) => ef.id === effectiveModel?.defaultReasoningEffort) ??
    roleEfforts[0];

  const spawnRole = roles.find((r) => r.id === spawnRoleId);
  const spawnCatalog = modelsByRole[spawnRoleId];
  const spawnModels = spawnCatalog?.models ?? [];
  const defaultSpawnModel = spawnModels.find((m) => m.isDefault) ?? spawnModels[0];
  const effectiveSpawnModel =
    spawnModels.find((m) => m.id === spawnModel) ?? defaultSpawnModel;
  const spawnEfforts = effectiveSpawnModel?.supportedReasoningEfforts ?? [];
  const effectiveSpawnEffort =
    spawnEfforts.find((ef) => ef.id === spawnReasoningEffort) ??
    spawnEfforts.find((ef) => ef.id === effectiveSpawnModel?.defaultReasoningEffort) ??
    spawnEfforts[0];

  const handleModelChange = async (nextModel: string) => {
    setControlError('');
    const nextModelObj =
      roleModels.find((m) => m.id === nextModel) ??
      roleModels.find((m) => m.isDefault) ??
      roleModels[0];
    const supported = nextModelObj?.supportedReasoningEfforts ?? [];
    const nextEffort =
      selectedEffortValue && !supported.some((ef) => ef.id === selectedEffortValue)
        ? ''
        : selectedEffortValue;
    try {
      await onUpdateSessionConfig(selectedRoleId, {
        model: nextModel,
        ...(nextEffort !== selectedEffortValue ? { reasoningEffort: nextEffort } : {}),
      });
    } catch (error) {
      setControlError(formatControlError(error));
    }
  };

  const handleEffortChange = async (nextEffort: string) => {
    setControlError('');
    try {
      await onUpdateSessionConfig(selectedRoleId, { reasoningEffort: nextEffort });
    } catch (error) {
      setControlError(formatControlError(error));
    }
  };

  const interrupt = async () => {
    if (!turnId || stopping) return;
    setStopping(true);
    setControlError('');
    try {
      await onInterrupt(selectedRoleId, turnId);
    } catch (error) {
      setStopping(false);
      setControlError(formatControlError(error));
    }
  };
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, streamingText]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.repeat && !e.isComposing && !e.defaultPrevented) {
        if (showSpawnModal) setShowSpawnModal(false);
        else if (turnId) void interrupt();
        else onCollapse();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCollapse, showSpawnModal, selectedRoleId, turnId, stopping, onInterrupt]);

  const taskMap = new Map(allTasks.map((t) => [t.id, t]));
  const upstreamTasks = links
    .filter((l) => l.toTaskId === task.id)
    .map((l) => taskMap.get(l.fromTaskId))
    .filter((t): t is Task => Boolean(t));
  const downstreamTasks = links
    .filter((l) => l.fromTaskId === task.id)
    .map((l) => taskMap.get(l.toTaskId))
    .filter((t): t is Task => Boolean(t));

  const handleSubmit = async () => {
    const text = input.trim();
    if (!text || sending || starting || (turnId && stopping)) return;
    setSending(true);
    setControlError('');
    try {
      await onSendMessage(text, selectedRoleId, turnId);
      setInput(value => value === input ? '' : value);
    } catch (error) {
      setControlError(formatControlError(error));
    } finally {
      setSending(false);
    }
  };

  const handleSpawn = async () => {
    if (!spawnTitle.trim() || busyAction) return;
    setBusyAction(true);
    try {
      await onSpawnDownstream({
        title: spawnTitle.trim(),
        description: spawnDesc.trim() || undefined,
        tags: spawnTags,
        roleId: spawnRoleId,
        ...(spawnModel ? { model: spawnModel } : {}),
        ...(spawnReasoningEffort ? { reasoningEffort: spawnReasoningEffort } : {}),
        createWorktree: spawnWorktree,
      });
      setSpawnTitle('');
      setSpawnDesc('');
      setSpawnModel('');
      setSpawnReasoningEffort('');
      setShowSpawnModal(false);
    } finally {
      setBusyAction(false);
    }
  };

  const doneCount = task.steps.filter((s) => s.status === 'done').length;
  const pct = task.steps.length > 0 ? Math.round((doneCount / task.steps.length) * 100) : 0;

  return (
    <div className="flex-1 h-full flex flex-col min-w-0 bg-surface-bg">
      {/* Top Panel Header: Task Chain Breadcrumb + View Switch + Close */}
      <div className="h-12 shrink-0 px-4 border-b border-divider bg-surface-chrome flex items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 min-w-0 overflow-x-auto">
          {upstreamTasks.map((up) => (
            <div key={up.id} className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => onSelectTask(up.id)}
                className="px-2 py-0.5 rounded-md text-xs bg-surface-subtle text-content-secondary hover:text-content-primary border border-divider"
                title={`跳转到上游任务 ${up.code}`}
              >
                {up.status === 'done' ? '✓ ' : ''}
                {up.code} {up.title.slice(0, 14)}
              </button>
              <ChevronRight className="w-3.5 h-3.5 text-content-tertiary shrink-0" />
            </div>
          ))}

          <span className="px-2.5 py-0.5 rounded-md text-xs font-medium bg-brand-subtle text-content-primary border border-divider shrink-0">
            {task.code} {task.title}
          </span>

          {downstreamTasks.map((down) => (
            <div key={down.id} className="flex items-center gap-1 shrink-0">
              <ChevronRight className="w-3.5 h-3.5 text-content-tertiary shrink-0" />
              <button
                type="button"
                onClick={() => onSelectTask(down.id)}
                className="px-2 py-0.5 rounded-md text-xs bg-surface-subtle text-content-secondary hover:text-content-primary border border-divider"
                title={`跳转到下游任务 ${down.code}`}
              >
                {down.code} {down.title.slice(0, 14)}
              </button>
            </div>
          ))}

          <button
            type="button"
            onClick={() => {
              setSpawnTitle(`${task.title} · 开发`);
              setSpawnDesc('');
              setSpawnTags(['开发']);
              setShowSpawnModal(true);
            }}
            className="ml-1 flex items-center gap-1 border border-divider rounded-btn px-2 py-0.5 text-xs text-content-secondary hover:text-content-primary bg-surface-bg shrink-0"
          >
            <GitBranchPlus className="w-3.5 h-3.5" />
            <span>派生下游</span>
          </button>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div className="hidden lg:flex items-center gap-1 border border-divider rounded-btn p-0.5 bg-surface-panel">
            <button
              type="button"
              onClick={() => setLeftView('chat')}
              className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-xs ${
                leftView === 'chat' ? 'bg-surface-bg text-content-primary font-medium' : 'text-content-secondary'
              }`}
            >
              <MessageSquare className="w-3 h-3" />
              <span>群组对话</span>
            </button>
            <button
              type="button"
              onClick={() => setLeftView('files')}
              className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-xs ${
                leftView === 'files' ? 'bg-surface-bg text-content-primary font-medium' : 'text-content-secondary'
              }`}
            >
              <FolderTree className="w-3 h-3" />
              <span>文件 & 预览</span>
            </button>
          </div>

          <button
            type="button"
            onClick={onCollapse}
            className="flex items-center gap-1 border border-divider rounded-btn px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary bg-surface-bg"
            title="收起面板 (Esc)"
          >
            <X className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">收起</span>
          </button>
        </div>
      </div>

      {/* Centered Floating Modal Card for Spawning Downstream Task */}
      {showSpawnModal ? (
        <div
          className="fixed inset-0 z-50 bg-content-primary/25 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowSpawnModal(false);
          }}
        >
          <div className="w-full max-w-md bg-surface-card border border-divider rounded-card shadow-lg p-5 flex flex-col gap-3.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-base font-medium text-content-primary">派生下游任务</h3>
              <button
                type="button"
                onClick={() => setShowSpawnModal(false)}
                className="text-content-secondary hover:text-content-primary p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-content-secondary">
              将自动与上游 <span className="font-mono text-content-primary">{task.code}</span> 建立任务链表关联，并继承其产物与上下文。
            </p>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">标签（可多选或自定义）</label>
              <TagPicker tags={spawnTags} onChange={setSpawnTags} />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">下游任务标题</label>
              <input
                value={spawnTitle}
                onChange={(e) => setSpawnTitle(e.target.value)}
                placeholder="例如：实现报表异步流式导出"
                className="border border-divider rounded-md px-3 py-1.5 text-sm bg-surface-bg text-content-primary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">补充说明（留空则自动继承上游描述）</label>
              <textarea
                rows={2}
                value={spawnDesc}
                onChange={(e) => setSpawnDesc(e.target.value)}
                placeholder="可选：补充本阶段的具体目标或约束…"
                className="border border-divider rounded-md px-3 py-1.5 text-sm bg-surface-bg text-content-primary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">选择 Agent</label>
              <CompactSelect
                ariaLabel="派生任务 Agent"
                variant="field"
                placement="bottom"
                menuMinWidth="w-full"
                icon={<AgentIcon roleId={spawnRoleId} runtimeKind={spawnRole?.runtimeKind} />}
                value={spawnRoleId}
                displayLabel={spawnRole?.name ?? spawnRoleId}
                options={roles.map((r) => ({
                  value: r.id,
                  label: r.name,
                  icon: <AgentIcon roleId={r.id} runtimeKind={r.runtimeKind} />,
                }))}
                onChange={(nextRoleId) => {
                  setSpawnRoleId(nextRoleId);
                  setSpawnModel('');
                  setSpawnReasoningEffort('');
                }}
              />
            </div>
            {spawnModels.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="flex flex-col gap-1">
                  <label className="text-xs text-content-secondary">模型</label>
                  <CompactSelect
                    ariaLabel="派生任务模型"
                    variant="field"
                    placement="bottom"
                    menuMinWidth="w-full"
                    icon={<Cpu className="w-3.5 h-3.5" />}
                    value={spawnModel}
                    displayLabel={
                      spawnModel
                        ? (effectiveSpawnModel?.displayName ?? spawnModel)
                        : (effectiveSpawnModel?.displayName ?? '默认')
                    }
                    options={[
                      {
                        value: '',
                        label: '跟随默认',
                        badge: defaultSpawnModel?.displayName,
                      },
                      ...spawnModels.map((m) => ({
                        value: m.id,
                        label: m.displayName,
                        badge: m.isDefault ? '默认' : undefined,
                      })),
                    ]}
                    onChange={(nextModelId) => {
                      setSpawnModel(nextModelId);
                      const nextObj =
                        spawnModels.find((m) => m.id === nextModelId) ??
                        spawnModels.find((m) => m.isDefault) ??
                        spawnModels[0];
                      const supported = nextObj?.supportedReasoningEfforts ?? [];
                      if (spawnReasoningEffort && !supported.some((ef) => ef.id === spawnReasoningEffort)) {
                        setSpawnReasoningEffort('');
                      }
                    }}
                  />
                </div>
                {spawnEfforts.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <label className="text-xs text-content-secondary">思考档位</label>
                    <CompactSelect
                      ariaLabel="派生任务思考档位"
                      variant="field"
                      placement="bottom"
                      menuMinWidth="w-full"
                      icon={<Brain className="w-3.5 h-3.5" />}
                      value={spawnReasoningEffort}
                      displayLabel={effectiveSpawnEffort?.label ?? '默认'}
                      options={[
                        {
                          value: '',
                          label: '跟随默认',
                          badge: spawnEfforts.find((ef) => ef.id === effectiveSpawnModel?.defaultReasoningEffort)?.label,
                        },
                        ...spawnEfforts.map((ef) => ({
                          value: ef.id,
                          label: ef.label,
                          description: ef.description,
                        })),
                      ]}
                      onChange={(nextEffort) => setSpawnReasoningEffort(nextEffort)}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
            <label className="flex items-center gap-2 text-xs text-content-secondary">
              <input
                type="checkbox"
                checked={spawnWorktree}
                onChange={(e) => setSpawnWorktree(e.target.checked)}
              />
              <span>自动为此任务创建独立 Git Worktree</span>
            </label>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowSpawnModal(false)}
                className="border border-divider rounded-btn px-3.5 py-1.5 text-sm text-content-secondary hover:text-content-primary"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busyAction || !spawnTitle.trim()}
                onClick={() => void handleSpawn()}
                className="bg-content-primary text-surface-bg rounded-btn px-4 py-1.5 text-sm font-medium hover:opacity-90 disabled:opacity-40"
              >
                确认派生并进入
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Mobile Tab Switcher (<lg) */}
      <div className="flex lg:hidden border-b border-divider bg-surface-panel px-3">
        {(
          [
            ['chat', '对话'],
            ['desc', 'Task 描述'],
            ['progress', `Task 进度 (${doneCount}/${task.steps.length})`],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setMobileTab(id)}
            className={`px-3 py-2 text-xs font-medium border-b-2 ${
              mobileTab === id
                ? 'border-brand text-content-primary'
                : 'border-transparent text-content-secondary'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Main Split: Left Conversation or File Preview (~64%) | Right Top Desc + Right Bottom Progress (~36%) */}
      <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
        <section
          className={`flex-1 min-w-0 min-h-0 flex-col bg-surface-inset ${
            mobileTab === 'chat' ? 'flex' : 'hidden lg:flex'
          }`}
        >
          {leftView === 'files' ? (
            <FilePreviewPane
              taskId={task.id}
              initialFilePath={previewFilePath}
              onLoadFileTree={onLoadFileTree}
              onReadFile={onReadFile}
              onLoadDiff={onLoadDiff}
            />
          ) : (
            <>
              <div className="flex-1 overflow-y-auto px-4 md:px-10 py-6">
                <div className="max-w-[720px] mx-auto flex flex-col gap-4">
                  {messages.map((m) => {
                    if (m.kind === 'user') {
                      return (
                        <div key={m.id} className="flex justify-end mt-2">
                          <div className="max-w-[80%] bg-surface-selected rounded-bubble px-3.5 py-2.5 font-serif text-[15px] leading-relaxed text-content-primary">
                            {m.content}
                          </div>
                        </div>
                      );
                    }

                    if (m.kind === 'process') {
                      return (
                        <div
                          key={m.id}
                          className="flex items-center gap-2 px-3 py-2 rounded-btn bg-surface-subtle border border-divider text-xs text-content-secondary"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
                          <span className="truncate">{m.processSummary ?? m.content}</span>
                        </div>
                      );
                    }

                    if (m.kind === 'consensus' && m.consensus) {
                      return <ConsensusCard key={m.id} consensus={m.consensus} roles={roles} />;
                    }

                    if (m.kind === 'approval' && m.approval) {
                      const pending = m.approval.status === 'pending';
                      return (
                        <div
                          key={m.id}
                          className="bg-surface-card border border-divider rounded-card p-3.5 flex flex-col gap-2.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span
                                className={`w-2 h-2 rounded-full ${
                                  pending
                                    ? m.approval.trustTier === 'external'
                                      ? 'bg-danger'
                                      : 'bg-accent'
                                    : 'bg-success'
                                }`}
                              />
                              <span className="text-sm font-medium text-content-primary">
                                {m.approval.title}
                              </span>
                            </div>
                            <span
                              className={`px-2 py-0.5 rounded-md text-[11px] font-medium ${
                                pending
                                  ? 'bg-danger-light text-danger'
                                  : 'bg-surface-subtle text-content-secondary'
                              }`}
                            >
                              {pending
                                ? m.approval.trustTier === 'external'
                                  ? '对外操作'
                                  : '需确认'
                                : m.approval.status === 'approved'
                                  ? '已同意'
                                  : '已打回'}
                            </span>
                          </div>
                          <p className="text-xs text-content-secondary leading-relaxed">
                            {m.approval.description}
                          </p>
                          {pending ? (
                            <div className="flex items-center gap-2 pt-0.5">
                              <button
                                type="button"
                                onClick={() => void onResolveApproval(m.id, true)}
                                className="flex items-center gap-1.5 bg-content-primary text-surface-bg rounded-btn px-3 py-1.5 text-xs font-medium hover:opacity-90"
                              >
                                <Check className="w-3.5 h-3.5" />
                                <span>同意并继续</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void onResolveApproval(m.id, false)}
                                className="border border-divider rounded-btn px-3 py-1.5 text-xs text-content-secondary hover:text-content-primary bg-surface-bg"
                              >
                                打回修改
                              </button>
                            </div>
                          ) : null}
                        </div>
                      );
                    }

                    return (
                      <div key={m.id} className="flex flex-col gap-1.5">
                        <div className="flex items-center gap-1.5">
                          {m.kind === 'agent' ? (
                            <AgentIcon
                              roleId={m.authorId}
                              runtimeKind={roles.find((r) => r.id === m.authorId)?.runtimeKind}
                              className="w-3.5 h-3.5 text-content-secondary"
                            />
                          ) : null}
                          <span className="text-xs font-medium text-content-primary">
                            {m.kind === 'agent'
                              ? resolveParticipantDisplayName(m.authorId, m.authorName, roles)
                              : m.authorName}
                          </span>
                        </div>
                        <div className="font-serif text-[15px] leading-relaxed text-content-primary whitespace-pre-wrap">
                          {m.content}
                        </div>
                      </div>
                    );
                  })}

                  {streamingText ? (
                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium text-content-secondary">Bot 正在回复…</span>
                      <div className="font-serif text-[15px] leading-relaxed text-content-primary whitespace-pre-wrap">
                        {streamingText}
                      </div>
                    </div>
                  ) : null}
                  <div ref={endRef} />
                </div>
              </div>

              {/* Composer */}
              <div className="shrink-0 px-4 md:px-10 pb-4 pt-2">
                <div className="max-w-[720px] mx-auto bg-surface-well border border-divider rounded-card p-3 flex flex-col gap-2.5 focus-within:border-content-primary/30">
                  {controlError && <div role="alert" className="text-xs text-red-600">{controlError}</div>}
                  {!turnId && selected?.status === 'error' && (
                    <div role="alert" className="text-xs text-red-600">
                      {resolveRoleDisplayName(selected.roleId, selected.roleName, roles)} 异常：{selected.statusDetail || '执行失败，请重试'}
                    </div>
                  )}
                  {!turnId && selected?.status !== 'error' && selected?.statusDetail && (
                    <div className="text-xs text-content-secondary">
                      {resolveRoleDisplayName(selected.roleId, selected.roleName, roles)} · {selected.statusDetail}
                    </div>
                  )}
                  {turnId && (
                    <div className="flex justify-between text-xs text-content-secondary">
                      <span>{starting ? '正在启动 Codex…' : 'Codex 执行中 · Enter 追加指令'}</span>
                      <button type="button" disabled={stopping} onClick={() => void interrupt()}>
                        {stopping ? '中断中…' : '停止 (Esc)'}
                      </button>
                    </div>
                  )}
                  <textarea
                    rows={2}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void handleSubmit();
                      }
                    }}
                    placeholder="向本组人或 AI 发消息…（Enter 发送，Shift+Enter 换行）"
                    className="w-full resize-none bg-transparent text-sm text-content-primary placeholder:text-content-tertiary focus:outline-none"
                  />
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                      <CompactSelect
                        ariaLabel="选择 Agent"
                        variant="pill"
                        placement="top"
                        accent
                        menuMinWidth="min-w-[180px]"
                        icon={<AgentIcon roleId={selectedRoleId} runtimeKind={selectedRole?.runtimeKind} />}
                        value={selectedRoleId}
                        displayLabel={selectedRole?.name ?? selectedRoleId}
                        title="切换 Agent"
                        options={roles.map((r) => ({
                          value: r.id,
                          label: r.name,
                          icon: <AgentIcon roleId={r.id} runtimeKind={r.runtimeKind} />,
                        }))}
                        onChange={(nextRoleId) => setSelectedRoleId(nextRoleId)}
                      />

                      {loadingModelsByRole[selectedRoleId] && roleModels.length === 0 ? (
                        <span className="text-[11px] text-content-tertiary px-1.5">加载模型…</span>
                      ) : roleModels.length > 0 ? (
                        <>
                          <span className="w-px h-3.5 bg-divider/90 mx-0.5 hidden sm:inline-block" />
                          <CompactSelect
                            ariaLabel="模型"
                            variant="pill"
                            placement="top"
                            menuMinWidth="min-w-[220px]"
                            icon={<Cpu className="w-3.5 h-3.5" />}
                            value={selectedModelValue}
                            displayLabel={effectiveModel?.displayName ?? '默认模型'}
                            title={selectedModelValue ? `当前模型：${effectiveModel?.displayName ?? selectedModelValue}` : `默认模型：${effectiveModel?.displayName ?? '自动'}`}
                            options={[
                              {
                                value: '',
                                label: '跟随默认',
                                badge: defaultRoleModel?.displayName,
                              },
                              ...roleModels.map((m) => ({
                                value: m.id,
                                label: m.displayName,
                                badge: m.isDefault ? '默认' : undefined,
                              })),
                            ]}
                            onChange={(nextModel) => void handleModelChange(nextModel)}
                          />
                          {roleEfforts.length > 0 ? (
                            <CompactSelect
                              ariaLabel="思考档位"
                              variant="pill"
                              placement="top"
                              menuMinWidth="min-w-[200px]"
                              icon={<Brain className="w-3.5 h-3.5" />}
                              value={selectedEffortValue}
                              displayLabel={effectiveEffort?.label ?? '默认'}
                              title={selectedEffortValue ? `思考档位：${effectiveEffort?.label ?? selectedEffortValue}` : `默认思考档位：${effectiveEffort?.label ?? '自动'}`}
                              options={[
                                {
                                  value: '',
                                  label: '跟随默认',
                                  badge: roleEfforts.find((ef) => ef.id === effectiveModel?.defaultReasoningEffort)?.label,
                                },
                                ...roleEfforts.map((ef) => ({
                                  value: ef.id,
                                  label: ef.label,
                                  description: ef.description,
                                })),
                              ]}
                              onChange={(nextEffort) => void handleEffortChange(nextEffort)}
                            />
                          ) : null}
                        </>
                      ) : modelErrorByRole[selectedRoleId] ? (
                        <button
                          type="button"
                          onClick={() => void onLoadRoleModels(selectedRoleId, true)}
                          className="text-[11px] text-content-tertiary hover:text-content-primary underline px-1.5"
                          title={modelErrorByRole[selectedRoleId]}
                        >
                          重试加载模型
                        </button>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      disabled={!input.trim() || sending || starting || (!!turnId && stopping)}
                      onClick={() => void handleSubmit()}
                      className="w-8 h-8 rounded-btn bg-brand text-white flex items-center justify-center hover:opacity-90 disabled:opacity-40 shrink-0"
                      title="发送"
                    >
                      <ArrowUp className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}
        </section>

        {/* RIGHT: Top = Task 描述 & 参与组 & Worktree, Bottom = Task 进度 & Artifacts */}
        <aside className="w-full lg:w-[400px] xl:w-[430px] shrink-0 lg:border-l border-divider bg-surface-panel flex flex-col min-h-0">
          {/* Right Top: Task 描述 */}
          <div
            className={`p-5 border-b border-divider flex-col gap-3 overflow-y-auto lg:flex-[1_1_48%] ${
              mobileTab === 'desc' ? 'flex flex-1' : 'hidden lg:flex'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-content-primary">Task 描述</h3>
              <div className="flex items-center gap-1 flex-wrap">
                <span className="px-2 py-0.5 rounded-md text-[11px] font-mono bg-surface-subtle text-content-secondary border border-divider">
                  {task.code}
                </span>
                {task.tags.map((tag) => (
                  <span
                    key={tag}
                    className="px-2 py-0.5 rounded-md text-[11px] bg-surface-subtle text-content-secondary border border-divider"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </div>
            <p className="text-xs text-content-secondary leading-relaxed whitespace-pre-wrap">
              {task.description || '暂无详细描述。'}
            </p>

            {/* Participants */}
            <div className="border-t border-divider pt-2.5 flex flex-col gap-1.5">
              <span className="text-[11px] font-medium text-content-tertiary">协作组成员 (人 + AI)</span>
              <div className="flex flex-wrap gap-1.5">
                {task.participants.map((p) => {
                  const isAgent = p.type === 'agent_role';
                  const displayName = isAgent
                    ? resolveParticipantDisplayName(p.id, p.name, roles)
                    : p.name;
                  const visibleBadge = filterParticipantBadge(p.badge, isAgent);
                  return (
                    <span
                      key={`${p.type}-${p.id}`}
                      className="px-2 py-0.5 rounded-md text-[11px] bg-surface-subtle text-content-primary border border-divider inline-flex items-center gap-1"
                    >
                      {isAgent ? (
                        <AgentIcon
                          roleId={p.id}
                          runtimeKind={roles.find((r) => r.id === p.id)?.runtimeKind}
                          className="w-3 h-3 text-content-secondary"
                        />
                      ) : null}
                      <span>{displayName}</span>
                      {visibleBadge ? (
                        <span className="font-mono text-content-tertiary">{visibleBadge}</span>
                      ) : null}
                    </span>
                  );
                })}
              </div>
            </div>

            {/* Worktree Controls */}
            <div className="border-t border-divider pt-2.5 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-content-tertiary">Worktree</span>
                <span className="font-mono text-content-primary truncate max-w-[230px]">
                  {task.worktree
                    ? task.worktree.archived
                      ? `${task.worktree.branch} (已归档)`
                      : task.worktree.branch
                    : '未创建（共用主目录）'}
                </span>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={async () => {
                    setBusyAction(true);
                    try {
                      const roleIds = roles.slice(0, 2).map((r) => r.id);
                      await onStartConsensus(`${task.title} 架构与风险互审`, roleIds);
                      setLeftView('chat');
                    } finally {
                      setBusyAction(false);
                    }
                  }}
                  className="flex items-center gap-1.5 border border-divider rounded-btn px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary bg-surface-bg"
                >
                  <Scale className="w-3.5 h-3.5" />
                  <span>跨模型互审</span>
                </button>
                <button
                  type="button"
                  onClick={() => setLeftView(leftView === 'files' ? 'chat' : 'files')}
                  className="flex items-center gap-1.5 border border-divider rounded-btn px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary bg-surface-bg"
                >
                  <FolderTree className="w-3.5 h-3.5" />
                  <span>{leftView === 'files' ? '返回对话' : '文件树 & Markdown'}</span>
                </button>
                {!task.worktree || task.worktree.archived ? (
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={async () => {
                      setBusyAction(true);
                      try {
                        await onCreateWorktree();
                      } finally {
                        setBusyAction(false);
                      }
                    }}
                    className="flex items-center gap-1.5 border border-divider rounded-btn px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary bg-surface-bg"
                  >
                    <GitBranchPlus className="w-3.5 h-3.5" />
                    <span>创建 Worktree</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={async () => {
                      setBusyAction(true);
                      try {
                        await onArchiveWorktree();
                      } finally {
                        setBusyAction(false);
                      }
                    }}
                    className="flex items-center gap-1.5 border border-divider rounded-btn px-2.5 py-1 text-xs text-content-secondary hover:text-danger bg-surface-bg"
                  >
                    <Archive className="w-3.5 h-3.5" />
                    <span>归档清理 Worktree</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Right Bottom: Task 进度 */}
          <div
            className={`p-5 flex-col gap-3 overflow-y-auto lg:flex-[1_1_52%] ${
              mobileTab === 'progress' ? 'flex flex-1' : 'hidden lg:flex'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-content-primary">Task 进度</h3>
              <span className="px-2 py-0.5 rounded-md text-[11px] font-mono bg-brand-subtle text-content-primary border border-divider">
                {doneCount} / {task.steps.length} 步骤
              </span>
            </div>
            <div className="w-full h-1.5 rounded-md bg-surface-selected overflow-hidden">
              <div className="h-full bg-content-primary transition-all duration-200" style={{ width: `${pct}%` }} />
            </div>
            <div className="flex flex-col gap-1">
              {task.steps.map((step) => (
                <div
                  key={step.id}
                  className={`flex items-center gap-2 px-2 py-1.5 rounded-btn text-xs ${
                    step.status === 'blocked' ? 'bg-surface-subtle' : ''
                  }`}
                >
                  {step.status === 'done' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
                  ) : step.status === 'blocked' ? (
                    <AlertCircle className="w-3.5 h-3.5 text-accent shrink-0" />
                  ) : (
                    <Circle className="w-3.5 h-3.5 text-content-tertiary shrink-0" />
                  )}
                  <span
                    className={
                      step.status === 'done'
                        ? 'text-content-secondary'
                        : 'text-content-primary font-medium'
                    }
                  >
                    {step.title}
                  </span>
                </div>
              ))}
            </div>

            {task.artifacts.length > 0 ? (
              <div className="border-t border-divider pt-3 flex flex-col gap-2">
                <span className="text-[11px] font-medium text-content-tertiary">任务产物 (ARTIFACTS)</span>
                <div className="flex flex-wrap gap-1.5">
                  {task.artifacts.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => {
                        if (a.path) {
                          setPreviewFilePath(a.path);
                          setLeftView('files');
                        }
                      }}
                      className="px-2 py-0.5 rounded-md text-[11px] font-mono bg-surface-subtle text-content-secondary hover:text-content-primary border border-divider"
                    >
                      {a.label}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </aside>
      </div>
    </div>
  );
}
