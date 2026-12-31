import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QuestClient } from '@quest/client';
import type { AssistantDispatchInput, QuestEvent } from '@quest/protocol';
import { AssistantDispatchService, LEGACY_SHARED_IMPACT } from './assistant/dispatch.js';
import { canonicalizeForHash, computeOperationFingerprint, hashSecret, redactParamsForAudit } from './operations/registry.js';
import { canonicalPathKey } from './projects.js';
import type { AgentRuntime } from './runtime/types.js';
import { startDaemonServer } from './server.js';
import { QuestStore } from './store.js';
import { createTaskWorktree } from './worktree.js';

async function waitFor(check: () => boolean, label = 'condition') {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(`expected ${label} not reached`);
}

function initGitRepo(repoDir: string, initialFile = 'README.md'): string {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Quest Test'], { cwd: repoDir, stdio: 'pipe' });
  fs.writeFileSync(path.join(repoDir, initialFile), '# init\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function commitFile(repoDir: string, fileName: string, content: string, message: string): string {
  fs.writeFileSync(path.join(repoDir, fileName), content);
  execFileSync('git', ['add', fileName], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

async function createFixture(
  t: TestContext,
  opts?: {
    createWorktreeWrapper?: (
      real: typeof createTaskWorktree,
    ) => typeof createTaskWorktree;
  },
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m367-wt-'));
  const gitRepoPath = path.join(dir, 'git-repo');
  const nonGitPath = path.join(dir, 'plain-dir');
  const worktreesRoot = path.join(dir, 'worktrees');
  fs.mkdirSync(nonGitPath, { recursive: true });
  const initialCommit = initGitRepo(gitRepoPath);

  const starts: Array<{ taskId: string; effectiveCwd: string; baseCwd?: string; worktreePath?: string }> = [];
  const turns: Array<{ taskId: string; role: string; effectiveCwd: string; prompt: string }> = [];
  let now = Date.now();
  let holdMainTask: (() => void) | undefined;

  const runtime: AgentRuntime = {
    kind: 'codex',
    async start(task, role, callbacks, _thread, _model, tools, options) {
      if (options?.executionPolicy === 'assistant_restricted') {
        assert.equal(tools, undefined);
        return { async sendTurn() { return 'assistant reply'; }, stop() {} };
      }
      const effectiveCwd =
        task.worktree && !task.worktree.archived && !task.worktree.path.startsWith('~')
          ? task.worktree.path
          : task.cwd ?? process.cwd();
      starts.push({
        taskId: task.id,
        effectiveCwd,
        baseCwd: task.cwd,
        worktreePath: task.worktree?.path,
      });
      return {
        async sendTurn(prompt) {
          turns.push({ taskId: task.id, role: role.id, effectiveCwd, prompt });
          if (task.title === 'busy-main-task') {
            callbacks.onStatus('working', 'running', 'busy-turn');
            await new Promise<void>((resolve) => { holdMainTask = resolve; });
          }
          callbacks.onStatus('idle');
          return `done in ${effectiveCwd}`;
        },
        stop() {},
      };
    },
  };

  async function boot() {
    const store = new QuestStore({ dbPath: path.join(dir, 'quest.db'), now: () => now });
    const server = await startDaemonServer({
      store,
      port: 0,
      credentialsPath: path.join(dir, 'credentials.json'),
      worktreesRoot,
      now: () => now,
      ...(opts?.createWorktreeWrapper ? { createWorktree: opts.createWorktreeWrapper(createTaskWorktree) } : {}),
      runtimes: { codex: runtime, acp: { ...runtime, kind: 'acp' } },
      probeAvailability: async (role) => ({
        roleId: role.id,
        roleName: role.name,
        runtimeKind: role.runtimeKind,
        command: 'fake',
        status: 'available',
        checkedAt: now,
        detail: 'synthetic',
      }),
    });
    const client = new QuestClient({ baseUrl: server.baseUrl, token: server.token });
    return {
      store,
      server,
      client,
      async close() {
        client.disconnect();
        await server.close();
        store.close();
      },
    };
  }

  let current = await boot();
  t.after(async () => {
    holdMainTask?.();
    await current.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const { client } = current;
  const { conversation } = await client.setupAssistant({ name: '公输助理', runtimeKind: 'codex' });
  const gitProject = await client.bindProject({ name: 'Git项目', rootPath: gitRepoPath });
  const nonGitProject = await client.bindProject({ name: '非Git项目', rootPath: nonGitPath });
  const source = await client.sendAssistantMessage(conversation.id, { content: '准备实现功能' });

  return {
    get store() { return current.store; },
    get server() { return current.server; },
    get client() { return current.client; },
    dir,
    gitRepoPath,
    nonGitPath,
    worktreesRoot,
    initialCommit,
    gitProject,
    nonGitProject,
    conv: conversation.id,
    source,
    starts,
    turns,
    releaseMainTask() { holdMainTask?.(); },
    async restart() {
      await current.close();
      current = await boot();
      return current.client;
    },
  };
}

test('Git project defaults to independent worktree, runs first turn in worktree cwd, and is restart-idempotent', async (t) => {
  const fx = await createFixture(t);
  const input: AssistantDispatchInput = {
    clientMsgId: 'wt-default-1',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: '实现独立工作树委派',
    description: '在独立工作树中完成实现',
    members: [{ roleId: 'role-codex', responsibility: '开发实现' }],
    targetRoleId: 'role-codex',
  };

  const pending = await fx.client.requestAssistantDispatch(fx.conv, input);
  assert.equal(pending.status, 'pending_approval');
  assert.equal(pending.workspace?.version, 2);
  assert.equal(pending.workspace?.mode, 'worktree');
  assert.equal(canonicalPathKey(pending.workspace!.sourcePath), canonicalPathKey(fx.gitRepoPath));
  assert.equal(canonicalPathKey(pending.workspace!.repoRoot!), canonicalPathKey(fx.gitRepoPath));
  assert.equal(pending.workspace?.baseRef, 'refs/heads/main');
  assert.equal(pending.workspace?.baseCommit, fx.initialCommit);
  assert.ok(pending.workspace?.branch?.startsWith('quest/'));
  assert.notEqual(canonicalPathKey(pending.workspace!.targetPath), canonicalPathKey(fx.gitRepoPath));
  assert.equal(fs.existsSync(pending.workspace!.targetPath), false, 'worktree must not be created before approval');

  // Ticket binds mode, target, base, and version
  const tickets = await fx.client.listOperationApprovals();
  const ticket = tickets.find((entry) => entry.id === pending.approvalId)!;
  assert.equal(ticket.paramsSummary?.workspaceVersion, 2);
  assert.equal(ticket.paramsSummary?.workspaceMode, 'worktree');
  assert.equal(ticket.paramsSummary?.cwd, pending.workspace!.targetPath);
  assert.equal(ticket.paramsSummary?.branch, pending.workspace!.branch);
  assert.equal(ticket.paramsSummary?.baseRef, 'refs/heads/main');
  assert.equal(ticket.paramsSummary?.baseCommit, fx.initialCommit);

  // Approving alone must NOT create task, worktree, or wake agent
  await fx.client.resolveOperationApproval(pending.approvalId, { approved: true });
  assert.equal(fs.existsSync(pending.workspace!.targetPath), false);
  assert.equal(fx.starts.length, 0);
  assert.equal(fx.turns.length, 0);

  // Even if main repo has a busy task, independent worktree dispatch proceeds cleanly
  const mainTask = await fx.client.createTask({
    title: 'busy-main-task',
    description: 'running in main dir',
    projectId: fx.gitProject.id,
    members: [{ roleId: 'role-codex' }],
  });
  await fx.client.sendMessage(mainTask.id, {
    content: 'hold main dir',
    targetRoleIds: ['role-codex'],
  });
  await waitFor(() => fx.turns.some((turn) => turn.taskId === mainTask.id), 'main task turn started');

  const events: QuestEvent[] = [];
  fx.client.onEvent((event) => events.push(event));
  fx.client.connect();
  await waitFor(() => events.some((e) => e.type === 'assistant.dispatch_upserted'), 'ws connected');

  // Concurrent resumes coalesce to a single task & single worktree
  const resumedList = await Promise.all(
    Array.from({ length: 6 }, () => fx.client.resumeAssistantDispatch(pending.id)),
  );
  assert.ok(resumedList[0].taskId);
  assert.ok(resumedList.every((r) => r.taskId === resumedList[0].taskId));

  await waitFor(
    () => events.some((e) => e.type === 'assistant.dispatch_upserted' && e.dispatch.id === pending.id && e.dispatch.status === 'dispatched'),
    'dispatch completed',
  );

  // Verify real Git worktree on disk and first-turn effective cwd
  const wtPath = pending.workspace!.targetPath;
  assert.equal(fs.existsSync(wtPath), true);
  const wtBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: wtPath, encoding: 'utf8' }).trim();
  const wtCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtPath, encoding: 'utf8' }).trim();
  assert.equal(wtBranch, pending.workspace!.branch);
  assert.equal(wtCommit, fx.initialCommit);

  const dispatchTurns = fx.turns.filter((turn) => turn.taskId === resumedList[0].taskId);
  assert.equal(dispatchTurns.length, 1);
  assert.equal(canonicalPathKey(dispatchTurns[0].effectiveCwd), canonicalPathKey(wtPath));
  assert.notEqual(canonicalPathKey(dispatchTurns[0].effectiveCwd), canonicalPathKey(fx.gitRepoPath));

  const wtInfo = await fx.client.getWorktree(resumedList[0].taskId!);
  assert.equal(wtInfo.worktreeRequired, true);
  assert.equal(canonicalPathKey(wtInfo.effectiveCwd), canonicalPathKey(wtPath));
  assert.equal(wtInfo.worktree?.branch, pending.workspace!.branch);

  fx.releaseMainTask();

  // Restart idempotency: no duplicate task, no duplicate worktree, no second wakeup
  const nextClient = await fx.restart();
  const afterRestart = await nextClient.resumeAssistantDispatch(pending.id);
  assert.equal(afterRestart.status, 'dispatched');
  assert.equal(afterRestart.taskId, resumedList[0].taskId);
  assert.equal(fx.turns.filter((turn) => turn.taskId === resumedList[0].taskId).length, 1);
});

test('Git project allows explicit shared mode; non-Git rejects worktree and uses original directory', async (t) => {
  const fx = await createFixture(t);

  // Non-Git project rejects explicit worktree mode
  await assert.rejects(
    fx.client.requestAssistantDispatch(fx.conv, {
      clientMsgId: 'nongit-wt',
      sourceMessageId: fx.source.id,
      projectId: fx.nonGitProject.id,
      title: '非 Git 请求 Worktree',
      description: '应当拒绝',
      members: [{ roleId: 'role-codex' }],
      targetRoleId: 'role-codex',
      workspaceMode: 'worktree',
    }),
    /not_a_git_repository/,
  );

  // Non-Git project resolves to shared original directory
  const nonGitDispatch = await fx.client.requestAssistantDispatch(fx.conv, {
    clientMsgId: 'nongit-shared',
    sourceMessageId: fx.source.id,
    projectId: fx.nonGitProject.id,
    title: '非 Git 原目录委派',
    description: '在原目录执行',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
  });
  assert.equal(nonGitDispatch.workspace?.mode, 'shared');
  assert.equal(nonGitDispatch.workspace?.repoRoot, undefined);
  assert.match(nonGitDispatch.workspace?.riskSummary ?? '', /非 Git/);

  // Git project explicitly choosing shared mode runs in main repo without creating worktree
  const sharedGit = await fx.client.requestAssistantDispatch(fx.conv, {
    clientMsgId: 'git-shared',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: 'Git 显式共享目录',
    description: '显式共享执行',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'shared',
  });
  assert.equal(sharedGit.workspace?.version, 2);
  assert.equal(sharedGit.workspace?.mode, 'shared');
  assert.equal(canonicalPathKey(sharedGit.workspace!.targetPath), canonicalPathKey(fx.gitRepoPath));
  assert.match(sharedGit.workspace?.riskSummary ?? '', /显式选择共享/);

  await fx.client.resolveOperationApproval(sharedGit.approvalId, { approved: true });
  const resumed = await fx.client.resumeAssistantDispatch(sharedGit.id);
  assert.ok(resumed.taskId);
  await waitFor(() => fx.turns.some((turn) => turn.taskId === resumed.taskId), 'shared git turn');
  const turn = fx.turns.find((entry) => entry.taskId === resumed.taskId)!;
  assert.equal(canonicalPathKey(turn.effectiveCwd), canonicalPathKey(fx.gitRepoPath));
  const wtInfo = await fx.client.getWorktree(resumed.taskId!);
  assert.equal(wtInfo.worktree, null);
  assert.equal(wtInfo.worktreeRequired, false);
});

test('Worktree creation failure (path conflict or .quest/setup.sh) never wakes agent or falls back to main dir', async (t) => {
  const fx = await createFixture(t);

  // Case 1: unmanaged file at target worktree path -> worktree_path_conflict
  const conflictReq = await fx.client.requestAssistantDispatch(fx.conv, {
    clientMsgId: 'wt-conflict',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: '路径冲突测试',
    description: '不应回落主目录',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  const targetPath = conflictReq.workspace!.targetPath;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, 'keep-my-unmanaged-file');
  await fx.client.resolveOperationApproval(conflictReq.approvalId, { approved: true });

  const conflictRes = await fx.client.resumeAssistantDispatch(conflictReq.id);
  assert.equal(conflictRes.status, 'failed');
  assert.equal(conflictRes.errorCode, 'worktree_path_conflict');
  assert.equal(conflictRes.taskId, undefined);
  assert.equal(fs.readFileSync(targetPath, 'utf8'), 'keep-my-unmanaged-file');
  assert.equal(fx.starts.length, 0);
  assert.equal(fx.turns.length, 0);

  // Case 2: repo contains .quest/setup.sh -> worktree_setup_script_requires_human
  const markerPath = path.join(fx.dir, 'setup-ran.marker');
  fs.mkdirSync(path.join(fx.gitRepoPath, '.quest'), { recursive: true });
  fs.writeFileSync(
    path.join(fx.gitRepoPath, '.quest', 'setup.sh'),
    `#!/bin/sh\necho ran > "${markerPath}"\n`,
    { mode: 0o755 },
  );
  const setupReq = await fx.client.requestAssistantDispatch(fx.conv, {
    clientMsgId: 'wt-setup-script',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: '含初始化脚本拒绝测试',
    description: '禁止静默执行脚本',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await fx.client.resolveOperationApproval(setupReq.approvalId, { approved: true });

  const setupRes = await fx.client.resumeAssistantDispatch(setupReq.id);
  assert.equal(setupRes.status, 'failed');
  assert.equal(setupRes.errorCode, 'worktree_setup_script_requires_human');
  assert.equal(setupRes.taskId, undefined);
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal(fx.starts.length, 0);
  assert.equal(fx.turns.length, 0);
});

test('Directory drift (HEAD commit move or repo replacement) invalidates approved worktree dispatch', async (t) => {
  const fx = await createFixture(t);

  // Case 1: HEAD commit moves after approval
  const driftCommitReq = await fx.client.requestAssistantDispatch(fx.conv, {
    clientMsgId: 'wt-drift-commit',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: '基准提交漂移',
    description: '基准变化后不得派发',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await fx.client.resolveOperationApproval(driftCommitReq.approvalId, { approved: true });

  // Advance HEAD on main
  commitFile(fx.gitRepoPath, 'drift.txt', 'new commit\n', 'advance head');

  const driftCommitRes = await fx.client.resumeAssistantDispatch(driftCommitReq.id);
  assert.equal(driftCommitRes.status, 'failed');
  assert.equal(driftCommitRes.errorCode, 'dispatch_binding_changed');
  assert.equal(driftCommitRes.taskId, undefined);
  assert.equal(fs.existsSync(driftCommitReq.workspace!.targetPath), false);
  assert.equal(fx.starts.length, 0);

  // Case 2: .git removed (directory ceases to be a git repo) after approval
  const driftNonGitReq = await fx.client.requestAssistantDispatch(fx.conv, {
    clientMsgId: 'wt-drift-nogit',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: '仓库漂移为非Git',
    description: '不应回落主目录',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await fx.client.resolveOperationApproval(driftNonGitReq.approvalId, { approved: true });
  fs.rmSync(path.join(fx.gitRepoPath, '.git'), { recursive: true, force: true });

  const driftNonGitRes = await fx.client.resumeAssistantDispatch(driftNonGitReq.id);
  assert.equal(driftNonGitRes.status, 'failed');
  assert.equal(driftNonGitRes.errorCode, 'dispatch_binding_changed');
  assert.equal(driftNonGitRes.taskId, undefined);
  assert.equal(fx.starts.length, 0);
});

test('Concurrent resumes coalesce while worktree creation is in flight, and crash mid-creation recovers as interrupted without replay', async (t) => {
  let wtStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => { wtStarted = resolve; });
  let releaseWt!: () => void;
  const holdWt = new Promise<void>((resolve) => { releaseWt = resolve; });
  let createCalls = 0;

  const fx = await createFixture(t, {
    createWorktreeWrapper: (real) => async (opts) => {
      createCalls += 1;
      wtStarted();
      await holdWt;
      return real(opts);
    },
  });

  // Part 1: Concurrent resumes while createWorktree is paused -> single worktree, zero wakeups until created
  const concurrent = await fx.client.requestAssistantDispatch(fx.conv, {
    clientMsgId: 'wt-concurrent',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: '并发创建去重测试',
    description: '多个窗口同时点击继续派发',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await fx.client.resolveOperationApproval(concurrent.approvalId, { approved: true });

  const inflight = Promise.all(
    Array.from({ length: 6 }, () => fx.client.resumeAssistantDispatch(concurrent.id)),
  );
  await startedPromise;
  assert.equal(createCalls, 1, 'concurrent resumes must coalesce to a single worktree creation');
  assert.equal(fx.starts.length, 0, 'agent must never be woken before worktree creation finishes');

  releaseWt();
  const resolved = await inflight;
  assert.ok(resolved[0].taskId);
  assert.ok(resolved.every((r) => r.taskId === resolved[0].taskId));
  assert.equal(createCalls, 1);
  await waitFor(() => fx.turns.some((turn) => turn.taskId === resolved[0].taskId), 'concurrent dispatch turn');
  assert.equal(
    canonicalPathKey(fx.turns.find((turn) => turn.taskId === resolved[0].taskId)!.effectiveCwd),
    canonicalPathKey(concurrent.workspace!.targetPath),
  );

  // Part 2: Crash mid-worktree-creation (ticket executing under dead PID) -> restart recovers as interrupted
  const startsBeforeCrash = fx.starts.length;
  const interrupted = await fx.client.requestAssistantDispatch(fx.conv, {
    clientMsgId: 'wt-interrupt',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: '创建中断测试',
    description: '模拟工作树创建期间服务崩溃重启',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await fx.client.resolveOperationApproval(interrupted.approvalId, { approved: true });
  const claimed = fx.store.claimOperationApproval(
    interrupted.approvalId,
    { pid: 99999999, instanceId: 'crashed-daemon-instance' },
    Date.now(),
  );
  assert.equal(claimed.ok, true);

  const nextClient = await fx.restart();
  const snapshot = await nextClient.getSnapshot();
  const recovered = snapshot.assistant?.dispatches?.find((d) => d.id === interrupted.id);
  assert.equal(recovered?.status, 'interrupted');
  assert.equal(recovered?.errorCode, 'approval_interrupted');
  assert.equal(recovered?.taskId, undefined);
  assert.equal(fx.starts.length, startsBeforeCrash);

  // Resuming after interruption does not replay or fall back
  const retry = await nextClient.resumeAssistantDispatch(interrupted.id);
  assert.equal(retry.status, 'interrupted');
  assert.equal(retry.taskId, undefined);
  assert.equal(fx.starts.length, startsBeforeCrash);
});

test('Legacy v1 approval on a Git project preserves shared-directory meaning without mutating semantics', async (t) => {
  const fx = await createFixture(t);
  const input: AssistantDispatchInput = {
    clientMsgId: 'legacy-v1-git',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: '旧版共享目录审批',
    description: '升级前已创建的旧版共享审批',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
  };
  const id = `delegate-${hashSecret(input.clientMsgId)}`;
  const config = fx.store.getAssistantConfig()!;
  const project = fx.store.getProject(fx.gitProject.id)!;
  const role = fx.store.getRole('role-codex')!;
  const stats = fs.statSync(project.rootPath, { bigint: true });
  const binding = hashSecret(canonicalizeForHash({
    config,
    project,
    root: canonicalPathKey(project.rootPath),
    device: String(stats.dev),
    inode: String(stats.ino),
    roles: [role],
    profiles: [fx.store.getProfile(role.id)],
    source: hashSecret(fx.source.content),
    conversationId: fx.conv,
    input,
  }));
  const requesterId = `assistant:${config.profileId}:${fx.conv}`;
  const params = {
    binding,
    conversationId: fx.conv,
    title: input.title,
    description: input.description,
    projectId: project.id,
    projectName: project.name,
    cwd: project.rootPath,
    members: input.members,
    targetRoleId: input.targetRoleId,
    recipient: role.name,
    impact: LEGACY_SHARED_IMPACT,
  };
  const fingerprint = computeOperationFingerprint({
    actorId: requesterId,
    operationId: 'task.create',
    targetId: project.id,
    params,
  });
  const ticket = fx.store.createOperationApproval({
    operationId: 'task.create',
    requesterKind: 'agent_session',
    requesterId,
    requesterName: config.profile.name,
    scopeKind: 'quest',
    targetId: project.id,
    scopedIdempotencyKey: `op:${requesterId}:task.create:${project.id}:${id}`,
    paramsFingerprint: fingerprint,
    paramsSummary: redactParamsForAudit(params),
  });
  fx.store.saveAssistantDispatch({
    id,
    conversationId: fx.conv,
    input,
    approvalId: ticket.id,
    status: 'pending_approval',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  // Approve and resume the legacy v1 ticket on a Git project -> must stay shared-directory!
  await fx.client.resolveOperationApproval(ticket.id, { approved: true });
  const resumed = await fx.client.resumeAssistantDispatch(id);
  assert.ok(resumed.taskId);
  assert.equal(resumed.workspace, undefined);
  await waitFor(() => fx.turns.some((turn) => turn.taskId === resumed.taskId), 'legacy v1 turn');
  const turn = fx.turns.find((entry) => entry.taskId === resumed.taskId)!;
  assert.equal(canonicalPathKey(turn.effectiveCwd), canonicalPathKey(fx.gitRepoPath));
  const wtInfo = await fx.client.getWorktree(resumed.taskId!);
  assert.equal(wtInfo.worktree, null);
  assert.equal(wtInfo.worktreeRequired, false);
});


test('B1: pre-existing branch with same name as approved branch is rejected, preserved, and never wakes agent', async (t) => {
  const fx = await createFixture(t);
  const pending = await fx.client.requestAssistantDispatch(fx.conv, {
    clientMsgId: 'wt-b1-branch-conflict',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: 'B1 同名分支冲突',
    description: '批准后外部先创建同名分支并提交',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await fx.client.resolveOperationApproval(pending.approvalId, { approved: true });

  const approvedBranch = pending.workspace!.branch!;
  const approvedPath = pending.workspace!.targetPath;
  fs.mkdirSync(path.dirname(approvedPath), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', approvedBranch, approvedPath, 'HEAD'], {
    cwd: fx.gitRepoPath,
    stdio: 'pipe',
  });
  const otherCommit = commitFile(approvedPath, 'b1-extra.txt', 'external branch content\n', 'external branch commit');
  assert.notEqual(otherCommit, fx.initialCommit);
  execFileSync('git', ['worktree', 'remove', approvedPath], { cwd: fx.gitRepoPath, stdio: 'pipe' });
  assert.equal(fs.existsSync(approvedPath), false);
  // main is untouched
  assert.equal(
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fx.gitRepoPath, encoding: 'utf8' }).trim(),
    fx.initialCommit,
  );

  const res = await fx.client.resumeAssistantDispatch(pending.id);
  assert.equal(res.status, 'failed');
  assert.equal(res.errorCode, 'worktree_branch_conflict');
  assert.equal(res.taskId, undefined);
  assert.equal(fx.starts.length, 0);
  assert.equal(fx.turns.length, 0);
  assert.equal(fs.existsSync(approvedPath), false);
  // Existing user branch and commit are completely preserved
  assert.equal(
    execFileSync('git', ['rev-parse', `refs/heads/${approvedBranch}`], { cwd: fx.gitRepoPath, encoding: 'utf8' }).trim(),
    otherCommit,
  );
});

test('B2: pre-existing registered worktree at approved path on unrelated branch is rejected, preserved, and never wakes agent', async (t) => {
  const fx = await createFixture(t);
  const pending = await fx.client.requestAssistantDispatch(fx.conv, {
    clientMsgId: 'wt-b2-registered-path-conflict',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: 'B2 已被同仓库其他分支占用路径',
    description: '批准后外部在同一路径创建无关分支工作树',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await fx.client.resolveOperationApproval(pending.approvalId, { approved: true });

  const approvedPath = pending.workspace!.targetPath;
  fs.mkdirSync(path.dirname(approvedPath), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', 'unrelated', approvedPath, 'HEAD'], {
    cwd: fx.gitRepoPath,
    stdio: 'pipe',
  });
  const unrelatedCommit = commitFile(approvedPath, 'b2-extra.txt', 'keep my unrelated worktree\n', 'unrelated commit');

  const res = await fx.client.resumeAssistantDispatch(pending.id);
  assert.equal(res.status, 'failed');
  assert.equal(res.errorCode, 'worktree_path_conflict');
  assert.equal(res.taskId, undefined);
  assert.equal(fx.starts.length, 0);
  assert.equal(fx.turns.length, 0);

  // User's unrelated worktree, branch, commit, and files are 100% preserved
  assert.equal(fs.readFileSync(path.join(approvedPath, 'b2-extra.txt'), 'utf8'), 'keep my unrelated worktree\n');
  assert.equal(
    execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: approvedPath, encoding: 'utf8' }).trim(),
    'unrelated',
  );
  assert.equal(
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: approvedPath, encoding: 'utf8' }).trim(),
    unrelatedCommit,
  );
});

test('Post-creation verification rejects forged declared worktree metadata and startup-queue mutation blocks first turn', async (t) => {
  // Part 1: Forged declared worktree metadata (actual git state has wrong branch/HEAD)
  const fx1 = await createFixture(t, {
    createWorktreeWrapper: () => async (opts) => {
      const targetDir = path.join(opts.worktreesRoot!, path.basename(opts.repoPath), opts.taskId);
      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      execFileSync('git', ['worktree', 'add', '-b', 'wrong-branch', targetDir, 'HEAD'], {
        cwd: opts.repoPath,
        stdio: 'pipe',
      });
      commitFile(targetDir, 'mutated.txt', 'wrong head\n', 'wrong head commit');
      // Return forged declared metadata claiming approved branch
      return {
        worktree: {
          instanceId: 'wt-forged',
          path: targetDir,
          branch: opts.branch!,
          repoPath: opts.repoPath,
          archived: false,
        },
        setupRan: false,
      };
    },
  });
  const forged = await fx1.client.requestAssistantDispatch(fx1.conv, {
    clientMsgId: 'wt-forged-meta',
    sourceMessageId: fx1.source.id,
    projectId: fx1.gitProject.id,
    title: '伪造声明值测试',
    description: '实际分支与 HEAD 不符必须拒绝',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await fx1.client.resolveOperationApproval(forged.approvalId, { approved: true });
  const forgedRes = await fx1.client.resumeAssistantDispatch(forged.id);
  assert.equal(forgedRes.status, 'failed');
  assert.equal(forgedRes.errorCode, 'dispatch_binding_changed');
  assert.equal(forgedRes.taskId, undefined);
  assert.equal(fx1.starts.length, 0);
  assert.equal(fx1.turns.length, 0);

  // Part 2: Worktree mutated during runtime startup (after create(), before sendTurn()) -> beforeTurn blocks turn
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m367-queue-drift-'));
  const repoPath = path.join(dir, 'repo');
  const worktreesRoot = path.join(dir, 'worktrees');
  initGitRepo(repoPath);
  const turns: string[] = [];
  let releaseStart!: () => void;
  const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
  let runtimeStarted!: () => void;
  const startedSignal = new Promise<void>((resolve) => { runtimeStarted = resolve; });
  const store = new QuestStore({ dbPath: path.join(dir, 'quest.db') });
  const server = await startDaemonServer({
    store,
    port: 0,
    credentialsPath: path.join(dir, 'credentials.json'),
    worktreesRoot,
    runtimes: {
      codex: {
        kind: 'codex',
        async start(task, _role, _cb, _thread, _model, _tools, options) {
          if (options?.executionPolicy === 'assistant_restricted') {
            return { async sendTurn() { return 'ok'; }, stop() {} };
          }
          runtimeStarted();
          await startGate;
          return {
            async sendTurn(prompt) {
              turns.push(prompt);
              return 'should not run';
            },
            stop() {},
          };
        },
      },
    },
    probeAvailability: async (role) => ({
      roleId: role.id, roleName: role.name, runtimeKind: role.runtimeKind,
      command: 'fake', status: 'available', checkedAt: Date.now(), detail: 'synthetic',
    }),
  });
  const client = new QuestClient({ baseUrl: server.baseUrl, token: server.token });
  t.after(async () => {
    releaseStart();
    client.disconnect();
    await server.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const { conversation } = await client.setupAssistant({ name: '助理', runtimeKind: 'codex' });
  const project = await client.bindProject({ name: '仓库', rootPath: repoPath });
  const src = await client.sendAssistantMessage(conversation.id, { content: '排队期变更测试' });
  const disp = await client.requestAssistantDispatch(conversation.id, {
    clientMsgId: 'wt-queue-drift',
    sourceMessageId: src.id,
    projectId: project.id,
    title: '排队期间工作树分支变更',
    description: '启动前切换分支应阻止首轮执行',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await client.resolveOperationApproval(disp.approvalId, { approved: true });
  const resumed = await client.resumeAssistantDispatch(disp.id);
  assert.ok(resumed.taskId);

  await startedSignal;
  // Mutate the worktree's checked-out branch & HEAD while runtime.start is in flight
  execFileSync('git', ['checkout', '-b', 'hijacked-during-startup'], {
    cwd: disp.workspace!.targetPath,
    stdio: 'pipe',
  });
  commitFile(disp.workspace!.targetPath, 'hijack.txt', 'mutated during startup\n', 'hijack');
  releaseStart();

  await waitFor(
    () => store.getAssistantDispatch(disp.id)?.status === 'failed',
    'dispatch failed on beforeTurn drift',
  );
  const finalDisp = store.getAssistantDispatch(disp.id)!;
  assert.equal(finalDisp.errorCode, 'dispatch_binding_changed');
  assert.equal(turns.length, 0, 'first turn must NOT execute after worktree branch/HEAD drifted');
  // User file in worktree is preserved untouched
  assert.equal(fs.readFileSync(path.join(disp.workspace!.targetPath, 'hijack.txt'), 'utf8'), 'mutated during startup\n');
});


test('Interrupt during post-handle async beforeTurn aborts undelivered turn, releases lock for follow-up, and normal control still delivers', async (t) => {
  const fx = await createFixture(t);
  const origBeforeTurn = AssistantDispatchService.prototype.beforeTurn;
  t.after(() => {
    AssistantDispatchService.prototype.beforeTurn = origBeforeTurn;
  });

  // Case 1: Interrupt arrives during the 2nd async beforeTurn (after ensureAgentHandle, before sendTurn)
  let callCount = 0;
  let interruptResult: { accepted: boolean } | undefined;
  AssistantDispatchService.prototype.beforeTurn = async function (delivery) {
    callCount += 1;
    if (callCount === 2) {
      const sess = fx.store.getTaskSessions(delivery.taskId).find((s) => s.roleId === delivery.roleId);
      assert.ok(sess?.activeTurnId, 'expected startup activeTurnId before 2nd beforeTurn');
      interruptResult = await fx.client.interrupt(delivery.taskId, delivery.roleId, sess.activeTurnId);
    }
    return origBeforeTurn.call(this, delivery);
  };

  const interrupted = await fx.client.requestAssistantDispatch(fx.conv, {
    clientMsgId: 'wt-interrupt-before-turn',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: '二次校验期间中断',
    description: '中断后不得发送首轮且应释放队列锁',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await fx.client.resolveOperationApproval(interrupted.approvalId, { approved: true });
  const resumed = await fx.client.resumeAssistantDispatch(interrupted.id);
  assert.ok(resumed.taskId);

  await waitFor(
    () => fx.store.getAssistantDispatch(interrupted.id)?.status === 'failed',
    'dispatch aborted as failed on startup interrupt',
  );
  assert.equal(interruptResult?.accepted, true);
  assert.equal(fx.turns.length, 0, 'cancelled startup must not sendTurn');
  const delivery = fx.store.getDelivery(interrupted.id);
  assert.equal(delivery?.status, 'failed');
  assert.equal(delivery?.statusDetail, '启动时已中断（未送达）');
  const sessAfter = fx.store.getTaskSessions(resumed.taskId!).find((s) => s.roleId === 'role-codex');
  assert.equal(sessAfter?.status, 'idle');
  assert.equal(sessAfter?.activeTurnId, undefined);
  assert.equal(sessAfter?.statusDetail, '已中断');

  // Lock is released: follow-up message on the same task executes normally in the isolated worktree
  AssistantDispatchService.prototype.beforeTurn = origBeforeTurn;
  await fx.client.sendMessage(resumed.taskId!, {
    content: 'follow-up after startup interrupt',
    targetRoleIds: ['role-codex'],
  });
  await waitFor(() => fx.turns.some((turn) => turn.taskId === resumed.taskId), 'follow-up turn executed');
  const followUpTurn = fx.turns.find((turn) => turn.taskId === resumed.taskId)!;
  assert.match(followUpTurn.prompt, /follow-up after startup interrupt/);
  assert.equal(
    canonicalPathKey(followUpTurn.effectiveCwd),
    canonicalPathKey(interrupted.workspace!.targetPath),
  );

  // Case 2: Normal control with the same async pause on 2nd beforeTurn (no interrupt) delivers cleanly
  let controlCalls = 0;
  AssistantDispatchService.prototype.beforeTurn = async function (delivery) {
    controlCalls += 1;
    if (controlCalls === 2) {
      await delay(20);
    }
    return origBeforeTurn.call(this, delivery);
  };
  const control = await fx.client.requestAssistantDispatch(fx.conv, {
    clientMsgId: 'wt-control-before-turn',
    sourceMessageId: fx.source.id,
    projectId: fx.gitProject.id,
    title: '二次校验正常对照',
    description: '未中断时正常完成首轮投递',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await fx.client.resolveOperationApproval(control.approvalId, { approved: true });
  const controlResumed = await fx.client.resumeAssistantDispatch(control.id);
  assert.ok(controlResumed.taskId);
  await waitFor(
    () => fx.store.getAssistantDispatch(control.id)?.status === 'dispatched',
    'control dispatch completed',
  );
  const controlTurn = fx.turns.find((turn) => turn.taskId === controlResumed.taskId);
  assert.ok(controlTurn);
  assert.equal(
    canonicalPathKey(controlTurn.effectiveCwd),
    canonicalPathKey(control.workspace!.targetPath),
  );
});


test('Symlinked ancestor (macOS /var -> /private/var) preserves exact conflict codes while still catching real symlink replacement', async (t) => {
  const realBase = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m367-real-'));
  const symBase = path.join(os.tmpdir(), `quest-m367-sym-${process.pid}-${Date.now()}`);
  fs.symlinkSync(realBase, symBase, 'dir');
  const altDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m367-alt-'));
  t.after(() => {
    fs.rmSync(symBase, { recursive: true, force: true });
    fs.rmSync(realBase, { recursive: true, force: true });
    fs.rmSync(altDir, { recursive: true, force: true });
  });

  const gitRepoPath = path.join(symBase, 'git-repo');
  const worktreesRoot = path.join(symBase, 'nested', 'worktrees');
  initGitRepo(gitRepoPath);

  const starts: string[] = [];
  const store = new QuestStore({ dbPath: path.join(realBase, 'quest.db') });
  const server = await startDaemonServer({
    store,
    port: 0,
    credentialsPath: path.join(realBase, 'credentials.json'),
    worktreesRoot,
    runtimes: {
      codex: {
        kind: 'codex',
        async start(task, _role, _cb, _thread, _model, _tools, options) {
          if (options?.executionPolicy === 'assistant_restricted') {
            return { async sendTurn() { return 'ok'; }, stop() {} };
          }
          starts.push(task.id);
          return { async sendTurn() { return 'done'; }, stop() {} };
        },
      },
    },
    probeAvailability: async (role) => ({
      roleId: role.id, roleName: role.name, runtimeKind: role.runtimeKind,
      command: 'fake', status: 'available', checkedAt: Date.now(), detail: 'synthetic',
    }),
  });
  const client = new QuestClient({ baseUrl: server.baseUrl, token: server.token });
  t.after(async () => {
    client.disconnect();
    await server.close();
    store.close();
  });

  const { conversation } = await client.setupAssistant({ name: '助理', runtimeKind: 'codex' });
  const project = await client.bindProject({ name: 'Git项目', rootPath: gitRepoPath });
  const source = await client.sendAssistantMessage(conversation.id, { content: '符号链接祖先回归' });

  // Verify canonicalPathKey is stable before and after intermediate directories are created
  const deepTarget = path.join(worktreesRoot, 'git-repo', 'dispatch-probe');
  const keyBefore = canonicalPathKey(deepTarget);
  fs.mkdirSync(path.dirname(deepTarget), { recursive: true });
  assert.equal(canonicalPathKey(deepTarget), keyBefore);
  fs.rmSync(path.join(symBase, 'nested'), { recursive: true, force: true });

  // 1) Unmanaged file at target path under symlinked ancestor -> worktree_path_conflict (not dispatch_binding_changed)
  const conflictReq = await client.requestAssistantDispatch(conversation.id, {
    clientMsgId: 'sym-path-conflict',
    sourceMessageId: source.id,
    projectId: project.id,
    title: '符号链接祖先路径冲突',
    description: '验证冲突错误码准确',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await client.resolveOperationApproval(conflictReq.approvalId, { approved: true });
  fs.mkdirSync(path.dirname(conflictReq.workspace!.targetPath), { recursive: true });
  fs.writeFileSync(conflictReq.workspace!.targetPath, 'keep-sym-conflict');
  const conflictRes = await client.resumeAssistantDispatch(conflictReq.id);
  assert.equal(conflictRes.status, 'failed');
  assert.equal(conflictRes.errorCode, 'worktree_path_conflict');
  assert.equal(fs.readFileSync(conflictReq.workspace!.targetPath, 'utf8'), 'keep-sym-conflict');
  assert.equal(starts.length, 0);

  // 2) Pre-existing branch under symlinked ancestor -> worktree_branch_conflict (not dispatch_binding_changed)
  const branchReq = await client.requestAssistantDispatch(conversation.id, {
    clientMsgId: 'sym-branch-conflict',
    sourceMessageId: source.id,
    projectId: project.id,
    title: '符号链接祖先分支冲突',
    description: '验证分支冲突错误码准确',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await client.resolveOperationApproval(branchReq.approvalId, { approved: true });
  fs.mkdirSync(path.dirname(branchReq.workspace!.targetPath), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', branchReq.workspace!.branch!, branchReq.workspace!.targetPath, 'HEAD'], {
    cwd: gitRepoPath,
    stdio: 'pipe',
  });
  const extraCommit = commitFile(branchReq.workspace!.targetPath, 'sym-b1.txt', 'branch content\n', 'sym b1');
  execFileSync('git', ['worktree', 'remove', branchReq.workspace!.targetPath], { cwd: gitRepoPath, stdio: 'pipe' });
  const branchRes = await client.resumeAssistantDispatch(branchReq.id);
  assert.equal(branchRes.status, 'failed');
  assert.equal(branchRes.errorCode, 'worktree_branch_conflict');
  assert.equal(
    execFileSync('git', ['rev-parse', `refs/heads/${branchReq.workspace!.branch!}`], { cwd: gitRepoPath, encoding: 'utf8' }).trim(),
    extraCommit,
  );
  assert.equal(starts.length, 0);

  // 3) Real symlink replacement pointing target to another directory -> still rejected as dispatch_binding_changed
  const replaceReq = await client.requestAssistantDispatch(conversation.id, {
    clientMsgId: 'sym-target-replace',
    sourceMessageId: source.id,
    projectId: project.id,
    title: '目标路径被符号链接替换',
    description: '真实替换仍须作为漂移拦截',
    members: [{ roleId: 'role-codex' }],
    targetRoleId: 'role-codex',
    workspaceMode: 'worktree',
  });
  await client.resolveOperationApproval(replaceReq.approvalId, { approved: true });
  fs.mkdirSync(path.dirname(replaceReq.workspace!.targetPath), { recursive: true });
  fs.symlinkSync(altDir, replaceReq.workspace!.targetPath, 'dir');
  const replaceRes = await client.resumeAssistantDispatch(replaceReq.id);
  assert.equal(replaceRes.status, 'failed');
  assert.equal(replaceRes.errorCode, 'dispatch_binding_changed');
  assert.equal(fs.lstatSync(replaceReq.workspace!.targetPath).isSymbolicLink(), true);
  assert.equal(starts.length, 0);
});
