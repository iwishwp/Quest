import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QuestClient } from '@quest/client';

async function waitUntil(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await delay(15);
  }
  assert.fail(`Timed out waiting for ${label}`);
}
import {
  buildGitIdentityEnvOverrides,
  resolveTaskGitCommitIdentity,
  type TrustedBotCommitIdentity,
  type TrustedBotIdentitySource,
  type TrustedGitHubBotBindingRef,
} from './commit-identity.js';
import type { AgentRuntime, AgentRuntimeStartOptions } from './types.js';
import { QuestStore } from '../store.js';
import { startTestDaemonServer } from '../test-helpers.js';

const GONGSHU_IDENTITY: TrustedBotCommitIdentity = {
  name: 'quest-gongshu[bot]',
  email: '80101+quest-gongshu[bot]@users.noreply.github.com',
  botId: 80101,
  botNodeId: 'BOT_gongshu_01',
  botLogin: 'quest-gongshu[bot]',
};

const ACTIVE_BINDING: TrustedGitHubBotBindingRef = {
  profileId: 'role-agy-coder',
  role: 'executor',
  status: 'active',
  bindingId: 'ghapp_bind_01',
  version: 2,
  repositories: ['iwishwp/Quest'],
  commitIdentity: GONGSHU_IDENTITY,
};

function initTempGitRepo(dir: string, remoteUrl?: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Personal Owner',
    GIT_AUTHOR_EMAIL: 'owner@example.test',
    GIT_COMMITTER_NAME: 'Personal Owner',
    GIT_COMMITTER_EMAIL: 'owner@example.test',
  };
  execFileSync('git', ['init', '-q'], { cwd: dir, env });
  // Set local user.name/email to simulate personal git config that MUST NOT be fallen back to.
  execFileSync('git', ['config', 'user.name', 'Personal Owner'], { cwd: dir, env });
  execFileSync('git', ['config', 'user.email', 'owner@example.test'], { cwd: dir, env });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, env });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env });
  if (remoteUrl) {
    execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir, env });
  }
}

