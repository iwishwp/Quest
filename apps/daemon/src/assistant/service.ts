import { createHash, randomUUID } from 'node:crypto';
import type http from 'node:http';
import type {
  AgentModelOption,
  AgentRole,
  AgentRoleModelsResponse,
  AgentSession,
  AssistantConfig,
  AssistantConversation,
  ChannelMessage,
  ChannelMessageQuote,
  CreateAssistantTopicInput,
  QuestEvent,
  ReopenAssistantSessionInput,
  SendAssistantMessageInput,
  SetupAssistantInput,
  Task,
  UpdateAssistantConversationInput,
  UpdateAssistantProfileInput,
  UpdateAssistantSessionConfigInput,
} from '@quest/protocol';
import type { AgentRuntime, LiveAgentHandle } from '../runtime/types.js';
import { buildTrustedRoleFromProfile, type QuestStore } from '../store.js';
import {
  assertAssistantRuntimeSupported,
  getAssistantRuntimeCapabilities,
  PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID,
  PERSONAL_ASSISTANT_DEFAULT_NAME,
  PERSONAL_ASSISTANT_DEFAULT_TITLE,
  PERSONAL_ASSISTANT_PROFILE_ID,
  resolveAssistantIsolatedCwd,
} from './runtime-policy.js';

export interface PersonalAssistantServiceDeps {
  changeApprovalEnabled?: boolean;
  store: QuestStore;
  onIdle: () => void;
  reportContext: (req: http.IncomingMessage, conversation: AssistantConversation, id: string) => string;
  runtimes: Partial<Record<AgentRole['runtimeKind'], AgentRuntime>>;
  broadcast: (event: QuestEvent) => void;
  sendJson: (res: http.ServerResponse, status: number, payload: unknown) => void;
  readJsonBody: <T>(req: http.IncomingMessage) => Promise<T>;
}

interface ActiveAssistantRun {
  startupId: string;
  cancelled: boolean;
}

function sanitizeRecoveryError(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? '未知错误');
  const firstLine = text.split('\n')[0]?.trim() || '原生会话恢复失败';
  return firstLine.length > 240 ? firstLine.slice(0, 240) + '…' : firstLine;
}

function buildConversationPrompt(content: string, quotes: ChannelMessageQuote[]): string {
  if (quotes.length === 0) return content;
  const quoteLines = quotes.map(
    (q) => `> [${q.authorName}] ${q.excerpt}`,
  );
  return `${quoteLines.join('\n')}\n\n${content}`;
}

function canonicalizeForFingerprint(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForFingerprint);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalizeForFingerprint(v);
    }
    return out;
  }
  return value;
}

