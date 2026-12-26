import { reconciliationLabels } from '../utils/assistantDispatch';
import type {
  AddTaskMemberInput,
  AgentAvailability,
  AgentGroup,
  AgentGroupMember,
  AgentRole,
  AgentRoleModelsResponse,
  AgentSession,
  AssistantDispatch,
  ChannelDeliveryMode,
  ChannelMessage,
  ChannelMessageDelivery,
  FileContentResponse,
  FileTreeNode,
  OperationApprovalTicket,
  OperationDefinition,
  Project,
  ReconcileDeliveryAction,
  Task,
  TaskLink,
  TaskParticipant,
  UpdateTaskCollaborationInput,
  UpdateTaskStepsInput,
} from '@quest/protocol';
import {
  AlertCircle,
  Archive,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronRight,
  Circle,
  FolderTree,
  GitBranchPlus,
  MessageSquare,
  Plus,
  Quote,
  RefreshCw,
  RotateCcw,
  Scale,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { AgentIcon } from './AgentIcon';
import { ApprovalSidePanel } from './ApprovalSidePanel';
import { CompactSelect } from './CompactSelect';
import { ConsensusCard } from './ConsensusCard';
import { FilePreviewPane } from './FilePreviewPane';
import { MemberListEditor } from './MemberListEditor';
import { ModelConfigControls } from './ModelConfigControls';
import { OperationApprovalCard } from './OperationApprovalCard';
import { TagPicker } from './TagPicker';
import type { DesktopSystemAuthStatus } from '../utils/desktopBridge';
import { getApprovalsForTask, sortOperationApprovals } from '../utils/operationApprovals';
import {
  filterParticipantBadge,
  getAvailabilityMeta,
  pickDefaultNewMembers,
} from '../utils/agentDisplay';
import {
  findDuplicateBaseAgents,
  getBaseAgentLabel,
  getDistinctBaseAgentLabel,
  getRoleModelCacheKey,
  getTaskPinnedProfile,
  getTaskPinnedProfiles,
  resolveAvailabilityForMember,
  resolveTaskMemberName,
  resolveTaskMemberRuntimeKind,
} from '../utils/agentProfiles';

export interface MemberStreamingEntry {
  messageId: string;
  roleId: string;
  authorName: string;
  text: string;
}

interface TaskPanelProps {
  task: Task;
  projects: Project[];
  onAssignTaskProject: (projectId: string | null) => Promise<void>;
  allTasks: Task[];
  links: TaskLink[];
  roles: AgentRole[];
  agentAvailability: AgentAvailability[];
  recheckingAvailability: boolean;
  onRecheckAvailability: () => Promise<void>;
  agentGroups: AgentGroup[];
  sessions: AgentSession[];
  modelsByRole: Record<string, AgentRoleModelsResponse>;
  loadingModelsByRole: Record<string, boolean>;
  modelErrorByRole: Record<string, string>;
  onLoadRoleModels: (roleId: string, refresh?: boolean, taskId?: string) => Promise<void>;
  onOpenManageGroups: () => void;
  onUpdateSessionConfig: (
    roleId: string,
    config: { model?: string; reasoningEffort?: string; responsibility?: string },
  ) => Promise<void>;
  onAddTaskMember: (member: AddTaskMemberInput) => Promise<void>;
  onReopenSession: (roleId: string, expectedExternalSessionId: string) => Promise<void>;
  onRetrySessionResume: (roleId: string) => Promise<void>;
  assistantDispatch?: AssistantDispatch;
  messages: ChannelMessage[];
  streamingByRole: Record<string, MemberStreamingEntry>;
  onCollapse: () => void;
  onSelectTask: (taskId: string) => void;
  onSpawnDownstream: (input: {
    clientMsgId?: string;
    title: string;
    description?: string;
    tags: string[];
    members: AgentGroupMember[];
    createWorktree: boolean;
  }) => Promise<void>;
  onStartConsensus: (topic: string, roleIds: string[]) => Promise<void>;
  onCreateWorktree: () => Promise<void>;
  onArchiveWorktree: () => Promise<void>;
  onLoadFileTree: (taskId: string) => Promise<{ root: string; tree: FileTreeNode[] }>;
  onReadFile: (taskId: string, filePath: string) => Promise<FileContentResponse>;
  onLoadDiff: (taskId: string) => Promise<{ diff: string }>;
  onInterrupt: (roleId: string, turnId: string) => Promise<void>;
  onSendMessage: (input: {
    content: string;
    targetRoleIds: string[];
    quoteMessageIds?: string[];
    deliveryMode?: ChannelDeliveryMode;
  }) => Promise<void>;
  onReconcileDelivery: (deliveryId: string, action: ReconcileDeliveryAction) => Promise<void>;
  onUpdateTaskSteps: (input: UpdateTaskStepsInput) => Promise<void>;
  onUpdateTaskCollaboration: (input: UpdateTaskCollaborationInput) => Promise<void>;
  onResolveApproval: (messageId: string, approved: boolean) => Promise<void>;
  operationApprovals: OperationApprovalTicket[];
  operationDefinitions: OperationDefinition[];
  desktopAuthStatus: DesktopSystemAuthStatus | null;
  resolvingApprovalIds: Set<string>;
  approvalFeedbackById: Record<string, { kind: 'info' | 'error'; message: string }>;
  approvalSyncNotice: string | null;
  refreshingApprovals: boolean;
  onRefreshOperationApprovals: () => Promise<void>;
  onResolveOperationApproval: (approvalId: string, approved: boolean, note?: string) => Promise<void>;
  onRevokeOperationApproval?: (approvalId: string, note?: string) => Promise<void>;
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

function readStoredSelectedRole(taskId: string): string | null {
  try {
    return window.sessionStorage.getItem(`quest.selectedRole.${taskId}`);
  } catch {
    return null;
  }
}

function writeStoredSelectedRole(taskId: string, roleId: string): void {
  try {
    window.sessionStorage.setItem(`quest.selectedRole.${taskId}`, roleId);
  } catch {
    // Ignore storage errors
  }
}

function readStoredRecipients(taskId: string): string[] | null {
  try {
    const raw = window.sessionStorage.getItem(`quest.recipients.${taskId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : null;
  } catch {
    return null;
  }
}

function writeStoredRecipients(taskId: string, roleIds: string[]): void {
  try {
    window.sessionStorage.setItem(`quest.recipients.${taskId}`, JSON.stringify(roleIds));
  } catch {
    // Ignore storage errors
  }
}

function deliveryStatusMeta(d: ChannelMessageDelivery): { label: string; badgeCls: string } {
  switch (d.status) {
    case 'queued':
      return {
        label: '排队中',
        badgeCls: 'bg-surface-subtle text-content-secondary border border-divider',
      };
    case 'delivering':
      return {
        label: '投递中',
        badgeCls: 'bg-surface-subtle text-info border border-divider',
      };
    case 'delivered':
      return {
        label: d.deliveryMethod === 'steer' ? '已追加' : '已投递',
        badgeCls: 'bg-surface-subtle text-success border border-divider',
      };
    case 'failed':
      return {
        label: '失败',
        badgeCls: 'bg-danger-light text-danger border border-divider',
      };
    case 'pending_reconcile':
      return {
        label: '待确认',
        badgeCls: 'bg-surface-subtle text-accent border border-divider',
      };
    default:
      return {
        label: '仅记录',
        badgeCls: 'bg-surface-subtle text-content-secondary border border-divider',
      };
  }
}

function formatQuoteSnippet(text: string, maxLen = 96): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function pickInitialRoleId(
  taskId: string,
  sessions: AgentSession[],
  roles: AgentRole[],
  participants: TaskParticipant[],
): string {
  const stored = readStoredSelectedRole(taskId);
  if (stored && roles.some((r) => r.id === stored)) {
    const inTask =
      sessions.some((s) => s.roleId === stored) ||
      participants.some((p) => p.type === 'agent_role' && p.id === stored);
    if (inTask || sessions.length === 0) return stored;
  }
  const active = sessions.find((s) => Boolean(s.activeTurnId) || s.status === 'working');
  if (active) return active.roleId;
  if (sessions.length > 0) {
    const latest = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return latest.roleId;
  }
  const agentParticipant = participants.find(
    (p) => p.type === 'agent_role' && roles.some((r) => r.id === p.id),
  );
  if (agentParticipant) return agentParticipant.id;
  return roles[0]?.id ?? '';
}

export function TaskPanel({
  task,
  assistantDispatch,
  projects,
  onAssignTaskProject,
  allTasks,
  links,
  roles,
  agentAvailability,
  recheckingAvailability,
  onRecheckAvailability,
  agentGroups,
  sessions,
  modelsByRole,
  loadingModelsByRole,
  modelErrorByRole,
  onLoadRoleModels,
  onOpenManageGroups,
  onUpdateSessionConfig,
  onAddTaskMember,
  onReopenSession,
  onRetrySessionResume,
  messages,
  streamingByRole,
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
  onReconcileDelivery,
  onUpdateTaskSteps,
  onUpdateTaskCollaboration,
  onResolveApproval,
  operationApprovals,
  operationDefinitions,
  desktopAuthStatus,
  resolvingApprovalIds,
  approvalFeedbackById,
  approvalSyncNotice,
  refreshingApprovals,
  onRefreshOperationApprovals,
  onResolveOperationApproval,
  onRevokeOperationApproval,
}: TaskPanelProps) {
  const [worktreeError, setWorktreeError] = useState<string | null>(null);
  const [assigningProject, setAssigningProject] = useState(false);
  const taskProject = task.projectId ? projects.find((p) => p.id === task.projectId) ?? null : null;
  const activeWorktreePath =
    task.worktree && !task.worktree.archived ? task.worktree.path : undefined;
  const effectiveDir = activeWorktreePath ?? task.cwd ?? taskProject?.rootPath;
  const keepsOriginalCwd = Boolean(
    !activeWorktreePath && taskProject && task.cwd && task.cwd !== taskProject.rootPath,
  );
  const isNonGitProject = Boolean(
    taskProject && !taskProject.isGitRepo && (!task.cwd || task.cwd === taskProject.rootPath),
  );

  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [selectedRoleId, setSelectedRoleId] = useState<string>(() =>
    pickInitialRoleId(task.id, sessions, roles, task.participants),
  );
  const [selectedRecipientIds, setSelectedRecipientIds] = useState<string[]>(() => {
    const stored = readStoredRecipients(task.id);
    if (stored !== null) {
      return stored.filter((id) => roles.some((r) => r.id === id));
    }
    return [];
  });
  const [quotedMessageIds, setQuotedMessageIds] = useState<string[]>([]);
  const [busyDeliveryChoice, setBusyDeliveryChoice] = useState<'auto' | 'queue'>('auto');
  const [reconcilingId, setReconcilingId] = useState<string | null>(null);
  const [leftView, setLeftView] = useState<'chat' | 'files'>('chat');
  const [previewFilePath, setPreviewFilePath] = useState<string | null>(null);
  const [mobileTab, setMobileTab] = useState<'chat' | 'desc' | 'progress'>('chat');
  const taskOperationApprovals = sortOperationApprovals(getApprovalsForTask(operationApprovals, task));
  const pendingTaskApprovalsCount = taskOperationApprovals.filter((t) => t.status === 'pending').length;
  const totalPendingApprovalsCount = operationApprovals.filter((t) => t.status === 'pending').length;
  const taskApprovalsRef = useRef<HTMLDivElement | null>(null);
  const [showSpawnModal, setShowSpawnModal] = useState(false);
  const [spawnTitle, setSpawnTitle] = useState('');
  const [spawnDesc, setSpawnDesc] = useState('');
  const [spawnTags, setSpawnTags] = useState<string[]>(['开发']);
  const [spawnMembers, setSpawnMembers] = useState<AgentGroupMember[]>(() =>
    pickDefaultNewMembers(roles, agentAvailability),
  );
  const availabilityByRole = Object.fromEntries(agentAvailability.map((a) => [a.roleId, a]));
  const allAgentsUnavailable =
    agentAvailability.length > 0 &&
    agentAvailability.every((a) => a.status === 'not_found' || a.status === 'unavailable');
  const [spawnWorktree, setSpawnWorktree] = useState(false);
  const [spawnError, setSpawnError] = useState<string | null>(null);
  const [spawnSyncNotice, setSpawnSyncNotice] = useState<string | null>(null);
  const spawnClientMsgIdRef = useRef<string | null>(null);
  const spawnMemberRuntimeRef = useRef<Record<string, AgentRole['runtimeKind']>>({});
  const [showAddMember, setShowAddMember] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [retryingResume, setRetryingResume] = useState(false);
  const [controlError, setControlError] = useState('');
  const [stopping, setStopping] = useState(false);
  const [savingCollab, setSavingCollab] = useState(false);
  const [savingSteps, setSavingSteps] = useState(false);
  const [newStepTitle, setNewStepTitle] = useState('');
  const [newStepOwnerId, setNewStepOwnerId] = useState('');
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const selected = sessions.find((s) => s.roleId === selectedRoleId);
  const activeRunningSession = sessions.find(
    (s) => Boolean(s.activeTurnId) || s.status === 'working',
  );
  const runningTurnId = activeRunningSession?.activeTurnId;
  const starting = runningTurnId?.startsWith('starting-') || runningTurnId?.startsWith('resuming-');
  const canSteerRunning = Boolean(
    activeRunningSession &&
      selectedRecipientIds.length === 1 &&
      selectedRecipientIds[0] === activeRunningSession.roleId &&
      activeRunningSession.runtimeKind === 'codex' &&
      runningTurnId &&
      !starting,
  );

  useEffect(() => {
    if (!runningTurnId) setStopping(false);
  }, [runningTurnId]);

  useEffect(() => {
    setStopping(false);
    setControlError('');
    if (selectedRoleId) {
      writeStoredSelectedRole(task.id, selectedRoleId);
      void onLoadRoleModels(selectedRoleId, false, task.id);
    }
  }, [task.id, selectedRoleId, onLoadRoleModels]);

  useEffect(() => {
    writeStoredRecipients(task.id, selectedRecipientIds);
  }, [task.id, selectedRecipientIds]);

  useEffect(() => {
    if (!showSpawnModal) {
      spawnMemberRuntimeRef.current = {};
      setSpawnSyncNotice(null);
      return;
    }
    const prevRuntimes = spawnMemberRuntimeRef.current;
    const nextRuntimes: Record<string, AgentRole['runtimeKind']> = {};
    const changedRoleIds: string[] = [];
    for (const m of spawnMembers) {
      const role = roles.find((r) => r.id === m.roleId);
      if (!role) continue;
      nextRuntimes[m.roleId] = role.runtimeKind;
      if (prevRuntimes[m.roleId] && prevRuntimes[m.roleId] !== role.runtimeKind) {
        changedRoleIds.push(m.roleId);
      }
      void onLoadRoleModels(m.roleId);
    }
    spawnMemberRuntimeRef.current = nextRuntimes;
    if (changedRoleIds.length > 0) {
      const changedSet = new Set(changedRoleIds);
      spawnClientMsgIdRef.current = null;
      setSpawnMembers((prev) =>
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
      setSpawnSyncNotice(`智能体「${changedNames}」默认基座已在外部更新，已清除原模型配置并刷新可选模型。`);
      for (const id of changedRoleIds) {
        void onLoadRoleModels(id, true);
      }
    }
  }, [showSpawnModal, spawnMembers, roles, onLoadRoleModels]);

  // Build ordered list of Task members (union of pinned memberProfiles, sessions, and agent_role participants)
  const pinnedProfiles = getTaskPinnedProfiles(task);
  const memberName = (
    roleId: string | undefined,
    fallbackName = '',
    preserveCustomFallback = false,
  ): string =>
    resolveTaskMemberName(roleId, fallbackName, {
      task,
      memberProfiles: pinnedProfiles,
      sessions,
      roles,
      preserveCustomFallback,
    });
  const memberRuntimeKind = (roleId: string | undefined) =>
    resolveTaskMemberRuntimeKind(roleId, {
      task,
      memberProfiles: pinnedProfiles,
      sessions,
      roles,
    });

  const taskMemberRoleIds: string[] = [];
  for (const p of pinnedProfiles) {
    if (!taskMemberRoleIds.includes(p.id)) taskMemberRoleIds.push(p.id);
  }
  for (const s of sessions) {
    if (!taskMemberRoleIds.includes(s.roleId)) taskMemberRoleIds.push(s.roleId);
  }
  for (const p of task.participants) {
    if (
      p.type === 'agent_role' &&
      (pinnedProfiles.some((m) => m.id === p.id) || roles.some((r) => r.id === p.id)) &&
      !taskMemberRoleIds.includes(p.id)
    ) {
      taskMemberRoleIds.push(p.id);
    }
  }
  if (taskMemberRoleIds.length === 0 && selectedRoleId) {
    taskMemberRoleIds.push(selectedRoleId);
  }
  const usedBaseAgents = new Set(
    taskMemberRoleIds
      .map((id) => memberRuntimeKind(id))
      .filter((k): k is AgentRole['runtimeKind'] => Boolean(k)),
  );
  const addableRoles = roles.filter(
    (r) => !taskMemberRoleIds.includes(r.id) && !usedBaseAgents.has(r.runtimeKind),
  );

  const selectedRole = roles.find((r) => r.id === selectedRoleId);
  const selectedRuntimeKind = memberRuntimeKind(selectedRoleId);
  const selectedDisplayName = memberName(
    selectedRoleId,
    selected?.roleName ?? selectedRole?.name ?? selectedRoleId,
  );
  const selectedModelValue = selected?.model ?? '';
  const selectedEffortValue = selected?.reasoningEffort ?? '';

  const handleModelChange = async (nextModel: string, resetEffort: boolean) => {
    setControlError('');
    try {
      await onUpdateSessionConfig(selectedRoleId, {
        model: nextModel,
        ...(resetEffort ? { reasoningEffort: '' } : {}),
      });
    } catch (error) {
      setControlError(formatControlError(error));
    }
  };

  const handleAddMember = async (role: AgentRole) => {
    setControlError('');
    try {
      await onAddTaskMember({ roleId: role.id });
      setSelectedRoleId(role.id);
      setShowAddMember(false);
    } catch (error) {
      setControlError(formatControlError(error));
    }
  };

  const toggleRecipient = (roleId: string) => {
    setSelectedRoleId(roleId);
    setSelectedRecipientIds((prev) =>
      prev.includes(roleId) ? prev.filter((id) => id !== roleId) : [...prev, roleId],
    );
  };

  const toggleQuoteMessage = (messageId: string) => {
    setQuotedMessageIds((prev) =>
      prev.includes(messageId) ? prev.filter((id) => id !== messageId) : [...prev, messageId],
    );
    inputRef.current?.focus();
  };

  const handleReconcile = async (deliveryId: string, action: ReconcileDeliveryAction) => {
    if (reconcilingId) return;
    setReconcilingId(deliveryId);
    setControlError('');
    try {
      await onReconcileDelivery(deliveryId, action);
    } catch (error) {
      setControlError(formatControlError(error));
    } finally {
      setReconcilingId(null);
    }
  };

  const collab = task.collaboration ?? {
    autoHandoffEnabled: false,
    maxAutoHandoffs: 5,
    autoHandoffCount: 0,
    paused: false,
  };

  const handleUpdateCollaboration = async (patch: UpdateTaskCollaborationInput) => {
    if (savingCollab) return;
    setSavingCollab(true);
    setControlError('');
    try {
      await onUpdateTaskCollaboration(patch);
    } catch (error) {
      setControlError(formatControlError(error));
    } finally {
      setSavingCollab(false);
    }
  };

  const handleStepOwnerChange = async (stepId: string, ownerRoleId: string) => {
    if (savingSteps) return;
    setSavingSteps(true);
    setControlError('');
    try {
      await onUpdateTaskSteps({
        steps: task.steps.map((s) =>
          s.id === stepId
            ? {
                id: s.id,
                title: s.title,
                status: s.status,
                ownerRoleId: ownerRoleId || null,
                collaboratorRoleIds: s.collaboratorRoleIds,
              }
            : {
                id: s.id,
                title: s.title,
                status: s.status,
                ownerRoleId: s.ownerRoleId ?? null,
                collaboratorRoleIds: s.collaboratorRoleIds,
              },
        ),
      });
    } catch (error) {
      setControlError(formatControlError(error));
    } finally {
      setSavingSteps(false);
    }
  };

  const handleAddStep = async () => {
    const title = newStepTitle.trim();
    if (!title || savingSteps) return;
    setSavingSteps(true);
    setControlError('');
    try {
      await onUpdateTaskSteps({
        steps: [
          ...task.steps.map((s) => ({
            id: s.id,
            title: s.title,
            status: s.status,
            ownerRoleId: s.ownerRoleId ?? null,
            collaboratorRoleIds: s.collaboratorRoleIds,
          })),
          {
            title,
            status: 'pending',
            ownerRoleId: newStepOwnerId || null,
          },
        ],
      });
      setNewStepTitle('');
      setNewStepOwnerId('');
    } catch (error) {
      setControlError(formatControlError(error));
    } finally {
      setSavingSteps(false);
    }
  };

  const handleReopenSession = async (targetRoleId = selectedRoleId, targetExtId = selected?.externalSessionId) => {
    if (reopening || retryingResume || !targetExtId) return;
    setReopening(true);
    setControlError('');
    try {
      await onReopenSession(targetRoleId, targetExtId);
    } catch (error) {
      setControlError(formatControlError(error));
    } finally {
      setReopening(false);
    }
  };

  const handleRetryResume = async (targetRoleId = selectedRoleId) => {
    if (retryingResume || reopening) return;
    setRetryingResume(true);
    setControlError('');
    try {
      await onRetrySessionResume(targetRoleId);
      inputRef.current?.focus();
    } catch (error) {
      setControlError(formatControlError(error));
    } finally {
      setRetryingResume(false);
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
    if (!activeRunningSession || !runningTurnId || stopping) return;
    setStopping(true);
    setControlError('');
    try {
      await onInterrupt(activeRunningSession.roleId, runningTurnId);
    } catch (error) {
      setStopping(false);
      setControlError(formatControlError(error));
    }
  };
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, streamingByRole]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.repeat && !e.isComposing && !e.defaultPrevented) {
        if (showSpawnModal) setShowSpawnModal(false);
        else if (runningTurnId) void interrupt();
        else onCollapse();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCollapse, showSpawnModal, activeRunningSession, runningTurnId, stopping, onInterrupt]);

  const taskMap = new Map(allTasks.map((t) => [t.id, t]));
  const upstreamTasks = links
    .filter((l) => l.toTaskId === task.id)
    .map((l) => taskMap.get(l.fromTaskId))
    .filter((t): t is Task => Boolean(t));
  const downstreamTasks = links
    .filter((l) => l.fromTaskId === task.id)
    .map((l) => taskMap.get(l.toTaskId))
    .filter((t): t is Task => Boolean(t));

  const validRecipientIds = selectedRecipientIds.filter((id) => taskMemberRoleIds.includes(id));
  const recoverySession =
    (selected?.recoveryError ? selected : undefined) ??
    sessions.find((s) => validRecipientIds.includes(s.roleId) && Boolean(s.recoveryError)) ??
    sessions.find((s) => Boolean(s.recoveryError));
  const quotedMessages = quotedMessageIds
    .map((id) => messages.find((m) => m.id === id))
    .filter((m): m is ChannelMessage => Boolean(m));

  const handleSubmit = async () => {
    const text = input.trim();
    if (!text || sending) return;
    setSending(true);
    setControlError('');
    try {
      const deliveryMode: ChannelDeliveryMode | undefined =
        validRecipientIds.length === 0
          ? undefined
          : canSteerRunning
            ? busyDeliveryChoice
            : activeRunningSession
              ? 'queue'
              : 'auto';
      await onSendMessage({
        content: text,
        targetRoleIds: validRecipientIds,
        ...(quotedMessages.length > 0 ? { quoteMessageIds: quotedMessages.map((m) => m.id) } : {}),
        ...(deliveryMode ? { deliveryMode } : {}),
      });
      setInput((value) => (value === input ? '' : value));
      setQuotedMessageIds([]);
    } catch (error) {
      setControlError(formatControlError(error));
    } finally {
      setSending(false);
    }
  };

  const resetSpawnAttemptKey = () => {
    spawnClientMsgIdRef.current = null;
    setSpawnError(null);
  };

  const spawnHasDuplicateBaseAgents = findDuplicateBaseAgents(spawnMembers, roles).length > 0;

  const handleSpawn = async () => {
    if (
      !spawnTitle.trim() ||
      (!allAgentsUnavailable && spawnMembers.length === 0) ||
      spawnHasDuplicateBaseAgents ||
      busyAction
    ) {
      return;
    }
    setBusyAction(true);
    setSpawnError(null);
    if (!spawnClientMsgIdRef.current) {
      spawnClientMsgIdRef.current =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `spawn-${crypto.randomUUID()}`
          : `spawn-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    try {
      await onSpawnDownstream({
        clientMsgId: spawnClientMsgIdRef.current,
        title: spawnTitle.trim(),
        description: spawnDesc.trim() || undefined,
        tags: spawnTags,
        members: spawnMembers,
        createWorktree: spawnWorktree,
      });
      spawnClientMsgIdRef.current = null;
      setSpawnError(null);
      setSpawnTitle('');
      setSpawnDesc('');
      setSpawnMembers(pickDefaultNewMembers(roles, agentAvailability));
      setShowSpawnModal(false);
    } catch (error) {
      // Preserve form inputs and clientMsgId so retrying reuses the exact same request
      setSpawnError(formatControlError(error));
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
            if (e.target === e.currentTarget && !busyAction) {
              resetSpawnAttemptKey();
              setShowSpawnModal(false);
            }
          }}
        >
          <div className="w-full max-w-xl max-h-[88vh] overflow-y-auto bg-surface-card border border-divider rounded-card shadow-lg p-5 flex flex-col gap-3.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-base font-medium text-content-primary">派生下游任务</h3>
              <button
                type="button"
                disabled={busyAction}
                aria-label="关闭派生下游任务"
                onClick={() => {
                  resetSpawnAttemptKey();
                  setShowSpawnModal(false);
                }}
                className="text-content-secondary hover:text-content-primary p-1 disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-content-secondary">
              将自动与上游 <span className="font-mono text-content-primary">{task.code}</span> 建立任务链表关联，并继承其产物与上下文。
            </p>
            {spawnError ? (
              <div
                role="alert"
                className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-danger break-words"
              >
                {spawnError}
              </div>
            ) : null}
            {spawnSyncNotice ? (
              <div
                role="status"
                className="rounded-md border border-divider bg-surface-subtle px-3 py-2 text-xs text-content-secondary"
              >
                {spawnSyncNotice}
              </div>
            ) : null}
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">标签（可多选或自定义）</label>
              <TagPicker
                tags={spawnTags}
                onChange={(next) => {
                  resetSpawnAttemptKey();
                  setSpawnTags(next);
                }}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">下游任务标题</label>
              <input
                value={spawnTitle}
                onChange={(e) => {
                  resetSpawnAttemptKey();
                  setSpawnTitle(e.target.value);
                }}
                placeholder="例如：实现报表异步流式导出"
                className="border border-divider rounded-md px-3 py-1.5 text-sm bg-surface-bg text-content-primary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">补充说明（留空则自动继承上游描述）</label>
              <textarea
                rows={2}
                value={spawnDesc}
                onChange={(e) => {
                  resetSpawnAttemptKey();
                  setSpawnDesc(e.target.value);
                }}
                placeholder="可选：补充本阶段的具体目标或约束…"
                className="border border-divider rounded-md px-3 py-1.5 text-sm bg-surface-bg text-content-primary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs text-content-secondary">协作 Agent 成员（同 Task 每种 BaseAgent 最多一位）</label>
              <MemberListEditor
                roles={roles}
                members={spawnMembers}
                onChange={(next) => {
                  resetSpawnAttemptKey();
                  setSpawnMembers(next);
                }}
                modelsByRole={modelsByRole}
                loadingModelsByRole={loadingModelsByRole}
                modelErrorByRole={modelErrorByRole}
                onLoadRoleModels={onLoadRoleModels}
                availabilityByRole={availabilityByRole}
                recheckingAvailability={recheckingAvailability}
                onRecheckAvailability={onRecheckAvailability}
                agentGroups={agentGroups}
                onOpenManageGroups={onOpenManageGroups}
                minMembers={allAgentsUnavailable ? 0 : 1}
              />
            </div>
            <label className="flex items-center gap-2 text-xs text-content-secondary">
              <input
                type="checkbox"
                checked={spawnWorktree}
                onChange={(e) => {
                  resetSpawnAttemptKey();
                  setSpawnWorktree(e.target.checked);
                }}
              />
              <span>自动为此任务创建独立 Git Worktree</span>
            </label>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={busyAction}
                onClick={() => {
                  resetSpawnAttemptKey();
                  setShowSpawnModal(false);
                }}
                className="border border-divider rounded-btn px-3.5 py-1.5 text-sm text-content-secondary hover:text-content-primary disabled:opacity-40"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busyAction || !spawnTitle.trim() || spawnHasDuplicateBaseAgents}
                onClick={() => void handleSpawn()}
                className="bg-content-primary text-surface-bg rounded-btn px-4 py-1.5 text-sm font-medium hover:opacity-90 disabled:opacity-40"
              >
                {busyAction ? '正在派生…' : spawnError ? '重试派生' : '确认派生并进入'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Mobile Tab Switcher (<lg) */}
      <div className="flex lg:hidden border-b border-divider bg-surface-panel px-3">
        {(
          [
            ['chat', pendingTaskApprovalsCount > 0 ? `对话 (${pendingTaskApprovalsCount} 待批)` : '对话'],
            [
              'desc',
              totalPendingApprovalsCount > 0
                ? `审批与描述 (${totalPendingApprovalsCount})`
                : 'Task 描述',
            ],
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
              {pendingTaskApprovalsCount > 0 ? (
                <div className="shrink-0 px-4 md:px-10 py-2 border-b border-divider bg-brand-subtle flex items-center justify-between gap-2 text-xs">
                  <span className="text-content-primary font-medium truncate">
                    当前任务有 {pendingTaskApprovalsCount} 项待人工批准的操作申请（对话回复不会放行）
                  </span>
                  <button
                    type="button"
                    onClick={() => taskApprovalsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })}
                    className="shrink-0 rounded-btn border border-divider bg-surface-card px-2.5 py-1 text-[11px] font-medium text-content-primary hover:bg-surface-subtle"
                  >
                    定位审批卡片
                  </button>
                </div>
              ) : null}
              <div className="flex-1 overflow-y-auto px-4 md:px-10 py-6">
                <div className="max-w-[720px] mx-auto flex flex-col gap-4">
                  {messages.map((m) => {
                    const isQuoted = quotedMessageIds.includes(m.id);
                    if (m.kind === 'user') {
                      const isRecordOnlyNote =
                        Array.isArray(m.targetRoleIds) && m.targetRoleIds.length === 0;
                      const deliveries = m.deliveries ?? [];
                      return (
                        <div key={m.id} className="flex flex-col items-end gap-1.5 mt-2">
                          <div className="max-w-[82%] bg-surface-selected rounded-bubble px-3.5 py-2.5 flex flex-col gap-1.5 text-content-primary">
                            {m.quotes && m.quotes.length > 0 ? (
                              <div className="flex flex-col gap-1 border-l-2 border-divider pl-2 text-xs text-content-secondary">
                                {m.quotes.map((q) => (
                                  <div key={q.messageId} className="min-w-0 truncate">
                                    <span className="font-medium text-content-primary">
                                      {q.authorName}
                                    </span>
                                    <span>：{q.excerpt}</span>
                                  </div>
                                ))}
                              </div>
                            ) : null}

                            {m.targetRoleIds && m.targetRoleIds.length > 0 ? (
                              <div className="flex items-center gap-1 flex-wrap">
                                {m.targetRoleIds.map((rId) => (
                                  <span
                                    key={rId}
                                    className="inline-flex items-center gap-1 rounded-md bg-brand-subtle border border-divider px-1.5 py-0.5 text-[11px] font-medium text-content-primary"
                                  >
                                    @{memberName(rId, rId)}
                                  </span>
                                ))}
                              </div>
                            ) : null}

                            <div className="font-serif text-[15px] leading-relaxed whitespace-pre-wrap break-words">
                              {m.content}
                            </div>
                          </div>

                          <div className="flex items-center justify-end gap-1.5 flex-wrap max-w-[85%]">
                            {isRecordOnlyNote ? (
                              <span className="px-2 py-0.5 rounded-md text-[11px] bg-surface-subtle text-content-secondary border border-divider">
                                仅记录
                              </span>
                            ) : null}

                            {deliveries.map((d) => {
                              const meta = deliveryStatusMeta(d);
                              const isDispatch = d.id === assistantDispatch?.id;
                              const decision = d.reconciliation ?? (isDispatch ? assistantDispatch?.reconciliation : undefined);
                              const label = decision ? reconciliationLabels[decision] : meta.label;
                              const roleName = memberName(d.roleId, d.roleName);
                              const busyReconcile = reconcilingId === d.id;
                              return (
                                <div
                                  key={d.id}
                                  className="inline-flex items-center gap-1 flex-wrap"
                                  title={decision ? label : d.statusDetail || `${roleName} · ${label}`}
                                >
                                  <span
                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] ${meta.badgeCls}`}
                                  >
                                    <span>@{roleName}</span>
                                    <span>·</span>
                                    <span>{label}</span>
                                  </span>
                                  {d.status === 'pending_reconcile' ? (
                                    <>
                                      {isDispatch ? (
                                        <span className="text-[11px] text-content-secondary">委派结果待核实，请先检查原任务</span>
                                      ) : (
                                        <button
                                          type="button"
                                          disabled={busyReconcile}
                                          onClick={() => void handleReconcile(d.id, 'retry')}
                                          className="rounded-md border border-divider bg-surface-bg px-1.5 py-0.5 text-[10px] text-content-primary hover:bg-surface-subtle disabled:opacity-40"
                                        >
                                          重新投递
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        disabled={busyReconcile}
                                        onClick={() => void handleReconcile(d.id, 'confirm_delivered')}
                                        className="rounded-md border border-divider bg-surface-bg px-1.5 py-0.5 text-[10px] text-content-secondary hover:text-content-primary disabled:opacity-40"
                                      >
                                        {isDispatch ? '确认已投递' : '确认已完成'}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={busyReconcile}
                                        onClick={() => void handleReconcile(d.id, 'cancel')}
                                        className="rounded-md border border-divider bg-surface-bg px-1.5 py-0.5 text-[10px] text-content-secondary hover:text-danger disabled:opacity-40"
                                      >
                                        {isDispatch ? '取消投递' : '取消'}
                                      </button>
                                    </>
                                  ) : d.status === 'failed' && !isDispatch ? (
                                    <button
                                      type="button"
                                      disabled={busyReconcile}
                                      onClick={() => void handleReconcile(d.id, 'retry')}
                                      className="rounded-md border border-divider bg-surface-bg px-1.5 py-0.5 text-[10px] text-content-primary hover:bg-surface-subtle disabled:opacity-40"
                                    >
                                      重试
                                    </button>
                                  ) : d.status === 'queued' ? (
                                    <button
                                      type="button"
                                      disabled={busyReconcile}
                                      onClick={() => void handleReconcile(d.id, 'cancel')}
                                      className="rounded-md border border-divider bg-surface-bg px-1.5 py-0.5 text-[10px] text-content-secondary hover:text-danger disabled:opacity-40"
                                    >
                                      取消排队
                                    </button>
                                  ) : null}
                                </div>
                              );
                            })}

                            <button
                              type="button"
                              aria-label="引用此消息"
                              onClick={() => toggleQuoteMessage(m.id)}
                              className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] border transition-colors ${
                                isQuoted
                                  ? 'bg-brand-subtle border-divider text-content-primary'
                                  : 'bg-surface-bg border-divider/60 text-content-tertiary hover:text-content-primary'
                              }`}
                            >
                              <Quote className="w-3 h-3" />
                              <span>{isQuoted ? '已引用' : '引用'}</span>
                            </button>
                          </div>

                          {deliveries.some(
                            (d) =>
                              (d.status === 'failed' || d.status === 'pending_reconcile') &&
                              d.statusDetail,
                          ) ? (
                            <div className="flex flex-col items-end gap-0.5 max-w-[85%]">
                              {deliveries
                                .filter(
                                  (d) =>
                                    (d.status === 'failed' || d.status === 'pending_reconcile') &&
                                    d.statusDetail,
                                )
                                .map((d) => (
                                  <div
                                    key={`${d.id}-detail`}
                                    className={`text-[11px] ${
                                      d.status === 'failed' ? 'text-danger' : 'text-accent'
                                    }`}
                                  >
                                    @{memberName(d.roleId, d.roleName)}：{d.statusDetail}
                                  </div>
                                ))}
                            </div>
                          ) : null}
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
                      return (
                        <ConsensusCard
                          key={m.id}
                          consensus={m.consensus}
                          roles={roles}
                          memberProfiles={pinnedProfiles}
                        />
                      );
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

                    const agentDeliveries = m.deliveries ?? [];
                    const msgRuntimeKind = m.kind === 'agent' ? memberRuntimeKind(m.authorId) : undefined;
                    const msgAuthorName =
                      m.kind === 'agent'
                        ? memberName(m.authorId, m.authorName, true)
                        : m.authorName;
                    const msgBaseBadge =
                      m.kind === 'agent'
                        ? getDistinctBaseAgentLabel(msgAuthorName, msgRuntimeKind)
                        : undefined;
                    return (
                      <div key={m.id} className="flex flex-col gap-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {m.kind === 'agent' ? (
                              <AgentIcon
                                roleId={m.authorId}
                                runtimeKind={msgRuntimeKind}
                                className="w-3.5 h-3.5 text-content-secondary shrink-0"
                              />
                            ) : null}
                            <span className="text-xs font-medium text-content-primary truncate">
                              {msgAuthorName}
                            </span>
                            {msgBaseBadge ? (
                              <span
                                className="px-1.5 py-0.5 rounded-md text-[10px] font-mono bg-surface-subtle text-content-tertiary border border-divider shrink-0"
                                title={`实际执行基座：${msgBaseBadge}`}
                              >
                                {msgBaseBadge}
                              </span>
                            ) : null}
                          </div>
                          <button
                            type="button"
                            aria-label="引用此消息"
                            onClick={() => toggleQuoteMessage(m.id)}
                            className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] border shrink-0 transition-colors ${
                              isQuoted
                                ? 'bg-brand-subtle border-divider text-content-primary'
                                : 'bg-surface-bg border-divider/60 text-content-tertiary hover:text-content-primary'
                            }`}
                          >
                            <Quote className="w-3 h-3" />
                            <span>{isQuoted ? '已引用' : '引用'}</span>
                          </button>
                        </div>
                        {m.quotes && m.quotes.length > 0 ? (
                          <div className="flex flex-col gap-1 max-w-[90%]">
                            {m.quotes.map((q) => (
                              <div
                                key={`${m.id}-q-${q.messageId}`}
                                className="rounded-md border border-divider bg-surface-subtle px-2.5 py-1 text-[11px] text-content-secondary"
                              >
                                <span className="font-medium text-content-primary">引用 {q.authorName}：</span>
                                <span className="break-words">{q.excerpt}</span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                        <div className="font-serif text-[15px] leading-relaxed text-content-primary whitespace-pre-wrap break-words">
                          {m.content}
                        </div>
                        {agentDeliveries.length > 0 ? (
                          <div className="flex flex-col gap-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              {agentDeliveries.map((d) => {
                                const meta = deliveryStatusMeta(d);
                                const roleName = memberName(d.roleId, d.roleName);
                                const busyReconcile = reconcilingId === d.id;
                                return (
                                  <div
                                    key={d.id}
                                    className="inline-flex items-center gap-1 flex-wrap"
                                    title={d.statusDetail || `${roleName} · ${meta.label}`}
                                  >
                                    <span
                                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] ${meta.badgeCls}`}
                                    >
                                      <span>@{roleName}</span>
                                      <span>·</span>
                                      <span>{d.status === 'recorded' ? '待人工触发' : meta.label}</span>
                                    </span>
                                    {d.status === 'recorded' ? (
                                      <button
                                        type="button"
                                        disabled={busyReconcile}
                                        onClick={() => void handleReconcile(d.id, 'trigger')}
                                        className="rounded-md border border-divider bg-surface-bg px-1.5 py-0.5 text-[10px] text-content-primary hover:bg-surface-subtle disabled:opacity-40"
                                      >
                                        手动投递
                                      </button>
                                    ) : d.status === 'pending_reconcile' ? (
                                      <>
                                        <button
                                          type="button"
                                          disabled={busyReconcile}
                                          onClick={() => void handleReconcile(d.id, 'retry')}
                                          className="rounded-md border border-divider bg-surface-bg px-1.5 py-0.5 text-[10px] text-content-primary hover:bg-surface-subtle disabled:opacity-40"
                                        >
                                          重新投递
                                        </button>
                                        <button
                                          type="button"
                                          disabled={busyReconcile}
                                          onClick={() => void handleReconcile(d.id, 'confirm_delivered')}
                                          className="rounded-md border border-divider bg-surface-bg px-1.5 py-0.5 text-[10px] text-content-secondary hover:text-content-primary disabled:opacity-40"
                                        >
                                          确认已完成
                                        </button>
                                      </>
                                    ) : d.status === 'failed' ? (
                                      <button
                                        type="button"
                                        disabled={busyReconcile}
                                        onClick={() => void handleReconcile(d.id, 'retry')}
                                        className="rounded-md border border-divider bg-surface-bg px-1.5 py-0.5 text-[10px] text-content-primary hover:bg-surface-subtle disabled:opacity-40"
                                      >
                                        重试
                                      </button>
                                    ) : d.status === 'queued' ? (
                                      <button
                                        type="button"
                                        disabled={busyReconcile}
                                        onClick={() => void handleReconcile(d.id, 'cancel')}
                                        className="rounded-md border border-divider bg-surface-bg px-1.5 py-0.5 text-[10px] text-content-secondary hover:text-danger disabled:opacity-40"
                                      >
                                        取消排队
                                      </button>
                                    ) : null}
                                  </div>
                                );
                              })}
                            </div>
                            {agentDeliveries
                              .filter(
                                (d) =>
                                  (d.status === 'recorded' ||
                                    d.status === 'failed' ||
                                    d.status === 'pending_reconcile') &&
                                  d.statusDetail,
                              )
                              .map((d) => (
                                <div
                                  key={`${d.id}-agent-detail`}
                                  className={`text-[11px] ${
                                    d.status === 'failed' ? 'text-danger' : 'text-accent'
                                  }`}
                                >
                                  @{memberName(d.roleId, d.roleName)}：{d.statusDetail}
                                </div>
                              ))}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}

                  {Object.values(streamingByRole).map((entry) => (
                    <div key={entry.messageId} className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-content-secondary">
                        <AgentIcon
                          roleId={entry.roleId}
                          runtimeKind={memberRuntimeKind(entry.roleId)}
                          className="w-3.5 h-3.5 text-content-secondary"
                        />
                        <span>
                          {entry.roleId
                            ? memberName(entry.roleId, entry.authorName)
                            : entry.authorName}{' '}
                          正在回复…
                        </span>
                      </div>
                      <div className="font-serif text-[15px] leading-relaxed text-content-primary whitespace-pre-wrap">
                        {entry.text}
                      </div>
                    </div>
                  ))}

                  {taskOperationApprovals.length > 0 ? (
                    <div
                      ref={taskApprovalsRef}
                      data-task-operation-approvals="true"
                      className="flex flex-col gap-2.5 pt-2 border-t border-divider/70"
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-content-primary">
                          当前任务操作审批（{pendingTaskApprovalsCount} 项待批准）
                        </span>
                        <span className="text-[11px] text-content-tertiary">
                          可继续在下方对话讨论，不会自动放行
                        </span>
                      </div>
                      {taskOperationApprovals.map((ticket) => (
                        <OperationApprovalCard
                          key={ticket.id}
                          ticket={ticket}
                          definitions={operationDefinitions}
                          tasks={allTasks}
                          projects={projects}
                          desktopAuthStatus={desktopAuthStatus}
                          resolving={resolvingApprovalIds.has(ticket.id)}
                          feedback={approvalFeedbackById[ticket.id] ?? null}
                          onResolve={onResolveOperationApproval}
                          onRevoke={onRevokeOperationApproval}
                          onSelectTask={onSelectTask}
                        />
                      ))}
                    </div>
                  ) : null}

                  <div ref={endRef} />
                </div>
              </div>

              {/* Composer */}
              <div className="shrink-0 px-4 md:px-10 pb-4 pt-2">
                <div className="max-w-[720px] mx-auto bg-surface-well border border-divider rounded-card p-3 flex flex-col gap-2.5 focus-within:border-content-primary/30">
                  {/* Recipient selector strip: explicit record-only note vs structured @ members */}
                  <div className="flex items-center gap-1.5 flex-wrap pb-1.5 border-b border-divider/70">
                    <span className="text-[11px] text-content-tertiary shrink-0">收件人：</span>
                    <button
                      type="button"
                      aria-pressed={validRecipientIds.length === 0}
                      onClick={() => setSelectedRecipientIds([])}
                      className={`inline-flex items-center gap-1 rounded-btn px-2 py-0.5 text-xs border transition-colors ${
                        validRecipientIds.length === 0
                          ? 'bg-brand-subtle border-divider text-content-primary font-medium'
                          : 'bg-surface-bg border-divider/70 text-content-secondary hover:text-content-primary'
                      }`}
                      title="仅在频道留记录，不唤醒任何成员"
                    >
                      <span>仅留记录</span>
                    </button>
                    {taskMemberRoleIds.map((rId) => {
                      const role = roles.find((r) => r.id === rId);
                      const pinned = getTaskPinnedProfile(task, rId);
                      const runtimeKind = memberRuntimeKind(rId);
                      const isLegacyDisabled =
                        rId === 'role-demo-bot' ||
                        runtimeKind === 'mock' ||
                        (!pinned && !role);
                      const avail = resolveAvailabilityForMember(rId, runtimeKind, agentAvailability);
                      const availMeta = avail ? getAvailabilityMeta(avail.status) : null;
                      const sess = sessions.find((s) => s.roleId === rId);
                      const part = task.participants.find((p) => p.type === 'agent_role' && p.id === rId);
                      const responsibility = sess?.responsibility || part?.responsibility;
                      const displayName = memberName(
                        rId,
                        pinned?.name ?? role?.name ?? sess?.roleName ?? (rId === 'role-demo-bot' ? 'Demo Bot' : rId),
                      );
                      const baseBadge = getDistinctBaseAgentLabel(displayName, runtimeKind);
                      const isRecipient = !isLegacyDisabled && validRecipientIds.includes(rId);
                      const dotCls = isLegacyDisabled
                        ? 'bg-danger'
                        : avail && (avail.status === 'not_found' || avail.status === 'unavailable')
                          ? availMeta!.dotClass
                          : sess?.recoveryError || sess?.status === 'error'
                            ? 'bg-danger'
                            : sess?.status === 'working'
                              ? 'bg-info'
                              : sess?.status === 'blocked'
                                ? 'bg-accent'
                                : availMeta?.dotClass ?? 'bg-success';
                      return (
                        <button
                          key={rId}
                          type="button"
                          disabled={isLegacyDisabled}
                          aria-pressed={isRecipient}
                          onClick={() => toggleRecipient(rId)}
                          className={`inline-flex items-center gap-1.5 rounded-btn px-2 py-0.5 text-xs border transition-colors disabled:opacity-50 ${
                            isRecipient
                              ? 'bg-brand-subtle border-divider text-content-primary font-medium'
                              : 'bg-surface-bg border-divider/70 text-content-secondary hover:text-content-primary'
                          }`}
                          title={
                            isLegacyDisabled
                              ? '正式环境已停用旧 Demo Bot / Mock，历史记录已保留，请添加真实 BaseAgent'
                              : sess?.recoveryError
                                ? `原生会话恢复失败：${sess.recoveryError}`
                                : avail && avail.status !== 'available'
                                  ? avail.detail
                                  : sess?.statusDetail ||
                                    `${displayName}${runtimeKind ? ` · 基座 ${getBaseAgentLabel(runtimeKind)}` : ''}`
                          }
                        >
                          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotCls}`} />
                          <AgentIcon roleId={rId} runtimeKind={runtimeKind} className="w-3.5 h-3.5 shrink-0" />
                          <span className="truncate max-w-[120px]">@{displayName}</span>
                          {baseBadge ? (
                            <span className="text-[10px] font-mono text-content-tertiary shrink-0">
                              {baseBadge}
                            </span>
                          ) : null}
                          {isLegacyDisabled ? (
                            <span className="text-[10px] text-danger">已停用</span>
                          ) : avail && avail.status !== 'available' ? (
                            <span className={`text-[10px] ${availMeta!.textClass}`}>
                              {availMeta!.label}
                            </span>
                          ) : responsibility ? (
                            <span className="text-[10px] font-mono text-content-tertiary">
                              {responsibility}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                    {taskMemberRoleIds.some((rId) => {
                      const st = resolveAvailabilityForMember(
                        rId,
                        memberRuntimeKind(rId),
                        agentAvailability,
                      )?.status;
                      return st === 'not_found' || st === 'unavailable' || st === 'unverified';
                    }) ? (
                      <button
                        type="button"
                        disabled={recheckingAvailability}
                        onClick={() => void onRecheckAvailability()}
                        title="重新检测本机 BaseAgent 可用性"
                        className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-bg px-2 py-0.5 text-[11px] text-content-secondary hover:text-content-primary disabled:opacity-40"
                      >
                        <RefreshCw className={`w-3 h-3 ${recheckingAvailability ? 'animate-spin' : ''}`} />
                        <span>{recheckingAvailability ? '检测中' : '重检'}</span>
                      </button>
                    ) : null}
                    {addableRoles.length > 0 ? (
                      <div className="relative inline-flex items-center gap-1 flex-wrap">
                        <button
                          type="button"
                          onClick={() => setShowAddMember((v) => !v)}
                          className="inline-flex items-center gap-0.5 rounded-btn border border-divider bg-surface-bg px-2 py-0.5 text-[11px] text-content-secondary hover:text-content-primary"
                        >
                          <Plus className="w-3 h-3" />
                          <span>添加成员</span>
                        </button>
                        {showAddMember ? (
                          <div className="flex items-center gap-1 flex-wrap">
                            {addableRoles.map((r) => {
                              const baseBadge = getDistinctBaseAgentLabel(r.name, r.runtimeKind);
                              return (
                                <button
                                  key={r.id}
                                  type="button"
                                  onClick={() => void handleAddMember(r)}
                                  className="inline-flex items-center gap-1 rounded-btn border border-divider bg-surface-card px-2 py-0.5 text-[11px] text-content-primary hover:bg-surface-subtle"
                                >
                                  <AgentIcon roleId={r.id} runtimeKind={r.runtimeKind} className="w-3 h-3" />
                                  <span>{r.name}</span>
                                  {baseBadge ? (
                                    <span className="text-[10px] font-mono text-content-tertiary">
                                      {baseBadge}
                                    </span>
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  {/* Pre-send recipient visibility banner */}
                  <div className="flex items-center justify-between gap-2 text-[11px] text-content-secondary">
                    <span className="min-w-0 truncate">
                      {validRecipientIds.length === 0
                        ? '发送前确认：仅留记录（不会唤醒任何成员）'
                        : `发送前确认：将定向投递给 ${validRecipientIds
                            .map((id) => `@${memberName(id, id)}`)
                            .join('、')}`}
                    </span>
                    {validRecipientIds.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => setSelectedRecipientIds([])}
                        className="text-content-tertiary hover:text-content-primary shrink-0"
                      >
                        改为仅记录
                      </button>
                    ) : null}
                  </div>

                  {/* Quoted messages preview */}
                  {quotedMessages.length > 0 ? (
                    <div className="flex flex-col gap-1 rounded-md border border-divider bg-surface-subtle px-2.5 py-1.5">
                      <div className="flex items-center justify-between text-[11px] text-content-tertiary">
                        <span>引用同任务消息（{quotedMessages.length}）</span>
                        <button
                          type="button"
                          onClick={() => setQuotedMessageIds([])}
                          className="hover:text-content-primary"
                        >
                          清空引用
                        </button>
                      </div>
                      {quotedMessages.map((q) => (
                        <div key={q.id} className="flex items-center justify-between gap-2 text-xs min-w-0">
                          <span className="truncate text-content-secondary">
                            <span className="font-medium text-content-primary">{q.authorName}</span>
                            ：{formatQuoteSnippet(q.content)}
                          </span>
                          <button
                            type="button"
                            aria-label="移除引用"
                            onClick={() => toggleQuoteMessage(q.id)}
                            className="text-content-tertiary hover:text-content-primary shrink-0"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {controlError && <div role="alert" className="text-xs text-danger">{controlError}</div>}

                  {/* Native session recovery failure decision banner (D2) */}
                  {!runningTurnId && recoverySession?.recoveryError ? (
                    <div
                      role="alert"
                      className="rounded-md border border-divider bg-danger-light/60 px-3 py-2 flex flex-col gap-1.5 text-xs"
                    >
                      <div className="text-danger font-medium">
                        {memberName(recoverySession.roleId, recoverySession.roleName)} 原生会话恢复失败（Quest 频道历史已保留）
                      </div>
                      <div className="text-content-secondary break-words">
                        {recoverySession.recoveryError}
                      </div>
                      <div className="text-[11px] text-content-tertiary">
                        之前未送达的消息不会自动重发；恢复成功或重开后可按需重新发送。
                      </div>
                      <div className="flex items-center gap-2 pt-0.5 flex-wrap">
                        <button
                          type="button"
                          disabled={retryingResume || reopening}
                          onClick={() => void handleRetryResume(recoverySession.roleId)}
                          className="rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-[11px] text-content-primary hover:bg-surface-subtle disabled:opacity-40"
                        >
                          {retryingResume ? '正在重试恢复…' : '保留原会话并重试'}
                        </button>
                        <button
                          type="button"
                          disabled={reopening || retryingResume || !recoverySession.externalSessionId}
                          onClick={() =>
                            void handleReopenSession(
                              recoverySession.roleId,
                              recoverySession.externalSessionId,
                            )
                          }
                          className="inline-flex items-center gap-1 rounded-btn bg-content-primary text-surface-bg px-2.5 py-1 text-[11px] font-medium hover:opacity-90 disabled:opacity-40"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>{reopening ? '正在重开…' : '确认重开新会话'}</span>
                        </button>
                      </div>
                    </div>
                  ) : !runningTurnId && selected?.status === 'error' ? (
                    <div role="alert" className="text-xs text-danger">
                      {memberName(selected.roleId, selected.roleName)} 异常：{selected.statusDetail || '执行失败，请重试'}
                    </div>
                  ) : null}

                  {!activeRunningSession && selected?.status !== 'error' && selected?.statusDetail && (
                    <div className="text-xs text-content-secondary">
                      {memberName(selected.roleId, selected.roleName)} · {selected.statusDetail}
                    </div>
                  )}

                  {/* Active member progress, stop control, and steer vs queue selector */}
                  {activeRunningSession ? (
                    <div className="flex flex-col gap-1.5 rounded-md border border-divider bg-surface-subtle px-2.5 py-1.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 text-content-primary min-w-0 truncate">
                          <span className="w-1.5 h-1.5 rounded-full bg-info shrink-0" />
                          <span className="truncate">
                            {memberName(
                              activeRunningSession.roleId,
                              activeRunningSession.roleName,
                            )}{' '}
                            {starting ? '启动中…' : activeRunningSession.statusDetail || '执行中…'}
                          </span>
                        </span>
                        {runningTurnId ? (
                          <button
                            type="button"
                            disabled={stopping}
                            onClick={() => void interrupt()}
                            className="rounded-btn border border-divider bg-surface-bg px-2 py-0.5 text-[11px] text-content-primary hover:text-danger shrink-0 disabled:opacity-40"
                          >
                            {stopping ? '中断中…' : '停止 (Esc)'}
                          </button>
                        ) : null}
                      </div>

                      {validRecipientIds.length > 0 ? (
                        canSteerRunning ? (
                          <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
                            <span className="text-content-tertiary">执行中发送方式：</span>
                            <button
                              type="button"
                              aria-pressed={busyDeliveryChoice === 'auto'}
                              onClick={() => setBusyDeliveryChoice('auto')}
                              className={`rounded-btn px-2 py-0.5 border ${
                                busyDeliveryChoice === 'auto'
                                  ? 'bg-brand-subtle border-divider text-content-primary font-medium'
                                  : 'bg-surface-bg border-divider text-content-secondary hover:text-content-primary'
                              }`}
                            >
                              优先追加（当前回合）
                            </button>
                            <button
                              type="button"
                              aria-pressed={busyDeliveryChoice === 'queue'}
                              onClick={() => setBusyDeliveryChoice('queue')}
                              className={`rounded-btn px-2 py-0.5 border ${
                                busyDeliveryChoice === 'queue'
                                  ? 'bg-brand-subtle border-divider text-content-primary font-medium'
                                  : 'bg-surface-bg border-divider text-content-secondary hover:text-content-primary'
                              }`}
                            >
                              排队等待
                            </button>
                          </div>
                        ) : (
                          <div className="text-[11px] text-content-secondary">
                            当前阶段或收件人不支持追加，发送后将明确进入排队依次投递。
                          </div>
                        )
                      ) : null}
                    </div>
                  ) : null}

                  <textarea
                    ref={inputRef}
                    rows={2}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void handleSubmit();
                      }
                    }}
                    placeholder={
                      validRecipientIds.length === 0
                        ? '输入频道备注（仅留记录，不唤醒成员）…（Enter 发送，Shift+Enter 换行）'
                        : `发送给 ${validRecipientIds
                            .map((id) => `@${memberName(id, id)}`)
                            .join('、')}…（Enter 发送，Shift+Enter 换行）`
                    }
                    className="w-full resize-none bg-transparent text-sm text-content-primary placeholder:text-content-tertiary focus:outline-none"
                  />
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                      <CompactSelect
                        ariaLabel="配置成员会话"
                        variant="pill"
                        placement="top"
                        accent
                        menuMinWidth="min-w-[180px]"
                        icon={<AgentIcon roleId={selectedRoleId} runtimeKind={selectedRuntimeKind} />}
                        value={selectedRoleId}
                        displayLabel={selectedDisplayName}
                        title="切换模型与会话配置成员"
                        options={taskMemberRoleIds.map((rId) => {
                          const s = sessions.find((item) => item.roleId === rId);
                          const rt = memberRuntimeKind(rId);
                          const label = memberName(rId, s?.roleName ?? rId);
                          const baseBadge = getDistinctBaseAgentLabel(label, rt);
                          const badgeParts = [baseBadge, s?.responsibility].filter(Boolean);
                          return {
                            value: rId,
                            label,
                            badge: badgeParts.length > 0 ? badgeParts.join(' · ') : undefined,
                            icon: <AgentIcon roleId={rId} runtimeKind={rt} />,
                          };
                        })}
                        onChange={(nextRoleId) => setSelectedRoleId(nextRoleId)}
                      />

                      <ModelConfigControls
                        variant="pill"
                        placement="top"
                        modelAriaLabel="模型"
                        effortAriaLabel="思考档位"
                        catalog={modelsByRole[getRoleModelCacheKey(selectedRoleId, task.id)]}
                        loading={loadingModelsByRole[getRoleModelCacheKey(selectedRoleId, task.id)]}
                        error={modelErrorByRole[getRoleModelCacheKey(selectedRoleId, task.id)]}
                        modelValue={selectedModelValue}
                        effortValue={selectedEffortValue}
                        onModelChange={(nextModel, resetEffort) => void handleModelChange(nextModel, resetEffort)}
                        onEffortChange={(nextEffort) => void handleEffortChange(nextEffort)}
                        onRetry={() => void onLoadRoleModels(selectedRoleId, true, task.id)}
                      />
                    </div>
                    <button
                      type="button"
                      aria-label="发送消息"
                      disabled={!input.trim() || sending}
                      onClick={() => void handleSubmit()}
                      className="w-8 h-8 rounded-btn bg-brand text-white flex items-center justify-center hover:opacity-90 disabled:opacity-40 shrink-0"
                      title={
                        validRecipientIds.length === 0
                          ? '保存仅记录备注'
                          : canSteerRunning && busyDeliveryChoice === 'auto'
                            ? '追加到当前回合'
                            : activeRunningSession
                              ? '排队发送'
                              : '发送给选中成员'
                      }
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
          {/* Right Top: Side Pending Approvals + Task 描述 */}
          <div
            className={`p-5 border-b border-divider flex-col gap-3 overflow-y-auto lg:flex-[1_1_48%] ${
              mobileTab === 'desc' ? 'flex flex-1' : 'hidden lg:flex'
            }`}
          >
            {operationApprovals.length > 0 ? (
              <div className="pb-3 border-b border-divider">
                <ApprovalSidePanel
                  embedded
                  approvals={operationApprovals}
                  definitions={operationDefinitions}
                  tasks={allTasks}
                  projects={projects}
                  desktopAuthStatus={desktopAuthStatus}
                  resolvingIds={resolvingApprovalIds}
                  feedbackById={approvalFeedbackById}
                  syncNotice={approvalSyncNotice}
                  refreshing={refreshingApprovals}
                  onRefresh={onRefreshOperationApprovals}
                  onResolve={onResolveOperationApproval}
                  onRevoke={onRevokeOperationApproval}
                  onSelectTask={onSelectTask}
                />
              </div>
            ) : null}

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
                  const displayName = isAgent ? memberName(p.id, p.name, true) : p.name;
                  const runtimeKind = isAgent ? memberRuntimeKind(p.id) : undefined;
                  const baseBadge = isAgent
                    ? getDistinctBaseAgentLabel(displayName, runtimeKind)
                    : undefined;
                  const globalRole = isAgent ? roles.find((r) => r.id === p.id) : undefined;
                  const isPinnedDifferentBase = Boolean(
                    isAgent &&
                      runtimeKind &&
                      globalRole?.runtimeKind &&
                      globalRole.runtimeKind !== runtimeKind,
                  );
                  const visibleBadge = filterParticipantBadge(p.badge, isAgent);
                  return (
                    <span
                      key={`${p.type}-${p.id}`}
                      title={
                        isPinnedDifferentBase && runtimeKind && globalRole
                          ? `本任务固定使用 ${getBaseAgentLabel(runtimeKind)}（全局默认已改为 ${getBaseAgentLabel(globalRole.runtimeKind)}）`
                          : runtimeKind
                            ? `${displayName} · 基座 ${getBaseAgentLabel(runtimeKind)}`
                            : displayName
                      }
                      className="px-2 py-0.5 rounded-md text-[11px] bg-surface-subtle text-content-primary border border-divider inline-flex items-center gap-1"
                    >
                      {isAgent ? (
                        <AgentIcon
                          roleId={p.id}
                          runtimeKind={runtimeKind}
                          className="w-3 h-3 text-content-secondary"
                        />
                      ) : null}
                      <span>{displayName}</span>
                      {baseBadge ? (
                        <span className="font-mono text-[10px] text-content-tertiary">
                          {baseBadge}
                        </span>
                      ) : null}
                      {p.responsibility ? (
                        <span className="text-[10px] text-content-secondary">
                          · {p.responsibility}
                        </span>
                      ) : null}
                      {visibleBadge ? (
                        <span className="font-mono text-content-tertiary">{visibleBadge}</span>
                      ) : null}
                    </span>
                  );
                })}
              </div>
            </div>

            {/* Auto-Collaboration & Handoff Quota Controls (M3.3) */}
            <div className="border-t border-divider pt-2.5 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-content-tertiary">自动协作与交接额度</span>
                <span className="text-[11px] font-mono text-content-secondary">
                  {collab.autoHandoffCount} / {collab.maxAutoHandoffs}
                </span>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  aria-pressed={collab.autoHandoffEnabled}
                  disabled={savingCollab}
                  onClick={() =>
                    void handleUpdateCollaboration({
                      autoHandoffEnabled: !collab.autoHandoffEnabled,
                    })
                  }
                  className={`rounded-btn border px-2.5 py-1 text-xs transition-colors disabled:opacity-40 ${
                    collab.autoHandoffEnabled
                      ? 'bg-brand-subtle border-divider text-content-primary font-medium'
                      : 'bg-surface-bg border-divider text-content-secondary hover:text-content-primary'
                  }`}
                >
                  {collab.autoHandoffEnabled ? '自动协作：已开启' : '自动协作：已关闭'}
                </button>
                {collab.autoHandoffEnabled ? (
                  <button
                    type="button"
                    disabled={savingCollab}
                    onClick={() =>
                      void handleUpdateCollaboration({
                        paused: !collab.paused,
                      })
                    }
                    className="rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary disabled:opacity-40"
                  >
                    {collab.paused ? '恢复交接' : '暂停交接'}
                  </button>
                ) : null}
                <CompactSelect
                  ariaLabel="自动交接次数上限"
                  variant="pill"
                  menuMinWidth="min-w-[110px]"
                  value={String(collab.maxAutoHandoffs)}
                  displayLabel={`上限 ${collab.maxAutoHandoffs}`}
                  options={[1, 2, 3, 5, 10, 20].map((n) => ({
                    value: String(n),
                    label: `上限 ${n} 次`,
                  }))}
                  onChange={(val) =>
                    void handleUpdateCollaboration({ maxAutoHandoffs: Number(val) })
                  }
                />
                {collab.autoHandoffCount > 0 ? (
                  <button
                    type="button"
                    disabled={savingCollab}
                    onClick={() => void handleUpdateCollaboration({ resetCount: true })}
                    className="rounded-btn border border-divider bg-surface-bg px-2 py-1 text-[11px] text-content-secondary hover:text-content-primary disabled:opacity-40"
                  >
                    重置计数
                  </button>
                ) : null}
              </div>
              {collab.autoHandoffEnabled && collab.paused ? (
                <div
                  role="alert"
                  className="rounded-md border border-divider bg-surface-subtle px-2.5 py-1.5 text-[11px] text-accent"
                >
                  {collab.pauseReason || '自动协作已暂停'}；Agent 定向消息将仅留记录，等待人工触发或恢复。
                </div>
              ) : !collab.autoHandoffEnabled ? (
                <div className="text-[11px] text-content-tertiary">
                  默认关闭：Agent 发起的 @ 交接仅留记录，需人工点击「手动投递」或开启自动协作。
                </div>
              ) : null}
            </div>

            {/* Project & Worktree Controls */}
            <div className="border-t border-divider pt-2.5 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-content-tertiary shrink-0">所属项目</span>
                <div className="min-w-0">
                  <CompactSelect
                    ariaLabel="任务所属项目"
                    variant="pill"
                    menuMinWidth="min-w-[180px]"
                    disabled={assigningProject}
                    value={task.projectId ?? ''}
                    displayLabel={taskProject ? taskProject.name : '独立任务（不归属）'}
                    options={[
                      { value: '', label: '独立任务（不归属）' },
                      ...projects.map((p) => ({
                        value: p.id,
                        label: p.name,
                        badge: p.isGitRepo ? 'Git' : '普通目录',
                      })),
                    ]}
                    onChange={async (nextProjectId) => {
                      setAssigningProject(true);
                      setWorktreeError(null);
                      try {
                        await onAssignTaskProject(nextProjectId || null);
                      } catch (err) {
                        setWorktreeError(formatControlError(err));
                      } finally {
                        setAssigningProject(false);
                      }
                    }}
                  />
                </div>
              </div>
              {effectiveDir ? (
                <div className="flex flex-col gap-0.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-content-tertiary shrink-0">
                      {activeWorktreePath ? '运行目录（Worktree 优先）' : '运行目录'}
                    </span>
                    <span
                      className="font-mono text-content-secondary truncate max-w-[220px]"
                      title={effectiveDir}
                    >
                      {effectiveDir}
                    </span>
                  </div>
                  {keepsOriginalCwd ? (
                    <div className="text-[11px] text-content-tertiary">
                      改归项目时保留原运行目录（与新项目目录不同），避免中断已有会话；文件视图、Worktree 与后续会话统一使用此目录。
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-content-tertiary">Worktree</span>
                <span className="font-mono text-content-primary truncate max-w-[230px]">
                  {task.worktree
                    ? task.worktree.archived
                      ? `${task.worktree.branch} (已归档)`
                      : task.worktree.branch
                    : isNonGitProject
                      ? '不可用（非 Git 目录）'
                      : '未创建（共用主目录）'}
                </span>
              </div>
              {isNonGitProject ? (
                <div className="text-[11px] text-content-tertiary">
                  当前项目为普通非 Git 目录，不支持创建 Worktree 或查看 Git Diff；文件树与 Markdown 浏览正常可用。
                </div>
              ) : null}
              {task.worktreeRequired && (!task.worktree || task.worktree.archived) ? (
                <div
                  role="alert"
                  className="rounded-md border border-divider bg-surface-subtle px-2.5 py-1.5 text-[11px] text-danger"
                >
                  {task.worktreeError ||
                    '该任务要求独立 Worktree 隔离，当前尚未就绪，已阻止回退至原目录执行；请点击「创建 Worktree」重试。'}
                </div>
              ) : null}
              {worktreeError ? (
                <div
                  role="alert"
                  className="rounded-md border border-divider bg-surface-subtle px-2.5 py-1.5 text-[11px] text-danger"
                >
                  {worktreeError}
                </div>
              ) : null}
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
                    disabled={busyAction || isNonGitProject}
                    title={isNonGitProject ? '当前项目不是 Git 仓库，无法创建 Worktree' : undefined}
                    onClick={async () => {
                      setBusyAction(true);
                      setWorktreeError(null);
                      try {
                        await onCreateWorktree();
                      } catch (err) {
                        setWorktreeError(formatControlError(err));
                      } finally {
                        setBusyAction(false);
                      }
                    }}
                    className="flex items-center gap-1.5 border border-divider rounded-btn px-2.5 py-1 text-xs text-content-secondary hover:text-content-primary bg-surface-bg disabled:opacity-40"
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
                      setWorktreeError(null);
                      try {
                        await onArchiveWorktree();
                      } catch (err) {
                        setWorktreeError(formatControlError(err));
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
            <div className="flex flex-col gap-1.5">
              {task.steps.map((step) => {
                const ownerLabel = step.ownerRoleId
                  ? memberName(step.ownerRoleId, step.ownerRoleId)
                  : undefined;
                return (
                  <div
                    key={step.id}
                    className={`flex items-center justify-between gap-2 px-2 py-1.5 rounded-btn text-xs ${
                      step.status === 'blocked' ? 'bg-surface-subtle' : ''
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {step.status === 'done' ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-success shrink-0" />
                      ) : step.status === 'blocked' ? (
                        <AlertCircle className="w-3.5 h-3.5 text-accent shrink-0" />
                      ) : (
                        <Circle className="w-3.5 h-3.5 text-content-tertiary shrink-0" />
                      )}
                      <span
                        className={`truncate ${
                          step.status === 'done'
                            ? 'text-content-secondary'
                            : 'text-content-primary font-medium'
                        }`}
                        title={step.title}
                      >
                        {step.title}
                      </span>
                    </div>
                    <div className="shrink-0">
                      <CompactSelect
                        ariaLabel={`步骤 ${step.title} 负责人`}
                        variant="pill"
                        menuMinWidth="min-w-[150px]"
                        value={step.ownerRoleId ?? ''}
                        displayLabel={ownerLabel ?? '未指定（人工）'}
                        options={[
                          { value: '', label: '未指定（人工处理）' },
                          ...taskMemberRoleIds.map((rId) => {
                            const s = sessions.find((item) => item.roleId === rId);
                            return {
                              value: rId,
                              label: memberName(rId, s?.roleName ?? rId),
                              badge: s?.responsibility,
                            };
                          }),
                        ]}
                        onChange={(nextOwner) => void handleStepOwnerChange(step.id, nextOwner)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Add Step with optional owner */}
            <div className="flex items-center gap-1.5 pt-1">
              <input
                value={newStepTitle}
                onChange={(e) => setNewStepTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleAddStep();
                  }
                }}
                placeholder="新增步骤（如：独立审查）…"
                className="flex-1 min-w-0 rounded-md border border-divider bg-surface-bg px-2 py-1 text-xs text-content-primary placeholder:text-content-tertiary focus:outline-none focus:ring-1 focus:ring-content-primary/20"
              />
              <button
                type="button"
                disabled={!newStepTitle.trim() || savingSteps}
                onClick={() => void handleAddStep()}
                className="rounded-btn border border-divider bg-surface-bg px-2.5 py-1 text-xs text-content-primary hover:bg-surface-subtle disabled:opacity-40 shrink-0"
              >
                添加
              </button>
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
