import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QuestClient } from '@quest/client';
import { createChangeAccess } from '../../change-providers/access.js';
import { QUEST_PULL_QUERY } from '../../change-providers/github.js';
import {
  containsSecretMaterial,
  FileGrantJournal,
  type BrokerAuditEvent,
} from '../core/index.js';
import {
  createTrustedPemImportFromBytes,
  GitHubAppsCredentialService,
  GitHubBotSetupService,
  INDEPENDENT_REVIEW_CHECK_NAME,
  type GitHubHttpClient as AppsHttpClient,
  type GitHubHttpRequest as AppsHttpRequest,
} from '../github-apps/index.js';
import {
  createGitHubUserCredentialService,
  createPlatformIsolationGuard,
  type GitHubHttpRequest as UserHttpRequest,
  type GitHubHttpTransport,
} from '../github-user/index.js';
import {
  createGitHubAppsBrokerAdapter,
  createGitHubIntegratedBroker,
  createTrustedBotIdentitySourceFromHost,
} from './index.js';
import type { AgentRuntime } from '../../runtime/types.js';
import { QuestStore } from '../../store.js';
import { startTestDaemonServer } from '../../test-helpers.js';

const REPO = 'iwishwp/Quest';
const REPO_OTHER = 'iwishwp/OtherRepo';
const REPO_NUMERIC_ID = 202601;
const REPO_NODE_ID = 'R_kgDOBCIntQuest1';
const HUMAN_ID = 'U_kgDOBCIntOwner1';
const HUMAN_LOGIN = 'quest-owner';
const USER_TOKEN = 'ghu_synthetic_bc_owner_token_000001';
const BASE_SHA = '1'.repeat(40);
const MERGE_SHA = '9'.repeat(40);

const GONGSHU_APP = {
  appId: 92101,
  appNodeId: 'APP_gongshu_bc',
  clientId: 'Iv1.gongshuBc',
  slug: 'quest-gongshu',
  name: 'Quest Gongshu',
  botId: 82101,
  botNodeId: 'BOT_gongshu_bc',
  botLogin: 'quest-gongshu[bot]',
  installationId: 72101,
  token: 'ghs_synthetic_bc_gongshu_token_0001',
};

const MINGJIAN_APP = {
  appId: 92202,
  appNodeId: 'APP_mingjian_bc',
  clientId: 'Iv1.mingjianBc',
  slug: 'quest-mingjian',
  name: 'Quest Mingjian',
  botId: 82202,
  botNodeId: 'BOT_mingjian_bc',
  botLogin: 'quest-mingjian[bot]',
  installationId: 72202,
  token: 'ghs_synthetic_bc_mingjian_token_0002',
};

function genPem(): string {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;
}

const GONGSHU_PEM_1 = genPem();
const GONGSHU_PEM_2 = genPem();
const MINGJIAN_PEM_1 = genPem();

function initTempGitRepo(dir: string, remoteUrl: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Personal Owner',
    GIT_AUTHOR_EMAIL: 'owner@example.test',
    GIT_COMMITTER_NAME: 'Personal Owner',
    GIT_COMMITTER_EMAIL: 'owner@example.test',
  };
  execFileSync('git', ['init', '-q'], { cwd: dir, env });
  execFileSync('git', ['config', 'user.name', 'Personal Owner'], { cwd: dir, env });
  execFileSync('git', ['config', 'user.email', 'owner@example.test'], { cwd: dir, env });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Quest B+C Integration\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, env });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, env });
  execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir, env });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

