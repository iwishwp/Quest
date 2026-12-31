import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { QuestClient } from '@quest/client';
import { QuestStore } from './store.js';
import { startTestDaemonServer } from './test-helpers.js';

function createGitRepo(dir: string, remoteUrl?: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Quest Synthetic',
    GIT_AUTHOR_EMAIL: 'synthetic@example.test',
    GIT_COMMITTER_NAME: 'Quest Synthetic',
    GIT_COMMITTER_EMAIL: 'synthetic@example.test',
  };
  execFileSync('git', ['init'], { cwd: dir, env, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, env, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env, stdio: 'ignore' });
  if (remoteUrl) {
    execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir, env, stdio: 'ignore' });
  }
}

async function startTestDaemon(
  t: test.TestContext,
  opts?: { dbPath?: string; githubHumanMergeDefaultReady?: boolean },
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-proj-merge-policy-'));
  const dbPath = opts?.dbPath ?? path.join(dir, 'quest.db');
  const store = new QuestStore({ dbPath });
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    credentialsPath: path.join(dir, 'synthetic-creds.json'),
    githubHumanMergeDefaultReady: opts?.githubHumanMergeDefaultReady,
  });
  const baseUrl = daemon.baseUrl;
  const client = new QuestClient({ baseUrl, token: daemon.token });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    client.disconnect();
    await daemon.close();
    store.close();
    if (!opts?.dbPath) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  t.after(close);
  return { dir, dbPath, store, daemon, baseUrl, client, close };
}

test('project GitHub merge policy supports explicit human or agent_profile selection and persists across restarts', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-proj-persist-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const dbPath = path.join(tmpDir, 'quest.db');
  const repoDir = path.join(tmpDir, 'demo-repo');
  createGitRepo(repoDir, 'https://github.com/acme/demo-repo.git');

  const first = await startTestDaemon(t, { dbPath });
  const profiles = await first.client.listProfiles();
  assert.ok(profiles.length >= 1);
  const gongshu = profiles[0]!;

  // Newly bound non-Quest GitHub repo has no implicit human escalation.
  const bound = await first.client.bindProject({ rootPath: repoDir, name: 'Demo Repo' });
  assert.equal(bound.githubMergePolicy, undefined);

  // Explicitly select human merge policy.
  const asHuman = await first.client.updateProjectMergePolicy(bound.id, {
    githubMergePolicy: { mode: 'human' },
  });
  assert.deepEqual(asHuman.githubMergePolicy, { mode: 'human' });

  // Switch explicitly to designated agent_profile merge policy.
  const asBot = await first.client.updateProjectMergePolicy(bound.id, {
    githubMergePolicy: { mode: 'agent_profile', executorProfileId: gongshu.id },
  });
  assert.deepEqual(asBot.githubMergePolicy, {
    mode: 'agent_profile',
    executorProfileId: gongshu.id,
  });

  // Invalid configurations are rejected.
  await assert.rejects(
    first.client.updateProjectMergePolicy(bound.id, {
      githubMergePolicy: { mode: 'human', executorProfileId: gongshu.id },
    }),
    /400/,
  );
  await assert.rejects(
    first.client.updateProjectMergePolicy(bound.id, {
      githubMergePolicy: { mode: 'agent_profile' },
    }),
    /400/,
  );
  await assert.rejects(
    first.client.updateProjectMergePolicy(bound.id, {
      githubMergePolicy: { mode: 'agent_profile', executorProfileId: 'missing-profile' },
    }),
    /400/,
  );

  // Restart daemon with same SQLite DB and verify persistence.
  await first.close();
  const secondStore = new QuestStore({ dbPath });
  const secondDaemon = await startTestDaemonServer({
    store: secondStore,
    port: 0,
    credentialsPath: path.join(tmpDir, 'synthetic-creds-2.json'),
  });
  const secondClient = new QuestClient({
    baseUrl: secondDaemon.baseUrl,
    token: secondDaemon.token,
  });
  t.after(async () => {
    secondClient.disconnect();
    await secondDaemon.close();
    secondStore.close();
  });
  const reloaded = await secondClient.getProject(bound.id);
  assert.deepEqual(reloaded.githubMergePolicy, {
    mode: 'agent_profile',
    executorProfileId: gongshu.id,
  });
});

