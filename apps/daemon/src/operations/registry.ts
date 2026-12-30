import { createHash, timingSafeEqual } from 'node:crypto';
import type {
  CallerIdentity,
  OperationApprovalTicket,
  OperationDecision,
  OperationDefinition,
  OperationId,
} from '@quest/protocol';

export const DEFAULT_AGENT_SESSION_OPERATIONS: readonly OperationId[] = [
  'task.read_context',
  'task.read_steps',
  'task.read_messages',
  'task.send_message',
];

export const OPERATION_DEFINITIONS: Record<OperationId, OperationDefinition> = {
  'project.list': {
    id: 'project.list',
    description: '列出 Quest 中已绑定的所有项目',
    scopeKind: 'quest',
    mutatesState: false,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'GET /api/projects | GET /api/snapshot | POST /api/operations/execute',
      agent: 'POST /api/operations/execute',
    },
  },
  'project.read': {
    id: 'project.read',
    description: '读取单个项目的名称、目录与 Git 状态',
    scopeKind: 'project',
    mutatesState: false,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'GET /api/projects/:projectId | POST /api/operations/execute',
      agent: 'POST /api/operations/execute',
    },
  },
  'project.bind': {
    id: 'project.bind',
    description: '绑定已有本地目录为项目（Agent 调用须经人类批准后方可执行）',
    scopeKind: 'quest',
    mutatesState: true,
    requiresIdempotency: true,
    agentPolicy: 'require_approval',
    entries: {
      human: 'POST /api/projects | POST /api/operations/execute',
      agent: 'POST /api/operations/execute (require_approval)',
    },
  },
  'project.clone': {
    id: 'project.clone',
    description: '通过本机 Git 认证克隆仓库并绑定为项目（Agent 调用须经人类批准后方可执行）',
    scopeKind: 'quest',
    mutatesState: true,
    requiresIdempotency: true,
    agentPolicy: 'require_approval',
    entries: {
      human: 'POST /api/projects/clone | POST /api/operations/execute',
      agent: 'POST /api/operations/execute (require_approval)',
    },
    sensitiveFields: ['password', 'token', 'secret', 'credential', 'auth'],
  },
  'project.rename': {
    id: 'project.rename',
    description: '重命名项目（不移动本地目录）',
    scopeKind: 'project',
    mutatesState: true,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'PATCH /api/projects/:projectId | POST /api/operations/execute',
      agent: 'POST /api/operations/execute',
    },
  },
  'project.update_merge_policy': {
    id: 'project.update_merge_policy',
    description: '更新项目级 GitHub 合入身份策略（仅人类会话可配置）',
    scopeKind: 'project',
    mutatesState: true,
    requiresIdempotency: false,
    humanOnly: true,
    agentPolicy: 'deny',
    entries: {
      human: 'PATCH /api/projects/:projectId/merge-policy | POST /api/operations/execute',
    },
  },
  'project.remove': {
    id: 'project.remove',
    description: '移除项目关联（保留本地文件与任务历史；Agent 调用须经人类批准）',
    scopeKind: 'project',
    mutatesState: true,
    requiresIdempotency: true,
    agentPolicy: 'require_approval',
    entries: {
      human: 'DELETE /api/projects/:projectId | POST /api/operations/execute',
      agent: 'POST /api/operations/execute (require_approval)',
    },
  },
  'task.list': {
    id: 'task.list',
    description: '列出当前授权范围内的 Task（支持按项目、状态、标签与关键字筛选）',
    scopeKind: 'quest',
    mutatesState: false,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'GET /api/tasks | GET /api/snapshot | POST /api/operations/execute',
      agent: 'POST /api/operations/execute',
    },
  },
  'task.read_context': {
    id: 'task.read_context',
    description: '读取单个 Task 的目标、成员、步骤、协作状态与产物摘要',
    scopeKind: 'task',
    mutatesState: false,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'GET /api/snapshot | POST /api/operations/execute',
      agent: 'MCP quest_get_task_context | GET /api/agent-tools/context | POST /api/operations/execute',
    },
  },
  'task.read_steps': {
    id: 'task.read_steps',
    description: '读取单个 Task 的步骤负责人与协作者',
    scopeKind: 'task',
    mutatesState: false,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'GET /api/snapshot | POST /api/operations/execute',
      agent: 'MCP quest_get_step_owners | GET /api/agent-tools/steps | POST /api/operations/execute',
    },
  },
  'task.read_messages': {
    id: 'task.read_messages',
    description: '按需读取单个 Task 频道内的历史消息',
    scopeKind: 'task',
    mutatesState: false,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'GET /api/snapshot',
      agent: 'MCP quest_read_messages | GET /api/agent-tools/messages',
    },
  },
  'task.send_message': {
    id: 'task.send_message',
    description: '向单个 Task 频道发送消息并按权限与协作策略投递',
    scopeKind: 'task',
    mutatesState: true,
    requiresIdempotency: true,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'POST /api/tasks/:taskId/messages',
      agent: 'MCP quest_send_message | POST /api/agent-tools/messages',
    },
  },
  'task.update_status': {
    id: 'task.update_status',
    description: '更新单个 Task 的流转状态（todo / in_progress / waiting_human / done）',
    scopeKind: 'task',
    mutatesState: true,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'PATCH /api/tasks/:taskId/status | POST /api/operations/execute',
      agent: 'MCP quest_update_task_status | POST /api/operations/execute',
    },
  },
  'task.update_steps': {
    id: 'task.update_steps',
    description: '更新单个 Task 的步骤列表、状态与成员分工',
    scopeKind: 'task',
    mutatesState: true,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'PATCH /api/tasks/:taskId/steps | POST /api/operations/execute',
      agent: 'POST /api/operations/execute',
    },
  },
  'task.assign_project': {
    id: 'task.assign_project',
    description: '设置或解除单个 Task 的所属项目',
    scopeKind: 'task',
    mutatesState: true,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'PATCH /api/tasks/:taskId/project | POST /api/operations/execute',
      agent: 'POST /api/operations/execute',
    },
  },
  'task.create': {
    id: 'task.create',
    description: '在 Quest 中创建新的 Task（Agent 调用须经人类批准后方可执行）',
    scopeKind: 'quest',
    mutatesState: true,
    requiresIdempotency: true,
    agentPolicy: 'require_approval',
    entries: {
      human: 'POST /api/tasks | POST /api/operations/execute',
      agent: 'POST /api/operations/execute (require_approval)',
    },
  },
  'task.resolve_approval': {
    id: 'task.resolve_approval',
    description: '批准或拒绝待人类确认的审批项（严格仅限人类执行）',
    scopeKind: 'task',
    mutatesState: true,
    requiresIdempotency: true,
    humanOnly: true,
    agentPolicy: 'deny',
    entries: {
      human: 'POST /api/tasks/:taskId/approvals/:messageId',
    },
  },
  'worktree.read': {
    id: 'worktree.read',
    description: '读取单个 Task 的 Worktree 状态、运行目录与未提交改动摘要',
    scopeKind: 'task',
    mutatesState: false,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'GET /api/tasks/:taskId/worktree | GET /api/snapshot | POST /api/operations/execute',
      agent: 'POST /api/operations/execute',
    },
  },
  'worktree.create': {
    id: 'worktree.create',
    description: '为单个 Task 创建独立 Git Worktree（Agent 调用须经人类批准，且不覆盖源目录或执行未审批脚本）',
    scopeKind: 'task',
    mutatesState: true,
    requiresIdempotency: true,
    agentPolicy: 'require_approval',
    entries: {
      human: 'POST /api/tasks/:taskId/worktree | POST /api/operations/execute',
      agent: 'POST /api/operations/execute (require_approval)',
    },
  },
  'worktree.archive': {
    id: 'worktree.archive',
    description: '归档并清理单个 Task 的 Git Worktree（Agent 调用须经人类批准，且拒绝删除未提交文件）',
    scopeKind: 'task',
    mutatesState: true,
    requiresIdempotency: true,
    agentPolicy: 'require_approval',
    entries: {
      human: 'DELETE /api/tasks/:taskId/worktree | POST /api/operations/execute',
      agent: 'POST /api/operations/execute (require_approval)',
    },
  },
  'agent.list_availability': {
    id: 'agent.list_availability',
    description: '查询本机 BaseAgent（Codex、Antigravity、Pi）的可用性状态',
    scopeKind: 'quest',
    mutatesState: false,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'GET /api/agents/availability | POST /api/operations/execute',
      agent: 'POST /api/operations/execute',
    },
  },
  'agent.recheck_availability': {
    id: 'agent.recheck_availability',
    description: '重新检测本机 BaseAgent 可用性并同步状态',
    scopeKind: 'quest',
    mutatesState: false,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'POST /api/agents/availability/recheck | POST /api/operations/execute',
      agent: 'POST /api/operations/execute',
    },
  },
  'profile.list': {
    id: 'profile.list',
    description: '列出所有 AgentProfile 稳定身份及当前默认 BaseAgent（不含敏感信息）',
    scopeKind: 'quest',
    mutatesState: false,
    requiresIdempotency: false,
    agentPolicy: 'allow_if_granted',
    entries: {
      human: 'POST /api/operations/execute | GET /api/snapshot',
      agent: 'POST /api/operations/execute',
    },
  },
  'profile.create': {
    id: 'profile.create',
    description: '创建新的 AgentProfile 稳定身份并绑定受信 BaseAgent（严格仅限人类执行）',
    scopeKind: 'quest',
    mutatesState: true,
    requiresIdempotency: true,
    humanOnly: true,
    agentPolicy: 'deny',
    entries: {
      human: 'POST /api/operations/execute',
    },
  },
  'profile.update': {
    id: 'profile.update',
    description: '修改 AgentProfile 显示名或默认 BaseAgent（带版本并发控制，严格仅限人类执行）',
    scopeKind: 'quest',
    mutatesState: true,
    requiresIdempotency: true,
    humanOnly: true,
    agentPolicy: 'deny',
    entries: {
      human: 'POST /api/operations/execute',
    },
  },
  'maintenance.cleanup_legacy_demo': {
    id: 'maintenance.cleanup_legacy_demo',
    description: '安全清理可明确识别的旧版演示任务与未被引用的 Demo Bot（严格仅限人类执行）',
    scopeKind: 'quest',
    mutatesState: true,
    requiresIdempotency: false,
    humanOnly: true,
    agentPolicy: 'deny',
    entries: {
      human: 'POST /api/maintenance/legacy-demo/cleanup | POST /api/operations/execute',
    },
  },
  'provider.gitlab.save_config': {
    id: 'provider.gitlab.save_config',
    description: '保存本地 GitLab 集成配置与凭据（人类独占且需隔离管理边界）',
    scopeKind: 'quest',
    mutatesState: true,
    requiresIdempotency: false,
    humanOnly: true,
    requiresIsolatedManagementBoundary: true,
    agentPolicy: 'deny',
    entries: {
      human: 'PUT /api/providers/gitlab/config',
    },
    sensitiveFields: ['personalPat', 'roleBotTokens', 'token', 'password', 'secret'],
  },
  'auth.manage_grants': {
    id: 'auth.manage_grants',
    description: '签发、查询与撤销 Agent 作用域授权（人类独占且需隔离管理边界）',
    scopeKind: 'quest',
    mutatesState: true,
    requiresIdempotency: false,
    humanOnly: true,
    requiresIsolatedManagementBoundary: true,
    agentPolicy: 'deny',
    entries: {
      human: 'GET|POST /api/auth/grants, DELETE /api/auth/grants/:grantId',
    },
    sensitiveFields: ['token', 'code', 'bootstrapCode', 'secret'],
  },
};

