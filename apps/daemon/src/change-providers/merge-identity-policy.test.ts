import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QuestClient } from '@quest/client';
import type { ChangeApproval } from '@quest/protocol';
import { createChangeAccess } from './access.js';
import { QUEST_PULL_QUERY } from './github.js';
import {
  containsSecretMaterial,
  FileGrantJournal,
  type BrokerAuditEvent,
  type IsolationGuard,
} from '../credential-broker/core/index.js';
import {
  createTrustedPemImportFromBytes,
  GitHubAppsCredentialService,
  type GitHubHttpClient as AppsHttpClient,
  type GitHubHttpRequest as AppsHttpRequest,
} from '../credential-broker/github-apps/index.js';
import {
  createGitHubUserCredentialService,
  createPlatformIsolationGuard,
  type GitHubHttpRequest as UserHttpRequest,
  type GitHubHttpTransport,
} from '../credential-broker/github-user/index.js';
import {
  createGitHubAppsBrokerAdapter,
  createGitHubIntegratedBroker,
} from '../credential-broker/integration/index.js';
import { QuestStore } from '../store.js';
import { startTestDaemonServer } from '../test-helpers.js';

const BASE_SHA = '1'.repeat(40);
const HEAD_SHA = '2'.repeat(40);
const NEW_HEAD_SHA = '3'.repeat(40);
const MERGE_SHA = '4'.repeat(40);
const REPO = 'iwishwp/Quest';
const REPO_NUMERIC_ID = 2026;
const REPO_NODE_ID = 'R_kgDOQuestMergePol1';
const HUMAN_ID = 'U_kgDOOwnerUser1';
const HUMAN_LOGIN = 'quest-owner';
const USER_TOKEN = 'ghu_synthetic_owner_token_00000000001';

const GONGSHU_APP = {
  appId: 91101,
  appNodeId: 'APP_gongshu_mp',
  clientId: 'Iv1.gongshuMp',
  slug: 'quest-gongshu',
  name: 'Quest Gongshu',
  botId: 81101,
  botNodeId: 'BOT_gongshu_mp',
  botLogin: 'quest-gongshu[bot]',
  installationId: 71101,
  token: 'ghs_synthetic_gongshu_inst_token_0001',
};

const GONGSHU_PEM = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

interface SyntheticGitHubState {
  headSha: string;
  baseSha: string;
  baseRef: string;
  title: string;
  checks: 'SUCCESS' | 'PENDING' | 'FAILURE';
  approved: boolean;
  mergeable: boolean;
  merged: boolean;
  mergedByLogin?: string;
  mergedById?: string;
  reviewWrites: Array<{ actor: string; commitId: string }>;
  mergeWrites: Array<{ actor: string; sha: string; method: string }>;
}