async function waitUntil(check: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await delay(15);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test('B+C full integration: Bot setup -> real Git commit identity -> Mingjian review -> approve_only & policy-bound merge -> rotate/unbind/mismatch blocking', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-bc-e2e-'));
  const repoDir = path.join(dir, 'Quest');
  const otherRepoDir = path.join(dir, 'OtherRepo');
  initTempGitRepo(repoDir, `https://github.com/${REPO}.git`);
  initTempGitRepo(otherRepoDir, `https://github.com/${REPO_OTHER}.git`);

  const store = new QuestStore({ dbPath: path.join(dir, 'quest.db') });
  const audits: BrokerAuditEvent[] = [];
  let nowMs = 1_700_000_000_000;
  let currentSessionId = '';
  let sessionActive = true;
  const initiatorId = 'bc-human-initiator-1';

  const checkRuns = new Map<string, Array<{
    id: number;
    name: string;
    status: 'completed';
    conclusion: 'success' | 'failure';
    head_sha: string;
    external_id?: string;
    completed_at: string;
    app: { id: number; node_id: string; slug: string; name: string };
    output: { title: string; summary: string; text: string };
  }>>();

  const prs: Record<number, {
    number: number;
    title: string;
    headSha: string;
    checks: 'SUCCESS' | 'PENDING' | 'FAILURE';
    approved: boolean;
    mergeable: boolean;
    merged: boolean;
    mergedByLogin?: string;
    mergedById?: string;
  }> = {
    101: {
      number: 101,
      title: 'PR 101: Human merge after approve_only',
      headSha: '',
      checks: 'SUCCESS',
      approved: false,
      mergeable: true,
      merged: false,
    },
    102: {
      number: 102,
      title: 'PR 102: Designated Gongshu Bot merge',
      headSha: '',
      checks: 'SUCCESS',
      approved: false,
      mergeable: true,
      merged: false,
    },
    103: {
      number: 103,
      title: 'PR 103: HeadSha drift and unbind blocking',
      headSha: '',
      checks: 'PENDING',
      approved: false,
      mergeable: true,
      merged: false,
    },
  };

  const reviewWrites: Array<{ pr: number; actor: string }> = [];
  const mergeWrites: Array<{ pr: number; actor: string; sha: string }> = [];

  // Synthetic GitHub HTTP for Track B (human user service)
  const userHttp: GitHubHttpTransport = async (req: UserHttpRequest) => {
    if (req.url === 'https://github.com/login/device/code') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          device_code: 'dev-bc-1',
          user_code: 'BCIN-2026',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        }),
      };
    }
    if (req.url === 'https://github.com/login/oauth/access_token') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({ access_token: USER_TOKEN, token_type: 'bearer', scope: '' }),
      };
    }
    if (req.headers.Authorization !== `Bearer ${USER_TOKEN}`) {
      return { status: 401, redirected: false, json: async () => ({ message: 'unauthorized' }) };
    }
    if (req.url === 'https://api.github.com/user') {
      return { status: 200, redirected: false, json: async () => ({ node_id: HUMAN_ID, login: HUMAN_LOGIN, type: 'User' }) };
    }
    if (req.url === `https://api.github.com/repos/${REPO}`) {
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
    if (req.url === 'https://api.github.com/graphql') {
      const parsed = JSON.parse(req.body ?? '{}') as { query?: string; variables?: { number: number } };
      assert.equal(parsed.query, QUEST_PULL_QUERY);
      const pr = prs[parsed.variables!.number]!;
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          data: {
            repository: {
              id: REPO_NODE_ID,
              nameWithOwner: REPO,
              pullRequest: {
                number: pr.number,
                title: pr.title,
                state: pr.merged ? 'MERGED' : 'OPEN',
                isDraft: false,
                baseRefName: 'main',
                baseRef: { target: { oid: BASE_SHA } },
                headRefOid: pr.headSha,
                author: { id: GONGSHU_APP.botNodeId },
                mergedAt: pr.merged ? '2026-12-30T09:00:00Z' : null,
                mergedBy: pr.merged ? { login: pr.mergedByLogin, id: pr.mergedById } : null,
                mergeCommit: pr.merged ? { oid: MERGE_SHA } : null,
                mergeable: pr.mergeable ? 'MERGEABLE' : 'CONFLICTING',
                mergeStateStatus: pr.mergeable ? 'CLEAN' : 'BLOCKED',
                reviewDecision: pr.approved ? 'APPROVED' : 'REVIEW_REQUIRED',
                latestOpinionatedReviews: {
                  pageInfo: { hasNextPage: false },
                  nodes: pr.approved
                    ? [{
                        state: 'APPROVED',
                        author: { __typename: 'User', login: HUMAN_LOGIN, id: HUMAN_ID },
                        commit: { oid: pr.headSha },
                      }]
                    : [],
                },
                commits: {
                  nodes: [{ commit: { oid: pr.headSha, statusCheckRollup: { state: pr.checks } } }],
                },
              },
            },
          },
        }),
      };
    }
    const reviewMatch = req.url.match(/\/pulls\/(\d+)\/reviews$/);
    if (reviewMatch && req.method === 'POST') {
      const pr = prs[Number(reviewMatch[1])]!;
      pr.approved = true;
      reviewWrites.push({ pr: pr.number, actor: HUMAN_LOGIN });
      return { status: 200, redirected: false, json: async () => ({ id: 1, state: 'APPROVED' }) };
    }
    const mergeMatch = req.url.match(/\/pulls\/(\d+)\/merge$/);
    if (mergeMatch && req.method === 'PUT') {
      const pr = prs[Number(mergeMatch[1])]!;
      const body = JSON.parse(req.body ?? '{}') as { sha: string };
      pr.merged = true;
      pr.mergedByLogin = HUMAN_LOGIN;
      pr.mergedById = HUMAN_ID;
      mergeWrites.push({ pr: pr.number, actor: HUMAN_LOGIN, sha: body.sha });
      return { status: 200, redirected: false, json: async () => ({ merged: true, sha: MERGE_SHA }) };
    }
    return { status: 404, redirected: false, json: async () => ({ message: 'not found' }) };
  };

  // Synthetic GitHub HTTP for Line B GitHubAppsCredentialService (both Gongshu and Mingjian)
  function decodeJwtIss(authHeader: string | undefined): string | undefined {
    const token = authHeader?.replace(/^Bearer\s+/i, '');
    if (!token || !token.includes('.')) return undefined;
    try {
      const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { iss?: unknown };
      return payload.iss !== undefined ? String(payload.iss) : undefined;
    } catch {
      return undefined;
    }
  }

  const appsHttp: AppsHttpClient = async (req: AppsHttpRequest) => {
    const iss = decodeJwtIss(req.headers.Authorization);
    const app =
      iss === String(MINGJIAN_APP.appId)
      || iss === MINGJIAN_APP.clientId
      || req.headers.Authorization === `Bearer ${MINGJIAN_APP.token}`
        ? MINGJIAN_APP
        : GONGSHU_APP;
    const isMingjian = app.appId === MINGJIAN_APP.appId;
    const perms = isMingjian
      ? { checks: 'write', pull_requests: 'read', contents: 'read', metadata: 'read' }
      : { contents: 'write', pull_requests: 'write', metadata: 'read' };

    if (req.url === 'https://api.github.com/app' && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: app.appId,
          node_id: app.appNodeId,
          client_id: app.clientId,
          slug: app.slug,
          name: app.name,
          owner: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' },
          permissions: perms,
        }),
      };
    }
    if ((req.url === 'https://api.github.com/app/installations' || req.url === 'https://api.github.com/app/installations?per_page=100') && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () => ([{
          id: app.installationId,
          app_id: app.appId,
          app_slug: app.slug,
          target_type: 'User',
          account: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' },
          repository_selection: 'selected',
          permissions: perms,
        }]),
      };
    }
    if (req.url === `https://api.github.com/users/${app.slug}%5Bbot%5D` && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({ id: app.botId, node_id: app.botNodeId, login: app.botLogin, type: 'Bot' }),
      };
    }
    if (req.url === `https://api.github.com/app/installations/${app.installationId}` && req.method === 'GET') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: app.installationId,
          app_id: app.appId,
          app_slug: app.slug,
          target_type: 'User',
          account: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' },
          repository_selection: 'selected',
          permissions: perms,
        }),
      };
    }
    if (req.url === 'https://api.github.com/installation/repositories' && req.method === 'GET') {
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
    if (req.url === `https://api.github.com/app/installations/${app.installationId}/access_tokens` && req.method === 'POST') {
      return {
        status: 201,
        redirected: false,
        json: async () => ({
          token: app.token,
          expires_at: new Date(nowMs + 600_000).toISOString(),
          repository_selection: 'selected',
          permissions: perms,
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
    if (req.url === `https://api.github.com/repos/${REPO}/check-runs` && req.method === 'POST') {
      assert.equal(req.headers.Authorization, `Bearer ${MINGJIAN_APP.token}`);
      const body = JSON.parse(req.body ?? '{}') as {
        name: string;
        head_sha: string;
        external_id?: string;
        conclusion: 'success' | 'failure';
        output: { title: string; summary: string; text: string };
      };
      const entry = {
        id: 500 + checkRuns.size,
        name: body.name,
        status: 'completed' as const,
        conclusion: body.conclusion,
        head_sha: body.head_sha,
        external_id: body.external_id,
        completed_at: '2026-12-30T08:30:00Z',
        app: {
          id: MINGJIAN_APP.appId,
          node_id: MINGJIAN_APP.appNodeId,
          slug: MINGJIAN_APP.slug,
          name: MINGJIAN_APP.name,
        },
        output: body.output,
      };
      const list = checkRuns.get(body.head_sha) ?? [];
      list.push(entry);
      checkRuns.set(body.head_sha, list);
      return { status: 201, redirected: false, json: async () => entry };
    }
    const checkRunGet = req.url.match(/\/commits\/([0-9a-f]{40})\/check-runs/);
    if (checkRunGet && req.method === 'GET') {
      assert.equal(req.headers.Authorization, `Bearer ${MINGJIAN_APP.token}`);
      const sha = checkRunGet[1]!;
      const runs = (checkRuns.get(sha) ?? []).filter((r) => r.name === INDEPENDENT_REVIEW_CHECK_NAME);
      return { status: 200, redirected: false, json: async () => ({ total_count: runs.length, check_runs: runs }) };
    }
    const mergeMatch = req.url.match(/\/pulls\/(\d+)\/merge$/);
    if (mergeMatch && req.method === 'PUT') {
      assert.equal(req.headers.Authorization, `Bearer ${GONGSHU_APP.token}`);
      const pr = prs[Number(mergeMatch[1])]!;
      const body = JSON.parse(req.body ?? '{}') as { sha: string };
      pr.merged = true;
      pr.mergedByLogin = GONGSHU_APP.botLogin;
      pr.mergedById = GONGSHU_APP.botNodeId;
      mergeWrites.push({ pr: pr.number, actor: GONGSHU_APP.botLogin, sha: body.sha });
      return { status: 200, redirected: false, json: async () => ({ merged: true, sha: MERGE_SHA }) };
    }
    return { status: 404, redirected: false, json: async () => ({ message: 'not found' }) };
  };

  // Real Line B services (appsService + GitHubBotSetupService)
  const appsService = new GitHubAppsCredentialService({
    isolation: { platform: 'linux', mechanism: 'separate-os-user', verified: true },
    http: appsHttp,
    now: () => nowMs,
  });
  const botSetupService = new GitHubBotSetupService({
    appsService,
    http: appsHttp,
    now: () => nowMs,
  });

  // Narrow, frozen non-secret projection crossing the isolation boundary into Daemon!
  const trustedBotIdentitySource = createTrustedBotIdentitySourceFromHost({
    getBindingRefForProfile: (id) => botSetupService.getActiveBindingRefByProfile(id),
    getCommitIdentityForProfile: (id) => botSetupService.getCommitIdentityByProfile(id),
  });
  assert.deepEqual(Object.keys(trustedBotIdentitySource).sort(), [
    'getBindingRefForProfile',
    'getCommitIdentityForProfile',
  ]);
  assert.equal('appsService' in trustedBotIdentitySource, false);

  const githubUserService = createGitHubUserCredentialService({
    appClientId: 'Iv1.questBcHuman',
    isolationGuard: createPlatformIsolationGuard({
      platform: 'linux',
      verified: true,
      mechanism: 'os-isolated-service',
    }),
    sessionVerifier: {
      verifyHumanSession: (sid, iid) =>
        sessionActive && sid === currentSessionId && iid === initiatorId
          ? { sessionId: sid, initiatorId: iid, principalType: 'human', authenticatedAt: nowMs }
          : undefined,
    },
    promptChannel: { open: () => undefined, update: () => undefined },
    httpTransport: userHttp,
    clock: () => nowMs,
  });

  let mingjianProfileId = '';
  const appsAdapter = createGitHubAppsBrokerAdapter({
    appsService,
    githubMergeMethod: 'squash',
    resolveReviewerProfileId: () => mingjianProfileId,
  });

  const integrated = createGitHubIntegratedBroker({
    githubUserService,
    resolveHumanInitiatorId: (sid) => (sid === currentSessionId ? initiatorId : undefined),
    isolationGuard: {
      verify: () => ({ allowed: true, platform: 'linux', mode: 'os-isolated', highRiskVerified: true }),
    },
    callerVerifier: {
      verifyCaller: ({ sessionId, operation, executorProfileId }) =>
        operation === 'approve'
          ? {
              source: 'trusted-host-channel',
              actorKind: 'human',
              sessionId,
              humanId: HUMAN_ID,
              humanInteractionVerified: true,
              verifiedAtMs: nowMs,
            }
          : {
              source: 'trusted-host-channel',
              actorKind: 'daemon-executor',
              sessionId,
              executorProfileId,
              verifiedAtMs: nowMs,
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
          stored !== undefined && ['submitted', 'confirmed', 'merge_sent'].includes(stored.intent);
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
    reviewVerifier: appsAdapter.reviewVerifier,
    executorProvider: appsAdapter.executorProvider,
    grantJournal: new FileGrantJournal(path.join(dir, 'journal.json'), 'epoch-bc-1'),
    auditSink: { record: (ev) => audits.push(ev) },
    pollMs: 60_000,
    writeTimeoutMs: 5_000,
    now: () => nowMs,
  });

  // Real-Git-committing stub runtime that uses ONLY the task-scoped env from Daemon!
  const commitResults: Array<{ ok: boolean; sha?: string; ident?: string; error?: string }> = [];
  let commitCounter = 0;
  const gitCommitRuntime: AgentRuntime = {
    kind: 'codex',
    async start(task, _role, callbacks, threadId, _modelConfig, _channelTools, options) {
      const workCwd = task.cwd!;
      const gitEnv = { ...process.env, ...(options?.gitCommitIdentityEnv ?? {}) };
      callbacks.onExternalSessionId(threadId ?? `ext-bc-${Date.now()}`);
      callbacks.onStatus('idle', 'ready');
      return {
        isAlive: () => true,
        async sendTurn() {
          commitCounter += 1;
          fs.writeFileSync(path.join(workCwd, `change-${commitCounter}.txt`), `change ${commitCounter}\n`);
          execFileSync('git', ['add', `change-${commitCounter}.txt`], { cwd: workCwd, env: gitEnv });
          try {
            execFileSync('git', ['commit', '-q', '-m', `bot commit ${commitCounter}`], {
              cwd: workCwd,
              env: gitEnv,
              stdio: 'pipe',
            });
            const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workCwd, encoding: 'utf8' }).trim();
            const ident = execFileSync('git', ['log', '-1', '--format=%an|%ae|%cn|%ce'], {
              cwd: workCwd,
              encoding: 'utf8',
            }).trim();
            commitResults.push({ ok: true, sha, ident });
          } catch (err) {
            commitResults.push({ ok: false, error: String(err) });
          }
          return `turn-${commitCounter}`;
        },
        stop() {},
      };
    },
  };

  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    credentialsPath: path.join(dir, 'synthetic-creds.json'),
    runtimes: { codex: gitCommitRuntime },
    changeAccess: createChangeAccess(integrated.changeBroker),
    trustedBotIdentitySource,
  });
  const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
  t.after(async () => {
    client.disconnect();
    integrated.dispose();
    await daemon.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Resolve human session and bind human GitHub account via real Device Flow
  const humanSessions = (store as unknown as { db: { prepare: (sql: string) => { all: () => Array<{ id: string }> } } })
    .db.prepare('SELECT id FROM human_sessions WHERE revoked_at IS NULL').all();
  currentSessionId = humanSessions[0]!.id;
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
  await githubUserService.verifyRepositoryAccess({
    bindingId: completed.bindingRef!.bindingId,
    sessionId: currentSessionId,
    initiatorId,
    repository: REPO,
  });

  // Create Gongshu (executor) and Mingjian (reviewer) AgentProfiles
  const gongshu = await client.createProfile({ name: '公输', runtimeKind: 'codex' });
  const mingjian = await client.createProfile({ name: '明鉴', runtimeKind: 'acp' });
  mingjianProfileId = mingjian.id;

  // 1. Import & bind Gongshu + Mingjian via REAL Line B GitHubBotSetupService!
  const gongshuBound = await botSetupService.importAndBindExistingApp({
    profileId: gongshu.id,
    role: 'executor',
    pemSource: createTrustedPemImportFromBytes(Buffer.from(GONGSHU_PEM_1, 'utf8'), {
      sourceKind: 'host-file-dialog',
    }),
    expectedAppId: GONGSHU_APP.appId,
    expectedClientId: GONGSHU_APP.clientId,
    repositories: [{ fullName: REPO }],
  });
  assert.equal(gongshuBound.status, 'bound');
  const mingjianBound = await botSetupService.importAndBindExistingApp({
    profileId: mingjian.id,
    role: 'reviewer',
    pemSource: createTrustedPemImportFromBytes(Buffer.from(MINGJIAN_PEM_1, 'utf8'), {
      sourceKind: 'host-file-dialog',
    }),
    expectedAppId: MINGJIAN_APP.appId,
    expectedClientId: MINGJIAN_APP.clientId,
    repositories: [{ fullName: REPO }],
  });
  assert.equal(mingjianBound.status, 'bound');

  // Bind Quest project & OtherRepo project
  const project = await client.bindProject({ rootPath: repoDir, name: 'Quest' });
  const otherProject = await client.bindProject({ rootPath: otherRepoDir, name: 'OtherRepo' });

  // 2. Gongshu commits in temp Git repo -> real git log proves Bot Author & Committer, local config untouched!
  const task101 = await client.createTask({
    projectId: project.id,
    title: 'Task 101: Gongshu commit + Mingjian review + human merge',
    description: 'B+C E2E',
    members: [{ roleId: gongshu.id }],
  });
  await client.sendMessage(task101.id, {
    content: `@${gongshu.name} commit change 1`,
    targetRoleIds: [gongshu.id],
  });
  await waitUntil(() => commitResults.length === 1, 'gongshu real git commit');
  assert.equal(commitResults[0]!.ok, true);
  assert.equal(
    commitResults[0]!.ident,
    'quest-gongshu[bot]|82101+quest-gongshu[bot]@users.noreply.github.com|quest-gongshu[bot]|82101+quest-gongshu[bot]@users.noreply.github.com',
  );
  assert.equal(
    execFileSync('git', ['config', '--local', 'user.name'], { cwd: repoDir, encoding: 'utf8' }).trim(),
    'Personal Owner',
  );
  const headSha101 = commitResults[0]!.sha!;
  prs[101]!.headSha = headSha101;
  prs[102]!.headSha = headSha101;
  prs[103]!.headSha = headSha101;

  // 3. Mingjian publishes real independent review check for headSha101!
  await appsAdapter.publishIndependentReview({
    sessionId: currentSessionId,
    projectId: project.id,
    taskId: task101.id,
    executorProfileId: gongshu.id,
    version: {
      provider: 'github',
      origin: 'https://github.com',
      repository: REPO,
      repositoryId: REPO_NODE_ID,
      number: 101,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: headSha101,
    },
    conclusion: 'success',
    reviewSummary: '明鉴独立审查通过（B+C真实链路）',
    impactSummary: '项目合入身份与Bot绑定联调',
    assertSessionLive: () => undefined,
  });

  // 4. Human merge policy: approve_only -> 0 merges; explicit approve_and_merge -> human merges once + receipt!
  await client.updateProjectMergePolicy(project.id, { githubMergePolicy: { mode: 'human' } });
  const c101 = await client.trackChange({
    taskId: task101.id,
    url: `https://github.com/${REPO}/pull/101`,
    executorProfileId: gongshu.id,
    clientMsgId: 'bc-track-101',
  });
  const approvedOnly = await client.approveChange(c101.id, {
    expectedRevision: c101.revision,
    expectedHeadSha: headSha101,
    clientMsgId: 'bc-approve-only-101',
    action: 'approve_only',
    expectedMergeIdentityMode: 'human',
    expectedMergePolicyRevision: c101.mergePolicyRevision,
  });
  assert.equal(approvedOnly.status, 'pending');
  assert.equal(reviewWrites.length, 1);
  assert.equal(mergeWrites.length, 0);

  await client.approveChange(c101.id, {
    expectedRevision: approvedOnly.revision,
    expectedHeadSha: headSha101,
    clientMsgId: 'bc-approve-and-merge-101',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'human',
    expectedMergePolicyRevision: approvedOnly.mergePolicyRevision,
  });
  await waitUntil(() => store.getChange(c101.id)?.change.status === 'merged', 'PR 101 human merge');
  assert.equal(mergeWrites.length, 1);
  assert.equal(mergeWrites[0]!.actor, HUMAN_LOGIN);
  assert.equal(store.getTaskMessages(task101.id).filter((m) => m.content.includes(MERGE_SHA)).length, 1);

  // 5. Designated Bot merge policy: Gongshu merges PR 102 once via real installation token!
  await client.updateProjectMergePolicy(project.id, {
    githubMergePolicy: { mode: 'agent_profile', executorProfileId: gongshu.id },
  });
  const task102 = await client.createTask({
    projectId: project.id,
    title: 'Task 102: Designated Gongshu merge',
    description: 'Bot merge',
    members: [{ roleId: gongshu.id }],
  });
  await appsAdapter.publishIndependentReview({
    sessionId: currentSessionId,
    projectId: project.id,
    taskId: task102.id,
    executorProfileId: gongshu.id,
    version: {
      provider: 'github',
      origin: 'https://github.com',
      repository: REPO,
      repositoryId: REPO_NODE_ID,
      number: 102,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: headSha101,
    },
    conclusion: 'success',
    reviewSummary: '明鉴独立审查通过（PR 102）',
    impactSummary: '指定公输 Bot 合入验证',
    assertSessionLive: () => undefined,
  });
  const c102 = await client.trackChange({
    taskId: task102.id,
    url: `https://github.com/${REPO}/pull/102`,
    executorProfileId: gongshu.id,
    clientMsgId: 'bc-track-102',
  });
  await client.approveChange(c102.id, {
    expectedRevision: c102.revision,
    expectedHeadSha: headSha101,
    clientMsgId: 'bc-approve-102',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'agent_profile',
    expectedMergePolicyRevision: c102.mergePolicyRevision,
  });
  await waitUntil(() => store.getChange(c102.id)?.change.status === 'merged', 'PR 102 bot merge');
  assert.equal(mergeWrites.length, 2);
  assert.equal(mergeWrites[1]!.actor, GONGSHU_APP.botLogin);

  // 6. Rotate key -> unbind Gongshu -> commit fails closed (zero personal fallback!) & PR 103 merge blocks!
  const rotated = await botSetupService.rotateBindingKey({
    bindingId: gongshuBound.binding.bindingId,
    pemSource: createTrustedPemImportFromBytes(Buffer.from(GONGSHU_PEM_2, 'utf8'), {
      sourceKind: 'host-file-dialog',
    }),
    userConfirmedReplace: true,
  });
  assert.equal(rotated.status, 'rotated');
  assert.equal(rotated.binding.version, 2);

  const task103 = await client.createTask({
    projectId: project.id,
    title: 'Task 103: Unbind & headSha drift blocking',
    description: 'Security checks',
    members: [{ roleId: gongshu.id }],
  });
  await appsAdapter.publishIndependentReview({
    sessionId: currentSessionId,
    projectId: project.id,
    taskId: task103.id,
    executorProfileId: gongshu.id,
    version: {
      provider: 'github',
      origin: 'https://github.com',
      repository: REPO,
      repositoryId: REPO_NODE_ID,
      number: 103,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: headSha101,
    },
    conclusion: 'success',
    reviewSummary: '明鉴独立审查通过（PR 103）',
    impactSummary: '解绑阻断验证',
    assertSessionLive: () => undefined,
  });
  const c103 = await client.trackChange({
    taskId: task103.id,
    url: `https://github.com/${REPO}/pull/103`,
    executorProfileId: gongshu.id,
    clientMsgId: 'bc-track-103',
  });
  await client.approveChange(c103.id, {
    expectedRevision: c103.revision,
    expectedHeadSha: headSha101,
    clientMsgId: 'bc-approve-103',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'agent_profile',
  });

  // Unbind Gongshu via real Line B unbindBinding!
  const unbound = botSetupService.unbindBinding(rotated.binding.bindingId);
  assert.equal(unbound.status, 'unbound');

  // Sending a commit turn to task101 MUST rebuild handle fail-closed -> git commit fails (never uses Personal Owner!).
  await client.sendMessage(task101.id, {
    content: `@${gongshu.name} commit after unbind must fail closed`,
    targetRoleIds: [gongshu.id],
  });
  await waitUntil(() => commitResults.length === 2, 'commit blocked after unbind');
  assert.equal(commitResults[1]!.ok, false);

  // Checks pass on PR 103 after Gongshu unbound -> merge MUST block with zero fallback to human!
  prs[103]!.checks = 'SUCCESS';
  const blocked103 = await client.refreshChange(c103.id);
  assert.equal(blocked103.status, 'blocked');
  assert.equal(mergeWrites.length, 2);

  // Wrong repository (task under OtherRepo) -> commit also fails closed!
  const wrongRepoTask = await client.createTask({
    projectId: otherProject.id,
    title: 'Wrong repo task',
    description: 'Unauthorized repo',
    members: [{ roleId: gongshu.id }],
  });
  await client.sendMessage(wrongRepoTask.id, {
    content: `@${gongshu.name} commit in unauthorized repo`,
    targetRoleIds: [gongshu.id],
  });
  await waitUntil(() => commitResults.length === 3, 'commit blocked in wrong repo');
  assert.equal(commitResults[2]!.ok, false);

  // Verify zero secret leakage in all broker audits!
  for (const ev of audits) {
    assert.equal(containsSecretMaterial(JSON.stringify(ev)), false);
  }
});

test('B+C negative security matrix: new commit drift, reviewer permission revocation, and revoked session all block with zero writes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-bc-neg-'));
  const repoDir = path.join(dir, 'Quest');
  const headShaV1 = initTempGitRepo(repoDir, `https://github.com/${REPO}.git`);
  const headShaV2 = 'e'.repeat(40);
  const store = new QuestStore({ dbPath: path.join(dir, 'quest.db') });
  let nowMs = 1_700_000_000_000;
  let currentSessionId = '';
  let sessionActive = true;
  const initiatorId = 'bc-neg-initiator';
  const mergeWrites: number[] = [];

  const prState = {
    headSha: headShaV1,
    checks: 'PENDING' as 'PENDING' | 'SUCCESS',
    approved: false,
  };
  const checkRuns = new Map<string, Array<Record<string, unknown>>>();

  const userHttp: GitHubHttpTransport = async (req: UserHttpRequest) => {
    if (req.url === 'https://github.com/login/device/code') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          device_code: 'dev-neg-1',
          user_code: 'NEGT-2026',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        }),
      };
    }
    if (req.url === 'https://github.com/login/oauth/access_token') {
      return { status: 200, redirected: false, json: async () => ({ access_token: USER_TOKEN, token_type: 'bearer', scope: '' }) };
    }
    if (req.url === 'https://api.github.com/user') {
      return { status: 200, redirected: false, json: async () => ({ node_id: HUMAN_ID, login: HUMAN_LOGIN, type: 'User' }) };
    }
    if (req.url === `https://api.github.com/repos/${REPO}`) {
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
    if (req.url === 'https://api.github.com/graphql') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          data: {
            repository: {
              id: REPO_NODE_ID,
              nameWithOwner: REPO,
              pullRequest: {
                number: 201,
                title: 'PR 201 negative checks',
                state: 'OPEN',
                isDraft: false,
                baseRefName: 'main',
                baseRef: { target: { oid: BASE_SHA } },
                headRefOid: prState.headSha,
                author: { id: GONGSHU_APP.botNodeId },
                mergedAt: null,
                mergedBy: null,
                mergeCommit: null,
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'CLEAN',
                reviewDecision: prState.approved ? 'APPROVED' : 'REVIEW_REQUIRED',
                latestOpinionatedReviews: {
                  pageInfo: { hasNextPage: false },
                  nodes: prState.approved
                    ? [{ state: 'APPROVED', author: { __typename: 'User', login: HUMAN_LOGIN, id: HUMAN_ID }, commit: { oid: prState.headSha } }]
                    : [],
                },
                commits: { nodes: [{ commit: { oid: prState.headSha, statusCheckRollup: { state: prState.checks } } }] },
              },
            },
          },
        }),
      };
    }
    if (req.url.endsWith('/reviews') && req.method === 'POST') {
      prState.approved = true;
      return { status: 200, redirected: false, json: async () => ({ id: 1, state: 'APPROVED' }) };
    }
    if (req.url.endsWith('/merge') && req.method === 'PUT') {
      mergeWrites.push(1);
      return { status: 200, redirected: false, json: async () => ({ merged: true, sha: MERGE_SHA }) };
    }
    return { status: 404, redirected: false, json: async () => ({ message: 'not found' }) };
  };

  const appsHttp: AppsHttpClient = async (req: AppsHttpRequest) => {
    const token = req.headers.Authorization?.replace(/^Bearer\s+/i, '') ?? '';
    let isMingjian = token === MINGJIAN_APP.token;
    if (!isMingjian && token.includes('.')) {
      try {
        const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { iss?: unknown };
        isMingjian = String(payload.iss) === String(MINGJIAN_APP.appId) || String(payload.iss) === MINGJIAN_APP.clientId;
      } catch {
        // ignore
      }
    }
    const app = isMingjian ? MINGJIAN_APP : GONGSHU_APP;
    const perms = isMingjian
      ? { checks: 'write', pull_requests: 'read', contents: 'read', metadata: 'read' }
      : { contents: 'write', pull_requests: 'write', metadata: 'read' };
    if (req.url === 'https://api.github.com/app') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: app.appId,
          node_id: app.appNodeId,
          client_id: app.clientId,
          slug: app.slug,
          name: app.name,
          owner: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' },
          permissions: perms,
        }),
      };
    }
    if (req.url === 'https://api.github.com/app/installations') {
      return {
        status: 200,
        redirected: false,
        json: async () => ([{
          id: app.installationId,
          app_id: app.appId,
          app_slug: app.slug,
          target_type: 'User',
          account: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' },
          repository_selection: 'selected',
          permissions: perms,
        }]),
      };
    }
    if (req.url === `https://api.github.com/users/${app.slug}%5Bbot%5D`) {
      return { status: 200, redirected: false, json: async () => ({ id: app.botId, node_id: app.botNodeId, login: app.botLogin, type: 'Bot' }) };
    }
    if (req.url === `https://api.github.com/app/installations/${app.installationId}`) {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: app.installationId,
          app_id: app.appId,
          app_slug: app.slug,
          target_type: 'User',
          account: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' },
          repository_selection: 'selected',
          permissions: perms,
        }),
      };
    }
    if (req.url === 'https://api.github.com/installation/repositories') {
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          total_count: 1,
          repositories: [{ id: REPO_NUMERIC_ID, node_id: REPO_NODE_ID, full_name: REPO, private: false, owner: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' } }],
        }),
      };
    }
    if (req.url.endsWith('/access_tokens')) {
      return {
        status: 201,
        redirected: false,
        json: async () => ({
          token: app.token,
          expires_at: new Date(nowMs + 600_000).toISOString(),
          repository_selection: 'selected',
          permissions: perms,
          repositories: [{ id: REPO_NUMERIC_ID, node_id: REPO_NODE_ID, full_name: REPO, private: false, owner: { login: 'iwishwp', id: 100, node_id: 'U_kgDOOwnerAcct1', type: 'User' } }],
        }),
      };
    }
    if (req.url === `https://api.github.com/repos/${REPO}/check-runs` && req.method === 'POST') {
      const body = JSON.parse(req.body ?? '{}') as Record<string, unknown>;
      const sha = String(body.head_sha);
      const entry = {
        id: 700,
        name: body.name,
        status: 'completed',
        conclusion: body.conclusion,
        head_sha: sha,
        external_id: body.external_id,
        completed_at: '2026-12-30T08:30:00Z',
        app: { id: MINGJIAN_APP.appId, node_id: MINGJIAN_APP.appNodeId, slug: MINGJIAN_APP.slug, name: MINGJIAN_APP.name },
        output: body.output,
      };
      checkRuns.set(sha, [entry]);
      return { status: 201, redirected: false, json: async () => entry };
    }
    const getMatch = req.url.match(/\/commits\/([0-9a-f]{40})\/check-runs/);
    if (getMatch) {
      const runs = checkRuns.get(getMatch[1]!) ?? [];
      return { status: 200, redirected: false, json: async () => ({ total_count: runs.length, check_runs: runs }) };
    }
    if (req.url.endsWith('/merge') && req.method === 'PUT') {
      mergeWrites.push(1);
      return { status: 200, redirected: false, json: async () => ({ merged: true, sha: MERGE_SHA }) };
    }
    return { status: 404, redirected: false, json: async () => ({ message: 'not found' }) };
  };

  const appsService = new GitHubAppsCredentialService({
    isolation: { platform: 'linux', mechanism: 'separate-os-user', verified: true },
    http: appsHttp,
    now: () => nowMs,
  });
  const botSetupService = new GitHubBotSetupService({ appsService, http: appsHttp, now: () => nowMs });
  const githubUserService = createGitHubUserCredentialService({
    appClientId: 'Iv1.questNegHuman',
    isolationGuard: createPlatformIsolationGuard({ platform: 'linux', verified: true, mechanism: 'os-isolated-service' }),
    sessionVerifier: {
      verifyHumanSession: (sid, iid) =>
        sessionActive && sid === currentSessionId && iid === initiatorId
          ? { sessionId: sid, initiatorId: iid, principalType: 'human', authenticatedAt: nowMs }
          : undefined,
    },
    promptChannel: { open: () => undefined, update: () => undefined },
    httpTransport: userHttp,
    clock: () => nowMs,
  });

  let mingjianProfileId = '';
  const appsAdapter = createGitHubAppsBrokerAdapter({
    appsService,
    githubMergeMethod: 'squash',
    resolveReviewerProfileId: () => mingjianProfileId,
  });
  const integrated = createGitHubIntegratedBroker({
    githubUserService,
    resolveHumanInitiatorId: (sid) => (sid === currentSessionId ? initiatorId : undefined),
    isolationGuard: { verify: () => ({ allowed: true, platform: 'linux', mode: 'os-isolated', highRiskVerified: true }) },
    callerVerifier: {
      verifyCaller: ({ sessionId, operation, executorProfileId }) =>
        operation === 'approve'
          ? { source: 'trusted-host-channel', actorKind: 'human', sessionId, humanId: HUMAN_ID, humanInteractionVerified: true, verifiedAtMs: nowMs }
          : { source: 'trusted-host-channel', actorKind: 'daemon-executor', sessionId, executorProfileId, verifiedAtMs: nowMs },
    },
    sessionProvider: {
      getSession: (sid) =>
        sessionActive && sid === currentSessionId ? { sessionId: sid, humanId: HUMAN_ID, humanLogin: HUMAN_LOGIN, active: true } : undefined,
    },
    taskProvider: {
      getTask: (projectId, taskId) => {
        const task = store.getTask(taskId);
        const project = store.getProject(projectId);
        if (!task || !project || task.projectId !== projectId) return undefined;
        const stored = store.listChanges().find((r) => r.change.taskId === taskId);
        const explicitHumanMergeAuthorized =
          stored !== undefined && ['submitted', 'confirmed', 'merge_sent'].includes(stored.intent);
        return {
          projectId,
          taskId,
          provider: 'github',
          repository: REPO,
          repositoryId: REPO_NODE_ID,
          pinnedExecutorProfileId: stored?.change.executorProfileId ?? task.memberProfiles?.[0]?.id ?? '',
          mergeIdentityMode: project.githubMergePolicy?.mode ?? 'agent_profile',
          mergePolicyRevision: project.githubMergePolicyRevision ?? 0,
          active: true,
          humanDecisionApprovedHeadSha: stored?.change.headSha,
          humanMergeAuthorizedHeadSha: explicitHumanMergeAuthorized ? stored?.change.headSha : undefined,
          humanDecisionRevoked: stored?.change.status === 'blocked',
        };
      },
    },
    reviewVerifier: appsAdapter.reviewVerifier,
    executorProvider: appsAdapter.executorProvider,
    grantJournal: new FileGrantJournal(path.join(dir, 'journal.json'), 'epoch-neg-1'),
    pollMs: 60_000,
    writeTimeoutMs: 5_000,
    now: () => nowMs,
  });

  const daemon = await startTestDaemonServer({
    store,
    port: 0,
    credentialsPath: path.join(dir, 'synthetic-creds.json'),
    changeAccess: createChangeAccess(integrated.changeBroker),
  });
  const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });
  t.after(async () => {
    client.disconnect();
    integrated.dispose();
    await daemon.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const humanSessions = (store as unknown as { db: { prepare: (sql: string) => { all: () => Array<{ id: string }> } } })
    .db.prepare('SELECT id FROM human_sessions WHERE revoked_at IS NULL').all();
  currentSessionId = humanSessions[0]!.id;
  const started = await githubUserService.startAuthorization({
    sessionId: currentSessionId,
    initiatorId,
    expectedAccount: { login: HUMAN_LOGIN, humanId: HUMAN_ID },
  });
  nowMs += 6_000;
  const done = await githubUserService.pollAuthorization({ flowId: started.flowId, sessionId: currentSessionId, initiatorId });
  await githubUserService.verifyRepositoryAccess({
    bindingId: done.bindingRef!.bindingId,
    sessionId: currentSessionId,
    initiatorId,
    repository: REPO,
  });

  const gongshu = await client.createProfile({ name: '公输', runtimeKind: 'codex' });
  const mingjian = await client.createProfile({ name: '明鉴', runtimeKind: 'acp' });
  mingjianProfileId = mingjian.id;
  const mingjianBound = await botSetupService.importAndBindExistingApp({
    profileId: mingjian.id,
    role: 'reviewer',
    pemSource: createTrustedPemImportFromBytes(Buffer.from(MINGJIAN_PEM_1, 'utf8'), { sourceKind: 'host-file-dialog' }),
    expectedAppId: MINGJIAN_APP.appId,
    expectedClientId: MINGJIAN_APP.clientId,
    repositories: [{ fullName: REPO }],
  });
  assert.equal(mingjianBound.status, 'bound');

  const project = await client.bindProject({ rootPath: repoDir, name: 'Quest' });
  await client.updateProjectMergePolicy(project.id, { githubMergePolicy: { mode: 'human' } });
  const task = await client.createTask({
    projectId: project.id,
    title: 'Negative matrix task',
    description: 'drift + revoke',
    members: [{ roleId: gongshu.id }],
  });
  await appsAdapter.publishIndependentReview({
    sessionId: currentSessionId,
    projectId: project.id,
    taskId: task.id,
    executorProfileId: gongshu.id,
    version: {
      provider: 'github',
      origin: 'https://github.com',
      repository: REPO,
      repositoryId: REPO_NODE_ID,
      number: 201,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: headShaV1,
    },
    conclusion: 'success',
    reviewSummary: 'Mingjian ok',
    impactSummary: 'Test',
    assertSessionLive: () => undefined,
  });

  const tracked = await client.trackChange({
    taskId: task.id,
    url: `https://github.com/${REPO}/pull/201`,
    executorProfileId: gongshu.id,
    clientMsgId: 'neg-track-1',
  });
  await client.approveChange(tracked.id, {
    expectedRevision: tracked.revision,
    expectedHeadSha: headShaV1,
    clientMsgId: 'neg-approve-1',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'human',
  });

  // 1. New commit (headSha drift) -> blocks merge as stale with 0 writes!
  prState.headSha = headShaV2;
  prState.checks = 'SUCCESS';
  const stale = await client.refreshChange(tracked.id);
  assert.equal(stale.status, 'stale');
  assert.equal(mergeWrites.length, 0);

  // 2. Reviewer binding revoked -> blocks tracking/approving with 0 writes!
  prState.headSha = headShaV1;
  botSetupService.unbindBinding(mingjianBound.binding.bindingId);
  const retrackedNoReview = await client.trackChange({
    taskId: task.id,
    url: `https://github.com/${REPO}/pull/201`,
    executorProfileId: gongshu.id,
    clientMsgId: 'neg-retrack-noreview',
  });
  assert.equal(retrackedNoReview.independentReview, 'unknown');
  const blockedNoReview = await client.approveChange(retrackedNoReview.id, {
    expectedRevision: retrackedNoReview.revision,
    expectedHeadSha: headShaV1,
    clientMsgId: 'neg-approve-noreview',
    action: 'approve_and_merge',
    expectedMergeIdentityMode: 'human',
  });
  assert.equal(blockedNoReview.status, 'blocked');
  assert.equal(mergeWrites.length, 0);

  // 3. Revoked human session -> rejected!
  sessionActive = false;
  integrated.revokeSession(currentSessionId);
  await assert.rejects(
    client.trackChange({
      taskId: task.id,
      url: `https://github.com/${REPO}/pull/201`,
      executorProfileId: gongshu.id,
      clientMsgId: 'neg-track-revoked-session',
    }),
    /403/,
  );
  assert.equal(mergeWrites.length, 0);
});
