import type {
  AgentRole,
  AssistantDispatch,
  CallerKind,
  OperationApprovalStatus,
  OperationApprovalTicket,
  OperationDefinition,
  OperationId,
  Project,
  Task,
} from '@quest/protocol';
import type { DesktopSystemAuthStatus } from './desktopBridge';

export interface OperationDisplayMeta {
  title: string;
  impact: string;
  mayRequireCredentials: boolean;
}

export interface ApprovalStatusMeta {
  label: string;
  shortLabel: string;
  detail: string;
  badgeClass: string;
  dotClass: string;
  isActionable: boolean;
}

export interface FormattedParamEntry {
  key: string;
  label: string;
  value: string;
  redacted: boolean;
}

export interface ApprovalTargetSummary {
  scopeLabel: string;
  targetLabel: string;
  targetSubLabel?: string;
  linkedTaskId?: string;
  linkedProjectId?: string;
  isTaskless: boolean;
}

export interface CredentialGuidanceInfo {
  platformLabel: string;
  available: boolean;
  providerLabel: string;
  summary: string;
  steps: string[];
}

const SENSITIVE_KEY_PATTERN =
  /pass(word|wd)?|secret|token|(?:^|[_-])pat$|personalPat|credential|auth|api[_-]?key|private[_-]?key|cookie|bearer|session/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bqboot_[A-Za-z0-9_-]{6,}\b/g,
  /\bqhs_[A-Za-z0-9_-]{6,}\b/g,
  /\bqag_[A-Za-z0-9_-]{6,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{6,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
];

const URL_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@:]+):([^/\s@]+)@/gi;

const OPERATION_META: Record<string, OperationDisplayMeta> = {
  'project.clone': {
    title: '克隆 Git 仓库并绑定项目',
    impact: '将向本地目标目录克隆外部仓库并注册为 Quest 项目；批准后仍需由申请方携带此票据执行。',
    mayRequireCredentials: true,
  },
  'project.bind': {
    title: '绑定本地目录为项目',
    impact: '将指定本地目录登记为 Quest 项目，不会修改目录内容；批准后由申请方凭票据执行。',
    mayRequireCredentials: false,
  },
  'project.remove': {
    title: '移除项目关联',
    impact: '仅解除 Quest 中的项目登记，保留本地文件与任务历史；批准后由申请方凭票据执行。',
    mayRequireCredentials: false,
  },
  'task.create': {
    title: '创建新任务',
    impact: '将在 Quest 中创建新的协作任务并初始化成员会话；批准后由申请方凭票据执行。',
    mayRequireCredentials: false,
  },
  'worktree.create': {
    title: '创建任务独立工作树（Worktree）',
    impact: '将在本地仓库为目标任务新建独立 Git 分支与工作树目录，写入本地文件系统与 Git 元数据；批准后由申请方凭票据执行。',
    mayRequireCredentials: false,
  },
  'worktree.archive': {
    title: '归档并清理任务工作树（Worktree）',
    impact: '将归档并移除目标任务对应的本地工作树目录；请确认未提交修改已妥善处理，批准后由申请方凭票据执行。',
    mayRequireCredentials: false,
  },
  'project.rename': {
    title: '重命名项目',
    impact: '仅修改 Quest 中显示的项目名称，不移动本地目录。',
    mayRequireCredentials: false,
  },
  'task.update_status': {
    title: '更新任务状态',
    impact: '将变更任务的看板流转状态。',
    mayRequireCredentials: false,
  },
  'task.update_steps': {
    title: '更新任务步骤',
    impact: '将修改任务的步骤列表、负责人或进度。',
    mayRequireCredentials: false,
  },
  'task.assign_project': {
    title: '调整任务所属项目',
    impact: '将更改任务与项目之间的归属关联。',
    mayRequireCredentials: false,
  },
};

const PARAM_LABELS: Record<string, string> = {
  remoteUrl: '仓库地址',
  targetPath: '目标目录',
  rootPath: '本地目录',
  repoPath: '仓库目录',
  worktreePath: '工作树目录',
  baseRef: '基线引用',
  name: '名称',
  title: '标题',
  description: '描述',
  projectId: '项目 ID',
  taskId: '任务 ID',
  status: '目标状态',
  branch: '分支',
  tags: '标签',
  roleId: '执行角色',
  members: '成员',
};

export function redactSensitiveText(input: string): string {
  if (!input) return input;
  let result = input.replace(URL_USERINFO_PATTERN, '$1[已脱敏]@');
  for (const pattern of SECRET_VALUE_PATTERNS) {
    result = result.replace(pattern, '[已脱敏]');
  }
  return result;
}