function createSyntheticRepo(dir: string, remoteUrl: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Quest Synthetic',
    GIT_AUTHOR_EMAIL: 'synthetic@example.test',
    GIT_COMMITTER_NAME: 'Quest Synthetic',
    GIT_COMMITTER_EMAIL: 'synthetic@example.test',
  };
  execFileSync('git', ['init'], { cwd: dir, env, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# synthetic\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, env, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir, env, stdio: 'ignore' });
}

async function until(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await delay(15);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

async function setupRealStack(
  t: test.TestContext,
  opts?: {
    withBotBinding?: boolean;
    initialProjectPolicy?: 'human' | 'agent_profile' | 'legacy_none';
    checks?: 'SUCCESS' | 'PENDING' | 'FAILURE';
    approved?: boolean;
  },
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-merge-identity-e2e-'));
  const repoDir = path.join(dir, 'Quest');
  createSyntheticRepo(repoDir, `https://github.com/${REPO}.git`);
  const dbPath = path.join(dir, 'quest.db');
  const journalPath = path.join(dir, 'grant-journal.json');
  const store = new QuestStore({ dbPath });
  const audits: BrokerAuditEvent[] = [];

  const ghState: SyntheticGitHubState = {
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    baseRef: 'main',
    title: 'Implement project merge identity policy',
    checks: opts?.checks ?? 'SUCCESS',
    approved: opts?.approved ?? false,
    mergeable: true,
    merged: false,
    reviewWrites: [],
    mergeWrites: [],
  };

  let reviewPassed = true;
  let isolationAllowed = true;
  let currentSessionId = '';
  let nowMs = 1_700_000_000_000;
  const initiatorId = 'human-initiator-1';

  const userHttpTransport: GitHubHttpTransport = async (req: UserHttpRequest) => {
    const auth = req.headers.Authorization;
    if (req.url === 'https://github.com/login/device/code' && req.method === 'POST') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          device_code: 'dev-code-1',
          user_code: 'ABCD-1234',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        }),
      };
    }
    if (req.url === 'https://github.com/login/oauth/access_token' && req.method === 'POST') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          access_token: USER_TOKEN,
          token_type: 'bearer',
          scope: '',
        }),
      };
    }
    if (auth !== `Bearer ${USER_TOKEN}`) {
      return { status: 401, redirected: false, json: async () => ({ message: 'bad token' }) };
    }
    if (req.url === 'https://api.github.com/user' && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({ node_id: HUMAN_ID, login: HUMAN_LOGIN, type: 'User' }),
      };
    }
    if (req.url === `https://api.github.com/repos/${REPO}` && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: REPO_NUMERIC_ID,
          node_id: REPO_NODE_ID,
          full_name: REPO,
          archived: false,
          disabled: false,
          permissions: { admin: true, maintain: true, push: true, triage: true, pull: true },
        }),
      };
    }
    if (req.url === 'https://api.github.com/graphql' && req.method === 'POST') {
      const parsed = JSON.parse(req.body ?? '{}') as { query?: string; variables?: Record<string, unknown> };
      assert.equal(parsed.query, QUEST_PULL_QUERY);
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          data: {
            repository: {
              id: REPO_NODE_ID,
              nameWithOwner: REPO,
              pullRequest: {
                number: 42,
                title: ghState.title,
                state: ghState.merged ? 'MERGED' : 'OPEN',
                isDraft: false,
                baseRefName: ghState.baseRef,
                baseRef: { target: { oid: ghState.baseSha } },
                headRefOid: ghState.headSha,
                author: { id: GONGSHU_APP.botNodeId },
                mergedAt: ghState.merged ? '2026-12-30T08:00:00Z' : null,
                mergedBy: ghState.merged
                  ? { login: ghState.mergedByLogin, id: ghState.mergedById }
                  : null,
                mergeCommit: ghState.merged ? { oid: MERGE_SHA } : null,
                mergeable: ghState.mergeable ? 'MERGEABLE' : 'CONFLICTING',
                mergeStateStatus: ghState.mergeable ? 'CLEAN' : 'BLOCKED',
                reviewDecision: ghState.approved ? 'APPROVED' : 'REVIEW_REQUIRED',
                latestOpinionatedReviews: {
                  pageInfo: { hasNextPage: false },
                  nodes: ghState.approved
                    ? [{
                        state: 'APPROVED',
                        author: { __typename: 'User', login: HUMAN_LOGIN, id: HUMAN_ID },
                        commit: { oid: ghState.headSha },
                      }]
                    : [],
                },
                commits: {
                  nodes: [{ commit: { oid: ghState.headSha, statusCheckRollup: { state: ghState.checks } } }],
                },
              },
            },
          },
        }),
      };
    }
    if (req.url === `https://api.github.com/repos/${REPO}/pulls/42/reviews` && req.method === 'POST') {
      const body = JSON.parse(req.body ?? '{}') as { event?: string; commit_id?: string };
      assert.equal(body.event, 'APPROVE');
      ghState.approved = true;
      ghState.reviewWrites.push({ actor: HUMAN_LOGIN, commitId: String(body.commit_id) });
      return { status: 200, redirected: false, json: async () => ({ id: 1, state: 'APPROVED' }) };
    }
    if (req.url === `https://api.github.com/repos/${REPO}/pulls/42/merge` && req.method === 'PUT') {
      const body = JSON.parse(req.body ?? '{}') as { sha?: string; merge_method?: string };
      ghState.merged = true;
      ghState.mergedByLogin = HUMAN_LOGIN;
      ghState.mergedById = HUMAN_ID;
      ghState.mergeWrites.push({
        actor: HUMAN_LOGIN,
        sha: String(body.sha),
        method: String(body.merge_method),
      });
      return { status: 200, redirected: false, json: async () => ({ merged: true, sha: MERGE_SHA }) };
    }
    return { status: 404, redirected: false, json: async () => ({ message: 'not found' }) };
  };

  const userIsolationGuard = createPlatformIsolationGuard({
    platform: 'linux',
    verified: true,
    mechanism: 'os-isolated-service',
  });
  let sessionActive = true;
  const githubUserService = createGitHubUserCredentialService({
    appClientId: 'Iv1.questHumanApp',
    isolationGuard: {
      evaluate: () =>
        isolationAllowed
          ? userIsolationGuard.evaluate()
          : { platform: 'linux', mechanism: 'none', verified: false, reason: 'revoked' },
    },
    sessionVerifier: {
      verifyHumanSession: (sid, iid) =>
        sessionActive && sid === currentSessionId && iid === initiatorId
          ? { sessionId: sid, initiatorId: iid, principalType: 'human', authenticatedAt: Date.now() }
          : undefined,
    },
    promptChannel: { open: () => undefined, update: () => undefined },
    httpTransport: userHttpTransport,
    clock: () => nowMs,
  });

  // Track C (Gongshu Bot App) service — optional!
  const appsHttp: AppsHttpClient = async (req: AppsHttpRequest) => {
    if (req.url === 'https://api.github.com/app' && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: GONGSHU_APP.appId,
          node_id: GONGSHU_APP.appNodeId,
          client_id: GONGSHU_APP.clientId,
          slug: GONGSHU_APP.slug,
          name: GONGSHU_APP.name,
          owner: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' },
          permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
        }),
      };
    }
    if (req.url === `https://api.github.com/users/${GONGSHU_APP.slug}%5Bbot%5D` && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: GONGSHU_APP.botId,
          node_id: GONGSHU_APP.botNodeId,
          login: GONGSHU_APP.botLogin,
          type: 'Bot',
        }),
      };
    }
    if (req.url === `https://api.github.com/repos/${REPO}/installation` && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: GONGSHU_APP.installationId,
          app_id: GONGSHU_APP.appId,
          target_type: 'User',
          account: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' },
          repository_selection: 'selected',
          permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
        }),
      };
    }
    if (req.url === `https://api.github.com/app/installations/${GONGSHU_APP.installationId}` && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: GONGSHU_APP.installationId,
          app_id: GONGSHU_APP.appId,
          app_slug: GONGSHU_APP.slug,
          target_type: 'User',
          account: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' },
          repository_selection: 'selected',
          permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
        }),
      };
    }
    if (req.url === `https://api.github.com/installation/repositories` && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          total_count: 1,
          repositories: [{
            id: REPO_NUMERIC_ID,
            node_id: REPO_NODE_ID,
            full_name: REPO,
            private: false,
            owner: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' },
          }],
        }),
      };
    }
    if (req.url === `https://api.github.com/app/installations/${GONGSHU_APP.installationId}/access_tokens` && req.method === 'POST') {
      return {
        status: 201,
        redirected: false,
        json: async () => ({
          token: GONGSHU_APP.token,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          repository_selection: 'selected',
          permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
          repositories: [{
            id: REPO_NUMERIC_ID,
            node_id: REPO_NODE_ID,
            full_name: REPO,
            private: false,
            owner: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' },
          }],
        }),
      };
    }
    if (req.url === `https://api.github.com/repos/${REPO}/pulls/42/merge` && req.method === 'PUT') {
      assert.equal(req.headers.Authorization, `Bearer ${GONGSHU_APP.token}`);
      const body = JSON.parse(req.body ?? '{}') as { sha?: string; merge_method?: string };
      ghState.merged = true;
      ghState.mergedByLogin = GONGSHU_APP.botLogin;
      ghState.mergedById = GONGSHU_APP.botNodeId;
      ghState.mergeWrites.push({
        actor: GONGSHU_APP.botLogin,
        sha: String(body.sha),
        method: String(body.merge_method),
      });
      return { status: 200, redirected: false, json: async () => ({ merged: true, sha: MERGE_SHA }) };
    }
    return { status: 404, redirected: false, json: async () => ({ message: 'not found' }) };
  };

  const brokerIsolationGuard: IsolationGuard = {
    verify: () =>
      isolationAllowed
        ? { allowed: true, platform: 'linux', mode: 'os-isolated', highRiskVerified: true }
        : { allowed: false, code: 'missing_os_isolation', reason: 'disabled', remediation: 'enable isolation' },
  };

  const appsService = new GitHubAppsCredentialService({
    isolation: {
      platform: 'linux',
      mechanism: 'separate-os-user',
      verified: true,
    },
    http: appsHttp,
  });

  const grantJournal = new FileGrantJournal(journalPath, 'epoch-merge-policy-1');
  let gongshuBindingId: string | undefined;

  // Dynamic live task lookup reading directly from QuestStore!
  const integrated = createGitHubIntegratedBroker({
    githubUserService,
    resolveHumanInitiatorId: (sid) => (sid === currentSessionId ? initiatorId : undefined),
    isolationGuard: brokerIsolationGuard,
    callerVerifier: {
      verifyCaller: ({ sessionId, operation, executorProfileId }) => {
        if (operation === 'approve') {
          return {
            source: 'trusted-host-channel',
            actorKind: 'human',
            sessionId,
            humanId: HUMAN_ID,
            humanInteractionVerified: true,
            verifiedAtMs: Date.now(),
          };
        }
        return {
          source: 'trusted-host-channel',
          actorKind: 'daemon-executor',
          sessionId,
          executorProfileId,
          verifiedAtMs: Date.now(),
        };
      },
    },
    sessionProvider: {
      getSession: (sid) =>
        sessionActive && sid === currentSessionId
          ? { sessionId: sid, humanId: HUMAN_ID, humanLogin: HUMAN_LOGIN, active: true }
          : undefined,
    },
    taskProvider: {
      getTask: (projectId, taskId) => {
        const task = store.getTask(taskId);
        const project = store.getProject(projectId);
        if (!task || !project || task.projectId !== projectId) return undefined;
        const stored = store.listChanges().find((r) => r.change.taskId === taskId);
        const mergeIdentityMode = project.githubMergePolicy?.mode ?? 'agent_profile';
        const explicitHumanMergeAuthorized =
          stored !== undefined
          && (stored.intent === 'submitted' || stored.intent === 'confirmed' || stored.intent === 'merge_sent');
        return {
          projectId,
          taskId,
          provider: 'github',
          repository: REPO,
          repositoryId: REPO_NODE_ID,
          pinnedExecutorProfileId: stored?.change.executorProfileId ?? task.memberProfiles?.[0]?.id ?? '',
          mergeIdentityMode,
          mergePolicyRevision: project.githubMergePolicyRevision ?? 0,
          active: true,
          humanDecisionApprovedHeadSha: stored?.change.headSha,
          humanMergeAuthorizedHeadSha: explicitHumanMergeAuthorized ? stored?.change.headSha : undefined,
          humanDecisionRevoked: stored?.change.status === 'blocked',
        };
      },
    },
    reviewVerifier: {
      verifyIndependentReview: async (version) =>
        reviewPassed
          ? {
              ...version,
              independentReview: 'passed',
              review: 'Mingjian independent review passed',
              impact: 'Scoped project merge policy change',
            }
          : {
              ...version,
              independentReview: 'failed',
              review: 'Mingjian requested changes',
              impact: 'Blocked',
            },
    },
    executorProvider: createGitHubAppsBrokerAdapter({
      appsService,
      githubMergeMethod: 'squash',
      resolveReviewerProfileId: () => 'reviewer-profile',
    }).executorProvider,
    grantJournal,
    auditSink: { record: (ev) => audits.push(ev) },
    pollMs: 60_000,
    writeTimeoutMs: 5_000,
  });

  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    credentialsPath: path.join(dir, 'synthetic-creds.json'),
    changeAccess: createChangeAccess(integrated.changeBroker),
  });
  const baseUrl = daemon.baseUrl;
  const client = new QuestClient({ baseUrl, token: daemon.token });
  t.after(async () => {
    client.disconnect();
    integrated.dispose();
    await daemon.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Resolve the active human sessionId from store.
  const snap = await client.getSnapshot();
  const humanSessions = (store as unknown as { db: { prepare: (sql: string) => { all: () => Array<{ id: string }> } } })
    .db.prepare('SELECT id FROM human_sessions WHERE revoked_at IS NULL').all();
  currentSessionId = humanSessions[0]!.id;

  // Bind human GitHub account via real Device Flow + verify repo access.
  const started = await githubUserService.startAuthorization({
    sessionId: currentSessionId,
    initiatorId,
    expectedAccount: { login: HUMAN_LOGIN, humanId: HUMAN_ID },
  });
  nowMs += 6_000;
  const completed = await githubUserService.pollAuthorization({
    flowId: started.flowId,
    sessionId: currentSessionId,
    initiatorId,
  });
  assert.equal(completed.state, 'completed');
  const humanBindingId = completed.bindingRef!.bindingId;
  await githubUserService.verifyRepositoryAccess({
    bindingId: humanBindingId,
    sessionId: currentSessionId,
    initiatorId,
    repository: REPO,
  });

  const gongshuProfile = snap.profiles![0]!;
  const otherProfile = snap.profiles![1] ?? (await client.createProfile({ name: 'Alt Bot', runtimeKind: 'codex' }));

  if (opts?.withBotBinding) {
    const imported = await appsService.importAndBind({
      profileId: gongshuProfile.id,
      role: 'executor',
      pemSource: createTrustedPemImportFromBytes(Buffer.from(GONGSHU_PEM, 'utf8'), {
        sourceKind: 'host-file-dialog',
        fileNameHint: 'gongshu.pem',
      }),
      target: {
        expectedAppId: GONGSHU_APP.appId,
        expectedClientId: GONGSHU_APP.clientId,
        installationId: GONGSHU_APP.installationId,
        repositories: [{ fullName: REPO, id: REPO_NUMERIC_ID, nodeId: REPO_NODE_ID }],
      },
    });
    gongshuBindingId = imported.binding.bindingId;
  }

  const project = await client.bindProject({ rootPath: repoDir, name: 'Quest' });
  if (opts?.initialProjectPolicy === 'human') {
    await client.updateProjectMergePolicy(project.id, { githubMergePolicy: { mode: 'human' } });
  } else if (opts?.initialProjectPolicy === 'agent_profile') {
    await client.updateProjectMergePolicy(project.id, {
      githubMergePolicy: { mode: 'agent_profile', executorProfileId: gongshuProfile.id },
    });
  }

  const task = await client.createTask({
    projectId: project.id,
    title: 'Verify merge identity policy',
    description: 'Synthetic E2E task',
    members: [{ roleId: gongshuProfile.id }],
  });

  return {
    client,
    store,
    project,
    task,
    gongshuProfile,
    otherProfile,
    ghState,
    audits,
    githubUserService,
    appsService,
    humanBindingId,
    gongshuBindingId,
    currentSessionId,
    initiatorId,
    setReviewPassed: (v: boolean) => { reviewPassed = v; },
    setIsolationAllowed: (v: boolean) => { isolationAllowed = v; },
    setSessionActive: (v: boolean) => { sessionActive = v; },
  };
}

test('human-merge E2E: explicit approve_and_merge merges with human identity without requiring Bot binding', async (t) => {
  const ctx = await setupRealStack(t, {
    withBotBinding: false,
    initialProjectPolicy: 'human',
  });

  const tracked = await ctx.client.trackChange({
    taskId: ctx.task.id,
    url: `https://github.com/${REPO}/pull/42`,
    executorProfileId: ctx.gongshuProfile.id,
    clientMsgId: 'track-human-1',
  });
  assert.equal(tracked.status, 'pending');
  assert.equal(tracked.mergeIdentityMode, 'human');
  assert.equal(tracked.mergeActorLabel, HUMAN_LOGIN);

  const afterApprove = await ctx.client.approveChange(tracked.id, {
    expectedRevision: tracked.revision,
    expectedHeadSha: tracked.headSha,
    clientMsgId: 'approve-and-merge-1',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'human',
  });
  assert.equal(afterApprove.status, 'waiting_checks');
  assert.equal(afterApprove.approvedBy, HUMAN_LOGIN);

  await until(() => ctx.store.getChange(tracked.id)?.change.status === 'merged', 'human merge completion');
  const receipt = await ctx.client.refreshChange(tracked.id);
  assert.equal(receipt.status, 'merged');
  assert.equal(receipt.merged?.by, HUMAN_LOGIN);
  assert.equal(receipt.merged?.sha, MERGE_SHA);
  assert.equal(ctx.ghState.reviewWrites.length, 1);
  assert.equal(ctx.ghState.mergeWrites.length, 1);
  assert.equal(ctx.ghState.mergeWrites[0]!.actor, HUMAN_LOGIN);

  // Task channel receives exactly one receipt; no secret leakage in audits.
  const messages = ctx.store.getTaskMessages(ctx.task.id);
  assert.equal(messages.filter((m) => m.content.includes(MERGE_SHA)).length, 1);
  for (const ev of ctx.audits) {
    assert.equal(containsSecretMaterial(JSON.stringify(ev)), false);
  }
});

test('human-merge enforces explicit approve_and_merge: plain/legacy approve is rejected and approve_only never merges', async (t) => {
  const ctx = await setupRealStack(t, {
    withBotBinding: false,
    initialProjectPolicy: 'human',
  });

  const tracked = await ctx.client.trackChange({
    taskId: ctx.task.id,
    url: `https://github.com/${REPO}/pull/42`,
    executorProfileId: ctx.gongshuProfile.id,
    clientMsgId: 'track-human-only',
  });

  // 1. Omitting action (legacy approve) MUST be rejected in human-merge mode with zero writes.
  await assert.rejects(
    ctx.client.approveChange(tracked.id, {
      expectedRevision: tracked.revision,
      expectedHeadSha: tracked.headSha,
      clientMsgId: 'legacy-approve-denied',
    }),
    /400/,
  );
  assert.equal(ctx.ghState.reviewWrites.length, 0);
  assert.equal(ctx.ghState.mergeWrites.length, 0);

  // 2. Explicit approve_only submits ONLY platform review and NEVER triggers merge.
  const approvedOnly = await ctx.client.approveChange(tracked.id, {
    expectedRevision: tracked.revision,
    expectedHeadSha: tracked.headSha,
    clientMsgId: 'approve-only-1',
    action: 'approve_only',
    expectedMergeIdentityMode: 'human',
  });
  assert.equal(approvedOnly.status, 'pending');
  assert.equal(approvedOnly.approvedBy, HUMAN_LOGIN);
  assert.equal(ctx.ghState.reviewWrites.length, 1);
  assert.equal(ctx.ghState.mergeWrites.length, 0);

  // Refreshing never triggers merge either.
  const refreshed = await ctx.client.refreshChange(tracked.id);
  assert.equal(refreshed.status, 'pending');
  assert.equal(ctx.ghState.mergeWrites.length, 0);

  // 3. Subsequent explicit approve_and_merge authorizes merge without duplicating the review.
  const authorized = await ctx.client.approveChange(tracked.id, {
    expectedRevision: refreshed.revision,
    expectedHeadSha: refreshed.headSha,
    clientMsgId: 'explicit-authorize-merge-1',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'human',
  });
  assert.equal(authorized.status, 'waiting_checks');
  await until(() => ctx.store.getChange(tracked.id)?.change.status === 'merged', 'explicit user merge');
  assert.equal(ctx.ghState.reviewWrites.length, 1);
  assert.equal(ctx.ghState.mergeWrites.length, 1);
  assert.equal(ctx.ghState.mergeWrites[0]!.actor, HUMAN_LOGIN);
});

test('designated Bot-merge E2E uses Bot token and never falls back to human credentials when Bot binding is disabled', async (t) => {
  const ctx = await setupRealStack(t, {
    withBotBinding: true,
    initialProjectPolicy: 'agent_profile',
    checks: 'PENDING',
  });

  // Wrong executor profile is rejected against project policy.
  await assert.rejects(
    ctx.client.trackChange({
      taskId: ctx.task.id,
      url: `https://github.com/${REPO}/pull/42`,
      executorProfileId: ctx.otherProfile.id,
      clientMsgId: 'track-wrong-bot',
    }),
    /403/,
  );

  const tracked = await ctx.client.trackChange({
    taskId: ctx.task.id,
    url: `https://github.com/${REPO}/pull/42`,
    executorProfileId: ctx.gongshuProfile.id,
    clientMsgId: 'track-bot-1',
  });
  assert.equal(tracked.mergeIdentityMode, 'agent_profile');
  assert.equal(tracked.mergeActorLabel, ctx.gongshuProfile.name);

  const waiting = await ctx.client.approveChange(tracked.id, {
    expectedRevision: tracked.revision,
    expectedHeadSha: tracked.headSha,
    clientMsgId: 'approve-bot-1',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'agent_profile',
  });
  assert.equal(waiting.status, 'waiting_checks');

  // Disable Bot binding before checks pass -> merge MUST block and NEVER fall back to human token.
  ctx.appsService.disableBinding(ctx.gongshuBindingId!);
  ctx.ghState.checks = 'SUCCESS';
  const blocked = await ctx.client.refreshChange(tracked.id);
  assert.equal(blocked.status, 'blocked');
  assert.equal(ctx.ghState.mergeWrites.length, 0);
});

test('designated Bot-merge E2E completes merge as Gongshu Bot when active', async (t) => {
  const ctx = await setupRealStack(t, {
    withBotBinding: true,
    initialProjectPolicy: 'agent_profile',
  });

  const tracked = await ctx.client.trackChange({
    taskId: ctx.task.id,
    url: `https://github.com/${REPO}/pull/42`,
    executorProfileId: ctx.gongshuProfile.id,
    clientMsgId: 'track-bot-ok',
  });
  await ctx.client.approveChange(tracked.id, {
    expectedRevision: tracked.revision,
    expectedHeadSha: tracked.headSha,
    clientMsgId: 'approve-bot-ok',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'agent_profile',
  });
  await until(() => ctx.store.getChange(tracked.id)?.change.status === 'merged', 'bot merge completion');
  const receipt = await ctx.client.refreshChange(tracked.id);
  assert.equal(receipt.merged?.by, GONGSHU_APP.botLogin);
  assert.equal(ctx.ghState.mergeWrites.length, 1);
  assert.equal(ctx.ghState.mergeWrites[0]!.actor, GONGSHU_APP.botLogin);
});

test('switching project merge policy mid-flow or version drift blocks merge with zero fallback', async (t) => {
  const ctx = await setupRealStack(t, {
    withBotBinding: true,
    initialProjectPolicy: 'human',
    checks: 'PENDING',
  });

  const tracked = await ctx.client.trackChange({
    taskId: ctx.task.id,
    url: `https://github.com/${REPO}/pull/42`,
    executorProfileId: ctx.gongshuProfile.id,
    clientMsgId: 'track-policy-drift',
  });
  const waiting = await ctx.client.approveChange(tracked.id, {
    expectedRevision: tracked.revision,
    expectedHeadSha: tracked.headSha,
    clientMsgId: 'approve-policy-drift',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'human',
  });
  assert.equal(waiting.status, 'waiting_checks');

  // Switch project policy from human -> agent_profile mid-flow!
  await ctx.client.updateProjectMergePolicy(ctx.project.id, {
    githubMergePolicy: { mode: 'agent_profile', executorProfileId: ctx.gongshuProfile.id },
  });
  ctx.ghState.checks = 'SUCCESS';
  const blocked = await ctx.client.refreshChange(tracked.id);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason ?? '', /策略已变更/);
  assert.equal(ctx.ghState.mergeWrites.length, 0);

  // Re-track under the new policy works cleanly, then headSha drift stops merge.
  const retracked = await ctx.client.trackChange({
    taskId: ctx.task.id,
    url: `https://github.com/${REPO}/pull/42`,
    executorProfileId: ctx.gongshuProfile.id,
    clientMsgId: 'retrack-after-policy-switch',
  });
  assert.equal(retracked.mergeIdentityMode, 'agent_profile');
  ctx.ghState.headSha = NEW_HEAD_SHA;
  const stale = await ctx.client.approveChange(retracked.id, {
    expectedRevision: retracked.revision,
    expectedHeadSha: retracked.headSha,
    clientMsgId: 'approve-after-sha-drift',
    action: 'approve_and_merge',
  });
  assert.equal(stale.status, 'stale');
  assert.equal(ctx.ghState.mergeWrites.length, 0);
});

