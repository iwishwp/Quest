import type { ChangeRequest, StoredChange } from './change-flow/contracts.js';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentAvailability,
  AgentGroup,
  AgentOperationGrantView,
  AgentProfile,
  AgentProfileRuntimeKind,
  AgentRole,
  AgentSession,
  ApprovalRequest,
  AssistantConfig,
  AssistantConversation,
  AssistantDispatch,
  AssistantRuntimeCapability,
  AssistantReport,
  AssistantState,
  CallerKind,
  ChannelBridgeInfo,
  ChannelMessage,
  ChannelMessageDelivery,
  GitLabProviderConfigView,
  IsolationBoundary,
  LegacyDemoCleanupResult,
  LegacyDemoDataSummary,
  LegacyDemoTaskItem,
  OperationApprovalStatus,
  OperationApprovalTicket,
  OperationAuditRecord,
  OperationId,
  OperationScopeKind,
  Project,
  QuestEvent,
  QuestEventPayload,
  Snapshot,
  Task,
  TaskCollaborationConfig,
  TaskLink,
  TaskLinkRelation,
  TaskParticipant,
  TaskStatus,
} from '@quest/protocol';
import {
  hashSecret,
  sanitizeApprovalNote,
  sanitizeOperationApprovalTicket,
  verifySecretHash,
} from './operations/registry.js';
import { getAssistantRuntimeCapabilities } from './assistant/runtime-policy.js';

export const DEFAULT_MAX_AUTO_HANDOFFS = 5;

export function normalizeTaskCollaboration(
  raw?: Partial<TaskCollaborationConfig>,
): TaskCollaborationConfig {
  const maxRaw = typeof raw?.maxAutoHandoffs === 'number' ? Math.trunc(raw.maxAutoHandoffs) : DEFAULT_MAX_AUTO_HANDOFFS;
  const maxAutoHandoffs = Number.isFinite(maxRaw) && maxRaw >= 1 ? Math.min(maxRaw, 100) : DEFAULT_MAX_AUTO_HANDOFFS;
  const countRaw = typeof raw?.autoHandoffCount === 'number' ? Math.trunc(raw.autoHandoffCount) : 0;
  const autoHandoffCount = Number.isFinite(countRaw) && countRaw >= 0 ? countRaw : 0;
  const paused = Boolean(raw?.paused);
  const pauseReason = raw?.pauseReason?.trim() || undefined;
  const pauseSource: 'user' | 'quota' | undefined = paused
    ? raw?.pauseSource === 'user' || raw?.pauseSource === 'quota'
      ? raw.pauseSource
      : autoHandoffCount >= maxAutoHandoffs || pauseReason?.includes('上限')
        ? 'quota'
        : 'user'
    : undefined;
  return {
    autoHandoffEnabled: Boolean(raw?.autoHandoffEnabled),
    maxAutoHandoffs,
    autoHandoffCount,
    paused,
    ...(pauseSource ? { pauseSource } : {}),
    ...(pauseReason ? { pauseReason } : {}),
  };
}

export interface StoreOptions {
  dbPath: string;
  /** Test-only: seed legacy demo tasks & role-demo-bot for migration/compatibility tests. Never enable in production. */
  seedDemo?: boolean;
  pairingToken?: string;
  /** Optional clock provider for deterministic expiration & event timestamp tests. */
  now?: () => number;
}

export const OPERATION_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export type OperationApprovalClaimResult =
  | { ok: true; ticket: OperationApprovalTicket }
  | {
      ok: false;
      reason:
        | 'not_found'
        | 'expired'
        | 'revoked'
        | 'already_consumed'
        | 'rejected'
        | 'failed'
        | 'interrupted'
        | 'pending';
      ticket?: OperationApprovalTicket;
      newlyExpired?: boolean;
    };

export type OperationApprovalRevokeResult =
  | { ok: true; ticket: OperationApprovalTicket }
  | {
      ok: false;
      reason: 'not_found' | 'expired' | 'already_revoked' | 'already_executing' | 'not_revocable';
      ticket?: OperationApprovalTicket;
      newlyExpired?: boolean;
    };

const LEGACY_DEMO_LINK_ID = 'link-101-102';
const LEGACY_DEMO_ROLE_ID = 'role-demo-bot';

const LEGACY_PARTICIPANT_NAME_ALIASES: Record<string, string> = {
  'Quest Coder (agy)': 'Antigravity',
  'Quest Coder': 'Antigravity',
  'Quest Reviewer (pi)': 'Pi',
  'Quest Reviewer': 'Pi',
  'Demo Bot (本地模拟)': 'Demo Bot',
};

const LEGACY_PROTOCOL_BADGE_ALIASES = new Set([
  'agy · acp',
  'pi · rpc',
  'acp',
  'pi-rpc',
  'codex',
  'mock',
]);

interface LegacyDemoFixtures {
  tasks: Task[];
  links: TaskLink[];
  sessions: AgentSession[];
  messages: ChannelMessage[];
}

function buildLegacyDemoSeedFixtures(now: number, cwd: string): LegacyDemoFixtures {
  const t101: Task = {
    id: 'task-101',
    code: '#101',
    tags: ['需求'],
    title: '确定报表导出功能完整 Spec 与交互 Demo',
    description:
      '与团队成员和产品 AI 一起明确报表导出的边界条件（CSV/XLSX 格式、超 10 万行流式分片、时间戳文件名与进度条 Demo），确认后派生下游开发任务。',
    status: 'done',
    cwd,
    participants: [
      { type: 'human', id: 'human-a', name: '你 (发起人)' },
      { type: 'human', id: 'human-b', name: '人B (评审)' },
      { type: 'agent_role', id: 'role-demo-bot', name: '产品 AI', badge: 'spec' },
    ],
    steps: [
      { id: 's1', title: 'AI 补全需求方案与交互 Demo', status: 'done', updatedAt: now - 600_000 },
      { id: 's2', title: '团队评审并收敛边界条件', status: 'done', updatedAt: now - 480_000 },
      { id: 's3', title: '锁定意图并派生下游开发任务 #102', status: 'done', updatedAt: now - 400_000 },
    ],
    artifacts: [
      {
        id: 'art-101-spec',
        taskId: 'task-101',
        kind: 'markdown',
        label: 'GLOSSARY.md',
        path: 'GLOSSARY.md',
        createdAt: now - 450_000,
      },
    ],
    createdAt: now - 700_000,
    updatedAt: now - 400_000,
  };

  const t102: Task = {
    id: 'task-102',
    code: '#102',
    tags: ['开发', '多模型'],
    title: '报表导出功能全流程开发与跨模型 Review',
    description:
      '基于上游 #101 锁定的 Spec 与 Demo，由多厂家模型完成架构互审、编码、测试与 MR !52 Review，最终由你审阅工作总结并决定合入。',
    status: 'waiting_human',
    cwd,
    participants: [
      { type: 'human', id: 'human-a', name: '你 (验收)' },
      { type: 'agent_role', id: 'role-agy-coder', name: 'Antigravity' },
      { type: 'agent_role', id: 'role-pi-reviewer', name: 'Pi' },
    ],
    workItem: {
      providerId: 'gitlab',
      kind: 'mr',
      externalId: '52',
      number: '!52',
      title: '报表异步流式导出实现',
    },
    steps: [
      { id: 's1', title: '多厂家模型架构互审（达成共识）', status: 'done', updatedAt: now - 300_000 },
      { id: 's2', title: 'Antigravity 完成开发并跑通 24 单测', status: 'done', updatedAt: now - 180_000 },
      { id: 's3', title: 'Pi 完成 Code Review', status: 'done', updatedAt: now - 90_000 },
      { id: 's4', title: '等待你审阅总结并用个人 PAT 合入 MR !52', status: 'blocked', updatedAt: now - 30_000 },
    ],
    artifacts: [
      {
        id: 'art-102-glossary',
        taskId: 'task-102',
        kind: 'markdown',
        label: 'GLOSSARY.md (继承)',
        path: 'GLOSSARY.md',
        createdAt: now - 390_000,
      },
      {
        id: 'art-102-adr',
        taskId: 'task-102',
        kind: 'markdown',
        label: 'ADR 0003',
        path: 'docs/adr/0003-structured-bot-runtime-over-terminal-pty.md',
        createdAt: now - 120_000,
      },
    ],
    createdAt: now - 390_000,
    updatedAt: now - 30_000,
  };

  const t118: Task = {
    id: 'task-118',
    code: '#118',
    tags: ['开发'],
    title: '实现 ACP 会话断线恢复与 session ID 持久化',
    description: '通过 agy acp --stdio 保持结构化会话流，并在 Daemon 重启后使用 externalSessionId 自动恢复上下文。',
    status: 'in_progress',
    cwd,
    participants: [
      { type: 'human', id: 'human-a', name: '你' },
      { type: 'agent_role', id: 'role-agy-coder', name: 'Antigravity' },
    ],
    steps: [
      { id: 's1', title: '实现 ACP JSON-RPC 2.0 握手', status: 'done', updatedAt: now - 200_000 },
      { id: 's2', title: '接入 session/update 流式增量输出', status: 'in_progress', updatedAt: now - 40_000 },
      { id: 's3', title: '补充端到端单测验证', status: 'pending', updatedAt: now - 40_000 },
    ],
    artifacts: [],
    createdAt: now - 240_000,
    updatedAt: now - 40_000,
  };

  const t131: Task = {
    id: 'task-131',
    code: '#131',
    tags: ['需求', 'ToolView'],
    title: 'Declarative ToolView 版本回滚与 GitLab 工作台方案',
    description: '明确 GitLab 收件箱作为首个持久化生成式 UI 的组件目录、自定义迭代交互与 schemaHash 迁移提示。',
    status: 'todo',
    cwd,
    participants: [
      { type: 'human', id: 'human-a', name: '你' },
      { type: 'agent_role', id: 'role-demo-bot', name: 'Demo Bot' },
    ],
    steps: [
      { id: 's1', title: '定义 View Registry 数据结构', status: 'pending', updatedAt: now },
      { id: 's2', title: '确认 Declarative 组件目录', status: 'pending', updatedAt: now },
    ],
    artifacts: [],
    createdAt: now - 120_000,
    updatedAt: now - 120_000,
  };

  const link: TaskLink = {
    id: LEGACY_DEMO_LINK_ID,
    fromTaskId: 'task-101',
    toTaskId: 'task-102',
    relation: 'spawns',
    createdAt: now - 390_000,
  };

  const s1: AgentSession = {
    id: 'sess-102-coder',
    taskId: 'task-102',
    roleId: 'role-agy-coder',
    roleName: 'Antigravity',
    runtimeKind: 'acp',
    status: 'blocked',
    statusDetail: '等待个人账号确认合并 MR !52',
    updatedAt: now - 30_000,
  };
  const s2: AgentSession = {
    id: 'sess-118-coder',
    taskId: 'task-118',
    roleId: 'role-agy-coder',
    roleName: 'Antigravity',
    runtimeKind: 'acp',
    status: 'idle',
    updatedAt: now - 40_000,
  };

  const messages: ChannelMessage[] = [
    {
      id: 'msg-101-1',
      taskId: 'task-101',
      channelId: 'ch-task-101',
      authorId: 'role-demo-bot',
      authorName: '产品 AI',
      authorRole: 'spec',
      kind: 'agent',
      content:
        '已根据讨论整理出报表导出功能完整 Spec（CSV/XLSX 异步流式导出、峰值内存 ≤ 64MB、文件名带时间戳），团队确认无异议后即可派生下游开发任务。',
      createdAt: now - 450_000,
    },
    {
      id: 'msg-102-1',
      taskId: 'task-102',
      channelId: 'ch-task-102',
      authorId: 'system',
      authorName: '跨模型架构互审',
      kind: 'consensus',
      content: '2/2 模型在 2 轮互审后达成架构共识，可进入开发实现。',
      consensus: {
        id: 'cons-demo-102',
        topic: '报表异步流式导出架构与背压控制',
        status: 'reached',
        participants: [
          { roleId: 'role-agy-coder', roleName: 'Antigravity', modelVendor: 'Google' },
          { roleId: 'role-pi-reviewer', roleName: 'Pi', modelVendor: 'Pi' },
        ],
        rounds: [
          {
            round: 1,
            roleId: 'role-agy-coder',
            roleName: 'Antigravity',
            modelVendor: 'Google',
            verdict: 'approve',
            summary: '提议采用分片队列 + 临时文件流式导出，支持 CSV/XLSX。',
            createdAt: now - 220_000,
          },
          {
            round: 1,
            roleId: 'role-pi-reviewer',
            roleName: 'Pi',
            modelVendor: 'Pi',
            verdict: 'revise',
            summary: '指出大文件导出可能 OOM，建议改为背压流式写入并限制峰值内存 ≤ 64MB。',
            createdAt: now - 205_000,
          },
          {
            round: 2,
            roleId: 'role-agy-coder',
            roleName: 'Antigravity',
            modelVendor: 'Google',
            verdict: 'approve',
            summary: '已采纳背压流式写入方案，并在文件名加入时间戳。',
            createdAt: now - 190_000,
          },
          {
            round: 2,
            roleId: 'role-pi-reviewer',
            roleName: 'Pi',
            modelVendor: 'Pi',
            verdict: 'approve',
            summary: '方案风险已闭环，同意进入开发实现（APPROVE）。',
            createdAt: now - 180_000,
          },
        ],
        conclusion: '2/2 模型在 2 轮互审后达成架构共识：采用背压流式写入（峰值内存 ≤ 64MB）并附带时间戳文件名。',
        createdAt: now - 180_000,
      },
      createdAt: now - 180_000,
    },
    {
      id: 'msg-102-2',
      taskId: 'task-102',
      channelId: 'ch-task-102',
      authorId: 'role-agy-coder',
      authorName: 'Antigravity',
      kind: 'agent',
      content:
        'AI 交付工作总结：\n1. 需求核对：100% 覆盖上游 #101 锁定的 Spec 清单；\n2. 架构要点：采纳跨模型审稿意见，改用背压流式写入控制峰值内存；\n3. 质量背书：24 项自动化测试全部通过，Pi 已审核 MR !52 且零阻塞项。',
      createdAt: now - 90_000,
    },
    {
      id: 'msg-102-3',
      taskId: 'task-102',
      channelId: 'ch-task-102',
      authorId: 'role-agy-coder',
      authorName: 'Antigravity',
      kind: 'approval',
      content: 'MR !52 已通过审核与流水线检查，等待你使用个人账号确认合并。',
      approval: {
        id: 'appr-mr-52',
        title: '等待你的个人账号确认合并 MR !52',
        description: '点击确认后将使用你的个人 GitLab PAT 执行 Approve 并合并到 main。',
        trustTier: 'external',
        status: 'pending',
      },
      createdAt: now - 30_000,
    },
  ];

  return {
    tasks: [t101, t102, t118, t131],
    links: [link],
    sessions: [s1, s2],
    messages,
  };
}