export function getRequesterKindLabel(kind: CallerKind): string {
  if (kind === 'agent_session') return 'Agent 会话';
  if (kind === 'external_agent') return '外部 Agent';
  return '人类会话';
}

export function getOperationDisplayMeta(
  operationId: OperationId | string,
  definitions?: OperationDefinition[],
): OperationDisplayMeta {
  const known = OPERATION_META[operationId];
  if (known) return known;
  const def = definitions?.find((d) => d.id === operationId);
  return {
    title: def?.description || operationId,
    impact: def?.mutatesState
      ? '该操作会修改 Quest 状态；批准仅放行当前绑定的申请参数，批准后由申请方执行。'
      : '该操作需要人工确认后由申请方继续执行。',
    mayRequireCredentials: Boolean(def?.sensitiveFields && def.sensitiveFields.length > 0),
  };
}

export function getApprovalStatusMeta(status: OperationApprovalStatus): ApprovalStatusMeta {
  switch (status) {
    case 'pending':
      return {
        label: '待人工批准',
        shortLabel: '待批准',
        detail: '待审批一直保留，等待有权的人明确点击批准或拒绝；在对话中回复“同意”不会放行。',
        badgeClass: 'bg-brand-subtle text-accent border border-divider',
        dotClass: 'bg-accent',
        isActionable: true,
      };
    case 'approved':
      return {
        label: '已批准 · 待执行',
        shortLabel: '已批准',
        detail: '人工已放行该票据，自批准起 24 小时内未开始执行将自动过期；执行开始前可在卡片内撤销。',
        badgeClass: 'bg-surface-subtle text-info border border-divider',
        dotClass: 'bg-info',
        isActionable: false,
      };
    case 'revoked':
      return {
        label: '已撤销',
        shortLabel: '已撤销',
        detail: '人类已在执行开始前显式撤销此批准；原票据已失效，可用新请求重新申请。',
        badgeClass: 'bg-danger-light text-danger border border-divider',
        dotClass: 'bg-danger',
        isActionable: false,
      };
    case 'expired':
      return {
        label: '已过期',
        shortLabel: '已过期',
        detail: '自批准起已满 24 小时且尚未开始执行，原票据已自动失效；可用新请求重新申请。',
        badgeClass: 'bg-surface-subtle text-content-tertiary border border-divider',
        dotClass: 'bg-content-tertiary',
        isActionable: false,
      };
    case 'executing':
      return {
        label: '执行中',
        shortLabel: '执行中',
        detail: '申请方已核销此票据，操作正在后台执行，尚未确认最终结果；若服务曾重启且长时间无变化，请核实目标状态。',
        badgeClass: 'bg-surface-subtle text-info border border-divider',
        dotClass: 'bg-info',
        isActionable: false,
      };
    case 'succeeded':
      return {
        label: '执行成功',
        shortLabel: '执行成功',
        detail: '申请方已使用此批准票据完成操作执行并确认成功；同一票据不会重复执行。',
        badgeClass: 'bg-surface-subtle text-success border border-divider',
        dotClass: 'bg-success',
        isActionable: false,
      };
    case 'interrupted':
      return {
        label: '执行中断 · 结果未知',
        shortLabel: '执行中断',
        detail: '服务在操作执行期间重启或中断，最终结果未知；系统不会自动重放，请先人工核对目标状态再决定是否重新申请。',
        badgeClass: 'bg-surface-subtle text-accent border border-divider',
        dotClass: 'bg-accent',
        isActionable: false,
      };
    case 'consumed':
      return {
        label: '已核销 · 结果未知',
        shortLabel: '结果未知',
        detail: '该票据处于旧版已核销状态，缺少执行成功的最终证据；请先核实目标状态再决定是否重新申请。',
        badgeClass: 'bg-surface-subtle text-accent border border-divider',
        dotClass: 'bg-accent',
        isActionable: false,
      };
    case 'rejected':
      return {
        label: '已拒绝',
        shortLabel: '已拒绝',
        detail: '已拒绝此次申请，操作不会执行；如需再次尝试，申请方须重新发起。',
        badgeClass: 'bg-danger-light text-danger border border-divider',
        dotClass: 'bg-danger',
        isActionable: false,
      };
    case 'failed':
      return {
        label: '批准后执行失败',
        shortLabel: '执行失败',
        detail: '该审批虽已获批，但申请方执行阶段发生错误；该票据已消耗，修复后须重新申请。',
        badgeClass: 'bg-danger-light text-danger border border-divider',
        dotClass: 'bg-danger',
        isActionable: false,
      };
  }
}

function toVisibleString(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '[REDACTED]') return '[已脱敏]';
  return redactSensitiveText(trimmed);
}

