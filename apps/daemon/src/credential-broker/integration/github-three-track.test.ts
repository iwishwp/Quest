import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { createChangeAccess } from '../../change-providers/access.js';
import { QUEST_PULL_QUERY } from '../../change-providers/github.js';
import {
  containsSecretMaterial,
  FileGrantJournal,
  MemoryGrantJournal,
  type BrokerAuditEvent,
  type IsolationGuard,
} from '../core/index.js';
import {
  createTrustedPemImportFromBytes,
  GitHubAppsCredentialService,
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
} from './index.js';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const REPO = 'org/repo';
const REPO_NUMERIC_ID = 1001;
const REPO_NODE_ID = 'R_kgDOThreeTrack1';
const HUMAN_ID = 'U_kgDOAliceThree1';

const GONGSHU_APP = {
  appId: 90101,
  appNodeId: 'APP_gongshu_1',
  clientId: 'Iv1.gongshuApp1',
  slug: 'quest-gongshu',
  name: 'Quest Gongshu',
  botId: 80101,
  botNodeId: 'BOT_gongshu_1',
  botLogin: 'quest-gongshu[bot]',
  installationId: 70101,
};

const MINGJIAN_APP = {
  appId: 90202,
  appNodeId: 'APP_mingjian_2',
  clientId: 'Iv1.mingjianApp2',
  slug: 'quest-mingjian',
  name: 'Quest Mingjian',
  botId: 80202,
  botNodeId: 'BOT_mingjian_2',
  botLogin: 'quest-mingjian[bot]',
  installationId: 70202,
};

const MINGJIAN2_APP = {
  appId: 90303,
  appNodeId: 'APP_mingjian_3',
  clientId: 'Iv1.mingjianApp3',
  slug: 'quest-mingjian-alt',
  name: 'Quest Mingjian Alt',
  botId: 80303,
  botNodeId: 'BOT_mingjian_3',
  botLogin: 'quest-mingjian-alt[bot]',
  installationId: 70303,
};

// Generate synthetic RSA-2048 PEMs once for the test file (never real keys).
const GONGSHU_PEM = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

const MINGJIAN_PEM = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

const MINGJIAN2_PEM = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

interface SyntheticCheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: 'completed' | 'in_progress' | 'queued';
  conclusion: string | null;
  external_id: string;
  output: { title: string; summary: string; text: string };
  app: { id: number; node_id: string; slug: string };
}

