import { useChangeApprovals } from './components/ChangeApprovals';
import { restoreChanges, upsertChange } from './utils/changeApprovals';
import { getWindowDesktopBridge } from './utils/githubAuth';
import { RendererSessionRotationGuard } from './utils/sessionRotation';
import { QuestApiError, QuestClient, type ConnectionState } from '@quest/client';
import type {
  AgentAvailability,
  AgentGroup,
  AgentGroupMember,
  AgentRole,
  AgentRoleModelsResponse,
  AgentSession,
  AssistantState,
  ChannelBridgeInfo,
  ChannelDeliveryMode,
  ChannelMessage,
  ChannelMessageQuote,
  GitLabProviderConfigView,
  LegacyDemoDataSummary,
  OperationApprovalTicket,
  OperationDefinition,
  Project,
  QuestEvent,
  ReconcileDeliveryAction,
  Task,
  TaskLink,
  UpdateTaskCollaborationInput,
  UpdateTaskStepsInput,
} from '@quest/protocol';
import {
  Blocks,
  Bot,
  Folder,
  FolderGit2,
  FolderPlus,
  GitPullRequest,
  Kanban,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  ShieldAlert,
  Sparkles,
  Sun,
  User,
  Users,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AgentGroupsModal } from './components/AgentGroupsModal';
import { AgentProfilesModal } from './components/AgentProfilesModal';
import { ApprovalSidePanel } from './components/ApprovalSidePanel';
import { AssistantWorkspace } from './components/AssistantWorkspace';
import { CompactSelect } from './components/CompactSelect';
import { MemberListEditor } from './components/MemberListEditor';
import { ProjectModal } from './components/ProjectModal';
import { SettingsModal } from './components/SettingsModal';
import { TagPicker } from './components/TagPicker';
import { TaskBoard } from './components/TaskBoard';
import { TaskPanel, type MemberStreamingEntry } from './components/TaskPanel';
import type { DispatchDrafts } from './components/AssistantDispatchPanel';
import { restoreReportState, upsertReport } from './utils/assistantReports';
import { upsertDispatch } from './utils/assistantDispatch';
import { pickDefaultNewMembers } from './utils/agentDisplay';
import {
  classifyProfileError,
  createAgentProfile,
  findDuplicateBaseAgents,
  getBaseAgentLabel,
  getRoleModelCacheKey,
  listAgentProfiles,
  mergeProfileIntoRoles,
  updateAgentProfile,
  upsertProfileInList,
  upsertRoleInList,
  type AgentProfile,
  type AgentProfileRuntimeKind,
  type ProfileApiError,
} from './utils/agentProfiles';
import {
  getDesktopSystemAuthStatus,
  type DesktopSystemAuthStatus,
} from './utils/desktopBridge';
import {
  createApprovalSyncBus,
  isAlreadyResolvedApprovalError,
  isAssistantDispatchTicket,
  mergeOperationApprovalsList,
  redactSensitiveText,
  upsertOperationApproval,
} from './utils/operationApprovals';

const ACTIVE_TASK_STORAGE_KEY = 'quest.activeTaskId';
const ACTIVE_VIEW_STORAGE_KEY = 'quest.activeView';
const ACTIVE_ASSISTANT_CONV_STORAGE_KEY = 'quest.activeAssistantConvId';
const HUMAN_TOKEN_STORAGE_KEY = 'quest.humanToken';

const EMPTY_ASSISTANT_STATE: AssistantState = {
  config: null,
  capabilities: [],
  conversations: [],
  sessions: [],
  messagesByConversation: {},
};

function readStoredActiveView(): 'tasks' | 'assistant' {
  try {
    return window.sessionStorage.getItem(ACTIVE_VIEW_STORAGE_KEY) === 'assistant' ? 'assistant' : 'tasks';
  } catch {
    return 'tasks';
  }
}

function writeStoredActiveView(view: 'tasks' | 'assistant'): void {
  try {
    window.sessionStorage.setItem(ACTIVE_VIEW_STORAGE_KEY, view);
  } catch {
    // Ignore storage errors
  }
}

function readStoredAssistantConvId(): string {
  try {
    return window.sessionStorage.getItem(ACTIVE_ASSISTANT_CONV_STORAGE_KEY) || 'assistant-default';
  } catch {
    return 'assistant-default';
  }
}

function writeStoredAssistantConvId(convId: string): void {
  try {
    window.sessionStorage.setItem(ACTIVE_ASSISTANT_CONV_STORAGE_KEY, convId);
  } catch {
    // Ignore storage errors
  }
}