function computeAssistantIdempotencyFingerprint(
  operation: 'assistant.setup' | 'assistant.topic.create' | 'assistant.message.send',
  targetId: string,
  params: Record<string, unknown>,
): string {
  const canonical = canonicalizeForFingerprint({ operation, targetId, params });
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export class PersonalAssistantService {
  private readonly store: QuestStore;
  private readonly runtimes: Partial<Record<AgentRole['runtimeKind'], AgentRuntime>>;
  private readonly broadcast: (event: QuestEvent) => void;
  private readonly sendJson: (res: http.ServerResponse, status: number, payload: unknown) => void;
  private readonly readJsonBody: <T>(req: http.IncomingMessage) => Promise<T>;

  private readonly liveHandles = new Map<string, LiveAgentHandle>();
  private readonly activeRuns = new Map<string, ActiveAssistantRun>();
  private readonly lifecycleLocks = new Map<string, 'turn' | 'retry_resume' | 'reopen' | 'archive'>();
  private modelCache: { key: string; response: AgentRoleModelsResponse; cachedAt: number } | null = null;
  private closed = false;

  constructor(private readonly deps: PersonalAssistantServiceDeps) {
    this.store = deps.store;
    this.runtimes = deps.runtimes;
    this.broadcast = deps.broadcast;
    this.sendJson = deps.sendJson;
    this.readJsonBody = deps.readJsonBody;
    for (const ev of this.store.recoverInterruptedAssistantSessions()) {
      this.broadcast(ev);
    }
  }

  stopAll(): void {
    this.closed = true;
    for (const run of this.activeRuns.values()) {
      run.cancelled = true;
    }
    for (const handle of this.liveHandles.values()) {
      handle.stop();
    }
    this.liveHandles.clear();
    this.activeRuns.clear();
    this.lifecycleLocks.clear();
  }

  get busy(): boolean {
    return this.lifecycleLocks.size > 0 || this.activeRuns.size > 0;
  }

  private isConversationBusy(conversationId: string): boolean {
    return this.lifecycleLocks.has(conversationId) || this.activeRuns.has(conversationId);
  }

  private checkAssistantIdempotency<T>(
    clientMsgId: string,
    fingerprint: string,
  ): { kind: 'miss' } | { kind: 'replay'; response: T } | { kind: 'conflict' } {
    const key = `assistant:${clientMsgId}`;
    const entry = this.store.getIdempotentEntry<T>(key);
    if (!entry) return { kind: 'miss' };
    if (entry.fingerprint && entry.fingerprint === fingerprint) {
      return { kind: 'replay', response: entry.response };
    }
    return { kind: 'conflict' };
  }

  private saveAssistantIdempotency(clientMsgId: string, response: unknown, fingerprint: string): void {
    this.store.saveIdempotent(`assistant:${clientMsgId}`, response, fingerprint);
  }

  private buildAssistantRole(config: AssistantConfig): AgentRole {
    return buildTrustedRoleFromProfile(config.profile);
  }

  private buildSyntheticTask(conv: AssistantConversation, role: AgentRole): Task {
    const isolatedCwd = resolveAssistantIsolatedCwd(this.store.dbPath);
    return {
      id: conv.id,
      code: conv.kind === 'default' ? 'ASSISTANT' : 'TOPIC',
      tags: [],
      title: conv.title,
      description: '',
      status: 'in_progress',
      cwd: isolatedCwd,
      participants: [
        { type: 'human', id: 'human-local', name: '你' },
        { type: 'agent_role', id: role.id, name: role.name },
      ],
      steps: [],
      artifacts: [],
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
    };
  }

  private validateProjectIds(rawIds: unknown): { ok: true; projectIds: string[] } | { ok: false; status: number; error: string } {
    if (rawIds === undefined) return { ok: true, projectIds: [] };
    if (!Array.isArray(rawIds)) {
      return { ok: false, status: 400, error: 'invalid_project_ids: projectIds 必须是字符串数组' };
    }
    const deduped: string[] = [];
    for (const item of rawIds) {
      if (typeof item !== 'string' || !item.trim()) {
        return { ok: false, status: 400, error: 'invalid_project_ids: 项目 ID 不能为空' };
      }
      const id = item.trim();
      if (!deduped.includes(id)) {
        if (!this.store.getProject(id)) {
          return { ok: false, status: 404, error: `project_not_found: 未找到关联项目 ${id}` };
        }
        deduped.push(id);
      }
    }
    return { ok: true, projectIds: deduped };
  }

  private getOrCreateSession(conv: AssistantConversation, config: AssistantConfig): AgentSession {
    const existing = this.store.getAssistantSession(conv.id);
    if (existing) return existing;
    const created: AgentSession = {
      id: `sess-${conv.id}-${config.profile.id}`,
      taskId: conv.id,
      roleId: config.profile.id,
      roleName: config.profile.name,
      runtimeKind: config.profile.runtimeKind,
      status: 'idle',
      updatedAt: Date.now(),
    };
    this.broadcast(this.store.upsertAssistantSession(created));
    return created;
  }

  private async ensureLiveHandle(
    conv: AssistantConversation,
    config: AssistantConfig,
  ): Promise<{ session: AgentSession; handle: LiveAgentHandle }> {
    let session = this.getOrCreateSession(conv, config);
    const role = this.buildAssistantRole(config);
    // Double-check runtime policy before ever attempting to start a runtime.
    assertAssistantRuntimeSupported(role.runtimeKind);

    const existingHandle = this.liveHandles.get(conv.id);
    if (existingHandle && (existingHandle.isAlive?.() ?? true)) {
      await existingHandle.setModelConfig?.({
        model: session.model,
        reasoningEffort: session.reasoningEffort,
      });
      return { session, handle: existingHandle };
    }
    if (existingHandle) {
      existingHandle.stop();
      this.liveHandles.delete(conv.id);
    }

    if (session.externalSessionId && session.runtimeKind !== role.runtimeKind) {
      const reason = `INCOMPATIBLE_SESSION_RUNTIME: 原生会话所属基座（${session.runtimeKind}）与当前个人助理基座（${role.runtimeKind}）不兼容，已保留历史，请确认后重开新会话`;
      session.activeTurnId = undefined;
      session.status = 'error';
      session.recoveryError = reason;
      session.statusDetail = reason;
      this.broadcast(this.store.upsertAssistantSession(session));
      throw new Error(reason);
    }

    const runtime = this.runtimes[role.runtimeKind];
    if (!runtime) {
      throw new Error(`runtime_not_available: 运行时 ${role.runtimeKind} 不可用`);
    }

    let activeStreamingMsgId: string | null = null;
    const updateSession = (mutate: (current: AgentSession) => void): AgentSession => {
      const current = this.store.getAssistantSession(conv.id) ?? session;
      mutate(current);
      session = current;
      this.broadcast(this.store.upsertAssistantSession(current));
      return current;
    };

    const attemptingResume = Boolean(session.externalSessionId);
    const taskForRuntime = this.buildSyntheticTask(conv, role);

    const activeRun = this.activeRuns.get(conv.id);
    if (activeRun && role.runtimeKind === 'codex') {
      updateSession((current) => {
        current.activeTurnId = activeRun.startupId;
        current.status = 'working';
        current.statusDetail = attemptingResume ? '正在恢复个人助理会话…' : '正在启动个人助理…';
      });
    }

    let handleStarted = false;
    let handle: LiveAgentHandle | undefined;
    try {
      handle = await runtime.start(
        taskForRuntime,
        role,
        {
          onStatus: (status, detail, turnId) => {
            if (this.closed) return;
            const run = this.activeRuns.get(conv.id);
            const nextActiveTurnId = turnId ?? (status === 'working' ? run?.startupId : undefined);
            if (turnId && run?.cancelled) {
              void this.liveHandles.get(conv.id)?.interrupt?.(turnId).catch(() => {});
            }
            const safeDetail =
              status === 'error'
                ? sanitizeRecoveryError(detail)
                : detail;
            updateSession((current) => {
              current.roleName = role.name;
              current.activeTurnId = nextActiveTurnId;
              current.status = status;
              current.statusDetail = safeDetail;
            });
          },
          onExternalSessionId: (extId) => {
            if (this.closed) return;
            updateSession((current) => {
              current.roleName = role.name;
              current.runtimeKind = role.runtimeKind;
              current.externalSessionId = extId;
              current.recoveryError = undefined;
            });
          },
          onProcess: (summary) => {
            if (this.closed) return;
            const procMsg: ChannelMessage = {
              id: `msg-${randomUUID().slice(0, 8)}`,
              taskId: conv.id,
              channelId: `ch-${conv.id}`,
              authorId: role.id,
              authorName: role.name,
              kind: 'process',
              content: summary,
              processSummary: summary,
              createdAt: Date.now(),
            };
            this.broadcast(this.store.appendAssistantMessage(procMsg));
          },
          onDelta: (delta) => {
            if (this.closed) return;
            if (!activeStreamingMsgId) {
              activeStreamingMsgId = `stream-${randomUUID().slice(0, 8)}`;
            }
            this.broadcast({
              type: 'assistant.message_delta',
              conversationId: conv.id,
              messageId: activeStreamingMsgId,
              delta,
              roleId: role.id,
              authorName: role.name,
              seq: this.store.getCurrentSeq(),
              ts: Date.now(),
            });
          },
          onApprovalRequest: async () => {
            // Personal assistant MUST NOT approve shell or business writes via interactive approvals.
            return false;
          },
          onExit: () => {
            if (handle && this.liveHandles.get(conv.id) === handle) {
              this.liveHandles.delete(conv.id);
            }
          },
        },
        session.externalSessionId,
        {
          model: session.model,
          reasoningEffort: session.reasoningEffort,
        },
        // M3.6.2: no channelTools / write MCP tools exposed to Personal Assistant.
        undefined,
        {
          executionPolicy: 'assistant_restricted',
        },
      );
      handleStarted = true;
      if (this.closed || this.activeRuns.get(conv.id)?.cancelled) {
        handle.stop();
        return { session, handle };
      }
      this.liveHandles.set(conv.id, handle);
      return { session, handle };
    } catch (err) {
      if (handle) {
        handle.stop();
        if (this.liveHandles.get(conv.id) === handle) {
          this.liveHandles.delete(conv.id);
        }
      }
      const safeReason = sanitizeRecoveryError(err);
      if (!handleStarted && attemptingResume) {
        updateSession((current) => {
          current.activeTurnId = undefined;
          current.status = 'error';
          current.recoveryError = safeReason;
          current.statusDetail = safeReason;
        });
        const noticeMsg: ChannelMessage = {
          id: `msg-${randomUUID().slice(0, 8)}`,
          taskId: conv.id,
          channelId: `ch-${conv.id}`,
          authorId: 'system',
          authorName: 'Quest Daemon',
          kind: 'system',
          content: `无法恢复个人助理的原生会话（${safeReason}）。原有 Quest 对话历史已完整保留，未静默重开新会话；请点击「重试恢复」或「确认重开新会话」。`,
          createdAt: Date.now(),
        };
        this.broadcast(this.store.appendAssistantMessage(noticeMsg));
      } else {
        updateSession((current) => {
          current.activeTurnId = undefined;
          current.status = 'error';
          current.statusDetail = safeReason;
        });
      }
      throw err;
    }
  }

  private async runConversationTurn(
    conv: AssistantConversation,
    config: AssistantConfig,
    prompt: string,
    run: ActiveAssistantRun,
  ): Promise<void> {
    const role = this.buildAssistantRole(config);
    try {
      const { handle } = await this.ensureLiveHandle(conv, config);
      if (this.closed || run.cancelled) {
        const latestSess = this.store.getAssistantSession(conv.id);
        if (latestSess && !this.closed) {
          latestSess.activeTurnId = undefined;
          latestSess.status = 'idle';
          latestSess.statusDetail = '已中断';
          this.broadcast(this.store.upsertAssistantSession(latestSess));
        }
        return;
      }
      const reply = await handle.sendTurn(prompt);
      if (this.closed) return;
      const agentMsg: ChannelMessage = {
        id: `msg-${randomUUID().slice(0, 8)}`,
        taskId: conv.id,
        channelId: `ch-${conv.id}`,
        authorId: role.id,
        authorName: role.name,
        kind: 'agent',
        content: reply,
        createdAt: Date.now(),
      };
      this.broadcast(this.store.appendAssistantMessage(agentMsg));
      const latestConv = this.store.getAssistantConversation(conv.id);
      if (latestConv) {
        latestConv.updatedAt = Date.now();
        this.broadcast(this.store.upsertAssistantConversation(latestConv));
      }
      const latestSess = this.store.getAssistantSession(conv.id);
      if (latestSess) {
        latestSess.activeTurnId = undefined;
        latestSess.status = 'idle';
        latestSess.statusDetail = undefined;
        this.broadcast(this.store.upsertAssistantSession(latestSess));
      }
    } catch (err) {
      if (this.closed) return;
      const latestSess = this.store.getAssistantSession(conv.id);
      if (latestSess && (latestSess.status === 'working' || latestSess.activeTurnId)) {
        latestSess.activeTurnId = undefined;
        latestSess.status = 'error';
        latestSess.statusDetail = sanitizeRecoveryError(err);
        this.broadcast(this.store.upsertAssistantSession(latestSess));
      }
      // If recoveryError was set, a dedicated recovery system notice was already appended.
      if (!latestSess?.recoveryError) {
        const errMsg: ChannelMessage = {
          id: `msg-${randomUUID().slice(0, 8)}`,
          taskId: conv.id,
          channelId: `ch-${conv.id}`,
          authorId: 'system',
          authorName: 'Quest Daemon',
          kind: 'system',
          content: `个人助理执行失败：${sanitizeRecoveryError(err)}`,
          createdAt: Date.now(),
        };
        this.broadcast(this.store.appendAssistantMessage(errMsg));
      }
    } finally {
      if (this.activeRuns.get(conv.id) === run) {
        this.activeRuns.delete(conv.id);
      }
      if (this.lifecycleLocks.get(conv.id) === 'turn') {
        this.lifecycleLocks.delete(conv.id);
        this.deps.onIdle();
      }
    }
  }

  /**
   * Handles all `/api/assistant*` routes for human-authenticated requests.
   * Returns `true` if the request was handled, `false` otherwise.
   */
  async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    url: URL,
  ): Promise<boolean> {
    if (!pathname.startsWith('/api/assistant')) {
      return false;
    }

    // GET /api/assistant
    if (req.method === 'GET' && pathname === '/api/assistant') {
      this.sendJson(res, 200, this.store.getAssistantState(getAssistantRuntimeCapabilities(), this.deps.changeApprovalEnabled));
      return true;
    }

    // POST /api/assistant/setup
    if (req.method === 'POST' && pathname === '/api/assistant/setup') {
      const body = await this.readJsonBody<Partial<SetupAssistantInput>>(req);
      const clientMsgId = typeof body.clientMsgId === 'string' ? body.clientMsgId.trim() : '';
      const rawRuntime = typeof body.runtimeKind === 'string' ? body.runtimeKind.trim() : '';
      const rawName = typeof body.name === 'string' ? body.name.trim() : '';
      const name = rawName || PERSONAL_ASSISTANT_DEFAULT_NAME;
      const setupFingerprint = clientMsgId
        ? computeAssistantIdempotencyFingerprint('assistant.setup', PERSONAL_ASSISTANT_PROFILE_ID, {
            name,
            runtimeKind: rawRuntime,
          })
        : '';
      if (clientMsgId) {
        const idem = this.checkAssistantIdempotency(clientMsgId, setupFingerprint);
        if (idem.kind === 'replay') {
          this.sendJson(res, 200, idem.response);
          return true;
        }
        if (idem.kind === 'conflict') {
          this.sendJson(res, 409, {
            error: 'idempotency_conflict: 相同 clientMsgId 的请求参数或目标路由不一致',
          });
          return true;
        }
      }

      const existingConfig = this.store.getAssistantConfig();
      if (existingConfig) {
        this.sendJson(res, 409, {
          error: 'assistant_already_configured: 个人助理已完成初始化，如需调整请使用更新配置接口',
        });
        return true;
      }

      let runtimeKind;
      try {
        runtimeKind = assertAssistantRuntimeSupported(rawRuntime);
      } catch (err) {
        this.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }

      if (name.length > 64) {
        this.sendJson(res, 400, { error: 'invalid_name: 个人助理名称不能超过 64 个字符' });
        return true;
      }

      const now = Date.now();
      const config: AssistantConfig = {
        profileId: PERSONAL_ASSISTANT_PROFILE_ID,
        profile: {
          id: PERSONAL_ASSISTANT_PROFILE_ID,
          name,
          runtimeKind,
          revision: 1,
        },
        configuredAt: now,
        updatedAt: now,
      };
      this.broadcast(this.store.saveAssistantConfig(config));

      let defaultConv = this.store.getAssistantConversation(PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID);
      if (!defaultConv) {
        defaultConv = {
          id: PERSONAL_ASSISTANT_DEFAULT_CONVERSATION_ID,
          kind: 'default',
          title: PERSONAL_ASSISTANT_DEFAULT_TITLE,
          projectIds: [],
          status: 'active',
          createdAt: now,
          updatedAt: now,
        };
        this.broadcast(this.store.upsertAssistantConversation(defaultConv));
      }

      const result = { config, conversation: defaultConv };
      if (clientMsgId) {
        this.saveAssistantIdempotency(clientMsgId, result, setupFingerprint);
      }
      this.sendJson(res, 201, result);
      return true;
    }

    // PATCH /api/assistant/profile
    if (req.method === 'PATCH' && pathname === '/api/assistant/profile') {
      const body = await this.readJsonBody<Partial<UpdateAssistantProfileInput>>(req);
      const existingConfig = this.store.getAssistantConfig();
      if (!existingConfig) {
        this.sendJson(res, 404, { error: 'assistant_not_configured: 请先完成个人助理首次配置' });
        return true;
      }
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 64) {
        this.sendJson(res, 400, { error: 'invalid_name: 个人助理名称必填且不超过 64 个字符' });
        return true;
      }
      const rawRuntime = typeof body.runtimeKind === 'string' ? body.runtimeKind.trim() : '';
      let runtimeKind;
      try {
        runtimeKind = assertAssistantRuntimeSupported(rawRuntime);
      } catch (err) {
        this.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }
      if (
        typeof body.expectedRevision !== 'number' ||
        body.expectedRevision !== existingConfig.profile.revision
      ) {
        this.sendJson(res, 409, {
          error: 'assistant_profile_revision_conflict: 个人助理配置已被其他入口更新，请刷新后重试',
        });
        return true;
      }

      const runtimeChanged = existingConfig.profile.runtimeKind !== runtimeKind;
      const now = Date.now();
      const updated: AssistantConfig = {
        profileId: existingConfig.profileId,
        profile: {
          ...existingConfig.profile,
          name,
          runtimeKind,
          revision: existingConfig.profile.revision + 1,
        },
        configuredAt: existingConfig.configuredAt,
        updatedAt: now,
      };
      this.broadcast(this.store.saveAssistantConfig(updated));
      this.modelCache = null;

      if (runtimeChanged) {
        for (const [convId, handle] of this.liveHandles.entries()) {
          if (!this.activeRuns.has(convId)) {
            handle.stop();
            this.liveHandles.delete(convId);
          }
        }
      }
      this.sendJson(res, 200, updated);
      return true;
    }

    // GET /api/assistant/models
    if (req.method === 'GET' && pathname === '/api/assistant/models') {
      const config = this.store.getAssistantConfig();
      if (!config) {
        this.sendJson(res, 404, { error: 'assistant_not_configured: 请先完成个人助理首次配置' });
        return true;
      }
      const refresh = url.searchParams.get('refresh') === '1';
      const role = this.buildAssistantRole(config);
      const cacheKey = `${role.id}:${role.runtimeKind}`;
      if (!refresh && this.modelCache && this.modelCache.key === cacheKey && Date.now() - this.modelCache.cachedAt < 5 * 60_000) {
        this.sendJson(res, 200, this.modelCache.response);
        return true;
      }
      const runtime = this.runtimes[role.runtimeKind];
      if (!runtime?.listModels) {
        const unsupported: AgentRoleModelsResponse = {
          roleId: role.id,
          runtimeKind: role.runtimeKind,
          supported: false,
          models: [],
        };
        this.sendJson(res, 200, unsupported);
        return true;
      }
      try {
        const isolatedCwd = resolveAssistantIsolatedCwd(this.store.dbPath);
        const models: AgentModelOption[] = await runtime.listModels(role, isolatedCwd);
        const defaultEntry = models.find((m) => m.isDefault) ?? models[0];
        const response: AgentRoleModelsResponse = {
          roleId: role.id,
          runtimeKind: role.runtimeKind,
          supported: true,
          models,
          defaultModelId: defaultEntry?.id,
          defaultReasoningEffort: defaultEntry?.defaultReasoningEffort,
        };
        this.modelCache = { key: cacheKey, response, cachedAt: Date.now() };
        this.sendJson(res, 200, response);
      } catch (err) {
        this.sendJson(res, 502, {
          error: `assistant_models_failed: ${sanitizeRecoveryError(err)}`,
        });
      }
      return true;
    }

    // POST /api/assistant/conversations (create topic)
    if (req.method === 'POST' && pathname === '/api/assistant/conversations') {
      const body = await this.readJsonBody<Partial<CreateAssistantTopicInput>>(req);
      const config = this.store.getAssistantConfig();
      if (!config) {
        this.sendJson(res, 400, { error: 'assistant_not_configured: 请先完成个人助理首次配置' });
        return true;
      }
      const clientMsgId = typeof body.clientMsgId === 'string' ? body.clientMsgId.trim() : '';
      if (!clientMsgId) {
        this.sendJson(res, 400, { error: 'client_msg_id_required: 必须提供 clientMsgId' });
        return true;
      }

      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const rawProjectIds = Array.isArray(body.projectIds)
        ? body.projectIds.filter((x): x is string => typeof x === 'string').map((x) => x.trim())
        : [];
      const topicFingerprint = computeAssistantIdempotencyFingerprint(
        'assistant.topic.create',
        'topics',
        { title, projectIds: [...new Set(rawProjectIds)].sort() },
      );
      const idem = this.checkAssistantIdempotency(clientMsgId, topicFingerprint);
      if (idem.kind === 'replay') {
        this.sendJson(res, 200, idem.response);
        return true;
      }
      if (idem.kind === 'conflict') {
        this.sendJson(res, 409, {
          error: 'idempotency_conflict: 相同 clientMsgId 的请求参数或目标路由不一致',
        });
        return true;
      }

      if (!title || title.length > 120) {
        this.sendJson(res, 400, { error: 'invalid_title: 专题标题必填且不超过 120 个字符' });
        return true;
      }

      const validatedProjects = this.validateProjectIds(body.projectIds);
      if (!validatedProjects.ok) {
        this.sendJson(res, validatedProjects.status, { error: validatedProjects.error });
        return true;
      }

      const now = Date.now();
      const topic: AssistantConversation = {
        id: `assistant-topic-${randomUUID().slice(0, 8)}`,
        kind: 'topic',
        title,
        projectIds: validatedProjects.projectIds,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      };
      this.broadcast(this.store.upsertAssistantConversation(topic));
      this.saveAssistantIdempotency(clientMsgId, topic, topicFingerprint);
      this.sendJson(res, 201, topic);
      return true;
    }

    // PATCH /api/assistant/conversations/:id
    const convMatch = pathname.match(/^\/api\/assistant\/conversations\/([^/]+)$/);
    if (req.method === 'PATCH' && convMatch) {
      const conversationId = decodeURIComponent(convMatch[1]);
      const body = await this.readJsonBody<Partial<UpdateAssistantConversationInput>>(req);
      const conv = this.store.getAssistantConversation(conversationId);
      if (!conv) {
        this.sendJson(res, 404, { error: 'conversation_not_found' });
        return true;
      }
      if (conv.status === 'archived') {
        this.sendJson(res, 409, { error: 'conversation_archived: 已归档专题不可修改' });
        return true;
      }
      if (body.title !== undefined) {
        const nextTitle = typeof body.title === 'string' ? body.title.trim() : '';
        if (!nextTitle || nextTitle.length > 120) {
          this.sendJson(res, 400, { error: 'invalid_title: 标题必填且不超过 120 个字符' });
          return true;
        }
        conv.title = nextTitle;
      }
      if (body.projectIds !== undefined) {
        if (conv.kind === 'default') {
          this.sendJson(res, 400, { error: 'default_conversation_no_projects: 默认对话不绑定特定项目，请使用专题关联项目' });
          return true;
        }
        const validated = this.validateProjectIds(body.projectIds);
        if (!validated.ok) {
          this.sendJson(res, validated.status, { error: validated.error });
          return true;
        }
        conv.projectIds = validated.projectIds;
      }
      conv.updatedAt = Date.now();
      this.broadcast(this.store.upsertAssistantConversation(conv));
      this.sendJson(res, 200, conv);
      return true;
    }

    // POST /api/assistant/conversations/:id/archive
    const archiveMatch = pathname.match(/^\/api\/assistant\/conversations\/([^/]+)\/archive$/);
    if (req.method === 'POST' && archiveMatch) {
      const conversationId = decodeURIComponent(archiveMatch[1]);
      const conv = this.store.getAssistantConversation(conversationId);
      if (!conv) {
        this.sendJson(res, 404, { error: 'conversation_not_found' });
        return true;
      }
      if (conv.kind === 'default') {
        this.sendJson(res, 400, { error: 'cannot_archive_default_conversation: 默认对话长期保留，不可归档' });
        return true;
      }
      if (this.isConversationBusy(conversationId)) {
        this.sendJson(res, 409, { error: 'session_busy: 当前专题正在执行回复或恢复会话，请稍候再归档' });
        return true;
      }
      if (conv.status === 'archived') {
        this.sendJson(res, 200, conv);
        return true;
      }
      const handle = this.liveHandles.get(conversationId);
      if (handle) {
        handle.stop();
        this.liveHandles.delete(conversationId);
      }
      const now = Date.now();
      conv.status = 'archived';
      conv.archivedAt = now;
      conv.updatedAt = now;
      this.broadcast(this.store.upsertAssistantConversation(conv));
      this.sendJson(res, 200, conv);
      return true;
    }

    // PATCH /api/assistant/conversations/:id/session-config
    const sessCfgMatch = pathname.match(/^\/api\/assistant\/conversations\/([^/]+)\/session-config$/);
    if (req.method === 'PATCH' && sessCfgMatch) {
      const conversationId = decodeURIComponent(sessCfgMatch[1]);
      const body = await this.readJsonBody<Partial<UpdateAssistantSessionConfigInput>>(req);
      const config = this.store.getAssistantConfig();
      const conv = this.store.getAssistantConversation(conversationId);
      if (!config || !conv) {
        this.sendJson(res, 404, { error: 'conversation_not_found' });
        return true;
      }
      if (conv.status === 'archived') {
        this.sendJson(res, 409, { error: 'conversation_archived: 已归档专题不可修改会话配置' });
        return true;
      }
      const session = this.getOrCreateSession(conv, config);
      if (body.model !== undefined) {
        session.model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
      }
      if (body.reasoningEffort !== undefined) {
        session.reasoningEffort =
          typeof body.reasoningEffort === 'string' && body.reasoningEffort.trim()
            ? body.reasoningEffort.trim()
            : undefined;
      }
      this.broadcast(this.store.upsertAssistantSession(session));
      await this.liveHandles.get(conversationId)?.setModelConfig?.({
        model: session.model,
        reasoningEffort: session.reasoningEffort,
      });
      this.sendJson(res, 200, session);
      return true;
    }

    // POST /api/assistant/conversations/:id/interrupt
    const interruptMatch = pathname.match(/^\/api\/assistant\/conversations\/([^/]+)\/interrupt$/);
    if (req.method === 'POST' && interruptMatch) {
      const conversationId = decodeURIComponent(interruptMatch[1]);
      const body = await this.readJsonBody<{ turnId?: string }>(req).catch(() => ({} as { turnId?: string }));
      const run = this.activeRuns.get(conversationId);
      if (run) {
        run.cancelled = true;
      }
      const handle = this.liveHandles.get(conversationId);
      const session = this.store.getAssistantSession(conversationId);
      const turnId = (typeof body.turnId === 'string' && body.turnId.trim()) || session?.activeTurnId || '';
      if (handle?.interrupt && turnId && !turnId.startsWith('startup-')) {
        await handle.interrupt(turnId).catch(() => {});
      }
      this.sendJson(res, 200, { accepted: true });
      return true;
    }

    // POST /api/assistant/conversations/:id/retry-resume
    const retryMatch = pathname.match(/^\/api\/assistant\/conversations\/([^/]+)\/retry-resume$/);
    if (req.method === 'POST' && retryMatch) {
      const conversationId = decodeURIComponent(retryMatch[1]);
      const config = this.store.getAssistantConfig();
      const conv = this.store.getAssistantConversation(conversationId);
      if (!config || !conv) {
        this.sendJson(res, 404, { error: 'conversation_not_found' });
        return true;
      }
      if (conv.status === 'archived') {
        this.sendJson(res, 409, { error: 'conversation_archived: 已归档专题不可恢复会话' });
        return true;
      }
      const session = this.store.getAssistantSession(conversationId);
      if (!session || !session.externalSessionId) {
        this.sendJson(res, 409, { error: 'session_not_resumable: 当前对话没有可恢复的原生会话' });
        return true;
      }
      if (this.isConversationBusy(conversationId) || session.status === 'working') {
        this.sendJson(res, 409, { error: 'session_busy: 当前会话正在执行或恢复中' });
        return true;
      }
      this.lifecycleLocks.set(conversationId, 'retry_resume');
      try {
        const { session: recovered } = await this.ensureLiveHandle(conv, config);
        if (this.closed) {
          this.sendJson(res, 503, { error: 'server_closing' });
          return true;
        }
        recovered.recoveryError = undefined;
        recovered.status = 'idle';
        recovered.statusDetail = '原生会话已恢复';
        this.broadcast(this.store.upsertAssistantSession(recovered));
        this.sendJson(res, 200, recovered);
      } catch (err) {
        this.sendJson(res, 502, {
          error: `resume_failed: ${sanitizeRecoveryError(err)}`,
        });
      } finally {
        if (this.lifecycleLocks.get(conversationId) === 'retry_resume') {
          this.lifecycleLocks.delete(conversationId);
          this.deps.onIdle();
        }
      }
      return true;
    }

    // POST /api/assistant/conversations/:id/reopen
    const reopenMatch = pathname.match(/^\/api\/assistant\/conversations\/([^/]+)\/reopen$/);
    if (req.method === 'POST' && reopenMatch) {
      const conversationId = decodeURIComponent(reopenMatch[1]);
      const body = await this.readJsonBody<Partial<ReopenAssistantSessionInput>>(req);
      const config = this.store.getAssistantConfig();
      const conv = this.store.getAssistantConversation(conversationId);
      if (!config || !conv) {
        this.sendJson(res, 404, { error: 'conversation_not_found' });
        return true;
      }
      if (conv.status === 'archived') {
        this.sendJson(res, 409, { error: 'conversation_archived: 已归档专题不可重开会话' });
        return true;
      }
      const expectedExternalSessionId =
        typeof body.expectedExternalSessionId === 'string'
          ? body.expectedExternalSessionId.trim()
          : '';
      if (!expectedExternalSessionId) {
        this.sendJson(res, 400, {
          error: 'expected_external_session_id_required: 必须提供 expectedExternalSessionId 以确认重开',
        });
        return true;
      }
      const session = this.store.getAssistantSession(conversationId);
      if (!session) {
        this.sendJson(res, 404, { error: 'session_not_found' });
        return true;
      }
      if (this.isConversationBusy(conversationId) || Boolean(session.activeTurnId) || session.status === 'working') {
        this.sendJson(res, 409, { error: 'session_busy: 当前会话正在执行或恢复中，禁止重开' });
        return true;
      }
      if (!session.recoveryError || !session.externalSessionId) {
        this.sendJson(res, 409, {
          error: 'session_not_in_recovery_error: 仅允许对恢复失败的原生会话执行确认重开',
        });
        return true;
      }
      if (session.externalSessionId !== expectedExternalSessionId) {
        this.sendJson(res, 409, {
          error: 'stale_reopen_request: 会话上下文已变化，已忽略过期重开请求',
        });
        return true;
      }

      this.liveHandles.get(conversationId)?.stop();
      this.liveHandles.delete(conversationId);

      session.externalSessionId = undefined;
      session.recoveryError = undefined;
      session.activeTurnId = undefined;
      session.runtimeKind = config.profile.runtimeKind;
      session.roleName = config.profile.name;
      session.status = 'idle';
      session.statusDetail = '已确认重开新会话';
      this.broadcast(this.store.upsertAssistantSession(session));

      const sysMsg: ChannelMessage = {
        id: `msg-${randomUUID().slice(0, 8)}`,
        taskId: conversationId,
        channelId: `ch-${conversationId}`,
        authorId: 'system',
        authorName: 'Quest Daemon',
        kind: 'system',
        content: `已确认重开「${config.profile.name}」的原生会话。原有 Quest 对话历史已完整保留，未送达的消息不会自动重发，请按需发送新消息。`,
        createdAt: Date.now(),
      };
      this.broadcast(this.store.appendAssistantMessage(sysMsg));
      this.sendJson(res, 200, session);
      return true;
    }

    // POST /api/assistant/conversations/:id/messages
    const msgMatch = pathname.match(/^\/api\/assistant\/conversations\/([^/]+)\/messages$/);
    if (req.method === 'POST' && msgMatch) {
      const conversationId = decodeURIComponent(msgMatch[1]);
      const body = await this.readJsonBody<Partial<SendAssistantMessageInput>>(req);
      const config = this.store.getAssistantConfig();
      if (!config) {
        this.sendJson(res, 400, { error: 'assistant_not_configured: 请先完成个人助理首次配置' });
        return true;
      }
      const conv = this.store.getAssistantConversation(conversationId);
      if (!conv) {
        this.sendJson(res, 404, { error: 'conversation_not_found' });
        return true;
      }
      if (conv.status === 'archived') {
        this.sendJson(res, 409, { error: 'conversation_archived: 已归档专题仅供只读查看，不可发送新消息' });
        return true;
      }
      const clientMsgId = typeof body.clientMsgId === 'string' ? body.clientMsgId.trim() : '';
      if (!clientMsgId) {
        this.sendJson(res, 400, { error: 'client_msg_id_required: 必须提供 clientMsgId' });
        return true;
      }

      const content = typeof body.content === 'string' ? body.content.trim() : '';
      const normalizedQuoteIds = Array.isArray(body.quoteMessageIds)
        ? body.quoteMessageIds.filter((x): x is string => typeof x === 'string')
        : [];
      const msgFingerprint = computeAssistantIdempotencyFingerprint(
        'assistant.message.send',
        conversationId,
        {
          content,
          quoteMessageIds: normalizedQuoteIds,
          reportId: body.reportId,
          model: typeof body.model === 'string' ? body.model.trim() : undefined,
          reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim() : undefined,
        },
      );
      const idem = this.checkAssistantIdempotency(clientMsgId, msgFingerprint);
      if (idem.kind === 'replay') {
        this.sendJson(res, 200, idem.response);
        return true;
      }
      if (idem.kind === 'conflict') {
        this.sendJson(res, 409, {
          error: 'idempotency_conflict: 相同 clientMsgId 的消息内容、参数或目标对话不一致',
        });
        return true;
      }

      if (!content) {
        this.sendJson(res, 400, { error: 'content_required: 消息内容不能为空' });
        return true;
      }

      if (this.isConversationBusy(conversationId)) {
        this.sendJson(res, 409, { error: 'session_busy: 个人助理正在回复或恢复当前对话，请稍候或中断后再发' });
        return true;
      }

      const context = body.reportId === undefined ? undefined : this.deps.reportContext(req, conv, body.reportId);

      const session = this.getOrCreateSession(conv, config);
      if (session.recoveryError) {
        this.sendJson(res, 409, {
          error:
            'session_recovery_required: 原生会话上次恢复失败，请先点击「重试恢复」或「确认重开新会话」后再发送消息',
        });
        return true;
      }

      // Strictly enforce runtime capability before accepting turn.
      try {
        assertAssistantRuntimeSupported(config.profile.runtimeKind);
      } catch (err) {
        this.sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        return true;
      }

      // Update optional model/effort overrides for this conversation's session.
      if (body.model !== undefined || body.reasoningEffort !== undefined) {
        if (body.model !== undefined) {
          session.model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
        }
        if (body.reasoningEffort !== undefined) {
          session.reasoningEffort =
            typeof body.reasoningEffort === 'string' && body.reasoningEffort.trim()
              ? body.reasoningEffort.trim()
              : undefined;
        }
        this.broadcast(this.store.upsertAssistantSession(session));
      }

      // Only allow quoting messages from THIS SAME conversation (strict no-cross-session-context boundary).
      const quotes: ChannelMessageQuote[] = [];
      if (Array.isArray(body.quoteMessageIds) && body.quoteMessageIds.length > 0) {
        const ownMessages = this.store.getAssistantMessages(conversationId);
        const byId = new Map(ownMessages.map((m) => [m.id, m]));
        for (const qid of body.quoteMessageIds) {
          if (typeof qid !== 'string') continue;
          const found = byId.get(qid);
          if (!found) continue;
          quotes.push({
            messageId: found.id,
            authorId: found.authorId,
            authorName: found.authorName,
            kind: found.kind,
            excerpt: found.content.slice(0, 160),
            createdAt: found.createdAt,
          });
        }
      }

      const now = Date.now();
      const userMsg: ChannelMessage = {
        id: `msg-${randomUUID().slice(0, 8)}`,
        taskId: conversationId,
        channelId: `ch-${conversationId}`,
        clientMsgId,
        authorId: 'human-local',
        authorName: '你',
        kind: 'user',
        content,
        ...(quotes.length > 0 ? { quotes } : {}),
        createdAt: now,
      };
      this.broadcast(this.store.appendAssistantMessage(userMsg));
      this.saveAssistantIdempotency(clientMsgId, userMsg, msgFingerprint);

      conv.updatedAt = now;
      this.broadcast(this.store.upsertAssistantConversation(conv));

      const startupId = `startup-${randomUUID().slice(0, 8)}`;
      const run: ActiveAssistantRun = { startupId, cancelled: false };
      this.lifecycleLocks.set(conversationId, 'turn');
      this.activeRuns.set(conversationId, run);

      const prompt = (context ? `${context}\n\n` : '') + buildConversationPrompt(content, quotes);
      void this.runConversationTurn(conv, config, prompt, run);

      this.sendJson(res, 201, userMsg);
      return true;
    }

    return false;
  }
}