function createThreeTrackHarness(options?: {
  journal?: FileGrantJournal | MemoryGrantJournal;
  brokerEpochId?: string;
  enableIsolation?: boolean;
  grantTtlMs?: number;
}) {
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const advance = (ms: number) => { clock += ms; };

  const userHttpCalls: UserHttpRequest[] = [];
  const appHttpCalls: AppsHttpRequest[] = [];
  const brokerAudits: BrokerAuditEvent[] = [];

  let userTokenSeq = 0;
  let installTokenSeq = 0;
  let checkRunSeq = 500;
  const validUserTokens = new Set<string>();
  const installTokens = new Map<string, { app: typeof GONGSHU_APP; permissions: Record<string, string> }>();
  const checkRuns: SyntheticCheckRun[] = [];

  const platform = {
    headSha: HEAD_SHA,
    title: 'M3.6.6 Three-Track Integrated PR',
    approved: false,
    merged: false,
    disconnectNextMerge: false,
    failNextUserIdentifyWith401: false,
    onAccessTokenMint: undefined as (() => void) | undefined,
    onReviewReply: undefined as (() => void) | undefined,
  };

  const sessionState = {
    sessionId: 'sess-human-3t',
    initiatorId: 'init-alice-3t',
    humanId: HUMAN_ID,
    humanLogin: 'alice',
    active: true,
  };

  const taskState = {
    projectId: 'proj-3t',
    taskId: 'task-3t',
    provider: 'github' as const,
    repository: REPO,
    repositoryId: REPO_NODE_ID,
    pinnedExecutorProfileId: 'gongshu',
    reviewerProfileId: 'mingjian',
    active: true,
    humanDecisionApprovedHeadSha: undefined as string | undefined,
    humanDecisionRevoked: false,
  };

  const userHttp: GitHubHttpTransport = async (req) => {
    userHttpCalls.push(req);
    const parsed = new URL(req.url);

    if (req.method === 'POST' && parsed.href === 'https://github.com/login/device/code') {
      return {
        status: 200,
        redirected: false,
        async json() {
          return {
            device_code: `dev_3t_${userTokenSeq + 1}`,
            user_code: 'THRE-3333',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 5,
          };
        },
      };
    }

    if (req.method === 'POST' && parsed.href === 'https://github.com/login/oauth/access_token') {
      userTokenSeq += 1;
      const tok = `gho_threeTrackUserTok${userTokenSeq}abcdefgh`;
      validUserTokens.add(tok);
      return {
        status: 200,
        redirected: false,
        async json() {
          return { access_token: tok, token_type: 'bearer', scope: 'repo', expires_in: 28800 };
        },
      };
    }

    const auth = req.headers.Authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
    if (!validUserTokens.has(token)) {
      return { status: 401, redirected: false, async json() { return { message: 'Bad credentials' }; } };
    }

    if (req.method === 'GET' && parsed.href === 'https://api.github.com/user') {
      if (platform.failNextUserIdentifyWith401) {
        platform.failNextUserIdentifyWith401 = false;
        return { status: 401, redirected: false, async json() { return { message: 'Unauthorized' }; } };
      }
      return { status: 200, redirected: false, async json() { return { node_id: HUMAN_ID, login: 'alice', type: 'User' }; } };
    }

    if (req.method === 'GET' && parsed.href === `https://api.github.com/repos/${REPO}`) {
      return {
        status: 200,
        redirected: false,
        async json() {
          return {
            node_id: REPO_NODE_ID,
            full_name: REPO,
            archived: false,
            disabled: false,
            permissions: { admin: false, maintain: false, push: true, triage: false, pull: true },
          };
        },
      };
    }

    if (req.method === 'POST' && parsed.href === 'https://api.github.com/graphql') {
      const parsedBody = JSON.parse(req.body ?? '{}') as { query?: string };
      assert.equal(parsedBody.query, QUEST_PULL_QUERY);
      return {
        status: 200,
        redirected: false,
        async json() {
          return {
            data: {
              repository: {
                id: REPO_NODE_ID,
                nameWithOwner: REPO,
                pullRequest: {
                  number: 42,
                  title: platform.title,
                  state: platform.merged ? 'MERGED' : 'OPEN',
                  isDraft: false,
                  baseRefName: 'main',
                  baseRef: { target: { oid: BASE_SHA } },
                  headRefOid: platform.headSha,
                  author: { id: 'U_author_other' },
                  mergedAt: platform.merged ? '2026-12-29T09:15:00Z' : null,
                  mergedBy: platform.merged ? { id: GONGSHU_APP.botNodeId, login: GONGSHU_APP.botLogin } : null,
                  mergeCommit: platform.merged ? { oid: MERGE_SHA } : null,
                  mergeable: 'MERGEABLE',
                  mergeStateStatus: 'CLEAN',
                  reviewDecision: platform.approved ? 'APPROVED' : 'REVIEW_REQUIRED',
                  latestOpinionatedReviews: {
                    pageInfo: { hasNextPage: false },
                    nodes: platform.approved
                      ? [{
                        state: 'APPROVED',
                        author: { __typename: 'User', id: HUMAN_ID, login: 'alice' },
                        commit: { oid: platform.headSha },
                      }]
                      : [],
                  },
                  commits: {
                    nodes: [{ commit: { oid: platform.headSha, statusCheckRollup: { state: 'SUCCESS' } } }],
                  },
                },
              },
            },
          };
        },
      };
    }

    if (req.method === 'POST' && parsed.href === `https://api.github.com/repos/${REPO}/pulls/42/reviews`) {
      platform.approved = true;
      return { status: 200, redirected: false, async json() { return { id: 1, state: 'APPROVED' }; } };
    }

    throw new Error(`unexpected user HTTP: ${req.method} ${req.url}`);
  };

  function decodeJwtIssuer(jwt: string): string {
    const parts = jwt.split('.');
    assert.equal(parts.length, 3);
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { iss?: string | number };
    return String(payload.iss ?? '');
  }

  function appMetaByIssuer(iss: string) {
    if (iss === String(GONGSHU_APP.appId) || iss === GONGSHU_APP.clientId) return GONGSHU_APP;
    if (iss === String(MINGJIAN_APP.appId) || iss === MINGJIAN_APP.clientId) return MINGJIAN_APP;
    if (iss === String(MINGJIAN2_APP.appId) || iss === MINGJIAN2_APP.clientId) return MINGJIAN2_APP;
    throw new Error(`unknown app issuer ${iss}`);
  }

  const appHttp: AppsHttpClient = async (req) => {
    appHttpCalls.push(req);
    const parsed = new URL(req.url);
    const auth = req.headers.Authorization ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';

    // JWT-authenticated App metadata & installation endpoints
    if (req.method === 'GET' && parsed.pathname === '/app') {
      const app = appMetaByIssuer(decodeJwtIssuer(bearer));
      const permissions = app === GONGSHU_APP
        ? { contents: 'write', pull_requests: 'write', metadata: 'read' }
        : { checks: 'write', pull_requests: 'read', metadata: 'read' };
      return {
        status: 200,
        redirected: false,
        async json() {
          return {
            id: app.appId,
            node_id: app.appNodeId,
            client_id: app.clientId,
            slug: app.slug,
            name: app.name,
            owner: { id: 1, node_id: 'ORG_quest', login: 'org', type: 'Organization' },
            permissions,
          };
        },
      };
    }

    if (req.method === 'GET' && parsed.pathname.startsWith('/users/')) {
      const slug = decodeURIComponent(parsed.pathname.slice('/users/'.length));
      const app = slug === `${GONGSHU_APP.slug}[bot]`
        ? GONGSHU_APP
        : slug === `${MINGJIAN2_APP.slug}[bot]`
          ? MINGJIAN2_APP
          : MINGJIAN_APP;
      return {
        status: 200,
        redirected: false,
        async json() {
          return { id: app.botId, node_id: app.botNodeId, login: app.botLogin, type: 'Bot' };
        },
      };
    }

    if (req.method === 'GET' && /^\/app\/installations\/\d+$/.test(parsed.pathname)) {
      const app = appMetaByIssuer(decodeJwtIssuer(bearer));
      const permissions = app === GONGSHU_APP
        ? { contents: 'write', pull_requests: 'write', metadata: 'read' }
        : { checks: 'write', pull_requests: 'read', metadata: 'read' };
      return {
        status: 200,
        redirected: false,
        async json() {
          return {
            id: app.installationId,
            app_id: app.appId,
            app_slug: app.slug,
            suspended_at: null,
            repository_selection: 'selected',
            account: { id: 1, node_id: 'ORG_quest', login: 'org', type: 'Organization' },
            permissions,
          };
        },
      };
    }

    if (req.method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(parsed.pathname)) {
      const app = appMetaByIssuer(decodeJwtIssuer(bearer));
      platform.onAccessTokenMint?.();
      installTokenSeq += 1;
      const body = JSON.parse(req.body ?? '{}') as { permissions?: Record<string, string> };
      const token = `ghs_threeTrackInstTok${installTokenSeq}abcdefgh`;
      installTokens.set(token, { app, permissions: body.permissions ?? {} });
      return {
        status: 201,
        redirected: false,
        async json() {
          return {
            token,
            expires_at: new Date(now() + 3600_000).toISOString(),
            permissions: { metadata: 'read', ...(body.permissions ?? {}) },
            repository_selection: 'selected',
            repositories: [{
              id: REPO_NUMERIC_ID,
              node_id: REPO_NODE_ID,
              full_name: REPO,
              owner: { id: 1, node_id: 'ORG_quest', login: 'org', type: 'Organization' },
            }],
          };
        },
      };
    }

    // Installation-token authenticated endpoints
    const inst = installTokens.get(bearer);
    if (!inst) {
      return { status: 401, redirected: false, async json() { return { message: 'Bad installation token' }; } };
    }

    if (req.method === 'GET' && parsed.pathname === '/installation/repositories') {
      return {
        status: 200,
        redirected: false,
        async json() {
          return {
            total_count: 1,
            repositories: [{
              id: REPO_NUMERIC_ID,
              node_id: REPO_NODE_ID,
              full_name: REPO,
              owner: { id: 1, node_id: 'ORG_quest', login: 'org', type: 'Organization' },
            }],
          };
        },
      };
    }

    if (req.method === 'POST' && parsed.pathname === `/repos/${REPO}/check-runs`) {
      const body = JSON.parse(req.body ?? '{}') as {
        name: string;
        head_sha: string;
        status: 'completed';
        conclusion: string;
        external_id: string;
        output: { title: string; summary: string; text: string };
      };
      checkRunSeq += 1;
      const created: SyntheticCheckRun = {
        id: checkRunSeq,
        name: body.name,
        head_sha: body.head_sha,
        status: body.status,
        conclusion: body.conclusion,
        external_id: body.external_id,
        output: body.output,
        app: { id: inst.app.appId, node_id: inst.app.appNodeId, slug: inst.app.slug },
      };
      checkRuns.push(created);
      return {
        status: 201,
        redirected: false,
        async json() {
          return {
            id: created.id,
            html_url: `https://github.com/${REPO}/runs/${created.id}`,
            head_sha: created.head_sha,
            conclusion: created.conclusion,
          };
        },
      };
    }

    if (req.method === 'GET' && parsed.pathname.startsWith(`/repos/${REPO}/commits/`) && parsed.pathname.endsWith('/check-runs')) {
      const sha = parsed.pathname.split('/')[5];
      const checkName = parsed.searchParams.get('check_name');
      const matching = checkRuns.filter(r => r.head_sha === sha && (!checkName || r.name === checkName));
      return {
        status: 200,
        redirected: false,
        async json() {
          platform.onReviewReply?.();
          return { total_count: matching.length, check_runs: matching };
        },
      };
    }

    if (req.method === 'PUT' && parsed.pathname === `/repos/${REPO}/pulls/42/merge`) {
      if (platform.disconnectNextMerge) {
        platform.disconnectNextMerge = false;
        throw new Error(`ECONNRESET during merge Bearer ${bearer}`);
      }
      platform.merged = true;
      return { status: 200, redirected: false, async json() { return { merged: true, sha: MERGE_SHA }; } };
    }

    throw new Error(`unexpected app HTTP: ${req.method} ${req.url}`);
  };

  const enableIsolation = options?.enableIsolation ?? true;
  const trackAIsolation: IsolationGuard | undefined = enableIsolation
    ? {
      verify: () => ({
        allowed: true,
        platform: 'linux',
        mode: 'os-isolated',
        highRiskVerified: false,
      }),
    }
    : undefined;

  const trackBIsolation = enableIsolation
    ? createPlatformIsolationGuard({
      platform: 'linux',
      mechanism: 'linux-systemd-user-isolated',
      verified: true,
    })
    : undefined;

  const trackCIsolation = enableIsolation
    ? { platform: 'linux', mechanism: 'separate-os-user' as const, verified: true }
    : { platform: 'linux', mechanism: 'none' as const, verified: false };

  const githubUserService = createGitHubUserCredentialService({
    appClientId: 'Iv1.questHumanApp3T',
    isolationGuard: trackBIsolation,
    sessionVerifier: {
      verifyHumanSession(sessionId, initiatorId) {
        if (!sessionState.active || sessionId !== sessionState.sessionId || initiatorId !== sessionState.initiatorId) {
          return undefined;
        }
        return {
          sessionId,
          initiatorId,
          principalType: 'human',
          authenticatedAt: 1_699_999_000_000,
        };
      },
    },
    promptChannel: { open: () => {}, update: () => {} },
    httpTransport: userHttp,
    clock: now,
  });

  const appsService = new GitHubAppsCredentialService({
    isolation: trackCIsolation,
    http: appHttp,
    now,
  });

  const appsAdapter = createGitHubAppsBrokerAdapter({
    appsService,
    githubMergeMethod: 'squash',
    resolveReviewerProfileId: ({ projectId, taskId }) =>
      projectId === taskState.projectId && taskId === taskState.taskId ? taskState.reviewerProfileId : undefined,
  });

  const journal = options?.journal ?? new MemoryGrantJournal(options?.brokerEpochId ?? 'epoch-3t-1');

  const buildBroker = (overrideJournal = journal, epochId = options?.brokerEpochId ?? 'epoch-3t-1') =>
    createGitHubIntegratedBroker({
      githubUserService,
      resolveHumanInitiatorId: sid => (sid === sessionState.sessionId ? sessionState.initiatorId : undefined),
      isolationGuard: trackAIsolation,
      callerVerifier: {
        verifyCaller({ operation }) {
          if (operation === 'merge') {
            return {
              source: 'kernel-peer-cred',
              actorKind: 'daemon-executor',
              peerProcessId: 4001,
              executorProfileId: taskState.pinnedExecutorProfileId,
              verifiedAtMs: now(),
            };
          }
          return {
            source: 'trusted-host-channel',
            actorKind: 'human',
            peerProcessId: 2001,
            sessionId: sessionState.sessionId,
            humanId: sessionState.humanId,
            humanInteractionVerified: true,
            verifiedAtMs: now(),
          };
        },
      },
      sessionProvider: {
        getSession: sid => (sid === sessionState.sessionId ? { ...sessionState } : undefined),
      },
      taskProvider: {
        getTask: (pid, tid) => (pid === taskState.projectId && tid === taskState.taskId ? { ...taskState } : undefined),
      },
      reviewVerifier: appsAdapter.reviewVerifier,
      executorProvider: appsAdapter.executorProvider,
      grantJournal: overrideJournal,
      auditSink: { record: e => brokerAudits.push(e) },
      brokerEpochId: epochId,
      grantTtlMs: options?.grantTtlMs,
      now,
    });

  const integrated = buildBroker();

  async function bindAllThreePrincipals() {
    // 1. Human via Track B Device Flow
    const started = await githubUserService.startAuthorization({
      sessionId: sessionState.sessionId,
      initiatorId: sessionState.initiatorId,
      repository: REPO,
    });
    advance(6_000);
    const done = await githubUserService.pollAuthorization({
      flowId: started.flowId,
      sessionId: sessionState.sessionId,
      initiatorId: sessionState.initiatorId,
    });
    assert.equal(done.state, 'completed');

    // 2. Gongshu (executor) via Track C synthetic RSA PEM
    const gongshu = await appsService.importAndBind({
      profileId: 'gongshu',
      role: 'executor',
      pemSource: createTrustedPemImportFromBytes(Buffer.from(GONGSHU_PEM, 'utf8'), { sourceKind: 'host-file-dialog' }),
      target: {
        expectedAppId: GONGSHU_APP.appId,
        expectedClientId: GONGSHU_APP.clientId,
        installationId: GONGSHU_APP.installationId,
        repositories: [{ fullName: REPO, id: REPO_NUMERIC_ID, nodeId: REPO_NODE_ID }],
      },
    });

    // 3. Mingjian (reviewer) via Track C separate synthetic RSA PEM
    const mingjian = await appsService.importAndBind({
      profileId: 'mingjian',
      role: 'reviewer',
      pemSource: createTrustedPemImportFromBytes(Buffer.from(MINGJIAN_PEM, 'utf8'), { sourceKind: 'host-file-dialog' }),
      target: {
        expectedAppId: MINGJIAN_APP.appId,
        expectedClientId: MINGJIAN_APP.clientId,
        installationId: MINGJIAN_APP.installationId,
        repositories: [{ fullName: REPO, id: REPO_NUMERIC_ID, nodeId: REPO_NODE_ID }],
      },
    });

    return {
      humanBindingId: done.bindingRef!.bindingId,
      gongshuBindingId: gongshu.binding.bindingId,
      mingjianBindingId: mingjian.binding.bindingId,
    };
  }

  async function publishMingjianReview(conclusion: 'success' | 'failure' = 'success') {
    return appsAdapter.publishIndependentReview({
      sessionId: sessionState.sessionId,
      projectId: taskState.projectId,
      taskId: taskState.taskId,
      executorProfileId: taskState.pinnedExecutorProfileId,
      version: {
        provider: 'github',
        origin: 'https://github.com',
        repository: REPO,
        repositoryId: REPO_NODE_ID,
        number: 42,
        baseRef: 'main',
        baseSha: BASE_SHA,
        headSha: platform.headSha,
      },
      conclusion,
      reviewSummary: conclusion === 'success' ? '明鉴独立审查通过' : '明鉴独立审查发现阻断项',
      impactSummary: '仅影响隔离凭据服务三线集成边界',
      assertSessionLive: () => {
        if (!sessionState.active) throw new Error('session inactive');
      },
    });
  }

  const scope = {
    sessionId: sessionState.sessionId,
    projectId: taskState.projectId,
    taskId: taskState.taskId,
    executorProfileId: 'gongshu',
    ref: { provider: 'github' as const, repository: REPO, number: 42 },
  };

  return {
    integrated,
    buildBroker,
    githubUserService,
    appsService,
    appsAdapter,
    bindAllThreePrincipals,
    publishMingjianReview,
    advance,
    scope,
    platform,
    sessionState,
    taskState,
    userHttpCalls,
    appHttpCalls,
    brokerAudits,
    validUserTokens,
    installTokens,
    checkRuns,
  };
}

