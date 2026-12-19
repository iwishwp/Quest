import { QuestClient, type ConnectionState } from '@quest/client';
import type {
  AgentRole,
  AgentRoleModelsResponse,
  AgentSession,
  ChannelBridgeInfo,
  ChannelMessage,
  GitLabProviderConfigView,
  QuestEvent,
  Task,
  TaskLink,
} from '@quest/protocol';
import {
  Blocks,
  Brain,
  Cpu,
  GitPullRequest,
  Kanban,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  Sun,
  User,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AgentIcon } from './components/AgentIcon';
import { CompactSelect } from './components/CompactSelect';
import { SettingsModal } from './components/SettingsModal';
import { TagPicker } from './components/TagPicker';
import { TaskBoard } from './components/TaskBoard';
import { TaskPanel } from './components/TaskPanel';

export function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [links, setLinks] = useState<TaskLink[]>([]);
  const [roles, setRoles] = useState<AgentRole[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [bridges, setBridges] = useState<ChannelBridgeInfo[]>([]);
  const [gitlabConfig, setGitlabConfig] = useState<GitLabProviderConfigView>({
    baseUrl: '',
    projectId: '',
    hasPersonalPat: false,
    roleBots: [],
  });
  const [showSettings, setShowSettings] = useState(false);
  const [messagesByTask, setMessagesByTask] = useState<Record<string, ChannelMessage[]>>({});
  const [streamingByTask, setStreamingByTask] = useState<Record<string, { messageId: string; text: string }>>({});
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [showNewModal, setShowNewModal] = useState(false);
  const [newTags, setNewTags] = useState<string[]>(['需求']);
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newRoleId, setNewRoleId] = useState('role-demo-bot');
  const [newModel, setNewModel] = useState('');
  const [newReasoningEffort, setNewReasoningEffort] = useState('');
  const [modelsByRole, setModelsByRole] = useState<Record<string, AgentRoleModelsResponse>>({});
  const [loadingModelsByRole, setLoadingModelsByRole] = useState<Record<string, boolean>>({});
  const [modelErrorByRole, setModelErrorByRole] = useState<Record<string, string>>({});
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const clientRef = useRef<QuestClient | null>(null);
  const modelsLoadedRef = useRef<Set<string>>(new Set());

  const loadRoleModels = useCallback(async (roleId: string, refresh = false) => {
    if (!roleId || !clientRef.current) return;
    if (!refresh && modelsLoadedRef.current.has(roleId)) return;
    modelsLoadedRef.current.add(roleId);
    setLoadingModelsByRole((prev) => ({ ...prev, [roleId]: true }));
    setModelErrorByRole((prev) => {
      if (!(roleId in prev)) return prev;
      const next = { ...prev };
      delete next[roleId];
      return next;
    });
    try {
      const catalog = await clientRef.current.getRoleModels(roleId, refresh);
      setModelsByRole((prev) => ({ ...prev, [roleId]: catalog }));
    } catch (err) {
      modelsLoadedRef.current.delete(roleId);
      setModelErrorByRole((prev) => ({
        ...prev,
        [roleId]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setLoadingModelsByRole((prev) => ({ ...prev, [roleId]: false }));
    }
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const applyEvent = useCallback((ev: QuestEvent) => {
    if (ev.type === 'snapshot') {
      setTasks(ev.snapshot.tasks);
      setLinks(ev.snapshot.links);
      setRoles(ev.snapshot.roles);
      setSessions(ev.snapshot.sessions);
      setBridges(ev.snapshot.bridges);
      setGitlabConfig(ev.snapshot.gitlabConfig);
      setMessagesByTask(ev.snapshot.messagesByTask);
      setStreamingByTask({});
      return;
    }
    if (ev.type === 'task.upserted') {
      setTasks((prev) => {
        const idx = prev.findIndex((t) => t.id === ev.task.id);
        if (idx === -1) return [ev.task, ...prev];
        const next = [...prev];
        next[idx] = ev.task;
        return next;
      });
      return;
    }
    if (ev.type === 'link.created') {
      setLinks((prev) => (prev.some((l) => l.id === ev.link.id) ? prev : [...prev, ev.link]));
      return;
    }
    if (ev.type === 'session.upserted') {
      setSessions((prev) => {
        const idx = prev.findIndex((s) => s.id === ev.session.id);
        if (idx === -1) return [...prev, ev.session];
        const next = [...prev];
        next[idx] = ev.session;
        return next;
      });
      if (ev.session.status !== 'working') {
        setStreamingByTask((prev) => {
          if (!(ev.session.taskId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.session.taskId];
          return next;
        });
      }
      return;
    }
    if (ev.type === 'message.delta') {
      setStreamingByTask((prev) => {
        const existing = prev[ev.taskId];
        const text = existing && existing.messageId === ev.messageId ? existing.text + ev.delta : ev.delta;
        return {
          ...prev,
          [ev.taskId]: { messageId: ev.messageId, text },
        };
      });
      return;
    }
    if (ev.type === 'message.appended') {
      if (ev.message.kind === 'agent' || ev.message.kind === 'system') {
        setStreamingByTask((prev) => {
          const next = { ...prev };
          delete next[ev.message.taskId];
          return next;
        });
      }
      setMessagesByTask((prev) => {
        const list = prev[ev.message.taskId] ?? [];
        if (list.some((m) => m.id === ev.message.id)) return prev;
        return { ...prev, [ev.message.taskId]: [...list, ev.message] };
      });
      return;
    }
    if (ev.type === 'approval.updated') {
      setMessagesByTask((prev) => {
        const list = prev[ev.taskId] ?? [];
        return {
          ...prev,
          [ev.taskId]: list.map((m) => (m.id === ev.messageId ? { ...m, approval: ev.approval } : m)),
        };
      });
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const bootRes = await fetch('/api/local-bootstrap');
        if (!bootRes.ok) throw new Error(`bootstrap failed (${bootRes.status})`);
        const { token } = (await bootRes.json()) as { token: string };
        if (cancelled) return;

        const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const client = new QuestClient({
          baseUrl: window.location.origin,
          wsUrl: `${wsProto}//${window.location.host}/ws`,
          token,
        });
        clientRef.current = client;
        client.onConnectionState(setConnectionState);
        client.onEvent(applyEvent);

        const snap = await client.getSnapshot();
        if (cancelled) return;
        setTasks(snap.tasks);
        setLinks(snap.links);
        setRoles(snap.roles);
        setSessions(snap.sessions);
        setBridges(snap.bridges);
        setGitlabConfig(snap.gitlabConfig);
        setMessagesByTask(snap.messagesByTask);
        setErrorBanner(null);
        client.connect();
      } catch (err) {
        if (!cancelled) {
          setErrorBanner(
            `无法连接 Quest Daemon（请先运行 npm run dev:daemon）：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    })();

    return () => {
      cancelled = true;
      clientRef.current?.disconnect();
    };
  }, [applyEvent]);

  useEffect(() => {
    if (showNewModal && newRoleId) {
      void loadRoleModels(newRoleId);
    }
  }, [showNewModal, newRoleId, loadRoleModels]);

  const handleCreateTask = async () => {
    if (!clientRef.current || !newTitle.trim()) return;
    const created = await clientRef.current.createTask({
      tags: newTags,
      title: newTitle.trim(),
      description: newDesc.trim(),
      roleId: newRoleId,
      ...(newModel ? { model: newModel } : {}),
      ...(newReasoningEffort ? { reasoningEffort: newReasoningEffort } : {}),
    });
    setNewTitle('');
    setNewDesc('');
    setNewTags(['需求']);
    setNewModel('');
    setNewReasoningEffort('');
    setShowNewModal(false);
    setActiveTaskId(created.id);
  };

  const newRole = roles.find((r) => r.id === newRoleId);
  const newRoleCatalog = modelsByRole[newRoleId];
  const newRoleModels = newRoleCatalog?.models ?? [];
  const defaultNewModel = newRoleModels.find((m) => m.isDefault) ?? newRoleModels[0];
  const effectiveNewModel =
    newRoleModels.find((m) => m.id === newModel) ?? defaultNewModel;
  const newRoleEfforts = effectiveNewModel?.supportedReasoningEfforts ?? [];
  const effectiveNewEffort =
    newRoleEfforts.find((ef) => ef.id === newReasoningEffort) ??
    newRoleEfforts.find((ef) => ef.id === effectiveNewModel?.defaultReasoningEffort) ??
    newRoleEfforts[0];

  const activeTask = activeTaskId ? tasks.find((t) => t.id === activeTaskId) ?? null : null;

  return (
    <div className="h-screen w-screen flex overflow-hidden bg-surface-bg text-content-primary">
      {/* QRI 280px Sidebar / 56px Collapsed Rail */}
      <aside
        className={`shrink-0 h-full bg-surface-panel border-r border-divider flex flex-col transition-all duration-150 ${
          sidebarCollapsed ? 'w-[56px] items-center py-3.5 gap-3' : 'w-[280px] p-3 gap-3'
        }`}
      >
        {sidebarCollapsed ? (
          <>
            <button
              type="button"
              onClick={() => {
                setActiveTaskId(null);
                setSidebarCollapsed(false);
              }}
              className="text-lg font-bold text-brand"
              title="Quest"
            >
              Q
            </button>
            <button
              type="button"
              onClick={() => setShowNewModal(true)}
              className="w-8 h-8 rounded-btn bg-brand text-white flex items-center justify-center hover:opacity-90"
              title="新任务"
            >
              <Plus className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setActiveTaskId(null)}
              className="w-9 h-9 rounded-btn bg-brand-subtle text-content-primary flex items-center justify-center"
              title="任务总览"
            >
              <Kanban className="w-[18px] h-[18px]" />
            </button>
            <div className="flex-1" />
            <button
              type="button"
              onClick={() => setSidebarCollapsed(false)}
              className="w-9 h-9 rounded-btn text-content-secondary hover:text-content-primary flex items-center justify-center"
              title="展开侧栏"
            >
              <PanelLeftOpen className="w-[18px] h-[18px]" />
            </button>
          </>
        ) : (
          <>
            <div className="flex items-center justify-between px-1">
              <div className="text-lg font-bold tracking-tight">
                <span className="text-brand">Q</span>
                <span className="text-content-primary">uest</span>
              </div>
              <button
                type="button"
                onClick={() => setSidebarCollapsed(true)}
                className="text-content-secondary hover:text-content-primary p-1"
                title="收起为 Rail"
              >
                <PanelLeftClose className="w-4 h-4" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => setShowNewModal(true)}
              className="w-full bg-brand text-white rounded-btn py-1.5 px-3 text-sm font-medium flex items-center justify-center gap-1.5 hover:opacity-90"
            >
              <Plus className="w-4 h-4" />
              <span>新任务</span>
            </button>

            <nav className="flex flex-col gap-0.5">
              <button
                type="button"
                onClick={() => setActiveTaskId(null)}
                className={`flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-sm ${
                  !activeTaskId
                    ? 'bg-brand-subtle text-content-primary font-medium'
                    : 'text-content-secondary hover:text-content-primary'
                }`}
              >
                <Kanban className="w-4 h-4" />
                <span>任务总览</span>
                <span className="ml-auto text-xs font-mono text-content-tertiary">{tasks.length}</span>
              </button>
              <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-sm text-content-tertiary">
                <GitPullRequest className="w-4 h-4" />
                <span>GitLab 工作台</span>
                <span className="ml-auto text-[10px] font-mono">M3</span>
              </div>
              <button
                type="button"
                onClick={() => setShowSettings(true)}
                className="flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-sm text-content-secondary hover:text-content-primary"
              >
                <MessageSquare className="w-4 h-4" />
                <span>通道与 Bot 设置</span>
                <span className="ml-auto text-[10px] font-mono text-content-tertiary">{bridges.length}</span>
              </button>
              <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-sm text-content-tertiary">
                <Blocks className="w-4 h-4" />
                <span>工具扩展</span>
                <span className="ml-auto text-[10px] font-mono">M3</span>
              </div>
            </nav>

            <div className="border-t border-divider" />

            <div className="flex-1 overflow-y-auto flex flex-col gap-1">
              <div className="px-2 py-1 text-[11px] font-medium text-content-tertiary">最近任务</div>
              {tasks.map((t) => {
                const dotClass =
                  t.status === 'waiting_human'
                    ? 'bg-accent'
                    : t.status === 'in_progress'
                      ? 'bg-info'
                      : t.status === 'done'
                        ? 'bg-success'
                        : 'bg-content-tertiary';
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setActiveTaskId(t.id)}
                    className={`text-left px-2.5 py-2 rounded-btn flex flex-col gap-0.5 ${
                      activeTaskId === t.id ? 'bg-surface-selected' : 'hover:bg-surface-subtle'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotClass}`} />
                      <span className="text-xs font-medium text-content-primary truncate">
                        {t.code} {t.title}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="border-t border-divider pt-2 flex items-center justify-between px-1">
              <div
                className="flex items-center gap-2 text-xs text-content-secondary min-w-0"
                title={connectionState === 'connected' ? '已连接本地服务' : '正在连接本地服务…'}
              >
                <span className="relative w-6 h-6 rounded-full bg-surface-subtle border border-divider flex items-center justify-center shrink-0">
                  <User className="w-3.5 h-3.5 text-content-secondary" />
                  <span
                    className={`absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full ring-2 ring-surface-panel ${
                      connectionState === 'connected' ? 'bg-success' : 'bg-accent'
                    }`}
                  />
                </span>
                <span className="truncate font-medium text-content-primary">本地用户</span>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
                  className="text-content-secondary hover:text-content-primary p-1"
                  title="切换明暗主题"
                >
                  {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
                </button>
                <button
                  type="button"
                  onClick={() => setShowSettings(true)}
                  className="text-content-secondary hover:text-content-primary p-1"
                  title="ChannelBridge 与 GitLab Bot 设置"
                >
                  <Settings className="w-4 h-4" />
                </button>
              </div>
            </div>
          </>
        )}
      </aside>

      {/* Main Content */}
      <main className="flex-1 min-w-0 h-full flex flex-col">
        {errorBanner ? (
          <div className="px-4 py-2 bg-danger-light text-danger text-xs border-b border-divider">
            {errorBanner}
          </div>
        ) : null}

        <TaskBoard
          tasks={tasks}
          links={links}
          roles={roles}
          sessions={sessions}
          onSelectTask={(id) => setActiveTaskId(id)}
          onOpenNewTask={() => setShowNewModal(true)}
        />

        {/* Centered Floating Task Panel (nearly Quest size) */}
        {activeTask ? (
          <div
            className="fixed inset-0 z-40 bg-content-primary/25 flex items-center justify-center p-3 md:p-6"
            onClick={(e) => {
              if (e.target === e.currentTarget) setActiveTaskId(null);
            }}
          >
            <div className="w-[95vw] max-w-[1360px] h-[91vh] bg-surface-bg border border-divider rounded-card shadow-lg overflow-hidden flex">
              <TaskPanel
                key={activeTask.id}
                task={activeTask}
                allTasks={tasks}
                links={links}
                roles={roles}
                sessions={sessions.filter((s) => s.taskId === activeTask.id)}
                modelsByRole={modelsByRole}
                loadingModelsByRole={loadingModelsByRole}
                modelErrorByRole={modelErrorByRole}
                onLoadRoleModels={loadRoleModels}
                onUpdateSessionConfig={async (roleId, config) => {
                  if (!clientRef.current) return;
                  await clientRef.current.updateSessionConfig(activeTask.id, { roleId, ...config });
                }}
                messages={messagesByTask[activeTask.id] ?? []}
                streamingText={streamingByTask[activeTask.id]?.text ?? ''}
                onCollapse={() => setActiveTaskId(null)}
                onSelectTask={(id) => setActiveTaskId(id)}
                onSpawnDownstream={async (input) => {
                  if (!clientRef.current) return;
                  const { task: spawned } = await clientRef.current.spawnDownstreamTask(activeTask.id, input);
                  setActiveTaskId(spawned.id);
                }}
                onStartConsensus={async (topic, roleIds) => {
                  if (!clientRef.current) return;
                  await clientRef.current.startConsensus(activeTask.id, { topic, roleIds, maxRounds: 2 });
                }}
                onCreateWorktree={async () => {
                  if (!clientRef.current) return;
                  await clientRef.current.createWorktree(activeTask.id);
                }}
                onArchiveWorktree={async () => {
                  if (!clientRef.current) return;
                  await clientRef.current.archiveWorktree(activeTask.id);
                }}
                onLoadFileTree={async (id) => {
                  if (!clientRef.current) return { root: '', tree: [] };
                  return clientRef.current.getFileTree(id);
                }}
                onReadFile={async (id, p) => {
                  if (!clientRef.current) throw new Error('Not connected');
                  return clientRef.current.readFile(id, p);
                }}
                onLoadDiff={async (id) => {
                  if (!clientRef.current) return { diff: '' };
                  return clientRef.current.getGitDiff(id);
                }}
                onInterrupt={async (roleId, turnId) => {
                  if (!clientRef.current) throw Error('Not connected');
                  await clientRef.current.interrupt(activeTask.id, roleId, turnId);
                }}
                onSendMessage={async (content, targetRoleId, steerTurnId) => {
                  if (!clientRef.current) return;
                  await clientRef.current.sendMessage(activeTask.id, { content, targetRoleId, steerTurnId });
                }}
                onResolveApproval={async (messageId, approved) => {
                  if (!clientRef.current) return;
                  await clientRef.current.resolveApproval(activeTask.id, messageId, { approved });
                }}
              />
            </div>
          </div>
        ) : null}
      </main>

      {/* Settings Modal (ChannelBridges & GitLab Bot Credentials) */}
      {showSettings ? (
        <SettingsModal
          bridges={bridges}
          gitlabConfig={gitlabConfig}
          onSaveGitLab={async (input) => {
            if (!clientRef.current) return;
            const updated = await clientRef.current.saveGitLabConfig(input);
            setGitlabConfig(updated);
          }}
          onClose={() => setShowSettings(false)}
        />
      ) : null}

      {/* New Task Modal */}
      {showNewModal ? (
        <div className="fixed inset-0 bg-content-primary/20 flex items-center justify-center p-4 z-50">
          <div className="w-full max-w-md bg-surface-card border border-divider rounded-card shadow-lg p-5 flex flex-col gap-3.5">
            <h3 className="text-base font-medium text-content-primary">新建任务</h3>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">标签（可多选或自定义）</label>
              <TagPicker tags={newTags} onChange={setNewTags} />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">任务标题</label>
              <input
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="例如：确定导出功能 Spec 与交互 Demo"
                className="border border-divider rounded-md px-3 py-1.5 text-sm bg-surface-bg text-content-primary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">任务描述</label>
              <textarea
                rows={3}
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder="补充上下文、验收标准或约束…"
                className="border border-divider rounded-md px-3 py-1.5 text-sm bg-surface-bg text-content-primary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">选择 Agent</label>
              <CompactSelect
                ariaLabel="新任务 Agent"
                variant="field"
                placement="bottom"
                menuMinWidth="w-full"
                icon={<AgentIcon roleId={newRoleId} runtimeKind={newRole?.runtimeKind} />}
                value={newRoleId}
                displayLabel={newRole?.name ?? newRoleId}
                options={roles.map((r) => ({
                  value: r.id,
                  label: r.name,
                  icon: <AgentIcon roleId={r.id} runtimeKind={r.runtimeKind} />,
                }))}
                onChange={(nextRoleId) => {
                  setNewRoleId(nextRoleId);
                  setNewModel('');
                  setNewReasoningEffort('');
                }}
              />
            </div>
            {loadingModelsByRole[newRoleId] && newRoleModels.length === 0 ? (
              <div className="text-xs text-content-tertiary">正在加载模型列表…</div>
            ) : newRoleModels.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="flex flex-col gap-1">
                  <label className="text-xs text-content-secondary">模型</label>
                  <CompactSelect
                    ariaLabel="新任务模型"
                    variant="field"
                    placement="bottom"
                    menuMinWidth="w-full"
                    icon={<Cpu className="w-3.5 h-3.5" />}
                    value={newModel}
                    displayLabel={effectiveNewModel?.displayName ?? '默认'}
                    options={[
                      {
                        value: '',
                        label: '跟随默认',
                        badge: defaultNewModel?.displayName,
                      },
                      ...newRoleModels.map((m) => ({
                        value: m.id,
                        label: m.displayName,
                        badge: m.isDefault ? '默认' : undefined,
                      })),
                    ]}
                    onChange={(nextModelId) => {
                      setNewModel(nextModelId);
                      const nextModelObj =
                        newRoleModels.find((m) => m.id === nextModelId) ??
                        newRoleModels.find((m) => m.isDefault) ??
                        newRoleModels[0];
                      const supported = nextModelObj?.supportedReasoningEfforts ?? [];
                      if (newReasoningEffort && !supported.some((ef) => ef.id === newReasoningEffort)) {
                        setNewReasoningEffort('');
                      }
                    }}
                  />
                </div>
                {newRoleEfforts.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <label className="text-xs text-content-secondary">思考档位</label>
                    <CompactSelect
                      ariaLabel="新任务思考档位"
                      variant="field"
                      placement="bottom"
                      menuMinWidth="w-full"
                      icon={<Brain className="w-3.5 h-3.5" />}
                      value={newReasoningEffort}
                      displayLabel={effectiveNewEffort?.label ?? '默认'}
                      options={[
                        {
                          value: '',
                          label: '跟随默认',
                          badge: newRoleEfforts.find((ef) => ef.id === effectiveNewModel?.defaultReasoningEffort)?.label,
                        },
                        ...newRoleEfforts.map((ef) => ({
                          value: ef.id,
                          label: ef.label,
                          description: ef.description,
                        })),
                      ]}
                      onChange={(nextEffort) => setNewReasoningEffort(nextEffort)}
                    />
                  </div>
                ) : null}
              </div>
            ) : modelErrorByRole[newRoleId] ? (
              <div className="text-[11px] text-content-tertiary">
                模型列表加载失败，将使用默认模型（{modelErrorByRole[newRoleId]}）
              </div>
            ) : null}
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowNewModal(false)}
                className="border border-divider rounded-btn px-3.5 py-1.5 text-sm text-content-secondary hover:text-content-primary"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!newTitle.trim()}
                onClick={() => void handleCreateTask()}
                className="bg-content-primary text-surface-bg rounded-btn px-4 py-1.5 text-sm font-medium hover:opacity-90 disabled:opacity-40"
              >
                创建并进入
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
