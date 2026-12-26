import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { QuestClient } from '@quest/client';
import type {
  AgentRole,
  ExecuteOperationResponse,
  OperationDefinition,
  QuestEvent,
  Task,
  TaskWorktreeInfo,
} from '@quest/protocol';
import type { AgentCallbacks, AgentRuntime, LiveAgentHandle } from '../runtime/types.js';
import { QuestStore } from '../store.js';
import { startTestDaemonServer } from '../test-helpers.js';
import { createTaskWorktree } from '../worktree.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function canonicalRealPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function initTempGitRepo(repoDir: string, opts?: { setupScript?: string }): void {
  fs.mkdirSync(repoDir, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Quest Synthetic',
    GIT_AUTHOR_EMAIL: 'synthetic@example.test',
    GIT_COMMITTER_NAME: 'Quest Synthetic',
    GIT_COMMITTER_EMAIL: 'synthetic@example.test',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Temp Git Repo\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'initial-content\n', 'utf8');
  if (opts?.setupScript) {
    const questDir = path.join(repoDir, '.quest');
    fs.mkdirSync(questDir, { recursive: true });
    fs.writeFileSync(path.join(questDir, 'setup.sh'), opts.setupScript, { mode: 0o755 });
  }
  execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
}

async function execOp<T = unknown>(
  baseUrl: string,
  token: string,
  body: {
    operationId: string;
    targetId?: string;
    params?: Record<string, unknown>;
    idempotencyKey?: string;
    approvalId?: string;
  },
): Promise<{
  status: number;
  json: ExecuteOperationResponse<T> & { error?: string; code?: string };
}> {
  const res = await fetch(`${baseUrl}/api/operations/execute`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as ExecuteOperationResponse<T> & {
    error?: string;
    code?: string;
  };
  return { status: res.status, json };
}

test('M3.5.4 B: operation catalog exposes task.list and worktree.* and task.list strictly enforces authorized scopes', async () => {
  const root = makeTempDir('quest-m354-tasklist-');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  initTempGitRepo(repoA);
  initTempGitRepo(repoB);

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    worktreesRoot: path.join(root, 'worktrees'),
  });

  try {
    const human = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    // 1. Catalog check for dynamic CLI discovery
    const defs: OperationDefinition[] = await human.listOperations();
    const byId = new Map(defs.map((d) => [d.id, d]));
    assert.equal(byId.get('task.list')?.agentPolicy, 'allow_if_granted');
    assert.equal(byId.get('worktree.read')?.scopeKind, 'task');
    assert.equal(byId.get('worktree.read')?.agentPolicy, 'allow_if_granted');
    assert.equal(byId.get('worktree.create')?.scopeKind, 'task');
    assert.equal(byId.get('worktree.create')?.requiresIdempotency, true);
    assert.equal(byId.get('worktree.create')?.agentPolicy, 'require_approval');
    assert.equal(byId.get('worktree.archive')?.scopeKind, 'task');
    assert.equal(byId.get('worktree.archive')?.requiresIdempotency, true);
    assert.equal(byId.get('worktree.archive')?.agentPolicy, 'require_approval');

    // Seed two projects and tasks
    const projA = await human.bindProject({ rootPath: repoA, name: 'Project A' });
    const projB = await human.bindProject({ rootPath: repoB, name: 'Project B' });

    const taskA1 = await human.createTask({
      projectId: projA.id,
      title: 'A1 后端接口',
      description: '实现任务列表筛选',
      tags: ['backend', 'm354'],
    });
    await human.updateTaskStatus(taskA1.id, { status: 'in_progress' });

    const taskA2 = await human.createTask({
      projectId: projA.id,
      title: 'A2 前端联动',
      description: '等待后续',
      tags: ['frontend'],
    });
    const taskB1 = await human.createTask({
      projectId: projB.id,
      title: 'B1 独立项目任务',
      description: '跨项目隔离目标',
      tags: ['backend'],
    });
    const taskUnassigned = await human.createTask({
      title: 'U1 未归属任务',
      description: '不属于任何项目',
      tags: ['misc'],
    });

    // 2. Human GET /api/tasks vs POST /api/operations/execute (task.list) parity
    const humanAll = await human.listTasks();
    assert.equal(humanAll.length, 4);

    const humanFilteredRest = await human.listTasks({
      projectId: projA.id,
      status: 'in_progress',
      tag: 'backend',
      query: '后端',
    });
    const humanFilteredOp = await execOp<Task[]>(daemon.baseUrl, daemon.token, {
      operationId: 'task.list',
      params: {
        projectId: projA.id,
        status: 'in_progress',
        tag: 'backend',
        query: '后端',
      },
    });
    assert.equal(humanFilteredOp.status, 200);
    assert.deepEqual(
      humanFilteredRest.map((t) => t.id),
      [taskA1.id],
    );
    assert.deepEqual(humanFilteredOp.json.result, humanFilteredRest);

    // 3. Quest-scoped Agent gets exact same list as Human
    const questGrant = await human.createAgentGrant({
      label: 'quest-reader',
      scopeKind: 'quest',
      allowedOperations: ['task.list'],
    });
    const questList = await execOp<Task[]>(daemon.baseUrl, questGrant.token, {
      operationId: 'task.list',
    });
    assert.equal(questList.status, 200);
    assert.deepEqual(
      questList.json.result?.map((t) => t.id),
      humanAll.map((t) => t.id),
    );

    // 4. Project-scoped Agent only sees tasks in Project A and is denied cross-project/unassigned filters
    const projAGrant = await human.createAgentGrant({
      label: 'proj-a-reader',
      scopeKind: 'project',
      projectId: projA.id,
      allowedOperations: ['task.list'],
    });
    const projAList = await execOp<Task[]>(daemon.baseUrl, projAGrant.token, {
      operationId: 'task.list',
    });
    assert.equal(projAList.status, 200);
    assert.deepEqual(
      (projAList.json.result ?? []).map((t) => t.id).sort(),
      [taskA1.id, taskA2.id].sort(),
    );

    const projACrossFilter = await execOp<Task[]>(daemon.baseUrl, projAGrant.token, {
      operationId: 'task.list',
      params: { projectId: projB.id },
    });
    assert.equal(projACrossFilter.status, 403);
    assert.equal(projACrossFilter.json.code, 'cross_project_scope_denied');

    const projAUnassignedFilter = await execOp<Task[]>(daemon.baseUrl, projAGrant.token, {
      operationId: 'task.list',
      params: { projectId: null },
    });
    assert.equal(projAUnassignedFilter.status, 403);
    assert.equal(projAUnassignedFilter.json.code, 'cross_project_scope_denied');

    // 5. Task-scoped Agent only sees its own task and is denied cross-task/cross-project filters
    const taskA1Grant = await human.createAgentGrant({
      label: 'task-a1-reader',
      scopeKind: 'task',
      taskId: taskA1.id,
      allowedOperations: ['task.list'],
    });
    const taskA1List = await execOp<Task[]>(daemon.baseUrl, taskA1Grant.token, {
      operationId: 'task.list',
    });
    assert.equal(taskA1List.status, 200);
    assert.deepEqual(
      (taskA1List.json.result ?? []).map((t) => t.id),
      [taskA1.id],
    );

    const taskA1CrossProject = await execOp<Task[]>(daemon.baseUrl, taskA1Grant.token, {
      operationId: 'task.list',
      params: { projectId: projB.id },
    });
    assert.equal(taskA1CrossProject.status, 403);
    assert.equal(taskA1CrossProject.json.code, 'cross_project_scope_denied');

    const taskA1CrossTask = await execOp<Task[]>(daemon.baseUrl, taskA1Grant.token, {
      operationId: 'task.list',
      targetId: taskB1.id,
    });
    assert.equal(taskA1CrossTask.status, 403);
    assert.equal(taskA1CrossTask.json.code, 'cross_task_scope_denied');

    // 6. Agent without task.list grant is rejected; direct human endpoint is 401 + audited
    const noListGrant = await human.createAgentGrant({
      label: 'no-list-agent',
      scopeKind: 'quest',
      allowedOperations: ['project.list'],
    });
    const deniedNoGrant = await execOp<Task[]>(daemon.baseUrl, noListGrant.token, {
      operationId: 'task.list',
    });
    assert.equal(deniedNoGrant.status, 403);
    assert.equal(deniedNoGrant.json.code, 'operation_not_granted');

    const directHumanRes = await fetch(`${daemon.baseUrl}/api/tasks`, {
      headers: { Authorization: `Bearer ${questGrant.token}` },
    });
    assert.equal(directHumanRes.status, 401);

    const audit = await human.listOperationAudit({ operationId: 'task.list', limit: 30 });
    assert.ok(
      audit.some((a) => a.reasonCode === 'human_endpoint_agent_denied'),
      'direct agent access to GET /api/tasks must be audited as task.list',
    );
    assert.ok(
      !JSON.stringify(audit).includes(questGrant.token),
      'audit records must never leak agent tokens',
    );
    assert.ok(taskUnassigned.id);
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.4 B: Human vs authorized Agent worktree.read/create/archive parity, runtime cwd switching, WS sync, and cross-scope denial', async () => {
  const root = makeTempDir('quest-m354-wt-parity-');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  const worktreesRoot = path.join(root, 'worktrees');
  initTempGitRepo(repoA);
  initTempGitRepo(repoB);

  const turnsByTask: Record<string, string[]> = {};
  const mockRuntime: AgentRuntime = {
    kind: 'codex',
    async start(task: Task, _role: AgentRole, callbacks: AgentCallbacks): Promise<LiveAgentHandle> {
      const boundCwd =
        task.worktree && !task.worktree.archived ? task.worktree.path : task.cwd ?? '';
      let alive = true;
      callbacks.onExternalSessionId(`ext-${task.id}-${Math.random().toString(36).slice(2, 6)}`);
      return {
        async sendTurn() {
          const turnId = `turn-${Math.random().toString(36).slice(2, 8)}`;
          turnsByTask[task.id] = turnsByTask[task.id] ?? [];
          turnsByTask[task.id].push(boundCwd);
          callbacks.onStatus('working', 'running', turnId);
          callbacks.onDelta(`ran in ${path.basename(boundCwd)}`);
          callbacks.onStatus('idle', undefined, turnId);
          return `ran in ${path.basename(boundCwd)}`;
        },
        async interrupt() {},
        stop() {
          alive = false;
        },
        isAlive() {
          return alive;
        },
      };
    },
  };

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    worktreesRoot,
    runtimes: { codex: mockRuntime },
  });

  const wsEvents: QuestEvent[] = [];
  const ws = new WebSocket(`${daemon.wsUrl}?token=${encodeURIComponent(daemon.token)}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (data) => {
    wsEvents.push(JSON.parse(String(data)) as QuestEvent);
  });

  try {
    const human = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const projA = await human.bindProject({ rootPath: repoA, name: 'Repo A' });
    const projB = await human.bindProject({ rootPath: repoB, name: 'Repo B' });

    const humanTask = await human.createTask({
      projectId: projA.id,
      title: 'Human Worktree Task',
      description: '人类对照任务',
      roleId: 'role-codex',
    });
    const agentTask = await human.createTask({
      projectId: projA.id,
      title: 'Agent Worktree Task',
      description: 'Agent 对照任务',
      roleId: 'role-codex',
    });
    const otherProjTask = await human.createTask({
      projectId: projB.id,
      title: 'Other Project Task',
      description: '跨项目拒绝目标',
      roleId: 'role-codex',
    });

    // 1. Human flow: read -> create -> runtime turn in worktree -> archive -> runtime turn in base repo
    const humanReadBefore = await human.getWorktree(humanTask.id);
    assert.equal(humanReadBefore.taskId, humanTask.id);
    assert.equal(humanReadBefore.isGitRepo, true);
    assert.equal(humanReadBefore.worktree, null);
    assert.equal(canonicalRealPath(humanReadBefore.effectiveCwd), canonicalRealPath(repoA));

    const humanCreated = await human.createWorktree(humanTask.id, {
      branch: 'quest/human-branch',
    });
    assert.ok(humanCreated.worktree);
    assert.equal(humanCreated.worktree.branch, 'quest/human-branch');
    assert.equal(humanCreated.worktree.archived, false);

    await human.sendMessage(humanTask.id, {
      content: '@Codex run in human wt',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      canonicalRealPath(turnsByTask[humanTask.id][0]),
      canonicalRealPath(humanCreated.worktree.path),
    );

    const humanArchived = await human.archiveWorktree(humanTask.id);
    assert.equal(humanArchived.worktree?.archived, true);
    assert.equal(fs.existsSync(humanCreated.worktree.path), false);

    // 2. Agent flow: project-scoped grant for projA
    const agentGrant = await human.createAgentGrant({
      label: 'proj-a-wt-worker',
      scopeKind: 'project',
      projectId: projA.id,
      allowedOperations: ['worktree.read', 'worktree.create', 'worktree.archive'],
    });

    // Cross-project denial on all 3 worktree ops
    for (const opId of ['worktree.read', 'worktree.create', 'worktree.archive'] as const) {
      const denied = await execOp(daemon.baseUrl, agentGrant.token, {
        operationId: opId,
        targetId: otherProjTask.id,
        ...(opId !== 'worktree.read' ? { idempotencyKey: `cross-${opId}` } : {}),
      });
      assert.equal(denied.status, 403, `${opId} must deny cross-project target`);
      assert.equal(denied.json.code, 'cross_project_scope_denied');
    }

    // Task-scoped agent cross-task denial
    const taskOnlyGrant = await human.createAgentGrant({
      label: 'task-only-wt',
      scopeKind: 'task',
      taskId: agentTask.id,
      allowedOperations: ['worktree.read', 'worktree.create', 'worktree.archive'],
    });
    const crossTaskRead = await execOp(daemon.baseUrl, taskOnlyGrant.token, {
      operationId: 'worktree.read',
      targetId: humanTask.id,
    });
    assert.equal(crossTaskRead.status, 403);
    assert.equal(crossTaskRead.json.code, 'cross_task_scope_denied');

    // Run a turn before worktree creation so there's an idle handle bound to repoA
    await human.sendMessage(agentTask.id, {
      content: '@Codex initial base turn',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(canonicalRealPath(turnsByTask[agentTask.id][0]), canonicalRealPath(repoA));

    // Agent worktree.read matches human GET /api/tasks/:id/worktree
    const agentReadBefore = await execOp<TaskWorktreeInfo>(daemon.baseUrl, agentGrant.token, {
      operationId: 'worktree.read',
      targetId: agentTask.id,
    });
    const humanReadAgentTask = await human.getWorktree(agentTask.id);
    assert.equal(agentReadBefore.status, 200);
    assert.deepEqual(agentReadBefore.json.result, humanReadAgentTask);

    // Agent worktree.create requires idempotencyKey
    const noIdem = await execOp(daemon.baseUrl, agentGrant.token, {
      operationId: 'worktree.create',
      targetId: agentTask.id,
      params: { branch: 'quest/agent-branch' },
    });
    assert.equal(noIdem.status, 400);
    assert.equal(noIdem.json.code, 'idempotency_key_required');

    // Agent worktree.create requires explicit human approval
    const pendingCreate = await execOp<Task>(daemon.baseUrl, agentGrant.token, {
      operationId: 'worktree.create',
      targetId: agentTask.id,
      params: { branch: 'quest/agent-branch' },
      idempotencyKey: 'agent-wt-create-1',
    });
    assert.equal(pendingCreate.status, 202);
    assert.equal(pendingCreate.json.outcome, 'pending_approval');
    const createApprovalId = pendingCreate.json.approval!.id;

    // Verify no worktree created before approval
    assert.equal((await human.getWorktree(agentTask.id)).worktree, null);

    // Human approves -> Agent executes
    await human.resolveOperationApproval(createApprovalId, { approved: true, note: '允许创建工作树' });
    const execCreate = await execOp<Task>(daemon.baseUrl, agentGrant.token, {
      operationId: 'worktree.create',
      targetId: agentTask.id,
      params: { branch: 'quest/agent-branch' },
      idempotencyKey: 'agent-wt-create-1',
      approvalId: createApprovalId,
    });
    assert.equal(execCreate.status, 200);
    assert.equal(execCreate.json.outcome, 'succeeded');
    const agentWt = execCreate.json.result!.worktree!;
    assert.equal(agentWt.branch, 'quest/agent-branch');
    assert.equal(agentWt.archived, false);
    assert.equal(fs.existsSync(agentWt.path), true);

    // WS broadcast observed by human GUI
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(
      wsEvents.some(
        (ev) =>
          ev.type === 'task.upserted' &&
          ev.task.id === agentTask.id &&
          ev.task.worktree?.branch === 'quest/agent-branch',
      ),
    );

    // Stale idle handle was evicted -> next runtime turn runs inside the new Worktree!
    await human.sendMessage(agentTask.id, {
      content: '@Codex turn in agent worktree',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(canonicalRealPath(turnsByTask[agentTask.id][1]), canonicalRealPath(agentWt.path));

    // Agent worktree.read after create matches human GET
    const agentReadAfter = await execOp<TaskWorktreeInfo>(daemon.baseUrl, agentGrant.token, {
      operationId: 'worktree.read',
      targetId: agentTask.id,
    });
    assert.equal(agentReadAfter.status, 200);
    assert.equal(agentReadAfter.json.result?.dirty, false);
    assert.deepEqual(agentReadAfter.json.result, await human.getWorktree(agentTask.id));

    // Agent worktree.archive requires approval -> succeeds on clean worktree -> runtime reverts to base repo
    const pendingArchive = await execOp<Task>(daemon.baseUrl, agentGrant.token, {
      operationId: 'worktree.archive',
      targetId: agentTask.id,
      idempotencyKey: 'agent-wt-archive-1',
    });
    assert.equal(pendingArchive.status, 202);
    const archiveApprovalId = pendingArchive.json.approval!.id;
    await human.resolveOperationApproval(archiveApprovalId, { approved: true });

    const execArchive = await execOp<Task>(daemon.baseUrl, agentGrant.token, {
      operationId: 'worktree.archive',
      targetId: agentTask.id,
      idempotencyKey: 'agent-wt-archive-1',
      approvalId: archiveApprovalId,
    });
    assert.equal(execArchive.status, 200);
    assert.equal(execArchive.json.result?.worktree?.archived, true);
    assert.equal(fs.existsSync(agentWt.path), false);

    await human.sendMessage(agentTask.id, {
      content: '@Codex turn after archive',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(canonicalRealPath(turnsByTask[agentTask.id][2]), canonicalRealPath(repoA));

    // Direct agent access to human worktree endpoints returns 401 and records correct operationId in audit
    for (const [method, expectedOp] of [
      ['GET', 'worktree.read'],
      ['POST', 'worktree.create'],
      ['DELETE', 'worktree.archive'],
    ] as const) {
      const r = await fetch(`${daemon.baseUrl}/api/tasks/${encodeURIComponent(agentTask.id)}/worktree`, {
        method,
        headers: {
          Authorization: `Bearer ${agentGrant.token}`,
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
      });
      assert.equal(r.status, 401);
      const audits = await human.listOperationAudit({ operationId: expectedOp, limit: 10 });
      assert.ok(audits.some((a) => a.reasonCode === 'human_endpoint_agent_denied'));
    }
  } finally {
    ws.close();
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.4 B safety guards: refuse agent repoPath override, unapproved setup.sh, dirty archive, force archive, already-exists, and active run', async () => {
  const root = makeTempDir('quest-m354-safety-');
  const cleanRepo = path.join(root, 'clean-repo');
  const otherRepo = path.join(root, 'other-repo');
  const scriptRepo = path.join(root, 'script-repo');
  const worktreesRoot = path.join(root, 'worktrees');
  const setupMarker = path.join(root, 'SETUP_RAN_MARKER');

  initTempGitRepo(cleanRepo);
  initTempGitRepo(otherRepo);
  initTempGitRepo(scriptRepo, {
    setupScript: `#!/usr/bin/env bash\necho "ran" > "${setupMarker.replace(/\\/g, '/')}"\n`,
  });

  const activeTurnGate = createDeferred<void>();
  const activeTurnStarted = createDeferred<void>();
  let holdNextTurn = false;

  const mockRuntime: AgentRuntime = {
    kind: 'codex',
    async start(task: Task, _role: AgentRole, callbacks: AgentCallbacks): Promise<LiveAgentHandle> {
      let alive = true;
      callbacks.onExternalSessionId(`ext-${task.id}`);
      return {
        async sendTurn() {
          const turnId = `turn-${Math.random().toString(36).slice(2, 8)}`;
          callbacks.onStatus('working', 'running', turnId);
          if (holdNextTurn) {
            activeTurnStarted.resolve();
            await activeTurnGate.promise;
          }
          callbacks.onDelta('ok');
          callbacks.onStatus('idle', undefined, turnId);
          return 'ok';
        },
        async interrupt() {
          activeTurnGate.resolve();
        },
        stop() {
          alive = false;
        },
        isAlive() {
          return alive;
        },
      };
    },
  };

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    worktreesRoot,
    runtimes: { codex: mockRuntime },
  });

  try {
    const human = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const cleanProj = await human.bindProject({ rootPath: cleanRepo, name: 'Clean Repo' });
    const scriptProj = await human.bindProject({ rootPath: scriptRepo, name: 'Script Repo' });

    const taskClean = await human.createTask({
      projectId: cleanProj.id,
      title: 'Clean Safety Task',
      description: '验证安全边界',
      roleId: 'role-codex',
    });
    const taskScript = await human.createTask({
      projectId: scriptProj.id,
      title: 'Script Safety Task',
      description: '验证未审批脚本拒绝',
      roleId: 'role-codex',
    });

    const grant = await human.createAgentGrant({
      label: 'safety-agent',
      scopeKind: 'quest',
      allowedOperations: ['worktree.read', 'worktree.create', 'worktree.archive'],
    });

    const approveAndRun = async (req: {
      operationId: 'worktree.create' | 'worktree.archive';
      targetId: string;
      params?: Record<string, unknown>;
      idempotencyKey: string;
    }) => {
      const pending = await execOp(daemon.baseUrl, grant.token, req);
      assert.equal(pending.status, 202);
      const approvalId = pending.json.approval!.id;
      await human.resolveOperationApproval(approvalId, { approved: true });
      return execOp<Task>(daemon.baseUrl, grant.token, { ...req, approvalId });
    };

    // 1. Agent cannot override source directory with arbitrary repoPath (rejected immediately before approval)
    const overrideRes = await execOp<Task>(daemon.baseUrl, grant.token, {
      operationId: 'worktree.create',
      targetId: taskClean.id,
      params: { repoPath: otherRepo, branch: 'quest/override-attempt' },
      idempotencyKey: 'guard-override-1',
    });
    assert.equal(overrideRes.status, 403);
    assert.equal(overrideRes.json.code, 'worktree_repo_override_denied');
    assert.match(overrideRes.json.error ?? '', /人类/);
    assert.equal((await human.getWorktree(taskClean.id)).worktree, null);

    // 2. Agent refuses repository with unapproved .quest/setup.sh (zero script execution, zero leftover worktree)
    const scriptInfo = await execOp<TaskWorktreeInfo>(daemon.baseUrl, grant.token, {
      operationId: 'worktree.read',
      targetId: taskScript.id,
    });
    assert.equal(scriptInfo.status, 200);
    assert.equal(scriptInfo.json.result?.hasSetupScript, true);

    const scriptRes = await approveAndRun({
      operationId: 'worktree.create',
      targetId: taskScript.id,
      params: { branch: 'quest/script-attempt' },
      idempotencyKey: 'guard-script-1',
    });
    assert.equal(scriptRes.status, 403);
    assert.equal(scriptRes.json.code, 'worktree_setup_script_requires_human');
    assert.match(scriptRes.json.error ?? '', /人类/);
    assert.equal(fs.existsSync(setupMarker), false, '.quest/setup.sh must NEVER run for agent');
    assert.equal((await human.getWorktree(taskScript.id)).worktree, null);

    // Human entrypoint CAN still create worktree and run .quest/setup.sh as before
    const humanScriptWt = await human.createWorktree(taskScript.id, {
      branch: 'quest/human-script-ok',
    });
    assert.ok(humanScriptWt.worktree);
    assert.equal(fs.existsSync(setupMarker), true, 'human createWorktree still runs .quest/setup.sh');

    // 3. Agent creates clean worktree, then duplicate create with new idempotencyKey is rejected
    const createdClean = await approveAndRun({
      operationId: 'worktree.create',
      targetId: taskClean.id,
      params: { branch: 'quest/clean-wt' },
      idempotencyKey: 'guard-clean-create-1',
    });
    assert.equal(createdClean.status, 200);
    const wtPath = createdClean.json.result!.worktree!.path;

    const dupCreate = await execOp<Task>(daemon.baseUrl, grant.token, {
      operationId: 'worktree.create',
      targetId: taskClean.id,
      params: { branch: 'quest/another-branch' },
      idempotencyKey: 'guard-clean-create-2',
    });
    assert.equal(dupCreate.status, 409);
    assert.equal(dupCreate.json.code, 'worktree_already_exists');

    // 4. Dirty worktree (untracked + modified file): agent archive refused, files preserved!
    const untrackedFile = path.join(wtPath, 'uncommitted-notes.txt');
    fs.writeFileSync(untrackedFile, 'do not delete me\n', 'utf8');

    const dirtyRead = await execOp<TaskWorktreeInfo>(daemon.baseUrl, grant.token, {
      operationId: 'worktree.read',
      targetId: taskClean.id,
    });
    assert.equal(dirtyRead.status, 200);
    assert.equal(dirtyRead.json.result?.dirty, true);
    assert.ok(dirtyRead.json.result?.dirtyFiles?.includes('uncommitted-notes.txt'));

    // Agent passing force: true is explicitly denied immediately
    const forceArchiveRes = await execOp<Task>(daemon.baseUrl, grant.token, {
      operationId: 'worktree.archive',
      targetId: taskClean.id,
      params: { force: true },
      idempotencyKey: 'guard-force-archive-1',
    });
    assert.equal(forceArchiveRes.status, 403);
    assert.equal(forceArchiveRes.json.code, 'worktree_force_archive_denied');
    assert.equal(fs.existsSync(untrackedFile), true);

    // Agent normal archive on dirty worktree is refused with human-handling path
    const dirtyArchiveRes = await approveAndRun({
      operationId: 'worktree.archive',
      targetId: taskClean.id,
      idempotencyKey: 'guard-dirty-archive-1',
    });
    assert.equal(dirtyArchiveRes.status, 409);
    assert.equal(dirtyArchiveRes.json.code, 'worktree_dirty_requires_human');
    assert.match(dirtyArchiveRes.json.error ?? '', /人类/);
    assert.equal(fs.existsSync(untrackedFile), true, 'uncommitted file must be preserved');
    assert.equal((await human.getWorktree(taskClean.id)).worktree?.archived, false);

    // Clean up uncommitted file -> now verify active runtime blocks archive!
    fs.unlinkSync(untrackedFile);
    holdNextTurn = true;
    await human.sendMessage(taskClean.id, {
      content: '@Codex long running turn',
      targetRoleIds: ['role-codex'],
    });
    await activeTurnStarted.promise;

    const blockedActiveRes = await approveAndRun({
      operationId: 'worktree.archive',
      targetId: taskClean.id,
      idempotencyKey: 'guard-active-archive-1',
    });
    assert.equal(blockedActiveRes.status, 409);
    assert.equal(blockedActiveRes.json.code, 'worktree_change_blocked_by_active_run');

    // Release active turn -> agent archive now succeeds cleanly
    holdNextTurn = false;
    activeTurnGate.resolve();
    await new Promise((r) => setTimeout(r, 80));

    const cleanArchiveRes = await approveAndRun({
      operationId: 'worktree.archive',
      targetId: taskClean.id,
      idempotencyKey: 'guard-clean-archive-2',
    });
    assert.equal(cleanArchiveRes.status, 200);
    assert.equal(cleanArchiveRes.json.result?.worktree?.archived, true);
    assert.equal(fs.existsSync(wtPath), false);
  } finally {
    activeTurnGate.resolve();
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.4 B resilience: restart approval persistence, param/target tamper rejection, concurrent idempotent dedup, and per-task lock', async () => {
  const root = makeTempDir('quest-m354-resilience-');
  const dbPath = path.join(root, 'quest.sqlite');
  const repoDir = path.join(root, 'repo');
  const worktreesRoot = path.join(root, 'worktrees');
  initTempGitRepo(repoDir);

  let taskAId = '';
  let taskBId = '';
  let agentToken = '';
  let approvalId = '';

  // Phase 1: Create tasks, request approval, approve, then restart daemon BEFORE execution
  const store1 = new QuestStore({ dbPath, seedDemo: false });
  const daemon1 = await startTestDaemonServer({ store: store1, port: 0, worktreesRoot });
  try {
    const human1 = new QuestClient({ baseUrl: daemon1.baseUrl, token: daemon1.token });
    const proj = await human1.bindProject({ rootPath: repoDir, name: 'Resilience Repo' });
    const taskA = await human1.createTask({
      projectId: proj.id,
      title: 'Resilience Task A',
      description: '重启与并发测试 A',
    });
    const taskB = await human1.createTask({
      projectId: proj.id,
      title: 'Resilience Task B',
      description: '重启与并发测试 B',
    });
    taskAId = taskA.id;
    taskBId = taskB.id;

    const grant = await human1.createAgentGrant({
      label: 'resilience-agent',
      scopeKind: 'quest',
      allowedOperations: ['worktree.read', 'worktree.create', 'worktree.archive'],
    });
    agentToken = grant.token;

    const pending = await execOp(daemon1.baseUrl, agentToken, {
      operationId: 'worktree.create',
      targetId: taskAId,
      params: { branch: 'quest/approved-branch' },
      idempotencyKey: 'resilience-idem-1',
    });
    assert.equal(pending.status, 202);
    approvalId = pending.json.approval!.id;
    await human1.resolveOperationApproval(approvalId, { approved: true });
  } finally {
    await daemon1.close();
    store1.close();
  }

  // Phase 2: Restart daemon with a controllable slow createWorktree wrapper to test tamper + concurrency
  const slowGate = createDeferred<void>();
  const slowEntered = createDeferred<void>();
  let createCalls = 0;

  const store2 = new QuestStore({ dbPath, seedDemo: false });
  const daemon2 = await startTestDaemonServer({
    store: store2,
    port: 0,
    worktreesRoot,
    createWorktree: async (opts) => {
      createCalls += 1;
      slowEntered.resolve();
      await slowGate.promise;
      return createTaskWorktree(opts);
    },
  });

  try {
    const human2 = new QuestClient({ baseUrl: daemon2.baseUrl, token: daemon2.token });

    // 1. Tamper branch param -> 409 approval_params_mismatch (ticket NOT consumed!)
    const tamperParam = await execOp(daemon2.baseUrl, agentToken, {
      operationId: 'worktree.create',
      targetId: taskAId,
      params: { branch: 'quest/tampered-branch' },
      idempotencyKey: 'resilience-idem-1',
      approvalId,
    });
    assert.equal(tamperParam.status, 409);
    assert.equal(tamperParam.json.code, 'approval_params_mismatch');

    // 2. Tamper targetId -> 403 approval_binding_mismatch (ticket NOT consumed!)
    const tamperTarget = await execOp(daemon2.baseUrl, agentToken, {
      operationId: 'worktree.create',
      targetId: taskBId,
      params: { branch: 'quest/approved-branch' },
      idempotencyKey: 'resilience-idem-1',
      approvalId,
    });
    assert.equal(tamperTarget.status, 403);
    assert.equal(tamperTarget.json.code, 'approval_binding_mismatch');

    // 3. Different idempotencyKey with original approvalId -> 409 idempotency_conflict (ticket NOT consumed!)
    const tamperIdem = await execOp(daemon2.baseUrl, agentToken, {
      operationId: 'worktree.create',
      targetId: taskAId,
      params: { branch: 'quest/approved-branch' },
      idempotencyKey: 'resilience-idem-other',
      approvalId,
    });
    assert.equal(tamperIdem.status, 409);
    assert.equal(tamperIdem.json.code, 'idempotency_conflict');

    // 4. Fire two concurrent identical retries + one competing human createWorktree on same taskId
    const req1 = execOp<Task>(daemon2.baseUrl, agentToken, {
      operationId: 'worktree.create',
      targetId: taskAId,
      params: { branch: 'quest/approved-branch' },
      idempotencyKey: 'resilience-idem-1',
      approvalId,
    });
    await slowEntered.promise;

    const req2 = execOp<Task>(daemon2.baseUrl, agentToken, {
      operationId: 'worktree.create',
      targetId: taskAId,
      params: { branch: 'quest/approved-branch' },
      idempotencyKey: 'resilience-idem-1',
      approvalId,
    });

    // Competing human request on the same taskId hits pendingWorktreeOps lock -> 409
    await assert.rejects(
      () => human2.createWorktree(taskAId, { branch: 'quest/competing-human' }),
      /worktree_operation_in_progress/,
    );

    slowGate.resolve();
    const [res1, res2] = await Promise.all([req1, req2]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    assert.equal(createCalls, 1, 'concurrent idempotent retries must invoke createWorktree exactly once');
    assert.equal(res1.json.result?.worktree?.branch, 'quest/approved-branch');
    assert.equal(res2.json.result?.worktree?.branch, 'quest/approved-branch');
    assert.equal(res2.json.deduplicated, true);
  } finally {
    slowGate.resolve();
    await daemon2.close();
    store2.close();
  }

  // Phase 3: Third daemon restart -> retry with original idempotencyKey returns persisted deduplicated result
  const store3 = new QuestStore({ dbPath, seedDemo: false });
  const daemon3 = await startTestDaemonServer({ store: store3, port: 0, worktreesRoot });
  try {
    const replayAfterRestart = await execOp<Task>(daemon3.baseUrl, agentToken, {
      operationId: 'worktree.create',
      targetId: taskAId,
      params: { branch: 'quest/approved-branch' },
      idempotencyKey: 'resilience-idem-1',
      approvalId,
    });
    assert.equal(replayAfterRestart.status, 200);
    assert.equal(replayAfterRestart.json.deduplicated, true);
    assert.equal(replayAfterRestart.json.result?.worktree?.branch, 'quest/approved-branch');
  } finally {
    await daemon3.close();
    store3.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.4 B review B1: archive approval binds specific worktree instance across rebuilds (different or same path/branch) and restart, and create detects source dir drift', async () => {
  const root = makeTempDir('quest-m354-b1-');
  const dbPath = path.join(root, 'quest.sqlite');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  const worktreesRoot = path.join(root, 'worktrees');
  initTempGitRepo(repoA);
  initTempGitRepo(repoB);

  let taskArchiveId = '';
  let taskCreateId = '';
  let projBId = '';
  let agentToken = '';
  let approvalBId = '';
  let approvalCreateId = '';
  let wtBInstanceId = '';
  let wtBPath = '';

  // Phase 1: Test different-branch replacement + prepare same-path/same-branch & create-drift approvals before restart
  const store1 = new QuestStore({ dbPath, seedDemo: false });
  const daemon1 = await startTestDaemonServer({ store: store1, port: 0, worktreesRoot });
  try {
    const human1 = new QuestClient({ baseUrl: daemon1.baseUrl, token: daemon1.token });
    const projA = await human1.bindProject({ rootPath: repoA, name: 'Repo A' });
    const projB = await human1.bindProject({ rootPath: repoB, name: 'Repo B' });
    projBId = projB.id;

    const taskArchive = await human1.createTask({
      projectId: projA.id,
      title: 'B1 Archive Instance Task',
      description: '验证工作树实例绑定',
    });
    taskArchiveId = taskArchive.id;

    const taskCreate = await human1.createTask({
      projectId: projA.id,
      title: 'B1 Create Drift Task',
      description: '验证源目录漂移拦截',
    });
    taskCreateId = taskCreate.id;

    const grant = await human1.createAgentGrant({
      label: 'b1-agent',
      scopeKind: 'quest',
      allowedOperations: ['worktree.read', 'worktree.create', 'worktree.archive'],
    });
    agentToken = grant.token;

    // 1. Create Worktree A (branch-a), request & approve archive for A
    const wtA = (await human1.createWorktree(taskArchiveId, { branch: 'quest/branch-a' })).worktree!;
    assert.ok(wtA.instanceId, 'worktree must carry a persistent instanceId');

    const pendingA = await execOp<Task>(daemon1.baseUrl, agentToken, {
      operationId: 'worktree.archive',
      targetId: taskArchiveId,
      idempotencyKey: 'b1-archive-a',
    });
    assert.equal(pendingA.status, 202);
    const approvalA = pendingA.json.approval!;
    assert.equal(approvalA.paramsSummary?.worktreeInstanceId, wtA.instanceId);
    assert.equal(approvalA.paramsSummary?.branch, 'quest/branch-a');
    await human1.resolveOperationApproval(approvalA.id, { approved: true });

    // Human archives A and creates Worktree B on a DIFFERENT branch (branch-b)
    await human1.archiveWorktree(taskArchiveId);
    const wtB = (await human1.createWorktree(taskArchiveId, { branch: 'quest/branch-b' })).worktree!;
    assert.notEqual(wtB.instanceId, wtA.instanceId);
    wtBInstanceId = wtB.instanceId!;
    wtBPath = wtB.path;

    // Executing old approval for A MUST be rejected and MUST NOT touch Worktree B!
    const staleExecA = await execOp<Task>(daemon1.baseUrl, agentToken, {
      operationId: 'worktree.archive',
      targetId: taskArchiveId,
      idempotencyKey: 'b1-archive-a',
      approvalId: approvalA.id,
    });
    assert.equal(staleExecA.status, 409);
    assert.equal(staleExecA.json.code, 'worktree_instance_mismatch');
    assert.equal(fs.existsSync(wtB.path), true, 'Worktree B must remain intact on disk');
    const currentAfterStaleA = await human1.getWorktree(taskArchiveId);
    assert.equal(currentAfterStaleA.worktree?.branch, 'quest/branch-b');
    assert.equal(currentAfterStaleA.worktree?.archived, false);

    // 2. Request & approve archive for Worktree B, then restart before execution
    const pendingB = await execOp<Task>(daemon1.baseUrl, agentToken, {
      operationId: 'worktree.archive',
      targetId: taskArchiveId,
      idempotencyKey: 'b1-archive-b',
    });
    assert.equal(pendingB.status, 202);
    approvalBId = pendingB.json.approval!.id;
    await human1.resolveOperationApproval(approvalBId, { approved: true });

    // 3. Request & approve worktree.create on taskCreate (bound to Repo A), then restart
    const pendingCreate = await execOp<Task>(daemon1.baseUrl, agentToken, {
      operationId: 'worktree.create',
      targetId: taskCreateId,
      params: { branch: 'quest/create-drift' },
      idempotencyKey: 'b1-create-drift',
    });
    assert.equal(pendingCreate.status, 202);
    assert.equal(
      canonicalRealPath(String(pendingCreate.json.approval!.paramsSummary?.repoPath)),
      canonicalRealPath(repoA),
    );
    approvalCreateId = pendingCreate.json.approval!.id;
    await human1.resolveOperationApproval(approvalCreateId, { approved: true });
  } finally {
    await daemon1.close();
    store1.close();
  }

  // Phase 2: Restart Daemon -> rebuild Worktree C at SAME path AND SAME branch, and drift taskCreate's source dir!
  const store2 = new QuestStore({ dbPath, seedDemo: false });
  const daemon2 = await startTestDaemonServer({ store: store2, port: 0, worktreesRoot });
  try {
    const human2 = new QuestClient({ baseUrl: daemon2.baseUrl, token: daemon2.token });

    // Human archives B and recreates C on the EXACT SAME path and branch (quest/branch-b)
    await human2.archiveWorktree(taskArchiveId);
    const wtC = (await human2.createWorktree(taskArchiveId, { branch: 'quest/branch-b' })).worktree!;
    assert.equal(canonicalRealPath(wtC.path), canonicalRealPath(wtBPath));
    assert.equal(wtC.branch, 'quest/branch-b');
    assert.notEqual(wtC.instanceId, wtBInstanceId, 'recreated worktree must have a fresh instanceId');

    // Old approval for B MUST be rejected even though path and branch match!
    const staleExecB = await execOp<Task>(daemon2.baseUrl, agentToken, {
      operationId: 'worktree.archive',
      targetId: taskArchiveId,
      idempotencyKey: 'b1-archive-b',
      approvalId: approvalBId,
    });
    assert.equal(staleExecB.status, 409);
    assert.equal(staleExecB.json.code, 'worktree_instance_mismatch');
    assert.equal(fs.existsSync(wtC.path), true, 'recreated Worktree C must remain untouched');
    assert.equal((await human2.getWorktree(taskArchiveId)).worktree?.archived, false);

    // Drift taskCreate's source directory (simulate reassigning project + cwd to Repo B)
    const driftedTask = store2.getTask(taskCreateId)!;
    driftedTask.projectId = projBId;
    driftedTask.cwd = repoB;
    store2.upsertTask(driftedTask);

    const driftedCreate = await execOp<Task>(daemon2.baseUrl, agentToken, {
      operationId: 'worktree.create',
      targetId: taskCreateId,
      params: { branch: 'quest/create-drift' },
      idempotencyKey: 'b1-create-drift',
      approvalId: approvalCreateId,
    });
    assert.equal(driftedCreate.status, 409);
    assert.equal(driftedCreate.json.code, 'worktree_target_drifted');
    assert.equal((await human2.getWorktree(taskCreateId)).worktree, null);
  } finally {
    await daemon2.close();
    store2.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.4 B review B2: worktree.read detects .gitignore files and directories without leaking secrets, Agent archive refuses deletion, Human archive still works', async () => {
  const root = makeTempDir('quest-m354-b2-');
  const repoDir = path.join(root, 'repo-ignored');
  const worktreesRoot = path.join(root, 'worktrees');
  initTempGitRepo(repoDir);

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Quest Synthetic',
    GIT_AUTHOR_EMAIL: 'synthetic@example.test',
    GIT_COMMITTER_NAME: 'Quest Synthetic',
    GIT_COMMITTER_EMAIL: 'synthetic@example.test',
  };
  fs.writeFileSync(
    path.join(repoDir, '.gitignore'),
    'ignored.txt\nignored-dir/\nempty-ignored-dir/\n.env.secret\n',
    'utf8',
  );
  execFileSync('git', ['add', '.gitignore'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'Add gitignore'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const daemon = await startTestDaemonServer({ store, port: 0, worktreesRoot });
  try {
    const human = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const proj = await human.bindProject({ rootPath: repoDir, name: 'Ignored Repo' });
    const task = await human.createTask({
      projectId: proj.id,
      title: 'B2 Ignored Files Task',
      description: '验证被忽略文件与目录保护',
    });

    const wt = (await human.createWorktree(task.id, { branch: 'quest/b2-ignored' })).worktree!;
    const ignoredFile = path.join(wt.path, 'ignored.txt');
    const ignoredDir = path.join(wt.path, 'ignored-dir');
    const ignoredNested = path.join(ignoredDir, 'local.txt');
    const emptyIgnoredDir = path.join(wt.path, 'empty-ignored-dir');
    const envSecret = path.join(wt.path, '.env.secret');

    fs.writeFileSync(ignoredFile, 'SYNTHETIC_IGNORED_CONTENT_123\n', 'utf8');
    fs.mkdirSync(ignoredDir, { recursive: true });
    fs.writeFileSync(ignoredNested, 'nested ignored data\n', 'utf8');
    fs.mkdirSync(emptyIgnoredDir, { recursive: true });
    fs.writeFileSync(envSecret, 'SYNTHETIC_ENV_SECRET_456\n', 'utf8');

    const grant = await human.createAgentGrant({
      label: 'b2-agent',
      scopeKind: 'task',
      taskId: task.id,
      allowedOperations: ['worktree.read', 'worktree.archive'],
    });

    // 1. Both human and agent worktree.read report dirty=true & ignoredCount=4 without leaking sensitive content/names
    const humanInfo = await human.getWorktree(task.id);
    const agentInfoRes = await execOp<TaskWorktreeInfo>(daemon.baseUrl, grant.token, {
      operationId: 'worktree.read',
      targetId: task.id,
    });
    assert.equal(agentInfoRes.status, 200);
    assert.deepEqual(agentInfoRes.json.result, humanInfo);
    assert.equal(humanInfo.dirty, true);
    assert.equal(humanInfo.ignoredCount, 4);
    const infoText = JSON.stringify(humanInfo);
    assert.equal(infoText.includes('SYNTHETIC_IGNORED_CONTENT_123'), false);
    assert.equal(infoText.includes('SYNTHETIC_ENV_SECRET_456'), false);
    assert.equal(infoText.includes('.env.secret'), false);

    // 2. Agent approved worktree.archive MUST refuse and preserve ALL ignored files & directories!
    const pending = await execOp<Task>(daemon.baseUrl, grant.token, {
      operationId: 'worktree.archive',
      targetId: task.id,
      idempotencyKey: 'b2-archive-ignored-1',
    });
    assert.equal(pending.status, 202);
    const approvalId = pending.json.approval!.id;
    await human.resolveOperationApproval(approvalId, { approved: true });

    const refused = await execOp<Task>(daemon.baseUrl, grant.token, {
      operationId: 'worktree.archive',
      targetId: task.id,
      idempotencyKey: 'b2-archive-ignored-1',
      approvalId,
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.code, 'worktree_dirty_requires_human');
    assert.equal(JSON.stringify(refused.json).includes('SYNTHETIC_ENV_SECRET_456'), false);
    assert.equal(JSON.stringify(refused.json).includes('.env.secret'), false);

    // Every single ignored file and directory is preserved untouched!
    assert.equal(fs.existsSync(ignoredFile), true);
    assert.equal(fs.existsSync(ignoredNested), true);
    assert.equal(fs.existsSync(emptyIgnoredDir), true);
    assert.equal(fs.existsSync(envSecret), true);
    assert.equal((await human.getWorktree(task.id)).worktree?.archived, false);

    // 3. Even if only an empty ignored directory remains, worktree.read is still dirty=true
    fs.unlinkSync(ignoredFile);
    fs.rmSync(ignoredDir, { recursive: true, force: true });
    fs.unlinkSync(envSecret);
    const emptyDirInfo = await human.getWorktree(task.id);
    assert.equal(emptyDirInfo.dirty, true);
    assert.equal(emptyDirInfo.ignoredCount, 1);

    // 4. Existing human archive entrypoint still works normally
    const humanArchived = await human.archiveWorktree(task.id);
    assert.equal(humanArchived.worktree?.archived, true);
    assert.equal(fs.existsSync(wt.path), false);
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.4 B review concurrency: Promise.all same-key same-params shares 1 approval ticket, same-key diff-params allows 1 and 409s rest, consistent after restart', async () => {
  const root = makeTempDir('quest-m354-concurrent-apr-');
  const dbPath = path.join(root, 'quest.sqlite');
  const repoDir = path.join(root, 'repo');
  const worktreesRoot = path.join(root, 'worktrees');
  initTempGitRepo(repoDir);

  let taskId = '';
  let agentToken = '';
  let sharedApprovalId = '';

  const store1 = new QuestStore({ dbPath, seedDemo: false });
  const daemon1 = await startTestDaemonServer({ store: store1, port: 0, worktreesRoot });
  try {
    const human1 = new QuestClient({ baseUrl: daemon1.baseUrl, token: daemon1.token });
    const proj = await human1.bindProject({ rootPath: repoDir, name: 'Concurrent Approval Repo' });
    const task = await human1.createTask({
      projectId: proj.id,
      title: 'Concurrent Approval Task',
      description: '验证并发建票竞态',
    });
    taskId = task.id;

    const grant = await human1.createAgentGrant({
      label: 'concurrent-apr-agent',
      scopeKind: 'task',
      taskId,
      allowedOperations: ['worktree.read', 'worktree.create', 'worktree.archive'],
    });
    agentToken = grant.token;

    // 1. Promise.all 5x same idempotencyKey + same params -> all 5 return 202 with the EXACT SAME single approval ID
    const sameResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        execOp<Task>(daemon1.baseUrl, agentToken, {
          operationId: 'worktree.create',
          targetId: taskId,
          params: { branch: 'qa-one' },
          idempotencyKey: 'same',
        }),
      ),
    );
    for (const r of sameResults) {
      assert.equal(r.status, 202);
      assert.equal(r.json.outcome, 'pending_approval');
      assert.ok(r.json.approval?.id);
    }
    const uniqueSameIds = new Set(sameResults.map((r) => r.json.approval!.id));
    assert.equal(uniqueSameIds.size, 1, '5 concurrent same-key same-params requests must share 1 approval ticket');
    sharedApprovalId = [...uniqueSameIds][0];

    const approvalsAfterSame = await human1.listOperationApprovals();
    assert.equal(approvalsAfterSame.length, 1);
    assert.equal(approvalsAfterSame[0].id, sharedApprovalId);

    // 2. Promise.all 5x same idempotencyKey + DIFFERENT params -> exactly 1 succeeds (202), 4 get 409 idempotency_conflict
    const diffResults = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        execOp<Task>(daemon1.baseUrl, agentToken, {
          operationId: 'worktree.create',
          targetId: taskId,
          params: { branch: `qa-diff-${idx}` },
          idempotencyKey: 'same-diff-params',
        }),
      ),
    );
    const createdDiff = diffResults.filter((r) => r.status === 202);
    const conflictedDiff = diffResults.filter((r) => r.status === 409);
    assert.equal(createdDiff.length, 1, 'exactly 1 request must win the idempotency key');
    assert.equal(conflictedDiff.length, 4, 'all 4 conflicting concurrent requests must receive 409');
    for (const c of conflictedDiff) {
      assert.equal(c.json.code, 'idempotency_conflict');
    }

    const approvalsAfterDiff = await human1.listOperationApprovals();
    assert.equal(approvalsAfterDiff.length, 2, 'only 1 ticket for same and 1 ticket for same-diff-params');
  } finally {
    await daemon1.close();
    store1.close();
  }

  // 3. Restart Daemon -> retrying same key + same params returns exact same ticket; diff params returns 409
  const store2 = new QuestStore({ dbPath, seedDemo: false });
  const daemon2 = await startTestDaemonServer({ store: store2, port: 0, worktreesRoot });
  try {
    const human2 = new QuestClient({ baseUrl: daemon2.baseUrl, token: daemon2.token });

    const retrySame = await execOp<Task>(daemon2.baseUrl, agentToken, {
      operationId: 'worktree.create',
      targetId: taskId,
      params: { branch: 'qa-one' },
      idempotencyKey: 'same',
    });
    assert.equal(retrySame.status, 202);
    assert.equal(retrySame.json.deduplicated, true);
    assert.equal(retrySame.json.approval?.id, sharedApprovalId);

    const retryTampered = await execOp<Task>(daemon2.baseUrl, agentToken, {
      operationId: 'worktree.create',
      targetId: taskId,
      params: { branch: 'qa-tampered' },
      idempotencyKey: 'same',
    });
    assert.equal(retryTampered.status, 409);
    assert.equal(retryTampered.json.code, 'idempotency_conflict');

    const approvalsAfterRestart = await human2.listOperationApprovals();
    assert.equal(approvalsAfterRestart.length, 2);
  } finally {
    await daemon2.close();
    store2.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.4 B review Major: Promise.allSettled 5x approved execution coalesces to 1 succeeded + 4 deduplicated, failures never fake success, and distinct tasks do not block each other', async () => {
  const root = makeTempDir('quest-m354-concurrent-exec-');
  const repoClean = path.join(root, 'repo-clean');
  const repoScript = path.join(root, 'repo-script');
  const worktreesRoot = path.join(root, 'worktrees');
  const setupMarker = path.join(root, 'SHOULD_NOT_RUN');
  initTempGitRepo(repoClean);
  initTempGitRepo(repoScript, {
    setupScript: `#!/usr/bin/env bash\necho "ran" > "${setupMarker.replace(/\\/g, '/')}"\n`,
  });

  const slowTaskGate = createDeferred<void>();
  const slowTaskEntered = createDeferred<void>();
  let gatedTaskId = '';
  const createCallCountByTask: Record<string, number> = {};

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    worktreesRoot,
    createWorktree: async (opts) => {
      createCallCountByTask[opts.taskId] = (createCallCountByTask[opts.taskId] ?? 0) + 1;
      if (opts.taskId === gatedTaskId) {
        slowTaskEntered.resolve();
        await slowTaskGate.promise;
      }
      return createTaskWorktree(opts);
    },
  });

  try {
    const human = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
    const projClean = await human.bindProject({ rootPath: repoClean, name: 'Clean Repo' });
    const projScript = await human.bindProject({ rootPath: repoScript, name: 'Script Repo' });

    const taskSame = await human.createTask({
      projectId: projClean.id,
      title: 'Concurrent Approved Exec Task',
      description: '5路并发续办去重验证',
    });
    const taskFail = await human.createTask({
      projectId: projScript.id,
      title: 'Concurrent Approved Failure Task',
      description: '失败不误报成功验证',
    });
    const taskSlowA = await human.createTask({
      projectId: projClean.id,
      title: 'Slow Task A',
      description: '跨任务互不阻塞 A',
    });
    const taskFastB = await human.createTask({
      projectId: projClean.id,
      title: 'Fast Task B',
      description: '跨任务互不阻塞 B',
    });
    gatedTaskId = taskSlowA.id;

    const grant = await human.createAgentGrant({
      label: 'concurrent-exec-agent',
      scopeKind: 'quest',
      allowedOperations: ['worktree.read', 'worktree.create', 'worktree.archive'],
    });

    // 1. Exact Reviewer repro: 5x Promise.allSettled on approved worktree.create -> 1 succeeded + 4 deduplicated, 0 409!
    const askSame = {
      operationId: 'worktree.create' as const,
      targetId: taskSame.id,
      params: { branch: 'qa-exec-one' },
      idempotencyKey: 'exec-same',
    };
    const pendingSame = await execOp<Task>(daemon.baseUrl, grant.token, askSame);
    assert.equal(pendingSame.status, 202);
    const sameApprovalId = pendingSame.json.approval!.id;
    await human.resolveOperationApproval(sameApprovalId, { approved: true });

    const settled5 = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        execOp<Task>(daemon.baseUrl, grant.token, { ...askSame, approvalId: sameApprovalId }),
      ),
    );
    const responses5 = settled5.map((r) => {
      assert.equal(r.status, 'fulfilled');
      return r.value;
    });
    for (const res of responses5) {
      assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.json)}`);
    }
    const succeededCount = responses5.filter((r) => r.json.outcome === 'succeeded').length;
    const dedupCount = responses5.filter(
      (r) => r.json.outcome === 'deduplicated' && r.json.deduplicated === true,
    ).length;
    assert.equal(succeededCount, 1);
    assert.equal(dedupCount, 4);
    assert.equal(createCallCountByTask[taskSame.id], 1, 'createWorktree must run exactly once');
    const instanceIds = new Set(responses5.map((r) => r.json.result?.worktree?.instanceId));
    assert.equal(instanceIds.size, 1);

    // 2. Concurrent approved execution that FAILS (unapproved .quest/setup.sh) -> all 5 fail with 403, zero false successes
    const askFail = {
      operationId: 'worktree.create' as const,
      targetId: taskFail.id,
      params: { branch: 'qa-exec-fail' },
      idempotencyKey: 'exec-fail',
    };
    const pendingFail = await execOp<Task>(daemon.baseUrl, grant.token, askFail);
    assert.equal(pendingFail.status, 202);
    const failApprovalId = pendingFail.json.approval!.id;
    await human.resolveOperationApproval(failApprovalId, { approved: true });

    const failResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        execOp<Task>(daemon.baseUrl, grant.token, { ...askFail, approvalId: failApprovalId }),
      ),
    );
    for (const r of failResults) {
      assert.equal(r.status, 403);
      assert.equal(r.json.code, 'worktree_setup_script_requires_human');
    }
    assert.equal(fs.existsSync(setupMarker), false);
    assert.equal((await human.getWorktree(taskFail.id)).worktree, null);

    // 3. Different tasks do NOT block each other, while tampered same-key concurrent call is rejected 409
    const askSlowA = {
      operationId: 'worktree.create' as const,
      targetId: taskSlowA.id,
      params: { branch: 'qa-slow-a' },
      idempotencyKey: 'exec-cross-task',
    };
    const askFastB = {
      operationId: 'worktree.create' as const,
      targetId: taskFastB.id,
      params: { branch: 'qa-fast-b' },
      idempotencyKey: 'exec-cross-task',
    };
    const pendingA = await execOp<Task>(daemon.baseUrl, grant.token, askSlowA);
    const pendingB = await execOp<Task>(daemon.baseUrl, grant.token, askFastB);
    const approvalAId = pendingA.json.approval!.id;
    const approvalBId = pendingB.json.approval!.id;
    await human.resolveOperationApproval(approvalAId, { approved: true });
    await human.resolveOperationApproval(approvalBId, { approved: true });

    const slowPromise = execOp<Task>(daemon.baseUrl, grant.token, {
      ...askSlowA,
      approvalId: approvalAId,
    });
    await slowTaskEntered.promise;

    // Tampered concurrent call on Task A with same idempotencyKey -> 409 idempotency_conflict
    const tamperedA = await execOp<Task>(daemon.baseUrl, grant.token, {
      ...askSlowA,
      params: { branch: 'qa-slow-a-tampered' },
      approvalId: approvalAId,
    });
    assert.equal(tamperedA.status, 409);
    assert.equal(tamperedA.json.code, 'idempotency_conflict');

    // Task B executes and finishes immediately while Task A is still gated!
    const fastRes = await execOp<Task>(daemon.baseUrl, grant.token, {
      ...askFastB,
      approvalId: approvalBId,
    });
    assert.equal(fastRes.status, 200);
    assert.equal(fastRes.json.result?.worktree?.branch, 'qa-fast-b');

    slowTaskGate.resolve();
    const slowRes = await slowPromise;
    assert.equal(slowRes.status, 200);
    assert.equal(slowRes.json.result?.worktree?.branch, 'qa-slow-a');
  } finally {
    slowTaskGate.resolve();
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.4 B review cached-hit Major: wrong explicit approvalId is rejected 409 before, during, after execution and after restart while valid/no-ticket retries deduplicate with accurate audit attribution', async () => {
  const root = makeTempDir('quest-m354-cached-approval-');
  const dbPath = path.join(root, 'quest.sqlite');
  const repoDir = path.join(root, 'repo');
  const worktreesRoot = path.join(root, 'worktrees');
  initTempGitRepo(repoDir);

  let taskId = '';
  let agentToken = '';
  let approvalAId = '';
  let approvalBId = '';

  const gateA = createDeferred<void>();
  const enteredA = createDeferred<void>();

  const store1 = new QuestStore({ dbPath, seedDemo: false });
  const daemon1 = await startTestDaemonServer({
    store: store1,
    port: 0,
    worktreesRoot,
    createWorktree: async (opts) => {
      enteredA.resolve();
      await gateA.promise;
      return createTaskWorktree(opts);
    },
  });

  try {
    const human1 = new QuestClient({ baseUrl: daemon1.baseUrl, token: daemon1.token });
    const proj = await human1.bindProject({ rootPath: repoDir, name: 'Cached Approval Repo' });
    const task = await human1.createTask({
      projectId: proj.id,
      title: 'Cached Approval Task',
      description: '验证缓存命中错票拒绝与审计归属',
    });
    taskId = task.id;

    const grant = await human1.createAgentGrant({
      label: 'cached-approval-agent',
      scopeKind: 'task',
      taskId,
      allowedOperations: ['worktree.read', 'worktree.create', 'worktree.archive'],
    });
    agentToken = grant.token;

    const askA = {
      operationId: 'worktree.create' as const,
      targetId: taskId,
      params: { branch: 'qa-one' },
      idempotencyKey: 'same',
    };
    const askB = {
      operationId: 'worktree.create' as const,
      targetId: taskId,
      params: { branch: 'qa-other' },
      idempotencyKey: 'other',
    };

    const pendingA = await execOp<Task>(daemon1.baseUrl, agentToken, askA);
    const pendingB = await execOp<Task>(daemon1.baseUrl, agentToken, askB);
    assert.equal(pendingA.status, 202);
    assert.equal(pendingB.status, 202);
    approvalAId = pendingA.json.approval!.id;
    approvalBId = pendingB.json.approval!.id;

    // Approve ONLY A; B remains pending
    await human1.resolveOperationApproval(approvalAId, { approved: true });

    // 1. BEFORE A executes: A's key+params with B's approvalId -> 409
    const wrongBefore = await execOp<Task>(daemon1.baseUrl, agentToken, {
      ...askA,
      approvalId: approvalBId,
    });
    assert.equal(wrongBefore.status, 409);
    assert.equal(wrongBefore.json.code, 'idempotency_conflict');

    // 2. DURING A executing (in-flight): A's key+params with B's approvalId -> 409
    const execAPromise = execOp<Task>(daemon1.baseUrl, agentToken, {
      ...askA,
      approvalId: approvalAId,
    });
    await enteredA.promise;

    const wrongDuring = await execOp<Task>(daemon1.baseUrl, agentToken, {
      ...askA,
      approvalId: approvalBId,
    });
    assert.equal(wrongDuring.status, 409);
    assert.equal(wrongDuring.json.code, 'idempotency_conflict');

    gateA.resolve();
    const resA = await execAPromise;
    assert.equal(resA.status, 200);
    assert.equal(resA.json.outcome, 'succeeded');

    // 3. AFTER A completes (cached hit): A's key+params with B's approvalId -> MUST be 409!
    const wrongAfter = await execOp<Task>(daemon1.baseUrl, agentToken, {
      ...askA,
      approvalId: approvalBId,
    });
    assert.equal(wrongAfter.status, 409);
    assert.equal(wrongAfter.json.code, 'idempotency_conflict');

    // Legitimate retry with A's approvalId -> 200 deduplicated
    const rightAfterWithTicket = await execOp<Task>(daemon1.baseUrl, agentToken, {
      ...askA,
      approvalId: approvalAId,
    });
    assert.equal(rightAfterWithTicket.status, 200);
    assert.equal(rightAfterWithTicket.json.outcome, 'deduplicated');
    assert.equal(rightAfterWithTicket.json.deduplicated, true);

    // Legitimate retry WITHOUT approvalId -> 200 deduplicated (still attributed to A in audit!)
    const rightAfterNoTicket = await execOp<Task>(daemon1.baseUrl, agentToken, askA);
    assert.equal(rightAfterNoTicket.status, 200);
    assert.equal(rightAfterNoTicket.json.outcome, 'deduplicated');
    assert.equal(rightAfterNoTicket.json.deduplicated, true);

    const audits1 = await human1.listOperationAudit({ operationId: 'worktree.create', limit: 50 });
    assert.equal(
      audits1.some(
        (a) =>
          a.approvalId === approvalBId &&
          (a.outcome === 'deduplicated' || a.outcome === 'succeeded'),
      ),
      false,
      'audit must NEVER attribute deduplicated/succeeded execution of A to unrelated pending ticket B',
    );
    const dedupAudits1 = audits1.filter((a) => a.outcome === 'deduplicated');
    assert.ok(dedupAudits1.length >= 2);
    for (const d of dedupAudits1) {
      assert.equal(d.approvalId, approvalAId);
    }
    const pendingList = await human1.listOperationApprovals('pending');
    assert.ok(pendingList.some((p) => p.id === approvalBId), 'ticket B must remain pending');
  } finally {
    gateA.resolve();
    await daemon1.close();
    store1.close();
  }

  // 4. AFTER Daemon restart: cached hit still rejects B's approvalId with 409, allows A and no-ticket retries
  const store2 = new QuestStore({ dbPath, seedDemo: false });
  const daemon2 = await startTestDaemonServer({ store: store2, port: 0, worktreesRoot });
  try {
    const human2 = new QuestClient({ baseUrl: daemon2.baseUrl, token: daemon2.token });
    const askA = {
      operationId: 'worktree.create' as const,
      targetId: taskId,
      params: { branch: 'qa-one' },
      idempotencyKey: 'same',
    };

    const wrongAfterRestart = await execOp<Task>(daemon2.baseUrl, agentToken, {
      ...askA,
      approvalId: approvalBId,
    });
    assert.equal(wrongAfterRestart.status, 409);
    assert.equal(wrongAfterRestart.json.code, 'idempotency_conflict');

    const rightRestartWithTicket = await execOp<Task>(daemon2.baseUrl, agentToken, {
      ...askA,
      approvalId: approvalAId,
    });
    assert.equal(rightRestartWithTicket.status, 200);
    assert.equal(rightRestartWithTicket.json.outcome, 'deduplicated');

    const rightRestartNoTicket = await execOp<Task>(daemon2.baseUrl, agentToken, askA);
    assert.equal(rightRestartNoTicket.status, 200);
    assert.equal(rightRestartNoTicket.json.outcome, 'deduplicated');

    const audits2 = await human2.listOperationAudit({ operationId: 'worktree.create', limit: 50 });
    assert.equal(
      audits2.some(
        (a) =>
          a.approvalId === approvalBId &&
          (a.outcome === 'deduplicated' || a.outcome === 'succeeded'),
      ),
      false,
    );
    const dedupAudits2 = audits2.filter((a) => a.outcome === 'deduplicated');
    for (const d of dedupAudits2) {
      assert.equal(d.approvalId, approvalAId);
    }
  } finally {
    await daemon2.close();
    store2.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