export function listOperationDefinitions(): OperationDefinition[] {
  return Object.values(OPERATION_DEFINITIONS);
}

export function getOperationDefinition(operationId: string): OperationDefinition | undefined {
  return (OPERATION_DEFINITIONS as Record<string, OperationDefinition | undefined>)[operationId];
}

export function hashSecret(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function verifySecretHash(raw: string, expectedHex: string): boolean {
  if (!raw || !expectedHex) return false;
  const actualBuf = Buffer.from(hashSecret(raw), 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] !== undefined) {
      sorted[key] = canonicalizeValue(obj[key]);
    }
  }
  return sorted;
}

export function canonicalizeForHash(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

export function computeOperationFingerprint(input: {
  actorId: string;
  operationId: OperationId;
  targetId?: string;
  params?: Record<string, unknown>;
}): string {
  return createHash('sha256')
    .update(
      canonicalizeForHash({
        actorId: input.actorId,
        operationId: input.operationId,
        targetId: input.targetId ?? null,
        params: input.params ?? {},
      }),
      'utf8',
    )
    .digest('hex');
}

const DEFAULT_SENSITIVE_KEY_PATTERN =
  /(token|pat(?!h)|secret|password|passwd|authorization|apikey|api_key|credential|private[_-]?key|bootstrap[_-]?code|cookie|session[_-]?key)/i;

function scrubSecretStrings(input: string, secrets: string[]): string {
  let out = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED]',
  );
  out = out.replace(/(https?:\/\/|ssh:\/\/)[^@\s/]+@/gi, '$1[REDACTED]@');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\b(?:glpat|ghp|gho|ghs|sk)-[A-Za-z0-9_-]{6,}\b/gi, '[REDACTED]');
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9_]{8,}\b/g, '[REDACTED]');
  out = out.replace(/\b(?:qboot|qhs|qag|github_pat)_[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]');
  return out;
}