test('B1: ABA policy switch (human -> bot -> human) before refresh invalidates authorization and allows re-track', async (t) => {
  const ctx = await setupRealStack(t, {
    withBotBinding: true,
    initialProjectPolicy: 'human',
    checks: 'PENDING',
  });

  const tracked = await ctx.client.trackChange({
    taskId: ctx.task.id,
    url: `https://github.com/${REPO}/pull/42`,
    executorProfileId: ctx.gongshuProfile.id,
    clientMsgId: 'track-aba-1',
  });
  const initialPolicyRev = tracked.mergePolicyRevision ?? 0;
  assert.ok(initialPolicyRev >= 1);

  const waiting = await ctx.client.approveChange(tracked.id, {
    expectedRevision: tracked.revision,
    expectedHeadSha: tracked.headSha,
    clientMsgId: 'approve-aba-1',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'human',
    expectedMergePolicyRevision: initialPolicyRev,
  });
  assert.equal(waiting.status, 'waiting_checks');

  // Switch human -> agent_profile -> human BEFORE refresh (ABA).
  const switchedToBot = await ctx.client.updateProjectMergePolicy(ctx.project.id, {
    githubMergePolicy: { mode: 'agent_profile', executorProfileId: ctx.gongshuProfile.id },
  });
  assert.equal(switchedToBot.githubMergePolicyRevision, initialPolicyRev + 1);
  const switchedBackHuman = await ctx.client.updateProjectMergePolicy(ctx.project.id, {
    githubMergePolicy: { mode: 'human' },
  });
  assert.equal(switchedBackHuman.githubMergePolicyRevision, initialPolicyRev + 2);

  // Checks pass and refresh runs -> MUST block with zero merge writes!
  ctx.ghState.checks = 'SUCCESS';
  const blocked = await ctx.client.refreshChange(tracked.id);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason ?? '', /策略已变更/);
  assert.equal(ctx.ghState.mergeWrites.length, 0);

  // Deliberate re-track under the new policy revision succeeds and can be authorized again.
  const retracked = await ctx.client.trackChange({
    taskId: ctx.task.id,
    url: `https://github.com/${REPO}/pull/42`,
    executorProfileId: ctx.gongshuProfile.id,
    clientMsgId: 'retrack-aba-1',
  });
  assert.equal(retracked.status, 'pending');
  assert.equal(retracked.mergePolicyRevision, initialPolicyRev + 2);
  await ctx.client.approveChange(retracked.id, {
    expectedRevision: retracked.revision,
    expectedHeadSha: retracked.headSha,
    clientMsgId: 'reapprove-aba-1',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'human',
    expectedMergePolicyRevision: initialPolicyRev + 2,
  });
  await until(() => ctx.store.getChange(retracked.id)?.change.status === 'merged', 'retracked ABA merge');
  assert.equal(ctx.ghState.mergeWrites.length, 1);
  assert.equal(ctx.ghState.mergeWrites[0]!.actor, HUMAN_LOGIN);
});