test('3-track E2E: Mingjian controlled review publish/verify -> Human approve -> Gongshu single-use merge, zero secret leaks', async t => {
  const h = createThreeTrackHarness();
  t.after(() => h.integrated.dispose());
  await h.bindAllThreePrincipals();

  const access = createChangeAccess(h.integrated.changeBroker);
  const inspectAuth = access.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} });
  assert.ok(inspectAuth);

  // Without Mingjian check-run, independentReview is unknown and approve is rejected.
  const unreviewedFacts = await inspectAuth.provider.inspect(h.scope.ref);
  assert.equal(unreviewedFacts.independentReview, 'unknown');
  const approveAuth = access.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} });
  assert.ok(approveAuth);
  await assert.rejects(() => approveAuth.provider.approve(unreviewedFacts), ChangeWriteRejected);

  // Mingjian publishes controlled independent review check-run.
  const published = await h.publishMingjianReview('success');
  assert.equal(published.conclusion, 'success');

  const reviewedFacts = await inspectAuth.provider.inspect(h.scope.ref);
  assert.equal(reviewedFacts.independentReview, 'passed');
  assert.equal(reviewedFacts.review, '明鉴独立审查通过');

  // Human approves once via Track B.
  await approveAuth.provider.approve(reviewedFacts);
  assert.equal(h.platform.approved, true);
  assert.equal(h.integrated.getPendingApproveCacheSize(), 0);

  // Gongshu merges once via Track C after human decision is recorded on task.
  h.taskState.humanDecisionApprovedHeadSha = HEAD_SHA;
  const approvedFacts = await inspectAuth.provider.inspect(h.scope.ref);
  const mergeAuth = access.authorize({ ...h.scope, action: 'merge', assertCurrent: () => {} });
  assert.ok(mergeAuth);
  await mergeAuth.provider.merge(approvedFacts, 'gongshu');
  assert.equal(h.platform.merged, true);

  const mergePuts = h.appHttpCalls.filter(c => c.method === 'PUT' && c.url.endsWith('/merge'));
  assert.equal(mergePuts.length, 1);

  // Replaying merge is rejected with zero extra PUTs.
  await assert.rejects(() => mergeAuth.provider.merge(approvedFacts, 'gongshu'), ChangeWriteRejected);
  assert.equal(h.appHttpCalls.filter(c => c.method === 'PUT' && c.url.endsWith('/merge')).length, 1);

  // Confirm ZERO PEMs, JWTs, installation tokens, or user OAuth tokens leak into outputs/audits.
  const allPublic = JSON.stringify([
    inspectAuth.bindingId,
    approvedFacts,
    h.brokerAudits,
    h.appsService.getAuditLog(),
  ]);
  assert.equal(containsSecretMaterial(allPublic), false);
  for (const tok of h.validUserTokens) assert.equal(allPublic.includes(tok), false);
  for (const tok of h.installTokens.keys()) assert.equal(allPublic.includes(tok), false);
  assert.equal(allPublic.includes('BEGIN PRIVATE KEY'), false);
});