export function redactSensitiveText(input: string, secrets: string[] = []): string {
  return scrubSecretStrings(input, secrets);
}

export function sanitizeApprovalNote(
  note: string | undefined,
  secrets: string[] = [],
): string | undefined {
  if (typeof note !== 'string') return undefined;
  const trimmed = note.trim();
  if (!trimmed) return undefined;
  return scrubSecretStrings(trimmed, secrets);
}

export function sanitizeOperationApprovalTicket(
  ticket: OperationApprovalTicket,
  secrets: string[] = [],
): OperationApprovalTicket {
  const def = getOperationDefinition(ticket.operationId);
  const safeNote = sanitizeApprovalNote(ticket.note, secrets);
  const safeParamsSummary = ticket.paramsSummary
    ? redactParamsForAudit(ticket.paramsSummary, def?.sensitiveFields ?? [], secrets)
    : undefined;
  return {
    ...ticket,
    requesterId: scrubSecretStrings(ticket.requesterId, secrets),
    requesterName: scrubSecretStrings(ticket.requesterName, secrets),
    ...(safeParamsSummary ? { paramsSummary: safeParamsSummary } : {}),
    ...(safeNote !== undefined ? { note: safeNote } : {}),
  };
}

function redactRecursive(
  value: unknown,
  extraSensitiveKeys: Set<string>,
  secrets: string[],
  depth: number,
): unknown {
  if (depth > 6) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const scrubbed = scrubSecretStrings(value, secrets);
    return scrubbed.length > 240 ? `${scrubbed.slice(0, 240)}…` : scrubbed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 30).map((item) => redactRecursive(item, extraSensitiveKeys, secrets, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (val === undefined) continue;
      if (
        extraSensitiveKeys.has(key.toLowerCase()) ||
        DEFAULT_SENSITIVE_KEY_PATTERN.test(key)
      ) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactRecursive(val, extraSensitiveKeys, secrets, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function redactParamsForAudit(
  params: Record<string, unknown> | undefined,
  extraSensitiveFields: string[] = [],
  secrets: string[] = [],
): Record<string, unknown> | undefined {
  if (!params) return undefined;
  const extra = new Set(extraSensitiveFields.map((k) => k.toLowerCase()));
  return redactRecursive(params, extra, secrets, 0) as Record<string, unknown>;
}

export function validateGrantableOperations(operations: OperationId[]): {
  ok: true;
  normalized: OperationId[];
} | {
  ok: false;
  error: string;
} {
  if (!Array.isArray(operations) || operations.length === 0) {
    return { ok: false, error: 'allowedOperations must be a non-empty array' };
  }
  const normalized: OperationId[] = [];
  for (const opId of operations) {
    const def = getOperationDefinition(opId);
    if (!def) {
      return { ok: false, error: `unknown_operation: ${String(opId)}` };
    }
    if (def.humanOnly || def.requiresIsolatedManagementBoundary || def.agentPolicy === 'deny') {
      return {
        ok: false,
        error: `operation_not_grantable_to_agent: ${def.id} 属于人类独占或需隔离边界的管理能力，禁止授予 Agent`,
      };
    }
    if (!normalized.includes(def.id)) {
      normalized.push(def.id);
    }
  }
  return { ok: true, normalized };
}

export interface PolicyEvaluationResult {
  decision: OperationDecision;
  reasonCode?: string;
}

export function isAssistantDispatchCaller(caller: CallerIdentity): boolean {
  return caller.kind === 'agent_session' && caller.entry === 'system' && caller.principalId.startsWith('assistant:');
}

export function evaluateOperationPolicy(opts: {
  caller: CallerIdentity;
  definition: OperationDefinition;
  targetId?: string;
  targetProjectId?: string;
  requestedProjectId?: string;
}): PolicyEvaluationResult {
  const { caller, definition, targetId, targetProjectId, requestedProjectId } = opts;

  // 1. Human-only & management boundary checks (never overridable by grants or client flags)
  if (definition.humanOnly && caller.kind !== 'human') {
    return { decision: 'deny', reasonCode: 'human_only_operation' };
  }

  if (definition.requiresIsolatedManagementBoundary && caller.kind !== 'human') {
    return { decision: 'deny', reasonCode: 'management_requires_isolated_boundary' };
  }

  // 2. Scope & target checks
  if (isAssistantDispatchCaller(caller)) {
    if (definition.id !== 'task.create' || caller.scope.kind !== 'project' || !targetId ||
        targetId !== caller.scope.projectId || requestedProjectId !== targetId) {
      return { decision: 'deny', reasonCode: 'assistant_dispatch_scope_denied' };
    }
  } else if (definition.id === 'task.list') {
    if (caller.kind !== 'human') {
      if (caller.scope.kind === 'task') {
        if (targetId && targetId !== caller.scope.taskId) {
          return { decision: 'deny', reasonCode: 'cross_task_scope_denied' };
        }
        if (requestedProjectId && (!targetProjectId || caller.scope.taskId && requestedProjectId !== targetProjectId)) {
          return { decision: 'deny', reasonCode: 'cross_project_scope_denied' };
        }
      } else if (caller.scope.kind === 'project') {
        if (requestedProjectId && requestedProjectId !== caller.scope.projectId) {
          return { decision: 'deny', reasonCode: 'cross_project_scope_denied' };
        }
      }
    }
  } else if (definition.scopeKind === 'quest') {
    if (caller.scope.kind !== 'quest') {
      return { decision: 'deny', reasonCode: 'scope_denied_quest_required' };
    }
  } else if (definition.scopeKind === 'project') {
    if (!targetId?.trim()) {
      return { decision: 'deny', reasonCode: 'target_project_required' };
    }
    if (caller.scope.kind === 'project' && caller.scope.projectId !== targetId) {
      return { decision: 'deny', reasonCode: 'cross_project_scope_denied' };
    }
    if (caller.scope.kind === 'task') {
      return { decision: 'deny', reasonCode: 'scope_denied_project_required' };
    }
  } else if (definition.scopeKind === 'task') {
    if (!targetId?.trim()) {
      return { decision: 'deny', reasonCode: 'target_task_required' };
    }
    if (caller.scope.kind === 'task' && caller.scope.taskId !== targetId) {
      return { decision: 'deny', reasonCode: 'cross_task_scope_denied' };
    }
    if (caller.scope.kind === 'project') {
      if (!targetProjectId || caller.scope.projectId !== targetProjectId) {
        return { decision: 'deny', reasonCode: 'cross_project_scope_denied' };
      }
    }
    // B2: For task.assign_project, enforce least-privilege authorization on the destination projectId
    // BEFORE the handler runs so scoped agents cannot reassign tasks to unauthorized projects
    // or probe the existence of other projects.
    if (definition.id === 'task.assign_project' && caller.kind !== 'human' && requestedProjectId) {
      if (caller.scope.kind === 'task') {
        return { decision: 'deny', reasonCode: 'scope_denied_project_required' };
      }
      if (caller.scope.kind === 'project' && caller.scope.projectId !== requestedProjectId) {
        return { decision: 'deny', reasonCode: 'cross_project_scope_denied' };
      }
    }
  }

  // 3. Trusted human caller
  if (caller.kind === 'human') {
    return { decision: 'allow' };
  }

  // 4. Agent caller: explicit operation grant is mandatory (tool visibility does NOT expand permissions)
  const granted = caller.allowedOperations ?? [];
  if (!granted.includes(definition.id)) {
    return { decision: 'deny', reasonCode: 'operation_not_granted' };
  }

  // 5. Same-OS-user unisolated processes cannot access management capabilities
  if (
    caller.isolationBoundary === 'same_os_user_unisolated' &&
    definition.requiresIsolatedManagementBoundary
  ) {
    return { decision: 'deny', reasonCode: 'unisolated_process_management_denied' };
  }

  if (definition.agentPolicy === 'deny') {
    return { decision: 'deny', reasonCode: 'agent_operation_denied' };
  }

  if (definition.agentPolicy === 'require_approval') {
    return { decision: 'require_approval', reasonCode: 'human_approval_required' };
  }

  return { decision: 'allow' };
}
