import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { QuestClient } from '@quest/client';
import type { AgentRole, Project, QuestEvent, Task } from '@quest/protocol';
import type { GitCommandRunner } from './projects.js';
import type { AgentCallbacks, AgentRuntime, LiveAgentHandle } from './runtime/types.js';
import { QuestStore } from './store.js';
import { startTestDaemonServer } from './test-helpers.js';
import { createTaskWorktree } from './worktree.js';

const execFileAsync = promisify(execFile);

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

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSyntheticBareRepo(baseDir: string, relRepoPath: string): { bareDir: string } {
  const workDir = path.join(baseDir, 'seed-work');
  const bareDir = path.join(baseDir, relRepoPath);
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.dirname(bareDir), { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Quest Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Quest Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  };

  execFileSync('git', ['init', '-b', 'main'], { cwd: workDir, env: gitEnv, stdio: 'pipe' });
  fs.writeFileSync(path.join(workDir, 'README.md'), '# Synthetic Repo\n', 'utf8');
  fs.writeFileSync(path.join(workDir, 'hello.txt'), 'hello from synthetic repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: workDir, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: workDir, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['clone', '--bare', workDir, bareDir], { env: gitEnv, stdio: 'pipe' });
  return { bareDir };
}

async function execAgentOp<T = unknown>(
  baseUrl: string,
  agentToken: string,
  body: {
    operationId: string;
    targetId?: string;
    params?: Record<string, unknown>;
    idempotencyKey?: string;
    approvalId?: string;
  },
): Promise<{ status: number; json: T & { error?: string; code?: string; outcome?: string; approval?: { id: string; status: string }; result?: unknown; deduplicated?: boolean } }> {
  const res = await fetch(`${baseUrl}/api/operations/execute`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${agentToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as T & {
    error?: string;
    code?: string;
    outcome?: string;
    approval?: { id: string; status: string };
    result?: unknown;
    deduplicated?: boolean;
  };
  return { status: res.status, json };
}

test('M3.5.3: non-Git directory bind, independent naming, authorized agent rename, restart persistence, and non-Git worktree guard', async () => {
  const root = makeTempDir('quest-m353-nongit-');
  const dbPath = path.join(root, 'quest.db');
  const notesDir = path.join(root, 'notes');
  fs.mkdirSync(notesDir, { recursive: true });
  fs.writeFileSync(path.join(notesDir, 'idea.md'), '# My Notes\nKeep intact.\n', 'utf8');

  const store1 = new QuestStore({ dbPath });
  const daemon1 = await startTestDaemonServer({
    store: store1,
    port: 0,
  });
  const baseUrl1 = `http://127.0.0.1:${daemon1.port}`;
  const human1 = new QuestClient({ baseUrl: baseUrl1, token: daemon1.token });

  let projectId = '';
  try {
    // 1. Human binds non-Git directory with independent custom name
    const bound = await human1.bindProject({
      rootPath: notesDir,
      name: '个人知识库',
    });
    projectId = bound.id;
    assert.equal(bound.name, '个人知识库');
    assert.equal(bound.rootPath, path.resolve(notesDir));
    assert.equal(bound.isGitRepo, false);

    // Duplicate bind of same directory (with trailing separator) is rejected cleanly
    await assert.rejects(
      () => human1.bindProject({ rootPath: notesDir + path.sep, name: '重复绑定' }),
      /409/,
    );

    // 2. Authorized project-scoped agent renames project without moving directory
    const grantRes = await human1.createAgentGrant({
      label: 'notes-helper',
      scopeKind: 'project',
      projectId: bound.id,
      allowedOperations: ['project.read', 'project.rename'],
    });
    const renameRes = await execAgentOp(baseUrl1, grantRes.token, {
      operationId: 'project.rename',
      targetId: bound.id,
      params: { name: '我的知识库' },
    });
    assert.equal(renameRes.status, 200);
    assert.equal((renameRes.json.result as Project).name, '我的知识库');
    assert.equal((renameRes.json.result as Project).rootPath, path.resolve(notesDir));
    assert.equal(fs.existsSync(path.join(notesDir, 'idea.md')), true);

    // Unauthorized agent without project.rename cannot rename
    const readOnlyGrant = await human1.createAgentGrant({
      label: 'read-only-agent',
      scopeKind: 'project',
      projectId: bound.id,
      allowedOperations: ['project.read'],
    });
    const deniedRename = await execAgentOp(baseUrl1, readOnlyGrant.token, {
      operationId: 'project.rename',
      targetId: bound.id,
      params: { name: '非法改名' },
    });
    assert.equal(deniedRename.status, 403);
    assert.equal(deniedRename.json.code, 'operation_not_granted');

    // Create task in non-Git project: file tree works, worktree returns clear non-Git error
    const task = await human1.createTask({
      projectId: bound.id,
      title: '整理笔记目录',
      description: '验证普通非 Git 目录任务',
    });
    assert.equal(task.projectId, bound.id);
    assert.equal(task.cwd, path.resolve(notesDir));

    const tree = await human1.getFileTree(task.id);
    assert.ok(tree.tree.some((n) => n.name === 'idea.md'));
    const fileRes = await human1.readFile(task.id, 'idea.md');
    assert.match(fileRes.content, /Keep intact/);

    await assert.rejects(
      () => human1.createWorktree(task.id),
      /not_a_git_repository/,
    );
  } finally {
    await daemon1.close();
    store1.close();
  }

  // 3. Restart Daemon on same DB and verify name & directory persisted
  const store2 = new QuestStore({ dbPath });
  const daemon2 = await startTestDaemonServer({
    store: store2,
    port: 0,
  });
  const human2 = new QuestClient({
    baseUrl: `http://127.0.0.1:${daemon2.port}`,
    token: daemon2.token,
  });

  try {
    const snap = await human2.getSnapshot();
    const persisted = snap.projects.find((p) => p.id === projectId);
    assert.ok(persisted, 'project should persist across restart');
    assert.equal(persisted.name, '我的知识库');
    assert.equal(persisted.rootPath, path.resolve(notesDir));
    assert.equal(persisted.isGitRepo, false);
  } finally {
    await daemon2.close();
    store2.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.3: synthetic HTTPS & SSH git clone, approval rejection zero-side-effect, restart tamper guard, idempotent retry, conflict protection, and credential redaction', async () => {
  const root = makeTempDir('quest-m353-clone-');
  const bareRoot = path.join(root, 'remotes');
  createSyntheticBareRepo(bareRoot, path.join('team', 'demo-repo.git'));

  // Configure isolated GIT_CONFIG_GLOBAL mapping synthetic HTTPS & SSH URLs to local bare repo
  const gitConfigFile = path.join(root, 'gitconfig');
  const bareUrlPrefix = `file://${bareRoot.replace(/\\/g, '/')}/`;
  fs.writeFileSync(
    gitConfigFile,
    [
      `[url "${bareUrlPrefix}"]`,
      '\tinsteadOf = https://synthetic.example.test/',
      '\tinsteadOf = git@synthetic.example.test:',
      '',
    ].join('\n'),
    'utf8',
  );

  const prevGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gitConfigFile;

  const dbPath = path.join(root, 'quest.db');
  const store1 = new QuestStore({ dbPath });
  const daemon1 = await startTestDaemonServer({
    store: store1,
    port: 0,
  });
  const baseUrl1 = `http://127.0.0.1:${daemon1.port}`;
  const human1 = new QuestClient({ baseUrl: baseUrl1, token: daemon1.token });

  let pendingApprovalId = '';
  let agentToken = '';
  const approvedCloneTarget = path.join(root, 'clones', 'agent-https-repo');
  fs.mkdirSync(path.dirname(approvedCloneTarget), { recursive: true });

  try {
    const grant = await human1.createAgentGrant({
      label: 'clone-agent',
      scopeKind: 'quest',
      allowedOperations: ['project.list', 'project.clone', 'project.bind'],
    });
    agentToken = grant.token;

    // 1. Agent requests clone -> Human rejects -> zero directory & zero project created
    const rejectedTarget = path.join(root, 'clones', 'rejected-repo');
    const reqReject = await execAgentOp(baseUrl1, agentToken, {
      operationId: 'project.clone',
      params: {
        remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
        targetPath: rejectedTarget,
        name: '被拒绝的项目',
      },
      idempotencyKey: 'clone-reject-1',
    });
    assert.equal(reqReject.status, 202);
    assert.equal(reqReject.json.outcome, 'pending_approval');
    const rejectTicketId = reqReject.json.approval!.id;

    await human1.resolveOperationApproval(rejectTicketId, {
      approved: false,
      note: '拒绝克隆',
    });
    assert.equal(fs.existsSync(rejectedTarget), false, 'rejected clone must not create directory');
    assert.equal((await human1.listProjects()).length, 0, 'rejected clone must not create project');

    // Retrying rejected request does not create duplicate ticket or directory
    const retryRejected = await execAgentOp(baseUrl1, agentToken, {
      operationId: 'project.clone',
      params: {
        remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
        targetPath: rejectedTarget,
        name: '被拒绝的项目',
      },
      idempotencyKey: 'clone-reject-1',
    });
    assert.equal(retryRejected.status, 409);
    assert.equal(retryRejected.json.code, 'approval_rejected');
    assert.equal(fs.existsSync(rejectedTarget), false);

    // 2. Agent requests clone -> leave pending across Daemon restart!
    const reqApprove = await execAgentOp(baseUrl1, agentToken, {
      operationId: 'project.clone',
      params: {
        remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
        targetPath: approvedCloneTarget,
        name: 'Agent 克隆仓库',
      },
      idempotencyKey: 'clone-ok-1',
    });
    assert.equal(reqApprove.status, 202);
    pendingApprovalId = reqApprove.json.approval!.id;
  } finally {
    await daemon1.close();
    store1.close();
  }

  // Restart Daemon while approval is pending
  const store2 = new QuestStore({ dbPath });
  const daemon2 = await startTestDaemonServer({
    store: store2,
    port: 0,
  });
  const baseUrl2 = `http://127.0.0.1:${daemon2.port}`;
  const human2 = new QuestClient({ baseUrl: baseUrl2, token: daemon2.token });

  try {
    // Human approves after restart
    await human2.resolveOperationApproval(pendingApprovalId, { approved: true });

    // Tampered targetPath must be rejected without consuming the approval
    const tampered = await execAgentOp(baseUrl2, agentToken, {
      operationId: 'project.clone',
      params: {
        remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
        targetPath: path.join(root, 'clones', 'tampered-path'),
        name: 'Agent 克隆仓库',
      },
      idempotencyKey: 'clone-ok-1',
      approvalId: pendingApprovalId,
    });
    assert.equal(tampered.status, 409);
    assert.equal(tampered.json.code, 'approval_params_mismatch');

    // Execute with original params -> succeeds and creates exactly 1 project
    const execOk = await execAgentOp(baseUrl2, agentToken, {
      operationId: 'project.clone',
      params: {
        remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
        targetPath: approvedCloneTarget,
        name: 'Agent 克隆仓库',
      },
      idempotencyKey: 'clone-ok-1',
      approvalId: pendingApprovalId,
    });
    assert.equal(execOk.status, 200);
    assert.equal(execOk.json.outcome, 'succeeded');
    const clonedProj = execOk.json.result as Project;
    assert.equal(clonedProj.name, 'Agent 克隆仓库');
    assert.equal(clonedProj.isGitRepo, true);
    assert.equal(fs.existsSync(path.join(approvedCloneTarget, 'README.md')), true);

    // Retry same request -> deduplicated, still only 1 project
    const retryOk = await execAgentOp(baseUrl2, agentToken, {
      operationId: 'project.clone',
      params: {
        remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
        targetPath: approvedCloneTarget,
        name: 'Agent 克隆仓库',
      },
      idempotencyKey: 'clone-ok-1',
      approvalId: pendingApprovalId,
    });
    assert.equal(retryOk.status, 200);
    assert.equal(retryOk.json.outcome, 'deduplicated');
    assert.equal((retryOk.json.result as Project).id, clonedProj.id);
    assert.equal((await human2.listProjects()).length, 1);

    // 3. SSH clone via human entry
    const sshTarget = path.join(root, 'clones', 'human-ssh-repo');
    const sshProj = await human2.cloneProject({
      remoteUrl: 'git@synthetic.example.test:team/demo-repo.git',
      targetPath: sshTarget,
    });
    assert.equal(sshProj.name, 'human-ssh-repo');
    assert.equal(sshProj.isGitRepo, true);
    assert.equal(sshProj.remoteUrl, 'git@synthetic.example.test:team/demo-repo.git');
    assert.equal(fs.existsSync(path.join(sshTarget, 'hello.txt')), true);

    // 4. Local non-empty conflict preserves existing files
    const conflictDir = path.join(root, 'clones', 'conflict-dir');
    fs.mkdirSync(conflictDir, { recursive: true });
    const preciousFile = path.join(conflictDir, 'keep-me.txt');
    fs.writeFileSync(preciousFile, 'DO NOT TOUCH', 'utf8');

    await assert.rejects(
      () =>
        human2.cloneProject({
          remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
          targetPath: conflictDir,
        }),
      /target_path_not_empty/,
    );
    assert.equal(fs.readFileSync(preciousFile, 'utf8'), 'DO NOT TOUCH');

    // 5. Failed clone with embedded secret URL cleans up partial dir & redacts audit/error
    const failTarget = path.join(root, 'clones', 'failed-repo');
    const secretPw = 'SUPER_SECRET_CLONE_PW_987654';
    let caughtErr = '';
    try {
      await human2.cloneProject({
        remoteUrl: `https://alice:${secretPw}@synthetic.example.test/team/does-not-exist.git`,
        targetPath: failTarget,
      });
    } catch (err) {
      caughtErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(caughtErr.length > 0, 'failed clone should reject');
    assert.equal(caughtErr.includes(secretPw), false, 'error must not leak embedded URL secret');
    assert.equal(fs.existsSync(failTarget), false, 'failed clone must clean up newly created target dir');

    const audits = await human2.listOperationAudit({ operationId: 'project.clone', limit: 20 });
    assert.equal(
      JSON.stringify(audits).includes(secretPw),
      false,
      'audit log must not leak embedded URL secret',
    );

    // 6. Disallowed URL schemes rejected before invoking git
    await assert.rejects(
      () =>
        human2.cloneProject({
          remoteUrl: 'file:///etc/passwd',
          targetPath: path.join(root, 'clones', 'bad-scheme'),
        }),
      /invalid_git_url/,
    );
  } finally {
    if (prevGitConfigGlobal === undefined) {
      delete process.env.GIT_CONFIG_GLOBAL;
    } else {
      process.env.GIT_CONFIG_GLOBAL = prevGitConfigGlobal;
    }
    await daemon2.close();
    store2.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.3: existing task assignment, spawn inheritance, worktree priority over project dir, cross-project scope isolation, and project removal preserving history & files', async () => {
  const root = makeTempDir('quest-m353-tasks-');
  const worktreesRoot = path.join(root, 'worktrees');
  const repoA = path.join(root, 'repo-a');
  const dirB = path.join(root, 'dir-b');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Quest Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Quest Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoA, env: gitEnv, stdio: 'pipe' });
  fs.writeFileSync(path.join(repoA, 'project-file.txt'), 'from-project-root\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoA, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init repo-a'], { cwd: repoA, env: gitEnv, stdio: 'pipe' });
  fs.writeFileSync(path.join(dirB, 'b.txt'), 'from-dir-b\n', 'utf8');

  const store = new QuestStore({ dbPath: path.join(root, 'quest.db') });
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    worktreesRoot,
  });
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const human = new QuestClient({ baseUrl, token: daemon.token });

  try {
    // 1. Existing standalone task created before projects exist
    const legacyTask = await human.createTask({
      title: '旧的独立任务',
      description: '创建时还没有归属项目',
    });
    assert.equal(legacyTask.projectId, undefined);

    // Bind two projects: A (Git) and B (non-Git)
    const projA = await human.bindProject({ rootPath: repoA, name: '项目 A' });
    const projB = await human.bindProject({ rootPath: dirB, name: '项目 B' });
    assert.equal(projA.isGitRepo, true);
    assert.equal(projB.isGitRepo, false);

    // 2. Assign legacy task to Project A
    const assigned = await human.assignTaskProject(legacyTask.id, { projectId: projA.id });
    assert.equal(assigned.projectId, projA.id);

    // 3. Create task in Project A -> inherits project rootPath
    const taskA = await human.createTask({
      projectId: projA.id,
      title: '在项目 A 里开发',
      description: '测试目录继承与 Worktree 优先',
    });
    assert.equal(taskA.projectId, projA.id);
    assert.equal(taskA.cwd, path.resolve(repoA));

    // Create Worktree on taskA -> worktree takes precedence over project rootPath!
    const taskWithWt = await human.createWorktree(taskA.id);
    assert.ok(taskWithWt.worktree);
    assert.equal(taskWithWt.worktree.archived, false);
    fs.writeFileSync(
      path.join(taskWithWt.worktree.path, 'project-file.txt'),
      'from-worktree-override\n',
      'utf8',
    );
    const readFromWt = await human.readFile(taskA.id, 'project-file.txt');
    assert.equal(readFromWt.content.trim(), 'from-worktree-override');

    // 4. Spawn downstream task from taskA -> inherits project A and project rootPath (not parent worktree)
    const { task: spawned } = await human.spawnDownstreamTask(taskA.id, {
      title: '派生下游任务',
    });
    assert.equal(spawned.projectId, projA.id);
    assert.equal(spawned.cwd, path.resolve(repoA));
    assert.equal(spawned.worktree, undefined);
    const readFromSpawned = await human.readFile(spawned.id, 'project-file.txt');
    assert.equal(readFromSpawned.content.trim(), 'from-project-root');

    // 5. Project-scoped agent grant isolation: Agent A can update taskA, denied on Project B & taskB
    const taskB = await human.createTask({
      projectId: projB.id,
      title: '项目 B 任务',
      description: '跨项目隔离测试',
    });
    const grantA = await human.createAgentGrant({
      label: 'agent-proj-a',
      scopeKind: 'project',
      projectId: projA.id,
      allowedOperations: ['project.read', 'project.rename', 'task.update_status'],
    });
    const okUpdateA = await execAgentOp(baseUrl, grantA.token, {
      operationId: 'task.update_status',
      targetId: taskA.id,
      params: { status: 'in_progress' },
    });
    assert.equal(okUpdateA.status, 200);

    const deniedProjB = await execAgentOp(baseUrl, grantA.token, {
      operationId: 'project.rename',
      targetId: projB.id,
      params: { name: '越权改名' },
    });
    assert.equal(deniedProjB.status, 403);
    assert.equal(deniedProjB.json.code, 'cross_project_scope_denied');

    const deniedTaskB = await execAgentOp(baseUrl, grantA.token, {
      operationId: 'task.update_status',
      targetId: taskB.id,
      params: { status: 'done' },
    });
    assert.equal(deniedTaskB.status, 403);
    assert.equal(deniedTaskB.json.code, 'cross_project_scope_denied');

    // 6. Remove Project A -> detaches tasks, preserves local files, worktree, and task history
    const events: QuestEvent[] = [];
    const removeRes = await human.removeProject(projA.id);
    assert.equal(removeRes.removed, true);
    assert.equal(removeRes.projectId, projA.id);
    assert.ok(removeRes.detachedTaskIds.includes(taskA.id));
    assert.ok(removeRes.detachedTaskIds.includes(spawned.id));
    assert.ok(removeRes.detachedTaskIds.includes(legacyTask.id));

    // Local files are completely preserved
    assert.equal(fs.existsSync(path.join(repoA, 'project-file.txt')), true);
    assert.equal(fs.readFileSync(path.join(repoA, 'project-file.txt'), 'utf8').trim(), 'from-project-root');

    // Tasks and history are completely preserved
    const snap = await human.getSnapshot();
    assert.equal(snap.projects.some((p) => p.id === projA.id), false);
    const detachedTaskA = snap.tasks.find((t) => t.id === taskA.id);
    assert.ok(detachedTaskA);
    assert.equal(detachedTaskA.projectId, undefined);
    assert.equal(detachedTaskA.cwd, path.resolve(repoA));
    assert.ok(detachedTaskA.worktree);
    assert.ok((snap.messagesByTask[taskA.id] ?? []).length > 0);
    // Files still readable via preserved task cwd / worktree
    const stillReadable = await human.readFile(spawned.id, 'project-file.txt');
    assert.equal(stillReadable.content.trim(), 'from-project-root');
    void events;
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.3: agent project.remove requires approval (reject keeps project), retry after conflict succeeds, and WS events sync live', async () => {
  const root = makeTempDir('quest-m353-ws-');
  const dir1 = path.join(root, 'alpha');
  fs.mkdirSync(dir1, { recursive: true });
  fs.writeFileSync(path.join(dir1, 'doc.md'), 'alpha\n', 'utf8');

  const store = new QuestStore({ dbPath: path.join(root, 'quest.db') });
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
  });
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const human = new QuestClient({ baseUrl, token: daemon.token });

  const received: QuestEvent[] = [];
  const unsub = human.onEvent((ev) => received.push(ev));
  human.connect();

  try {
    // Wait briefly for WS connection
    await new Promise((r) => setTimeout(r, 120));

    const proj = await human.bindProject({ rootPath: dir1, name: 'Alpha' });
    const grant = await human.createAgentGrant({
      label: 'proj-mgr',
      scopeKind: 'project',
      projectId: proj.id,
      allowedOperations: ['project.rename', 'project.remove'],
    });

    // Agent rename broadcasts project.upserted
    const renameRes = await execAgentOp(baseUrl, grant.token, {
      operationId: 'project.rename',
      targetId: proj.id,
      params: { name: 'Alpha Renamed' },
    });
    assert.equal(renameRes.status, 200);

    // Agent remove requires approval; rejecting keeps project intact
    const rmReq = await execAgentOp(baseUrl, grant.token, {
      operationId: 'project.remove',
      targetId: proj.id,
      idempotencyKey: 'rm-reject-1',
    });
    assert.equal(rmReq.status, 202);
    assert.equal(rmReq.json.outcome, 'pending_approval');
    await human.resolveOperationApproval(rmReq.json.approval!.id, { approved: false });
    assert.ok((await human.listProjects()).some((p) => p.id === proj.id));

    // Human removes project -> broadcasts project.deleted
    await human.removeProject(proj.id);
    await new Promise((r) => setTimeout(r, 120));

    assert.ok(
      received.some((e) => e.type === 'project.upserted' && e.project.name === 'Alpha Renamed'),
      'WS should receive project.upserted on agent rename',
    );
    assert.ok(
      received.some((e) => e.type === 'project.deleted' && e.projectId === proj.id),
      'WS should receive project.deleted on remove',
    );
  } finally {
    unsub();
    human.disconnect();
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.3 review B1: staged clone isolates cleanup, preserves external writes in empty/new targets, guards concurrent duplicate targets, and validates name before git', async () => {
  const root = makeTempDir('quest-m353-b1-');
  const bareRoot = path.join(root, 'remotes');
  createSyntheticBareRepo(bareRoot, path.join('team', 'demo-repo.git'));

  const gitConfigFile = path.join(root, 'gitconfig');
  const bareUrlPrefix = `file://${bareRoot.replace(/\\/g, '/')}/`;
  fs.writeFileSync(
    gitConfigFile,
    `[url "${bareUrlPrefix}"]\n\tinsteadOf = https://synthetic.example.test/\n`,
    'utf8',
  );

  // Cross-platform JS git clone runner with deterministic event synchronization (works on Windows/Linux/macOS)
  let gitInvokeCount = 0;
  let cloneMode: 'passthrough' | 'fail' = 'passthrough';
  let onCloneEntered: (() => void) | null = null;
  let cloneGate: Promise<void> | null = null;

  const controlledGitRunner: GitCommandRunner = async (args, options) => {
    gitInvokeCount += 1;
    onCloneEntered?.();
    if (cloneGate) {
      await cloneGate;
    }
    if (cloneMode === 'fail') {
      const err = new Error('fatal: simulated clone failure') as Error & { stderr?: string };
      err.stderr = 'fatal: simulated clone failure';
      throw err;
    }
    return execFileAsync('git', args, options);
  };

  const prevGitConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gitConfigFile;

  const store = new QuestStore({ dbPath: path.join(root, 'quest.db') });
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    gitCloneRunner: controlledGitRunner,
  });
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const human = new QuestClient({ baseUrl, token: daemon.token });

  const clonesDir = path.join(root, 'clones');
  fs.mkdirSync(clonesDir, { recursive: true });

  try {
    // 1. Invalid project name (>120 chars) must fail BEFORE invoking git or creating staging dirs
    cloneMode = 'passthrough';
    await assert.rejects(
      () =>
        human.cloneProject({
          remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
          targetPath: path.join(clonesDir, 'invalid-name-target'),
          name: 'x'.repeat(130),
        }),
      /invalid_project_name/,
    );
    assert.equal(gitInvokeCount, 0, 'git must not be invoked when name is invalid');
    assert.equal(fs.existsSync(path.join(clonesDir, 'invalid-name-target')), false);

    // 2. Existing empty dir + gated failing clone + external note.txt written mid-clone
    const emptyTarget = path.join(clonesDir, 'existing-empty');
    fs.mkdirSync(emptyTarget, { recursive: true });
    cloneMode = 'fail';
    const entered1 = createDeferred();
    const release1 = createDeferred();
    onCloneEntered = () => entered1.resolve();
    cloneGate = release1.promise;

    const notePath1 = path.join(emptyTarget, 'note.txt');
    const clone1P = human.cloneProject({
      remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
      targetPath: emptyTarget,
    });
    await entered1.promise;
    fs.writeFileSync(notePath1, 'external-note-in-empty-dir', 'utf8');
    release1.resolve();

    await assert.rejects(() => clone1P, /git_clone_failed/);
    assert.equal(fs.existsSync(notePath1), true, 'external note.txt in existing empty dir must survive failed clone');
    assert.equal(fs.readFileSync(notePath1, 'utf8'), 'external-note-in-empty-dir');
    assert.equal((await human.listProjects()).length, 0);
    assert.equal(
      fs.readdirSync(clonesDir).some((n) => n.startsWith('.quest-clone-')),
      false,
      'no leftover staging directories',
    );

    // 3a. New non-existent target + gated failing clone + external file written to target mid-clone
    const newTargetFail = path.join(clonesDir, 'new-target-fail');
    const notePath2 = path.join(newTargetFail, 'note.txt');
    const entered2 = createDeferred();
    const release2 = createDeferred();
    onCloneEntered = () => entered2.resolve();
    cloneGate = release2.promise;

    const clone2P = human.cloneProject({
      remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
      targetPath: newTargetFail,
    });
    await entered2.promise;
    fs.mkdirSync(newTargetFail, { recursive: true });
    fs.writeFileSync(notePath2, 'external-note-new-target-fail', 'utf8');
    release2.resolve();

    await assert.rejects(() => clone2P, /git_clone_failed/);
    assert.equal(fs.existsSync(notePath2), true, 'external file created at new target must survive failed clone');
    assert.equal(fs.readFileSync(notePath2, 'utf8'), 'external-note-new-target-fail');

    // 3b. New non-existent target + gated SUCCEEDING real git clone + external file written mid-clone
    // Publish must detect conflict and preserve external file!
    const newTargetPublishConflict = path.join(clonesDir, 'new-target-publish-conflict');
    const notePath3 = path.join(newTargetPublishConflict, 'note.txt');
    cloneMode = 'passthrough';
    const entered3 = createDeferred();
    const release3 = createDeferred();
    onCloneEntered = () => entered3.resolve();
    cloneGate = release3.promise;

    const clone3P = human.cloneProject({
      remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
      targetPath: newTargetPublishConflict,
    });
    await entered3.promise;
    fs.mkdirSync(newTargetPublishConflict, { recursive: true });
    fs.writeFileSync(notePath3, 'external-note-publish-race', 'utf8');
    release3.resolve();

    await assert.rejects(() => clone3P, /target_path_not_empty|target_path_conflict/);
    assert.equal(fs.existsSync(notePath3), true, 'external file created before publish must be preserved');
    assert.equal(fs.readFileSync(notePath3, 'utf8'), 'external-note-publish-race');
    assert.equal((await human.listProjects()).length, 0);
    assert.equal(
      fs.readdirSync(clonesDir).some((n) => n.startsWith('.quest-clone-')),
      false,
      'no leftover staging directories after publish conflict',
    );

    // 4. Two concurrent clone requests targeting the SAME targetPath -> one succeeds, one gets 409 target_path_busy
    const concurrentTarget = path.join(clonesDir, 'concurrent-target');
    cloneMode = 'passthrough';
    const entered4 = createDeferred();
    const release4 = createDeferred();
    onCloneEntered = () => entered4.resolve();
    cloneGate = release4.promise;

    const firstP = human.cloneProject({
      clientMsgId: 'concurrent-clone-a',
      remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
      targetPath: concurrentTarget,
      name: '并发克隆 A',
    });
    await entered4.promise;

    await assert.rejects(
      () =>
        human.cloneProject({
          clientMsgId: 'concurrent-clone-b',
          remoteUrl: 'https://synthetic.example.test/team/demo-repo.git',
          targetPath: concurrentTarget,
          name: '并发克隆 B',
        }),
      /target_path_busy/,
    );

    release4.resolve();
    const winner = await firstP;
    assert.equal(winner.name, '并发克隆 A');
    assert.equal(fs.existsSync(path.join(concurrentTarget, 'README.md')), true, 'winner repo must remain intact');
    assert.equal((await human.listProjects()).length, 1);
    assert.equal(
      fs.readdirSync(clonesDir).some((n) => n.startsWith('.quest-clone-')),
      false,
      'no leftover staging directories after concurrent clones',
    );
  } finally {
    if (prevGitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGitConfig;
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.3 review B2: task.assign_project enforces destination project authorization for project/task grants while allowing human and quest grants', async () => {
  const root = makeTempDir('quest-m353-b2-');
  const dirA = path.join(root, 'proj-a');
  const dirB = path.join(root, 'proj-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const store = new QuestStore({ dbPath: path.join(root, 'quest.db') });
  const daemon = await startTestDaemonServer({ store, port: 0 });
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const human = new QuestClient({ baseUrl, token: daemon.token });

  try {
    const projA = await human.bindProject({ rootPath: dirA, name: '项目 A' });
    const projB = await human.bindProject({ rootPath: dirB, name: '项目 B' });
    const taskA = await human.createTask({
      projectId: projA.id,
      title: 'A 项目任务',
      description: '验证目标项目越权拦截',
    });

    // 1. Project-A-only agent cannot reassign taskA to projB or probe non-existent projects
    const grantProjA = await human.createAgentGrant({
      label: 'agent-only-a',
      scopeKind: 'project',
      projectId: projA.id,
      allowedOperations: ['task.assign_project'],
    });
    const denyToB = await execAgentOp(baseUrl, grantProjA.token, {
      operationId: 'task.assign_project',
      targetId: taskA.id,
      params: { projectId: projB.id },
    });
    assert.equal(denyToB.status, 403);
    assert.equal(denyToB.json.code, 'cross_project_scope_denied');
    assert.equal(store.getTask(taskA.id)?.projectId, projA.id, 'task projectId must remain unchanged');

    const denyProbeGhost = await execAgentOp(baseUrl, grantProjA.token, {
      operationId: 'task.assign_project',
      targetId: taskA.id,
      params: { projectId: 'proj-nonexistent-oracle' },
    });
    assert.equal(denyProbeGhost.status, 403);
    assert.equal(denyProbeGhost.json.code, 'cross_project_scope_denied');

    // 2. Task-scoped agent cannot reassign taskA to projB or probe non-existent projects
    const grantTaskA = await human.createAgentGrant({
      label: 'agent-only-task-a',
      scopeKind: 'task',
      taskId: taskA.id,
      allowedOperations: ['task.assign_project'],
    });
    const denyTaskToB = await execAgentOp(baseUrl, grantTaskA.token, {
      operationId: 'task.assign_project',
      targetId: taskA.id,
      params: { projectId: projB.id },
    });
    assert.equal(denyTaskToB.status, 403);
    assert.equal(denyTaskToB.json.code, 'scope_denied_project_required');
    assert.equal(store.getTask(taskA.id)?.projectId, projA.id, 'task projectId must remain unchanged');

    const denyTaskGhost = await execAgentOp(baseUrl, grantTaskA.token, {
      operationId: 'task.assign_project',
      targetId: taskA.id,
      params: { projectId: 'proj-nonexistent-oracle' },
    });
    assert.equal(denyTaskGhost.status, 403);
    assert.equal(denyTaskGhost.json.code, 'scope_denied_project_required');

    // 3. Explicit quest-scoped agent grant can reassign across projects
    const grantQuest = await human.createAgentGrant({
      label: 'agent-quest-global',
      scopeKind: 'quest',
      allowedOperations: ['task.assign_project'],
    });
    const okQuestMove = await execAgentOp(baseUrl, grantQuest.token, {
      operationId: 'task.assign_project',
      targetId: taskA.id,
      params: { projectId: projB.id },
    });
    assert.equal(okQuestMove.status, 200);
    assert.equal(store.getTask(taskA.id)?.projectId, projB.id);

    // 4. Human caller can reassign freely
    const backToA = await human.assignTaskProject(taskA.id, { projectId: projA.id });
    assert.equal(backToA.projectId, projA.id);
    const detached = await human.assignTaskProject(taskA.id, { projectId: null });
    assert.equal(detached.projectId, undefined);
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.3 review M1: consistent task working directory across file view, worktree creation, and runtime start for legacy and reassigned tasks', async () => {
  const root = makeTempDir('quest-m353-m1-');
  const worktreesRoot = path.join(root, 'worktrees');
  const repoA = path.join(root, 'repo-a');
  const dirB = path.join(root, 'dir-b');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Quest Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Quest Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoA, env: gitEnv, stdio: 'pipe' });
  fs.writeFileSync(path.join(repoA, 'marker.txt'), 'from-repo-a\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoA, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init repo-a'], { cwd: repoA, env: gitEnv, stdio: 'pipe' });
  fs.writeFileSync(path.join(dirB, 'marker.txt'), 'from-dir-b\n', 'utf8');

  const startedCwds: Array<{ taskId: string; effectiveCwd?: string }> = [];
  const captureRuntime: AgentRuntime = {
    kind: 'codex',
    async start(task: Task, _role: AgentRole, callbacks: AgentCallbacks): Promise<LiveAgentHandle> {
      const effectiveCwd =
        task.worktree && !task.worktree.archived ? task.worktree.path : task.cwd;
      startedCwds.push({ taskId: task.id, effectiveCwd });
      return {
        isAlive: () => true,
        async sendTurn(_prompt: string) {
          callbacks.onStatus('working', 'running', 'turn-1');
          callbacks.onDelta('ok');
          callbacks.onStatus('idle', undefined, undefined);
          return 'ok';
        },
        stop() {},
      };
    },
  };

  const store = new QuestStore({ dbPath: path.join(root, 'quest.db') });
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    worktreesRoot,
    runtimes: { codex: captureRuntime },
  });
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const human = new QuestClient({ baseUrl, token: daemon.token });

  try {
    const projA = await human.bindProject({ rootPath: repoA, name: 'Git 项目 A' });
    const projB = await human.bindProject({ rootPath: dirB, name: '非 Git 项目 B' });

    // 1. Legacy task without cwd assigned to Project A -> materializes cwd = repoA for files AND runtime
    const legacyTask = await human.createTask({
      title: '旧无 cwd 任务',
      description: '模拟历史库中无 cwd 字段的旧任务',
      roleId: 'role-codex',
    });
    const rawLegacy = store.getTask(legacyTask.id)!;
    delete rawLegacy.cwd;
    store.upsertTask(rawLegacy);
    assert.equal(store.getTask(legacyTask.id)?.cwd, undefined);

    const assignedLegacy = await human.assignTaskProject(legacyTask.id, { projectId: projA.id });
    assert.equal(assignedLegacy.projectId, projA.id);
    assert.equal(assignedLegacy.cwd, path.resolve(repoA));
    assert.equal((await human.readFile(legacyTask.id, 'marker.txt')).content.trim(), 'from-repo-a');

    await human.sendMessage(legacyTask.id, {
      content: '@Codex 检查目录',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(
      startedCwds.find((e) => e.taskId === legacyTask.id)?.effectiveCwd,
      path.resolve(repoA),
      'runtime.start must receive the same materialized project directory as file view',
    );

    // 2. Task created in Git Project A, reassigned to non-Git Project B:
    //    preserves explicit cwd (repoA) across file view, worktree creation, and runtime start!
    const taskA = await human.createTask({
      projectId: projA.id,
      title: '从 A 改归 B 的任务',
      description: '验证目录一致性',
      roleId: 'role-codex',
    });
    const reassigned = await human.assignTaskProject(taskA.id, { projectId: projB.id });
    assert.equal(reassigned.projectId, projB.id);
    assert.equal(reassigned.cwd, path.resolve(repoA), 'reassignment must preserve existing explicit cwd');

    // File view still reads from repoA (NOT dirB)
    assert.equal((await human.readFile(taskA.id, 'marker.txt')).content.trim(), 'from-repo-a');

    // Worktree creation uses task.cwd (repoA), NOT projB (which is non-Git!)
    const withWt = await human.createWorktree(taskA.id);
    assert.ok(withWt.worktree);
    assert.equal(canonicalRealPath(withWt.worktree.repoPath), canonicalRealPath(repoA));

    // Runtime start uses active worktree (worktree takes precedence over task.cwd)
    await human.sendMessage(taskA.id, {
      content: '@Codex 在 worktree 运行',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(
      startedCwds.find((e) => e.taskId === taskA.id)?.effectiveCwd,
      withWt.worktree.path,
      'runtime.start must prioritize active worktree',
    );
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.3 review M1 live-handle: idle & starting legacy handles lock cwd, worktree create/archive evicts stale idle handles and blocks during active runs', async () => {
  const root = makeTempDir('quest-m353-m1-live-');
  const worktreesRoot = path.join(root, 'worktrees');
  const alphaDir = path.join(root, 'alpha-repo');
  fs.mkdirSync(alphaDir, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Quest Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Quest Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  };
  execFileSync('git', ['init', '-b', 'main'], { cwd: alphaDir, env: gitEnv, stdio: 'pipe' });
  fs.writeFileSync(path.join(alphaDir, 'alpha.txt'), 'alpha-content\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: alphaDir, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init alpha'], { cwd: alphaDir, env: gitEnv, stdio: 'pipe' });

  let startDelayMs = 0;
  let turnDelayMs = 0;
  let nextHandleId = 1;
  const turnExecutions: Array<{ taskId: string; handleId: number; boundCwd?: string; prompt: string }> = [];
  const stoppedHandleIds: number[] = [];

  const mockCodexRuntime: AgentRuntime = {
    kind: 'codex',
    async start(task: Task, _role: AgentRole, callbacks: AgentCallbacks): Promise<LiveAgentHandle> {
      const boundCwd =
        task.worktree && !task.worktree.archived ? task.worktree.path : task.cwd;
      if (startDelayMs > 0) {
        await new Promise((r) => setTimeout(r, startDelayMs));
      }
      const handleId = nextHandleId++;
      let alive = true;
      return {
        isAlive: () => alive,
        async sendTurn(prompt: string) {
          callbacks.onStatus('working', 'running', `turn-${handleId}`);
          if (turnDelayMs > 0) {
            await new Promise((r) => setTimeout(r, turnDelayMs));
          }
          turnExecutions.push({ taskId: task.id, handleId, boundCwd, prompt });
          callbacks.onDelta(`ran-in:${boundCwd}`);
          callbacks.onStatus('idle', undefined, undefined);
          return `ran-in:${boundCwd}`;
        },
        stop() {
          alive = false;
          stoppedHandleIds.push(handleId);
        },
      };
    },
  };

  const store = new QuestStore({ dbPath: path.join(root, 'quest.db') });
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    worktreesRoot,
    runtimes: { codex: mockCodexRuntime },
  });
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const human = new QuestClient({ baseUrl, token: daemon.token });

  try {
    const alpha = await human.bindProject({ rootPath: alphaDir, name: 'Alpha' });

    // 1. Legacy no-cwd task: Turn 1 starts & stays idle -> assign to Alpha -> Turn 2 stays consistent
    const idleLegacy = await human.createTask({
      title: '历史无 cwd（空闲句柄）',
      description: '验证已有活句柄不被静默切目录',
      roleId: 'role-codex',
    });
    const rawIdle = store.getTask(idleLegacy.id)!;
    delete rawIdle.cwd;
    store.upsertTask(rawIdle);

    await human.sendMessage(idleLegacy.id, {
      content: '@Codex 第一轮',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 120));

    const idleAfterAssign = await human.assignTaskProject(idleLegacy.id, { projectId: alpha.id });
    assert.equal(idleAfterAssign.projectId, alpha.id);
    assert.equal(
      idleAfterAssign.cwd,
      process.cwd(),
      'already-started legacy task must keep its actual started cwd instead of switching to Alpha',
    );

    await human.sendMessage(idleLegacy.id, {
      content: '@Codex 第二轮',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 120));

    const idleTurns = turnExecutions.filter((t) => t.taskId === idleLegacy.id);
    assert.equal(idleTurns.length, 2);
    assert.equal(idleTurns[0].handleId, idleTurns[1].handleId, 'idle handle should be reused with context intact');
    assert.equal(idleTurns[0].boundCwd, process.cwd());
    assert.equal(idleTurns[1].boundCwd, process.cwd());
    assert.equal((await human.getFileTree(idleLegacy.id)).root, process.cwd());

    // 2. Legacy no-cwd task: Turn 1 is IN-FLIGHT starting -> assign to Alpha mid-start -> Turn 2 consistent
    const startingLegacy = await human.createTask({
      title: '历史无 cwd（启动中句柄）',
      description: '验证启动中句柄不被静默切目录',
      roleId: 'role-codex',
    });
    const rawStarting = store.getTask(startingLegacy.id)!;
    delete rawStarting.cwd;
    store.upsertTask(rawStarting);

    startDelayMs = 250;
    const sendStartP = human.sendMessage(startingLegacy.id, {
      content: '@Codex 启动中第一轮',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 60));
    const startingAfterAssign = await human.assignTaskProject(startingLegacy.id, {
      projectId: alpha.id,
    });
    assert.equal(startingAfterAssign.projectId, alpha.id);
    assert.equal(
      startingAfterAssign.cwd,
      process.cwd(),
      'in-flight starting legacy task must preserve its locked cwd',
    );
    await sendStartP;
    await new Promise((r) => setTimeout(r, 320));

    startDelayMs = 0;
    await human.sendMessage(startingLegacy.id, {
      content: '@Codex 启动中第二轮',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 120));

    const startingTurns = turnExecutions.filter((t) => t.taskId === startingLegacy.id);
    assert.equal(startingTurns.length, 2);
    assert.equal(startingTurns[0].handleId, startingTurns[1].handleId);
    assert.equal(startingTurns[0].boundCwd, process.cwd());
    assert.equal(startingTurns[1].boundCwd, process.cwd());

    // 3. Chat first in Alpha -> create Worktree (evicts idle handle) -> Turn 2 in Worktree -> archive Worktree -> Turn 3 in Alpha
    const wtTask = await human.createTask({
      projectId: alpha.id,
      title: '先对话再建/归档 Worktree',
      description: '验证 Worktree 切换不静默复用旧目录句柄',
      roleId: 'role-codex',
    });

    await human.sendMessage(wtTask.id, {
      content: '@Codex 对话 1（主目录）',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 120));

    // Create Worktree while idle -> succeeds & evicts old handle
    const wtCreated = await human.createWorktree(wtTask.id);
    assert.ok(wtCreated.worktree);
    const turn1HandleId = turnExecutions.find((t) => t.taskId === wtTask.id)!.handleId;
    assert.ok(stoppedHandleIds.includes(turn1HandleId), 'stale idle handle must be stopped on worktree creation');

    await human.sendMessage(wtTask.id, {
      content: '@Codex 对话 2（Worktree）',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 120));

    // Archive Worktree while idle -> succeeds & evicts worktree handle
    await human.archiveWorktree(wtTask.id);

    await human.sendMessage(wtTask.id, {
      content: '@Codex 对话 3（回到主目录）',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 120));

    const wtTurns = turnExecutions.filter((t) => t.taskId === wtTask.id);
    assert.equal(wtTurns.length, 3);
    assert.equal(wtTurns[0].boundCwd, path.resolve(alphaDir));
    assert.equal(wtTurns[1].boundCwd, wtCreated.worktree.path);
    assert.equal(wtTurns[2].boundCwd, path.resolve(alphaDir));
    assert.notEqual(wtTurns[0].handleId, wtTurns[1].handleId);
    assert.notEqual(wtTurns[1].handleId, wtTurns[2].handleId);

    // 4. Attempting to create Worktree while a turn is actively running must be rejected with 409
    turnDelayMs = 250;
    const activeSendP = human.sendMessage(wtTask.id, {
      content: '@Codex 正在执行中',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 60));
    await assert.rejects(
      () => human.createWorktree(wtTask.id),
      /worktree_change_blocked_by_active_run/,
    );
    await activeSendP;
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.3 review M1 reverse-race & B1 spawn/retry-resume: cross-platform per-task worktree mutex protects createWorktree, spawn(createWorktree:true), and retry-resume', async () => {
  const root = makeTempDir('quest-m353-wt-race-');
  const worktreesRoot = path.join(root, 'worktrees');
  const gitRepo = path.join(root, 'git-repo');
  const nonGitDir = path.join(root, 'non-git-dir');
  fs.mkdirSync(gitRepo, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Quest Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Quest Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  };
  fs.writeFileSync(path.join(gitRepo, 'README.md'), '# Git Repo\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: gitRepo, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: gitRepo, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init git-repo'], { cwd: gitRepo, env: gitEnv, stdio: 'pipe' });

  // Cross-platform event-synchronized wrapper around REAL createTaskWorktree (works on Windows/Linux/macOS)
  let onWtEntered: ((taskId: string) => void) | null = null;
  let wtGate: Promise<void> | null = null;
  let forceWtFail: string | null = null;

  const controlledCreateWorktree: typeof createTaskWorktree = async (opts) => {
    onWtEntered?.(opts.taskId);
    if (wtGate) {
      await wtGate;
    }
    if (forceWtFail) {
      throw new Error(forceWtFail);
    }
    return createTaskWorktree(opts);
  };

  const turnsByTask: Record<string, string[]> = {};
  let stoppedDuringWork = 0;
  let resumeStarts = 0;
  const stubRuntime: AgentRuntime = {
    kind: 'codex',
    async start(task: Task, _role: AgentRole, callbacks: AgentCallbacks, externalSessionId?: string): Promise<LiveAgentHandle> {
      if (externalSessionId) resumeStarts += 1;
      const boundCwd =
        task.worktree && !task.worktree.archived ? task.worktree.path : task.cwd;
      let working = false;
      return {
        isAlive: () => true,
        async sendTurn() {
          working = true;
          callbacks.onStatus('working', 'running', 'turn-wt');
          turnsByTask[task.id] = [...(turnsByTask[task.id] ?? []), boundCwd ?? ''];
          callbacks.onDelta('ok');
          working = false;
          callbacks.onStatus('idle', undefined, undefined);
          return 'ok';
        },
        stop() {
          if (working) stoppedDuringWork += 1;
        },
      };
    },
  };

  const store = new QuestStore({ dbPath: path.join(root, 'quest.db') });
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    worktreesRoot,
    runtimes: { codex: stubRuntime },
    createWorktree: controlledCreateWorktree,
  });
  const baseUrl = `http://127.0.0.1:${daemon.port}`;
  const human = new QuestClient({ baseUrl, token: daemon.token });

  try {
    const gitProj = await human.bindProject({ rootPath: gitRepo, name: 'Git Repo' });
    const nonGitProj = await human.bindProject({ rootPath: nonGitDir, name: 'Non-Git Project' });

    const taskA = await human.createTask({
      projectId: gitProj.id,
      title: 'Worktree 创建期互斥任务 A',
      description: '验证 Worktree 创建期互斥与 retry-resume 拦截',
      roleId: 'role-codex',
    });
    const taskB = await human.createTask({
      projectId: nonGitProj.id,
      title: '独立任务 B',
      description: '不受任务 A Worktree 锁影响',
      roleId: 'role-codex',
    });

    // Put taskA's session into recoveryError state to verify retry-resume cannot bypass pendingWorktreeOps
    const sessA = store.getTaskSessions(taskA.id).find((s) => s.roleId === 'role-codex')!;
    sessA.externalSessionId = 'ext-stale-thread-1';
    sessA.recoveryError = 'previous resume failed';
    store.upsertSession(sessA);

    // 1. Start gated createWorktree on Task A
    const wtEnteredA = createDeferred<string>();
    const wtReleaseA = createDeferred();
    onWtEntered = (id) => wtEnteredA.resolve(id);
    wtGate = wtReleaseA.promise;

    const createWtP = human.createWorktree(taskA.id);
    await wtEnteredA.promise;

    // During createWorktree: sending @Codex to Task A -> 409
    await assert.rejects(
      () =>
        human.sendMessage(taskA.id, {
          content: '@Codex 创建期间发消息',
          targetRoleIds: ['role-codex'],
        }),
      /worktree_operation_in_progress/,
    );

    // During createWorktree: retry-resume on Task A -> 409 (must NOT start stale-cwd handle!)
    await assert.rejects(
      () => human.retrySessionResume(taskA.id, 'role-codex'),
      /worktree_operation_in_progress/,
    );
    assert.equal(resumeStarts, 0, 'retry-resume must not invoke runtime.start during worktree op');

    // Concurrent status update on Task A must NOT be clobbered by stale pre-await task snapshot
    await human.updateTaskStatus(taskA.id, { status: 'in_progress' });

    // Different Task B is completely unaffected during Task A's worktree creation
    await human.sendMessage(taskB.id, {
      content: '@Codex 任务 B 正常执行',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((turnsByTask[taskB.id] ?? []).length, 1, 'Task B must run unaffected');

    wtReleaseA.resolve();
    const wtDone = await createWtP;
    assert.ok(wtDone.worktree);
    assert.equal(wtDone.status, 'in_progress', 'concurrent status update must be preserved');
    assert.equal(stoppedDuringWork, 0, 'no active turn should ever be interrupted');

    // After worktree completes, retry-resume succeeds cleanly in the new Worktree
    await human.retrySessionResume(taskA.id, 'role-codex');
    assert.equal(resumeStarts, 1);
    await human.sendMessage(taskA.id, {
      content: '@Codex 创建完成后发消息',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(turnsByTask[taskA.id], [wtDone.worktree.path]);

    // 2. Spawn downstream task with createWorktree:true -> protected during init, preserves concurrent assignTaskProject(null), zero duplicate sessions
    const spawnEntered = createDeferred<string>();
    const spawnRelease = createDeferred();
    onWtEntered = (id) => spawnEntered.resolve(id);
    wtGate = spawnRelease.promise;
    forceWtFail = null;

    const spawnP = human.spawnDownstreamTask(taskA.id, {
      title: '派生带独立 Worktree 子任务',
      roleId: 'role-codex',
      createWorktree: true,
    });
    const childId = await spawnEntered.promise;

    // Concurrent assignTaskProject(child, null) during spawn init must be preserved!
    await human.assignTaskProject(childId, { projectId: null });

    // Sending message to half-initialized child during spawn worktree creation -> 409
    await assert.rejects(
      () =>
        human.sendMessage(childId, {
          content: '@Codex 派生期间发消息',
          targetRoleIds: ['role-codex'],
        }),
      /worktree_operation_in_progress/,
    );

    spawnRelease.resolve();
    const spawned = await spawnP;
    assert.equal(spawned.task.id, childId);
    assert.ok(spawned.task.worktree, 'spawned task should have real git worktree');
    assert.equal(
      spawned.task.projectId,
      undefined,
      'concurrent assignTaskProject(null) during spawn must not be overwritten by stale task snapshot',
    );
    assert.equal(
      store.getTaskSessions(childId).filter((s) => s.roleId === 'role-codex').length,
      1,
      'must not create duplicate sessions',
    );

    // After spawn completes, child runs inside its new Worktree
    await human.sendMessage(childId, {
      content: '@Codex 派生完成后运行',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(turnsByTask[childId], [spawned.task.worktree.path]);

    // 3. Explicit createWorktree:true on non-Git project -> explicit 400 error (no silent fallback, no orphan task)
    onWtEntered = null;
    wtGate = null;
    const tasksBeforeNonGitSpawn = (await human.getSnapshot()).tasks.length;
    await assert.rejects(
      () =>
        human.spawnDownstreamTask(taskB.id, {
          title: '非 Git 派生要求 Worktree',
          roleId: 'role-codex',
          createWorktree: true,
        }),
      /not_a_git_repository/,
    );
    assert.equal(
      (await human.getSnapshot()).tasks.length,
      tasksBeforeNonGitSpawn,
      'non-Git spawn with createWorktree:true must not create orphan task',
    );

    // 4. Explicit createWorktree:true when worktree creation fails -> explicit 422 (no silent fallback), lock released, retryable!
    forceWtFail = 'simulated setup failure';
    await assert.rejects(
      () =>
        human.spawnDownstreamTask(taskA.id, {
          clientMsgId: 'spawn-wt-fail-retryable',
          title: '派生 Worktree 失败可重试',
          roleId: 'role-codex',
          createWorktree: true,
        }),
      /worktree_create_failed/,
    );

    // Retry with same clientMsgId after fixing failure succeeds cleanly!
    forceWtFail = null;
    const retriedSpawn = await human.spawnDownstreamTask(taskA.id, {
      clientMsgId: 'spawn-wt-fail-retryable',
      title: '派生 Worktree 失败可重试',
      roleId: 'role-codex',
      createWorktree: true,
    });
    assert.ok(retriedSpawn.task.worktree);
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.3 review B1/B2/B3: failed required worktree blocks execution across restart, idempotent retry & concurrent spawn keep single task/link/session & preserve worktree files, and errors redact raw stderr', async () => {
  const root = makeTempDir('quest-m353-b123-');
  const dbPath = path.join(root, 'quest.db');
  const worktreesRoot = path.join(root, 'worktrees');
  const repoDir = path.join(root, 'real-repo');
  fs.mkdirSync(repoDir, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Quest Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Quest Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  };
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Real Repo\n', 'utf8');
  if (process.platform !== 'win32') {
    fs.mkdirSync(path.join(repoDir, '.quest'), { recursive: true });
    // Real setup.sh that fails on first run (when flag file absent) and prints a private marker to stderr
    const allowFlag = path.join(root, 'allow-setup');
    fs.writeFileSync(
      path.join(repoDir, '.quest', 'setup.sh'),
      `#!/usr/bin/env bash\nif [ ! -f ${JSON.stringify(allowFlag)} ]; then\n  echo "SYNTHETIC_PRIVATE_NOTE_REAL_STDERR" >&2\n  exit 1\nfi\nexit 0\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
  }
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init real-repo'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });

  const executedTurns: Array<{ taskId: string; cwd?: string }> = [];
  const makeStubRuntime = (): AgentRuntime => ({
    kind: 'codex',
    async start(task: Task, _role: AgentRole, callbacks: AgentCallbacks): Promise<LiveAgentHandle> {
      const boundCwd =
        task.worktree && !task.worktree.archived ? task.worktree.path : task.cwd;
      return {
        isAlive: () => true,
        async sendTurn() {
          executedTurns.push({ taskId: task.id, cwd: boundCwd });
          callbacks.onStatus('working', 'running', 'turn-b123');
          callbacks.onDelta('ok');
          callbacks.onStatus('idle', undefined, undefined);
          return 'ok';
        },
        stop() {},
      };
    },
  });

  // 1. First daemon instance: spawn(createWorktree:true) fails after real git worktree add
  let failOnWindows = process.platform === 'win32';
  const createWtHook1: typeof createTaskWorktree = async (opts) => {
    if (failOnWindows) {
      // Simulate git worktree already created, then setup failed with sensitive stderr
      await createTaskWorktree(opts);
      throw new Error('SYNTHETIC_PRIVATE_NOTE_REAL_STDERR');
    }
    return createTaskWorktree(opts);
  };

  const store1 = new QuestStore({ dbPath });
  const daemon1 = await startTestDaemonServer({
    store: store1,
    port: 0,
    worktreesRoot,
    runtimes: { codex: makeStubRuntime() },
    createWorktree: createWtHook1,
  });
  const human1 = new QuestClient({ baseUrl: `http://127.0.0.1:${daemon1.port}`, token: daemon1.token });

  let parentTaskId = '';
  let childTaskId = '';
  let originalLinkId = '';
  let expectedWtPath = '';

  try {
    const proj = await human1.bindProject({ rootPath: repoDir, name: 'Real Git Project' });
    const parent = await human1.createTask({
      projectId: proj.id,
      title: '上游任务',
      description: '验证失败隔离、幂等重试与错误脱敏',
      roleId: 'role-codex',
    });
    parentTaskId = parent.id;

    // Attempt 1: spawn with createWorktree:true fails -> 422, redacted error!
    let spawnErrText = '';
    try {
      await human1.spawnDownstreamTask(parent.id, {
        clientMsgId: 'idem-spawn-b123',
        title: '派生隔离任务',
        roleId: 'role-codex',
        createWorktree: true,
      });
    } catch (err) {
      spawnErrText = err instanceof Error ? err.message : String(err);
    }
    assert.ok(spawnErrText.includes('422'), `expected 422 on failed setup, got: ${spawnErrText}`);
    assert.equal(
      spawnErrText.includes('SYNTHETIC_PRIVATE_NOTE'),
      false,
      'HTTP 422 error must not leak raw setup stderr',
    );

    // Check store.getEventsAfter(0) has zero leak of SYNTHETIC_PRIVATE_NOTE
    const allEvents = store1.getEventsAfter(0).events;
    assert.equal(
      JSON.stringify(allEvents).includes('SYNTHETIC_PRIVATE_NOTE'),
      false,
      'persisted events must not leak raw setup stderr',
    );

    const snapAfterFail = await human1.getSnapshot();
    const children = snapAfterFail.tasks.filter((t) => t.id !== parent.id);
    assert.equal(children.length, 1, 'exactly 1 child task exists');
    assert.equal(snapAfterFail.links.length, 1, 'exactly 1 link exists');
    childTaskId = children[0].id;
    originalLinkId = snapAfterFail.links[0].id;
    assert.equal(children[0].worktreeRequired, true);
    assert.equal(children[0].worktree, undefined);

    // Verify manual createWorktree error is ALSO redacted
    let manualErrText = '';
    try {
      await human1.createWorktree(childTaskId);
    } catch (err) {
      manualErrText = err instanceof Error ? err.message : String(err);
    }
    assert.ok(manualErrText.includes('422'));
    assert.equal(
      manualErrText.includes('SYNTHETIC_PRIVATE_NOTE'),
      false,
      'manual createWorktree error must not leak raw stderr',
    );

    // Put a user file inside the real git worktree created before setup.sh failed -> must be preserved!
    expectedWtPath = path.join(worktreesRoot, path.basename(repoDir), childTaskId);
    assert.equal(fs.existsSync(expectedWtPath), true, 'real git worktree should already exist on disk');
    const userKeepFile = path.join(expectedWtPath, 'user-keep.txt');
    fs.writeFileSync(userKeepFile, 'KEEP_MY_WORKTREE_FILE', 'utf8');

    // B1: Sending message to failed-worktree child must be rejected with 409 (never run in original dir!)
    await assert.rejects(
      () =>
        human1.sendMessage(childTaskId, {
          content: '@Codex 不应在原目录执行',
          targetRoleIds: ['role-codex'],
        }),
      /worktree_required_not_ready/,
    );
    assert.equal(executedTurns.length, 0, 'must never execute in original dir when required worktree failed');
  } finally {
    await daemon1.close();
    store1.close();
  }

  // 2. Restart Daemon on same DB -> child is STILL blocked from running in original dir!
  failOnWindows = false;
  let onConcurrentWtEnter: (() => void) | null = null;
  let concurrentWtGate: Promise<void> | null = null;
  const createWtHook2: typeof createTaskWorktree = async (opts) => {
    onConcurrentWtEnter?.();
    if (concurrentWtGate) await concurrentWtGate;
    return createTaskWorktree(opts);
  };

  const store2 = new QuestStore({ dbPath });
  const daemon2 = await startTestDaemonServer({
    store: store2,
    port: 0,
    worktreesRoot,
    runtimes: { codex: makeStubRuntime() },
    createWorktree: createWtHook2,
  });
  const human2 = new QuestClient({ baseUrl: `http://127.0.0.1:${daemon2.port}`, token: daemon2.token });

  try {
    // Still blocked after restart!
    await assert.rejects(
      () =>
        human2.sendMessage(childTaskId, {
          content: '@Codex 重启后仍不应在原目录执行',
          targetRoleIds: ['role-codex'],
        }),
      /worktree_required_not_ready/,
    );
    assert.equal(executedTurns.length, 0);

    // Semantic mismatch on same clientMsgId -> 409 idempotency_conflict (title, omitted projectId vs explicit null, model)
    await assert.rejects(
      () =>
        human2.spawnDownstreamTask(parentTaskId, {
          clientMsgId: 'idem-spawn-b123',
          title: '不同的标题',
          roleId: 'role-codex',
          createWorktree: true,
        }),
      /idempotency_conflict/,
    );
    await assert.rejects(
      () =>
        human2.spawnDownstreamTask(parentTaskId, {
          clientMsgId: 'idem-spawn-b123',
          projectId: null,
          title: '派生隔离任务',
          roleId: 'role-codex',
          createWorktree: true,
        }),
      /idempotency_conflict/,
    );
    await assert.rejects(
      () =>
        human2.spawnDownstreamTask(parentTaskId, {
          clientMsgId: 'idem-spawn-b123',
          title: '派生隔离任务',
          roleId: 'role-codex',
          model: 'gpt-5-changed',
          createWorktree: true,
        }),
      /idempotency_conflict/,
    );

    // Cross-route collision guard while spawn is persisted pending-retry (across restart):
    // sending a note to parent with the SAME clientMsgId must be rejected with 409 & zero side effects!
    const parentMsgsBefore = (await human2.getSnapshot()).messagesByTask[parentTaskId]?.length ?? 0;
    await assert.rejects(
      () =>
        human2.sendMessage(parentTaskId, {
          clientMsgId: 'idem-spawn-b123',
          content: '不应占用派生请求的 clientMsgId',
          targetRoleIds: [],
        }),
      /idempotency_conflict/,
    );
    assert.equal(
      (await human2.getSnapshot()).messagesByTask[parentTaskId]?.length ?? 0,
      parentMsgsBefore,
      'cross-route 409 must leave zero messages',
    );

    // Fix setup.sh condition and retry SAME clientMsgId -> reuses exact same task, link, session & preserves user-keep.txt!
    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(root, 'allow-setup'), 'ok\n', 'utf8');
    }
    const retried = await human2.spawnDownstreamTask(parentTaskId, {
      clientMsgId: 'idem-spawn-b123',
      title: '派生隔离任务',
      roleId: 'role-codex',
      createWorktree: true,
    });
    assert.equal(retried.task.id, childTaskId, 'retry must reuse the exact same child task ID');
    assert.equal(retried.link.id, originalLinkId, 'retry must reuse the exact same link ID');
    assert.ok(retried.task.worktree);
    assert.equal(retried.task.worktree.path, expectedWtPath);
    assert.equal(
      fs.readFileSync(path.join(expectedWtPath, 'user-keep.txt'), 'utf8'),
      'KEEP_MY_WORKTREE_FILE',
      'existing files inside registered worktree must never be deleted on retry',
    );

    const snapAfterRetry = await human2.getSnapshot();
    assert.equal(snapAfterRetry.tasks.length, 2, 'must still have exactly 1 parent + 1 child task');
    assert.equal(snapAfterRetry.links.length, 1, 'must still have exactly 1 link');
    assert.equal(
      store2.getTaskSessions(childTaskId).filter((s) => s.roleId === 'role-codex').length,
      1,
      'must still have exactly 1 codex session on child',
    );

    // After spawn completed, changing omitted projectId -> explicit projectId:null with same clientMsgId must still 409
    await assert.rejects(
      () =>
        human2.spawnDownstreamTask(parentTaskId, {
          clientMsgId: 'idem-spawn-b123',
          projectId: null,
          title: '派生隔离任务',
          roleId: 'role-codex',
          createWorktree: true,
        }),
      /idempotency_conflict/,
    );

    // Now execution is unlocked and runs strictly inside the Worktree!
    await human2.sendMessage(childTaskId, {
      content: '@Codex 重试成功后在 Worktree 执行',
      targetRoleIds: ['role-codex'],
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(executedTurns.length, 1);
    assert.equal(executedTurns[0].taskId, childTaskId);
    assert.equal(executedTurns[0].cwd, expectedWtPath);

    // 3. Concurrent duplicate spawn with SAME clientMsgId during slow worktree setup -> 1 task, 1 link, 1 session!
    const enteredC = createDeferred();
    const releaseC = createDeferred();
    onConcurrentWtEnter = () => enteredC.resolve();
    concurrentWtGate = releaseC.promise;

    const p1 = human2.spawnDownstreamTask(parentTaskId, {
      clientMsgId: 'idem-spawn-concurrent',
      title: '并发同请求派生',
      roleId: 'role-codex',
      createWorktree: true,
    });
    await enteredC.promise;
    // Cross-route collision guard while spawn is in-flight: sendMessage with same clientMsgId -> 409!
    await assert.rejects(
      () =>
        human2.sendMessage(parentTaskId, {
          clientMsgId: 'idem-spawn-concurrent',
          content: '进行中不应被备注占用',
          targetRoleIds: [],
        }),
      /idempotency_conflict/,
    );
    const p2 = human2.spawnDownstreamTask(parentTaskId, {
      clientMsgId: 'idem-spawn-concurrent',
      title: '并发同请求派生',
      roleId: 'role-codex',
      createWorktree: true,
    });
    releaseC.resolve();
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(res1.task.id, res2.task.id, 'concurrent duplicate spawn must return same task ID');
    assert.equal(res1.link.id, res2.link.id, 'concurrent duplicate spawn must return same link ID');

    const snapFinal = await human2.getSnapshot();
    assert.equal(snapFinal.tasks.length, 3, 'exactly 1 parent + 2 unique children (no duplicates)');
    assert.equal(snapFinal.links.length, 2, 'exactly 2 unique links (no duplicates)');
    assert.equal(
      store2.getTaskSessions(res1.task.id).filter((s) => s.roleId === 'role-codex').length,
      1,
      'exactly 1 session on concurrently spawned child',
    );
  } finally {
    await daemon2.close();
    store2.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M3.5.3 macOS CI fix: symlinked parent dir (like /var -> /private/var) allows registered worktree retry while rejecting symlink leaf & unmanaged conflicts', async () => {
  const root = makeTempDir('quest-m353-symlink-wt-');
  const realBase = path.join(root, 'private-var');
  const symlinkBase = path.join(root, 'var-link');
  fs.mkdirSync(realBase, { recursive: true });
  fs.symlinkSync(realBase, symlinkBase, process.platform === 'win32' ? 'junction' : 'dir');

  const worktreesRoot = path.join(symlinkBase, 'worktrees');
  const repoDir = path.join(symlinkBase, 'repo-sym');
  fs.mkdirSync(repoDir, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Quest Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Quest Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  };
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Symlink Parent Repo\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init symlink repo'], { cwd: repoDir, env: gitEnv, stdio: 'pipe' });

  let failFirstAttempt = true;
  const controlledCreateWt: typeof createTaskWorktree = async (opts) => {
    const res = await createTaskWorktree(opts);
    if (failFirstAttempt) {
      failFirstAttempt = false;
      throw new Error('simulated setup failure after git worktree add');
    }
    return res;
  };

  const store = new QuestStore({ dbPath: path.join(root, 'quest.db') });
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    worktreesRoot,
    createWorktree: controlledCreateWt,
  });
  const human = new QuestClient({ baseUrl: `http://127.0.0.1:${daemon.port}`, token: daemon.token });

  try {
    const proj = await human.bindProject({ rootPath: repoDir, name: 'Symlink Parent Project' });
    const parent = await human.createTask({
      projectId: proj.id,
      title: '符号链接父目录上游任务',
      description: '模拟 macOS /var -> /private/var',
      roleId: 'role-codex',
    });

    // 1. First attempt creates real git worktree under symlinkBase/worktrees/... then fails setup
    await assert.rejects(
      () =>
        human.spawnDownstreamTask(parent.id, {
          clientMsgId: 'idem-symlink-retry',
          title: '符号链接父目录重试子任务',
          roleId: 'role-codex',
          createWorktree: true,
        }),
      /422/,
    );

    const snapFail = await human.getSnapshot();
    const child = snapFail.tasks.find((t) => t.id !== parent.id)!;
    const childWtPath = path.join(worktreesRoot, path.basename(repoDir), child.id);
    assert.equal(fs.existsSync(childWtPath), true);
    fs.writeFileSync(path.join(childWtPath, 'preserve.txt'), 'KEEP_THROUGH_SYMLINK_PARENT', 'utf8');

    // 2. Retry same clientMsgId through symlinked parent -> MUST succeed (no false worktree_path_conflict) & preserve file!
    const retried = await human.spawnDownstreamTask(parent.id, {
      clientMsgId: 'idem-symlink-retry',
      title: '符号链接父目录重试子任务',
      roleId: 'role-codex',
      createWorktree: true,
    });
    assert.equal(retried.task.id, child.id);
    assert.ok(retried.task.worktree);
    assert.equal(canonicalRealPath(retried.task.worktree.repoPath), canonicalRealPath(repoDir));
    assert.equal(
      fs.readFileSync(path.join(childWtPath, 'preserve.txt'), 'utf8'),
      'KEEP_THROUGH_SYMLINK_PARENT',
    );

    // 3. Security guard: a symlink leaf at another task's wtPath pointing to the first task's registered worktree
    //    MUST be rejected with worktree_path_conflict (never reused as a valid worktree)!
    const taskSymLeaf = await human.createTask({
      projectId: proj.id,
      title: '符号链接目标冲突任务',
      description: '验证不误把符号链接当成可复用工作树',
      roleId: 'role-codex',
    });
    const fakeLeafWtPath = path.join(worktreesRoot, path.basename(repoDir), taskSymLeaf.id);
    fs.symlinkSync(childWtPath, fakeLeafWtPath, process.platform === 'win32' ? 'junction' : 'dir');

    await assert.rejects(
      () => human.createWorktree(taskSymLeaf.id),
      /worktree_path_conflict/,
    );
    assert.equal(fs.lstatSync(fakeLeafWtPath).isSymbolicLink(), true, 'symlink leaf must not be deleted');

    // 4. Unmanaged directory at wtPath MUST also be rejected with worktree_path_conflict preserving its files
    const taskUnmanaged = await human.createTask({
      projectId: proj.id,
      title: '非受管目录冲突任务',
      description: '验证非受管目录拦截',
      roleId: 'role-codex',
    });
    const unmanagedWtPath = path.join(worktreesRoot, path.basename(repoDir), taskUnmanaged.id);
    fs.mkdirSync(unmanagedWtPath, { recursive: true });
    fs.writeFileSync(path.join(unmanagedWtPath, 'external.txt'), 'DO_NOT_DELETE', 'utf8');

    await assert.rejects(
      () => human.createWorktree(taskUnmanaged.id),
      /worktree_path_conflict/,
    );
    assert.equal(fs.readFileSync(path.join(unmanagedWtPath, 'external.txt'), 'utf8'), 'DO_NOT_DELETE');
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