test('B1: same-mode executor swap ABA invalidates authorization, while same-value save does not', async (t) => {
  // Part 1: same-mode executor swap (gongshu -> other -> gongshu) invalidates authorization.
  const ctxSwap = await setupRealStack(t, {
    withBotBinding: true,
    initialProjectPolicy: 'agent_profile',
    checks: 'PENDING',
  });
  const trackedSwap = await ctxSwap.client.trackChange({
    taskId: ctxSwap.task.id,
    url: `https://github.com/${REPO}/pull/42`,
    executorProfileId: ctxSwap.gongshuProfile.id,
    clientMsgId: 'track-swap-1',
  });
  const swapWaiting = await ctxSwap.client.approveChange(trackedSwap.id, {
    expectedRevision: trackedSwap.revision,
    expectedHeadSha: trackedSwap.headSha,
    clientMsgId: 'approve-swap-1',
    action: 'approve_and_merge',
  });
  assert.equal(swapWaiting.status, 'waiting_checks');

  await ctxSwap.client.updateProjectMergePolicy(ctxSwap.project.id, {
    githubMergePolicy: { mode: 'agent_profile', executorProfileId: ctxSwap.otherProfile.id },
  });
  await ctxSwap.client.updateProjectMergePolicy(ctxSwap.project.id, {
    githubMergePolicy: { mode: 'agent_profile', executorProfileId: ctxSwap.gongshuProfile.id },
  });
  ctxSwap.ghState.checks = 'SUCCESS';
  const swapBlocked = await ctxSwap.client.refreshChange(trackedSwap.id);
  assert.equal(swapBlocked.status, 'blocked');
  assert.equal(ctxSwap.ghState.mergeWrites.length, 0);

  // Part 2: same-value save (human -> human) keeps policy revision stable and does NOT break active approval.
  const ctxSame = await setupRealStack(t, {
    withBotBinding: false,
    initialProjectPolicy: 'human',
    checks: 'PENDING',
  });
  const trackedSame = await ctxSame.client.trackChange({
    taskId: ctxSame.task.id,
    url: `https://github.com/${REPO}/pull/42`,
    executorProfileId: ctxSame.gongshuProfile.id,
    clientMsgId: 'track-same-1',
  });
  const revBefore = trackedSame.mergePolicyRevision;
  const sameWaiting = await ctxSame.client.approveChange(trackedSame.id, {
    expectedRevision: trackedSame.revision,
    expectedHeadSha: trackedSame.headSha,
    clientMsgId: 'approve-same-1',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'human',
    expectedMergePolicyRevision: revBefore,
  });
  assert.equal(sameWaiting.status, 'waiting_checks');

  const savedSame = await ctxSame.client.updateProjectMergePolicy(ctxSame.project.id, {
    githubMergePolicy: { mode: 'human' },
  });
  assert.equal(savedSame.githubMergePolicyRevision, revBefore);

  ctxSame.ghState.checks = 'SUCCESS';
  await ctxSame.client.refreshChange(trackedSame.id);
  await until(() => ctxSame.store.getChange(trackedSame.id)?.change.status === 'merged', 'same-value save merge');
  assert.equal(ctxSame.ghState.mergeWrites.length, 1);
});