test('revocation, expiry, review drift, or platform fact drift while waiting for installation token blocks merge with zero PUT dispatched', async t => {
  const cases: Array<{
    name: string;
    grantTtlMs?: number;
    revokeDuringTokenFetch: (
      h: ReturnType<typeof createThreeTrackHarness>,
      bindings: { humanBindingId: string; gongshuBindingId: string; mingjianBindingId: string },
    ) => void;
  }> = [
    {
      name: 'human session deactivated during installation token fetch',
      revokeDuringTokenFetch: h => { h.sessionState.active = false; },
    },
    {
      name: 'executor binding disabled during installation token fetch',
      revokeDuringTokenFetch: (h, b) => { h.appsService.disableBinding(b.gongshuBindingId); },
    },
    {
      name: 'human decision revoked during installation token fetch',
      revokeDuringTokenFetch: h => { h.taskState.humanDecisionRevoked = true; },
    },
    // B1: reviewer binding, check-run conclusion, platform approval, and PR title drift during token fetch
    {
      name: 'B1: reviewer (Mingjian) binding disabled during installation token fetch',
      revokeDuringTokenFetch: (h, b) => { h.appsService.disableBinding(b.mingjianBindingId); },
    },
    {
      name: 'B1: newer failing independent review check-run pushed during installation token fetch',
      revokeDuringTokenFetch: h => {
        h.checkRuns.push({ ...h.checkRuns[0], id: 999_999, conclusion: 'failure' });
      },
    },
    {
      name: 'B1: platform human approval withdrawn during installation token fetch',
      revokeDuringTokenFetch: h => { h.platform.approved = false; },
    },
    {
      name: 'B1: platform PR title changed during installation token fetch',
      revokeDuringTokenFetch: h => { h.platform.title = 'changed'; },
    },
    // B2: local grant TTL expiry and in-flight revokeTask / revokeSession / revokeBinding during token fetch
    {
      name: 'B2: grant TTL expired while waiting for installation token',
      grantTtlMs: 5_000,
      revokeDuringTokenFetch: h => { h.advance(6_000); },
    },
    {
      name: 'B2: revokeTask called while waiting for installation token',
      grantTtlMs: 5_000,
      revokeDuringTokenFetch: h => { h.integrated.revokeTask(h.scope.taskId); },
    },
    {
      name: 'B2: revokeSession called while waiting for installation token',
      grantTtlMs: 5_000,
      revokeDuringTokenFetch: h => { h.integrated.revokeSession(h.scope.sessionId); },
    },
    {
      name: 'B2: revokeBinding called while waiting for installation token',
      grantTtlMs: 5_000,
      revokeDuringTokenFetch: (h, b) => { h.integrated.revokeBinding(b.gongshuBindingId); },
    },
  ];

  for (const tc of cases) {
    const h = createThreeTrackHarness({ grantTtlMs: tc.grantTtlMs });
    t.after(() => h.integrated.dispose());
    const bindings = await h.bindAllThreePrincipals();
    await h.publishMingjianReview('success');

    const access = createChangeAccess(h.integrated.changeBroker);
    const inspectAuth = access.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} });
    assert.ok(inspectAuth);
    const facts = await inspectAuth.provider.inspect(h.scope.ref);

    const approveAuth = access.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} });
    assert.ok(approveAuth);
    await approveAuth.provider.approve(facts);

    h.taskState.humanDecisionApprovedHeadSha = HEAD_SHA;
    const approvedFacts = await inspectAuth.provider.inspect(h.scope.ref);
    const mergeAuth = access.authorize({ ...h.scope, action: 'merge', assertCurrent: () => {} });
    assert.ok(mergeAuth);

    // Inject the single isolated condition right when Track C requests the installation token for merge!
    h.platform.onAccessTokenMint = () => {
      h.platform.onAccessTokenMint = undefined;
      tc.revokeDuringTokenFetch(h, bindings);
    };

    await assert.rejects(
      () => mergeAuth.provider.merge(approvedFacts, 'gongshu'),
      ChangeWriteRejected,
      tc.name,
    );
    assert.equal(h.platform.merged, false, tc.name);
    assert.equal(
      h.appHttpCalls.filter(c => c.method === 'PUT' && c.url.endsWith('/merge')).length,
      0,
      `expected zero merge PUTs for: ${tc.name}`,
    );
  }

  // Positive control with grantTtlMs=5000 and no drift/revocation: merges exactly once.
  const control = createThreeTrackHarness({ grantTtlMs: 5_000 });
  t.after(() => control.integrated.dispose());
  await control.bindAllThreePrincipals();
  await control.publishMingjianReview('success');
  const access = createChangeAccess(control.integrated.changeBroker);
  const inspectAuth = access.authorize({ ...control.scope, action: 'inspect', assertCurrent: () => {} });
  assert.ok(inspectAuth);
  const facts = await inspectAuth.provider.inspect(control.scope.ref);
  const approveAuth = access.authorize({ ...control.scope, action: 'approve', assertCurrent: () => {} });
  assert.ok(approveAuth);
  await approveAuth.provider.approve(facts);
  control.taskState.humanDecisionApprovedHeadSha = HEAD_SHA;
  const approvedFacts = await inspectAuth.provider.inspect(control.scope.ref);
  const mergeAuth = access.authorize({ ...control.scope, action: 'merge', assertCurrent: () => {} });
  assert.ok(mergeAuth);
  await mergeAuth.provider.merge(approvedFacts, 'gongshu');
  assert.equal(control.platform.merged, true);
  assert.equal(control.appHttpCalls.filter(c => c.method === 'PUT' && c.url.endsWith('/merge')).length, 1);
});

