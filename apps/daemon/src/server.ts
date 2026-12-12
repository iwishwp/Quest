import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { URL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type {
  AgentRole,
  AgentSession,
  ApproveMergeMrInput,
  ChannelMessage,
  CreateDraftMrInput,
  CreateTaskInput,
  CreateWorktreeInput,
  PostReviewCommentInput,
  QuestEvent,
  ResolveApprovalInput,
  SaveGitLabConfigInput,
  SendMessageInput,
  SpawnTaskInput,
  StartConsensusInput,
  TaskParticipant,
  UpdateTaskStatusInput,
} from '@quest/protocol';
import { ChannelBridgeRegistry } from './channel/bridge.js';
import { runCrossModelConsensus } from './consensus.js';
import { GitLabPermissionError, GitLabService } from './gitlab/client.js';
import { GitLabCredentialStore } from './gitlab/credentials.js';
import { AcpAgentRuntime } from './runtime/acp.js';
import { MockAgentRuntime } from './runtime/mock.js';
import { PiRpcAgentRuntime } from './runtime/pi-rpc.js';
import type { AgentRuntime, LiveAgentHandle } from './runtime/types.js';
import { QuestStore } from './store.js';
import {
  archiveTaskWorktree,
  createTaskWorktree,
  getWorkspaceDiff,
  listWorkspaceFiles,
  readWorkspaceFile,
} from './worktree.js';

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  store: QuestStore;
  worktreesRoot?: string;
  credentialsPath?: string;
  runtimes?: Partial<Record<AgentRole['runtimeKind'], AgentRuntime>>;
}

export interface RunningDaemon {
  server: http.Server;
  wss: WebSocketServer;
  port: number;
  baseUrl: string;
  wsUrl: string;
  token: string;
  close(): Promise<void>;
}

function isLoopbackAddress(addr?: string): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return (raw ? JSON.parse(raw) : {}) as T;
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  });
  res.end(JSON.stringify(data));
}