export function hasRedactionOrTruncation(visible: string): boolean {
  if (!visible) return true;
  return (
    visible.includes('[REDACTED]') ||
    visible.includes('[已脱敏]') ||
    visible.includes('[TRUNCATED]') ||
    visible.endsWith('…')
  );
}

function isMissingOrIncompleteVisible(raw: unknown): boolean {
  const visible = toVisibleString(raw);
  return hasRedactionOrTruncation(visible);
}

function isIncompleteRemoteUrl(raw: unknown): boolean {
  const visible = toVisibleString(raw);
  if (!visible) return true;
  // Allow only URL userinfo redaction (e.g. https://[REDACTED]@host/org/repo.git)
  // while still blocking if host/path itself is redacted or truncated.
  const withoutUserinfoRedaction = visible.replace(
    /^([a-z][a-z0-9+.-]*:\/\/)(?:\[REDACTED\]|\[已脱敏\])@/i,
    '$1',
  );
  return hasRedactionOrTruncation(withoutUserinfoRedaction);
}

export function isAssistantDispatchTicket(ticket: OperationApprovalTicket): boolean {
  const summary = ticket.paramsSummary;
  return ticket.operationId === 'task.create' && (
    ticket.requesterId.startsWith('assistant:') ||
    Boolean(summary && 'conversationId' in summary && 'targetRoleId' in summary)
  );
}

export interface DispatchReview {
  dispatch: AssistantDispatch;
  project?: Project;
  roles: AgentRole[];
  verification?: DispatchVerification | null;
}

interface DispatchVerification {
  approvalId: string;
  payload: string;
  fingerprint: string;
}