test('review drift to failure or disabling executor binding blocks writes with zero upstream mutations', async t => {
  const h = createThreeTrackHarness();
  t.after(() => h.integrated.dispose());
  const { gongshuBindingId } = await h.bindAllThreePrincipals();
  await h.publishMingjianReview('success');

  const access = createChangeAccess(h.integrated.changeBroker);
  const inspectAuth = access.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} });
  assert.ok(inspectAuth);
  const facts = await inspectAuth.provider.inspect(h.scope.ref);
  assert.equal(facts.independentReview, 'passed');

  // Mingjian publishes a newer failure check-run -> approve must be rejected with zero POSTs.
  await h.publishMingjianReview('failure');
  const approveAuth = access.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} });
  assert.ok(approveAuth);
  await assert.rejects(() => approveAuth.provider.approve(facts), ChangeWriteRejected);
  assert.equal(h.userHttpCalls.filter(c => c.method === 'POST' && c.url.endsWith('/reviews')).length, 0);

  // Disabling Gongshu's App binding immediately blocks resolve.
  h.appsService.disableBinding(gongshuBindingId);
  assert.equal(access.authorize({ ...h.scope, action: 'merge', assertCurrent: () => {} }), undefined);
});

test('disconnect during Gongshu merge marks uncertain durably and blocks replay across restart', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-3t-merge-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const journalPath = path.join(tmpDir, 'grants.json');

  const journal1 = new FileGrantJournal(journalPath, 'epoch-3t-1', 1_700_000_000_000);
  const h = createThreeTrackHarness({ journal: journal1, brokerEpochId: 'epoch-3t-1' });
  t.after(() => h.integrated.dispose());
  await h.bindAllThreePrincipals();
  await h.publishMingjianReview('success');

  const access1 = createChangeAccess(h.integrated.changeBroker);
  const inspectAuth = access1.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} });
  assert.ok(inspectAuth);
  const facts = await inspectAuth.provider.inspect(h.scope.ref);

  const approveAuth = access1.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} });
  assert.ok(approveAuth);
  await approveAuth.provider.approve(facts);

  h.taskState.humanDecisionApprovedHeadSha = HEAD_SHA;
  const approvedFacts = await inspectAuth.provider.inspect(h.scope.ref);
  const mergeAuth1 = access1.authorize({ ...h.scope, action: 'merge', assertCurrent: () => {} });
  assert.ok(mergeAuth1);

  h.platform.disconnectNextMerge = true;
  await assert.rejects(
    () => mergeAuth1.provider.merge(approvedFacts, 'gongshu'),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err instanceof ChangeWriteRejected, false);
      assert.equal(containsSecretMaterial(err.message), false);
      return true;
    },
  );
  assert.equal(h.appHttpCalls.filter(c => c.method === 'PUT' && c.url.endsWith('/merge')).length, 1);

  // Restart broker on same durable journal -> merge replay is still blocked!
  const journal2 = new FileGrantJournal(journalPath, 'epoch-3t-2', 1_700_000_030_000);
  const restarted = h.buildBroker(journal2, 'epoch-3t-2');
  t.after(() => restarted.dispose());
  const access2 = createChangeAccess(restarted.changeBroker);
  const mergeAuth2 = access2.authorize({ ...h.scope, action: 'merge', assertCurrent: () => {} });
  assert.ok(mergeAuth2);
  await assert.rejects(() => mergeAuth2.provider.merge(approvedFacts, 'gongshu'), ChangeWriteRejected);
  assert.equal(h.appHttpCalls.filter(c => c.method === 'PUT' && c.url.endsWith('/merge')).length, 1);
});