test('Quest self-repo defaults to human merge only when ready, and legacy Quest projects never silently escalate', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-self-default-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const dbPath = path.join(tmpDir, 'quest.db');
  const questLegacyDir = path.join(tmpDir, 'quest-legacy');
  const questReadyDir = path.join(tmpDir, 'quest-ready');
  const otherGitHubDir = path.join(tmpDir, 'other-gh');
  const gitlabDir = path.join(tmpDir, 'gitlab-repo');
  createGitRepo(questLegacyDir, 'git@github.com:iwishwp/Quest.git');
  createGitRepo(questReadyDir, 'https://github.com/iwishwp/Quest.git');
  createGitRepo(otherGitHubDir, 'https://github.com/someone/other.git');
  createGitRepo(gitlabDir, 'https://gitlab.com/acme/group/repo.git');

  // 1. Not ready: binding Quest self-repo does NOT default to human.
  const unready = await startTestDaemon(t, { dbPath, githubHumanMergeDefaultReady: false });
  const legacyQuest = await unready.client.bindProject({ rootPath: questLegacyDir, name: 'Quest Legacy' });
  assert.equal(legacyQuest.githubMergePolicy, undefined);

  // Non-GitHub repo cannot be configured with GitHub merge policy.
  const gitlabProj = await unready.client.bindProject({ rootPath: gitlabDir, name: 'GitLab Repo' });
  await assert.rejects(
    unready.client.updateProjectMergePolicy(gitlabProj.id, {
      githubMergePolicy: { mode: 'human' },
    }),
    /400/,
  );

  await unready.close();

  // 2. Ready: existing legacy Quest project stays undefined (no silent privilege escalation!),
  //    while newly bound Quest self-repo defaults to human and non-Quest repo stays undefined.
  const readyStore = new QuestStore({ dbPath });
  const readyDaemon = await startTestDaemonServer({
    store: readyStore,
    port: 0,
    credentialsPath: path.join(tmpDir, 'synthetic-creds-ready.json'),
    githubHumanMergeDefaultReady: true,
  });
  const readyClient = new QuestClient({
    baseUrl: readyDaemon.baseUrl,
    token: readyDaemon.token,
  });
  t.after(async () => {
    readyClient.disconnect();
    await readyDaemon.close();
    readyStore.close();
  });

  const legacyReloaded = await readyClient.getProject(legacyQuest.id);
  assert.equal(legacyReloaded.githubMergePolicy, undefined);

  const newlyBoundQuest = await readyClient.bindProject({ rootPath: questReadyDir, name: 'Quest Ready' });
  assert.deepEqual(newlyBoundQuest.githubMergePolicy, { mode: 'human' });

  const otherProj = await readyClient.bindProject({ rootPath: otherGitHubDir, name: 'Other GH' });
  assert.equal(otherProj.githubMergePolicy, undefined);
});

