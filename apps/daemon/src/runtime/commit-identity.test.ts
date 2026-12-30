import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { QuestClient } from '@quest/client';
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
  await client.sendMessage(task.id, {
    content: `@${unboundProfile.name} check blocked fallback`,
    targetRoleIds: [unboundProfile.id],
  });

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