test('B1: policy revision persists across restart and merge_sent keeps read-only receipt recovery', async (t) => {
  const ctx = await setupRealStack(t, {
    withBotBinding: true,
    initialProjectPolicy: 'human',
    checks: 'PENDING',
  });

  const tracked = await ctx.client.trackChange({
    taskId: ctx.task.id,
    url: `https://github.com/${REPO}/pull/42`,
    executorProfileId: ctx.gongshuProfile.id,
    clientMsgId: 'track-receipt-1',
  });
  await ctx.client.approveChange(tracked.id, {
    expectedRevision: tracked.revision,
    expectedHeadSha: tracked.headSha,
    clientMsgId: 'approve-receipt-1',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'human',
  });

  // Simulate already-dispatched unknown-outcome merge (intent: merge_sent) while platform merged.
  const stored = ctx.store.getChange(tracked.id)!;
  ctx.store.saveChange({
    ...stored,
    intent: 'merge_sent',
    change: { ...stored.change, status: 'merging', revision: stored.change.revision + 1 },
  });
  ctx.ghState.merged = true;
  ctx.ghState.mergedByLogin = HUMAN_LOGIN;
  ctx.ghState.mergedById = HUMAN_ID;

  // Even if project policy changes AFTER merge was already sent, read-only receipt recovery still works without replaying merge!
  await ctx.client.updateProjectMergePolicy(ctx.project.id, {
    githubMergePolicy: { mode: 'agent_profile', executorProfileId: ctx.gongshuProfile.id },
  });
  const recovered = await ctx.client.refreshChange(tracked.id);
  assert.equal(recovered.status, 'merged');
  assert.equal(recovered.merged?.by, HUMAN_LOGIN);
  assert.equal(ctx.ghState.mergeWrites.length, 0);

  // Verify persisted monotonic githubMergePolicyRevision survives SQLite store reopen.
  const dbPath = (ctx.store as unknown as { dbPath?: string }).dbPath;
  const projectBefore = ctx.store.getProject(ctx.project.id);
  assert.equal(projectBefore?.githubMergePolicyRevision, 2);
  if (dbPath) {
    const reopened = new QuestStore({ dbPath });
    t.after(() => reopened.close());
    assert.equal(reopened.getProject(ctx.project.id)?.githubMergePolicyRevision, 2);
    assert.equal(reopened.getChange(tracked.id)?.mergePolicyRevision, 1);
  }
});