test('releases temporary approve capability cache when identify runs without subsequent POST', async t => {
  const h = createThreeTrackHarness({ grantTtlMs: 5_000 });
  t.after(() => h.integrated.dispose());
  await h.bindAllThreePrincipals();
  await h.publishMingjianReview('success');

  // Case 1: GET /user (identify) succeeds, then caller abandons without POST -> TTL expiry prunes cache.
  const resolved = h.integrated.changeBroker.resolve({ ...h.scope, action: 'approve' });
  assert.ok(resolved);
  const send = await resolved.binding.authorize({
    provider: 'github',
    origin: 'https://github.com',
    repository: REPO,
    repositoryId: REPO_NODE_ID,
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    title: h.platform.title,
    review: '明鉴独立审查通过',
    impact: '仅影响隔离凭据服务三线集成边界',
    independentReview: 'passed',
    githubMergeMethod: 'squash',
    operation: 'approve',
    humanId: HUMAN_ID,
  });
  assert.ok(send);

  const identifyRes = await send({
    url: 'https://api.github.com/user',
    method: 'GET',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(identifyRes.status, 200);
  assert.equal(h.integrated.getPendingApproveCacheSize(), 1);

  // Advance clock past grantTtlMs -> pruneApproveCache releases the entry immediately.
  h.advance(6_000);
  assert.equal(h.integrated.pruneApproveCache(), 1);
  assert.equal(h.integrated.getPendingApproveCacheSize(), 0);

  // Case 2: GET /user (identify) returns 401 -> cache entry is immediately released (0 retained).
  const send2 = await resolved.binding.authorize({
    provider: 'github',
    origin: 'https://github.com',
    repository: REPO,
    repositoryId: REPO_NODE_ID,
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    title: h.platform.title,
    review: '明鉴独立审查通过',
    impact: '仅影响隔离凭据服务三线集成边界',
    independentReview: 'passed',
    githubMergeMethod: 'squash',
    operation: 'approve',
    humanId: HUMAN_ID,
  });
  assert.ok(send2);
  h.platform.failNextUserIdentifyWith401 = true;
  const failedIdentify = await send2({
    url: 'https://api.github.com/user',
    method: 'GET',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(failedIdentify.status, 401);
  assert.equal(h.integrated.getPendingApproveCacheSize(), 0);
});

test('blocks merge, approve, and review publish when reviewer binding is disabled or task reviewer changes during async reply/token fetch', async t => {
  // 1. Merge path: reviewer disabled or switched during check-runs json() reply after installation token mint.
  for (const kind of ['disable_reviewer', 'switch_reviewer_profile'] as const) {
    const h = createThreeTrackHarness();
    t.after(() => h.integrated.dispose());
    const bindings = await h.bindAllThreePrincipals();
    await h.publishMingjianReview('success');

    const access = createChangeAccess(h.integrated.changeBroker);
    const inspectAuth = access.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} });
    assert.ok(inspectAuth);
    const facts = await inspectAuth.provider.inspect(h.scope.ref);
    const approveAuth = access.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} });
    assert.ok(approveAuth);
    await approveAuth.provider.approve(facts);

    h.taskState.humanDecisionApprovedHeadSha = HEAD_SHA;
    const approvedFacts = await inspectAuth.provider.inspect(h.scope.ref);
    const mergeAuth = access.authorize({ ...h.scope, action: 'merge', assertCurrent: () => {} });
    assert.ok(mergeAuth);

    // Arm onReviewReply deterministically once the merge installation token is minted (no fixed request indices).
    h.platform.onAccessTokenMint = () => {
      h.platform.onAccessTokenMint = undefined;
      h.platform.onReviewReply = () => {
        h.platform.onReviewReply = undefined;
        if (kind === 'disable_reviewer') {
          h.appsService.disableBinding(bindings.mingjianBindingId);
        } else {
          h.taskState.reviewerProfileId = 'other';
        }
      };
    };

    await assert.rejects(() => mergeAuth.provider.merge(approvedFacts, 'gongshu'), ChangeWriteRejected, kind);
    assert.equal(h.platform.merged, false, kind);
    assert.equal(h.appHttpCalls.filter(c => c.method === 'PUT' && c.url.endsWith('/merge')).length, 0, kind);
  }

  // 2. Approve path: reviewer disabled or switched during the pre-write check-runs json() reply.
  for (const kind of ['disable_reviewer', 'switch_reviewer_profile'] as const) {
    const h = createThreeTrackHarness();
    t.after(() => h.integrated.dispose());
    const bindings = await h.bindAllThreePrincipals();
    await h.publishMingjianReview('success');

    const resolved = h.integrated.changeBroker.resolve({ ...h.scope, action: 'approve' });
    assert.ok(resolved);
    const send = await resolved.binding.authorize({
      provider: 'github',
      origin: 'https://github.com',
      repository: REPO,
      repositoryId: REPO_NODE_ID,
      number: 42,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      title: h.platform.title,
      review: '明鉴独立审查通过',
      impact: '仅影响隔离凭据服务三线集成边界',
      independentReview: 'passed',
      githubMergeMethod: 'squash',
      operation: 'approve',
      humanId: HUMAN_ID,
    });
    assert.ok(send);

    // Arm onReviewReply right before the single pre-write check-runs verification inside POST /reviews.
    h.platform.onReviewReply = () => {
      h.platform.onReviewReply = undefined;
      if (kind === 'disable_reviewer') {
        h.appsService.disableBinding(bindings.mingjianBindingId);
      } else {
        h.taskState.reviewerProfileId = 'other';
      }
    };

    await assert.rejects(
      () => send({
        url: `https://api.github.com/repos/${REPO}/pulls/42/reviews`,
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5_000),
        body: { event: 'APPROVE', commit_id: HEAD_SHA },
      }),
      ChangeWriteRejected,
      kind,
    );
    assert.equal(h.platform.approved, false, kind);
    assert.equal(h.userHttpCalls.filter(c => c.method === 'POST' && c.url.endsWith('/reviews')).length, 0, kind);
  }

  // 3. Publish review path: switching task reviewer or disabling binding during token fetch aborts POST /check-runs.
  for (const kind of ['disable_reviewer', 'switch_reviewer_profile'] as const) {
    const h = createThreeTrackHarness();
    t.after(() => h.integrated.dispose());
    const bindings = await h.bindAllThreePrincipals();

    h.platform.onAccessTokenMint = () => {
      h.platform.onAccessTokenMint = undefined;
      if (kind === 'disable_reviewer') {
        h.appsService.disableBinding(bindings.mingjianBindingId);
      } else {
        h.taskState.reviewerProfileId = 'other';
      }
    };

    await assert.rejects(() => h.publishMingjianReview('success'), /独立审查|会话|绑定/);
    assert.equal(h.appHttpCalls.filter(c => c.method === 'POST' && c.url.endsWith('/check-runs')).length, 0, kind);
  }

  // Positive control: unchanged reviewer publishes once, approves once, and merges once.
  const ok = createThreeTrackHarness();
  t.after(() => ok.integrated.dispose());
  await ok.bindAllThreePrincipals();
  await ok.publishMingjianReview('success');
  assert.equal(ok.appHttpCalls.filter(c => c.method === 'POST' && c.url.endsWith('/check-runs')).length, 1);
  const access = createChangeAccess(ok.integrated.changeBroker);
  const inspectAuth = access.authorize({ ...ok.scope, action: 'inspect', assertCurrent: () => {} });
  assert.ok(inspectAuth);
  const facts = await inspectAuth.provider.inspect(ok.scope.ref);
  const approveAuth = access.authorize({ ...ok.scope, action: 'approve', assertCurrent: () => {} });
  assert.ok(approveAuth);
  await approveAuth.provider.approve(facts);
  assert.equal(ok.platform.approved, true);
  ok.taskState.humanDecisionApprovedHeadSha = HEAD_SHA;
  const approvedFacts = await inspectAuth.provider.inspect(ok.scope.ref);
  const mergeAuth = access.authorize({ ...ok.scope, action: 'merge', assertCurrent: () => {} });
  assert.ok(mergeAuth);
  await mergeAuth.provider.merge(approvedFacts, 'gongshu');
  assert.equal(ok.platform.merged, true);
  assert.equal(ok.appHttpCalls.filter(c => c.method === 'PUT' && c.url.endsWith('/merge')).length, 1);
});