function clearStoredAssistantNavigation(): void {
  try {
    window.sessionStorage.removeItem(ACTIVE_VIEW_STORAGE_KEY);
    window.sessionStorage.removeItem(ACTIVE_ASSISTANT_CONV_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

function readStoredActiveTaskId(): string | null {
  try {
    return window.sessionStorage.getItem(ACTIVE_TASK_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredActiveTaskId(taskId: string | null): void {
  try {
    if (taskId) window.sessionStorage.setItem(ACTIVE_TASK_STORAGE_KEY, taskId);
    else window.sessionStorage.removeItem(ACTIVE_TASK_STORAGE_KEY);
  } catch {
    // Ignore storage quota/privacy mode errors
  }
}

function readStoredHumanToken(): string | null {
  try {
    return window.sessionStorage.getItem(HUMAN_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredHumanToken(token: string | null): void {
  try {
    if (token) window.sessionStorage.setItem(HUMAN_TOKEN_STORAGE_KEY, token);
    else window.sessionStorage.removeItem(HUMAN_TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage quota/privacy mode errors
  }
}

function consumeHashCredentials(): { bootstrapCode?: string; token?: string } {
  const hash = window.location.hash.replace(/^#/, '');
  if (!hash) return {};
  const params = new URLSearchParams(hash);
  const bootstrapCode = params.get('bootstrap')?.trim() || undefined;
  const token = params.get('token')?.trim() || undefined;
  if (bootstrapCode || token) {
    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch {
      // Ignore history API errors
    }
  }
  return { bootstrapCode, token };
}

// B1: Module-level single-flight bootstrap so React.StrictMode double-invoking effects
// does not consume a one-time #bootstrap code on mount #1 and discard the exchanged session.
let initialBootstrapPromise: Promise<{ token?: string; error?: string; isAuthError?: boolean }> | null =
  null;

function resolveInitialHumanToken(): Promise<{
  token?: string;
  error?: string;
  isAuthError?: boolean;
}> {
  if (initialBootstrapPromise) return initialBootstrapPromise;

  const promise = (async () => {
    const fromHash = consumeHashCredentials();
    if (fromHash.bootstrapCode) {
      try {
        const exchanged = await QuestClient.exchangeLocalBootstrap(window.location.origin, {
          code: fromHash.bootstrapCode,
          label: 'local-web',
        });
        writeStoredHumanToken(exchanged.token);
        return { token: exchanged.token };
      } catch (err) {
        initialBootstrapPromise = null;
        writeStoredHumanToken(null);
        const msg = err instanceof Error ? err.message : String(err);
        return { error: msg, isAuthError: true };
      }
    }
    if (fromHash.token) {
      writeStoredHumanToken(fromHash.token);
      return { token: fromHash.token };
    }
    const stored = readStoredHumanToken();
    return stored ? { token: stored } : {};
  })();

  initialBootstrapPromise = promise;
  return promise;
}

export function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectFilter, setActiveProjectFilter] = useState<string>('all');
  const [showProjectModal, setShowProjectModal] = useState(false);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [links, setLinks] = useState<TaskLink[]>([]);
  const [roles, setRoles] = useState<AgentRole[]>([]);
  const [agentAvailability, setAgentAvailability] = useState<AgentAvailability[]>([]);
  const [recheckingAvailability, setRecheckingAvailability] = useState(false);
  const [legacyDemoData, setLegacyDemoData] = useState<LegacyDemoDataSummary | null>(null);
  const [cleaningLegacyDemo, setCleaningLegacyDemo] = useState(false);
  const [legacyDemoNotice, setLegacyDemoNotice] = useState<string | null>(null);
  const [agentGroups, setAgentGroups] = useState<AgentGroup[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [bridges, setBridges] = useState<ChannelBridgeInfo[]>([]);
  const [gitlabConfig, setGitlabConfig] = useState<GitLabProviderConfigView>({
    baseUrl: '',
    projectId: '',
    hasPersonalPat: false,
    roleBots: [],
  });
  const [showSettings, setShowSettings] = useState(false);
  const [showGroupsModal, setShowGroupsModal] = useState(false);
  const [showProfilesModal, setShowProfilesModal] = useState(false);
  const [agentProfiles, setAgentProfiles] = useState<AgentProfile[]>([]);
  const [profilesLoading, setProfilesLoading] = useState(false);
  const [profilesError, setProfilesError] = useState<ProfileApiError | null>(null);
  const [messagesByTask, setMessagesByTask] = useState<Record<string, ChannelMessage[]>>({});
  const [streamingByTask, setStreamingByTask] = useState<
    Record<string, Record<string, MemberStreamingEntry>>
  >({});
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<'tasks' | 'assistant'>(() => readStoredActiveView());
  const [activeAssistantConvId, setActiveAssistantConvId] = useState<string>(() =>
    readStoredAssistantConvId(),
  );
  const [assistantState, setAssistantState] = useState<AssistantState>(EMPTY_ASSISTANT_STATE);
  const [dispatchDrafts, setDispatchDrafts] = useState<DispatchDrafts>({});
  const [assistantDrafts, setAssistantDrafts] = useState<Record<string, string>>({});
  const [assistantQuotes, setAssistantQuotes] = useState<Record<string, ChannelMessageQuote[]>>({});
  const [assistantStreaming, setAssistantStreaming] = useState<Record<string, MemberStreamingEntry>>({});
  const [assistantModels, setAssistantModels] = useState<AgentRoleModelsResponse | undefined>(undefined);
  const [assistantModelsLoading, setAssistantModelsLoading] = useState(false);
  const [assistantModelsError, setAssistantModelsError] = useState<string | undefined>(undefined);
  const assistantModelsLoadedRef = useRef(false);
  const assistantModelsInFlightRef = useRef(false);
  const assistantModelsReqSeqRef = useRef(0);
  const sessionEpochRef = useRef(0);
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const [showNewModal, setShowNewModal] = useState(false);
  const [newTaskProjectId, setNewTaskProjectId] = useState('');
  const [newTags, setNewTags] = useState<string[]>(['需求']);
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newMembers, setNewMembers] = useState<AgentGroupMember[]>([]);
  const [newTaskError, setNewTaskError] = useState('');
  const [newTaskSyncNotice, setNewTaskSyncNotice] = useState<string | null>(null);
  const [modelsByRole, setModelsByRole] = useState<Record<string, AgentRoleModelsResponse>>({});
  const [loadingModelsByRole, setLoadingModelsByRole] = useState<Record<string, boolean>>({});
  const [modelErrorByRole, setModelErrorByRole] = useState<Record<string, string>>({});
  const [clientReady, setClientReady] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [needsPairing, setNeedsPairing] = useState(false);
  const [pairingCodeInput, setPairingCodeInput] = useState('');
  const [pairingSubmitting, setPairingSubmitting] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [operationApprovals, setOperationApprovals] = useState<OperationApprovalTicket[]>([]);
  const [operationDefinitions, setOperationDefinitions] = useState<OperationDefinition[]>([]);
  const [desktopAuthStatus, setDesktopAuthStatus] = useState<DesktopSystemAuthStatus | null>(null);
  const [showApprovalPanel, setShowApprovalPanel] = useState(false);
  const [resolvingApprovalIds, setResolvingApprovalIds] = useState<Set<string>>(() => new Set());
  const [approvalFeedbackById, setApprovalFeedbackById] = useState<
    Record<string, { kind: 'info' | 'error'; message: string }>
  >({});
  const [approvalSyncNotice, setApprovalSyncNotice] = useState<string | null>(null);
  const [refreshingApprovals, setRefreshingApprovals] = useState(false);

  const clientRef = useRef<QuestClient | null>(null);
  const rolesRef = useRef<AgentRole[]>([]);
  const showNewModalRef = useRef(false);
  const availabilityReqSeqRef = useRef(0);
  const modelsLoadedRef = useRef<Set<string>>(new Set());
  const modelsInFlightRef = useRef<Set<string>>(new Set());
  const modelsReqSeqRef = useRef<Record<string, number>>({});
  const approvalPanelDismissedRef = useRef(false);
  const approvalsFetchInFlightRef = useRef(false);
  const approvalSyncBusRef = useRef<ReturnType<typeof createApprovalSyncBus> | null>(null);
  const changeControls = useChangeApprovals(clientRef, connectionState === 'connected', assistantState, setAssistantState, tasks);
  const sessionGenRef = useRef(0);

  useEffect(() => {
    rolesRef.current = roles;
  }, [roles]);

  useEffect(() => {
    showNewModalRef.current = showNewModal;
  }, [showNewModal]);

  const invalidateGlobalRoleModels = useCallback((roleId: string) => {
    if (!roleId) return;
    const key = getRoleModelCacheKey(roleId);
    modelsReqSeqRef.current[key] = (modelsReqSeqRef.current[key] ?? 0) + 1;
    modelsLoadedRef.current.delete(key);
    modelsInFlightRef.current.delete(key);
    setModelsByRole((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setLoadingModelsByRole((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setModelErrorByRole((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const loadRoleModels = useCallback(async (roleId: string, refresh = false, taskId?: string) => {
    if (!roleId || !clientRef.current) return;
    const cacheKey = getRoleModelCacheKey(roleId, taskId);
    if (
      !refresh &&
      (modelsLoadedRef.current.has(cacheKey) || modelsInFlightRef.current.has(cacheKey))
    ) {
      return;
    }
    const seq = (modelsReqSeqRef.current[cacheKey] ?? 0) + 1;
    modelsReqSeqRef.current[cacheKey] = seq;
    modelsInFlightRef.current.add(cacheKey);
    setLoadingModelsByRole((prev) => ({ ...prev, [cacheKey]: true }));
    setModelErrorByRole((prev) => {
      if (!(cacheKey in prev)) return prev;
      const next = { ...prev };
      delete next[cacheKey];
      return next;
    });
    try {
      const catalog = await clientRef.current.getRoleModels(roleId, refresh, taskId);
      if (modelsReqSeqRef.current[cacheKey] !== seq) return;
      setModelsByRole((prev) => ({ ...prev, [cacheKey]: catalog }));
      if (!catalog.supported || catalog.models.length > 0) {
        modelsLoadedRef.current.add(cacheKey);
      } else {
        modelsLoadedRef.current.delete(cacheKey);
      }
    } catch (err) {
      if (modelsReqSeqRef.current[cacheKey] !== seq) return;
      modelsLoadedRef.current.delete(cacheKey);
      setModelErrorByRole((prev) => ({
        ...prev,
        [cacheKey]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      if (modelsReqSeqRef.current[cacheKey] === seq) {
        modelsInFlightRef.current.delete(cacheKey);
        setLoadingModelsByRole((prev) => ({ ...prev, [cacheKey]: false }));
      }
    }
  }, []);

  const refreshAvailabilitySilent = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    const seq = ++availabilityReqSeqRef.current;
    void client
      .getAgentAvailability()
      .then((availability) => {
        if (availabilityReqSeqRef.current !== seq || clientRef.current !== client) return;
        setAgentAvailability(availability);
      })
      .catch(() => {
        // Non-fatal background availability sync
      });
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    if (!clientReady) return;
    writeStoredActiveTaskId(activeTaskId);
  }, [activeTaskId, clientReady]);

  useEffect(() => {
    if (!clientReady) return;
    writeStoredActiveView(activeView);
  }, [activeView, clientReady]);

  useEffect(() => {
    if (!clientReady) return;
    writeStoredAssistantConvId(activeAssistantConvId);
  }, [activeAssistantConvId, clientReady]);

  const loadAssistantModels = useCallback(async (refresh = false) => {
    const client = clientRef.current;
    if (!client) return;
    if (!refresh && (assistantModelsLoadedRef.current || assistantModelsInFlightRef.current)) return;
    const reqSeq = ++assistantModelsReqSeqRef.current;
    const epoch = sessionEpochRef.current;
    assistantModelsInFlightRef.current = true;
    setAssistantModelsLoading(true);
    setAssistantModelsError(undefined);
    try {
      const catalog = await client.getAssistantModels(refresh);
      if (
        assistantModelsReqSeqRef.current !== reqSeq ||
        sessionEpochRef.current !== epoch ||
        clientRef.current !== client
      ) {
        return;
      }
      setAssistantModels(catalog);
      assistantModelsLoadedRef.current = true;
    } catch (err) {
      if (
        assistantModelsReqSeqRef.current !== reqSeq ||
        sessionEpochRef.current !== epoch ||
        clientRef.current !== client
      ) {
        return;
      }
      assistantModelsLoadedRef.current = false;
      setAssistantModelsError(err instanceof Error ? err.message : String(err));
    } finally {
      if (assistantModelsReqSeqRef.current === reqSeq && sessionEpochRef.current === epoch) {
        assistantModelsInFlightRef.current = false;
        setAssistantModelsLoading(false);
      }
    }
  }, []);

  const refreshOperationApprovals = useCallback(async (opts?: { silent?: boolean }) => {
    const client = clientRef.current;
    const gen = sessionGenRef.current;
    if (!client || approvalsFetchInFlightRef.current) return;
    approvalsFetchInFlightRef.current = true;
    if (!opts?.silent) setRefreshingApprovals(true);
    try {
      const tickets = await client.listOperationApprovals();
      if (sessionGenRef.current !== gen || clientRef.current !== client) return;
      setOperationApprovals((prev) => mergeOperationApprovalsList(prev, tickets));
      setApprovalSyncNotice(null);
    } catch {
      // Non-fatal background sync error; preserve last known tickets
    } finally {
      if (sessionGenRef.current === gen && clientRef.current === client) {
        approvalsFetchInFlightRef.current = false;
        if (!opts?.silent) setRefreshingApprovals(false);
      }
    }
  }, []);

  useEffect(() => {
    void getDesktopSystemAuthStatus().then((status) => {
      if (status) setDesktopAuthStatus(status);
    });
  }, []);

  useEffect(() => {
    if (!clientReady) return;
    const bus = createApprovalSyncBus(() => {
      void refreshOperationApprovals({ silent: true });
    });
    approvalSyncBusRef.current = bus;

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void refreshOperationApprovals({ silent: true });
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      bus.close();
      approvalSyncBusRef.current = null;
    };
  }, [clientReady, refreshOperationApprovals]);

  const handleResolveOperationApproval = useCallback(
    async (approvalId: string, approved: boolean, note?: string) => {
      const client = clientRef.current;
      const gen = sessionGenRef.current;
      if (!client) return;
      setResolvingApprovalIds((prev) => {
        if (prev.has(approvalId)) return prev;
        const next = new Set(prev);
        next.add(approvalId);
        return next;
      });
      setApprovalFeedbackById((prev) => {
        if (!(approvalId in prev)) return prev;
        const next = { ...prev };
        delete next[approvalId];
        return next;
      });
      try {
        const updated = await client.resolveOperationApproval(approvalId, {
          approved,
          ...(note ? { note } : {}),
        });
        if (sessionGenRef.current !== gen || clientRef.current !== client) return;
        setOperationApprovals((prev) => upsertOperationApproval(prev, updated));
        setApprovalFeedbackById((prev) => ({
          ...prev,
          [approvalId]: {
            kind: 'info',
            message: approved
              ? isAssistantDispatchTicket(updated)
                ? '已批准委派。请在 24 小时内核对方案并点击「继续派发」，派发前可撤销。'
                : '已批准该申请，等待申请方携带此审批票据发起执行（24 小时内有效，执行前可撤销）。'
              : '已拒绝该申请，操作不会执行。',
          },
        }));
        approvalSyncBusRef.current?.notifyChanged(approvalId);
      } catch (err) {
        if (sessionGenRef.current !== gen || clientRef.current !== client) return;
        if (isAlreadyResolvedApprovalError(err)) {
          await refreshOperationApprovals({ silent: true });
          if (sessionGenRef.current !== gen || clientRef.current !== client) return;
          approvalSyncBusRef.current?.notifyChanged(approvalId);
          setApprovalFeedbackById((prev) => ({
            ...prev,
            [approvalId]: {
              kind: 'info',
              message: '该审批已由其他入口处理或已失效，已同步服务端最新状态。',
            },
          }));
          setApprovalSyncNotice('检测到审批状态在其他窗口更新，已自动同步最新结果。');
        } else {
          setApprovalFeedbackById((prev) => ({
            ...prev,
            [approvalId]: {
              kind: 'error',
              message: redactSensitiveText(err instanceof Error ? err.message : String(err)),
            },
          }));
        }
      } finally {
        if (sessionGenRef.current === gen && clientRef.current === client) {
          setResolvingApprovalIds((prev) => {
            if (!prev.has(approvalId)) return prev;
            const next = new Set(prev);
            next.delete(approvalId);
            return next;
          });
        }
      }
    },
    [refreshOperationApprovals],
  );

  const handleRevokeOperationApproval = useCallback(
    async (approvalId: string, note?: string) => {
      const client = clientRef.current;
      const gen = sessionGenRef.current;
      if (!client) return;
      setResolvingApprovalIds((prev) => {
        if (prev.has(approvalId)) return prev;
        const next = new Set(prev);
        next.add(approvalId);
        return next;
      });
      setApprovalFeedbackById((prev) => {
        if (!(approvalId in prev)) return prev;
        const next = { ...prev };
        delete next[approvalId];
        return next;
      });
      try {
        const updated = await client.revokeOperationApproval(
          approvalId,
          note ? { note } : {},
        );
        if (sessionGenRef.current !== gen || clientRef.current !== client) return;
        setOperationApprovals((prev) => upsertOperationApproval(prev, updated));
        setApprovalFeedbackById((prev) => ({
          ...prev,
          [approvalId]: {
            kind: 'info',
            message: '已撤销该批准，原票据已失效；如需继续须发起新请求重新申请。',
          },
        }));
        approvalSyncBusRef.current?.notifyChanged(approvalId);
      } catch (err) {
        if (sessionGenRef.current !== gen || clientRef.current !== client) return;
        if (isAlreadyResolvedApprovalError(err)) {
          await refreshOperationApprovals({ silent: true });
          if (sessionGenRef.current !== gen || clientRef.current !== client) return;
          approvalSyncBusRef.current?.notifyChanged(approvalId);
          setApprovalFeedbackById((prev) => ({
            ...prev,
            [approvalId]: {
              kind: 'info',
              message: '该审批已开始执行、已撤销或已过期，已同步服务端最新状态。',
            },
          }));
          setApprovalSyncNotice('检测到审批状态已变化，已自动同步服务端最新状态。');
        } else {
          setApprovalFeedbackById((prev) => ({
            ...prev,
            [approvalId]: {
              kind: 'error',
              message: redactSensitiveText(err instanceof Error ? err.message : String(err)),
            },
          }));
        }
      } finally {
        if (sessionGenRef.current === gen && clientRef.current === client) {
          setResolvingApprovalIds((prev) => {
            if (!prev.has(approvalId)) return prev;
            const next = new Set(prev);
            next.delete(approvalId);
            return next;
          });
        }
      }
    },
    [refreshOperationApprovals],
  );

  const applyEvent = useCallback((ev: QuestEvent) => {
    if (ev.type === 'assistant.change_approval_upserted') {
      setAssistantState((prev) => upsertChange(prev, ev.change));
      return;
    }
    if (ev.type === 'assistant.report_upserted') {
      setAssistantState((prev) => upsertReport(prev, ev.report));
      return;
    }
    if (ev.type === 'assistant.dispatch_upserted') {
      setAssistantState((prev) => upsertDispatch(prev, ev.dispatch));
      return;
    }
    if (ev.type === 'snapshot') {
      setProjects(ev.snapshot.projects ?? []);
      setTasks(ev.snapshot.tasks);
      setLinks(ev.snapshot.links);
      setRoles(ev.snapshot.roles);
      if (Array.isArray(ev.snapshot.profiles)) {
        setAgentProfiles(ev.snapshot.profiles);
      }
      setAgentAvailability(ev.snapshot.agentAvailability ?? []);
      setLegacyDemoData(ev.snapshot.legacyDemoData ?? null);
      setAgentGroups(ev.snapshot.agentGroups ?? []);
      setSessions(ev.snapshot.sessions);
      setBridges(ev.snapshot.bridges);
      setGitlabConfig(ev.snapshot.gitlabConfig);
      setMessagesByTask(ev.snapshot.messagesByTask);
      setStreamingByTask({});
      const incoming = ev.snapshot.operationApprovals ?? [];
      const currentIds = new Set(incoming.map((ticket) => ticket.id));
      // A reconnect can replace the authorized dispatch list and tickets independently.
      setOperationApprovals((prev) => mergeOperationApprovalsList(
        prev.filter((ticket) => !isAssistantDispatchTicket(ticket) || currentIds.has(ticket.id)),
        incoming,
      ));
      if (ev.snapshot.operationApprovals) setApprovalSyncNotice(null);
      setAssistantState((prev) => restoreChanges(prev, restoreReportState(prev, ev.snapshot.assistant ?? EMPTY_ASSISTANT_STATE)));
      setAssistantStreaming({});
      return;
    }
    if (ev.type === 'operation_approval.updated') {
      setOperationApprovals((prev) => upsertOperationApproval(prev, ev.approval));
      setApprovalSyncNotice(null);
      return;
    }
    if (ev.type === 'profile.upserted') {
      const prevRole = rolesRef.current.find((r) => r.id === ev.profile.id);
      const runtimeChanged = Boolean(prevRole && prevRole.runtimeKind !== ev.profile.runtimeKind);
      const nameChanged = Boolean(prevRole && prevRole.name !== ev.profile.name);

      setAgentProfiles((prev) => upsertProfileInList(prev, ev.profile));
      setRoles((prev) => upsertRoleInList(prev, ev.role));
      invalidateGlobalRoleModels(ev.profile.id);
      refreshAvailabilitySilent();

      if (showNewModalRef.current) {
        setNewMembers((prev) => {
          const hasMember = prev.some((m) => m.roleId === ev.profile.id);
          if (!hasMember) return prev;
          if (runtimeChanged) {
            setNewTaskSyncNotice(
              `智能体「${ev.profile.name}」默认基座已在外部切换为 ${getBaseAgentLabel(ev.profile.runtimeKind)}，已清除原模型配置并重新加载可选模型，请确认后再创建。`,
            );
            void loadRoleModels(ev.profile.id, true);
            return prev.map((m) => {
              if (m.roleId !== ev.profile.id) return m;
              const next = { ...m };
              delete next.model;
              delete next.reasoningEffort;
              return next;
            });
          }
          if (nameChanged) {
            setNewTaskSyncNotice(`智能体名称已在外部更新为「${ev.profile.name}」。`);
          }
          return prev;
        });
      }
      return;
    }
    if (ev.type === 'project.upserted') {
      setProjects((prev) => {
        const idx = prev.findIndex((p) => p.id === ev.project.id);
        if (idx === -1) return [ev.project, ...prev];
        const next = [...prev];
        next[idx] = ev.project;
        return next;
      });
      return;
    }
    if (ev.type === 'project.deleted') {
      setProjects((prev) => prev.filter((p) => p.id !== ev.projectId));
      setActiveProjectFilter((prev) => (prev === ev.projectId ? 'all' : prev));
      return;
    }
    if (ev.type === 'agent_availability.updated') {
      setAgentAvailability(ev.availability);
      for (const item of ev.availability) {
        modelsLoadedRef.current.delete(getRoleModelCacheKey(item.roleId));
      }
      return;
    }
    if (ev.type === 'agent_group.upserted') {
      setAgentGroups((prev) => {
        const idx = prev.findIndex((g) => g.id === ev.group.id);
        if (idx === -1) return [ev.group, ...prev];
        const next = [...prev];
        next[idx] = ev.group;
        return next;
      });
      return;
    }
    if (ev.type === 'agent_group.deleted') {
      setAgentGroups((prev) => prev.filter((g) => g.id !== ev.groupId));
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
          const taskMap = prev[ev.session.taskId];
          if (!taskMap || !(ev.session.roleId in taskMap)) return prev;
          const nextTaskMap = { ...taskMap };
          delete nextTaskMap[ev.session.roleId];
          return { ...prev, [ev.session.taskId]: nextTaskMap };
        });
      }
      return;
    }
    if (ev.type === 'message.delta') {
      const roleKey = ev.roleId ?? '_default';
      setStreamingByTask((prev) => {
        const taskMap = prev[ev.taskId] ?? {};
        const existing = taskMap[roleKey];
        const text =
          existing && existing.messageId === ev.messageId ? existing.text + ev.delta : ev.delta;
        return {
          ...prev,
          [ev.taskId]: {
            ...taskMap,
            [roleKey]: {
              messageId: ev.messageId,
              roleId: ev.roleId ?? '',
              authorName: ev.authorName ?? 'Agent',
              text,
            },
          },
        };
      });
      return;
    }
    if (ev.type === 'message.appended') {
      if (ev.message.kind === 'agent' || ev.message.kind === 'system') {
        setStreamingByTask((prev) => {
          const taskMap = prev[ev.message.taskId];
          if (!taskMap) return prev;
          if (ev.message.kind === 'agent' && ev.message.authorId in taskMap) {
            const nextTaskMap = { ...taskMap };
            delete nextTaskMap[ev.message.authorId];
            return { ...prev, [ev.message.taskId]: nextTaskMap };
          }
          if (ev.message.kind === 'system') {
            const next = { ...prev };
            delete next[ev.message.taskId];
            return next;
          }
          return prev;
        });
      }
      setMessagesByTask((prev) => {
        const list = prev[ev.message.taskId] ?? [];
        if (list.some((m) => m.id === ev.message.id)) return prev;
        return { ...prev, [ev.message.taskId]: [...list, ev.message] };
      });
      return;
    }
    if (ev.type === 'message.updated') {
      setMessagesByTask((prev) => {
        const list = prev[ev.message.taskId] ?? [];
        const idx = list.findIndex((m) => m.id === ev.message.id);
        if (idx === -1) return { ...prev, [ev.message.taskId]: [...list, ev.message] };
        const next = [...list];
        next[idx] = ev.message;
        return { ...prev, [ev.message.taskId]: next };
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
      return;
    }
    if (ev.type === 'assistant.config_updated') {
      setAssistantState((prev) => ({ ...prev, config: ev.config }));
      assistantModelsLoadedRef.current = false;
      setAssistantModels(undefined);
      return;
    }
    if (ev.type === 'assistant.conversation_upserted') {
      setAssistantState((prev) => {
        const idx = prev.conversations.findIndex((c) => c.id === ev.conversation.id);
        const nextList =
          idx === -1
            ? [...prev.conversations, ev.conversation]
            : prev.conversations.map((c, i) => (i === idx ? ev.conversation : c));
        nextList.sort((a, b) => {
          if (a.kind === 'default' && b.kind !== 'default') return -1;
          if (b.kind === 'default' && a.kind !== 'default') return 1;
          return b.updatedAt - a.updatedAt;
        });
        return { ...prev, conversations: nextList };
      });
      return;
    }
    if (ev.type === 'assistant.session_upserted') {
      setAssistantState((prev) => {
        const idx = prev.sessions.findIndex((s) => s.id === ev.session.id);
        const nextSessions =
          idx === -1
            ? [...prev.sessions, ev.session]
            : prev.sessions.map((s, i) => (i === idx ? ev.session : s));
        return { ...prev, sessions: nextSessions };
      });
      if (ev.session.status !== 'working') {
        setAssistantStreaming((prev) => {
          if (!(ev.session.taskId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.session.taskId];
          return next;
        });
      }
      return;
    }
    if (ev.type === 'assistant.message_delta') {
      setAssistantStreaming((prev) => {
        const existing = prev[ev.conversationId];
        const text =
          existing && existing.messageId === ev.messageId ? existing.text + ev.delta : ev.delta;
        return {
          ...prev,
          [ev.conversationId]: {
            messageId: ev.messageId,
            roleId: ev.roleId ?? '',
            authorName: ev.authorName ?? '个人助理',
            text,
          },
        };
      });
      return;
    }
    if (ev.type === 'assistant.message_appended') {
      if (ev.message.kind === 'agent' || ev.message.kind === 'system') {
        setAssistantStreaming((prev) => {
          if (!(ev.message.taskId in prev)) return prev;
          const next = { ...prev };
          delete next[ev.message.taskId];
          return next;
        });
      }
      setAssistantState((prev) => {
        const list = prev.messagesByConversation[ev.message.taskId] ?? [];
        if (list.some((m) => m.id === ev.message.id)) return prev;
        return {
          ...prev,
          messagesByConversation: {
            ...prev.messagesByConversation,
            [ev.message.taskId]: [...list, ev.message],
          },
        };
      });
      return;
    }
    if (ev.type === 'assistant.message_updated') {
      setAssistantState((prev) => {
        const list = prev.messagesByConversation[ev.message.taskId] ?? [];
        const idx = list.findIndex((m) => m.id === ev.message.id);
        const nextList =
          idx === -1 ? [...list, ev.message] : list.map((m, i) => (i === idx ? ev.message : m));
        return {
          ...prev,
          messagesByConversation: {
            ...prev.messagesByConversation,
            [ev.message.taskId]: nextList,
          },
        };
      });
    }
  }, [invalidateGlobalRoleModels, loadRoleModels, refreshAvailabilitySilent, refreshOperationApprovals]);

  const rotationGraceTimerRef = useRef<number | null>(null);
  const rotationGuardRef = useRef<RendererSessionRotationGuard>(new RendererSessionRotationGuard());
  const needsPairingRef = useRef<boolean>(false);
  needsPairingRef.current = needsPairing;

  const resetSessionAndShowPairing = useCallback((message: string) => {
    sessionGenRef.current += 1;
    approvalsFetchInFlightRef.current = false;
    sessionEpochRef.current += 1;
    setSessionEpoch(sessionEpochRef.current);
    assistantModelsReqSeqRef.current += 1;
    initialBootstrapPromise = null;
    clientRef.current?.disconnect();
    clientRef.current = null;
    writeStoredHumanToken(null);
    writeStoredActiveTaskId(null);
    clearStoredAssistantNavigation();
    setActiveView('tasks');
    setActiveAssistantConvId('assistant-default');
    setAssistantState(EMPTY_ASSISTANT_STATE);
    setDispatchDrafts({});
    changeControls.reset();
    setAssistantDrafts({});
    setAssistantQuotes({});
    setAssistantStreaming({});
    setAssistantModels(undefined);
    setAssistantModelsLoading(false);
    setAssistantModelsError(undefined);
    assistantModelsLoadedRef.current = false;
    assistantModelsInFlightRef.current = false;
    setConnectionState('disconnected');
    setProjects([]);
    setActiveProjectFilter('all');
    setShowProjectModal(false);
    setTasks([]);
    setLinks([]);
    setRoles([]);
    setAgentAvailability([]);
    setLegacyDemoData(null);
    setLegacyDemoNotice(null);
    setAgentGroups([]);
    setSessions([]);
    setBridges([]);
    setGitlabConfig({
      baseUrl: '',
      projectId: '',
      hasPersonalPat: false,
      roleBots: [],
    });
    setMessagesByTask({});
    setStreamingByTask({});
    setActiveTaskId(null);
    setShowSettings(false);
    setShowGroupsModal(false);
    setShowProfilesModal(false);
    setAgentProfiles([]);
    setProfilesLoading(false);
    setProfilesError(null);
    setShowNewModal(false);
    setNewTaskSyncNotice(null);
    modelsLoadedRef.current.clear();
    modelsInFlightRef.current.clear();
    modelsReqSeqRef.current = {};
    setModelsByRole({});
    setLoadingModelsByRole({});
    setModelErrorByRole({});
    setOperationApprovals([]);
    setOperationDefinitions([]);
    setShowApprovalPanel(false);
    setResolvingApprovalIds(new Set());
    setApprovalFeedbackById({});
    setApprovalSyncNotice(null);
    approvalPanelDismissedRef.current = false;
    setClientReady(false);
    setErrorBanner(null);
    needsPairingRef.current = true;
    if (rotationGraceTimerRef.current !== null) {
      window.clearTimeout(rotationGraceTimerRef.current);
      rotationGraceTimerRef.current = null;
    }
    rotationGuardRef.current.invalidateActive();
    setNeedsPairing(true);
    setPairingError(message);
  }, []);

  const clearRotationTimerOnly = useCallback(() => {
    if (rotationGraceTimerRef.current !== null) {
      window.clearTimeout(rotationGraceTimerRef.current);
      rotationGraceTimerRef.current = null;
    }
  }, []);

  const clearRotationTransition = useCallback(() => {
    clearRotationTimerOnly();
    rotationGuardRef.current.invalidateActive();
  }, [clearRotationTimerOnly]);

  const connectWithHumanToken = useCallback(
    async (token: string, isCancelled: () => boolean) => {
      clearRotationTransition();
      sessionGenRef.current += 1;
      const gen = sessionGenRef.current;
      approvalsFetchInFlightRef.current = false;
      clientRef.current?.disconnect();
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const client = new QuestClient({
        baseUrl: window.location.origin,
        wsUrl: `${wsProto}//${window.location.host}/ws`,
        token,
      });
      clientRef.current = client;
      client.onConnectionState((state) => {
        if (clientRef.current === client && sessionGenRef.current === gen) setConnectionState(state);
      });
      client.onEvent((event) => {
        if (clientRef.current === client && sessionGenRef.current === gen) applyEvent(event);
      });
      client.onUnauthorized((reason) => {
        if (clientRef.current !== client || sessionGenRef.current !== gen) return;
        // Explicit active revocation ALWAYS logs out immediately — never delayed.
        if (reason === 'session_revoked') {
          clearRotationTransition();
          resetSessionAndShowPairing('当前人类会话已失效或被撤销，请重新输入引导码配对。');
          return;
        }
        const desktopBridge = getWindowDesktopBridge();
        const hasDesktopRotationBridge =
          desktopBridge?.isDesktop === true && typeof desktopBridge.onSessionRotated === 'function';
        // During a Desktop-Main-announced trusted rotation transition on THIS exact gen,
        // absorb old HTTP 401 and WS 4001(session_rotated) without unmounting the workbench.
        if (hasDesktopRotationBridge && rotationGuardRef.current.markUnauthorizedObserved(gen)) {
          return;
        }
        // Fallback grace strictly for legacy bridges without state channel when WS closes with session_rotated.
        if (
          reason === 'session_rotated'
          && hasDesktopRotationBridge
          && typeof desktopBridge.onSessionRotationState !== 'function'
        ) {
          clearRotationTransition();
          rotationGraceTimerRef.current = window.setTimeout(() => {
            rotationGraceTimerRef.current = null;
            if (clientRef.current !== client || sessionGenRef.current !== gen) return;
            resetSessionAndShowPairing('当前人类会话已失效或被撤销，请重新输入引导码配对。');
          }, 1500);
          return;
        }
        clearRotationTransition();
        resetSessionAndShowPairing('当前人类会话已失效或被撤销，请重新输入引导码配对。');
      });

      const snap = await client.getSnapshot();
      if (isCancelled() || sessionGenRef.current !== gen || clientRef.current !== client) {
        client.disconnect();
        return;
      }
      writeStoredHumanToken(token);
      setProjects(snap.projects ?? []);
      setTasks(snap.tasks);
      setLinks(snap.links);
      setRoles(snap.roles);
      if (Array.isArray(snap.profiles)) {
        setAgentProfiles(snap.profiles);
      }
      setAgentAvailability(snap.agentAvailability ?? []);
      setLegacyDemoData(snap.legacyDemoData ?? null);
      setAgentGroups(snap.agentGroups ?? []);
      setSessions(snap.sessions);
      setBridges(snap.bridges);
      setGitlabConfig(snap.gitlabConfig);
      setMessagesByTask(snap.messagesByTask);
      const initialApprovals = snap.operationApprovals ?? [];
      setOperationApprovals(initialApprovals);
      if (snap.assistant) {
        setAssistantState(restoreChanges(EMPTY_ASSISTANT_STATE, snap.assistant));
        setAssistantStreaming({});
      }
      const restoredTaskId = readStoredActiveTaskId();
      if (restoredTaskId && snap.tasks.some((t) => t.id === restoredTaskId)) {
        setActiveTaskId(restoredTaskId);
      }
      setNeedsPairing(false);
      setPairingError(null);
      setClientReady(true);
      setErrorBanner(null);
      client.connect();
      void client
        .listOperations()
        .catch(() => [] as OperationDefinition[])
        .then((defs) => {
          if (isCancelled() || sessionGenRef.current !== gen || clientRef.current !== client) return;
          setOperationDefinitions(defs);
        });
      void listAgentProfiles(client)
        .then((profiles) => {
          if (isCancelled() || sessionGenRef.current !== gen || clientRef.current !== client) return;
          setAgentProfiles(profiles);
          setProfilesError(null);
        })
        .catch((err) => {
          if (isCancelled() || sessionGenRef.current !== gen || clientRef.current !== client) return;
          setProfilesError(classifyProfileError(err));
        });
    },
    [applyEvent, resetSessionAndShowPairing],
  );

  useEffect(() => {
    let cancelled = false;
    const isCancelled = () => cancelled;
    (async () => {
      try {
        const boot = await resolveInitialHumanToken();
        if (cancelled) return;
        if (boot.error) {
          resetSessionAndShowPairing(
            '一次性引导码无效、已使用或已过期，请输入 Quest Daemon 终端输出的新引导码重新配对。',
          );
          return;
        }
        if (boot.token) {
          await connectWithHumanToken(boot.token, isCancelled);
          return;
        }
        if (!cancelled) {
          setNeedsPairing(true);
          setErrorBanner(null);
        }
      } catch (err) {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('(401)') || msg.includes('401') || msg.includes('bootstrap exchange failed')) {
            resetSessionAndShowPairing(
              '本地会话凭据无效或已撤销，请输入 Quest Daemon 终端输出的一次性引导码重新配对。',
            );
          } else {
            setErrorBanner(`无法连接 Quest Daemon（请先运行 npm run dev:daemon）：${msg}`);
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      clearRotationTransition();
      clientRef.current?.disconnect();
    };
  }, [clearRotationTransition, connectWithHumanToken, resetSessionAndShowPairing]);

  useEffect(() => {
    const desktopBridge = getWindowDesktopBridge();
    if (desktopBridge?.isDesktop !== true || typeof desktopBridge.onSessionRotated !== 'function') {
      return;
    }
    const hasStateProtocol = typeof desktopBridge.onSessionRotationState === 'function';
    let cancelled = false;
    const unsubscribeState = desktopBridge.onSessionRotationState?.((payload) => {
      if (cancelled) return;
      if (payload.state === 'started') {
        const startedGen = sessionGenRef.current;
        if (needsPairingRef.current) return;
        if (!rotationGuardRef.current.begin(payload.rotationId, startedGen)) return;
        clearRotationTimerOnly();
        // Bounded safety timeout matching DaemonManager's rotate timeout so a lost IPC
        // permanently retires this rotationId and logs out if unauthorized was observed.
        rotationGraceTimerRef.current = window.setTimeout(() => {
          rotationGraceTimerRef.current = null;
          const res = rotationGuardRef.current.timeout(payload.rotationId, sessionGenRef.current);
          if (res.matched && res.shouldResetToPairing) {
            resetSessionAndShowPairing('桌面会话轮换超时，请重新配对。');
          }
        }, 5500);
        return;
      }
      if (payload.state === 'failed') {
        const res = rotationGuardRef.current.fail(payload.rotationId, sessionGenRef.current);
        if (!res.matched) return;
        clearRotationTimerOnly();
        if (res.shouldResetToPairing) {
          resetSessionAndShowPairing('桌面会话轮换失败，原会话已失效，请重新配对。');
        }
      }
    });
    const unsubscribeRotated = desktopBridge.onSessionRotated((payload) => {
      if (cancelled) return;
      const decision = rotationGuardRef.current.consumeRotated({
        hasStateProtocol,
        token: typeof payload?.token === 'string' ? payload.token : '',
        rotationId: payload?.rotationId,
        currentSessionGen: sessionGenRef.current,
        isLoggedOut: needsPairingRef.current,
      });
      if (!decision.accepted) return;
      clearRotationTimerOnly();
      // Update stored token immediately and reconnect in-place without unmounting
      // the workbench so same-user drafts and tracking intent are preserved.
      writeStoredHumanToken(decision.token);
      const expectedNextGen = sessionGenRef.current + 1;
      void connectWithHumanToken(decision.token, () => cancelled).catch((err) => {
        // Stale async failure MUST NOT clear a newer session or newer rotation round.
        if (cancelled || sessionGenRef.current !== expectedNextGen) return;
        if (err instanceof QuestApiError && (err.status === 401 || err.status === 403)) {
          resetSessionAndShowPairing('轮换后的桌面会话已失效，请重新配对。');
          return;
        }
        setErrorBanner('桌面会话已更新，正在等待本地服务恢复连接…');
      });
    });
    return () => {
      cancelled = true;
      unsubscribeState?.();
      unsubscribeRotated();
    };
  }, [clearRotationTimerOnly, connectWithHumanToken, resetSessionAndShowPairing]);

  const handleSubmitPairingCode = async () => {
    const code = pairingCodeInput.trim();
    if (!code || pairingSubmitting) return;
    setPairingSubmitting(true);
    setPairingError(null);
    try {
      const exchanged = await QuestClient.exchangeLocalBootstrap(window.location.origin, {
        code,
        label: 'local-web',
      });
      initialBootstrapPromise = Promise.resolve({ token: exchanged.token });
      await connectWithHumanToken(exchanged.token, () => false);
      setPairingCodeInput('');
    } catch (err) {
      initialBootstrapPromise = null;
      setPairingError(
        `配对失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setPairingSubmitting(false);
    }
  };

  const reloadAgentProfiles = useCallback(async (): Promise<AgentProfile[]> => {
    const client = clientRef.current;
    if (!client) {
      const err = classifyProfileError(new Error('Not connected'));
      setProfilesError(err);
      throw err;
    }
    setProfilesLoading(true);
    setProfilesError(null);
    try {
      const list = await listAgentProfiles(client);
      setAgentProfiles(list);
      return list;
    } catch (err) {
      const classified = classifyProfileError(err);
      setProfilesError(classified);
      throw classified;
    } finally {
      setProfilesLoading(false);
    }
  }, []);

  const syncAfterProfileMutation = useCallback(async (saved: AgentProfile) => {
    invalidateGlobalRoleModels(saved.id);
    setAgentProfiles((prev) => upsertProfileInList(prev, saved));
    const client = clientRef.current;
    if (!client) {
      setRoles((prev) => mergeProfileIntoRoles(prev, saved));
      return;
    }
    try {
      const snap = await client.getSnapshot();
      setProjects(snap.projects ?? []);
      setTasks(snap.tasks);
      setLinks(snap.links);
      setRoles(snap.roles);
      if (Array.isArray(snap.profiles)) {
        setAgentProfiles(snap.profiles);
      }
      setAgentAvailability(snap.agentAvailability ?? []);
      setLegacyDemoData(snap.legacyDemoData ?? null);
      setAgentGroups(snap.agentGroups ?? []);
      setSessions(snap.sessions);
      setBridges(snap.bridges);
      setGitlabConfig(snap.gitlabConfig);
      setMessagesByTask(snap.messagesByTask);
    } catch {
      setRoles((prev) => mergeProfileIntoRoles(prev, saved));
    }
  }, [invalidateGlobalRoleModels]);

  const handleCreateProfile = useCallback(
    async (input: { name: string; runtimeKind: AgentProfileRuntimeKind }) => {
      const client = clientRef.current;
      if (!client) throw classifyProfileError(new Error('Not connected'));
      const created = await createAgentProfile(client, input);
      await syncAfterProfileMutation(created);
      return created;
    },
    [syncAfterProfileMutation],
  );

  const handleUpdateProfile = useCallback(
    async (input: {
      id: string;
      name: string;
      runtimeKind: AgentProfileRuntimeKind;
      expectedRevision: number;
    }) => {
      const client = clientRef.current;
      if (!client) throw classifyProfileError(new Error('Not connected'));
      const updated = await updateAgentProfile(client, input.id, {
        name: input.name,
        runtimeKind: input.runtimeKind,
        expectedRevision: input.expectedRevision,
      });
      await syncAfterProfileMutation(updated);
      return updated;
    },
    [syncAfterProfileMutation],
  );

  const openProfilesModal = useCallback(() => {
    setShowProfilesModal(true);
    if (clientRef.current) {
      void reloadAgentProfiles().catch(() => {
        // Error surfaced via profilesError in modal
      });
    }
  }, [reloadAgentProfiles]);

  const handleRecheckAvailability = useCallback(async () => {
    if (!clientRef.current) return;
    setRecheckingAvailability(true);
    try {
      const updated = await clientRef.current.recheckAgentAvailability();
      setAgentAvailability(updated);
      for (const item of updated) {
        modelsLoadedRef.current.delete(getRoleModelCacheKey(item.roleId));
      }
    } finally {
      setRecheckingAvailability(false);
    }
  }, []);

  const handleCleanupLegacyDemo = useCallback(async () => {
    if (!clientRef.current) {
      throw new Error('Not connected');
    }
    setCleaningLegacyDemo(true);
    setLegacyDemoNotice(null);
    try {
      const res = await clientRef.current.cleanupLegacyDemoData();
      const snap = await clientRef.current.getSnapshot();
      setTasks(snap.tasks);
      setLinks(snap.links);
      setRoles(snap.roles);
      setAgentAvailability(snap.agentAvailability ?? []);
      setLegacyDemoData(snap.legacyDemoData ?? null);
      setSessions(snap.sessions);
      setMessagesByTask(snap.messagesByTask);
      const summaryParts = [`已安全清理 ${res.removedTaskIds.length} 个未修改的旧演示任务`];
      if (res.removedDemoRole) summaryParts.push('已移除未被引用的 Demo Bot');
      if (res.retainedTasks.length > 0) {
        summaryParts.push(`已保留 ${res.retainedTasks.length} 个含真实修改或对话的任务`);
      }
      setLegacyDemoNotice(summaryParts.join('；'));
      return res;
    } finally {
      setCleaningLegacyDemo(false);
    }
  }, []);

  const activeProject =
    activeProjectFilter !== 'all' && activeProjectFilter !== 'unassigned'
      ? projects.find((p) => p.id === activeProjectFilter) ?? null
      : null;

  const visibleTasks =
    activeProjectFilter === 'all'
      ? tasks
      : activeProjectFilter === 'unassigned'
        ? tasks.filter((t) => !t.projectId)
        : tasks.filter((t) => t.projectId === activeProjectFilter);

  const openNewTaskModal = useCallback(() => {
    setNewTaskError('');
    setNewTaskSyncNotice(null);
    setNewTaskProjectId(activeProject?.id ?? '');
    setNewMembers(pickDefaultNewMembers(roles, agentAvailability));
    setShowNewModal(true);
  }, [roles, agentAvailability, activeProject?.id]);

  const availabilityByRole = Object.fromEntries(agentAvailability.map((a) => [a.roleId, a]));
  const allAgentsUnavailable =
    agentAvailability.length > 0 &&
    agentAvailability.every((a) => a.status === 'not_found' || a.status === 'unavailable');
  const newTaskHasDuplicateBaseAgents = findDuplicateBaseAgents(newMembers, roles).length > 0;

  useEffect(() => {
    if (clientReady && showNewModal) {
      for (const m of newMembers) {
        if (m.roleId && roles.some((r) => r.id === m.roleId)) void loadRoleModels(m.roleId);
      }
    }
  }, [clientReady, showNewModal, newMembers, roles, loadRoleModels]);

  const handleCreateTask = async () => {
    if (
      !clientRef.current ||
      !newTitle.trim() ||
      (!allAgentsUnavailable && newMembers.length === 0) ||
      newTaskHasDuplicateBaseAgents
    ) {
      return;
    }
    setNewTaskError('');
    setNewTaskSyncNotice(null);
    try {
      const created = await clientRef.current.createTask({
        ...(newTaskProjectId ? { projectId: newTaskProjectId } : {}),
        tags: newTags,
        title: newTitle.trim(),
        description: newDesc.trim(),
        members: newMembers,
      });
      setNewTitle('');
      setNewDesc('');
      setNewTags(['需求']);
      setNewMembers(pickDefaultNewMembers(roles, agentAvailability));
      setShowNewModal(false);
      setActiveTaskId(created.id);
    } catch (err) {
      setNewTaskError(err instanceof Error ? err.message : String(err));
    }
  };

  const activeTask = activeTaskId ? tasks.find((t) => t.id === activeTaskId) ?? null : null;
  // 委派票据只在能完整核对内容、收件人和归档状态的委派记录内操作。
  const dispatchTickets = new Map<string, string | null>();
  for (const { approvalId, id } of assistantState.dispatches ?? []) {
    dispatchTickets.set(approvalId, dispatchTickets.has(approvalId) ? null : id);
  }
  const generalApprovals = operationApprovals.filter((ticket) =>
    !isAssistantDispatchTicket(ticket) || !dispatchTickets.get(ticket.id));
  const dispatchApprovals = operationApprovals.filter((ticket) =>
    isAssistantDispatchTicket(ticket) && dispatchTickets.get(ticket.id));
  const pendingOperationApprovalsCount = generalApprovals.filter((t) => t.status === 'pending').length;

  useEffect(() => {
    if (activeView !== 'assistant' && pendingOperationApprovalsCount && !approvalPanelDismissedRef.current) {
      setShowApprovalPanel(true);
    }
  }, [pendingOperationApprovalsCount, activeView]);

  const toggleApprovalPanel = () => {
    setShowApprovalPanel((prev) => {
      const next = !prev;
      approvalPanelDismissedRef.current = !next;
      return next;
    });
  };

  if (needsPairing && !clientReady) {
    return (
      <div className="h-screen w-screen flex items-center justify-center p-4 bg-surface-bg text-content-primary">
        <div className="w-full max-w-md bg-surface-card border border-divider rounded-card p-6 flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <h1 className="text-base font-medium text-content-primary">连接本地 Quest Daemon</h1>
            <p className="text-xs text-content-secondary">
              为防止本机 Agent 通过回环地址取得人类权限，请输入 Daemon 终端输出的一次性引导码或配对凭据。
            </p>
          </div>
          {pairingError && (
            <div
              role="alert"
              className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-danger"
            >
              {pairingError}
            </div>
          )}
          <div className="flex flex-col gap-1.5">
            <label htmlFor="quest-pairing-code" className="text-xs text-content-secondary">
              引导码 / 配对凭据
            </label>
            <input
              id="quest-pairing-code"
              type="password"
              value={pairingCodeInput}
              onChange={(e) => setPairingCodeInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSubmitPairingCode();
                }
              }}
              placeholder="粘贴 qboot_... 或配对凭据"
              className="border border-divider rounded-md px-3 py-2 text-sm bg-surface-bg text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
            />
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={!pairingCodeInput.trim() || pairingSubmitting}
              onClick={() => void handleSubmitPairingCode()}
              className="bg-content-primary text-surface-bg rounded-btn px-4 py-1.5 text-sm font-medium hover:opacity-90 disabled:opacity-40"
            >
              {pairingSubmitting ? '正在验证…' : '配对并进入'}
            </button>
          </div>
        </div>
      </div>
    );
  }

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
              onClick={openNewTaskModal}
              className="w-8 h-8 rounded-btn bg-brand text-white flex items-center justify-center hover:opacity-90"
              title="新任务"
              aria-label="新任务"
            >
              <Plus className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveView('assistant');
                setActiveTaskId(null);
              }}
              className={`w-9 h-9 rounded-btn flex items-center justify-center ${
                activeView === 'assistant'
                  ? 'bg-brand-subtle text-content-primary'
                  : 'text-content-secondary hover:text-content-primary hover:bg-surface-subtle'
              }`}
              title="个人助理"
              aria-label="个人助理"
            >
              <Sparkles className="w-[18px] h-[18px]" />
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveView('tasks');
                setActiveTaskId(null);
              }}
              className={`w-9 h-9 rounded-btn flex items-center justify-center ${
                activeView === 'tasks'
                  ? 'bg-brand-subtle text-content-primary'
                  : 'text-content-secondary hover:text-content-primary hover:bg-surface-subtle'
              }`}
              title="任务总览"
              aria-label="任务总览"
            >
              <Kanban className="w-[18px] h-[18px]" />
            </button>
            <button
              type="button"
              onClick={toggleApprovalPanel}
              className={`relative w-9 h-9 rounded-btn flex items-center justify-center ${
                showApprovalPanel
                  ? 'bg-brand-subtle text-content-primary'
                  : 'text-content-secondary hover:text-content-primary hover:bg-surface-subtle'
              }`}
              title={`待处理审批 (${pendingOperationApprovalsCount})`}
              aria-label={`待处理审批，${pendingOperationApprovalsCount} 项待批准`}
            >
              <ShieldAlert className="w-[18px] h-[18px]" />
              {pendingOperationApprovalsCount > 0 ? (
                <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-accent" />
              ) : null}
            </button>
            <button
              type="button"
              onClick={openProfilesModal}
              className="w-9 h-9 rounded-btn text-content-secondary hover:text-content-primary hover:bg-surface-subtle flex items-center justify-center"
              title="智能体管理"
              aria-label="智能体管理"
            >
              <Bot className="w-[18px] h-[18px]" />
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
              onClick={openNewTaskModal}
              className="w-full bg-brand text-white rounded-btn py-1.5 px-3 text-sm font-medium flex items-center justify-center gap-1.5 hover:opacity-90"
            >
              <Plus className="w-4 h-4" />
              <span>新任务</span>
            </button>

            <nav className="flex flex-col gap-0.5">
              <button
                type="button"
                onClick={() => {
                  setActiveView('assistant');
                  setActiveTaskId(null);
                }}
                className={`flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-sm ${
                  activeView === 'assistant' && !activeTaskId
                    ? 'bg-brand-subtle text-content-primary font-medium'
                    : 'text-content-secondary hover:text-content-primary'
                }`}
              >
                <Sparkles className="w-4 h-4" />
                <span className="truncate">
                  {assistantState.config?.profile.name ?? '个人助理'}
                </span>
                <span className="ml-auto text-xs font-mono text-content-tertiary">
                  {assistantState.conversations.filter((c) => c.status === 'active').length}
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveView('tasks');
                  setActiveProjectFilter('all');
                  setActiveTaskId(null);
                }}
                className={`flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-sm ${
                  activeView === 'tasks' && !activeTaskId && activeProjectFilter === 'all'
                    ? 'bg-brand-subtle text-content-primary font-medium'
                    : 'text-content-secondary hover:text-content-primary'
                }`}
              >
                <Kanban className="w-4 h-4" />
                <span>任务总览</span>
                <span className="ml-auto text-xs font-mono text-content-tertiary">{tasks.length}</span>
              </button>
              <button
                type="button"
                onClick={toggleApprovalPanel}
                aria-expanded={showApprovalPanel}
                className={`flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-sm ${
                  showApprovalPanel
                    ? 'bg-brand-subtle text-content-primary font-medium'
                    : 'text-content-secondary hover:text-content-primary'
                }`}
              >
                <ShieldAlert
                  className={`w-4 h-4 ${pendingOperationApprovalsCount > 0 ? 'text-accent' : ''}`}
                />
                <span>待处理审批</span>
                <span
                  className={`ml-auto text-xs font-mono ${
                    pendingOperationApprovalsCount > 0
                      ? 'text-accent font-medium'
                      : 'text-content-tertiary'
                  }`}
                >
                  {pendingOperationApprovalsCount}
                </span>
              </button>
              <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-sm text-content-tertiary">
                <GitPullRequest className="w-4 h-4" />
                <span>GitLab 工作台</span>
                <span className="ml-auto text-[10px] font-mono">M3</span>
              </div>
              <button
                type="button"
                onClick={openProfilesModal}
                className="flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-sm text-content-secondary hover:text-content-primary"
              >
                <Bot className="w-4 h-4" />
                <span>智能体管理</span>
                <span className="ml-auto text-[10px] font-mono text-content-tertiary">
                  {agentProfiles.length || roles.length}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setShowGroupsModal(true)}
                className="flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-sm text-content-secondary hover:text-content-primary"
              >
                <Users className="w-4 h-4" />
                <span>协作组预设</span>
                <span className="ml-auto text-[10px] font-mono text-content-tertiary">{agentGroups.length}</span>
              </button>
              <button
                type="button"
                onClick={() => setShowSettings(true)}
                className="flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-sm text-content-secondary hover:text-content-primary"
              >
                <MessageSquare className="w-4 h-4" />
                <span>通道与凭据设置</span>
                <span className="ml-auto text-[10px] font-mono text-content-tertiary">{bridges.length}</span>
              </button>
              <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-sm text-content-tertiary">
                <Blocks className="w-4 h-4" />
                <span>工具扩展</span>
                <span className="ml-auto text-[10px] font-mono">M3</span>
              </div>
            </nav>

            <div className="border-t border-divider" />

            {/* Projects Section */}
            <div className="flex flex-col gap-1 max-h-[34%] overflow-y-auto">
              <div className="flex items-center justify-between px-2 py-0.5">
                <span className="text-[11px] font-medium text-content-tertiary">项目</span>
                <button
                  type="button"
                  onClick={() => setShowProjectModal(true)}
                  aria-label="添加项目"
                  title="打开目录或克隆仓库"
                  className="p-0.5 rounded-btn text-content-secondary hover:text-content-primary hover:bg-surface-subtle"
                >
                  <FolderPlus className="w-3.5 h-3.5" />
                </button>
              </div>
              {projects.length === 0 ? (
                <button
                  type="button"
                  onClick={() => setShowProjectModal(true)}
                  className="text-left px-2.5 py-1.5 rounded-btn text-xs text-content-tertiary hover:text-content-primary hover:bg-surface-subtle"
                >
                  + 打开目录或克隆仓库
                </button>
              ) : (
                <>
                  {projects.map((p) => {
                    const count = tasks.filter((t) => t.projectId === p.id).length;
                    const isSelected = activeProjectFilter === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setActiveView('tasks');
                          setActiveProjectFilter(p.id);
                          setActiveTaskId(null);
                        }}
                        title={p.rootPath}
                        className={`flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-xs min-w-0 ${
                          isSelected
                            ? 'bg-brand-subtle text-content-primary font-medium'
                            : 'text-content-secondary hover:text-content-primary hover:bg-surface-subtle'
                        }`}
                      >
                        {p.isGitRepo ? (
                          <FolderGit2 className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <Folder className="w-3.5 h-3.5 shrink-0" />
                        )}
                        <span className="truncate">{p.name}</span>
                        <span className="ml-auto text-[11px] font-mono text-content-tertiary shrink-0">
                          {count}
                        </span>
                      </button>
                    );
                  })}
                  {tasks.some((t) => !t.projectId) ? (
                    <button
                      type="button"
                      onClick={() => {
                        setActiveView('tasks');
                        setActiveProjectFilter('unassigned');
                        setActiveTaskId(null);
                      }}
                      className={`flex items-center gap-2 px-2.5 py-1.5 rounded-btn text-xs min-w-0 ${
                        activeProjectFilter === 'unassigned'
                          ? 'bg-brand-subtle text-content-primary font-medium'
                          : 'text-content-tertiary hover:text-content-primary hover:bg-surface-subtle'
                      }`}
                    >
                      <span className="truncate">未归属任务</span>
                      <span className="ml-auto text-[11px] font-mono shrink-0">
                        {tasks.filter((t) => !t.projectId).length}
                      </span>
                    </button>
                  ) : null}
                </>
              )}
            </div>

            <div className="border-t border-divider" />

            <div className="flex-1 overflow-y-auto flex flex-col gap-1">
              <div className="px-2 py-1 text-[11px] font-medium text-content-tertiary">
                {activeProject ? `${activeProject.name} · 任务` : '最近任务'}
              </div>
              {visibleTasks.map((t) => {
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
                  title="通道与凭据设置"
                  aria-label="通道与凭据设置"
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

        <div className="flex-1 min-h-0 flex overflow-hidden">
          {activeView === 'assistant' ? (
            <AssistantWorkspace
              key={sessionEpoch}
              changeControls={changeControls}
              assistant={assistantState}
              reportControls={{
                messages: messagesByTask, tickets: operationApprovals, connected: connectionState === 'connected',
                resolveTaskApproval: async (taskId, messageId, approved) => {
                  const client = clientRef.current;
                  if (!client || sessionEpochRef.current !== sessionEpoch) throw Error('连接已变化');
                  await client.resolveApproval(taskId, messageId, { approved });
                },
                resolve: typeof clientRef.current?.resolveAssistantReport === 'function' ? async (id, input) => {
                  const client = clientRef.current;
                  if (!client?.resolveAssistantReport || sessionEpochRef.current !== sessionEpoch) throw Error('连接已变化');
                  const result = await client.resolveAssistantReport(id, input);
                  if (clientRef.current !== client || sessionEpochRef.current !== sessionEpoch) return;
                  if (result.id !== id || result.status === 'open') throw Error('请核对最新回报');
                  setAssistantState((prev) => upsertReport(prev, result, true));
                } : undefined,
              }}
              dispatchControls={{
                editor: {
                  roles, agentGroups, modelsByRole, loadingModelsByRole, modelErrorByRole,
                  onLoadRoleModels: loadRoleModels, availabilityByRole, recheckingAvailability,
                  onRecheckAvailability: handleRecheckAvailability,
                },
                approval: {
                  tasks, definitions: operationDefinitions, desktopAuthStatus,
                  onResolve: handleResolveOperationApproval, onRevoke: handleRevokeOperationApproval,
                  onSelectTask: setActiveTaskId,
                },
                tickets: dispatchApprovals, resolving: resolvingApprovalIds,
                feedback: approvalFeedbackById, sessions,
                drafts: dispatchDrafts,
                setDraft: (key, draft) => {
                  if (sessionEpochRef.current !== sessionEpoch) return;
                  setDispatchDrafts((prev) => {
                    const next = { ...prev };
                    if (draft) next[key] = draft;
                    else delete next[key];
                    return next;
                  });
                },
                request: async (conversationId, input) => {
                  const client = clientRef.current;
                  if (sessionEpochRef.current !== sessionEpoch) return;
                  if (!client) throw new Error('未连接到 Quest，请重新连接后申请。');
                  const item = await client.requestAssistantDispatch(conversationId, input);
                  if (sessionEpochRef.current !== sessionEpoch || clientRef.current !== client) return;
                  setAssistantState((prev) => upsertDispatch(prev, item));
                  void refreshOperationApprovals({ silent: true });
                },
                resume: async ({ id, approvalId }) => {
                  const client = clientRef.current;
                  if (sessionEpochRef.current !== sessionEpoch || resolvingApprovalIds.has(approvalId)) return;
                  // 默认对话和来源专题共享同一张票据，切换视图也不能重复续办或同时撤销。
                  setResolvingApprovalIds((prev) => new Set(prev).add(approvalId));
                  try {
                    if (!client) throw new Error('未连接到 Quest，请重新连接后核对委派状态。');
                    const item = await client.resumeAssistantDispatch(id);
                    if (sessionEpochRef.current !== sessionEpoch || clientRef.current !== client) return;
                    setAssistantState((prev) => upsertDispatch(prev, item));
                  } finally {
                    if (sessionEpochRef.current === sessionEpoch) {
                      setResolvingApprovalIds((prev) => {
                        const next = new Set(prev);
                        next.delete(approvalId);
                        return next;
                      });
                    }
                  }
                },
              }}
              projects={projects}
              activeConversationId={activeAssistantConvId}
              onSelectConversation={(convId) => {
                if (sessionEpochRef.current !== sessionEpoch) return;
                setActiveAssistantConvId(convId);
              }}
              draftsByConversation={assistantDrafts}
              onChangeDraft={(convId, value) => {
                if (sessionEpochRef.current !== sessionEpoch) return;
                setAssistantDrafts((prev) => ({ ...prev, [convId]: value }));
              }}
              onClearDraftIfUnchanged={(convId, expectedDraft) => {
                if (sessionEpochRef.current !== sessionEpoch) return;
                setAssistantDrafts((prev) =>
                  prev[convId] === expectedDraft ? { ...prev, [convId]: '' } : prev,
                );
              }}
              quotesByConversation={assistantQuotes}
              onChangeQuotes={(convId, quotes) => {
                if (sessionEpochRef.current !== sessionEpoch) return;
                setAssistantQuotes((prev) => ({ ...prev, [convId]: quotes }));
              }}
              onClearQuotesIfUnchanged={(convId, expectedQuoteIds) => {
                if (sessionEpochRef.current !== sessionEpoch) return;
                setAssistantQuotes((prev) => {
                  const current = prev[convId] ?? [];
                  const unchanged =
                    current.length === expectedQuoteIds.length &&
                    current.every((q, idx) => q.messageId === expectedQuoteIds[idx]);
                  return unchanged ? { ...prev, [convId]: [] } : prev;
                });
              }}
              streamingByConversation={assistantStreaming}
              modelsCatalog={assistantModels}
              loadingModels={assistantModelsLoading}
              modelsError={assistantModelsError}
              onLoadModels={loadAssistantModels}
              onSetupAssistant={async (input) => {
                const client = clientRef.current;
                if (!client || sessionEpochRef.current !== sessionEpoch) return;
                const res = await client.setupAssistant(input);
                if (sessionEpochRef.current !== sessionEpoch || clientRef.current !== client) return;
                setActiveAssistantConvId(res.conversation.id);
              }}
              onUpdateProfile={async (input) => {
                const client = clientRef.current;
                if (!client || sessionEpochRef.current !== sessionEpoch) return;
                await client.updateAssistantProfile(input);
              }}
              onCreateTopic={async (input) => {
                const client = clientRef.current;
                if (!client || sessionEpochRef.current !== sessionEpoch) {
                  throw new Error('客户端未连接');
                }
                const created = await client.createAssistantTopic(input);
                if (sessionEpochRef.current !== sessionEpoch || clientRef.current !== client) {
                  throw new Error('会话已重置');
                }
                return created;
              }}
              onUpdateConversation={async (convId, input) => {
                const client = clientRef.current;
                if (!client || sessionEpochRef.current !== sessionEpoch) return;
                await client.updateAssistantConversation(convId, input);
              }}
              onArchiveConversation={async (convId) => {
                const client = clientRef.current;
                if (!client || sessionEpochRef.current !== sessionEpoch) return;
                await client.archiveAssistantConversation(convId);
              }}
              onSendMessage={async (convId, input) => {
                const client = clientRef.current;
                if (!client || sessionEpochRef.current !== sessionEpoch) throw Error('连接已变化');
                await client.sendAssistantMessage(convId, input);
              }}
              onUpdateSessionConfig={async (convId, input) => {
                const client = clientRef.current;
                if (!client || sessionEpochRef.current !== sessionEpoch) return;
                await client.updateAssistantSessionConfig(convId, input);
              }}
              onInterrupt={async (convId, turnId) => {
                const client = clientRef.current;
                if (!client || sessionEpochRef.current !== sessionEpoch) return;
                await client.interruptAssistant(convId, turnId);
              }}
              onRetryResume={async (convId) => {
                const client = clientRef.current;
                if (!client || sessionEpochRef.current !== sessionEpoch) return;
                await client.retryAssistantResume(convId);
              }}
              onReopenSession={async (convId, expectedExternalSessionId) => {
                const client = clientRef.current;
                if (!client || sessionEpochRef.current !== sessionEpoch) return;
                await client.reopenAssistantSession(convId, {
                  expectedExternalSessionId,
                });
              }}
            />
          ) : (
            <TaskBoard
              projects={projects}
              activeProject={activeProject}
              unassignedOnly={activeProjectFilter === 'unassigned'}
              tasks={visibleTasks}
              allTasksCount={tasks.length}
              links={links}
              roles={roles}
              profiles={agentProfiles}
              agentAvailability={agentAvailability}
              recheckingAvailability={recheckingAvailability}
              onRecheckAvailability={handleRecheckAvailability}
              legacyDemoData={legacyDemoData}
              cleaningLegacyDemo={cleaningLegacyDemo}
              onCleanupLegacyDemo={async () => {
                await handleCleanupLegacyDemo();
              }}
              legacyDemoNotice={legacyDemoNotice}
              sessions={sessions}
              onSelectTask={(id) => setActiveTaskId(id)}
              onOpenNewTask={openNewTaskModal}
              onOpenAddProject={() => setShowProjectModal(true)}
              onRenameProject={async (projectId, name) => {
                if (!clientRef.current) return;
                await clientRef.current.renameProject(projectId, { name });
              }}
              onUpdateProjectMergePolicy={async (projectId, githubMergePolicy) => {
                if (!clientRef.current) return;
                await clientRef.current.updateProjectMergePolicy(projectId, { githubMergePolicy });
              }}
              onRemoveProject={async (projectId) => {
                if (!clientRef.current) return;
                await clientRef.current.removeProject(projectId);
              }}
            />
          )}

          {showApprovalPanel ? (
            <ApprovalSidePanel
              approvals={generalApprovals}
              definitions={operationDefinitions}
              tasks={tasks}
              projects={projects}
              desktopAuthStatus={desktopAuthStatus}
              resolvingIds={resolvingApprovalIds}
              feedbackById={approvalFeedbackById}
              syncNotice={approvalSyncNotice}
              refreshing={refreshingApprovals}
              onRefresh={() => refreshOperationApprovals()}
              onResolve={handleResolveOperationApproval}
              onRevoke={handleRevokeOperationApproval}
              onSelectTask={(id) => setActiveTaskId(id)}
              onClose={() => {
                approvalPanelDismissedRef.current = true;
                setShowApprovalPanel(false);
              }}
            />
          ) : null}
        </div>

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
                changeControls={changeControls}
                assistantDispatch={assistantState.dispatches?.find((d) => d.taskId === activeTask.id)}
                projects={projects}
                onAssignTaskProject={async (projectId) => {
                  if (!clientRef.current) return;
                  await clientRef.current.assignTaskProject(activeTask.id, { projectId });
                }}
                allTasks={tasks}
                links={links}
                roles={roles}
                agentAvailability={agentAvailability}
                recheckingAvailability={recheckingAvailability}
                onRecheckAvailability={handleRecheckAvailability}
                agentGroups={agentGroups}
                sessions={sessions.filter((s) => s.taskId === activeTask.id)}
                modelsByRole={modelsByRole}
                loadingModelsByRole={loadingModelsByRole}
                modelErrorByRole={modelErrorByRole}
                onLoadRoleModels={loadRoleModels}
                onOpenManageGroups={() => setShowGroupsModal(true)}
                onUpdateSessionConfig={async (roleId, config) => {
                  if (!clientRef.current) return;
                  await clientRef.current.updateSessionConfig(activeTask.id, { roleId, ...config });
                }}
                onAddTaskMember={async (member) => {
                  if (!clientRef.current) return;
                  await clientRef.current.addTaskMember(activeTask.id, member);
                }}
                onReopenSession={async (roleId, expectedExternalSessionId) => {
                  if (!clientRef.current) return;
                  await clientRef.current.reopenSession(activeTask.id, roleId, {
                    expectedExternalSessionId,
                  });
                }}
                onRetrySessionResume={async (roleId) => {
                  if (!clientRef.current) return;
                  await clientRef.current.retrySessionResume(activeTask.id, roleId);
                }}
                messages={messagesByTask[activeTask.id] ?? []}
                streamingByRole={streamingByTask[activeTask.id] ?? {}}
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
                onSendMessage={async (input: {
                  content: string;
                  targetRoleIds: string[];
                  quoteMessageIds?: string[];
                  deliveryMode?: ChannelDeliveryMode;
                }) => {
                  if (!clientRef.current) return;
                  await clientRef.current.sendMessage(activeTask.id, input);
                }}
                onReconcileDelivery={async (deliveryId: string, action: ReconcileDeliveryAction) => {
                  if (!clientRef.current) return;
                  await clientRef.current.reconcileDelivery(activeTask.id, deliveryId, { action });
                }}
                onUpdateTaskSteps={async (input: UpdateTaskStepsInput) => {
                  if (!clientRef.current) return;
                  await clientRef.current.updateTaskSteps(activeTask.id, input);
                }}
                onUpdateTaskCollaboration={async (input: UpdateTaskCollaborationInput) => {
                  if (!clientRef.current) return;
                  await clientRef.current.updateTaskCollaboration(activeTask.id, input);
                }}
                onResolveApproval={async (messageId, approved) => {
                  if (!clientRef.current) return;
                  await clientRef.current.resolveApproval(activeTask.id, messageId, { approved });
                }}
                operationApprovals={generalApprovals}
                operationDefinitions={operationDefinitions}
                desktopAuthStatus={desktopAuthStatus}
                resolvingApprovalIds={resolvingApprovalIds}
                approvalFeedbackById={approvalFeedbackById}
                approvalSyncNotice={approvalSyncNotice}
                refreshingApprovals={refreshingApprovals}
                onRefreshOperationApprovals={() => refreshOperationApprovals()}
                onResolveOperationApproval={handleResolveOperationApproval}
                onRevokeOperationApproval={handleRevokeOperationApproval}
              />
            </div>
          </div>
        ) : null}
      </main>

      {/* Settings Modal (BaseAgents, ChannelBridges, GitHub & GitLab Credentials) */}
      {showSettings ? (
        <SettingsModal
          key={sessionEpoch}
          sessionEpoch={sessionEpoch}
          connectionState={connectionState}
          agentAvailability={agentAvailability}
          recheckingAvailability={recheckingAvailability}
          onRecheckAvailability={handleRecheckAvailability}
          legacyDemoData={legacyDemoData}
          cleaningLegacyDemo={cleaningLegacyDemo}
          onCleanupLegacyDemo={handleCleanupLegacyDemo}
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

      {/* AgentProfile Management Modal */}
      {showProfilesModal ? (
        <AgentProfilesModal
          profiles={agentProfiles}
          loading={profilesLoading}
          loadError={profilesError}
          agentAvailability={agentAvailability}
          onReload={reloadAgentProfiles}
          onCreateProfile={handleCreateProfile}
          onUpdateProfile={handleUpdateProfile}
          onClose={() => setShowProfilesModal(false)}
        />
      ) : null}

      {/* AgentGroup Presets Modal */}
      {showGroupsModal ? (
        <AgentGroupsModal
          roles={roles}
          agentAvailability={agentAvailability}
          recheckingAvailability={recheckingAvailability}
          onRecheckAvailability={handleRecheckAvailability}
          groups={agentGroups}
          modelsByRole={modelsByRole}
          loadingModelsByRole={loadingModelsByRole}
          modelErrorByRole={modelErrorByRole}
          onLoadRoleModels={loadRoleModels}
          onCreateGroup={async (input) => {
            if (!clientRef.current) throw new Error('Not connected');
            return clientRef.current.createAgentGroup(input);
          }}
          onUpdateGroup={async (groupId, input) => {
            if (!clientRef.current) throw new Error('Not connected');
            return clientRef.current.updateAgentGroup(groupId, input);
          }}
          onDeleteGroup={async (groupId) => {
            if (!clientRef.current) throw new Error('Not connected');
            await clientRef.current.deleteAgentGroup(groupId);
          }}
          onClose={() => setShowGroupsModal(false)}
        />
      ) : null}

      {/* Add Project Modal (Bind Local Directory or Clone Git Repository) */}
      {showProjectModal ? (
        <ProjectModal
          onBindProject={async (input) => {
            if (!clientRef.current) throw new Error('Not connected');
            return clientRef.current.bindProject(input);
          }}
          onCloneProject={async (input) => {
            if (!clientRef.current) throw new Error('Not connected');
            return clientRef.current.cloneProject(input);
          }}
          onCreated={(created) => {
            setActiveProjectFilter(created.id);
            setActiveTaskId(null);
          }}
          onClose={() => setShowProjectModal(false)}
        />
      ) : null}

      {/* New Task Modal */}
      {showNewModal ? (
        <div
          className="fixed inset-0 bg-content-primary/20 flex items-center justify-center p-4 z-40"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowNewModal(false);
          }}
        >
          <div className="w-full max-w-xl max-h-[88vh] bg-surface-card border border-divider rounded-card shadow-lg p-5 flex flex-col gap-3.5 overflow-y-auto">
            <h3 className="text-base font-medium text-content-primary">新建任务</h3>
            {newTaskError ? (
              <div
                role="alert"
                className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-danger"
              >
                {newTaskError}
              </div>
            ) : null}
            {newTaskSyncNotice ? (
              <div
                role="status"
                className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-content-secondary"
              >
                {newTaskSyncNotice}
              </div>
            ) : null}
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">所属项目</label>
              <CompactSelect
                ariaLabel="选择任务所属项目"
                variant="field"
                value={newTaskProjectId}
                displayLabel={
                  newTaskProjectId
                    ? projects.find((p) => p.id === newTaskProjectId)?.name ?? '独立任务（不归属项目）'
                    : '独立任务（不归属项目）'
                }
                options={[
                  { value: '', label: '独立任务（不归属项目）' },
                  ...projects.map((p) => ({
                    value: p.id,
                    label: p.name,
                    badge: p.isGitRepo ? 'Git' : '普通目录',
                  })),
                ]}
                onChange={setNewTaskProjectId}
              />
              {newTaskProjectId && projects.find((p) => p.id === newTaskProjectId) ? (
                <span className="text-[11px] font-mono text-content-tertiary truncate">
                  默认继承目录：{projects.find((p) => p.id === newTaskProjectId)!.rootPath}
                </span>
              ) : null}
            </div>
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
              <label className="text-xs text-content-secondary">协作 Agent 成员（同 Task 每种 BaseAgent 最多一位）</label>
              <MemberListEditor
                roles={roles}
                members={newMembers}
                onChange={setNewMembers}
                modelsByRole={modelsByRole}
                loadingModelsByRole={loadingModelsByRole}
                modelErrorByRole={modelErrorByRole}
                onLoadRoleModels={loadRoleModels}
                availabilityByRole={availabilityByRole}
                recheckingAvailability={recheckingAvailability}
                onRecheckAvailability={handleRecheckAvailability}
                agentGroups={agentGroups}
                onOpenManageGroups={() => setShowGroupsModal(true)}
                onOpenManageProfiles={openProfilesModal}
                minMembers={allAgentsUnavailable ? 0 : 1}
              />
            </div>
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
                disabled={
                  !newTitle.trim() ||
                  (!allAgentsUnavailable && newMembers.length === 0) ||
                  newTaskHasDuplicateBaseAgents
                }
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