test('legacy project without githubMergePolicy keeps Bot compatibility and never escalates to human', async (t) => {
  const ctx = await setupRealStack(t, {
    withBotBinding: true,
    initialProjectPolicy: 'legacy_none',
  });

  assert.equal(ctx.project.githubMergePolicy, undefined);
  const tracked: ChangeApproval = await ctx.client.trackChange({
    taskId: ctx.task.id,
    url: `https://github.com/${REPO}/pull/42`,
    executorProfileId: ctx.gongshuProfile.id,
    clientMsgId: 'track-legacy',
  });
  assert.equal(tracked.mergeIdentityMode, 'agent_profile');

  // Legacy approve without action still works in agent_profile mode.
  await ctx.client.approveChange(tracked.id, {
    expectedRevision: tracked.revision,
    expectedHeadSha: tracked.headSha,
    clientMsgId: 'legacy-approve-ok',
  });
  await until(() => ctx.store.getChange(tracked.id)?.change.status === 'merged', 'legacy bot merge');
  assert.equal(ctx.ghState.mergeWrites[0]!.actor, GONGSHU_APP.botLogin);
});

test('github-user service enforces strict boundaries on authorizePullRequestUserMerge', async (t) => {
  const ctx = await setupRealStack(t, {
    withBotBinding: false,
    initialProjectPolicy: 'human',
  });

  const baseGrant = {
    provider: 'github' as const,
    origin: 'https://github.com',
    repository: REPO,
    repositoryId: REPO_NODE_ID,
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    githubMergeMethod: 'squash' as const,
    title: 'Test PR',
    review: 'Mingjian passed',
    impact: 'Minimal',
    independentReview: 'passed' as const,
    operation: 'merge' as const,
    humanId: HUMAN_ID,
  };

  // Ordinary approval endpoint still strictly rejects merge!
  assert.equal(
    ctx.githubUserService.authorizePullRequestApproval({
      bindingId: ctx.humanBindingId,
      sessionId: ctx.currentSessionId,
      initiatorId: ctx.initiatorId,
      grant: { ...baseGrant, executorId: HUMAN_ID, executorProfileId: ctx.gongshuProfile.id },
    }),
    undefined,
  );

  // User-merge rejects agent_profile policy or missing explicitHumanApproveAndMerge.
  assert.equal(
    ctx.githubUserService.authorizePullRequestUserMerge({
      bindingId: ctx.humanBindingId,
      sessionId: ctx.currentSessionId,
      initiatorId: ctx.initiatorId,
      policyMode: 'agent_profile',
      explicitHumanApproveAndMerge: true,
      grant: baseGrant,
    }),
    undefined,
  );
  assert.equal(
    ctx.githubUserService.authorizePullRequestUserMerge({
      bindingId: ctx.humanBindingId,
      sessionId: ctx.currentSessionId,
      initiatorId: ctx.initiatorId,
      policyMode: 'human',
      explicitHumanApproveAndMerge: false,
      grant: baseGrant,
    }),
    undefined,
  );

  // Valid user-merge transport forbids POST /reviews and enforces single-use PUT /merge.
  const transport = ctx.githubUserService.authorizePullRequestUserMerge({
    bindingId: ctx.humanBindingId,
    sessionId: ctx.currentSessionId,
    initiatorId: ctx.initiatorId,
    policyMode: 'human',
    explicitHumanApproveAndMerge: true,
    grant: baseGrant,
  });
  assert.ok(transport);
  await assert.rejects(
    transport({
      url: `https://api.github.com/repos/${REPO}/pulls/42/reviews`,
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
      body: { event: 'APPROVE', commit_id: HEAD_SHA },
    }),
    /超出受限本人 PR 合入能力范围/,
  );

  const firstMerge = await transport({
    url: `https://api.github.com/repos/${REPO}/pulls/42/merge`,
    method: 'PUT',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(5_000),
    body: { sha: HEAD_SHA, merge_method: 'squash' },
  });
  assert.equal(firstMerge.status, 200);

  // Second PUT on same single-use transport is rejected.
  await assert.rejects(
    transport({
      url: `https://api.github.com/repos/${REPO}/pulls/42/merge`,
      method: 'PUT',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
      body: { sha: HEAD_SHA, merge_method: 'squash' },
    }),
    /一次性本人合入授权已被消费/,
  );
});