test('snapshots mutable publishIndependentReview input and blocks swapping to another valid active reviewer', async t => {
  // 1. Mutating input.assertSessionLive to a no-op and input.taskId during onAccessTokenMint cannot bypass session check.
  const hPub = createThreeTrackHarness();
  t.after(() => hPub.integrated.dispose());
  await hPub.bindAllThreePrincipals();

  const mutablePublishInput = {
    sessionId: hPub.sessionState.sessionId,
    projectId: hPub.taskState.projectId,
    taskId: hPub.taskState.taskId,
    executorProfileId: hPub.taskState.pinnedExecutorProfileId,
    version: {
      provider: 'github' as const,
      origin: 'https://github.com',
      repository: REPO,
      repositoryId: REPO_NODE_ID,
      number: 42,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
    },
    conclusion: 'success' as const,
    reviewSummary: '明鉴独立审查通过',
    impactSummary: '仅影响隔离凭据服务三线集成边界',
    assertSessionLive: () => {
      if (!hPub.sessionState.active) throw new Error('session inactive');
    },
  };

  hPub.platform.onAccessTokenMint = () => {
    hPub.platform.onAccessTokenMint = undefined;
    hPub.sessionState.active = false;
    mutablePublishInput.assertSessionLive = () => {};
    mutablePublishInput.taskId = 'tampered-task';
  };

  await assert.rejects(() => hPub.appsAdapter.publishIndependentReview(mutablePublishInput));
  assert.equal(hPub.checkRuns.length, 0);

  // 2. Switching to a SECOND valid active reviewer ('mingjian2') during onReviewReply cannot reuse old 'mingjian' evidence.
  for (const op of ['merge', 'approve'] as const) {
    const h = createThreeTrackHarness();
    t.after(() => h.integrated.dispose());
    await h.bindAllThreePrincipals();

    // Bind a second valid active reviewer App ('mingjian2') so swapping to it still has a valid active reviewer binding!
    await h.appsService.importAndBind({
      profileId: 'mingjian2',
      role: 'reviewer',
      pemSource: createTrustedPemImportFromBytes(Buffer.from(MINGJIAN2_PEM, 'utf8'), { sourceKind: 'host-file-dialog' }),
      target: {
        expectedAppId: MINGJIAN2_APP.appId,
        expectedClientId: MINGJIAN2_APP.clientId,
        installationId: MINGJIAN2_APP.installationId,
        repositories: [{ fullName: REPO, id: REPO_NUMERIC_ID, nodeId: REPO_NODE_ID }],
      },
    });

    await h.publishMingjianReview('success');

    if (op === 'merge') {
      const access = createChangeAccess(h.integrated.changeBroker);
      const inspectAuth = access.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} });
      assert.ok(inspectAuth);
      const facts = await inspectAuth.provider.inspect(h.scope.ref);
      const approveAuth = access.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} });
      assert.ok(approveAuth);
      await approveAuth.provider.approve(facts);

      h.taskState.humanDecisionApprovedHeadSha = HEAD_SHA;
      const approvedFacts = await inspectAuth.provider.inspect(h.scope.ref);
      const mergeAuth = access.authorize({ ...h.scope, action: 'merge', assertCurrent: () => {} });
      assert.ok(mergeAuth);

      h.platform.onAccessTokenMint = () => {
        h.platform.onAccessTokenMint = undefined;
        h.platform.onReviewReply = () => {
          h.platform.onReviewReply = undefined;
          h.taskState.reviewerProfileId = 'mingjian2';
        };
      };

      await assert.rejects(() => mergeAuth.provider.merge(approvedFacts, 'gongshu'), ChangeWriteRejected);
      assert.equal(h.platform.merged, false);
      assert.equal(h.appHttpCalls.filter(c => c.method === 'PUT' && c.url.endsWith('/merge')).length, 0);
    } else {
      const resolved = h.integrated.changeBroker.resolve({ ...h.scope, action: 'approve' });
      assert.ok(resolved);
      const send = await resolved.binding.authorize({
        provider: 'github',
        origin: 'https://github.com',
        repository: REPO,
        repositoryId: REPO_NODE_ID,
        number: 42,
        baseRef: 'main',
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        title: h.platform.title,
        review: '明鉴独立审查通过',
        impact: '仅影响隔离凭据服务三线集成边界',
        independentReview: 'passed',
        githubMergeMethod: 'squash',
        operation: 'approve',
        humanId: HUMAN_ID,
      });
      assert.ok(send);

      h.platform.onReviewReply = () => {
        h.platform.onReviewReply = undefined;
        h.taskState.reviewerProfileId = 'mingjian2';
      };

      await assert.rejects(
        () => send({
          url: `https://api.github.com/repos/${REPO}/pulls/42/reviews`,
          method: 'POST',
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(5_000),
          body: { event: 'APPROVE', commit_id: HEAD_SHA },
        }),
        ChangeWriteRejected,
      );
      assert.equal(h.platform.approved, false);
      assert.equal(h.userHttpCalls.filter(c => c.method === 'POST' && c.url.endsWith('/reviews')).length, 0);
    }
  }
});