test('agent grants cannot modify project GitHub merge policy', async (t) => {
  const { dir, client, baseUrl } = await startTestDaemon(t);
  const repoDir = path.join(dir, 'agent-test-repo');
  createGitRepo(repoDir, 'https://github.com/acme/agent-test-repo.git');
  const project = await client.bindProject({ rootPath: repoDir, name: 'Agent Test Repo' });

  // Creating a grant with project.update_merge_policy must fail (humanOnly).
  await assert.rejects(
    client.createAgentGrant({
      label: 'bad-grant',
      scopeKind: 'project',
      projectId: project.id,
      allowedOperations: ['project.update_merge_policy'],
    }),
    /400|403/,
  );

  // Even a valid agent grant for project.read cannot invoke project.update_merge_policy.
  const { token: agentToken } = await client.createAgentGrant({
    label: 'reader-grant',
    scopeKind: 'project',
    projectId: project.id,
    allowedOperations: ['project.read', 'project.rename'],
  });
  const res = await fetch(`${baseUrl}/api/operations/execute`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${agentToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      operationId: 'project.update_merge_policy',
      targetId: project.id,
      params: { githubMergePolicy: { mode: 'human' } },
    }),
  });
  assert.equal(res.status, 403);
  assert.equal((await client.getProject(project.id)).githubMergePolicy, undefined);
});

test('M1: project.clone pre-validates githubMergePolicy and human-only before running git clone (zero Git/FS side effects)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-clone-precheck-'));
  const store = new QuestStore({ dbPath: path.join(dir, 'quest.db') });
  let cloneCalls = 0;
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    credentialsPath: path.join(dir, 'synthetic-creds.json'),
    gitCloneRunner: async (_args) => {
      cloneCalls += 1;
      return { stdout: '', stderr: '' };
    },
  });
  const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
  t.after(async () => {
    client.disconnect();
    await daemon.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const targetInvalidProfile = path.join(dir, 'clone-invalid-profile');
  const targetNonGitHub = path.join(dir, 'clone-gitlab-with-gh-policy');
  const targetAgentDenied = path.join(dir, 'clone-agent-denied');

  // 1. Unknown executorProfileId fails before git clone; target path is untouched.
  await assert.rejects(
    client.cloneProject({
      remoteUrl: 'https://github.com/acme/demo.git',
      targetPath: targetInvalidProfile,
      githubMergePolicy: { mode: 'agent_profile', executorProfileId: 'missing-profile' },
    }),
    /400/,
  );
  assert.equal(cloneCalls, 0);
  assert.equal(fs.existsSync(targetInvalidProfile), false);

  // 2. Non-GitHub URL with githubMergePolicy fails before git clone; target path is untouched.
  await assert.rejects(
    client.cloneProject({
      remoteUrl: 'https://gitlab.com/acme/demo.git',
      targetPath: targetNonGitHub,
      githubMergePolicy: { mode: 'human' },
    }),
    /400/,
  );
  assert.equal(cloneCalls, 0);
  assert.equal(fs.existsSync(targetNonGitHub), false);

  // 3. Agent calling project.clone with githubMergePolicy (even after approval ticket) fails with 403 BEFORE git clone!
  const { token: agentToken } = await client.createAgentGrant({
    label: 'clone-agent',
    scopeKind: 'quest',
    allowedOperations: ['project.clone'],
  });
  const firstRes = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${agentToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      operationId: 'project.clone',
      idempotencyKey: 'agent-clone-policy-1',
      params: {
        remoteUrl: 'https://github.com/acme/demo.git',
        targetPath: targetAgentDenied,
        githubMergePolicy: { mode: 'human' },
      },
    }),
  });
  assert.equal(firstRes.status, 202);
  const ticketPayload = (await firstRes.json()) as { approval?: { id: string } };
  const approvalId = ticketPayload.approval?.id;
  assert.ok(approvalId);
  await client.resolveOperationApproval(approvalId, { approved: true });

  const resumeRes = await fetch(`${daemon.baseUrl}/api/operations/execute`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${agentToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      operationId: 'project.clone',
      idempotencyKey: 'agent-clone-policy-1',
      approvalId,
      params: {
        remoteUrl: 'https://github.com/acme/demo.git',
        targetPath: targetAgentDenied,
        githubMergePolicy: { mode: 'human' },
      },
    }),
  });
  assert.equal(resumeRes.status, 403);
  assert.equal(cloneCalls, 0);
  assert.equal(fs.existsSync(targetAgentDenied), false);
});