export async function startDaemonServer(opts: DaemonServerOptions): Promise<RunningDaemon> {
  const host = opts.host ?? '127.0.0.1';
  const requestedPort = opts.port ?? 4317;
  const store = opts.store;
  const token = store.getPairingToken();

  const runtimes: Partial<Record<AgentRole['runtimeKind'], AgentRuntime>> = {
    acp: new AcpAgentRuntime(),
    'pi-rpc': new PiRpcAgentRuntime(),
    mock: new MockAgentRuntime(),
    ...opts.runtimes,
  };

  const bridgeRegistry = new ChannelBridgeRegistry();
  const gitlabCreds = new GitLabCredentialStore(opts.credentialsPath);
  const gitlabService = new GitLabService(gitlabCreds);

  const buildSnapshot = () =>
    store.getSnapshot({
      bridges: bridgeRegistry.listInfo(),
      gitlabConfig: gitlabCreds.getPublicView(store.getRoles()),
    });

  const liveHandles = new Map<string, LiveAgentHandle>();
  const pendingApprovals = new Map<string, (approved: boolean) => void>();
  const sockets = new Set<WebSocket>();

  const broadcast = (event: QuestEvent): void => {
    const raw = JSON.stringify(event);
    for (const ws of sockets) {
      if (ws.readyState === ws.OPEN) ws.send(raw);
    }
  };

  const resolveTaskRoot = (taskId: string): string | null => {
    const task = store.getTask(taskId);
    if (!task) return null;
    if (task.worktree && !task.worktree.archived && !task.worktree.path.startsWith('~')) {
      return task.worktree.path;
    }
    return task.cwd ?? process.cwd();
  };

  const ensureAgentHandle = async (taskId: string, roleId: string): Promise<{ session: AgentSession; handle: LiveAgentHandle }> => {
    const task = store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const role = store.getRole(roleId) ?? store.getRole('role-demo-bot') ?? store.getRoles()[0];
    if (!role) throw new Error('No AgentRole configured');

    const key = `${taskId}:${role.id}`;
    const existingSessions = store.getTaskSessions(taskId);
    let session = existingSessions.find((s) => s.roleId === role.id);
    if (!session) {
      session = {
        id: `sess-${randomUUID().slice(0, 8)}`,
        taskId,
        roleId: role.id,
        roleName: role.name,
        runtimeKind: role.runtimeKind,
        status: 'idle',
        updatedAt: Date.now(),
      };
      broadcast(store.upsertSession(session));
    }

    const existingHandle = liveHandles.get(key);
    if (existingHandle) return { session, handle: existingHandle };

    const runtime = runtimes[role.runtimeKind] ?? runtimes.mock;
    if (!runtime) throw new Error(`Runtime not available: ${role.runtimeKind}`);

    let activeStreamingMsgId: string | null = null;
    const handle = await runtime.start(task, role, {
      onStatus: (status, detail) => {
        session!.status = status;
        session!.statusDetail = detail;
        broadcast(store.upsertSession(session!));
      },
      onExternalSessionId: (extId) => {
        session!.externalSessionId = extId;
        broadcast(store.upsertSession(session!));
      },
      onProcess: (summary) => {
        const procMsg: ChannelMessage = {
          id: `msg-${randomUUID().slice(0, 8)}`,
          taskId,
          channelId: `ch-${taskId}`,
          authorId: role.id,
          authorName: role.name,
          authorRole: `${role.command} · ${role.runtimeKind}`,
          kind: 'process',
          content: summary,
          processSummary: summary,
          createdAt: Date.now(),
        };
        broadcast(store.appendMessage(procMsg));
      },
      onDelta: (delta) => {
        if (!activeStreamingMsgId) {
          activeStreamingMsgId = `stream-${randomUUID().slice(0, 8)}`;
        }
        broadcast({
          type: 'message.delta',
          taskId,
          messageId: activeStreamingMsgId,
          delta,
          seq: store.getCurrentSeq(),
          ts: Date.now(),
        });
      },
      onApprovalRequest: (req) => {
        const msgId = `msg-${randomUUID().slice(0, 8)}`;
        const approvalMsg: ChannelMessage = {
          id: msgId,
          taskId,
          channelId: `ch-${taskId}`,
          authorId: role.id,
          authorName: role.name,
          authorRole: `${role.command} · ${role.runtimeKind}`,
          kind: 'approval',
          content: req.description,
          approval: { ...req, status: 'pending' },
          createdAt: Date.now(),
        };
        broadcast(store.appendMessage(approvalMsg));
        const t = store.getTask(taskId);
        if (t && t.status !== 'waiting_human') {
          t.status = 'waiting_human';
          broadcast(store.upsertTask(t));
        }
        return new Promise<boolean>((resolve) => {
          pendingApprovals.set(msgId, resolve);
        });
      },
    });

    const wrappedHandle: LiveAgentHandle = {
      async sendTurn(prompt: string): Promise<string> {
        activeStreamingMsgId = null;
        return handle.sendTurn(prompt);
      },
      stop: () => handle.stop(),
    };

    liveHandles.set(key, wrappedHandle);
    return { session, handle: wrappedHandle };
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        sendJson(res, 204, null);
        return;
      }

      const url = new URL(req.url ?? '/', `http://${host}`);
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, seq: store.getCurrentSeq() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/local-bootstrap') {
        if (!isLoopbackAddress(req.socket.remoteAddress)) {
          sendJson(res, 403, { error: 'local_bootstrap_loopback_only' });
          return;
        }
        sendJson(res, 200, { token });
        return;
      }

      if (pathname.startsWith('/api/')) {
        const authHeader = req.headers.authorization ?? '';
        const presented = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        if (presented !== token) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
      }

      if (req.method === 'GET' && pathname === '/api/snapshot') {
        sendJson(res, 200, buildSnapshot());
        return;
      }

      if (req.method === 'GET' && pathname === '/api/providers/gitlab/config') {
        sendJson(res, 200, gitlabCreds.getPublicView(store.getRoles()));
        return;
      }

      if (req.method === 'PUT' && pathname === '/api/providers/gitlab/config') {
        const body = await readJsonBody<SaveGitLabConfigInput>(req);
        gitlabCreds.update(body);
        sendJson(res, 200, gitlabCreds.getPublicView(store.getRoles()));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/tasks') {
        const body = await readJsonBody<CreateTaskInput>(req);
        if (!body.title?.trim() || !body.clientMsgId) {
          sendJson(res, 400, { error: 'title and clientMsgId are required' });
          return;
        }
        const cached = store.getIdempotent(body.clientMsgId);
        if (cached) {
          sendJson(res, 200, cached);
          return;
        }

        const roleId = body.roleId ?? 'role-demo-bot';
        const role = store.getRole(roleId);
        const participants: TaskParticipant[] = body.participants ?? [
          { type: 'human', id: 'human-a', name: '你' },
          ...(role
            ? [{ type: 'agent_role' as const, id: role.id, name: role.name, badge: role.runtimeKind }]
            : []),
        ];

        const { task, event } = store.createTask({
          tags: body.tags ?? [],
          title: body.title.trim(),
          description: body.description?.trim() ?? '',
          cwd: body.cwd,
          participants,
        });
        broadcast(event);

        if (role) {
          const session: AgentSession = {
            id: `sess-${randomUUID().slice(0, 8)}`,
            taskId: task.id,
            roleId: role.id,
            roleName: role.name,
            runtimeKind: role.runtimeKind,
            status: 'idle',
            updatedAt: Date.now(),
          };
          broadcast(store.upsertSession(session));
        }

        store.saveIdempotent(body.clientMsgId, task);
        sendJson(res, 201, task);
        return;
      }

      // Spawn a linked downstream task (TaskLink) inheriting upstream context & artifacts
      const spawnMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/spawn$/);
      if (req.method === 'POST' && spawnMatch) {
        const fromTaskId = decodeURIComponent(spawnMatch[1]);
        const parentTask = store.getTask(fromTaskId);
        if (!parentTask) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<SpawnTaskInput>(req);
        if (!body.title?.trim() || !body.clientMsgId) {
          sendJson(res, 400, { error: 'title and clientMsgId are required' });
          return;
        }
        const cached = store.getIdempotent(body.clientMsgId);
        if (cached) {
          sendJson(res, 200, cached);
          return;
        }

        const roleId = body.roleId ?? 'role-agy-coder';
        const role = store.getRole(roleId);
        const participants: TaskParticipant[] = [
          { type: 'human', id: 'human-a', name: '你' },
          ...(role
            ? [{ type: 'agent_role' as const, id: role.id, name: role.name, badge: role.runtimeKind }]
            : []),
        ];

        const { task, event: taskEv } = store.createTask({
          tags: body.tags ?? ['开发'],
          title: body.title.trim(),
          description:
            body.description?.trim() ||
            `由上游任务 ${parentTask.code}（${parentTask.title}）派生。\n\n上游说明：${parentTask.description}`,
          cwd: parentTask.cwd,
          participants,
          inheritedArtifacts: parentTask.artifacts,
        });
        broadcast(taskEv);

        if (body.createWorktree && task.cwd) {
          try {
            const { worktree } = await createTaskWorktree({
              taskId: task.id,
              code: task.code,
              title: task.title,
              repoPath: task.cwd,
              worktreesRoot: opts.worktreesRoot,
            });
            task.worktree = worktree;
            broadcast(store.upsertTask(task));
          } catch {
            // Non-git directory: continue without worktree
          }
        }

        const { link, event: linkEv } = store.createLink(fromTaskId, task.id, body.relation ?? 'spawns');
        broadcast(linkEv);

        if (role) {
          const session: AgentSession = {
            id: `sess-${randomUUID().slice(0, 8)}`,
            taskId: task.id,
            roleId: role.id,
            roleName: role.name,
            runtimeKind: role.runtimeKind,
            status: 'idle',
            updatedAt: Date.now(),
          };
          broadcast(store.upsertSession(session));
        }

        const result = { task, link };
        store.saveIdempotent(body.clientMsgId, result);
        sendJson(res, 201, result);
        return;
      }

      // Create Worktree for a coding/bugfix task
      const wtMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/worktree$/);
      if (req.method === 'POST' && wtMatch) {
        const taskId = decodeURIComponent(wtMatch[1]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<CreateWorktreeInput>(req);
        const repoPath = body.repoPath ?? task.cwd ?? process.cwd();
        const { worktree, setupRan } = await createTaskWorktree({
          taskId: task.id,
          code: task.code,
          title: task.title,
          repoPath,
          branch: body.branch,
          baseRef: body.baseRef,
          worktreesRoot: opts.worktreesRoot,
        });
        task.worktree = worktree;
        broadcast(store.upsertTask(task));

        const noteMsg: ChannelMessage = {
          id: `msg-${randomUUID().slice(0, 8)}`,
          taskId: task.id,
          channelId: `ch-${task.id}`,
          authorId: 'system',
          authorName: 'Quest Daemon',
          kind: 'process',
          content: `已创建 Worktree (${worktree.branch})${setupRan ? ' 并执行了 .quest/setup.sh' : ''}`,
          processSummary: `已创建 Worktree (${worktree.branch})${setupRan ? ' 并执行了 .quest/setup.sh' : ''}`,
          createdAt: Date.now(),
        };
        broadcast(store.appendMessage(noteMsg));
        sendJson(res, 201, task);
        return;
      }

      // Explicitly archive & remove Worktree
      if (req.method === 'DELETE' && wtMatch) {
        const taskId = decodeURIComponent(wtMatch[1]);
        const task = store.getTask(taskId);
        if (!task || !task.worktree) {
          sendJson(res, 404, { error: 'worktree_not_found' });
          return;
        }
        task.worktree = await archiveTaskWorktree(task.worktree);
        broadcast(store.upsertTask(task));
        sendJson(res, 200, task);
        return;
      }

      // List workspace / Worktree file tree
      const filesMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/files$/);
      if (req.method === 'GET' && filesMatch) {
        const root = resolveTaskRoot(decodeURIComponent(filesMatch[1]));
        if (!root) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const tree = await listWorkspaceFiles(root);
        sendJson(res, 200, { root, tree });
        return;
      }

      // Read a single workspace file + per-file git diff
      const fileMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/file$/);
      if (req.method === 'GET' && fileMatch) {
        const root = resolveTaskRoot(decodeURIComponent(fileMatch[1]));
        const relPath = url.searchParams.get('path') ?? '';
        if (!root) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        if (!relPath) {
          sendJson(res, 400, { error: 'path_required' });
          return;
        }
        try {
          const data = await readWorkspaceFile(root, relPath);
          sendJson(res, 200, data);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg === 'path_outside_workspace' ? 403 : 404;
          sendJson(res, code, { error: msg });
        }
        return;
      }

      // Full workspace git diff
      const diffMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/diff$/);
      if (req.method === 'GET' && diffMatch) {
        const root = resolveTaskRoot(decodeURIComponent(diffMatch[1]));
        if (!root) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const diff = await getWorkspaceDiff(root);
        sendJson(res, 200, { diff });
        return;
      }

      const statusMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/status$/);
      if (req.method === 'PATCH' && statusMatch) {
        const taskId = decodeURIComponent(statusMatch[1]);
        const body = await readJsonBody<UpdateTaskStatusInput>(req);
        const updated = store.updateTaskStatus(taskId, body.status);
        if (!updated) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        broadcast(updated.event);
        sendJson(res, 200, updated.task);
        return;
      }

      const msgMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/messages$/);
      if (req.method === 'POST' && msgMatch) {
        const taskId = decodeURIComponent(msgMatch[1]);
        const body = await readJsonBody<SendMessageInput>(req);
        if (!body.content?.trim() || !body.clientMsgId) {
          sendJson(res, 400, { error: 'content and clientMsgId are required' });
          return;
        }
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const cached = store.getIdempotent(body.clientMsgId);
        if (cached) {
          sendJson(res, 200, cached);
          return;
        }

        const userMsg: ChannelMessage = {
          id: `msg-${randomUUID().slice(0, 8)}`,
          taskId,
          channelId: `ch-${taskId}`,
          clientMsgId: body.clientMsgId,
          authorId: 'human',
          authorName: '你',
          kind: 'user',
          content: body.content.trim(),
          createdAt: Date.now(),
        };
        broadcast(store.appendMessage(userMsg));
        store.saveIdempotent(body.clientMsgId, userMsg);

        if (task.status === 'todo') {
          task.status = 'in_progress';
          broadcast(store.upsertTask(task));
        }

        const existingSession = store.getTaskSessions(taskId)[0];
        const targetRoleId = body.targetRoleId ?? existingSession?.roleId ?? 'role-demo-bot';
        void (async () => {
          try {
            const { session, handle } = await ensureAgentHandle(taskId, targetRoleId);
            const role = store.getRole(session.roleId);
            const replyText = await handle.sendTurn(userMsg.content);
            const agentMsg: ChannelMessage = {
              id: `msg-${randomUUID().slice(0, 8)}`,
              taskId,
              channelId: `ch-${taskId}`,
              authorId: session.roleId,
              authorName: session.roleName,
              authorRole: role ? `${role.command} · ${role.runtimeKind}` : session.runtimeKind,
              kind: 'agent',
              content: replyText,
              createdAt: Date.now(),
            };
            broadcast(store.appendMessage(agentMsg));
          } catch (err) {
            const errMsg: ChannelMessage = {
              id: `msg-${randomUUID().slice(0, 8)}`,
              taskId,
              channelId: `ch-${taskId}`,
              authorId: 'system',
              authorName: 'Quest Daemon',
              kind: 'system',
              content: `Agent 执行失败：${err instanceof Error ? err.message : String(err)}`,
              createdAt: Date.now(),
            };
            broadcast(store.appendMessage(errMsg));
          }
        })();

        sendJson(res, 201, userMsg);
        return;
      }

      // Cross-model consensus debate
      const consensusMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/consensus$/);
      if (req.method === 'POST' && consensusMatch) {
        const taskId = decodeURIComponent(consensusMatch[1]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<StartConsensusInput>(req);
        if (!body.topic?.trim() || !body.clientMsgId) {
          sendJson(res, 400, { error: 'topic and clientMsgId are required' });
          return;
        }
        const cached = store.getIdempotent(body.clientMsgId);
        if (cached) {
          sendJson(res, 200, cached);
          return;
        }

        const pickedRoles = (body.roleIds ?? [])
          .map((id) => store.getRole(id))
          .filter((r): r is AgentRole => Boolean(r));
        const roles = pickedRoles.length >= 2 ? pickedRoles : store.getRoles().slice(0, 2);

        const consensus = await runCrossModelConsensus({
          task,
          topic: body.topic.trim(),
          roles,
          maxRounds: body.maxRounds,
        });

        const msg: ChannelMessage = {
          id: `msg-${randomUUID().slice(0, 8)}`,
          taskId,
          channelId: `ch-${taskId}`,
          clientMsgId: body.clientMsgId,
          authorId: 'system',
          authorName: '跨模型架构互审',
          kind: 'consensus',
          content: consensus.conclusion ?? consensus.topic,
          consensus,
          createdAt: Date.now(),
        };
        broadcast(store.appendMessage(msg));
        void bridgeRegistry.broadcastMessage(task, msg);
        store.saveIdempotent(body.clientMsgId, msg);
        sendJson(res, 201, msg);
        return;
      }

      // GitLab Bot: open Draft MR as coder bot
      const draftMrMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/gitlab\/draft-mr$/);
      if (req.method === 'POST' && draftMrMatch) {
        const taskId = decodeURIComponent(draftMrMatch[1]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<CreateDraftMrInput>(req);
        if (!body.clientMsgId || !body.roleId || !body.sourceBranch) {
          sendJson(res, 400, { error: 'clientMsgId, roleId, and sourceBranch are required' });
          return;
        }
        const cached = store.getIdempotent(body.clientMsgId);
        if (cached) {
          sendJson(res, 200, cached);
          return;
        }
        try {
          const workItem = await gitlabService.createDraftMergeRequest({
            roleId: body.roleId,
            sourceBranch: body.sourceBranch,
            targetBranch: body.targetBranch,
            title: body.title ?? task.title,
            description: body.description ?? task.description,
          });
          task.workItem = workItem;
          broadcast(store.upsertTask(task));

          const role = store.getRole(body.roleId);
          const procMsg: ChannelMessage = {
            id: `msg-${randomUUID().slice(0, 8)}`,
            taskId,
            channelId: `ch-${taskId}`,
            authorId: body.roleId,
            authorName: role?.providerBot?.displayName ?? role?.name ?? body.roleId,
            kind: 'process',
            content: `已以 ${role?.providerBot?.displayName ?? body.roleId} 身份创建 Draft MR ${workItem.number}`,
            processSummary: `已以 ${role?.providerBot?.displayName ?? body.roleId} 身份创建 Draft MR ${workItem.number}`,
            createdAt: Date.now(),
          };
          broadcast(store.appendMessage(procMsg));

          const result = { workItem };
          store.saveIdempotent(body.clientMsgId, result);
          sendJson(res, 201, result);
        } catch (err) {
          const status = err instanceof GitLabPermissionError ? 403 : 500;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      // GitLab Bot: post MR review comment as reviewer bot
      const reviewNoteMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/gitlab\/review-comment$/);
      if (req.method === 'POST' && reviewNoteMatch) {
        const taskId = decodeURIComponent(reviewNoteMatch[1]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<PostReviewCommentInput>(req);
        if (!body.clientMsgId || !body.roleId || !body.mrIid || !body.body) {
          sendJson(res, 400, { error: 'clientMsgId, roleId, mrIid, and body are required' });
          return;
        }
        const cached = store.getIdempotent(body.clientMsgId);
        if (cached) {
          sendJson(res, 200, cached);
          return;
        }
        try {
          const note = await gitlabService.postReviewComment({
            roleId: body.roleId,
            mrIid: body.mrIid,
            body: body.body,
          });
          const role = store.getRole(body.roleId);
          const procMsg: ChannelMessage = {
            id: `msg-${randomUUID().slice(0, 8)}`,
            taskId,
            channelId: `ch-${taskId}`,
            authorId: body.roleId,
            authorName: role?.providerBot?.displayName ?? role?.name ?? body.roleId,
            kind: 'process',
            content: `已以 ${role?.providerBot?.displayName ?? body.roleId} 身份在 MR !${body.mrIid} 发表审核评论`,
            processSummary: `已以 ${role?.providerBot?.displayName ?? body.roleId} 身份在 MR !${body.mrIid} 发表审核评论`,
            createdAt: Date.now(),
          };
          broadcast(store.appendMessage(procMsg));
          store.saveIdempotent(body.clientMsgId, note);
          sendJson(res, 201, note);
        } catch (err) {
          const status = err instanceof GitLabPermissionError ? 403 : 500;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      // GitLab Human Gate: Approve & Merge strictly using personal PAT
      const mergeMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/gitlab\/approve-merge$/);
      if (req.method === 'POST' && mergeMatch) {
        const taskId = decodeURIComponent(mergeMatch[1]);
        const task = store.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        const body = await readJsonBody<ApproveMergeMrInput>(req);
        if (!body.clientMsgId || !body.mrIid) {
          sendJson(res, 400, { error: 'clientMsgId and mrIid are required' });
          return;
        }
        const cached = store.getIdempotent(body.clientMsgId);
        if (cached) {
          sendJson(res, 200, cached);
          return;
        }
        try {
          const merged = await gitlabService.approveAndMergeMergeRequest({ mrIid: body.mrIid });
          task.status = 'done';
          broadcast(store.upsertTask(task));
          store.saveIdempotent(body.clientMsgId, merged);
          sendJson(res, 200, merged);
        } catch (err) {
          const status = err instanceof GitLabPermissionError ? 403 : 500;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const approvalMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/approvals\/([^/]+)$/);
      if (req.method === 'POST' && approvalMatch) {
        const taskId = decodeURIComponent(approvalMatch[1]);
        const messageId = decodeURIComponent(approvalMatch[2]);
        const body = await readJsonBody<ResolveApprovalInput>(req);
        if (!body.clientMsgId || typeof body.approved !== 'boolean') {
          sendJson(res, 400, { error: 'clientMsgId and approved are required' });
          return;
        }
        const cached = store.getIdempotent(body.clientMsgId);
        if (cached) {
          sendJson(res, 200, cached);
          return;
        }
        const updated = store.updateApproval(taskId, messageId, body.approved, body.note);
        if (!updated) {
          sendJson(res, 404, { error: 'approval_not_found' });
          return;
        }
        broadcast(updated.event);

        const resolver = pendingApprovals.get(messageId);
        if (resolver) {
          pendingApprovals.delete(messageId);
          resolver(body.approved);
        } else {
          const task = store.getTask(taskId);
          if (task) {
            task.status = body.approved ? 'done' : 'in_progress';
            task.steps = task.steps.map((s) =>
              s.status === 'blocked' ? { ...s, status: body.approved ? 'done' : 'in_progress', updatedAt: Date.now() } : s,
            );
            broadcast(store.upsertTask(task));
          }
        }

        store.saveIdempotent(body.clientMsgId, updated.message);
        sendJson(res, 200, updated.message);
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url ?? '/ws', `http://${host}`);
    const presented = url.searchParams.get('token') ?? '';
    if (presented !== token) {
      ws.close(4001, 'unauthorized');
      return;
    }

    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));

    const afterSeqParam = url.searchParams.get('afterSeq');
    if (afterSeqParam !== null) {
      const afterSeq = Number(afterSeqParam);
      const { events, needsSnapshot } = store.getEventsAfter(afterSeq);
      if (needsSnapshot) {
        const snap = buildSnapshot();
        ws.send(JSON.stringify({ type: 'snapshot', snapshot: snap, seq: snap.seq, ts: Date.now() }));
      } else {
        for (const ev of events) ws.send(JSON.stringify(ev));
      }
    }
  });

  const heartbeatTimer = setInterval(() => {
    const hb: QuestEvent = { type: 'heartbeat', seq: store.getCurrentSeq(), ts: Date.now() };
    broadcast(hb);
  }, 15_000);

  await new Promise<void>((resolve) => {
    server.listen(requestedPort, host, () => resolve());
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : requestedPort;

  return {
    server,
    wss,
    port: actualPort,
    baseUrl: `http://${host}:${actualPort}`,
    wsUrl: `ws://${host}:${actualPort}/ws`,
    token,
    async close() {
      clearInterval(heartbeatTimer);
      for (const handle of liveHandles.values()) handle.stop();
      liveHandles.clear();
      for (const ws of sockets) ws.close();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