function normalizeParticipantForSeedCheck(p: TaskParticipant): Record<string, unknown> {
  const name = p.type === 'agent_role' ? (LEGACY_PARTICIPANT_NAME_ALIASES[p.name] ?? p.name) : p.name;
  const rawBadge = p.badge?.trim();
  const badge =
    rawBadge && !(p.type === 'agent_role' && LEGACY_PROTOCOL_BADGE_ALIASES.has(rawBadge.toLowerCase()))
      ? rawBadge
      : undefined;
  return {
    type: p.type,
    id: p.id,
    name,
    ...(badge ? { badge } : {}),
    ...(p.responsibility ? { responsibility: p.responsibility } : {}),
  };
}

function normalizeStepsForSeedCheck(steps: Task['steps']): Array<Record<string, unknown>> {
  return steps.map((s) => ({
    id: s.id,
    title: s.title,
    status: s.status,
    ...(s.ownerRoleId ? { ownerRoleId: s.ownerRoleId } : {}),
    ...(s.collaboratorRoleIds && s.collaboratorRoleIds.length > 0
      ? { collaboratorRoleIds: s.collaboratorRoleIds }
      : {}),
  }));
}

function normalizeArtifactsForSeedCheck(artifacts: Task['artifacts']): Array<Record<string, unknown>> {
  return artifacts.map((a) => ({
    id: a.id,
    taskId: a.taskId,
    kind: a.kind,
    label: a.label,
    ...(a.path ? { path: a.path } : {}),
    ...(a.url ? { url: a.url } : {}),
    ...(a.toolViewKey ? { toolViewKey: a.toolViewKey } : {}),
    ...(a.payload !== undefined ? { payload: a.payload } : {}),
  }));
}

function normalizeSessionForSeedCheck(s: AgentSession): Record<string, unknown> {
  return {
    id: s.id,
    taskId: s.taskId,
    roleId: s.roleId,
    runtimeKind: s.runtimeKind,
    status: s.status,
    ...(s.statusDetail ? { statusDetail: s.statusDetail } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.reasoningEffort ? { reasoningEffort: s.reasoningEffort } : {}),
    ...(s.responsibility ? { responsibility: s.responsibility } : {}),
    ...(s.externalSessionId ? { externalSessionId: s.externalSessionId } : {}),
    ...(s.activeTurnId ? { activeTurnId: s.activeTurnId } : {}),
    ...(s.recoveryError ? { recoveryError: s.recoveryError } : {}),
  };
}

function normalizeMessageForSeedCheck(m: ChannelMessage): Record<string, unknown> {
  return {
    id: m.id,
    taskId: m.taskId,
    channelId: m.channelId,
    authorId: m.authorId,
    authorName: LEGACY_PARTICIPANT_NAME_ALIASES[m.authorName] ?? m.authorName,
    ...(m.authorRole ? { authorRole: m.authorRole } : {}),
    kind: m.kind,
    content: m.content,
    ...(m.targetRoleIds && m.targetRoleIds.length > 0 ? { targetRoleIds: m.targetRoleIds } : {}),
    ...(m.quotes && m.quotes.length > 0 ? { quotes: m.quotes } : {}),
    ...(m.deliveries && m.deliveries.length > 0 ? { deliveries: m.deliveries } : {}),
    ...(m.approval
      ? {
          approval: {
            id: m.approval.id,
            title: m.approval.title,
            description: m.approval.description,
            trustTier: m.approval.trustTier,
            status: m.approval.status,
            ...(m.approval.note ? { note: m.approval.note } : {}),
          },
        }
      : {}),
    ...(m.consensus
      ? {
          consensus: {
            id: m.consensus.id,
            topic: m.consensus.topic,
            status: m.consensus.status,
            conclusion: m.consensus.conclusion,
            roundsCount: m.consensus.rounds.length,
          },
        }
      : {}),
  };
}

export interface StoredHumanSession {
  id: string;
  label: string;
  createdAt: number;
  revokedAt?: number;
}

export interface StoredAgentGrant extends AgentOperationGrantView {
  tokenHash: string;
}

const DAEMON_VERSION = '0.2.0';
const MAX_RETAINED_EVENTS = 2000;
const CURRENT_SCHEMA_VERSION = 2;

export interface TrustedBaseAgentTemplate {
  runtimeKind: AgentProfileRuntimeKind;
  command: string;
  args: string[];
  modelVendor: string;
}

export const TRUSTED_BASE_AGENT_TEMPLATES: Record<AgentProfileRuntimeKind, TrustedBaseAgentTemplate> = {
  codex: {
    runtimeKind: 'codex',
    command: 'codex',
    args: ['app-server'],
    modelVendor: 'OpenAI',
  },
  acp: {
    runtimeKind: 'acp',
    command: 'agy',
    args: ['acp', '--stdio'],
    modelVendor: 'Google',
  },
  'pi-rpc': {
    runtimeKind: 'pi-rpc',
    command: 'pi',
    args: ['--mode', 'rpc'],
    modelVendor: 'Pi',
  },
};

export function isAgentProfileRuntimeKind(value: unknown): value is AgentProfileRuntimeKind {
  return value === 'codex' || value === 'acp' || value === 'pi-rpc';
}

export function buildTrustedRoleFromProfile(
  profile: AgentProfile,
  existingRole?: AgentRole,
): AgentRole {
  const tpl = TRUSTED_BASE_AGENT_TEMPLATES[profile.runtimeKind];
  return {
    id: profile.id,
    name: profile.name,
    runtimeKind: profile.runtimeKind,
    command: tpl.command,
    args: [...tpl.args],
    modelVendor: tpl.modelVendor,
    ...(existingRole?.systemPrompt ? { systemPrompt: existingRole.systemPrompt } : {}),
    ...(existingRole?.providerBot ? { providerBot: existingRole.providerBot } : {}),
  };
}