test('resolveTaskGitCommitIdentity aligns with B-line getBindingRefForProfile & getCommitIdentityForProfile', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-git-ident-'));
  try {
    initTempGitRepo(tmpDir, 'https://github.com/iwishwp/Quest.git');

    const source: TrustedBotIdentitySource = {
      getBindingRefForProfile: (id) => (id === 'role-agy-coder' ? ACTIVE_BINDING : undefined),
      getCommitIdentityForProfile: (id) => (id === 'role-agy-coder' ? GONGSHU_IDENTITY : undefined),
    };

    const resolved = resolveTaskGitCommitIdentity({
      profileId: 'role-agy-coder',
      project: { isGitRepo: true, remoteUrl: 'git@github.com:iwishwp/Quest.git' },
      trustedBotIdentitySource: source,
    });
    assert.equal(resolved.mode, 'trusted_bot');
    assert.deepEqual(resolved.env, {
      GIT_AUTHOR_NAME: GONGSHU_IDENTITY.name,
      GIT_AUTHOR_EMAIL: GONGSHU_IDENTITY.email,
      GIT_COMMITTER_NAME: GONGSHU_IDENTITY.name,
      GIT_COMMITTER_EMAIL: GONGSHU_IDENTITY.email,
    });

    // Verify task-scoped env overrides git author without modifying repo/global git config.
    const authorIdent = execFileSync('git', ['var', 'GIT_AUTHOR_IDENT'], {
      cwd: tmpDir,
      env: { ...process.env, ...resolved.env },
      encoding: 'utf8',
    });
    assert.match(authorIdent, /^quest-gongshu\[bot\] <80101\+quest-gongshu\[bot\]@users\.noreply\.github\.com>/);
    const repoUserName = execFileSync('git', ['config', '--local', 'user.name'], {
      cwd: tmpDir,
      encoding: 'utf8',
    }).trim();
    assert.equal(repoUserName, 'Personal Owner');

    // Also supports getCommitIdentityForProfile-only trusted host seam.
    const directOnly = resolveTaskGitCommitIdentity({
      profileId: 'role-agy-coder',
      project: { isGitRepo: true, remoteUrl: 'https://github.com/iwishwp/Quest.git' },
      trustedBotIdentitySource: {
        getCommitIdentityForProfile: (id) => (id === 'role-agy-coder' ? GONGSHU_IDENTITY : undefined),
      },
    });
    assert.equal(directOnly.mode, 'trusted_bot');
    assert.equal(directOnly.env.GIT_AUTHOR_EMAIL, GONGSHU_IDENTITY.email);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('missing, inactive, unauthorized-repo, or mismatched bindings fail closed and never fall back to personal identity', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-git-ident-block-'));
  try {
    initTempGitRepo(tmpDir, 'https://github.com/iwishwp/Quest.git');
    const project = { isGitRepo: true, remoteUrl: 'https://github.com/iwishwp/Quest.git' };

    const cases: Array<{ name: string; source: TrustedBotIdentitySource }> = [
      {
        name: 'missing binding',
        source: { getBindingRefForProfile: () => undefined },
      },
      {
        name: 'disabled binding',
        source: { getBindingRefForProfile: () => ({ ...ACTIVE_BINDING, status: 'disabled' }) },
      },
      {
        name: 'wrong profileId',
        source: { getBindingRefForProfile: () => ({ ...ACTIVE_BINDING, profileId: 'other-profile' }) },
      },
      {
        name: 'unauthorized repository',
        source: { getBindingRefForProfile: () => ({ ...ACTIVE_BINDING, repositories: ['other/repo'] }) },
      },
      {
        name: 'cross-check mismatch between bindingRef and commitIdentity',
        source: {
          getBindingRefForProfile: () => ACTIVE_BINDING,
          getCommitIdentityForProfile: () => ({ ...GONGSHU_IDENTITY, email: 'tampered@example.test' }),
        },
      },
    ];

    for (const c of cases) {
      const res = resolveTaskGitCommitIdentity({
        profileId: 'role-agy-coder',
        project,
        trustedBotIdentitySource: c.source,
      });
      assert.equal(res.mode, 'blocked_no_fallback', c.name);
      assert.deepEqual(res.env, {
        GIT_AUTHOR_NAME: '',
        GIT_AUTHOR_EMAIL: '',
        GIT_COMMITTER_NAME: '',
        GIT_COMMITTER_EMAIL: '',
      });

      // Legacy role.providerBot MUST NOT override a fail-closed trusted binding result.
      const overrides = buildGitIdentityEnvOverrides(
        {
          providerBot: {
            providerId: 'gitlab',
            displayName: 'Legacy Bot',
            gitName: 'Legacy Bot',
            gitEmail: 'legacy@noreply.local',
          },
        },
        res.env,
        { allowLegacyProviderBot: true },
      );
      assert.deepEqual(overrides, res.env);

      // Git MUST reject committing under personal ~/.gitconfig or local repo user.name/email!
      assert.throws(() => {
        execFileSync('git', ['var', 'GIT_AUTHOR_IDENT'], {
          cwd: tmpDir,
          env: { ...process.env, ...overrides },
          stdio: 'pipe',
        });
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('daemon wires trustedBotIdentitySource into runtime.start for GitHub projects only from trusted host', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-daemon-git-ident-'));
  const repoDir = path.join(dir, 'Quest');
  initTempGitRepo(repoDir, 'https://github.com/iwishwp/Quest.git');
  const store = new QuestStore({ dbPath: path.join(dir, 'quest.db') });

  const capturedStarts: Array<{ roleId: string; options?: AgentRuntimeStartOptions }> = [];
  const makeStubRuntime = (kind: AgentRuntime['kind']): AgentRuntime => ({
    kind,
    async start(_task, role, callbacks, _threadId, _modelConfig, _channelTools, options) {
      capturedStarts.push({ roleId: role.id, options });
      callbacks.onStatus('idle', 'stub ready');
      return {
        async sendTurn() {
          return 'turn-1';
        },
        stop() {},
      };
    },
  });

  let activeProfileId = '';
  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    credentialsPath: path.join(dir, 'synthetic-creds.json'),
    runtimes: { codex: makeStubRuntime('codex'), acp: makeStubRuntime('acp') },
    trustedBotIdentitySource: {
      getBindingRefForProfile: (profileId) =>
        profileId === activeProfileId
          ? { ...ACTIVE_BINDING, profileId }
          : undefined,
      getCommitIdentityForProfile: (profileId) =>
        profileId === activeProfileId ? GONGSHU_IDENTITY : undefined,
    },
  });
  const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
  t.after(async () => {
    client.disconnect();
    await daemon.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const project = await client.bindProject({ rootPath: repoDir, name: 'Quest' });
  const codexProfile = await client.createProfile({ name: '公输', runtimeKind: 'codex' });
  const unboundProfile = await client.createProfile({ name: '未绑定成员', runtimeKind: 'acp' });
  activeProfileId = codexProfile.id;

  const task = await client.createTask({
    projectId: project.id,
    title: 'Verify task-level Bot commit identity',
    description: 'Ensure runtime receives trusted Bot commit identity',
    members: [{ roleId: codexProfile.id }, { roleId: unboundProfile.id }],
  });

  await client.sendMessage(task.id, {
    content: `@${codexProfile.name} check commit identity`,
    targetRoleIds: [codexProfile.id],
  });
  await waitUntil(() => capturedStarts.some((c) => c.roleId === codexProfile.id), 'codex start');
  await client.sendMessage(task.id, {
    content: `@${unboundProfile.name} check blocked fallback`,
    targetRoleIds: [unboundProfile.id],
  });
  await waitUntil(() => capturedStarts.some((c) => c.roleId === unboundProfile.id), 'acp start');

  const boundCall = capturedStarts.find((c) => c.roleId === codexProfile.id);
  assert.ok(boundCall);
  assert.deepEqual(boundCall.options?.gitCommitIdentityEnv, {
    GIT_AUTHOR_NAME: GONGSHU_IDENTITY.name,
    GIT_AUTHOR_EMAIL: GONGSHU_IDENTITY.email,
    GIT_COMMITTER_NAME: GONGSHU_IDENTITY.name,
    GIT_COMMITTER_EMAIL: GONGSHU_IDENTITY.email,
  });

  const unboundCall = capturedStarts.find((c) => c.roleId === unboundProfile.id);
  assert.ok(unboundCall);
  assert.deepEqual(unboundCall.options?.gitCommitIdentityEnv, {
    GIT_AUTHOR_NAME: '',
    GIT_AUTHOR_EMAIL: '',
    GIT_COMMITTER_NAME: '',
    GIT_COMMITTER_EMAIL: '',
  });
});

test('liveHandle re-verifies binding on reuse: reuses when unchanged, rebuilds on unbind/rebind, and blocks reassigned project cwd mismatch', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-daemon-git-ident-reuse-'));
  const repoADir = path.join(dir, 'RepoA');
  const repoBDir = path.join(dir, 'RepoB');
  initTempGitRepo(repoADir, 'https://github.com/iwishwp/RepoA.git');
  initTempGitRepo(repoBDir, 'https://github.com/iwishwp/RepoB.git');
  const store = new QuestStore({ dbPath: path.join(dir, 'quest.db') });

  const turnRecords: Array<{
    roleId: string;
    authorName?: string;
    authorEmail?: string;
    resumedThreadId?: string;
  }> = [];
  let startCount = 0;
  let stopCount = 0;

  const stubCodex: AgentRuntime = {
    kind: 'codex',
    async start(_task, role, callbacks, threadId, _modelConfig, _channelTools, options) {
      startCount += 1;
      const capturedEnv = options?.gitCommitIdentityEnv;
      const extId = threadId ?? `ext-session-${startCount}`;
      callbacks.onExternalSessionId(extId);
      callbacks.onStatus('idle', 'stub ready');
      return {
        isAlive: () => true,
        async sendTurn() {
          turnRecords.push({
            roleId: role.id,
            authorName: capturedEnv?.GIT_AUTHOR_NAME,
            authorEmail: capturedEnv?.GIT_AUTHOR_EMAIL,
            resumedThreadId: threadId,
          });
          return `turn-${turnRecords.length}`;
        },
        stop() {
          stopCount += 1;
        },
      };
    },
  };

  let currentBinding: TrustedGitHubBotBindingRef | undefined;
  let currentIdentity: TrustedBotCommitIdentity | undefined;

  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    credentialsPath: path.join(dir, 'synthetic-creds.json'),
    runtimes: { codex: stubCodex },
    trustedBotIdentitySource: {
      getBindingRefForProfile: (profileId) =>
        currentBinding && currentBinding.profileId === profileId ? currentBinding : undefined,
      getCommitIdentityForProfile: (profileId) =>
        currentBinding && currentBinding.profileId === profileId ? currentIdentity : undefined,
    },
  });
  const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
  t.after(async () => {
    client.disconnect();
    await daemon.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const projectA = await client.bindProject({ rootPath: repoADir, name: 'RepoA' });
  const projectB = await client.bindProject({ rootPath: repoBDir, name: 'RepoB' });
  const gongshu = await client.createProfile({ name: '公输', runtimeKind: 'codex' });

  const bindingA: TrustedGitHubBotBindingRef = {
    ...ACTIVE_BINDING,
    profileId: gongshu.id,
    repositories: ['iwishwp/RepoA'],
  };
  currentBinding = bindingA;
  currentIdentity = GONGSHU_IDENTITY;

  const task = await client.createTask({
    projectId: projectA.id,
    title: 'Reuse and live re-verification task',
    description: 'Verify liveHandle reuse, unbind, rebind, and actual cwd repo mismatch',
    members: [{ roleId: gongshu.id }],
  });

  // Turn 1: initial start with RepoA binding.
  await client.sendMessage(task.id, {
    content: `@${gongshu.name} turn 1`,
    targetRoleIds: [gongshu.id],
  });
  await waitUntil(() => turnRecords.length === 1, 'turn 1');
  assert.equal(startCount, 1);
  assert.equal(turnRecords.at(-1)?.authorName, GONGSHU_IDENTITY.name);

  // Turn 2: binding unchanged -> reuses liveHandle (no extra start or stop!).
  await client.sendMessage(task.id, {
    content: `@${gongshu.name} turn 2 unchanged`,
    targetRoleIds: [gongshu.id],
  });
  await waitUntil(() => turnRecords.length === 2, 'turn 2');
  assert.equal(startCount, 1);
  assert.equal(stopCount, 0);
  assert.equal(turnRecords.at(-1)?.authorName, GONGSHU_IDENTITY.name);

  // Turn 3: unbind mid-task -> MUST NOT reuse old handle; stops old process & starts fail-closed with empty author env while resuming session.
  currentBinding = undefined;
  currentIdentity = undefined;
  await client.sendMessage(task.id, {
    content: `@${gongshu.name} turn 3 unbound`,
    targetRoleIds: [gongshu.id],
  });
  await waitUntil(() => turnRecords.length === 3, 'turn 3');
  assert.equal(startCount, 2);
  assert.equal(stopCount, 1);
  assert.equal(turnRecords.at(-1)?.authorName, '');
  assert.equal(turnRecords.at(-1)?.authorEmail, '');
  assert.equal(turnRecords.at(-1)?.resumedThreadId, 'ext-session-1');

  // Turn 4: rebind with rotated version & new Bot identity -> stops fail-closed process & starts with new Bot identity.
  const rotatedIdentity: TrustedBotCommitIdentity = {
    name: 'quest-gongshu-v2[bot]',
    email: '80102+quest-gongshu-v2[bot]@users.noreply.github.com',
    botId: 80102,
    botNodeId: 'BOT_gongshu_02',
    botLogin: 'quest-gongshu-v2[bot]',
  };
  currentBinding = {
    ...bindingA,
    bindingId: 'ghapp_bind_02',
    version: 3,
    commitIdentity: rotatedIdentity,
  };
  currentIdentity = rotatedIdentity;
  await client.sendMessage(task.id, {
    content: `@${gongshu.name} turn 4 rebound`,
    targetRoleIds: [gongshu.id],
  });
  await waitUntil(() => turnRecords.length === 4, 'turn 4');
  assert.equal(startCount, 3);
  assert.equal(stopCount, 2);
  assert.equal(turnRecords.at(-1)?.authorName, rotatedIdentity.name);
  assert.equal(turnRecords.at(-1)?.authorEmail, rotatedIdentity.email);

  // Turn 5: reassign task to Project B (task.cwd stays in RepoA!) and authorize Bot ONLY for RepoB ->
  // MUST NOT apply Project B's Bot identity to RepoA's actual directory; fails closed!
  await client.assignTaskProject(task.id, { projectId: projectB.id });
  currentBinding = {
    ...bindingA,
    bindingId: 'ghapp_bind_repoB',
    version: 4,
    repositories: ['iwishwp/RepoB'],
    commitIdentity: rotatedIdentity,
  };
  currentIdentity = rotatedIdentity;
  await client.sendMessage(task.id, {
    content: `@${gongshu.name} turn 5 reassigned project mismatch`,
    targetRoleIds: [gongshu.id],
  });
  await waitUntil(() => turnRecords.length === 5, 'turn 5');
  assert.equal(startCount, 4);
  assert.equal(stopCount, 3);
  assert.equal(turnRecords.at(-1)?.authorName, '');
  assert.equal(turnRecords.at(-1)?.authorEmail, '');
});