// Match the daemon's free-text scrubbing even when the secret starts after its summary cutoff.
export function redactDispatchText(text: string): string {
  return redactSensitiveText(text)
    .replace(/((?:https?|ssh):\/\/)[^@\s/]+@/gi, '$1[已脱敏]@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, '[已脱敏]')
    .replace(/\b(?:glpat|ghp|gho|ghs|sk)-[A-Za-z0-9_-]{6,}\b/gi, '[已脱敏]')
    .replace(/\bgithub_pat_[A-Za-z0-9_-]{6,}\b/g, '[已脱敏]')
    .replace(/\b(?:password|passwd|secret|token|api[_-]?key|authorization|cookie)["']?\s*[:=]\s*[^\r\n]+/gi, '[已脱敏]');
}

function completeDispatchText(value: unknown): value is string {
  return typeof value === 'string' && !hasRedactionOrTruncation(value.trim()) &&
    redactDispatchText(value) === value;
}

// The 240-unit summary can reject mismatches, but only the fingerprint covers the tail.
function matchesSummary(full: unknown, summary: unknown): boolean {
  if (!completeDispatchText(full)) return false;
  return summary === (full.length > 240 ? full.slice(0, 240) + '…' : full);
}

const LEGACY_SHARED_IMPACT =
  '在项目原目录创建任务并唤醒指定成员，成员可见任务内容，可能写入共享目录。';
const WORKTREE_IMPACT =
  '在独立 Git Worktree 创建任务并唤醒指定成员，隔离项目主目录写入；创建失败不会回落主目录。';
const SHARED_GIT_IMPACT =
  '在项目原目录创建任务并唤醒指定成员，成员可见任务内容，可能直接写入共享主目录（已显式选择共享目录，不使用独立 Worktree）。';
const SHARED_NONGIT_IMPACT =
  '非 Git 项目，将在项目原目录创建任务并唤醒指定成员，成员可见任务内容，可能写入共享目录。';

function matchesDispatch(ticket: OperationApprovalTicket, review: DispatchReview): boolean {
  const { dispatch, project, roles } = review;
  const { input, conversationId, workspace } = dispatch;
  const summary = ticket.paramsSummary;
  if (!summary || !project || !ticket.id || ticket.id !== dispatch.approvalId ||
    ticket.operationId !== 'task.create' || ticket.requesterKind !== 'agent_session' ||
    ticket.requesterId !== 'assistant:profile-personal-assistant:' + conversationId ||
    ticket.targetId !== input.projectId || project.id !== input.projectId) return false;

  const recipient = roles.find((role) => role.id === input.targetRoleId);
  if (!matchesSummary(conversationId, summary.conversationId) ||
    !matchesSummary(input.title, summary.title) || !matchesSummary(input.description, summary.description) ||
    !matchesSummary(input.projectId, summary.projectId) || !matchesSummary(project.name, summary.projectName) ||
    !matchesSummary(input.targetRoleId, summary.targetRoleId) ||
    !matchesSummary(recipient?.name, summary.recipient)) return false;

  if (workspace) {
    if (workspace.version !== 2 ||
      (workspace.mode !== 'worktree' && workspace.mode !== 'shared') ||
      summary.workspaceVersion !== 2 ||
      summary.workspaceMode !== workspace.mode ||
      workspace.sourcePath !== project.rootPath ||
      !matchesSummary(workspace.sourcePath, summary.sourcePath) ||
      !matchesSummary(workspace.targetPath, summary.cwd) ||
      !matchesSummary(workspace.riskSummary, summary.impact)) return false;

    if (workspace.mode === 'worktree') {
      if (workspace.riskSummary !== WORKTREE_IMPACT ||
        !workspace.repoRoot || !workspace.branch || !workspace.baseRef || !workspace.baseCommit ||
        !/^[a-f0-9]{40}$/i.test(workspace.baseCommit) ||
        !matchesSummary(workspace.repoRoot, summary.repoRoot) ||
        !matchesSummary(workspace.branch, summary.branch) ||
        !matchesSummary(workspace.baseRef, summary.baseRef) ||
        !matchesSummary(workspace.baseCommit, summary.baseCommit)) return false;
    } else {
      const expectedImpact = workspace.repoRoot ? SHARED_GIT_IMPACT : SHARED_NONGIT_IMPACT;
      if (workspace.targetPath !== project.rootPath ||
        workspace.riskSummary !== expectedImpact ||
        workspace.branch !== undefined || workspace.baseRef !== undefined || workspace.baseCommit !== undefined ||
        summary.branch !== undefined || summary.baseRef !== undefined || summary.baseCommit !== undefined) return false;
      if (workspace.repoRoot) {
        if (!matchesSummary(workspace.repoRoot, summary.repoRoot)) return false;
      } else if (summary.repoRoot !== undefined) {
        return false;
      }
    }
  } else {
    // Legacy v1 approval: must remain shared-directory semantics without v2 fields.
    if (input.workspaceMode !== undefined ||
      summary.workspaceVersion !== undefined ||
      summary.workspaceMode !== undefined ||
      summary.sourcePath !== undefined ||
      summary.repoRoot !== undefined ||
      summary.branch !== undefined ||
      summary.baseRef !== undefined ||
      summary.baseCommit !== undefined ||
      summary.impact !== LEGACY_SHARED_IMPACT ||
      !matchesSummary(project.rootPath, summary.cwd)) return false;
  }

  const members = summary.members;
  if (!Array.isArray(members) || !Array.isArray(input.members) || members.length !== input.members.length ||
    new Set(input.members.map((m) => m.roleId)).size !== input.members.length ||
    !input.members.some((m) => m.roleId === input.targetRoleId)) return false;
  return input.members.every((member, index) => {
    const bound = members[index];
    if (!bound || typeof bound !== 'object' || Array.isArray(bound) ||
      !completeDispatchText(roles.find((role) => role.id === member.roleId)?.name)) return false;
    const keys = Object.keys(member);
    return keys.length === Object.keys(bound).length && keys.every((key) =>
      ['roleId', 'model', 'reasoningEffort', 'responsibility'].includes(key) &&
      matchesSummary(member[key as keyof typeof member], bound[key]));
  });
}

// Mirror AssistantDispatchService.operation and registry.computeOperationFingerprint.
// The daemon owns the opaque binding (including filesystem identity). Rebuild every
// visible parameter from the full plan instead of hashing the clipped audit summary.
function dispatchPayload(ticket: OperationApprovalTicket, review: DispatchReview): string | undefined {
  const { project, roles, dispatch: { conversationId, input, workspace } } = review;
  const { binding, impact } = ticket.paramsSummary ?? {};
  if (!project || typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding) ||
    !matchesDispatch(ticket, review)) return undefined;

  const params = workspace
    ? {
        binding,
        workspaceVersion: workspace.version,
        workspaceMode: workspace.mode,
        conversationId,
        title: input.title,
        description: input.description,
        projectId: project.id,
        projectName: project.name,
        cwd: workspace.targetPath,
        sourcePath: workspace.sourcePath,
        ...(workspace.repoRoot ? { repoRoot: workspace.repoRoot } : {}),
        ...(workspace.branch ? { branch: workspace.branch } : {}),
        ...(workspace.baseRef ? { baseRef: workspace.baseRef } : {}),
        ...(workspace.baseCommit ? { baseCommit: workspace.baseCommit } : {}),
        members: input.members,
        targetRoleId: input.targetRoleId,
        recipient: roles.find((role) => role.id === input.targetRoleId)?.name,
        impact: workspace.riskSummary,
      }
    : {
        binding, conversationId, title: input.title, description: input.description,
        projectId: project.id, projectName: project.name, cwd: project.rootPath,
        members: input.members, targetRoleId: input.targetRoleId,
        recipient: roles.find((role) => role.id === input.targetRoleId)?.name,
        impact,
      };

  const operation = {
    actorId: ticket.requesterId,
    operationId: ticket.operationId,
    targetId: ticket.targetId ?? null,
    params,
  };
  return JSON.stringify(operation, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
}

export async function verifyDispatchReview(
  ticket: OperationApprovalTicket,
  review: DispatchReview,
): Promise<DispatchVerification | null> {
  try {
    const payload = dispatchPayload(ticket, review);
    if (!payload || !globalThis.crypto?.subtle) return null;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
    const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    if (fingerprint !== ticket.paramsFingerprint) return null;
    return { approvalId: ticket.id, payload, fingerprint };
  } catch {
    return null;
  }
}

export function getApprovalBlockers(ticket: OperationApprovalTicket, review?: DispatchReview): string[] {
  if (review || isAssistantDispatchTicket(ticket)) {
    if (!review) return ['请前往个人助理的「委派记录」核对完整方案'];
    const { verification } = review;
    if (verification === undefined) return ['完整委派方案尚未核验'];
    if (!verification || verification.approvalId !== ticket.id ||
      verification.fingerprint !== ticket.paramsFingerprint ||
      verification.payload !== dispatchPayload(ticket, review)) {
      return ['完整方案未通过票据指纹核验'];
    }
    return [];
  }
  const opId = String(ticket.operationId);
  const summary = ticket.paramsSummary ?? {};
  const blockers: string[] = [];

  if (opId === 'project.clone') {
    if (isIncompleteRemoteUrl(summary.remoteUrl)) {
      blockers.push('仓库地址缺失、被脱敏或被截断');
    }
    if (isMissingOrIncompleteVisible(summary.targetPath)) {
      blockers.push('目标目录缺失、含脱敏片段或被截断');
    }
  } else if (opId === 'project.bind') {
    if (isMissingOrIncompleteVisible(summary.rootPath)) {
      blockers.push('本地目录路径缺失、含脱敏片段或被截断');
    }
  } else if (opId === 'project.remove') {
    if (
      isMissingOrIncompleteVisible(ticket.targetId) &&
      isMissingOrIncompleteVisible(summary.projectId)
    ) {
      blockers.push('目标项目标识缺失或被脱敏');
    }
  } else if (opId === 'task.create') {
    if (isMissingOrIncompleteVisible(summary.title)) {
      blockers.push('任务标题缺失、含脱敏片段或被截断');
    }
  } else if (opId === 'worktree.create') {
    if (
      isMissingOrIncompleteVisible(ticket.targetId) &&
      isMissingOrIncompleteVisible(summary.taskId)
    ) {
      blockers.push('目标任务标识缺失或被脱敏');
    }
    if (summary.targetPath !== undefined && isMissingOrIncompleteVisible(summary.targetPath)) {
      blockers.push('工作树目标目录含脱敏片段或被截断');
    }
    if (summary.repoPath !== undefined && isMissingOrIncompleteVisible(summary.repoPath)) {
      blockers.push('仓库目录含脱敏片段或被截断');
    }
    if (summary.branch !== undefined && isMissingOrIncompleteVisible(summary.branch)) {
      blockers.push('目标分支名含脱敏片段或被截断');
    }
  } else if (opId === 'worktree.archive') {
    if (
      isMissingOrIncompleteVisible(ticket.targetId) &&
      isMissingOrIncompleteVisible(summary.taskId)
    ) {
      blockers.push('目标任务标识缺失或被脱敏');
    }
    if (summary.worktreePath !== undefined && isMissingOrIncompleteVisible(summary.worktreePath)) {
      blockers.push('工作树目录含脱敏片段或被截断');
    }
    if (summary.targetPath !== undefined && isMissingOrIncompleteVisible(summary.targetPath)) {
      blockers.push('工作树目标目录含脱敏片段或被截断');
    }
    if (summary.branch !== undefined && isMissingOrIncompleteVisible(summary.branch)) {
      blockers.push('目标分支名含脱敏片段或被截断');
    }
  }

  return blockers;
}

function formatParamValue(value: unknown): { text: string; redacted: boolean } {
  if (value === null || value === undefined) return { text: '—', redacted: false };
  if (typeof value === 'string') {
    if (value === '[REDACTED]') return { text: '[已脱敏]', redacted: true };
    const redacted = redactSensitiveText(value);
    return { text: redacted, redacted: redacted !== value };
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return { text: String(value), redacted: false };
  }
  if (Array.isArray(value)) {
    const joined = value
      .map((item) => (typeof item === 'string' ? redactSensitiveText(item) : JSON.stringify(item)))
      .join(', ');
    const redacted = redactSensitiveText(joined);
    return { text: redacted || '[]', redacted: redacted !== joined };
  }
  const serialized = JSON.stringify(value);
  const redacted = redactSensitiveText(serialized);
  return { text: redacted, redacted: redacted !== serialized };
}

export function formatApprovalParamsSummary(
  paramsSummary?: Record<string, unknown>,
): FormattedParamEntry[] {
  if (!paramsSummary || typeof paramsSummary !== 'object') return [];
  const entries: FormattedParamEntry[] = [];
  for (const [key, rawValue] of Object.entries(paramsSummary)) {
    if (rawValue === undefined) continue;
    const label = PARAM_LABELS[key] ?? key;
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      entries.push({ key, label, value: '[已脱敏]', redacted: true });
      continue;
    }
    const formatted = formatParamValue(rawValue);
    entries.push({
      key,
      label,
      value: formatted.text,
      redacted: formatted.redacted,
    });
  }
  return entries;
}

function readSummaryString(
  paramsSummary: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const val = paramsSummary?.[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

export function resolveApprovalTargetSummary(
  ticket: OperationApprovalTicket,
  tasks: Task[],
  projects: Project[],
): ApprovalTargetSummary {
  const summaryTaskId = readSummaryString(ticket.paramsSummary, 'taskId');
  const summaryProjectId = readSummaryString(ticket.paramsSummary, 'projectId');

  const opId = String(ticket.operationId);
  if (ticket.scopeKind === 'task' || opId === 'worktree.create' || opId === 'worktree.archive') {
    const taskId = ticket.targetId ?? summaryTaskId;
    const task = taskId ? tasks.find((t) => t.id === taskId) : undefined;
    const project = task?.projectId ? projects.find((p) => p.id === task.projectId) : undefined;
    const rawTargetLabel = task ? `${task.code} ${task.title}` : taskId || '未指定任务';
    const rawSubLabel = project
      ? `项目：${project.name}`
      : taskId && !task
        ? '任务未找到或已移除'
        : undefined;
    return {
      scopeLabel: '任务范围',
      targetLabel: redactSensitiveText(rawTargetLabel),
      targetSubLabel: rawSubLabel ? redactSensitiveText(rawSubLabel) : undefined,
      linkedTaskId: task?.id ?? taskId,
      linkedProjectId: task?.projectId,
      isTaskless: !task && !taskId,
    };
  }

  if (ticket.scopeKind === 'project') {
    const projectId = ticket.targetId ?? summaryProjectId;
    const project = projectId ? projects.find((p) => p.id === projectId) : undefined;
    const rawTargetLabel = project ? project.name : projectId || '未指定项目';
    return {
      scopeLabel: '项目范围',
      targetLabel: redactSensitiveText(rawTargetLabel),
      targetSubLabel: project?.rootPath ? redactSensitiveText(project.rootPath) : undefined,
      linkedTaskId: summaryTaskId,
      linkedProjectId: project?.id ?? projectId,
      isTaskless: !summaryTaskId,
    };
  }

  // Quest-level operation (e.g., project.clone, project.bind, task.create)
  const linkedProject = summaryProjectId
    ? projects.find((p) => p.id === summaryProjectId)
    : undefined;
  const linkedTask = summaryTaskId ? tasks.find((t) => t.id === summaryTaskId) : undefined;
  const explicitTarget =
    readSummaryString(ticket.paramsSummary, 'name') ||
    readSummaryString(ticket.paramsSummary, 'title') ||
    readSummaryString(ticket.paramsSummary, 'targetPath') ||
    readSummaryString(ticket.paramsSummary, 'rootPath') ||
    readSummaryString(ticket.paramsSummary, 'remoteUrl') ||
    ticket.targetId;

  const rawTargetLabel = linkedProject
    ? linkedProject.name
    : explicitTarget || 'Quest 工作区';
  const rawSubLabel = linkedTask
    ? `关联任务：${linkedTask.code} ${linkedTask.title}`
    : undefined;

  return {
    scopeLabel: 'Quest 项目/全局',
    targetLabel: redactSensitiveText(rawTargetLabel),
    targetSubLabel: rawSubLabel ? redactSensitiveText(rawSubLabel) : undefined,
    linkedTaskId: linkedTask?.id ?? summaryTaskId,
    linkedProjectId: linkedProject?.id ?? summaryProjectId,
    isTaskless: !linkedTask && !summaryTaskId,
  };
}

export function doesApprovalMatchTask(ticket: OperationApprovalTicket, task: Task): boolean {
  const opId = String(ticket.operationId);
  if ((ticket.scopeKind === 'task' || opId === 'worktree.create' || opId === 'worktree.archive') && ticket.targetId === task.id) {
    return true;
  }
  const summaryTaskId = readSummaryString(ticket.paramsSummary, 'taskId');
  if (summaryTaskId && summaryTaskId === task.id) return true;
  if (task.projectId) {
    if (ticket.scopeKind === 'project' && ticket.targetId === task.projectId) return true;
    const summaryProjectId = readSummaryString(ticket.paramsSummary, 'projectId');
    if (summaryProjectId && summaryProjectId === task.projectId) return true;
  }
  return false;
}

export function getApprovalsForTask(
  tickets: OperationApprovalTicket[],
  task: Task,
): OperationApprovalTicket[] {
  return tickets.filter((ticket) => doesApprovalMatchTask(ticket, task));
}

export function sortOperationApprovals(
  tickets: OperationApprovalTicket[],
): OperationApprovalTicket[] {
  const rank: Record<OperationApprovalStatus, number> = {
    pending: 0,
    executing: 1,
    interrupted: 2,
    approved: 3,
    failed: 4,
    consumed: 5,
    expired: 6,
    revoked: 7,
    rejected: 8,
    succeeded: 9,
  };
  return [...tickets].sort((a, b) => {
    const rDiff = rank[a.status] - rank[b.status];
    if (rDiff !== 0) return rDiff;
    return b.createdAt - a.createdAt;
  });
}

export function getApprovalLifecycleStage(status: OperationApprovalStatus): number {
  switch (status) {
    case 'pending':
      return 0;
    case 'approved':
      return 1;
    case 'executing':
      return 2;
    case 'rejected':
    case 'revoked':
    case 'expired':
    case 'succeeded':
    case 'failed':
    case 'interrupted':
    case 'consumed':
      return 3;
  }
}

function getApprovalLatestTimestamp(ticket: OperationApprovalTicket): number {
  return Math.max(
    ticket.createdAt ?? 0,
    ticket.resolvedAt ?? 0,
    ticket.revokedAt ?? 0,
    ticket.expiredAt ?? 0,
  );
}

export function pickFresherApprovalTicket(
  existing: OperationApprovalTicket,
  incoming: OperationApprovalTicket,
): OperationApprovalTicket {
  const existingStage = getApprovalLifecycleStage(existing.status);
  const incomingStage = getApprovalLifecycleStage(incoming.status);
  if (incomingStage < existingStage) {
    return existing;
  }
  if (incomingStage > existingStage) {
    return incoming;
  }
  const existingTs = getApprovalLatestTimestamp(existing);
  const incomingTs = getApprovalLatestTimestamp(incoming);
  if (incomingTs < existingTs) {
    return existing;
  }
  return incoming;
}

export function upsertOperationApproval(
  tickets: OperationApprovalTicket[],
  ticket: OperationApprovalTicket,
): OperationApprovalTicket[] {
  const idx = tickets.findIndex((t) => t.id === ticket.id);
  if (idx === -1) return [ticket, ...tickets];
  const merged = pickFresherApprovalTicket(tickets[idx], ticket);
  if (merged === tickets[idx]) return tickets;
  const next = [...tickets];
  next[idx] = merged;
  return next;
}

export function mergeOperationApprovalsList(
  current: OperationApprovalTicket[],
  incomingList: OperationApprovalTicket[],
): OperationApprovalTicket[] {
  const byId = new Map<string, OperationApprovalTicket>();
  for (const ticket of current) {
    byId.set(ticket.id, ticket);
  }
  for (const incoming of incomingList) {
    const existing = byId.get(incoming.id);
    byId.set(
      incoming.id,
      existing ? pickFresherApprovalTicket(existing, incoming) : incoming,
    );
  }
  return Array.from(byId.values());
}

export function isAlreadyResolvedApprovalError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error);
  return (
    raw.includes('approval_not_found_or_already_resolved') ||
    raw.includes('approval_already_revoked') ||
    raw.includes('approval_expired') ||
    raw.includes('approval_already_executing') ||
    raw.includes('approval_not_revocable') ||
    raw.includes('(404)') ||
    raw.includes('(409)') ||
    raw.includes('already_resolved')
  );
}

export function isCredentialRelatedFailure(note?: string): boolean {
  if (!note) return false;
  return /auth|credential|permission denied|publickey|could not read username|401|403|keychain|keyring|ssh/i.test(
    note,
  );
}

export function detectClientPlatform(desktopPlatform?: string): 'darwin' | 'win32' | 'linux' {
  if (desktopPlatform === 'darwin' || desktopPlatform === 'win32' || desktopPlatform === 'linux') {
    return desktopPlatform;
  }
  if (typeof navigator !== 'undefined') {
    const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase();
    if (ua.includes('mac')) return 'darwin';
    if (ua.includes('win')) return 'win32';
  }
  return 'linux';
}

export function getCredentialGuidance(
  desktopAuth: DesktopSystemAuthStatus | null,
): CredentialGuidanceInfo {
  const platform = detectClientPlatform(desktopAuth?.platform);

  if (platform === 'darwin') {
    const available = Boolean(desktopAuth?.encryptionAvailable);
    return {
      platformLabel: 'macOS',
      available,
      providerLabel: desktopAuth?.providerLabel || 'macOS Keychain（系统安全存储）与本机 Git 凭据助手',
      summary: available
        ? '仅检测到桌面端系统安全存储（safeStorage）可用，不代表本机 Git 凭据或 SSH 密钥已配置；私有仓库克隆仍依赖本机 Git Credential Helper 或 SSH Agent，Quest 不收集明文密码。'
        : '当前环境无法直接调用受保护系统认证窗口；请先在本机确认 Git 凭据助手或 SSH 密钥已配置，Quest 不会降级为明文密码框。',
      steps: [
        'HTTPS 仓库：在终端执行 git config --global credential.helper osxkeychain 并提前完成一次登录，或配置 SSH 密钥。',
        'SSH 仓库：确保 ssh-agent 已加载对应私钥（ssh-add --apple-use-keychain）。',
        '若系统认证取消或失败，补齐本机凭据后请让申请方重新发起审批与执行。',
      ],
    };
  }

  if (platform === 'win32') {
    const available = Boolean(desktopAuth?.encryptionAvailable);
    return {
      platformLabel: 'Windows',
      available,
      providerLabel: desktopAuth?.providerLabel || 'Windows 凭据加密（DPAPI）与 Git Credential Manager',
      summary: available
        ? '仅检测到 Windows 系统安全存储（safeStorage）可用，不代表本机 Git Credential Manager 或 SSH 密钥已配置；私有仓库克隆前请先确认本机 Git 凭据已就绪，Quest 不收集明文密码。'
        : '当前环境无法直接调用受保护系统认证窗口；请先配置 Git Credential Manager 或 SSH 密钥，Quest 不会收集明文密码。',
      steps: [
        'HTTPS 仓库：确认已安装并启用 Git Credential Manager（git config --global credential.helper manager）。',
        'SSH 仓库：在 OpenSSH Authentication Agent 中加载密钥后重试。',
        '不要在聊天或审批备注中粘贴密码或个人访问令牌（PAT）。',
      ],
    };
  }

  const available = Boolean(desktopAuth?.encryptionAvailable);
  return {
    platformLabel: 'Linux',
    available,
    providerLabel: desktopAuth?.providerLabel || '系统 Secret Service（libsecret / KWallet）与本机 Git 凭据助手',
    summary: available
      ? '仅检测到 Linux 系统安全存储（safeStorage）可用，不代表本机 Git 凭据助手或 SSH 密钥已配置；私有仓库克隆前请先确认 git-credential-libsecret 或 SSH Agent 已就绪，Quest 不收集明文密码。'
      : '当前环境未检测到可用的受保护系统安全存储（常见于浏览器或无 Secret Service 的 Linux 会话）；请先配置本机 Git 凭据助手或 SSH Agent，Quest 不提供明文密码输入。',
    steps: [
      'HTTPS 仓库：配置 git-credential-libsecret 或 Git Credential Manager，并在系统钥匙串解锁后完成一次认证。',
      'SSH 仓库：使用 SSH 地址并在 ssh-agent 中加载密钥（ssh-add）。',
      '请勿在对话、审批备注或普通表单中输入密码或明文令牌。',
    ],
  };
}

export const APPROVAL_SYNC_CHANNEL_NAME = 'quest.operation-approvals.sync';

export interface ApprovalSyncEvent {
  type: 'approvals.changed';
  approvalId?: string;
  ts: number;
}

export function createApprovalSyncBus(onChanged: (event: ApprovalSyncEvent) => void): {
  notifyChanged: (approvalId?: string) => void;
  close: () => void;
} {
  if (typeof BroadcastChannel === 'undefined') {
    return {
      notifyChanged: () => {},
      close: () => {},
    };
  }
  try {
    const channel = new BroadcastChannel(APPROVAL_SYNC_CHANNEL_NAME);
    channel.onmessage = (ev: MessageEvent<ApprovalSyncEvent>) => {
      if (ev.data && ev.data.type === 'approvals.changed') {
        onChanged(ev.data);
      }
    };
    return {
      notifyChanged: (approvalId?: string) => {
        try {
          channel.postMessage({
            type: 'approvals.changed',
            approvalId,
            ts: Date.now(),
          } satisfies ApprovalSyncEvent);
        } catch {
          // Ignore closed channel errors
        }
      },
      close: () => {
        try {
          channel.close();
        } catch {
          // Ignore close errors
        }
      },
    };
  } catch {
    return {
      notifyChanged: () => {},
      close: () => {},
    };
  }
}