export class QuestStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private explicitPairingTokenHash: string | null = null;
  private explicitPairingTokenRaw: string | null = null;

  constructor(opts: StoreOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.dbPath = opts.dbPath;
    if (opts.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(opts.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(opts.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.initSchema();
    this.ensureDefaults(opts.seedDemo ?? false, opts.pairingToken);
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS roles (
        id TEXT PRIMARY KEY,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        runtime_kind TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_groups (
        id TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_links (
        id TEXT PRIMARY KEY,
        from_task_id TEXT NOT NULL,
        to_task_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS idempotency (
        client_msg_id TEXT PRIMARY KEY,
        response_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        request_fingerprint TEXT
      );
      CREATE TABLE IF NOT EXISTS message_deliveries (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        status TEXT NOT NULL,
        seq_order INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS human_sessions (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS operation_grants (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        scope_kind TEXT NOT NULL,
        project_id TEXT,
        task_id TEXT,
        allowed_operations_json TEXT NOT NULL,
        isolation_boundary TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS operation_approvals (
        id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        requester_kind TEXT NOT NULL,
        requester_id TEXT NOT NULL,
        requester_name TEXT NOT NULL,
        scope_kind TEXT NOT NULL,
        target_id TEXT,
        params_fingerprint TEXT NOT NULL,
        params_summary_json TEXT,
        binding_json TEXT,
        scoped_idempotency_key TEXT,
        executor_pid INTEGER,
        executor_instance_id TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        resolved_by TEXT,
        expires_at INTEGER,
        revoked_at INTEGER,
        revoked_by TEXT,
        expired_at INTEGER,
        note TEXT
      );
      CREATE TABLE IF NOT EXISTS operation_audit_log (
        id TEXT PRIMARY KEY,
        ts INTEGER NOT NULL,
        operation_id TEXT NOT NULL,
        actor_kind TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        entry TEXT NOT NULL,
        scope_kind TEXT NOT NULL,
        target_id TEXT,
        decision TEXT NOT NULL,
        outcome TEXT NOT NULL,
        reason_code TEXT,
        approval_id TEXT,
        idempotency_key TEXT,
        params_summary_json TEXT
      );
      CREATE TABLE IF NOT EXISTS change_approvals (
        id TEXT PRIMARY KEY, url TEXT COLLATE NOCASE UNIQUE NOT NULL, revision INTEGER NOT NULL, json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS change_requests (
        key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, change_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assistant_reports (
        id TEXT PRIMARY KEY,
        task_id TEXT,
        binding TEXT,
        pending INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS reports_task ON assistant_reports(task_id);
      CREATE INDEX IF NOT EXISTS reports_pending ON assistant_reports(pending);
      CREATE TABLE IF NOT EXISTS assistant_dispatches (
        id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL UNIQUE,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assistant_config (
        id TEXT PRIMARY KEY,
        profile_json TEXT NOT NULL,
        configured_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assistant_conversations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        project_ids_json TEXT NOT NULL,
        status TEXT NOT NULL,
        archived_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assistant_sessions (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assistant_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_assistant_messages_conv ON assistant_messages(conversation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_assistant_sessions_conv ON assistant_sessions(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_task ON sessions(task_id);
      CREATE INDEX IF NOT EXISTS idx_links_from ON task_links(from_task_id);
      CREATE INDEX IF NOT EXISTS idx_links_to ON task_links(to_task_id);
      CREATE INDEX IF NOT EXISTS idx_deliveries_task_status ON message_deliveries(task_id, status, seq_order);
      CREATE INDEX IF NOT EXISTS idx_deliveries_message ON message_deliveries(message_id);
      CREATE INDEX IF NOT EXISTS idx_operation_grants_hash ON operation_grants(token_hash);
      CREATE INDEX IF NOT EXISTS idx_human_sessions_hash ON human_sessions(token_hash);
      CREATE INDEX IF NOT EXISTS idx_operation_approvals_lookup ON operation_approvals(requester_id, operation_id, status);
      CREATE INDEX IF NOT EXISTS idx_operation_audit_ts ON operation_audit_log(ts DESC);
    `);

    const idemCols = this.db.prepare('PRAGMA table_info(idempotency)').all() as Array<{ name: string }>;
    if (!idemCols.some((c) => c.name === 'request_fingerprint')) {
      this.db.exec('ALTER TABLE idempotency ADD COLUMN request_fingerprint TEXT;');
    }

    const grantCols = this.db.prepare('PRAGMA table_info(operation_grants)').all() as Array<{ name: string }>;
    if (!grantCols.some((c) => c.name === 'project_id')) {
      this.db.exec('ALTER TABLE operation_grants ADD COLUMN project_id TEXT;');
    }

    const aprCols = this.db.prepare('PRAGMA table_info(operation_approvals)').all() as Array<{ name: string }>;
    if (!aprCols.some((c) => c.name === 'scoped_idempotency_key')) {
      this.db.exec('ALTER TABLE operation_approvals ADD COLUMN scoped_idempotency_key TEXT;');
    }
    if (!aprCols.some((c) => c.name === 'executor_pid')) {
      this.db.exec('ALTER TABLE operation_approvals ADD COLUMN executor_pid INTEGER;');
    }
    if (!aprCols.some((c) => c.name === 'executor_instance_id')) {
      this.db.exec('ALTER TABLE operation_approvals ADD COLUMN executor_instance_id TEXT;');
    }
    if (!aprCols.some((c) => c.name === 'binding_json')) {
      this.db.exec('ALTER TABLE operation_approvals ADD COLUMN binding_json TEXT;');
    }
    if (!aprCols.some((c) => c.name === 'expires_at')) {
      this.db.exec('ALTER TABLE operation_approvals ADD COLUMN expires_at INTEGER;');
    }
    if (!aprCols.some((c) => c.name === 'revoked_at')) {
      this.db.exec('ALTER TABLE operation_approvals ADD COLUMN revoked_at INTEGER;');
    }
    if (!aprCols.some((c) => c.name === 'revoked_by')) {
      this.db.exec('ALTER TABLE operation_approvals ADD COLUMN revoked_by TEXT;');
    }
    if (!aprCols.some((c) => c.name === 'expired_at')) {
      this.db.exec('ALTER TABLE operation_approvals ADD COLUMN expired_at INTEGER;');
    }
    // Backfill legacy approved tickets that predate expires_at without touching pending, executing, or terminal rows.
    this.db
      .prepare(
        `UPDATE operation_approvals
         SET expires_at = COALESCE(resolved_at, created_at) + ?
         WHERE status = 'approved' AND expires_at IS NULL`,
      )
      .run(OPERATION_APPROVAL_TTL_MS);
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_operation_approvals_idem ON operation_approvals(scoped_idempotency_key);',
    );
  }

  private getSchemaVersion(): number {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
    return Number(row?.user_version ?? 0);
  }

  private setSchemaVersion(version: number): void {
    this.db.exec(`PRAGMA user_version = ${Math.trunc(version)};`);
  }

  private migrateV0ToV1(): void {
    // One-shot migration for unversioned legacy DBs (b2b04ba / 77a8f60 / c41632f).
    // Only exact recognizable built-in defaults are normalized; mixed custom identities are preserved.
    const legacyRoleDefaults: Record<
      string,
      {
        names?: { from: string[]; to: string };
        modelVendors?: { from: string[]; to: string };
        providerBot?: {
          providerId: string;
          gitEmail: string;
          fromName: string;
          toName: string;
        };
      }
    > = {
      'role-agy-coder': {
        names: { from: ['Quest Coder (agy)'], to: 'Antigravity' },
        modelVendors: { from: ['Antigravity'], to: 'Google' },
        providerBot: {
          providerId: 'gitlab',
          gitEmail: 'quest-coder@noreply.local',
          fromName: 'Antigravity',
          toName: 'Quest Coder',
        },
      },
      'role-pi-reviewer': {
        names: { from: ['Quest Reviewer (pi)'], to: 'Pi' },
        modelVendors: { from: ['Pi (Multi-Model)'], to: 'Pi' },
        providerBot: {
          providerId: 'gitlab',
          gitEmail: 'quest-reviewer@noreply.local',
          fromName: 'Pi',
          toName: 'Quest Reviewer',
        },
      },
      'role-demo-bot': {
        names: { from: ['Demo Bot (本地模拟)'], to: 'Demo Bot' },
      },
    };
    for (const [roleId, rule] of Object.entries(legacyRoleDefaults)) {
      const row = this.db.prepare('SELECT json FROM roles WHERE id = ?').get(roleId) as { json: string } | undefined;
      if (!row) continue;
      const parsed = JSON.parse(row.json) as AgentRole;
      let changed = false;
      if (rule.names && rule.names.from.includes(parsed.name)) {
        parsed.name = rule.names.to;
        changed = true;
      }
      if (rule.modelVendors && parsed.modelVendor && rule.modelVendors.from.includes(parsed.modelVendor)) {
        parsed.modelVendor = rule.modelVendors.to;
        changed = true;
      }
      if (
        rule.providerBot &&
        parsed.providerBot &&
        parsed.providerBot.providerId === rule.providerBot.providerId &&
        parsed.providerBot.gitEmail === rule.providerBot.gitEmail &&
        parsed.providerBot.displayName === rule.providerBot.fromName &&
        parsed.providerBot.gitName === rule.providerBot.fromName
      ) {
        parsed.providerBot.displayName = rule.providerBot.toName;
        parsed.providerBot.gitName = rule.providerBot.toName;
        changed = true;
      }
      if (changed) {
        this.db.prepare('UPDATE roles SET json = ? WHERE id = ?').run(JSON.stringify(parsed), roleId);
      }
    }
  }

  private syncProfilesFromRoles(): void {
    const rows = this.db.prepare('SELECT json FROM roles').all() as { json: string }[];
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO agent_profiles (id, name, runtime_kind, revision, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    );
    const now = Date.now();
    for (let i = 0; i < rows.length; i += 1) {
      const role = JSON.parse(rows[i].json) as AgentRole;
      if (!isAgentProfileRuntimeKind(role.runtimeKind)) continue;
      const name = role.name?.trim() || role.id;
      stmt.run(role.id, name, role.runtimeKind, now + i, now + i);
    }
  }

  private pinLegacyTaskMemberProfiles(): void {
    const taskRows = this.db.prepare('SELECT id, json FROM tasks').all() as Array<{
      id: string;
      json: string;
    }>;
    const roleMap = new Map(this.getRoles().map((r) => [r.id, r]));
    const updateTaskStmt = this.db.prepare('UPDATE tasks SET json = ? WHERE id = ?');

    for (const row of taskRows) {
      const task = JSON.parse(row.json) as Task;
      if (Array.isArray(task.memberProfiles) && task.memberProfiles.length > 0) {
        continue;
      }

      const sessions = this.getTaskSessions(task.id);
      const participantById = new Map(
        (task.participants ?? [])
          .filter((p) => p.type === 'agent_role')
          .map((p) => [p.id, p]),
      );

      const pinned: AgentProfile[] = [];
      const seen = new Set<string>();

      // 1. Pin from existing sessions first (most authoritative historical record)
      for (const s of sessions) {
        if (seen.has(s.roleId)) continue;
        seen.add(s.roleId);
        if (!isAgentProfileRuntimeKind(s.runtimeKind)) continue;
        const participant = participantById.get(s.roleId);
        const role = roleMap.get(s.roleId);
        const name =
          s.roleName?.trim() ||
          participant?.name?.trim() ||
          role?.name?.trim() ||
          s.roleId;
        pinned.push({
          id: s.roleId,
          name,
          runtimeKind: s.runtimeKind,
          revision: 1,
        });
      }

      // 2. Pin from agent_role participants that have no session yet, only when a valid
      //    real BaseAgent role exists at migration time (never guess orphaned/missing roles)
      for (const p of task.participants ?? []) {
        if (p.type !== 'agent_role' || seen.has(p.id)) continue;
        seen.add(p.id);
        const role = roleMap.get(p.id);
        if (!role || !isAgentProfileRuntimeKind(role.runtimeKind)) continue;
        const name = p.name?.trim() || role.name?.trim() || p.id;
        pinned.push({
          id: p.id,
          name,
          runtimeKind: role.runtimeKind,
          revision: 1,
        });
      }

      if (pinned.length > 0) {
        task.memberProfiles = pinned;
        updateTaskStmt.run(JSON.stringify(task), task.id);
      }
    }
  }

  private pinUnpinnedLegacyTasksForProfileBeforeUpdate(existing: AgentProfile): void {
    const taskRows = this.db.prepare('SELECT id, json FROM tasks').all() as Array<{
      id: string;
      json: string;
    }>;
    const updateTaskStmt = this.db.prepare('UPDATE tasks SET json = ? WHERE id = ?');

    for (const row of taskRows) {
      const task = JSON.parse(row.json) as Task;
      const existingPinned = Array.isArray(task.memberProfiles) ? task.memberProfiles : [];
      if (existingPinned.some((p) => p.id === existing.id)) {
        continue;
      }

      const session = this.getTaskSessions(task.id).find((s) => s.roleId === existing.id);
      const participant = (task.participants ?? []).find(
        (p) => p.type === 'agent_role' && p.id === existing.id,
      );

      let snapshot: AgentProfile | undefined;
      if (session && isAgentProfileRuntimeKind(session.runtimeKind)) {
        snapshot = {
          id: existing.id,
          name: session.roleName?.trim() || participant?.name?.trim() || existing.name,
          runtimeKind: session.runtimeKind,
          revision: 1,
        };
      } else if (participant && existing.revision === 1) {
        // Only pin participant-only tasks before the profile's first mutation (revision === 1),
        // never fabricating a historical snapshot from a later mutated revision.
        snapshot = {
          id: existing.id,
          name: participant.name?.trim() || existing.name,
          runtimeKind: existing.runtimeKind,
          revision: 1,
        };
      }

      if (snapshot) {
        task.memberProfiles = [...existingPinned, snapshot];
        updateTaskStmt.run(JSON.stringify(task), task.id);
      }
    }
  }

  private migrateV1ToV2(): void {
    this.syncProfilesFromRoles();
    this.pinLegacyTaskMemberProfiles();
  }

  private runMigrations(fromVersion: number): void {
    if (fromVersion >= CURRENT_SCHEMA_VERSION) return;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      if (fromVersion < 1) {
        this.migrateV0ToV1();
        this.setSchemaVersion(1);
      }
      if (fromVersion < 2) {
        this.migrateV1ToV2();
        this.setSchemaVersion(2);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  private ensureDefaults(seedDemo: boolean, explicitPairingToken?: string): void {
    // B2: Permanently revoke/delete any legacy auto-generated pairing_token (previously exposed
    // openly via GET /api/local-bootstrap) and any legacy pairing_token_hash from SQLite meta.
    // Long-lived auto-generated DB tokens MUST NOT remain valid human credentials.
    this.db.prepare("DELETE FROM meta WHERE key IN ('pairing_token', 'pairing_token_hash')").run();

    // Only an explicitly configured trusted pairingToken (never legacy DB values) is held in memory.
    const trimmedExplicit = explicitPairingToken?.trim() || null;
    if (trimmedExplicit) {
      this.explicitPairingTokenRaw = trimmedExplicit;
      this.explicitPairingTokenHash = hashSecret(trimmedExplicit);
    } else {
      this.explicitPairingTokenRaw = null;
      this.explicitPairingTokenHash = null;
    }

    const seqRow = this.db.prepare("SELECT value FROM meta WHERE key = 'seq'").get() as
      | { value: string }
      | undefined;
    if (!seqRow) {
      this.db.prepare("INSERT INTO meta (key, value) VALUES ('seq', '0')").run();
    }

    const deliverySeqRow = this.db.prepare("SELECT value FROM meta WHERE key = 'delivery_seq'").get() as
      | { value: string }
      | undefined;
    if (!deliverySeqRow) {
      this.db.prepare("INSERT INTO meta (key, value) VALUES ('delivery_seq', '0')").run();
    }

    const roleCount = (this.db.prepare('SELECT COUNT(*) as c FROM roles').get() as { c: number }).c;
    if (roleCount === 0) {
      const defaultRoles: AgentRole[] = [
        {
          id: 'role-agy-coder',
          name: 'Antigravity',
          runtimeKind: 'acp',
          command: 'agy',
          args: ['acp', '--stdio'],
          modelVendor: 'Google',
          providerBot: {
            providerId: 'gitlab',
            displayName: 'Quest Coder',
            gitName: 'Quest Coder',
            gitEmail: 'quest-coder@noreply.local',
          },
        },
        {
          id: 'role-pi-reviewer',
          name: 'Pi',
          runtimeKind: 'pi-rpc',
          command: 'pi',
          args: ['--mode', 'rpc'],
          modelVendor: 'Pi',
          providerBot: {
            providerId: 'gitlab',
            displayName: 'Quest Reviewer',
            gitName: 'Quest Reviewer',
            gitEmail: 'quest-reviewer@noreply.local',
          },
        },
      ];
      const stmt = this.db.prepare('INSERT INTO roles (id, json) VALUES (?, ?)');
      for (const r of defaultRoles) stmt.run(r.id, JSON.stringify(r));
    }

    const codex: AgentRole = {
      id: 'role-codex', name: 'Codex', runtimeKind: 'codex',
      command: 'codex', args: ['app-server'], modelVendor: 'OpenAI',
    };
    this.db.prepare('INSERT OR IGNORE INTO roles (id, json) VALUES (?, ?)').run(codex.id, JSON.stringify(codex));

    const groupsSeededRow = this.db
      .prepare("SELECT value FROM meta WHERE key = 'agent_groups_seeded'")
      .get() as { value: string } | undefined;
    if (!groupsSeededRow) {
      const groupCount = (this.db.prepare('SELECT COUNT(*) as c FROM agent_groups').get() as { c: number }).c;
      if (groupCount === 0) {
        const now = Date.now();
        const defaultGroup: AgentGroup = {
          id: 'group-dev-review',
          name: '双 Agent 协作（开发 + 审查）',
          description: 'Antigravity 负责实现，Codex 负责独立审查',
          members: [
            { roleId: 'role-agy-coder', responsibility: '开发' },
            { roleId: 'role-codex', responsibility: '审查' },
          ],
          createdAt: now,
          updatedAt: now,
        };
        this.db
          .prepare('INSERT OR IGNORE INTO agent_groups (id, json, updated_at) VALUES (?, ?, ?)')
          .run(defaultGroup.id, JSON.stringify(defaultGroup), now);
      }
      this.db
        .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('agent_groups_seeded', '1')")
        .run();
    }

    const schemaVersion = this.getSchemaVersion();
    if (roleCount === 0) {
      this.syncProfilesFromRoles();
      if (schemaVersion < CURRENT_SCHEMA_VERSION) {
        this.setSchemaVersion(CURRENT_SCHEMA_VERSION);
      }
    } else if (schemaVersion < CURRENT_SCHEMA_VERSION) {
      this.runMigrations(schemaVersion);
    } else {
      this.syncProfilesFromRoles();
    }

    const taskCount = (this.db.prepare('SELECT COUNT(*) as c FROM tasks').get() as { c: number }).c;
    if (seedDemo && taskCount === 0) {
      this.seedDemoData();
    }
  }

  private seedDemoData(): void {
    const demoRole: AgentRole = {
      id: LEGACY_DEMO_ROLE_ID,
      name: 'Demo Bot',
      runtimeKind: 'mock',
      command: 'mock',
      args: [],
      modelVendor: 'Local Mock',
    };
    this.db
      .prepare('INSERT OR IGNORE INTO roles (id, json) VALUES (?, ?)')
      .run(demoRole.id, JSON.stringify(demoRole));

    const fixtures = buildLegacyDemoSeedFixtures(Date.now(), process.cwd());
    for (const t of fixtures.tasks) {
      this.db
        .prepare('INSERT INTO tasks (id, json, updated_at) VALUES (?, ?, ?)')
        .run(t.id, JSON.stringify(t), t.updatedAt);
    }
    for (const link of fixtures.links) {
      this.db
        .prepare('INSERT INTO task_links (id, from_task_id, to_task_id, relation, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(link.id, link.fromTaskId, link.toTaskId, link.relation, link.createdAt);
    }
    for (const s of fixtures.sessions) {
      this.db
        .prepare('INSERT INTO sessions (id, task_id, json) VALUES (?, ?, ?)')
        .run(s.id, s.taskId, JSON.stringify(s));
    }
    for (const m of fixtures.messages) {
      this.db
        .prepare('INSERT INTO messages (id, task_id, created_at, json) VALUES (?, ?, ?, ?)')
        .run(m.id, m.taskId, m.createdAt, JSON.stringify(m));
    }
  }

  getExplicitPairingToken(): string | null {
    return this.explicitPairingTokenRaw;
  }

  verifyExplicitPairingToken(presented: string): boolean {
    if (!presented || !this.explicitPairingTokenHash) return false;
    return verifySecretHash(presented, this.explicitPairingTokenHash);
  }

  createHumanSession(label = 'local-web'): { session: StoredHumanSession; token: string } {
    const id = `hsess-${randomUUID().slice(0, 10)}`;
    const token = `qhs_${randomBytes(24).toString('hex')}`;
    const createdAt = Date.now();
    this.db
      .prepare('INSERT INTO human_sessions (id, label, token_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, NULL)')
      .run(id, label, hashSecret(token), createdAt);
    return { session: { id, label, createdAt }, token };
  }

  findActiveHumanSessionByToken(rawToken: string): StoredHumanSession | undefined {
    if (!rawToken) return undefined;
    const row = this.db
      .prepare('SELECT id, label, created_at, revoked_at FROM human_sessions WHERE token_hash = ?')
      .get(hashSecret(rawToken)) as
      | { id: string; label: string; created_at: number; revoked_at: number | null }
      | undefined;
    if (!row || row.revoked_at !== null) return undefined;
    return {
      id: row.id,
      label: row.label,
      createdAt: row.created_at,
    };
  }

  revokeHumanSession(sessionId: string): boolean {
    const res = this.db
      .prepare('UPDATE human_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(Date.now(), sessionId);
    return Number(res.changes ?? 0) > 0;
  }

  createOperationGrant(input: {
    label: string;
    scopeKind: 'quest' | 'project' | 'task';
    projectId?: string;
    taskId?: string;
    allowedOperations: OperationId[];
    isolationBoundary: IsolationBoundary;
    expiresAt?: number;
  }): { grant: AgentOperationGrantView; token: string } {
    const id = `grant-${randomUUID().slice(0, 10)}`;
    const token = `qag_${randomBytes(24).toString('hex')}`;
    const createdAt = Date.now();
    this.db
      .prepare(
        `INSERT INTO operation_grants
         (id, label, token_hash, scope_kind, project_id, task_id, allowed_operations_json, isolation_boundary, created_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        id,
        input.label,
        hashSecret(token),
        input.scopeKind,
        input.projectId ?? null,
        input.taskId ?? null,
        JSON.stringify(input.allowedOperations),
        input.isolationBoundary,
        createdAt,
        input.expiresAt ?? null,
      );
    return {
      grant: {
        id,
        label: input.label,
        scopeKind: input.scopeKind,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        allowedOperations: input.allowedOperations,
        isolationBoundary: input.isolationBoundary,
        createdAt,
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      },
      token,
    };
  }

  listOperationGrants(): AgentOperationGrantView[] {
    const rows = this.db
      .prepare(
        `SELECT id, label, scope_kind, project_id, task_id, allowed_operations_json, isolation_boundary, created_at, expires_at, revoked_at
         FROM operation_grants ORDER BY created_at DESC`,
      )
      .all() as Array<{
      id: string;
      label: string;
      scope_kind: OperationScopeKind;
      project_id: string | null;
      task_id: string | null;
      allowed_operations_json: string;
      isolation_boundary: IsolationBoundary;
      created_at: number;
      expires_at: number | null;
      revoked_at: number | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      scopeKind: r.scope_kind,
      ...(r.project_id ? { projectId: r.project_id } : {}),
      ...(r.task_id ? { taskId: r.task_id } : {}),
      allowedOperations: JSON.parse(r.allowed_operations_json) as OperationId[],
      isolationBoundary: r.isolation_boundary,
      createdAt: r.created_at,
      ...(r.expires_at !== null ? { expiresAt: r.expires_at } : {}),
      ...(r.revoked_at !== null ? { revokedAt: r.revoked_at } : {}),
    }));
  }

  findOperationGrantByToken(rawToken: string): (AgentOperationGrantView & { status: 'active' | 'revoked' | 'expired' }) | undefined {
    if (!rawToken) return undefined;
    const row = this.db
      .prepare(
        `SELECT id, label, scope_kind, project_id, task_id, allowed_operations_json, isolation_boundary, created_at, expires_at, revoked_at
         FROM operation_grants WHERE token_hash = ?`,
      )
      .get(hashSecret(rawToken)) as
      | {
          id: string;
          label: string;
          scope_kind: OperationScopeKind;
          project_id: string | null;
          task_id: string | null;
          allowed_operations_json: string;
          isolation_boundary: IsolationBoundary;
          created_at: number;
          expires_at: number | null;
          revoked_at: number | null;
        }
      | undefined;
    if (!row) return undefined;
    const status: 'active' | 'revoked' | 'expired' =
      row.revoked_at !== null
        ? 'revoked'
        : row.expires_at !== null && row.expires_at <= Date.now()
          ? 'expired'
          : 'active';
    return {
      id: row.id,
      label: row.label,
      scopeKind: row.scope_kind,
      ...(row.project_id ? { projectId: row.project_id } : {}),
      ...(row.task_id ? { taskId: row.task_id } : {}),
      allowedOperations: JSON.parse(row.allowed_operations_json) as OperationId[],
      isolationBoundary: row.isolation_boundary,
      createdAt: row.created_at,
      ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
      ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
      status,
    };
  }

  revokeOperationGrant(grantId: string): boolean {
    const res = this.db
      .prepare('UPDATE operation_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(Date.now(), grantId);
    return Number(res.changes ?? 0) > 0;
  }

  createOperationApproval(input: {
    operationId: OperationId;
    requesterKind: CallerKind;
    requesterId: string;
    requesterName: string;
    scopeKind: OperationScopeKind;
    targetId?: string;
    paramsFingerprint: string;
    paramsSummary?: Record<string, unknown>;
    binding?: Record<string, unknown>;
    scopedIdempotencyKey?: string;
  }): OperationApprovalTicket {
    const ticket: OperationApprovalTicket = {
      id: `opapr-${randomUUID().slice(0, 10)}`,
      operationId: input.operationId,
      requesterKind: input.requesterKind,
      requesterId: input.requesterId,
      requesterName: input.requesterName,
      scopeKind: input.scopeKind,
      ...(input.targetId ? { targetId: input.targetId } : {}),
      paramsFingerprint: input.paramsFingerprint,
      ...(input.paramsSummary ? { paramsSummary: input.paramsSummary } : {}),
      status: 'pending',
      createdAt: this.now(),
    };
    this.db
      .prepare(
        `INSERT INTO operation_approvals
         (id, operation_id, requester_kind, requester_id, requester_name, scope_kind, target_id, params_fingerprint, params_summary_json, binding_json, scoped_idempotency_key, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ticket.id,
        ticket.operationId,
        ticket.requesterKind,
        ticket.requesterId,
        ticket.requesterName,
        ticket.scopeKind,
        ticket.targetId ?? null,
        ticket.paramsFingerprint,
        ticket.paramsSummary ? JSON.stringify(ticket.paramsSummary) : null,
        input.binding ? JSON.stringify(input.binding) : null,
        input.scopedIdempotencyKey ?? null,
        ticket.status,
        ticket.createdAt,
      );
    return ticket;
  }

  private mapApprovalRow(row: {
    id: string;
    operation_id: OperationId;
    requester_kind: CallerKind;
    requester_id: string;
    requester_name: string;
    scope_kind: OperationScopeKind;
    target_id: string | null;
    params_fingerprint: string;
    params_summary_json: string | null;
    status: OperationApprovalStatus;
    created_at: number;
    resolved_at: number | null;
    resolved_by: string | null;
    expires_at: number | null;
    revoked_at: number | null;
    revoked_by: string | null;
    expired_at: number | null;
    note: string | null;
  }): OperationApprovalTicket {
    const effectiveExpiresAt =
      row.expires_at !== null
        ? row.expires_at
        : row.status === 'approved'
          ? (row.resolved_at ?? row.created_at) + OPERATION_APPROVAL_TTL_MS
          : null;
    const ticket: OperationApprovalTicket = {
      id: row.id,
      operationId: row.operation_id,
      requesterKind: row.requester_kind,
      requesterId: row.requester_id,
      requesterName: row.requester_name,
      scopeKind: row.scope_kind,
      ...(row.target_id ? { targetId: row.target_id } : {}),
      paramsFingerprint: row.params_fingerprint,
      ...(row.params_summary_json
        ? { paramsSummary: JSON.parse(row.params_summary_json) as Record<string, unknown> }
        : {}),
      status: row.status,
      createdAt: row.created_at,
      ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
      ...(row.resolved_by ? { resolvedBy: row.resolved_by } : {}),
      ...(effectiveExpiresAt !== null ? { expiresAt: effectiveExpiresAt } : {}),
      ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
      ...(row.revoked_by ? { revokedBy: row.revoked_by } : {}),
      ...(row.expired_at !== null ? { expiredAt: row.expired_at } : {}),
      ...(row.note ? { note: row.note } : {}),
    };
    return sanitizeOperationApprovalTicket(ticket);
  }

  getOperationApproval(approvalId: string): OperationApprovalTicket | undefined {
    const row = this.db
      .prepare('SELECT * FROM operation_approvals WHERE id = ?')
      .get(approvalId) as Parameters<QuestStore['mapApprovalRow']>[0] | undefined;
    return row ? this.mapApprovalRow(row) : undefined;
  }

  getOperationApprovalScopedIdempotencyKey(approvalId: string): string | null {
    const row = this.db
      .prepare('SELECT scoped_idempotency_key FROM operation_approvals WHERE id = ?')
      .get(approvalId) as { scoped_idempotency_key: string | null } | undefined;
    return row?.scoped_idempotency_key ?? null;
  }

  getOperationApprovalBinding(approvalId: string): Record<string, unknown> | undefined {
    const row = this.db
      .prepare('SELECT binding_json FROM operation_approvals WHERE id = ?')
      .get(approvalId) as { binding_json: string | null } | undefined;
    if (!row?.binding_json) return undefined;
    return JSON.parse(row.binding_json) as Record<string, unknown>;
  }

  getOperationApprovalByIdempotencyKey(scopedIdempotencyKey: string): OperationApprovalTicket | undefined {
    if (!scopedIdempotencyKey) return undefined;
    const row = this.db
      .prepare(
        `SELECT * FROM operation_approvals
         WHERE scoped_idempotency_key = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(scopedIdempotencyKey) as Parameters<QuestStore['mapApprovalRow']>[0] | undefined;
    return row ? this.mapApprovalRow(row) : undefined;
  }

  findPendingApprovalByFingerprint(
    requesterId: string,
    operationId: OperationId,
    paramsFingerprint: string,
  ): OperationApprovalTicket | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM operation_approvals
         WHERE requester_id = ? AND operation_id = ? AND params_fingerprint = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(requesterId, operationId, paramsFingerprint) as
      | Parameters<QuestStore['mapApprovalRow']>[0]
      | undefined;
    return row ? this.mapApprovalRow(row) : undefined;
  }

  listOperationApprovals(status?: OperationApprovalStatus): OperationApprovalTicket[] {
    const rows = (
      status
        ? this.db
            .prepare('SELECT * FROM operation_approvals WHERE status = ? ORDER BY created_at DESC')
            .all(status)
        : this.db.prepare('SELECT * FROM operation_approvals ORDER BY created_at DESC').all()
    ) as Array<Parameters<QuestStore['mapApprovalRow']>[0]>;
    return rows.map((r) => this.mapApprovalRow(r));
  }

  resolveOperationApproval(
    approvalId: string,
    approved: boolean,
    resolvedBy: string,
    note?: string,
  ): OperationApprovalTicket | null {
    const nextStatus: OperationApprovalStatus = approved ? 'approved' : 'rejected';
    const resolvedAt = this.now();
    const expiresAt = approved ? resolvedAt + OPERATION_APPROVAL_TTL_MS : null;
    const safeNote = sanitizeApprovalNote(note) ?? null;
    const res = this.db
      .prepare(
        `UPDATE operation_approvals
         SET status = ?, resolved_at = ?, resolved_by = ?, expires_at = ?, note = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(nextStatus, resolvedAt, resolvedBy, expiresAt, safeNote, approvalId);
    if (!Number(res.changes ?? 0)) return null;
    return this.getOperationApproval(approvalId) ?? null;
  }

  expireStaleOperationApprovals(nowMs?: number): OperationApprovalTicket[] {
    const currentNow = nowMs ?? this.now();
    const candidates = this.db
      .prepare(
        `SELECT id FROM operation_approvals
         WHERE status = 'approved'
           AND COALESCE(expires_at, COALESCE(resolved_at, created_at) + ?) <= ?`,
      )
      .all(OPERATION_APPROVAL_TTL_MS, currentNow) as Array<{ id: string }>;
    if (candidates.length === 0) return [];

    const updateStmt = this.db.prepare(
      `UPDATE operation_approvals
       SET status = 'expired',
           expires_at = COALESCE(expires_at, COALESCE(resolved_at, created_at) + ?),
           expired_at = COALESCE(expired_at, ?)
       WHERE id = ?
         AND status = 'approved'
         AND COALESCE(expires_at, COALESCE(resolved_at, created_at) + ?) <= ?`,
    );

    const expired: OperationApprovalTicket[] = [];
    for (const candidate of candidates) {
      const res = updateStmt.run(
        OPERATION_APPROVAL_TTL_MS,
        currentNow,
        candidate.id,
        OPERATION_APPROVAL_TTL_MS,
        currentNow,
      );
      if (Number(res.changes ?? 0) > 0) {
        const updated = this.getOperationApproval(candidate.id);
        if (updated) expired.push(updated);
      }
    }
    return expired;
  }

  revokeOperationApproval(
    approvalId: string,
    revokedBy: string,
    note?: string,
    nowMs?: number,
  ): OperationApprovalRevokeResult {
    const currentNow = nowMs ?? this.now();
    const safeNote = sanitizeApprovalNote(note) ?? null;
    const res = this.db
      .prepare(
        `UPDATE operation_approvals
         SET status = 'revoked',
             revoked_at = ?,
             revoked_by = ?,
             note = COALESCE(?, note)
         WHERE id = ?
           AND status = 'approved'
           AND COALESCE(expires_at, COALESCE(resolved_at, created_at) + ?) > ?`,
      )
      .run(
        currentNow,
        revokedBy,
        safeNote,
        approvalId,
        OPERATION_APPROVAL_TTL_MS,
        currentNow,
      );
    if (Number(res.changes ?? 0) > 0) {
      const updated = this.getOperationApproval(approvalId);
      if (updated) return { ok: true, ticket: updated };
    }

    const expireRes = this.db
      .prepare(
        `UPDATE operation_approvals
         SET status = 'expired',
             expires_at = COALESCE(expires_at, COALESCE(resolved_at, created_at) + ?),
             expired_at = COALESCE(expired_at, ?)
         WHERE id = ?
           AND status = 'approved'
           AND COALESCE(expires_at, COALESCE(resolved_at, created_at) + ?) <= ?`,
      )
      .run(
        OPERATION_APPROVAL_TTL_MS,
        currentNow,
        approvalId,
        OPERATION_APPROVAL_TTL_MS,
        currentNow,
      );
    if (Number(expireRes.changes ?? 0) > 0) {
      const expiredTicket = this.getOperationApproval(approvalId);
      return {
        ok: false,
        reason: 'expired',
        ...(expiredTicket ? { ticket: expiredTicket } : {}),
        newlyExpired: true,
      };
    }

    const current = this.getOperationApproval(approvalId);
    if (!current) return { ok: false, reason: 'not_found' };
    if (current.status === 'expired') return { ok: false, reason: 'expired', ticket: current };
    if (current.status === 'revoked') return { ok: false, reason: 'already_revoked', ticket: current };
    if (current.status === 'executing') return { ok: false, reason: 'already_executing', ticket: current };
    return { ok: false, reason: 'not_revocable', ticket: current };
  }

  claimOperationApproval(
    approvalId: string,
    executor?: { pid: number; instanceId: string },
    nowMs?: number,
  ): OperationApprovalClaimResult {
    const currentNow = nowMs ?? this.now();
    const res = this.db
      .prepare(
        `UPDATE operation_approvals
         SET status = 'executing', executor_pid = ?, executor_instance_id = ?
         WHERE id = ?
           AND status = 'approved'
           AND COALESCE(expires_at, COALESCE(resolved_at, created_at) + ?) > ?`,
      )
      .run(
        executor?.pid ?? null,
        executor?.instanceId ?? null,
        approvalId,
        OPERATION_APPROVAL_TTL_MS,
        currentNow,
      );
    if (Number(res.changes ?? 0) > 0) {
      const updated = this.getOperationApproval(approvalId);
      if (updated) return { ok: true, ticket: updated };
    }

    const expireRes = this.db
      .prepare(
        `UPDATE operation_approvals
         SET status = 'expired',
             expires_at = COALESCE(expires_at, COALESCE(resolved_at, created_at) + ?),
             expired_at = COALESCE(expired_at, ?)
         WHERE id = ?
           AND status = 'approved'
           AND COALESCE(expires_at, COALESCE(resolved_at, created_at) + ?) <= ?`,
      )
      .run(
        OPERATION_APPROVAL_TTL_MS,
        currentNow,
        approvalId,
        OPERATION_APPROVAL_TTL_MS,
        currentNow,
      );
    if (Number(expireRes.changes ?? 0) > 0) {
      const expiredTicket = this.getOperationApproval(approvalId);
      return {
        ok: false,
        reason: 'expired',
        ...(expiredTicket ? { ticket: expiredTicket } : {}),
        newlyExpired: true,
      };
    }

    const current = this.getOperationApproval(approvalId);
    if (!current) return { ok: false, reason: 'not_found' };
    if (current.status === 'expired') return { ok: false, reason: 'expired', ticket: current };
    if (current.status === 'revoked') return { ok: false, reason: 'revoked', ticket: current };
    if (current.status === 'pending') return { ok: false, reason: 'pending', ticket: current };
    if (current.status === 'rejected') return { ok: false, reason: 'rejected', ticket: current };
    if (current.status === 'failed') return { ok: false, reason: 'failed', ticket: current };
    if (current.status === 'interrupted') return { ok: false, reason: 'interrupted', ticket: current };
    return { ok: false, reason: 'already_consumed', ticket: current };
  }

  consumeOperationApproval(
    approvalId: string,
    executor?: { pid: number; instanceId: string },
    nowMs?: number,
  ): OperationApprovalTicket | null {
    const claimed = this.claimOperationApproval(approvalId, executor, nowMs);
    return claimed.ok ? claimed.ticket : null;
  }

  markOperationApprovalSucceeded(approvalId: string): OperationApprovalTicket | null {
    const res = this.db
      .prepare(
        "UPDATE operation_approvals SET status = 'succeeded' WHERE id = ? AND status IN ('executing', 'consumed')",
      )
      .run(approvalId);
    if (!Number(res.changes ?? 0)) return null;
    return this.getOperationApproval(approvalId) ?? null;
  }

  markOperationApprovalFailed(approvalId: string, note?: string): OperationApprovalTicket | null {
    const safeNote = sanitizeApprovalNote(note) ?? null;
    const res = this.db
      .prepare(
        "UPDATE operation_approvals SET status = 'failed', note = COALESCE(?, note) WHERE id = ? AND status IN ('executing', 'consumed')",
      )
      .run(safeNote, approvalId);
    if (!Number(res.changes ?? 0)) return null;
    return this.getOperationApproval(approvalId) ?? null;
  }

  recoverInterruptedOperationApprovalTickets(
    isExecutorAlive: (executor: { pid: number | null; instanceId: string | null }) => boolean,
    note = 'daemon_restarted_during_execution',
  ): OperationApprovalTicket[] {
    const rows = this.db
      .prepare(
        `SELECT id, executor_pid, executor_instance_id
         FROM operation_approvals
         WHERE status = 'executing'`,
      )
      .all() as Array<{
      id: string;
      executor_pid: number | null;
      executor_instance_id: string | null;
    }>;

    const recovered: OperationApprovalTicket[] = [];
    const updateStmt = this.db.prepare(
      `UPDATE operation_approvals
       SET status = 'interrupted', note = COALESCE(note, ?)
       WHERE id = ?
         AND status = 'executing'
         AND COALESCE(executor_instance_id, '') = COALESCE(?, '')`,
    );

    for (const row of rows) {
      if (isExecutorAlive({ pid: row.executor_pid, instanceId: row.executor_instance_id })) {
        continue;
      }
      const res = updateStmt.run(note, row.id, row.executor_instance_id ?? '');
      if (Number(res.changes ?? 0) > 0) {
        const updated = this.getOperationApproval(row.id);
        if (updated) recovered.push(updated);
      }
    }
    return recovered;
  }

  recoverInterruptedOperationApprovals(
    isExecutorAlive: (executor: { pid: number | null; instanceId: string | null }) => boolean,
    note = 'daemon_restarted_during_execution',
  ): number {
    return this.recoverInterruptedOperationApprovalTickets(isExecutorAlive, note).length;
  }

  appendOperationAudit(record: OperationAuditRecord): void {
    this.db
      .prepare(
        `INSERT INTO operation_audit_log
         (id, ts, operation_id, actor_kind, actor_id, entry, scope_kind, target_id, decision, outcome, reason_code, approval_id, idempotency_key, params_summary_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.ts,
        record.operationId,
        record.actorKind,
        record.actorId,
        record.entry,
        record.scopeKind,
        record.targetId ?? null,
        record.decision,
        record.outcome,
        record.reasonCode ?? null,
        record.approvalId ?? null,
        record.idempotencyKey ?? null,
        record.paramsSummary ? JSON.stringify(record.paramsSummary) : null,
      );
  }

  listOperationAudit(opts?: {
    operationId?: string;
    targetId?: string;
    limit?: number;
  }): OperationAuditRecord[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (opts?.operationId) {
      clauses.push('operation_id = ?');
      args.push(opts.operationId);
    }
    if (opts?.targetId) {
      clauses.push('target_id = ?');
      args.push(opts.targetId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, Math.trunc(opts?.limit ?? 50)));
    args.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM operation_audit_log ${where} ORDER BY ts DESC LIMIT ?`)
      .all(...args) as Array<{
      id: string;
      ts: number;
      operation_id: OperationId;
      actor_kind: CallerKind;
      actor_id: string;
      entry: OperationAuditRecord['entry'];
      scope_kind: OperationScopeKind;
      target_id: string | null;
      decision: OperationAuditRecord['decision'];
      outcome: OperationAuditRecord['outcome'];
      reason_code: string | null;
      approval_id: string | null;
      idempotency_key: string | null;
      params_summary_json: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      operationId: r.operation_id,
      actorKind: r.actor_kind,
      actorId: r.actor_id,
      entry: r.entry,
      scopeKind: r.scope_kind,
      ...(r.target_id ? { targetId: r.target_id } : {}),
      decision: r.decision,
      outcome: r.outcome,
      ...(r.reason_code ? { reasonCode: r.reason_code } : {}),
      ...(r.approval_id ? { approvalId: r.approval_id } : {}),
      ...(r.idempotency_key ? { idempotencyKey: r.idempotency_key } : {}),
      ...(r.params_summary_json
        ? { paramsSummary: JSON.parse(r.params_summary_json) as Record<string, unknown> }
        : {}),
    }));
  }

  getCurrentSeq(): number {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'seq'").get() as { value: string };
    return Number(row.value);
  }

  getIdempotent<T>(clientMsgId: string): T | null {
    const row = this.db
      .prepare('SELECT response_json FROM idempotency WHERE client_msg_id = ?')
      .get(clientMsgId) as { response_json: string } | undefined;
    return row ? (JSON.parse(row.response_json) as T) : null;
  }

  getIdempotentEntry<T>(clientMsgId: string): { response: T; fingerprint?: string } | null {
    const row = this.db
      .prepare('SELECT response_json, request_fingerprint FROM idempotency WHERE client_msg_id = ?')
      .get(clientMsgId) as { response_json: string; request_fingerprint: string | null } | undefined;
    if (!row) return null;
    return {
      response: JSON.parse(row.response_json) as T,
      ...(row.request_fingerprint ? { fingerprint: row.request_fingerprint } : {}),
    };
  }

  saveIdempotent(clientMsgId: string, response: unknown, requestFingerprint?: string): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO idempotency (client_msg_id, response_json, created_at, request_fingerprint) VALUES (?, ?, ?, ?)',
      )
      .run(clientMsgId, JSON.stringify(response), Date.now(), requestFingerprint ?? null);
  }

  getRoles(): AgentRole[] {
    const rows = this.db.prepare('SELECT json FROM roles').all() as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as AgentRole);
  }

  getRole(roleId: string): AgentRole | undefined {
    const row = this.db.prepare('SELECT json FROM roles WHERE id = ?').get(roleId) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as AgentRole) : undefined;
  }

  upsertRole(role: AgentRole): void {
    this.db
      .prepare('INSERT OR REPLACE INTO roles (id, json) VALUES (?, ?)')
      .run(role.id, JSON.stringify(role));
    if (isAgentProfileRuntimeKind(role.runtimeKind)) {
      const now = Date.now();
      this.db
        .prepare(
          `INSERT OR IGNORE INTO agent_profiles (id, name, runtime_kind, revision, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?)`,
        )
        .run(role.id, role.name?.trim() || role.id, role.runtimeKind, now, now);
    }
  }

  getProfiles(): AgentProfile[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, runtime_kind, revision
         FROM agent_profiles
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as Array<{
      id: string;
      name: string;
      runtime_kind: AgentProfileRuntimeKind;
      revision: number;
    }>;
    return rows
      .filter((r) => isAgentProfileRuntimeKind(r.runtime_kind))
      .map((r) => ({
        id: r.id,
        name: r.name,
        runtimeKind: r.runtime_kind,
        revision: Number(r.revision),
      }));
  }

  getProfile(profileId: string): AgentProfile | undefined {
    const row = this.db
      .prepare('SELECT id, name, runtime_kind, revision FROM agent_profiles WHERE id = ?')
      .get(profileId) as
      | {
          id: string;
          name: string;
          runtime_kind: AgentProfileRuntimeKind;
          revision: number;
        }
      | undefined;
    if (!row || !isAgentProfileRuntimeKind(row.runtime_kind)) return undefined;
    return {
      id: row.id,
      name: row.name,
      runtimeKind: row.runtime_kind,
      revision: Number(row.revision),
    };
  }

  createProfile(input: {
    name: string;
    runtimeKind: AgentProfileRuntimeKind;
  }): { profile: AgentProfile; role: AgentRole; event: QuestEvent } {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const now = Date.now();
      const profile: AgentProfile = {
        id: `prof-${randomUUID().slice(0, 8)}`,
        name: input.name,
        runtimeKind: input.runtimeKind,
        revision: 1,
      };
      const role = buildTrustedRoleFromProfile(profile);
      this.db
        .prepare(
          `INSERT INTO agent_profiles (id, name, runtime_kind, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(profile.id, profile.name, profile.runtimeKind, profile.revision, now, now);
      this.db
        .prepare('INSERT INTO roles (id, json) VALUES (?, ?)')
        .run(role.id, JSON.stringify(role));
      const event = this.recordEvent({ type: 'profile.upserted', profile, role });
      this.db.exec('COMMIT;');
      return { profile, role, event };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  updateProfile(input: {
    id: string;
    name: string;
    runtimeKind: AgentProfileRuntimeKind;
    expectedRevision: number;
  }):
    | {
        status: 'updated';
        profile: AgentProfile;
        role: AgentRole;
        previousRuntimeKind: AgentProfileRuntimeKind;
        event: QuestEvent;
        groupEvents: QuestEvent[];
      }
    | { status: 'not_found' }
    | { status: 'conflict'; currentRevision: number } {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const existing = this.getProfile(input.id);
      if (!existing) {
        this.db.exec('ROLLBACK;');
        return { status: 'not_found' };
      }
      if (existing.revision !== input.expectedRevision) {
        this.db.exec('ROLLBACK;');
        return { status: 'conflict', currentRevision: existing.revision };
      }
      // Pin any still-unpinned legacy tasks referencing this profile before mutating global state
      this.pinUnpinnedLegacyTasksForProfileBeforeUpdate(existing);
      const now = Date.now();
      const nextRevision = existing.revision + 1;
      const res = this.db
        .prepare(
          `UPDATE agent_profiles
           SET name = ?, runtime_kind = ?, revision = ?, updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(input.name, input.runtimeKind, nextRevision, now, input.id, input.expectedRevision);
      if (Number(res.changes ?? 0) === 0) {
        const latest = this.getProfile(input.id);
        this.db.exec('ROLLBACK;');
        return { status: 'conflict', currentRevision: latest?.revision ?? existing.revision };
      }
      const profile: AgentProfile = {
        id: existing.id,
        name: input.name,
        runtimeKind: input.runtimeKind,
        revision: nextRevision,
      };
      const existingRole = this.getRole(existing.id);
      const role = buildTrustedRoleFromProfile(profile, existingRole);
      this.db
        .prepare('INSERT OR REPLACE INTO roles (id, json) VALUES (?, ?)')
        .run(role.id, JSON.stringify(role));
      const event = this.recordEvent({ type: 'profile.upserted', profile, role });

      // When switching BaseAgent (runtimeKind changed), clear stale model/reasoningEffort from
      // AgentGroup presets referencing this profile while preserving roleId, responsibility,
      // other members (including potentially conflicting members), and pure-rename presets.
      const groupEvents: QuestEvent[] = [];
      if (existing.runtimeKind !== input.runtimeKind) {
        const groups = this.getAgentGroups();
        const updateGroupStmt = this.db.prepare(
          'UPDATE agent_groups SET json = ?, updated_at = ? WHERE id = ?',
        );
        for (const group of groups) {
          let changed = false;
          const nextMembers = group.members.map((m) => {
            if (
              m.roleId === existing.id &&
              (m.model !== undefined || m.reasoningEffort !== undefined)
            ) {
              changed = true;
              return {
                roleId: m.roleId,
                ...(m.responsibility ? { responsibility: m.responsibility } : {}),
              };
            }
            return m;
          });
          if (changed) {
            const updatedGroup: AgentGroup = {
              ...group,
              members: nextMembers,
              updatedAt: now,
            };
            updateGroupStmt.run(JSON.stringify(updatedGroup), now, updatedGroup.id);
            groupEvents.push(this.recordEvent({ type: 'agent_group.upserted', group: updatedGroup }));
          }
        }
      }

      this.db.exec('COMMIT;');
      return {
        status: 'updated',
        profile,
        role,
        previousRuntimeKind: existing.runtimeKind,
        event,
        groupEvents,
      };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  getAgentGroups(): AgentGroup[] {
    const rows = this.db
      .prepare('SELECT json FROM agent_groups ORDER BY updated_at DESC')
      .all() as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as AgentGroup);
  }

  getAgentGroup(groupId: string): AgentGroup | undefined {
    const row = this.db.prepare('SELECT json FROM agent_groups WHERE id = ?').get(groupId) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as AgentGroup) : undefined;
  }

  upsertAgentGroup(group: AgentGroup): QuestEvent {
    group.updatedAt = Date.now();
    this.db
      .prepare('INSERT OR REPLACE INTO agent_groups (id, json, updated_at) VALUES (?, ?, ?)')
      .run(group.id, JSON.stringify(group), group.updatedAt);
    return this.recordEvent({ type: 'agent_group.upserted', group });
  }

  deleteAgentGroup(groupId: string): QuestEvent | null {
    const res = this.db.prepare('DELETE FROM agent_groups WHERE id = ?').run(groupId);
    if (!res.changes) return null;
    return this.recordEvent({ type: 'agent_group.deleted', groupId });
  }

  getTasks(): Task[] {
    const rows = this.db.prepare('SELECT json FROM tasks ORDER BY updated_at DESC').all() as { json: string }[];
    return rows.map((r) => {
      const parsed = JSON.parse(r.json) as Task;
      return {
        ...parsed,
        tags: Array.isArray(parsed.tags) ? parsed.tags : [],
        participants: parsed.participants ?? [],
        collaboration: normalizeTaskCollaboration(parsed.collaboration),
      };
    });
  }

  getTask(taskId: string): Task | undefined {
    const row = this.db.prepare('SELECT json FROM tasks WHERE id = ?').get(taskId) as { json: string } | undefined;
    if (!row) return undefined;
    const parsed = JSON.parse(row.json) as Task;
    return {
      ...parsed,
      tags: Array.isArray(parsed.tags) ? parsed.tags : [],
      participants: parsed.participants ?? [],
      collaboration: normalizeTaskCollaboration(parsed.collaboration),
    };
  }

  getLinks(): TaskLink[] {
    const rows = this.db
      .prepare('SELECT id, from_task_id, to_task_id, relation, created_at FROM task_links ORDER BY created_at ASC')
      .all() as Array<{
      id: string;
      from_task_id: string;
      to_task_id: string;
      relation: TaskLinkRelation;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      fromTaskId: r.from_task_id,
      toTaskId: r.to_task_id,
      relation: r.relation,
      createdAt: r.created_at,
    }));
  }

  createLink(fromTaskId: string, toTaskId: string, relation: TaskLinkRelation = 'spawns'): { link: TaskLink; event: QuestEvent } {
    const link: TaskLink = {
      id: `link-${randomUUID().slice(0, 8)}`,
      fromTaskId,
      toTaskId,
      relation,
      createdAt: Date.now(),
    };
    this.db
      .prepare('INSERT INTO task_links (id, from_task_id, to_task_id, relation, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(link.id, link.fromTaskId, link.toTaskId, link.relation, link.createdAt);
    const event = this.recordEvent({ type: 'link.created', link });
    return { link, event };
  }

  getSessions(): AgentSession[] {
    const rows = this.db.prepare('SELECT json FROM sessions').all() as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as AgentSession);
  }

  getTaskSessions(taskId: string): AgentSession[] {
    const rows = this.db.prepare('SELECT json FROM sessions WHERE task_id = ?').all(taskId) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as AgentSession);
  }

  getTaskMessages(taskId: string): ChannelMessage[] {
    const rows = this.db
      .prepare('SELECT json FROM messages WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as ChannelMessage);
  }

  getMessage(messageId: string): ChannelMessage | undefined {
    const row = this.db.prepare('SELECT json FROM messages WHERE id = ?').get(messageId) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as ChannelMessage) : undefined;
  }

  inspectLegacyDemoData(): LegacyDemoDataSummary {
    const fixtures = buildLegacyDemoSeedFixtures(0, '');
    const seedTaskById = new Map(fixtures.tasks.map((t) => [t.id, t]));
    const seedSessionsByTask = new Map<string, AgentSession[]>();
    for (const s of fixtures.sessions) {
      const list = seedSessionsByTask.get(s.taskId) ?? [];
      list.push(s);
      seedSessionsByTask.set(s.taskId, list);
    }
    const seedMessagesByTask = new Map<string, ChannelMessage[]>();
    for (const m of fixtures.messages) {
      const list = seedMessagesByTask.get(m.taskId) ?? [];
      list.push(m);
      seedMessagesByTask.set(m.taskId, list);
    }
    const defaultCollabJson = JSON.stringify(normalizeTaskCollaboration());

    const tasks = this.getTasks();
    const links = this.getLinks();
    const groups = this.getAgentGroups();
    const removableTasks: LegacyDemoTaskItem[] = [];
    const retainedTasks: LegacyDemoTaskItem[] = [];
    const removableTaskIdSet = new Set<string>();
    const demoTaskById = new Map<string, Task>();

    for (const task of tasks) {
      const expected = seedTaskById.get(task.id);
      if (!expected) continue;
      demoTaskById.set(task.id, task);

      const reasons: string[] = [];
      if (
        task.code !== expected.code ||
        task.title !== expected.title ||
        task.description !== expected.description ||
        task.status !== expected.status ||
        JSON.stringify(task.tags) !== JSON.stringify(expected.tags) ||
        JSON.stringify(task.workItem ?? null) !== JSON.stringify(expected.workItem ?? null)
      ) {
        reasons.push('任务标题、描述、状态、标签或关联工作项已被修改');
      }
      if (task.worktree) {
        reasons.push('已关联本地 Worktree');
      }
      if (JSON.stringify(normalizeTaskCollaboration(task.collaboration)) !== defaultCollabJson) {
        reasons.push('已修改任务协作配置或产生自动交接记录');
      }
      if (
        JSON.stringify(task.participants.map(normalizeParticipantForSeedCheck)) !==
        JSON.stringify(expected.participants.map(normalizeParticipantForSeedCheck))
      ) {
        reasons.push('任务参与者或分工已被修改');
      }
      if (
        JSON.stringify(normalizeStepsForSeedCheck(task.steps)) !==
        JSON.stringify(normalizeStepsForSeedCheck(expected.steps))
      ) {
        reasons.push('任务步骤已被修改');
      }
      if (
        JSON.stringify(normalizeArtifactsForSeedCheck(task.artifacts)) !==
        JSON.stringify(normalizeArtifactsForSeedCheck(expected.artifacts))
      ) {
        reasons.push('任务产物列表已被修改');
      }

      const actualSessions = this.getTaskSessions(task.id)
        .map(normalizeSessionForSeedCheck)
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      const expectedSessions = (seedSessionsByTask.get(task.id) ?? [])
        .map(normalizeSessionForSeedCheck)
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      if (JSON.stringify(actualSessions) !== JSON.stringify(expectedSessions)) {
        reasons.push('包含真实 Agent 会话、配置或状态变更');
      }

      const actualMessages = this.getTaskMessages(task.id)
        .map(normalizeMessageForSeedCheck)
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      const expectedMessages = (seedMessagesByTask.get(task.id) ?? [])
        .map(normalizeMessageForSeedCheck)
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      const deliveryCount = (
        this.db.prepare('SELECT COUNT(*) as c FROM message_deliveries WHERE task_id = ?').get(task.id) as {
          c: number;
        }
      ).c;
      if (deliveryCount > 0 || JSON.stringify(actualMessages) !== JSON.stringify(expectedMessages)) {
        reasons.push('包含非预设的真实对话、审批处理或投递记录');
      }

      const unexpectedLinks = links.filter(
        (l) =>
          (l.fromTaskId === task.id || l.toTaskId === task.id) &&
          !(l.id === LEGACY_DEMO_LINK_ID && l.fromTaskId === 'task-101' && l.toTaskId === 'task-102' && l.relation === 'spawns'),
      );
      if (unexpectedLinks.length > 0) {
        reasons.push('已关联到其他任务或包含自定义任务链关系');
      }

      if (reasons.length > 0) {
        retainedTasks.push({
          taskId: task.id,
          code: task.code,
          title: task.title,
          reason: reasons.join('；'),
        });
      } else {
        removableTasks.push({
          taskId: task.id,
          code: task.code,
          title: task.title,
        });
        removableTaskIdSet.add(task.id);
      }
    }

    // Protect referential integrity: any demo task linked to a retained/non-removable task MUST also be retained
    // so cleanup never deletes an upstream/downstream neighbor or leaves a dangling TaskLink.
    let changed = true;
    while (changed) {
      changed = false;
      for (const taskId of [...removableTaskIdSet]) {
        const linkedToRetained = links.some(
          (l) =>
            (l.fromTaskId === taskId && !removableTaskIdSet.has(l.toTaskId)) ||
            (l.toTaskId === taskId && !removableTaskIdSet.has(l.fromTaskId)),
        );
        if (linkedToRetained) {
          removableTaskIdSet.delete(taskId);
          const idx = removableTasks.findIndex((t) => t.taskId === taskId);
          if (idx !== -1) removableTasks.splice(idx, 1);
          const t = demoTaskById.get(taskId);
          if (t) {
            retainedTasks.push({
              taskId: t.id,
              code: t.code,
              title: t.title,
              reason: '与保留任务存在上下游关联（为保护任务链完整性已保留）',
            });
          }
          changed = true;
        }
      }
    }

    const demoRole = this.getRole(LEGACY_DEMO_ROLE_ID);
    const demoRolePresent = Boolean(demoRole);
    let removableDemoRole = false;
    let demoRoleRetainedReason: string | undefined;

    if (demoRolePresent) {
      const refReasons: string[] = [];
      const remainingTasks = tasks.filter((t) => !removableTaskIdSet.has(t.id));
      const refTaskCodes = remainingTasks
        .filter((t) => t.participants.some((p) => p.type === 'agent_role' && p.id === LEGACY_DEMO_ROLE_ID))
        .map((t) => t.code);
      if (refTaskCodes.length > 0) {
        refReasons.push(`任务 ${refTaskCodes.join('、')} 仍引用该历史成员`);
      }
      const remainingSessions = this.getSessions().filter((s) => !removableTaskIdSet.has(s.taskId));
      if (remainingSessions.some((s) => s.roleId === LEGACY_DEMO_ROLE_ID)) {
        refReasons.push('仍有保留任务包含该历史会话');
      }
      const refGroupNames = groups
        .filter((g) => g.members.some((m) => m.roleId === LEGACY_DEMO_ROLE_ID))
        .map((g) => g.name);
      if (refGroupNames.length > 0) {
        refReasons.push(`协作组预设「${refGroupNames.join('、')}」仍包含该成员`);
      }
      if (refReasons.length === 0) {
        removableDemoRole = true;
      } else {
        demoRoleRetainedReason = `${refReasons.join('；')}（历史记录与预设已保留，但正式环境已禁止继续运行 Mock）`;
      }
    }

    const hasLegacyDemoData =
      removableTasks.length > 0 || retainedTasks.length > 0 || demoRolePresent;

    return {
      hasLegacyDemoData,
      removableTasks,
      retainedTasks,
      removableDemoRole,
      demoRolePresent,
      ...(demoRoleRetainedReason ? { demoRoleRetainedReason } : {}),
    };
  }

  cleanupLegacyDemoData(): LegacyDemoCleanupResult {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const inspection = this.inspectLegacyDemoData();
      const removableTaskIds = inspection.removableTasks.map((t) => t.taskId);
      const removedSessionIds: string[] = [];
      const removedMessageIds: string[] = [];
      const removedLinkIds: string[] = [];

      for (const taskId of removableTaskIds) {
        const sessions = this.getTaskSessions(taskId);
        for (const s of sessions) removedSessionIds.push(s.id);
        const messages = this.getTaskMessages(taskId);
        for (const m of messages) removedMessageIds.push(m.id);

        this.db.prepare('DELETE FROM assistant_reports WHERE task_id = ?').run(taskId);
        this.db.prepare('DELETE FROM message_deliveries WHERE task_id = ?').run(taskId);
        this.db.prepare('DELETE FROM messages WHERE task_id = ?').run(taskId);
        this.db.prepare('DELETE FROM sessions WHERE task_id = ?').run(taskId);
        this.db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
      }

      if (removableTaskIds.length > 0) {
        const idSet = new Set(removableTaskIds);
        const links = this.getLinks();
        for (const link of links) {
          if (
            link.id === LEGACY_DEMO_LINK_ID ||
            idSet.has(link.fromTaskId) ||
            idSet.has(link.toTaskId)
          ) {
            if (idSet.has(link.fromTaskId) && idSet.has(link.toTaskId)) {
              this.db.prepare('DELETE FROM task_links WHERE id = ?').run(link.id);
              removedLinkIds.push(link.id);
            }
          }
        }
      }

      let removedDemoRole = false;
      if (inspection.removableDemoRole) {
        const res = this.db.prepare('DELETE FROM roles WHERE id = ?').run(LEGACY_DEMO_ROLE_ID);
        removedDemoRole = Number(res.changes ?? 0) > 0;
      }

      this.db.exec('COMMIT;');
      return {
        removedTaskIds: removableTaskIds,
        removedLinkIds,
        removedSessionIds,
        removedMessageIds,
        removedDemoRole,
        retainedTasks: inspection.retainedTasks,
        ...(inspection.demoRoleRetainedReason
          ? { demoRoleRetainedReason: inspection.demoRoleRetainedReason }
          : {}),
      };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  getSnapshot(extras?: {
    changeApprovalEnabled?: boolean;
    roles?: AgentRole[];
    profiles?: AgentProfile[];
    agentAvailability?: AgentAvailability[];
    legacyDemoData?: LegacyDemoDataSummary;
    bridges?: ChannelBridgeInfo[];
    gitlabConfig?: GitLabProviderConfigView;
  }): Snapshot {
    const tasks = this.getTasks();
    const messagesByTask: Record<string, ChannelMessage[]> = {};
    for (const t of tasks) {
      messagesByTask[t.id] = this.getTaskMessages(t.id);
    }
    return {
      seq: this.getCurrentSeq(),
      daemonVersion: DAEMON_VERSION,
      projects: this.getProjects(),
      tasks,
      links: this.getLinks(),
      roles: extras?.roles ?? this.getRoles(),
      profiles: extras?.profiles ?? this.getProfiles(),
      agentAvailability: extras?.agentAvailability ?? [],
      ...(extras?.legacyDemoData ? { legacyDemoData: extras.legacyDemoData } : {}),
      agentGroups: this.getAgentGroups(),
      sessions: this.getSessions(),
      bridges: extras?.bridges ?? [],
      gitlabConfig: extras?.gitlabConfig ?? {
        baseUrl: '',
        projectId: '',
        hasPersonalPat: false,
        roleBots: [],
      },
      messagesByTask,
      operationApprovals: this.listOperationApprovals(),
      assistant: this.getAssistantState(getAssistantRuntimeCapabilities(), extras?.changeApprovalEnabled),
    };
  }

  getEventsAfter(afterSeq: number): { events: QuestEvent[]; needsSnapshot: boolean } {
    const currentSeq = this.getCurrentSeq();
    if (afterSeq > currentSeq) return { events: [], needsSnapshot: true };
    if (afterSeq === currentSeq) return { events: [], needsSnapshot: false };
    const oldest = this.db.prepare('SELECT MIN(seq) as minSeq FROM events').get() as { minSeq: number | null };
    if (oldest.minSeq === null || afterSeq < oldest.minSeq - 1) {
      return { events: [], needsSnapshot: true };
    }
    const rows = this.db
      .prepare('SELECT json FROM events WHERE seq > ? ORDER BY seq ASC')
      .all(afterSeq) as { json: string }[];
    return {
      events: rows.map((r) => this.sanitizePersistedEvent(JSON.parse(r.json) as QuestEvent)),
      needsSnapshot: false,
    };
  }

  private sanitizeEventPayload<T extends QuestEventPayload>(payload: T): T {
    if (payload.type === 'operation_approval.updated') {
      return {
        ...payload,
        approval: sanitizeOperationApprovalTicket(payload.approval),
      };
    }
    if (payload.type === 'snapshot' && payload.snapshot.operationApprovals) {
      return {
        ...payload,
        snapshot: {
          ...payload.snapshot,
          operationApprovals: payload.snapshot.operationApprovals.map((t) =>
            sanitizeOperationApprovalTicket(t),
          ),
        },
      };
    }
    return payload;
  }

  private sanitizePersistedEvent(ev: QuestEvent): QuestEvent {
    if (ev.type === 'operation_approval.updated') {
      return {
        ...ev,
        approval: sanitizeOperationApprovalTicket(ev.approval),
      };
    }
    if (ev.type === 'snapshot' && ev.snapshot.operationApprovals) {
      return {
        ...ev,
        snapshot: {
          ...ev.snapshot,
          operationApprovals: ev.snapshot.operationApprovals.map((t) =>
            sanitizeOperationApprovalTicket(t),
          ),
        },
      };
    }
    return ev;
  }

  recordEvent(payload: QuestEventPayload): QuestEvent {
    const nextSeq = this.getCurrentSeq() + 1;
    const ts = this.now();
    const safePayload = this.sanitizeEventPayload(payload);
    const event: QuestEvent = { ...safePayload, seq: nextSeq, ts };
    this.db.prepare("UPDATE meta SET value = ? WHERE key = 'seq'").run(String(nextSeq));
    this.db.prepare('INSERT INTO events (seq, ts, json) VALUES (?, ?, ?)').run(nextSeq, ts, JSON.stringify(event));
    if (nextSeq > MAX_RETAINED_EVENTS) {
      this.db.prepare('DELETE FROM events WHERE seq <= ?').run(nextSeq - MAX_RETAINED_EVENTS);
    }
    return event;
  }

  getProjects(): Project[] {
    const rows = this.db
      .prepare('SELECT json FROM projects ORDER BY updated_at DESC')
      .all() as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as Project);
  }

  getProject(projectId: string): Project | undefined {
    const row = this.db.prepare('SELECT json FROM projects WHERE id = ?').get(projectId) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as Project) : undefined;
  }

  upsertProject(project: Project): QuestEvent {
    project.updatedAt = Date.now();
    this.db
      .prepare('INSERT OR REPLACE INTO projects (id, json, updated_at) VALUES (?, ?, ?)')
      .run(project.id, JSON.stringify(project), project.updatedAt);
    return this.recordEvent({ type: 'project.upserted', project });
  }

  createProject(input: {
    name: string;
    rootPath: string;
    isGitRepo: boolean;
    remoteUrl?: string;
    githubMergePolicy?: Project['githubMergePolicy'];
  }): { project: Project; event: QuestEvent } {
    const now = Date.now();
    const project: Project = {
      id: `proj-${randomUUID().slice(0, 8)}`,
      name: input.name,
      rootPath: input.rootPath,
      isGitRepo: input.isGitRepo,
      ...(input.remoteUrl ? { remoteUrl: input.remoteUrl } : {}),
      ...(input.githubMergePolicy
        ? { githubMergePolicy: input.githubMergePolicy, githubMergePolicyRevision: 1 }
        : {}),
      createdAt: now,
      updatedAt: now,
    };
    const event = this.upsertProject(project);
    return { project, event };
  }

  renameProject(projectId: string, name: string): { project: Project; event: QuestEvent } | null {
    const project = this.getProject(projectId);
    if (!project) return null;
    project.name = name;
    const event = this.upsertProject(project);
    return { project, event };
  }

  updateProjectMergePolicy(
    projectId: string,
    githubMergePolicy: NonNullable<Project['githubMergePolicy']>,
  ): { project: Project; event?: QuestEvent } | null {
    const project = this.getProject(projectId);
    if (!project) return null;
    const nextPolicy: NonNullable<Project['githubMergePolicy']> = {
      mode: githubMergePolicy.mode,
      ...(githubMergePolicy.mode === 'agent_profile' && githubMergePolicy.executorProfileId
        ? { executorProfileId: githubMergePolicy.executorProfileId }
        : {}),
    };
    const prev = project.githubMergePolicy;
    const unchanged =
      prev !== undefined
      && prev.mode === nextPolicy.mode
      && (prev.executorProfileId ?? undefined) === (nextPolicy.executorProfileId ?? undefined);
    if (unchanged) {
      // Idempotent same-value save does not bump policy revision or invalidate active approvals.
      return { project };
    }
    project.githubMergePolicy = nextPolicy;
    project.githubMergePolicyRevision = (project.githubMergePolicyRevision ?? 0) + 1;
    const event = this.upsertProject(project);
    return { project, event };
  }

  removeProject(projectId: string): {
    removed: boolean;
    projectId: string;
    detachedTaskIds: string[];
    events: QuestEvent[];
  } | null {
    const existing = this.getProject(projectId);
    if (!existing) return null;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
      const events: QuestEvent[] = [];
      const detachedTaskIds: string[] = [];
      const allTasks = this.getTasks();
      for (const task of allTasks) {
        if (task.projectId === projectId) {
          delete task.projectId;
          task.updatedAt = Date.now();
          this.db
            .prepare('INSERT OR REPLACE INTO tasks (id, json, updated_at) VALUES (?, ?, ?)')
            .run(task.id, JSON.stringify(task), task.updatedAt);
          detachedTaskIds.push(task.id);
          events.push(this.recordEvent({ type: 'task.upserted', task }));
        }
      }
      const allAssistantConvs = this.getAssistantConversations();
      for (const conv of allAssistantConvs) {
        if (conv.projectIds.includes(projectId)) {
          conv.projectIds = conv.projectIds.filter((id) => id !== projectId);
          conv.updatedAt = Date.now();
          this.db
            .prepare(
              `UPDATE assistant_conversations
               SET project_ids_json = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(JSON.stringify(conv.projectIds), conv.updatedAt, conv.id);
          events.push(this.recordEvent({ type: 'assistant.conversation_upserted', conversation: conv }));
        }
      }
      events.push(this.recordEvent({ type: 'project.deleted', projectId }));
      this.db.exec('COMMIT;');
      return { removed: true, projectId, detachedTaskIds, events };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  upsertTask(task: Task): QuestEvent {
    task.updatedAt = Date.now();
    this.db
      .prepare('INSERT OR REPLACE INTO tasks (id, json, updated_at) VALUES (?, ?, ?)')
      .run(task.id, JSON.stringify(task), task.updatedAt);
    return this.recordEvent({ type: 'task.upserted', task });
  }

  createTask(input: {
    projectId?: string;
    tags?: string[];
    title: string;
    description: string;
    cwd?: string;
    worktreeRequired?: boolean;
    participants?: TaskParticipant[];
    memberProfiles?: AgentProfile[];
    inheritedArtifacts?: Task['artifacts'];
  }): { task: Task; event: QuestEvent } {
    const now = Date.now();
    const shortNum = Math.floor(200 + Math.random() * 799);
    const id = `task-${randomUUID().slice(0, 8)}`;
    const task: Task = {
      id,
      code: `#${shortNum}`,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.worktreeRequired ? { worktreeRequired: true } : {}),
      tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean),
      title: input.title,
      description: input.description,
      status: 'todo',
      cwd: input.cwd ?? process.cwd(),
      participants: input.participants ?? [{ type: 'human', id: 'human-a', name: '你' }],
      ...(input.memberProfiles && input.memberProfiles.length > 0
        ? { memberProfiles: input.memberProfiles.map((p) => ({ ...p })) }
        : {}),
      steps: [
        { id: `step-${randomUUID().slice(0, 6)}`, title: '初始化任务上下文', status: 'done', updatedAt: now },
        { id: `step-${randomUUID().slice(0, 6)}`, title: '等待成员或 Bot 执行', status: 'pending', updatedAt: now },
      ],
      artifacts: (input.inheritedArtifacts ?? []).map((a) => ({
        ...a,
        id: `art-${randomUUID().slice(0, 8)}`,
        taskId: id,
        label: a.label.includes('继承') ? a.label : `${a.label} (继承)`,
      })),
      collaboration: normalizeTaskCollaboration(),
      createdAt: now,
      updatedAt: now,
    };
    const event = this.upsertTask(task);
    return { task, event };
  }

  assignTaskProject(
    taskId: string,
    projectId: string | null,
    defaultCwdIfUnset?: string,
  ): { task: Task; event: QuestEvent } | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    if (projectId) {
      task.projectId = projectId;
      // Preserve any existing explicit cwd/worktree to avoid disrupting running or established tasks;
      // only materialize project rootPath for legacy tasks that had no cwd recorded.
      if (!task.cwd && defaultCwdIfUnset) {
        task.cwd = defaultCwdIfUnset;
      }
    } else {
      delete task.projectId;
    }
    const event = this.upsertTask(task);
    return { task, event };
  }

  updateTaskStatus(taskId: string, status: TaskStatus): { task: Task; event: QuestEvent } | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    task.status = status;
    const event = this.upsertTask(task);
    return { task, event };
  }

  upsertSession(session: AgentSession): QuestEvent {
    session.updatedAt = Date.now();
    this.db
      .prepare('INSERT OR REPLACE INTO sessions (id, task_id, json) VALUES (?, ?, ?)')
      .run(session.id, session.taskId, JSON.stringify(session));
    return this.recordEvent({ type: 'session.upserted', session });
  }

  appendMessage(message: ChannelMessage): QuestEvent {
    this.db
      .prepare('INSERT OR REPLACE INTO messages (id, task_id, created_at, json) VALUES (?, ?, ?, ?)')
      .run(message.id, message.taskId, message.createdAt, JSON.stringify(message));
    return this.recordEvent({ type: 'message.appended', message });
  }

  private nextDeliverySeq(): number {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'delivery_seq'").get() as
      | { value: string }
      | undefined;
    const next = Number(row?.value ?? '0') + 1;
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('delivery_seq', ?)").run(String(next));
    return next;
  }

  appendMessageWithDeliveries(message: ChannelMessage): QuestEvent {
    this.db.exec('SAVEPOINT append_message;');
    try {
      this.db
        .prepare('INSERT OR REPLACE INTO messages (id, task_id, created_at, json) VALUES (?, ?, ?, ?)')
        .run(message.id, message.taskId, message.createdAt, JSON.stringify(message));
      for (const d of message.deliveries ?? []) {
        const order = this.nextDeliverySeq();
        this.db
          .prepare(
            'INSERT OR REPLACE INTO message_deliveries (id, message_id, task_id, role_id, status, seq_order, created_at, updated_at, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(d.id, d.messageId, d.taskId, d.roleId, d.status, order, d.createdAt, d.updatedAt, JSON.stringify(d));
      }
      const event = this.recordEvent({ type: 'message.appended', message });
      this.db.exec('RELEASE append_message;');
      return event;
    } catch (err) {
      this.db.exec('ROLLBACK TO append_message; RELEASE append_message;');
      throw err;
    }
  }

  getDelivery(deliveryId: string): ChannelMessageDelivery | undefined {
    const row = this.db.prepare('SELECT json FROM message_deliveries WHERE id = ?').get(deliveryId) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as ChannelMessageDelivery) : undefined;
  }

  getNextQueuedDeliveryOrder(taskId: string): number | undefined {
    const row = this.db
      .prepare("SELECT seq_order FROM message_deliveries WHERE task_id = ? AND status = 'queued' ORDER BY seq_order LIMIT 1")
      .get(taskId) as { seq_order: number } | undefined;
    return row?.seq_order;
  }

  getNextQueuedDelivery(taskId: string): ChannelMessageDelivery | undefined {
    const row = this.db
      .prepare("SELECT json FROM message_deliveries WHERE task_id = ? AND status = 'queued' ORDER BY seq_order ASC LIMIT 1")
      .get(taskId) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as ChannelMessageDelivery) : undefined;
  }

  updateDelivery(
    deliveryId: string,
    mutate: (delivery: ChannelMessageDelivery) => void,
    options?: { bumpQueueOrder?: boolean },
  ): { message: ChannelMessage; delivery: ChannelMessageDelivery; event: QuestEvent } | null {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.db.prepare('SELECT json, seq_order FROM message_deliveries WHERE id = ?').get(deliveryId) as
        | { json: string; seq_order: number }
        | undefined;
      if (!row) {
        this.db.exec('ROLLBACK;');
        return null;
      }
      const delivery = JSON.parse(row.json) as ChannelMessageDelivery;
      mutate(delivery);
      delivery.updatedAt = Date.now();
      const seqOrder = options?.bumpQueueOrder ? this.nextDeliverySeq() : row.seq_order;

      this.db
        .prepare(
          'UPDATE message_deliveries SET status = ?, seq_order = ?, updated_at = ?, json = ? WHERE id = ?',
        )
        .run(delivery.status, seqOrder, delivery.updatedAt, JSON.stringify(delivery), delivery.id);

      const msg = this.getMessage(delivery.messageId);
      if (!msg) {
        this.db.exec('ROLLBACK;');
        return null;
      }
      const deliveries = Array.isArray(msg.deliveries) ? [...msg.deliveries] : [];
      const idx = deliveries.findIndex((d) => d.id === delivery.id);
      if (idx === -1) deliveries.push(delivery);
      else deliveries[idx] = delivery;
      msg.deliveries = deliveries;

      this.db
        .prepare('UPDATE messages SET json = ? WHERE id = ?')
        .run(JSON.stringify(msg), msg.id);

      const event = this.recordEvent({ type: 'message.updated', message: msg });
      this.db.exec('COMMIT;');
      return { message: msg, delivery, event };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  reconcileInFlightOnStartup(): QuestEvent[] {
    const rows = this.db
      .prepare("SELECT id, status FROM message_deliveries WHERE status IN ('delivering', 'queued') ORDER BY seq_order ASC")
      .all() as Array<{ id: string; status: string }>;
    const events: QuestEvent[] = [];
    for (const row of rows) {
      const res = this.updateDelivery(row.id, (d) => {
        const wasDelivering = row.status === 'delivering';
        d.status = 'pending_reconcile';
        d.statusDetail = wasDelivering
          ? '服务重启时正在执行，结果待确认，未自动重放'
          : '服务重启，排队投递待确认，未自动执行';
      });
      if (res) events.push(res.event);
    }
    return events;
  }

  // A runtime approval requires the live callback. Never fall through to legacy task completion after restart.
  expireRuntimeApprovals(): QuestEvent[] {
    const rows = this.db.prepare(`SELECT id, task_id FROM messages
      WHERE json_extract(json, '$.kind') = 'approval' AND json_extract(json, '$.approval.status') = 'pending'`)
      .all() as { id: string; task_id: string }[];
    return this.commitAssistantChanges(emit => {
      for (const row of rows) {
        // Pre-M3.6.4 runtime IDs used eight hex digits. Preserve unrelated legacy fixtures.
        if (!row.id.startsWith('msg-runtime-') && !/^msg-[0-9a-f]{8}$/.test(row.id)) continue;
        const update = this.updateApproval(row.task_id, row.id, false, '服务已重启，原审批回合已结束');
        if (update) emit(update.event);
      }
    });
  }

  updateApproval(
    taskId: string,
    messageId: string,
    approved: boolean,
    note?: string,
  ): { message: ChannelMessage; event: QuestEvent } | null {
    const msg = this.getMessage(messageId);
    if (!msg || msg.taskId !== taskId || !msg.approval) return null;
    const approval: ApprovalRequest = {
      ...msg.approval,
      status: approved ? 'approved' : 'rejected',
      resolvedAt: Date.now(),
      ...(note ? { note } : {}),
    };
    msg.approval = approval;
    this.db
      .prepare('INSERT OR REPLACE INTO messages (id, task_id, created_at, json) VALUES (?, ?, ?, ?)')
      .run(msg.id, msg.taskId, msg.createdAt, JSON.stringify(msg));
    const event = this.recordEvent({
      type: 'approval.updated',
      taskId,
      messageId,
      approval,
    });
    return { message: msg, event };
  }

  // ==========================================================================
  // M3.6.2 Personal Assistant Persistence
  // ==========================================================================

  getAssistantConfig(): AssistantConfig | null {
    const row = this.db
      .prepare('SELECT id, profile_json, configured_at, updated_at FROM assistant_config LIMIT 1')
      .get() as
      | { id: string; profile_json: string; configured_at: number; updated_at: number }
      | undefined;
    if (!row) return null;
    const profile = JSON.parse(row.profile_json) as AgentProfile;
    return {
      profileId: row.id,
      profile,
      configuredAt: Number(row.configured_at),
      updatedAt: Number(row.updated_at),
    };
  }

  saveAssistantConfig(config: AssistantConfig): QuestEvent {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO assistant_config (id, profile_json, configured_at, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        config.profileId,
        JSON.stringify(config.profile),
        config.configuredAt,
        config.updatedAt,
      );
    return this.recordEvent({ type: 'assistant.config_updated', config });
  }

  getAssistantConversations(): AssistantConversation[] {
    const rows = this.db
      .prepare(
        `SELECT id, kind, title, project_ids_json, status, archived_at, created_at, updated_at
         FROM assistant_conversations
         ORDER BY CASE WHEN kind = 'default' THEN 0 ELSE 1 END, updated_at DESC`,
      )
      .all() as Array<{
      id: string;
      kind: 'default' | 'topic';
      title: string;
      project_ids_json: string;
      status: 'active' | 'archived';
      archived_at: number | null;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      title: row.title,
      projectIds: JSON.parse(row.project_ids_json) as string[],
      status: row.status,
      ...(row.archived_at != null ? { archivedAt: Number(row.archived_at) } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }));
  }

  getAssistantConversation(conversationId: string): AssistantConversation | undefined {
    const row = this.db
      .prepare(
        `SELECT id, kind, title, project_ids_json, status, archived_at, created_at, updated_at
         FROM assistant_conversations
         WHERE id = ?`,
      )
      .get(conversationId) as
      | {
          id: string;
          kind: 'default' | 'topic';
          title: string;
          project_ids_json: string;
          status: 'active' | 'archived';
          archived_at: number | null;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      projectIds: JSON.parse(row.project_ids_json) as string[],
      status: row.status,
      ...(row.archived_at != null ? { archivedAt: Number(row.archived_at) } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  upsertAssistantConversation(conversation: AssistantConversation): QuestEvent {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO assistant_conversations
         (id, kind, title, project_ids_json, status, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        conversation.id,
        conversation.kind,
        conversation.title,
        JSON.stringify(conversation.projectIds),
        conversation.status,
        conversation.archivedAt ?? null,
        conversation.createdAt,
        conversation.updatedAt,
      );
    return this.recordEvent({ type: 'assistant.conversation_upserted', conversation });
  }

  getAssistantSessions(): AgentSession[] {
    const rows = this.db.prepare('SELECT json FROM assistant_sessions').all() as Array<{ json: string }>;
    return rows.map((row) => JSON.parse(row.json) as AgentSession);
  }

  getAssistantSession(conversationId: string): AgentSession | undefined {
    const row = this.db
      .prepare('SELECT json FROM assistant_sessions WHERE conversation_id = ?')
      .get(conversationId) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as AgentSession) : undefined;
  }

  upsertAssistantSession(session: AgentSession): QuestEvent {
    session.updatedAt = Date.now();
    this.db
      .prepare('INSERT OR REPLACE INTO assistant_sessions (id, conversation_id, json) VALUES (?, ?, ?)')
      .run(session.id, session.taskId, JSON.stringify(session));
    return this.recordEvent({ type: 'assistant.session_upserted', session });
  }

  getAssistantMessage(conversationId: string, messageId: string): ChannelMessage | undefined {
    const row = this.db.prepare('SELECT json FROM assistant_messages WHERE conversation_id = ? AND id = ?')
      .get(conversationId, messageId) as { json: string } | undefined;
    return row && JSON.parse(row.json) as ChannelMessage;
  }

  getAssistantMessages(conversationId: string): ChannelMessage[] {
    const rows = this.db
      .prepare('SELECT json FROM assistant_messages WHERE conversation_id = ? ORDER BY created_at ASC')
      .all(conversationId) as Array<{ json: string }>;
    return rows.map((row) => JSON.parse(row.json) as ChannelMessage);
  }

  appendAssistantMessage(message: ChannelMessage): QuestEvent {
    this.db
      .prepare('INSERT OR REPLACE INTO assistant_messages (id, conversation_id, created_at, json) VALUES (?, ?, ?, ?)')
      .run(message.id, message.taskId, message.createdAt, JSON.stringify(message));
    return this.recordEvent({ type: 'assistant.message_appended', message });
  }

  updateAssistantMessage(message: ChannelMessage): QuestEvent {
    this.db
      .prepare('INSERT OR REPLACE INTO assistant_messages (id, conversation_id, created_at, json) VALUES (?, ?, ?, ?)')
      .run(message.id, message.taskId, message.createdAt, JSON.stringify(message));
    return this.recordEvent({ type: 'assistant.message_updated', message });
  }

  getTaskReportSources(taskId: string) {
    const approvals = this.db.prepare(`SELECT json FROM messages
      WHERE task_id = ? AND json_extract(json, '$.kind') = 'approval' ORDER BY rowid`)
      .all(taskId) as { json: string }[];
    // Insertion order survives clock skew and late delivery updates.
    const latest = this.db.prepare(`SELECT json FROM messages WHERE task_id = ? AND
      (json_extract(json, '$.kind') = 'agent' OR json_array_length(json, '$.deliveries') > 0)
      ORDER BY rowid DESC LIMIT 1`).get(taskId) as { json: string } | undefined;
    const unknown = this.db.prepare(`SELECT message_id FROM message_deliveries
      WHERE task_id = ? AND status = 'pending_reconcile' ORDER BY seq_order LIMIT 1`)
      .get(taskId) as { message_id: string } | undefined;
    return {
      approvals: approvals.map(row => JSON.parse(row.json) as ChannelMessage),
      latest: latest && JSON.parse(latest.json) as ChannelMessage,
      unknown: unknown?.message_id,
    };
  }

  getTaskDispatch(taskId: string): AssistantDispatch | undefined {
    const row = this.db.prepare("SELECT json FROM assistant_dispatches WHERE json_extract(json, '$.taskId') = ?")
      .get(taskId) as { json: string } | undefined;
    return row && JSON.parse(row.json) as AssistantDispatch;
  }

  hasActiveHumanSession(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM human_sessions WHERE id = ? AND revoked_at IS NULL').get(id);
  }

  listChanges(): StoredChange[] {
    const rows = this.db.prepare('SELECT json FROM change_approvals ORDER BY rowid').all() as { json: string }[];
    return rows.map(row => JSON.parse(row.json) as StoredChange);
  }

  getChange(id: string): StoredChange | undefined {
    const row = this.db.prepare('SELECT json FROM change_approvals WHERE id = ?').get(id) as { json: string } | undefined;
    return row && JSON.parse(row.json) as StoredChange;
  }

  findChangeRequest(key: string) {
    return this.db.prepare('SELECT fingerprint, change_id AS id FROM change_requests WHERE key = ?')
      .get(key) as { fingerprint: string; id: string } | undefined;
  }

  bindChangeRequest(request: ChangeRequest, id: string): void {
    this.db.prepare('INSERT INTO change_requests (key, fingerprint, change_id) VALUES (?, ?, ?)')
      .run(request.key, request.fingerprint, id);
  }

  // Called inside commitAssistantChanges. A racing worker must never dispatch a second write.
  saveChange(row: StoredChange): QuestEvent {
    const { change } = row;
    const result = this.db.prepare(`INSERT INTO change_approvals (id, url, revision, json) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, json = excluded.json
      WHERE change_approvals.revision = excluded.revision - 1`)
      .run(change.id, change.url, change.revision, JSON.stringify(row));
    if (!result.changes) throw new Error('change_revision_conflict');
    return this.recordEvent({ type: 'assistant.change_approval_upserted', change });
  }

  getAssistantReports(filter?: { taskId: string } | { pending: true }): AssistantReport[] {
    const query = !filter ? 'ORDER BY rowid' : 'taskId' in filter
      ? 'WHERE task_id = ? ORDER BY rowid' : 'WHERE pending > 0 ORDER BY pending, rowid';
    const rows = this.db.prepare(`SELECT json FROM assistant_reports ${query}`)
      .all(...(filter && 'taskId' in filter ? [filter.taskId] : [])) as { json: string }[];
    return rows.map(row => JSON.parse(row.json) as AssistantReport);
  }

  getAssistantReport(id: string): AssistantReport | undefined {
    const row = this.db.prepare('SELECT json FROM assistant_reports WHERE id = ?').get(id) as
      { json: string } | undefined;
    return row && JSON.parse(row.json) as AssistantReport;
  }

  matchesReportBinding(id: string, binding: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM assistant_reports WHERE id = ? AND binding = ?').get(id, binding));
  }

  saveAssistantReport(report: AssistantReport, notify: boolean, binding?: string): QuestEvent {
    // Use the upsert event sequence, including when an older progress row becomes blocked.
    const pending = notify ? this.getCurrentSeq() + 1 : 0;
    this.db.prepare(`INSERT INTO assistant_reports (id, task_id, pending, binding, json) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET pending = excluded.pending, binding = COALESCE(excluded.binding, binding),
      json = excluded.json`).run(report.id, report.taskId ?? null, pending, binding ?? null, JSON.stringify(report));
    return this.recordEvent({ type: 'assistant.report_upserted', report });
  }

  markReportNotified(id: string): void {
    this.db.prepare('UPDATE assistant_reports SET pending = 0 WHERE id = ?').run(id);
  }

  getAssistantDispatches(): AssistantDispatch[] {
    const rows = this.db.prepare('SELECT json FROM assistant_dispatches ORDER BY rowid').all() as { json: string }[];
    return rows.map(row => JSON.parse(row.json) as AssistantDispatch);
  }

  getDispatchForApproval(approvalId: string): AssistantDispatch | undefined {
    const row = this.db.prepare('SELECT json FROM assistant_dispatches WHERE approval_id = ?').get(approvalId) as
      | { json: string }
      | undefined;
    return row && JSON.parse(row.json) as AssistantDispatch;
  }

  getAssistantDispatch(id: string): AssistantDispatch | undefined {
    const row = this.db.prepare('SELECT json FROM assistant_dispatches WHERE id = ?').get(id) as
      | { json: string }
      | undefined;
    return row && JSON.parse(row.json) as AssistantDispatch;
  }

  // Only publish events after all related writes are durable.
  commitAssistantChanges(write: (emit: (event: QuestEvent) => void) => void): QuestEvent[] {
    const events: QuestEvent[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      write(event => events.push(event));
      this.db.exec('COMMIT');
      return events;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  saveAssistantDispatch(dispatch: AssistantDispatch): QuestEvent {
    this.db.prepare(
      `INSERT INTO assistant_dispatches (id, approval_id, json) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET json = excluded.json`,
    ).run(dispatch.id, dispatch.approvalId, JSON.stringify(dispatch));
    return this.recordEvent({ type: 'assistant.dispatch_upserted', dispatch });
  }

  getAssistantState(capabilities: AssistantRuntimeCapability[], changeApprovalEnabled = false): AssistantState {
    const conversations = this.getAssistantConversations();
    const messagesByConversation: Record<string, ChannelMessage[]> = {};
    for (const conv of conversations) {
      messagesByConversation[conv.id] = this.getAssistantMessages(conv.id);
    }
    return {
      config: this.getAssistantConfig(),
      reports: this.getAssistantReports(),
      changeApprovalEnabled,
      changeApprovals: this.listChanges().map(row => row.change),
      dispatches: this.getAssistantDispatches(),
      capabilities,
      conversations,
      sessions: this.getAssistantSessions(),
      messagesByConversation,
    };
  }

  recoverInterruptedAssistantSessions(): QuestEvent[] {
    const events: QuestEvent[] = [];
    for (const session of this.getAssistantSessions()) {
      if (session.status === 'working' || session.activeTurnId) {
        session.activeTurnId = undefined;
        session.status = 'idle';
        session.statusDetail = '服务已重启，等待下次对话恢复会话';
        events.push(this.upsertAssistantSession(session));
      }
    }
    return events;
  }
}
