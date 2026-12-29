import type { ChangeControls } from './ChangeApprovals';
import type {
  AgentProfileRuntimeKind,
  AgentRoleModelsResponse,
  AgentSession,
  AssistantConfig,
  AssistantConversation,
  AssistantState,
  ChannelMessage,
  ChannelMessageQuote,
  Project,
  SendAssistantMessageInput,
} from '@quest/protocol';
import {
  AlertTriangle,
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderGit2,
  Loader2,
  MessageSquare,
  Plus,
  Quote,
  RefreshCw,
  RotateCcw,
  Send,
  Settings2,
  ShieldCheck,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { getBaseAgentLabel } from '../utils/agentProfiles';
import { AssistantDispatchPanel, type DispatchControls } from './AssistantDispatchPanel';
import { visibleReports } from '../utils/assistantReports';
import { ReportSidebar, ReportDetail, type ReportControls, type ReportDraft } from './AssistantReports';
import { AgentIcon } from './AgentIcon';
import { ModelConfigControls } from './ModelConfigControls';
import type { MemberStreamingEntry } from './TaskPanel';

export interface AssistantWorkspaceProps {
  assistant: AssistantState;
  changeControls: ChangeControls;
  reportControls: ReportControls;
  dispatchControls: DispatchControls;
  projects: Project[];
  activeConversationId: string;
  onSelectConversation: (conversationId: string) => void;
  draftsByConversation: Record<string, string>;
  onChangeDraft: (conversationId: string, value: string) => void;
  onClearDraftIfUnchanged: (conversationId: string, expectedDraft: string) => void;
  quotesByConversation: Record<string, ChannelMessageQuote[]>;
  onChangeQuotes: (conversationId: string, quotes: ChannelMessageQuote[]) => void;
  onClearQuotesIfUnchanged: (conversationId: string, expectedQuoteIds: string[]) => void;
  streamingByConversation: Record<string, MemberStreamingEntry>;
  modelsCatalog?: AgentRoleModelsResponse;
  loadingModels?: boolean;
  modelsError?: string;
  onLoadModels: (refresh?: boolean) => void;
  onSetupAssistant: (input: { name: string; runtimeKind: AgentProfileRuntimeKind }) => Promise<void>;
  onUpdateProfile: (input: {
    name: string;
    runtimeKind: AgentProfileRuntimeKind;
    expectedRevision: number;
  }) => Promise<void>;
  onCreateTopic: (input: { title: string; projectIds: string[] }) => Promise<AssistantConversation>;
  onUpdateConversation: (
    conversationId: string,
    input: { title?: string; projectIds?: string[] },
  ) => Promise<void>;
  onArchiveConversation: (conversationId: string) => Promise<void>;
  onSendMessage: (
    conversationId: string,
    input: Omit<SendAssistantMessageInput, 'clientMsgId'> & { clientMsgId?: string },
  ) => Promise<void>;
  onUpdateSessionConfig: (
    conversationId: string,
    input: { model?: string; reasoningEffort?: string },
  ) => Promise<void>;
  onInterrupt: (conversationId: string, turnId: string) => Promise<void>;
  onRetryResume: (conversationId: string) => Promise<void>;
  onReopenSession: (conversationId: string, expectedExternalSessionId: string) => Promise<void>;
}

const RESTRICTION_LABELS: Record<string, string> = {
  disabled_shell_tool: '禁用 Shell',
  disabled_unified_exec: '禁用命令执行',
  read_only_sandbox: '只读沙箱',
  never_approval_policy: '禁止提权',
  disabled_inherited_mcp_and_plugins: '禁用外部 MCP/插件',
  isolated_cwd: '独立隔离目录',
};

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function AssistantWorkspace({
  assistant,
  changeControls,
  reportControls,
  dispatchControls,
  projects,
  activeConversationId,
  onSelectConversation,
  draftsByConversation,
  onChangeDraft,
  onClearDraftIfUnchanged,
  quotesByConversation,
  onChangeQuotes,
  onClearQuotesIfUnchanged,
  streamingByConversation,
  modelsCatalog,
  loadingModels,
  modelsError,
  onLoadModels,
  onSetupAssistant,
  onUpdateProfile,
  onCreateTopic,
  onUpdateConversation,
  onArchiveConversation,
  onSendMessage,
  onUpdateSessionConfig,
  onInterrupt,
  onRetryResume,
  onReopenSession,
}: AssistantWorkspaceProps) {
  const { config, capabilities, conversations, sessions, messagesByConversation } = assistant;

  // First-time setup state
  const firstSupported = useMemo(
    () => capabilities.find((c) => c.supported)?.runtimeKind ?? null,
    [capabilities],
  );
  const [setupName, setSetupName] = useState('个人助理');
  const [setupRuntime, setSetupRuntime] = useState<AgentProfileRuntimeKind | null>(firstSupported);
  const [setupSubmitting, setSetupSubmitting] = useState(false);
  const [setupError, setSetupError] = useState<string | null>(null);

  // Create topic modal state
  const [showNewTopic, setShowNewTopic] = useState(false);
  const [newTopicTitle, setNewTopicTitle] = useState('');
  const [newTopicProjectIds, setNewTopicProjectIds] = useState<string[]>([]);
  const [creatingTopic, setCreatingTopic] = useState(false);
  const [topicError, setTopicError] = useState<string | null>(null);

  // Edit profile modal state
  const [showProfileEdit, setShowProfileEdit] = useState(false);
  const [editProfileName, setEditProfileName] = useState('');
  const [editProfileRuntime, setEditProfileRuntime] = useState<AgentProfileRuntimeKind>('codex');
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);

  // Topic project association popover state
  const [showProjectPicker, setShowProjectPicker] = useState(false);
  const [savingProjects, setSavingProjects] = useState(false);

  // Archive & reopen confirmation states
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [showArchivedList, setShowArchivedList] = useState(false);
  const [confirmReopenId, setConfirmReopenId] = useState<string | null>(null);
  const [recoveringAction, setRecoveringAction] = useState<'retry' | 'reopen' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sending, setSending] = useState(() => new Set<string>());
  const [sendErrors, setSendErrors] = useState<Record<string, string>>({});
  const [sidebar, setSidebar] = useState(() => window.matchMedia('(min-width: 1280px)').matches);
  const [selection, setSelection] = useState<{ conversation: string; id: string }>();
  const [reportDrafts, setReportDrafts] = useState<Record<string, ReportDraft>>({});
  const edits = useRef(new Map<string, number>());
  const follow = useRef(true);

  const [dispatchView, setDispatchView] = useState<{ conversationId: string; sourceId?: string } | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!setupRuntime && firstSupported) {
      setSetupRuntime(firstSupported);
    }
  }, [firstSupported, setupRuntime]);

  useEffect(() => {
    if (config) {
      onLoadModels(false);
    }
  }, [config, onLoadModels]);

  // Global Esc handler for sub-modals
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === 'Escape' && !e.defaultPrevented) {
        if (showNewTopic) {
          e.preventDefault();
          setShowNewTopic(false);
        } else if (showProfileEdit) {
          e.preventDefault();
          setShowProfileEdit(false);
        } else if (showProjectPicker) {
          e.preventDefault();
          setShowProjectPicker(false);
        } else if (sidebar && window.matchMedia('(max-width: 1279px)').matches) {
          e.preventDefault();
          setSidebar(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showNewTopic, showProfileEdit, showProjectPicker, sidebar]);

  const defaultConv = useMemo(
    () => conversations.find((c) => c.kind === 'default') ?? null,
    [conversations],
  );
  const activeTopics = useMemo(
    () => conversations.filter((c) => c.kind === 'topic' && c.status === 'active'),
    [conversations],
  );
  const archivedTopics = useMemo(
    () => conversations.filter((c) => c.kind === 'topic' && c.status === 'archived'),
    [conversations],
  );

  const activeConv = useMemo(() => {
    return (
      conversations.find((c) => c.id === activeConversationId) ??
      defaultConv ??
      conversations[0] ??
      null
    );
  }, [conversations, activeConversationId, defaultConv]);

  const activeSession: AgentSession | undefined = useMemo(
    () => (activeConv ? sessions.find((s) => s.taskId === activeConv.id) : undefined),
    [sessions, activeConv],
  );

  const activeMessages: ChannelMessage[] = useMemo(
    () => (activeConv ? messagesByConversation[activeConv.id] ?? [] : []),
    [messagesByConversation, activeConv],
  );

  const activeStreaming = activeConv ? streamingByConversation[activeConv.id] : undefined;
  const activeDraft = activeConv ? draftsByConversation[activeConv.id] ?? '' : '';
  const activeQuotes = activeConv ? quotesByConversation[activeConv.id] ?? [] : [];

  useEffect(() => {
    setActionError(null);
    setConfirmArchiveId(null);
    setConfirmReopenId(null);
    setDispatchView(null);
    setShowProjectPicker(false);
  }, [activeConv?.id]);

  const approvals = activeConv?.kind === 'default' ? changeControls : undefined;
  const openChanges = approvals?.changes.filter((c) => c.status !== 'merged').length ?? 0;
  const showReports = assistant.reports || approvals?.changes.length;
  const reports = useMemo(() => visibleReports(assistant, activeConv), [assistant.reports, activeConv]);
  const selected = selection && selection.conversation === activeConv?.id
    ? reports.find((r) => r.id === selection.id) : undefined;
  const draftKey = JSON.stringify([activeConv?.id, selected?.id,
    selected?.kind === 'progress' ? selected.taskId : selected?.revision]);
  const lastMessage = activeMessages.at(-1);
  useEffect(() => {
    follow.current = true;
    const list = messagesEndRef.current?.parentElement;
    if (list) list.scrollTop = list.scrollHeight;
  }, [activeConv?.id]);
  useEffect(() => {
    const list = messagesEndRef.current?.parentElement;
    if (list && follow.current && !activeDraft && !selected && (activeStreaming || lastMessage?.kind !== 'system')) {
      list.scrollTop = list.scrollHeight;
    }
  }, [lastMessage?.id, activeStreaming?.text]);

  const projectById = useMemo(() => {
    const map = new Map<string, Project>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  // First-time Setup Flow
  if (!config) {
    return (
      <div className="flex-1 min-w-0 h-full overflow-y-auto bg-surface-bg flex items-center justify-center p-6">
        <div className="w-full max-w-xl bg-surface-card border border-divider rounded-card p-6 flex flex-col gap-5">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-card bg-brand-subtle text-brand flex items-center justify-center shrink-0">
              <Sparkles className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h1 className="text-base font-semibold text-content-primary">启用个人助理</h1>
              <p className="text-xs text-content-secondary mt-1 leading-relaxed">
                个人助理拥有独立的 AgentProfile（不复用开发或审查身份），由运行时强制限制 Shell
                与业务代码写入；默认对话长期保留，并支持按需创建关联零或多个项目的专题。
              </p>
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="assistant-setup-name" className="text-xs font-medium text-content-primary">
              助理显示名称
            </label>
            <input
              id="assistant-setup-name"
              type="text"
              value={setupName}
              onChange={(e) => setSetupName(e.target.value)}
              maxLength={64}
              placeholder="个人助理"
              className="w-full rounded-md border border-divider bg-surface-well px-3 py-2 text-sm text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
            />
          </div>

          <div className="flex flex-col gap-2">
            <div className="text-xs font-medium text-content-primary">选择受限 BaseAgent 基座</div>
            <div className="flex flex-col gap-2">
              {capabilities.map((cap) => {
                const selected = setupRuntime === cap.runtimeKind;
                return (
                  <button
                    key={cap.runtimeKind}
                    type="button"
                    disabled={!cap.supported}
                    onClick={() => cap.supported && setSetupRuntime(cap.runtimeKind)}
                    className={`text-left rounded-card border p-3 transition-colors flex flex-col gap-1.5 ${
                      !cap.supported
                        ? 'border-divider bg-surface-subtle/60 opacity-70 cursor-not-allowed'
                        : selected
                          ? 'border-brand bg-brand-subtle'
                          : 'border-divider bg-surface-bg hover:bg-surface-subtle'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <AgentIcon runtimeKind={cap.runtimeKind} className="w-4 h-4 shrink-0" />
                      <span className="text-sm font-medium text-content-primary truncate">
                        {getBaseAgentLabel(cap.runtimeKind)}
                      </span>
                      {cap.supported ? (
                        <span className="ml-auto inline-flex items-center gap-1 rounded-md bg-surface-subtle border border-divider px-1.5 py-0.5 text-[11px] text-success shrink-0">
                          <ShieldCheck className="w-3 h-3" />
                          <span>支持运行时硬限制</span>
                        </span>
                      ) : (
                        <span className="ml-auto rounded-md bg-surface-subtle border border-divider px-1.5 py-0.5 text-[11px] text-content-tertiary shrink-0">
                          已安全禁用
                        </span>
                      )}
                    </div>
                    {cap.supported ? (
                      <div className="flex flex-wrap gap-1.5 pl-6">
                        {cap.enforcedRestrictions.map((key) => (
                          <span
                            key={key}
                            className="rounded-md bg-surface-card border border-divider px-1.5 py-0.5 text-[11px] text-content-secondary"
                          >
                            {RESTRICTION_LABELS[key] ?? key}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-content-secondary pl-6 leading-relaxed">
                        {cap.disabledReason}
                      </p>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {setupError ? (
            <div
              role="alert"
              className="rounded-md border border-divider bg-danger-light px-3 py-2 text-xs text-danger"
            >
              {setupError}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={!setupRuntime || setupSubmitting}
              onClick={async () => {
                if (!setupRuntime) return;
                setSetupSubmitting(true);
                setSetupError(null);
                try {
                  await onSetupAssistant({
                    name: setupName.trim() || '个人助理',
                    runtimeKind: setupRuntime,
                  });
                } catch (err) {
                  setSetupError(err instanceof Error ? err.message : String(err));
                } finally {
                  setSetupSubmitting(false);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-btn bg-brand text-white px-4 py-2 text-sm font-medium hover:opacity-90 disabled:opacity-50"
            >
              {setupSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
              <span>启用个人助理</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  const dispatches = (assistant.dispatches ?? [])
    .filter((d) => activeConv?.kind === 'default' || d.conversationId === activeConv?.id)
    .sort((a, b) => b.createdAt - a.createdAt);
  const showingDispatch = Boolean(dispatchView && dispatchView.conversationId === activeConv?.id);
  const isBusy = activeSession?.status === 'working' || sending.has(activeConv?.id ?? '');
  const isArchived = activeConv?.status === 'archived';
  const hasRecoveryError = Boolean(activeSession?.recoveryError);

  const markEdit = (id: string) => edits.current.set(id, (edits.current.get(id) ?? 0) + 1);
  const handleSend = async () => {
    if (!activeConv || isArchived || isBusy || hasRecoveryError) return;
    const sentConvId = activeConv.id;
    const sentDraft = activeDraft;
    const text = sentDraft.trim();
    if (!text) return;
    const version = edits.current.get(sentConvId);
    setSending((prev) => new Set(prev).add(sentConvId));
    setSendErrors((prev) => ({ ...prev, [sentConvId]: '' }));
    setActionError(null);
    const quoteIds = activeQuotes.map((q) => q.messageId);
    try {
      await onSendMessage(sentConvId, {
        content: text,
        ...(quoteIds.length > 0 ? { quoteMessageIds: quoteIds } : {}),
        ...(activeSession?.model ? { model: activeSession.model } : {}),
        ...(activeSession?.reasoningEffort ? { reasoningEffort: activeSession.reasoningEffort } : {}),
      });
      if (!mountedRef.current || edits.current.get(sentConvId) !== version) return;
      onClearDraftIfUnchanged(sentConvId, sentDraft);
      onClearQuotesIfUnchanged(sentConvId, quoteIds);
    } catch (err) {
      if (!mountedRef.current) return;
      setSendErrors((prev) => ({ ...prev, [sentConvId]: err instanceof Error ? err.message : String(err) }));
    } finally {
      if (mountedRef.current) {
        setSending((prev) => {
          const next = new Set(prev);
          next.delete(sentConvId);
          return next;
        });
      }
    }
  };

  const openProfileEditor = (current: AssistantConfig) => {
    setEditProfileName(current.profile.name);
    setEditProfileRuntime(current.profile.runtimeKind);
    setProfileError(null);
    setShowProfileEdit(true);
  };

  const toggleQuote = (msg: ChannelMessage) => {
    if (!activeConv || isArchived) return;
    markEdit(activeConv.id);
    const exists = activeQuotes.some((q) => q.messageId === msg.id);
    if (exists) {
      onChangeQuotes(
        activeConv.id,
        activeQuotes.filter((q) => q.messageId !== msg.id),
      );
    } else {
      onChangeQuotes(activeConv.id, [
        ...activeQuotes,
        {
          messageId: msg.id,
          authorId: msg.authorId,
          authorName: msg.authorName,
          kind: msg.kind,
          excerpt: msg.content.slice(0, 120),
          createdAt: msg.createdAt,
        },
      ]);
    }
  };

  return (
    <div className="relative flex-1 min-w-0 h-full flex overflow-hidden bg-surface-bg">
      {/* Assistant Conversation List Pane */}
      <section
        aria-label="个人助理对话列表"
        className="w-[248px] shrink-0 h-full border-r border-divider bg-surface-panel flex flex-col"
      >
        {/* Identity Header */}
        <div className="p-3 border-b border-divider flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-btn bg-brand-subtle text-brand flex items-center justify-center shrink-0">
            <AgentIcon runtimeKind={config.profile.runtimeKind} className="w-4 h-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-content-primary truncate">
              {config.profile.name}
            </div>
            <div className="text-[11px] text-content-tertiary truncate">
              {getBaseAgentLabel(config.profile.runtimeKind)} · 只读受限
            </div>
          </div>
          <button
            type="button"
            onClick={() => openProfileEditor(config)}
            aria-label="配置个人助理身份"
            title="配置个人助理身份"
            className="p-1 rounded-btn text-content-secondary hover:text-content-primary hover:bg-surface-subtle shrink-0"
          >
            <Settings2 className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-2 flex flex-col gap-3">
          {/* Default Conversation */}
          {defaultConv ? (
            <div className="flex flex-col gap-1">
              <div className="px-2 text-[11px] font-medium text-content-tertiary">长期对话</div>
              <button
                type="button"
                onClick={() => onSelectConversation(defaultConv.id)}
                className={`w-full text-left px-2.5 py-2 rounded-btn flex items-center gap-2 text-xs min-w-0 ${
                  activeConv?.id === defaultConv.id
                    ? 'bg-brand-subtle text-content-primary font-medium'
                    : 'text-content-secondary hover:text-content-primary hover:bg-surface-subtle'
                }`}
              >
                <MessageSquare className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{defaultConv.title}</span>
                {draftsByConversation[defaultConv.id]?.trim() ? (
                  <span className="ml-auto text-[10px] text-accent shrink-0">草稿</span>
                ) : null}
              </button>
            </div>
          ) : null}

          {/* Active Topics */}
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between px-2">
              <span className="text-[11px] font-medium text-content-tertiary">
                专题 ({activeTopics.length})
              </span>
              <button
                type="button"
                onClick={() => {
                  setNewTopicTitle('');
                  setNewTopicProjectIds([]);
                  setTopicError(null);
                  setShowNewTopic(true);
                }}
                aria-label="新建专题"
                title="新建专题"
                className="inline-flex items-center gap-0.5 rounded-btn px-1.5 py-0.5 text-[11px] text-content-secondary hover:text-content-primary hover:bg-surface-subtle"
              >
                <Plus className="w-3 h-3" />
                <span>新建</span>
              </button>
            </div>

            {activeTopics.length === 0 ? (
              <div className="px-2.5 py-2 text-[11px] text-content-tertiary">
                暂无专题，点击上方「新建」可按主题展开独立会话。
              </div>
            ) : (
              activeTopics.map((topic) => {
                const selected = activeConv?.id === topic.id;
                const hasDraft = Boolean(draftsByConversation[topic.id]?.trim());
                return (
                  <button
                    key={topic.id}
                    type="button"
                    onClick={() => onSelectConversation(topic.id)}
                    className={`w-full text-left px-2.5 py-2 rounded-btn flex flex-col gap-1 min-w-0 ${
                      selected
                        ? 'bg-brand-subtle text-content-primary font-medium'
                        : 'text-content-secondary hover:text-content-primary hover:bg-surface-subtle'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs truncate">{topic.title}</span>
                      {hasDraft ? (
                        <span className="ml-auto text-[10px] text-accent shrink-0">草稿</span>
                      ) : null}
                    </div>
                    {topic.projectIds.length > 0 ? (
                      <div className="text-[10px] text-content-tertiary truncate">
                        关联 {topic.projectIds.length} 个项目
                      </div>
                    ) : null}
                  </button>
                );
              })
            )}
          </div>

          {/* Archived Topics */}
          {archivedTopics.length > 0 ? (
            <div className="flex flex-col gap-1 border-t border-divider pt-2">
              <button
                type="button"
                onClick={() => setShowArchivedList((v) => !v)}
                className="flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-content-tertiary hover:text-content-secondary"
              >
                {showArchivedList ? (
                  <ChevronDown className="w-3 h-3 shrink-0" />
                ) : (
                  <ChevronRight className="w-3 h-3 shrink-0" />
                )}
                <span>已归档专题 ({archivedTopics.length})</span>
              </button>
              {showArchivedList
                ? archivedTopics.map((topic) => (
                    <button
                      key={topic.id}
                      type="button"
                      onClick={() => onSelectConversation(topic.id)}
                      className={`w-full text-left px-2.5 py-1.5 rounded-btn flex items-center gap-1.5 text-xs min-w-0 ${
                        activeConv?.id === topic.id
                          ? 'bg-surface-selected text-content-primary font-medium'
                          : 'text-content-tertiary hover:text-content-secondary hover:bg-surface-subtle'
                      }`}
                    >
                      <Archive className="w-3 h-3 shrink-0" />
                      <span className="truncate">{topic.title}</span>
                    </button>
                  ))
                : null}
            </div>
          ) : null}
        </div>
      </section>

      {/* Main Conversation Chat Area */}
      <section className="flex-1 min-w-0 h-full flex flex-col bg-surface-inset">
        {activeConv ? (
          <>
            {/* Conversation Header */}
            <header className="px-5 py-3 bg-surface-chrome border-b border-divider flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <h2 className="text-sm font-semibold text-content-primary truncate">
                  {activeConv.title}
                </h2>
                <span className="rounded-md bg-surface-subtle border border-divider px-1.5 py-0.5 text-[11px] text-content-secondary shrink-0">
                  {activeConv.kind === 'default'
                    ? '默认对话'
                    : activeConv.status === 'archived'
                      ? '已归档专题'
                      : '专题'}
                </span>
                <span className="inline-flex items-center gap-1 rounded-md bg-surface-subtle border border-divider px-1.5 py-0.5 text-[11px] text-success shrink-0">
                  <ShieldCheck className="w-3 h-3" />
                  <span>禁 Shell · 只读</span>
                </span>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {showReports ? (
                  <button type="button" aria-expanded={sidebar} onClick={() => setSidebar(!sidebar)}
                    className="rounded-btn border border-divider px-2.5 py-1 text-xs text-content-primary hover:bg-surface-subtle">
                    回报 ({reports.filter((r) => r.status === 'open').length + openChanges})
                  </button>
                ) : <span className="text-xs text-content-secondary">服务未提供回报</span>}
                <button type="button" onClick={() => setDispatchView({ conversationId: activeConv.id })}
                  className="rounded-btn border border-divider bg-surface-card px-2.5 py-1 text-xs text-content-primary hover:bg-surface-subtle">
                  委派记录 ({dispatches.length})
                </button>
                {activeConv.kind === 'topic' && activeConv.status === 'active' ? (
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setShowProjectPicker((v) => !v)}
                      className="inline-flex items-center gap-1.5 rounded-btn border border-divider bg-surface-card px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary hover:bg-surface-subtle"
                    >
                      <Folder className="w-3.5 h-3.5" />
                      <span>
                        关联项目
                        {activeConv.projectIds.length > 0 ? ` (${activeConv.projectIds.length})` : ''}
                      </span>
                    </button>
                    {showProjectPicker ? (
                      <div className="absolute right-0 mt-1.5 w-72 rounded-card border border-divider bg-surface-card shadow-lg p-3 z-30 flex flex-col gap-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-medium text-content-primary">关联项目</span>
                          <button
                            type="button"
                            onClick={() => setShowProjectPicker(false)}
                            aria-label="关闭项目关联"
                            className="p-0.5 text-content-tertiary hover:text-content-primary"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <p className="text-[11px] text-content-tertiary leading-relaxed">
                          仅用于专题归类，不会自动授予任何项目读写或操作权限。
                        </p>
                        {projects.length === 0 ? (
                          <div className="text-xs text-content-tertiary py-2">暂无已绑定项目</div>
                        ) : (
                          <div className="max-h-48 overflow-y-auto flex flex-col gap-1">
                            {projects.map((proj) => {
                              const checked = activeConv.projectIds.includes(proj.id);
                              return (
                                <button
                                  key={proj.id}
                                  type="button"
                                  disabled={savingProjects}
                                  onClick={async () => {
                                    setSavingProjects(true);
                                    setActionError(null);
                                    const nextIds = checked
                                      ? activeConv.projectIds.filter((id) => id !== proj.id)
                                      : [...activeConv.projectIds, proj.id];
                                    try {
                                      await onUpdateConversation(activeConv.id, { projectIds: nextIds });
                                    } catch (err) {
                                      setActionError(err instanceof Error ? err.message : String(err));
                                    } finally {
                                      setSavingProjects(false);
                                    }
                                  }}
                                  className="flex items-center gap-2 px-2 py-1.5 rounded-btn text-left text-xs hover:bg-surface-subtle min-w-0"
                                >
                                  <span
                                    className={`w-4 h-4 rounded-md border flex items-center justify-center shrink-0 ${
                                      checked
                                        ? 'border-brand bg-brand text-white'
                                        : 'border-divider bg-surface-bg'
                                    }`}
                                  >
                                    {checked ? <Check className="w-3 h-3" /> : null}
                                  </span>
                                  {proj.isGitRepo ? (
                                    <FolderGit2 className="w-3.5 h-3.5 text-content-secondary shrink-0" />
                                  ) : (
                                    <Folder className="w-3.5 h-3.5 text-content-secondary shrink-0" />
                                  )}
                                  <span className="truncate text-content-primary">{proj.name}</span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {activeConv.kind === 'topic' && activeConv.status === 'active' ? (
                  confirmArchiveId === activeConv.id ? (
                    <div className="inline-flex items-center gap-1.5 rounded-btn border border-divider bg-surface-card px-2 py-1 text-xs">
                      <span className="text-content-secondary">确认归档？不影响任务</span>
                      <button
                        type="button"
                        disabled={archiving}
                        onClick={async () => {
                          setArchiving(true);
                          setActionError(null);
                          try {
                            await onArchiveConversation(activeConv.id);
                            setConfirmArchiveId(null);
                          } catch (err) {
                            setActionError(err instanceof Error ? err.message : String(err));
                          } finally {
                            setArchiving(false);
                          }
                        }}
                        className="rounded-btn bg-content-primary text-surface-bg px-2 py-0.5 text-[11px] font-medium hover:opacity-90 disabled:opacity-50"
                      >
                        确认
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmArchiveId(null)}
                        className="rounded-btn border border-divider px-2 py-0.5 text-[11px] text-content-secondary hover:text-content-primary"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmArchiveId(activeConv.id)}
                      className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-card px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary hover:bg-surface-subtle disabled:opacity-50"
                    >
                      <Archive className="w-3.5 h-3.5" />
                      <span>归档专题</span>
                    </button>
                  )
                ) : null}
              </div>
            </header>

            {/* Associated projects strip for topics */}
            {activeConv.kind === 'topic' && activeConv.projectIds.length > 0 ? (
              <div className="px-5 py-1.5 bg-surface-panel border-b border-divider flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="text-content-tertiary">关联项目（不自动授权）：</span>
                {activeConv.projectIds.map((pid) => {
                  const proj = projectById.get(pid);
                  return (
                    <span
                      key={pid}
                      className="inline-flex items-center gap-1 rounded-md bg-surface-subtle border border-divider px-2 py-0.5 text-content-secondary"
                    >
                      <Folder className="w-3 h-3 shrink-0" />
                      <span>{proj?.name ?? pid}</span>
                    </span>
                  );
                })}
              </div>
            ) : null}

            {/* Native Thread Recovery Banner */}
            {hasRecoveryError && activeSession ? (
              <div
                role="alert"
                className="mx-5 mt-3 rounded-card border border-divider bg-danger-light p-3 flex flex-col gap-2"
              >
                <div className="flex items-start gap-2 text-xs text-danger">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">原生线程无法恢复，已保留全部 Quest 对话历史</div>
                    <div className="mt-0.5 break-words">{activeSession.recoveryError}</div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 pl-6">
                  <button
                    type="button"
                    disabled={recoveringAction !== null}
                    onClick={async () => {
                      setRecoveringAction('retry');
                      setActionError(null);
                      try {
                        await onRetryResume(activeConv.id);
                      } catch (err) {
                        setActionError(err instanceof Error ? err.message : String(err));
                      } finally {
                        setRecoveringAction(null);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-card px-2.5 py-1 text-xs text-content-primary hover:bg-surface-subtle disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${recoveringAction === 'retry' ? 'animate-spin' : ''}`} />
                    <span>重试恢复</span>
                  </button>

                  {confirmReopenId === activeConv.id ? (
                    <div className="inline-flex items-center gap-1.5 text-xs">
                      <span className="text-content-secondary">确认开启新原生线程？（保留历史）</span>
                      <button
                        type="button"
                        disabled={recoveringAction !== null || !activeSession.externalSessionId}
                        onClick={async () => {
                          if (!activeSession.externalSessionId) return;
                          setRecoveringAction('reopen');
                          setActionError(null);
                          try {
                            await onReopenSession(activeConv.id, activeSession.externalSessionId);
                            setConfirmReopenId(null);
                          } catch (err) {
                            setActionError(err instanceof Error ? err.message : String(err));
                          } finally {
                            setRecoveringAction(null);
                          }
                        }}
                        className="rounded-btn bg-content-primary text-surface-bg px-2.5 py-1 text-xs font-medium hover:opacity-90 disabled:opacity-50"
                      >
                        确认重开
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmReopenId(null)}
                        className="rounded-btn border border-divider bg-surface-card px-2 py-1 text-xs text-content-secondary hover:text-content-primary"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={recoveringAction !== null || !activeSession.externalSessionId}
                      onClick={() => setConfirmReopenId(activeConv.id)}
                      className="inline-flex items-center gap-1 rounded-btn bg-content-primary text-surface-bg px-2.5 py-1 text-xs font-medium hover:opacity-90 disabled:opacity-50"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>确认重开新会话</span>
                    </button>
                  )}
                </div>
              </div>
            ) : null}

            {/* Action Error Banner */}
            {sendErrors[activeConv.id] && <p className="text-xs text-danger px-5" role="alert">{sendErrors[activeConv.id]}</p>}
            {actionError ? (
              <div
                role="alert"
                className="mx-5 mt-3 rounded-md border border-divider bg-danger-light px-3 py-2 text-xs text-danger flex items-center justify-between gap-2"
              >
                <span className="min-w-0 break-words">{actionError}</span>
                <button
                  type="button"
                  onClick={() => setActionError(null)}
                  aria-label="关闭错误提示"
                  className="shrink-0 p-0.5 hover:opacity-80"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : null}

            {dispatchView?.conversationId === activeConv.id ? (
              <AssistantDispatchPanel
                key={JSON.stringify([activeConv.id, dispatchView.sourceId])}
                controls={{
                  ...dispatchControls,
                  request: async (id, input) => {
                    await dispatchControls.request(id, input);
                    setDispatchView((view) => view === dispatchView ? { conversationId: id } : view);
                  },
                }}
                conversation={activeConv}
                conversations={conversations}
                projects={projects}
                items={dispatches}
                source={activeMessages.find((msg) => msg.id === dispatchView.sourceId)}
                onBack={() => setDispatchView(null)}
              />
            ) : null}
            {/* Message History */}
            <div onScroll={(e) => {
              const list = e.currentTarget;
              follow.current = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
            }} className={showingDispatch ? 'hidden' : 'flex-1 overflow-y-auto px-5 py-4 flex flex-col gap-3'}>
              {activeMessages.length === 0 && !activeStreaming ? (
                <div className="m-auto max-w-md text-center py-10 flex flex-col items-center gap-2">
                  <div className="w-10 h-10 rounded-card bg-surface-card border border-divider flex items-center justify-center text-content-secondary">
                    <Sparkles className="w-5 h-5" />
                  </div>
                  <div className="text-sm font-medium text-content-primary">
                    {activeConv.kind === 'default'
                      ? `与「${config.profile.name}」开始长期对话`
                      : `专题：${activeConv.title}`}
                  </div>
                  <p className="text-xs text-content-tertiary leading-relaxed">
                    本对话拥有独立会话上下文，不会自动带入其他专题或任务内容；运行时强制禁用 Shell
                    与业务代码写入。
                  </p>
                </div>
              ) : (
                activeMessages.map((msg) => {
                  if (msg.kind === 'process') {
                    return (
                      <div
                        key={msg.id}
                        className="self-start rounded-md bg-surface-subtle border border-divider px-2.5 py-1 text-[11px] font-mono text-content-tertiary"
                      >
                        {msg.processSummary || msg.content}
                      </div>
                    );
                  }
                  if (msg.kind === 'system') {
                    return (
                      <div
                        key={msg.id}
                        className="self-center max-w-2xl whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-surface-panel border border-divider px-3 py-2 text-xs text-content-secondary"
                      >
                        {msg.content}
                      </div>
                    );
                  }
                  const isUser = msg.kind === 'user';
                  return (
                    <div
                      key={msg.id}
                      className={`group flex flex-col gap-1 max-w-[82%] ${
                        isUser ? 'self-end items-end' : 'self-start items-start'
                      }`}
                    >
                      <div className="flex items-center gap-2 text-[11px] text-content-tertiary px-1">
                        <span className="font-medium text-content-secondary">{msg.authorName}</span>
                        <span>{formatTime(msg.createdAt)}</span>
                        {!isArchived && (msg.kind === 'agent' || msg.kind === 'user') && msg.content.trim() ? (
                          <button type="button"
                            onClick={() => setDispatchView({ conversationId: activeConv.id, sourceId: msg.id })}
                            className="rounded-md px-1.5 py-0.5 text-content-secondary hover:bg-surface-subtle hover:text-content-primary">
                            发起委派
                          </button>
                        ) : null}
                        {!isArchived ? (
                          <button
                            type="button"
                            onClick={() => toggleQuote(msg)}
                            aria-label="引用此消息"
                            title="引用此消息"
                            className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 inline-flex items-center gap-0.5 text-content-tertiary hover:text-content-primary"
                          >
                            <Quote className="w-3 h-3" />
                            <span>引用</span>
                          </button>
                        ) : null}
                      </div>
                      <div
                        className={`rounded-bubble px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words ${
                          isUser
                            ? 'bg-surface-selected text-content-primary'
                            : 'bg-surface-card border border-divider text-content-primary font-serif'
                        }`}
                      >
                        {msg.quotes && msg.quotes.length > 0 ? (
                          <div className="mb-2 flex flex-col gap-1 border-l-2 border-divider pl-2 text-xs text-content-secondary font-sans">
                            {msg.quotes.map((q) => (
                              <div key={q.messageId} className="truncate">
                                <span className="font-medium">{q.authorName}：</span>
                                {q.excerpt}
                              </div>
                            ))}
                          </div>
                        ) : null}
                        {msg.content}
                      </div>
                    </div>
                  );
                })
              )}

              {activeStreaming ? (
                <div className="self-start max-w-[82%] flex flex-col gap-1">
                  <div className="flex items-center gap-1.5 text-[11px] text-content-tertiary px-1">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    <span className="font-medium text-content-secondary">
                      {activeStreaming.authorName}
                    </span>
                  </div>
                  <div className="rounded-bubble px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words bg-surface-card border border-divider text-content-primary font-serif">
                    {activeStreaming.text}
                  </div>
                </div>
              ) : null}

              <div ref={messagesEndRef} />
            </div>

            {selected && !showingDispatch && (
              <ReportDetail key={draftKey} report={selected} state={assistant} controls={reportControls}
                conversation={activeConv} dispatch={dispatchControls} projects={projects}
                draft={reportDrafts[draftKey] ?? {}}
                change={(patch) => setReportDrafts((prev) => ({
                  ...prev, [draftKey]: { ...prev[draftKey], ...patch },
                }))}
                canAsk={!isBusy && !hasRecoveryError}
                ask={(content, clientMsgId) => onSendMessage(activeConv.id, { content, clientMsgId, reportId: selected.id })}
                onClose={() => setSelection(undefined)} />
            )}
            {/* Composer */}
            <div className={showingDispatch ? 'hidden' : 'border-t border-divider bg-surface-panel p-3'}>
              {isArchived ? (
                <div className="rounded-md bg-surface-subtle border border-divider px-3 py-2.5 text-xs text-content-secondary flex items-center gap-2">
                  <Archive className="w-4 h-4 shrink-0 text-content-tertiary" />
                  <span>
                    该专题已归档，仅保留只读历史记录；归档专题不影响任何已存在或运行中的 Task。
                  </span>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {activeQuotes.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {activeQuotes.map((q) => (
                        <span
                          key={q.messageId}
                          className="inline-flex items-center gap-1 rounded-md bg-surface-subtle border border-divider px-2 py-0.5 text-[11px] text-content-secondary max-w-full"
                        >
                          <Quote className="w-3 h-3 shrink-0" />
                          <span className="truncate max-w-[240px]">
                            {q.authorName}: {q.excerpt}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              markEdit(activeConv.id);
                              onChangeQuotes(
                                activeConv.id,
                                activeQuotes.filter((item) => item.messageId !== q.messageId),
                              );
                            }}
                            aria-label="移除引用"
                            className="text-content-tertiary hover:text-content-primary shrink-0"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}

                  <div className="rounded-card border border-divider bg-surface-well p-2.5 flex flex-col gap-2">
                    <textarea
                      aria-label={`向${config.profile.name}发送消息`}
                      rows={3}
                      value={activeDraft}
                      disabled={hasRecoveryError}
                      onChange={(e) => { markEdit(activeConv.id); onChangeDraft(activeConv.id, e.target.value); }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void handleSend();
                        }
                      }}
                      placeholder={
                        hasRecoveryError
                          ? '请先在上方处理原生会话恢复，再继续输入…'
                          : `向「${config.profile.name}」提问或讨论（Enter 发送，Shift+Enter 换行）`
                      }
                      className="w-full resize-none bg-transparent text-sm text-content-primary placeholder:text-content-tertiary focus:outline-none disabled:opacity-60"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-divider/60">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <ModelConfigControls
                          variant="pill"
                          modelAriaLabel="选择个人助理模型"
                          effortAriaLabel="选择个人助理推理档位"
                          catalog={modelsCatalog}
                          loading={loadingModels}
                          error={modelsError}
                          modelValue={activeSession?.model ?? ''}
                          effortValue={activeSession?.reasoningEffort ?? ''}
                          onModelChange={(nextModel, resetEffort) => {
                            void onUpdateSessionConfig(activeConv.id, {
                              model: nextModel,
                              ...(resetEffort ? { reasoningEffort: '' } : {}),
                            });
                          }}
                          onEffortChange={(nextEffort) => {
                            void onUpdateSessionConfig(activeConv.id, {
                              reasoningEffort: nextEffort,
                            });
                          }}
                          onRetry={() => onLoadModels(true)}
                        />
                        <span className="text-[11px] text-content-tertiary truncate">
                          普通消息仅用于对话，不会批准审批申请
                        </span>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {isBusy && activeSession?.activeTurnId ? (
                          <button
                            type="button"
                            onClick={() => void onInterrupt(activeConv.id, activeSession.activeTurnId!)}
                            className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-card px-3 py-1.5 text-xs font-medium text-content-primary hover:bg-surface-subtle"
                          >
                            <Square className="w-3.5 h-3.5" />
                            <span>中断</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={isBusy || hasRecoveryError || !activeDraft.trim()}
                            onClick={() => void handleSend()}
                            className="inline-flex items-center gap-1.5 rounded-btn bg-brand text-white px-3.5 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-50"
                          >
                            {isBusy ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Send className="w-3.5 h-3.5" />
                            )}
                            <span>发送</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </>
        ) : null}
      </section>

      {activeConv && !!showReports && sidebar && (
        <ReportSidebar approvals={approvals} tasks={dispatchControls.approval.tasks} reports={reports} selected={selected?.id} onClose={() => setSidebar(false)}
          onSelect={(report) => {
            setDispatchView(null);
            setSelection({ conversation: activeConv.id, id: report.id });
            if (window.matchMedia('(max-width: 1279px)').matches) setSidebar(false);
          }} />
      )}
      {/* Create Topic Modal */}
      {showNewTopic ? (
        <div
          className="fixed inset-0 z-50 bg-content-primary/25 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowNewTopic(false);
          }}
        >
          <div className="w-full max-w-md rounded-card border border-divider bg-surface-card p-5 shadow-lg flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-content-primary">新建专题</h3>
              <button
                type="button"
                onClick={() => setShowNewTopic(false)}
                aria-label="关闭新建专题弹窗"
                className="p-1 text-content-tertiary hover:text-content-primary"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="new-topic-title" className="text-xs font-medium text-content-primary">
                专题标题
              </label>
              <input
                id="new-topic-title"
                type="text"
                autoFocus
                value={newTopicTitle}
                onChange={(e) => setNewTopicTitle(e.target.value)}
                maxLength={120}
                placeholder="例如：Q3 发布排期梳理"
                className="w-full rounded-md border border-divider bg-surface-well px-3 py-2 text-sm text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="text-xs font-medium text-content-primary">
                关联项目（可选，零或多个）
              </div>
              <p className="text-[11px] text-content-tertiary">
                关联项目仅用于归类专题，不会自动授予任何项目读写或操作权限。
              </p>
              {projects.length === 0 ? (
                <div className="text-xs text-content-tertiary py-1">暂无已绑定项目，可不关联直接创建。</div>
              ) : (
                <div className="max-h-40 overflow-y-auto rounded-md border border-divider bg-surface-bg p-1.5 flex flex-col gap-1">
                  {projects.map((proj) => {
                    const checked = newTopicProjectIds.includes(proj.id);
                    return (
                      <button
                        key={proj.id}
                        type="button"
                        onClick={() =>
                          setNewTopicProjectIds((prev) =>
                            checked ? prev.filter((id) => id !== proj.id) : [...prev, proj.id],
                          )
                        }
                        className="flex items-center gap-2 px-2 py-1.5 rounded-btn text-left text-xs hover:bg-surface-subtle min-w-0"
                      >
                        <span
                          className={`w-4 h-4 rounded-md border flex items-center justify-center shrink-0 ${
                            checked
                              ? 'border-brand bg-brand text-white'
                              : 'border-divider bg-surface-card'
                          }`}
                        >
                          {checked ? <Check className="w-3 h-3" /> : null}
                        </span>
                        <span className="truncate text-content-primary">{proj.name}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {topicError ? (
              <div role="alert" className="rounded-md bg-danger-light px-3 py-2 text-xs text-danger">
                {topicError}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewTopic(false)}
                className="rounded-btn border border-divider px-3 py-1.5 text-xs text-content-secondary hover:text-content-primary"
              >
                取消
              </button>
              <button
                type="button"
                disabled={creatingTopic || !newTopicTitle.trim()}
                onClick={async () => {
                  setCreatingTopic(true);
                  setTopicError(null);
                  try {
                    const created = await onCreateTopic({
                      title: newTopicTitle.trim(),
                      projectIds: newTopicProjectIds,
                    });
                    if (!mountedRef.current) return;
                    setShowNewTopic(false);
                    onSelectConversation(created.id);
                  } catch (err) {
                    if (!mountedRef.current) return;
                    setTopicError(err instanceof Error ? err.message : String(err));
                  } finally {
                    if (mountedRef.current) {
                      setCreatingTopic(false);
                    }
                  }
                }}
                className="rounded-btn bg-content-primary text-surface-bg px-3.5 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-50"
              >
                {creatingTopic ? '创建中…' : '创建专题'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Edit Assistant Profile Modal */}
      {showProfileEdit ? (
        <div
          className="fixed inset-0 z-50 bg-content-primary/25 flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowProfileEdit(false);
          }}
        >
          <div className="w-full max-w-md rounded-card border border-divider bg-surface-card p-5 shadow-lg flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-content-primary">个人助理独立身份设置</h3>
              <button
                type="button"
                onClick={() => setShowProfileEdit(false)}
                aria-label="关闭个人助理设置"
                className="p-1 text-content-tertiary hover:text-content-primary"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="edit-assistant-name" className="text-xs font-medium text-content-primary">
                显示名称
              </label>
              <input
                id="edit-assistant-name"
                type="text"
                value={editProfileName}
                onChange={(e) => setEditProfileName(e.target.value)}
                maxLength={64}
                className="w-full rounded-md border border-divider bg-surface-well px-3 py-2 text-sm text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
              />
            </div>

            <div className="flex flex-col gap-2">
              <div className="text-xs font-medium text-content-primary">受限 BaseAgent 基座</div>
              {capabilities.map((cap) => {
                const selected = editProfileRuntime === cap.runtimeKind;
                return (
                  <button
                    key={cap.runtimeKind}
                    type="button"
                    disabled={!cap.supported}
                    onClick={() => cap.supported && setEditProfileRuntime(cap.runtimeKind)}
                    className={`text-left rounded-card border p-2.5 flex flex-col gap-1 ${
                      !cap.supported
                        ? 'border-divider bg-surface-subtle/60 opacity-70 cursor-not-allowed'
                        : selected
                          ? 'border-brand bg-brand-subtle'
                          : 'border-divider bg-surface-bg hover:bg-surface-subtle'
                    }`}
                  >
                    <div className="flex items-center gap-2 text-xs font-medium text-content-primary">
                      <AgentIcon runtimeKind={cap.runtimeKind} className="w-3.5 h-3.5 shrink-0" />
                      <span>{getBaseAgentLabel(cap.runtimeKind)}</span>
                      {!cap.supported ? (
                        <span className="ml-auto text-[10px] text-content-tertiary">已安全禁用</span>
                      ) : null}
                    </div>
                    {!cap.supported && cap.disabledReason ? (
                      <div className="text-[11px] text-content-secondary pl-5">{cap.disabledReason}</div>
                    ) : null}
                  </button>
                );
              })}
            </div>

            {profileError ? (
              <div role="alert" className="rounded-md bg-danger-light px-3 py-2 text-xs text-danger">
                {profileError}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowProfileEdit(false)}
                className="rounded-btn border border-divider px-3 py-1.5 text-xs text-content-secondary hover:text-content-primary"
              >
                取消
              </button>
              <button
                type="button"
                disabled={savingProfile || !editProfileName.trim()}
                onClick={async () => {
                  setSavingProfile(true);
                  setProfileError(null);
                  try {
                    await onUpdateProfile({
                      name: editProfileName.trim(),
                      runtimeKind: editProfileRuntime,
                      expectedRevision: config.profile.revision,
                    });
                    setShowProfileEdit(false);
                  } catch (err) {
                    setProfileError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setSavingProfile(false);
                  }
                }}
                className="rounded-btn bg-content-primary text-surface-bg px-3.5 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-50"
              >
                {savingProfile ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
