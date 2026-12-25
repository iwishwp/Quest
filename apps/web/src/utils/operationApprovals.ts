import type {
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

const OPERATION_META: Partial<Record<OperationId, OperationDisplayMeta>> = {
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
  operationId: OperationId,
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
        detail: '等待有权的人明确点击批准或拒绝；在对话中回复“同意”不会放行。',
        badgeClass: 'bg-brand-subtle text-accent border border-divider',
        dotClass: 'bg-accent',
        isActionable: true,
      };
    case 'approved':
      return {
        label: '已批准 · 待执行',
        shortLabel: '已批准',
        detail: '人工已放行该票据，但操作尚未执行完成；等待申请方携带此审批票据调用执行。',
        badgeClass: 'bg-surface-subtle text-info border border-divider',
        dotClass: 'bg-info',
        isActionable: false,
      };
    case 'consumed':
      return {
        label: '已执行完成',
        shortLabel: '已执行',
        detail: '申请方已使用此批准票据完成操作执行；同一票据不会重复执行。',
        badgeClass: 'bg-surface-subtle text-success border border-divider',
        dotClass: 'bg-success',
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

  if (ticket.scopeKind === 'task') {
    const taskId = ticket.targetId ?? summaryTaskId;
    const task = taskId ? tasks.find((t) => t.id === taskId) : undefined;
    const project = task?.projectId ? projects.find((p) => p.id === task.projectId) : undefined;
    return {
      scopeLabel: '任务范围',
      targetLabel: task ? `${task.code} ${task.title}` : taskId || '未指定任务',
      targetSubLabel: project ? `项目：${project.name}` : taskId && !task ? '任务未找到或已移除' : undefined,
      linkedTaskId: task?.id ?? taskId,
      linkedProjectId: task?.projectId,
      isTaskless: false,
    };
  }

  if (ticket.scopeKind === 'project') {
    const projectId = ticket.targetId ?? summaryProjectId;
    const project = projectId ? projects.find((p) => p.id === projectId) : undefined;
    return {
      scopeLabel: '项目范围',
      targetLabel: project ? project.name : projectId || '未指定项目',
      targetSubLabel: project?.rootPath,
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
    (readSummaryString(ticket.paramsSummary, 'remoteUrl')
      ? redactSensitiveText(readSummaryString(ticket.paramsSummary, 'remoteUrl')!)
      : undefined) ||
    ticket.targetId;

  return {
    scopeLabel: 'Quest 项目/全局',
    targetLabel: linkedProject
      ? linkedProject.name
      : explicitTarget || 'Quest 工作区',
    targetSubLabel: linkedTask ? `关联任务：${linkedTask.code} ${linkedTask.title}` : undefined,
    linkedTaskId: linkedTask?.id ?? summaryTaskId,
    linkedProjectId: linkedProject?.id ?? summaryProjectId,
    isTaskless: !linkedTask && !summaryTaskId,
  };
}

export function doesApprovalMatchTask(ticket: OperationApprovalTicket, task: Task): boolean {
  if (ticket.scopeKind === 'task' && ticket.targetId === task.id) return true;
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
    approved: 1,
    failed: 2,
    rejected: 3,
    consumed: 4,
  };
  return [...tickets].sort((a, b) => {
    const rDiff = rank[a.status] - rank[b.status];
    if (rDiff !== 0) return rDiff;
    return b.createdAt - a.createdAt;
  });
}

export function isAlreadyResolvedApprovalError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error);
  return (
    raw.includes('approval_not_found_or_already_resolved') ||
    raw.includes('(404)') ||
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
      providerLabel: desktopAuth?.providerLabel || 'macOS 钥匙串（Keychain）与本机 Git 凭据助手',
      summary: available
        ? '当前桌面环境支持系统级凭据加密；私有仓库克隆将复用本机 Git 凭据助手或 SSH Agent，不在 Quest 中收集明文密码。'
        : '当前浏览器会话无法直接调用受保护系统认证弹窗；请先在本机完成 Git 凭据配置，Quest 不会降级为明文密码框。',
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
      providerLabel: desktopAuth?.providerLabel || 'Windows 凭据管理器 / Git Credential Manager',
      summary: available
        ? '当前桌面环境支持 Windows 系统凭据加密；私有仓库克隆将复用 Git Credential Manager 或 SSH Agent，不在 Quest 中收集明文密码。'
        : '当前浏览器会话无法直接调用受保护系统认证窗口；请先配置 Git Credential Manager 或 SSH 密钥，Quest 不会收集明文密码。',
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
      ? '当前桌面环境支持系统凭据服务；私有仓库克隆将复用本机 Git 凭据助手或 SSH Agent，不在 Quest 中收集明文密码。'
      : '当前环境未检测到可用的受保护系统凭据服务（常见于浏览器或无 Secret Service 的 Linux 会话）；请先配置本机 Git 凭据助手或 SSH Agent，Quest 不提供明文密码输入。',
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
