import { generateKeyPairSync } from 'node:crypto';
import readline from 'node:readline';
import type { GitHubMergeIdentityMode } from '@quest/protocol';
import { createChangeAccess } from '../../change-providers/access.js';
import { QUEST_PULL_QUERY } from '../../change-providers/github.js';
import {
  FileGrantJournal,
  type IsolationGuard,
} from '../core/index.js';
import {
  createTrustedPemImportFromBytes,
  GitHubAppsCredentialService,
  type GitHubHttpClient as AppsHttpClient,
} from '../github-apps/index.js';
import {
  createGitHubUserCredentialService,
  createPlatformIsolationGuard,
  type GitHubHttpTransport,
} from '../github-user/index.js';
import {
  createGitHubAppsBrokerAdapter,
  createGitHubIntegratedBroker,
} from '../integration/index.js';
import {
  createChangeIpcCallerVerifier,
  startIsolatedChangeIpcHost,
  type TrustedHumanDecisionAuthority,
  type TrustedHumanDecisionKind,
  type TrustedHumanDecisionRecord,
} from './index.js';

/**
 * Isolated test-only broker subprocess running the REAL:
 * - GitHubUserCredentialService (synthetic OAuth Device Flow + synthetic GitHub HTTP)
 * - GitHubAppsCredentialService (synthetic RSA-2048 PEMs for Gongshu executor & Mingjian reviewer)
 * - createGitHubAppsBrokerAdapter
 * - createGitHubIntegratedBroker + FileGrantJournal
 * - startIsolatedChangeIpcHost over real Linux Unix domain socket + SO_PEERCRED helper
 *
 * Control commands arrive over stdin JSON lines (test harness control plane only) so the
 * separate Daemon test process can observe real cross-process Unix socket IPC without
 * sharing memory, callbacks, or tokens.
 */

const socketPath = process.env.QUEST_TEST_CHANGE_SOCKET!;
const helperBinaryPath = process.env.QUEST_TEST_HELPER_BIN!;
const journalPath = process.env.QUEST_TEST_JOURNAL_PATH!;
const enableDecisionAuthority = process.env.QUEST_TEST_ENABLE_DECISION_AUTHORITY !== '0';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const REPO = 'org/repo';
const REPO_NUMERIC_ID = 1001;
const REPO_NODE_ID = 'R_kgDOChangeIpc1';
const HUMAN_ID = 'U_kgDOAliceIpc1';

const GONGSHU_APP = {
  appId: 91101,
  appNodeId: 'APP_gongshu_ipc',
  clientId: 'Iv1.gongshuIpc1',
  slug: 'quest-gongshu',
  name: 'Quest Gongshu',
  botId: 81101,
  botNodeId: 'BOT_gongshu_ipc',
  botLogin: 'quest-gongshu[bot]',
  installationId: 71101,
};

const MINGJIAN_APP = {
  appId: 91202,
  appNodeId: 'APP_mingjian_ipc',
  clientId: 'Iv1.mingjianIpc2',
  slug: 'quest-mingjian',
  name: 'Quest Mingjian',
  botId: 81202,
  botNodeId: 'BOT_mingjian_ipc',
  botLogin: 'quest-mingjian[bot]',
  installationId: 71202,
};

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

interface SyntheticCheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: 'completed';
  conclusion: string;
  external_id: string;
  output: { title: string; summary: string; text: string };
  app: { id: number; node_id: string; slug: string };
}

let clock = 1_700_000_000_000;
const now = () => clock;

let userTokenSeq = 0;
let installTokenSeq = 0;
let checkRunSeq = 500;
const validUserTokens = new Set<string>();
const installTokens = new Map<string, { app: typeof GONGSHU_APP; permissions: Record<string, string> }>();
const checkRuns: SyntheticCheckRun[] = [];

const counters = {
  approvePosts: 0,
  mergePuts: 0,
  userMergePuts: 0,
  botMergePuts: 0,
};

const platform = {
  headSha: HEAD_SHA,
  title: 'M3.6.8 Isolated Change IPC PR',
  approved: false,
  merged: false,
  mergedBy: null as { id: string; login: string } | null,
  disconnectNextMerge: false,
  checksState: 'SUCCESS' as 'SUCCESS' | 'PENDING' | 'FAILURE',
};

const sessionState = {
  sessionId: 'sess-human-ipc',
  initiatorId: 'init-alice-ipc',
  humanId: HUMAN_ID,
  humanLogin: 'alice',
  active: true,
};

const taskState = {
  projectId: 'proj-ipc',
  taskId: 'task-ipc',
  provider: 'github' as const,
  repository: REPO,
  repositoryId: REPO_NODE_ID,
  pinnedExecutorProfileId: 'gongshu',
  reviewerProfileId: 'mingjian',
  mergeIdentityMode: 'agent_profile' as GitHubMergeIdentityMode,
  mergePolicyRevision: 0,
  active: true,
  humanDecisionApprovedHeadSha: undefined as string | undefined,
  humanMergeAuthorizedHeadSha: undefined as string | undefined,
  humanDecisionRevoked: false,
};

let currentReviewSummary = '明鉴独立审查通过：边界清晰无越权';
let currentImpactSummary = '仅影响 Change IPC 隔离通道';
let currentDecision: TrustedHumanDecisionRecord | undefined;

const userHttp: GitHubHttpTransport = async (req) => {
  const parsed = new URL(req.url);

  if (req.method === 'POST' && parsed.href === 'https://github.com/login/device/code') {
    return {
      status: 200,
      redirected: false,
      async json() {
        return {
          device_code: `dev_ipc_${userTokenSeq + 1}`,
          user_code: 'IPC1-2345',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        };
      },
    };
  }

  if (req.method === 'POST' && parsed.href === 'https://github.com/login/oauth/access_token') {
    userTokenSeq += 1;
    const tok = `gho_changeIpcUserTok${userTokenSeq}abcdefgh`;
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
    if (parsedBody.query !== QUEST_PULL_QUERY) {
      return { status: 400, redirected: false, async json() { return { message: 'Unexpected query' }; } };
    }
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
                mergedAt: platform.merged ? '2026-12-31T09:15:00Z' : null,
                mergedBy: platform.merged ? platform.mergedBy : null,
                mergeCommit: platform.merged ? { oid: MERGE_SHA } : null,
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'CLEAN',
                reviewDecision: platform.approved ? 'APPROVED' : 'REVIEW_REQUIRED',
                latestOpinionatedReviews: {
                  pageInfo: { hasNextPage: false },
                  nodes: platform.approved
                    ? [{ state: 'APPROVED', author: { __typename: 'User', id: HUMAN_ID, login: 'alice' }, commit: { oid: platform.headSha } }]
                    : [],
                },
                commits: {
                  nodes: [{ commit: { oid: platform.headSha, statusCheckRollup: { state: platform.checksState } } }],
                },
              },
            },
          },
        };
      },
    };
  }

  if (req.method === 'POST' && parsed.href === `https://api.github.com/repos/${REPO}/pulls/42/reviews`) {
    counters.approvePosts += 1;
    platform.approved = true;
    return { status: 200, redirected: false, async json() { return { id: 901, state: 'APPROVED' }; } };
  }

  if (req.method === 'PUT' && parsed.href === `https://api.github.com/repos/${REPO}/pulls/42/merge`) {
    counters.mergePuts += 1;
    counters.userMergePuts += 1;
    if (platform.disconnectNextMerge) {
      platform.disconnectNextMerge = false;
      throw new Error('ECONNRESET synthetic user merge disconnect');
    }
    platform.merged = true;
    platform.mergedBy = { id: HUMAN_ID, login: 'alice' };
    return { status: 200, redirected: false, async json() { return { merged: true, sha: MERGE_SHA }; } };
  }

  return { status: 404, redirected: false, async json() { return { message: 'Not found' }; } };
};

const appHttp: AppsHttpClient = async (req) => {
  const parsed = new URL(req.url);
  const auth = req.headers.Authorization ?? '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';

  if (req.method === 'GET' && parsed.href === 'https://api.github.com/app') {
    const payloadJson = JSON.parse(Buffer.from(bearer.split('.')[1] ?? '', 'base64url').toString('utf8')) as { iss?: string };
    const iss = String(payloadJson.iss ?? '');
    const app = iss === String(GONGSHU_APP.appId) || iss === GONGSHU_APP.clientId ? GONGSHU_APP : MINGJIAN_APP;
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
          owner: { id: 1, node_id: 'O_org_ipc', login: 'org', type: 'Organization' },
          permissions,
        };
      },
    };
  }

  if (req.method === 'GET' && parsed.pathname.startsWith('/app/installations/')) {
    const instId = Number(parsed.pathname.split('/').pop());
    const app = instId === GONGSHU_APP.installationId ? GONGSHU_APP : MINGJIAN_APP;
    return {
      status: 200,
      redirected: false,
      async json() {
        return {
          id: app.installationId,
          app_id: app.appId,
          app_slug: app.slug,
          suspended_at: null,
          account: { id: 1, login: 'org', node_id: 'O_org_ipc', type: 'Organization' },
          repository_selection: 'selected',
          permissions: app === GONGSHU_APP
            ? { contents: 'write', pull_requests: 'write', metadata: 'read' }
            : { checks: 'write', pull_requests: 'read', metadata: 'read' },
        };
      },
    };
  }

  if (req.method === 'POST' && parsed.pathname.endsWith('/access_tokens')) {
    const instId = Number(parsed.pathname.split('/')[3]);
    const app = instId === GONGSHU_APP.installationId ? GONGSHU_APP : MINGJIAN_APP;
    installTokenSeq += 1;
    const tok = `ghs_ipcInstTok${installTokenSeq}_${app.slug}`;
    const body = req.body ? JSON.parse(req.body) as { permissions?: Record<string, string> } : {};
    installTokens.set(tok, { app, permissions: body.permissions ?? {} });
    return {
      status: 201,
      redirected: false,
      async json() {
        return {
          token: tok,
          expires_at: new Date(now() + 3_600_000).toISOString(),
          permissions: { metadata: 'read', ...(body.permissions ?? {}) },
          repository_selection: 'selected',
          repositories: [{
            id: REPO_NUMERIC_ID,
            node_id: REPO_NODE_ID,
            full_name: REPO,
            owner: { id: 1, node_id: 'O_org_ipc', login: 'org', type: 'Organization' },
          }],
        };
      },
    };
  }

  if (req.method === 'GET' && parsed.pathname.startsWith('/users/')) {
    const login = decodeURIComponent(parsed.pathname.slice('/users/'.length));
    const app = login === GONGSHU_APP.botLogin ? GONGSHU_APP : MINGJIAN_APP;
    return {
      status: 200,
      redirected: false,
      async json() { return { id: app.botId, node_id: app.botNodeId, login: app.botLogin, type: 'Bot' }; },
    };
  }

  const inst = installTokens.get(bearer);
  if (!inst) {
    return { status: 401, redirected: false, async json() { return { message: 'Bad installation token' }; } };
  }

  if (req.method === 'GET' && parsed.href === 'https://api.github.com/installation/repositories') {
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
            owner: { id: 1, node_id: 'O_org_ipc', login: 'org', type: 'Organization' },
          }],
        };
      },
    };
  }

  if (req.method === 'POST' && parsed.href === `https://api.github.com/repos/${REPO}/check-runs`) {
    const body = JSON.parse(req.body ?? '{}') as {
      name: string;
      head_sha: string;
      conclusion: string;
      external_id: string;
      output: { title: string; summary: string; text: string };
    };
    checkRunSeq += 1;
    const created: SyntheticCheckRun = {
      id: checkRunSeq,
      name: body.name,
      head_sha: body.head_sha,
      status: 'completed',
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

  if (req.method === 'GET' && parsed.pathname === `/repos/${REPO}/commits/${platform.headSha}/check-runs`) {
    return {
      status: 200,
      redirected: false,
      async json() {
        return {
          total_count: checkRuns.length,
          check_runs: checkRuns.filter((cr) => cr.head_sha === platform.headSha),
        };
      },
    };
  }

  if (req.method === 'PUT' && parsed.href === `https://api.github.com/repos/${REPO}/pulls/42/merge`) {
    counters.mergePuts += 1;
    counters.botMergePuts += 1;
    if (platform.disconnectNextMerge) {
      platform.disconnectNextMerge = false;
      throw new Error('ECONNRESET synthetic bot merge disconnect');
    }
    platform.merged = true;
    platform.mergedBy = { id: GONGSHU_APP.botNodeId, login: GONGSHU_APP.botLogin };
    return { status: 200, redirected: false, async json() { return { merged: true, sha: MERGE_SHA }; } };
  }

  return { status: 404, redirected: false, async json() { return { message: 'Not found' }; } };
};

async function main() {
  const userService = createGitHubUserCredentialService({
    appClientId: 'Iv1.questUserIpcTest',
    isolationGuard: createPlatformIsolationGuard({
      platform: 'linux',
      mechanism: 'linux-systemd-user-isolated',
      verified: true,
    }),
    sessionVerifier: {
      verifyHumanSession(sessionId, initiatorId) {
        if (sessionState.active && sessionId === sessionState.sessionId && initiatorId === sessionState.initiatorId) {
          return {
            sessionId,
            initiatorId,
            principalType: 'human',
            authenticatedAt: 1_699_999_000_000,
          };
        }
        return undefined;
      },
    },
    httpTransport: userHttp,
    promptChannel: {
      open: () => {},
      update: () => {},
    },
    clock: now,
  });

  // Complete real synthetic Device Flow inside the broker worker so user credentials stay in broker.
  const started = await userService.startAuthorization({
    sessionId: sessionState.sessionId,
    initiatorId: sessionState.initiatorId,
    repository: REPO,
  });
  clock += 6_000;
  const polled = await userService.pollAuthorization({
    flowId: started.flowId,
    sessionId: sessionState.sessionId,
    initiatorId: sessionState.initiatorId,
  });
  if (polled.state !== 'completed' || !polled.bindingRef) {
    throw new Error(`device_flow_failed:${polled.state}`);
  }

  const appsService = new GitHubAppsCredentialService({
    isolation: {
      platform: 'linux',
      mechanism: 'separate-os-user',
      verified: true,
    },
    http: appHttp,
    now,
  });

  const gongshuImported = await appsService.importAndBind({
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
  const gongshuBinding = gongshuImported.binding;

  const mingjianImported = await appsService.importAndBind({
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
  const mingjianBinding = mingjianImported.binding;

  const appsAdapter = createGitHubAppsBrokerAdapter({
    appsService,
    githubMergeMethod: 'squash',
    resolveReviewerProfileId: () => taskState.reviewerProfileId,
  });

  // Publish a real Mingjian independent review Check Run on the synthetic GitHub platform.
  await appsAdapter.publishIndependentReview({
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
      headSha: HEAD_SHA,
    },
    conclusion: 'success',
    reviewSummary: currentReviewSummary,
    impactSummary: currentImpactSummary,
    assertSessionLive: () => {
      if (!sessionState.active) throw new Error('session_inactive');
    },
  });

  const isolationGuard: IsolationGuard = {
    verify() {
      return {
        allowed: true,
        platform: 'linux',
        mode: 'os-isolated',
        highRiskVerified: false,
      };
    },
  };

  const baseCallerVerifier = createChangeIpcCallerVerifier({ now });
  let inWorkerLocalLookup = false;
  const callerVerifier = {
    verifyCaller(ctx: Parameters<typeof baseCallerVerifier.verifyCaller>[0]) {
      if (inWorkerLocalLookup && ctx.operation === 'read') {
        return {
          source: 'kernel-peer-cred' as const,
          actorKind: 'daemon-executor' as const,
          peerProcessId: process.pid,
          executorProfileId: ctx.executorProfileId,
          verifiedAtMs: now(),
        };
      }
      return baseCallerVerifier.verifyCaller(ctx);
    },
  };
  const grantJournal = new FileGrantJournal(journalPath, 'epoch-change-ipc-test', now());

  const broker = createGitHubIntegratedBroker({
    githubUserService: userService,
    resolveHumanInitiatorId: (sid) => (sid === sessionState.sessionId && sessionState.active ? sessionState.initiatorId : undefined),
    isolationGuard,
    callerVerifier,
    sessionProvider: {
      getSession: (sid) => (sid === sessionState.sessionId ? sessionState : undefined),
    },
    taskProvider: {
      getTask: (pid, tid) => (pid === taskState.projectId && tid === taskState.taskId ? taskState : undefined),
    },
    reviewVerifier: appsAdapter.reviewVerifier,
    executorProvider: appsAdapter.executorProvider,
    grantJournal,
    brokerEpochId: 'epoch-change-ipc-test',
    grantTtlMs: 30_000,
    now,
  });

  const decisionAuthority: TrustedHumanDecisionAuthority | undefined = enableDecisionAuthority
    ? {
      getLiveDecision() {
        return currentDecision;
      },
    }
    : undefined;

  const host = await startIsolatedChangeIpcHost({
    socketPath,
    helperBinaryPath,
    broker,
    decisionAuthority,
    hasIndependentReviewSource: true,
    now,
    evaluatePeerPolicy: () => ({
      allowed: true,
      reason: 'ok',
      humanVerified: true,
    }),
  });

  const localChangeAccess = createChangeAccess(broker.changeBroker);

  process.stdout.write(`${JSON.stringify({ ready: true, pid: process.pid, uid: host.selfCred.uid })}\n`);

  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let cmd: Record<string, unknown>;
    try {
      cmd = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (cmd.cmd === 'record_decision') {
      const kind = cmd.kind as TrustedHumanDecisionKind;
      const headSha = (cmd.headSha as string) ?? platform.headSha;
      const mode = (cmd.mergeIdentityMode as GitHubMergeIdentityMode) ?? taskState.mergeIdentityMode;
      const rev = typeof cmd.mergePolicyRevision === 'number' ? cmd.mergePolicyRevision : taskState.mergePolicyRevision;
      inWorkerLocalLookup = true;
      let liveInspect;
      try {
        liveInspect = localChangeAccess.authorize({
          sessionId: sessionState.sessionId,
          projectId: taskState.projectId,
          taskId: taskState.taskId,
          executorProfileId: taskState.pinnedExecutorProfileId,
          ref: { provider: 'github', repository: REPO, number: 42 },
          action: 'inspect',
          mergeIdentityMode: mode,
          mergePolicyRevision: rev,
          assertCurrent: () => {},
        });
      } finally {
        inWorkerLocalLookup = false;
      }
      if (!liveInspect && typeof cmd.bindingId !== 'string') {
        throw new Error('failed_to_resolve_live_binding_id');
      }
      const bindingId =
        typeof cmd.bindingId === 'string'
          ? cmd.bindingId
          : liveInspect!.bindingId;
      const executorId =
        typeof cmd.executorId === 'string'
          ? cmd.executorId
          : (mode === 'human' ? sessionState.humanId : GONGSHU_APP.botNodeId);
      const decidedAtMs = typeof cmd.decidedAtMs === 'number' ? cmd.decidedAtMs : now();
      const expiresAtMs =
        cmd.expiresAtMs === 'NaN'
          ? Number.NaN
          : typeof cmd.expiresAtMs === 'number'
            ? cmd.expiresAtMs
            : typeof cmd.ttlMs === 'number'
              ? decidedAtMs + cmd.ttlMs
              : decidedAtMs + 60_000;
      currentDecision = {
        decisionId: typeof cmd.decisionId === 'string' ? cmd.decisionId : `dec-${now()}-${Math.random().toString(16).slice(2, 8)}`,
        source: 'trusted-host-channel',
        sessionId: sessionState.sessionId,
        humanId: sessionState.humanId,
        projectId: taskState.projectId,
        taskId: taskState.taskId,
        executorProfileId: taskState.pinnedExecutorProfileId,
        executorId,
        bindingId,
        repository: REPO,
        number: 42,
        baseRef: 'main',
        baseSha: BASE_SHA,
        headSha,
        title: typeof cmd.title === 'string' ? cmd.title : platform.title,
        review: typeof cmd.review === 'string' ? cmd.review : currentReviewSummary,
        impact: typeof cmd.impact === 'string' ? cmd.impact : currentImpactSummary,
        independentReview: 'passed',
        mergeIdentityMode: mode,
        mergePolicyRevision: rev,
        decisionKind: kind,
        decidedAtMs,
        expiresAtMs,
      };
      taskState.humanDecisionRevoked = false;
      taskState.humanDecisionApprovedHeadSha = headSha;
      taskState.humanMergeAuthorizedHeadSha = kind === 'approve_and_merge' ? headSha : undefined;
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'record_decision', bindingId })}\n`);
      return;
    }

    if (cmd.cmd === 'set_title') {
      platform.title = String(cmd.title ?? '');
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_title' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_checks_state') {
      platform.checksState = cmd.state as 'SUCCESS' | 'PENDING' | 'FAILURE';
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_checks_state' })}\n`);
      return;
    }

    if (cmd.cmd === 'republish_review') {
      currentReviewSummary = String(cmd.review ?? currentReviewSummary);
      currentImpactSummary = String(cmd.impact ?? currentImpactSummary);
      checkRuns.length = 0;
      await appsAdapter.publishIndependentReview({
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
        conclusion: 'success',
        reviewSummary: currentReviewSummary,
        impactSummary: currentImpactSummary,
        assertSessionLive: () => {
          if (!sessionState.active) throw new Error('session_inactive');
        },
      });
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'republish_review' })}\n`);
      return;
    }

    if (cmd.cmd === 'revoke_decision') {
      if (currentDecision) {
        currentDecision = { ...currentDecision, revoked: true };
      }
      taskState.humanDecisionRevoked = true;
      taskState.humanMergeAuthorizedHeadSha = undefined;
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'revoke_decision' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_policy') {
      taskState.mergeIdentityMode = cmd.mode as GitHubMergeIdentityMode;
      taskState.mergePolicyRevision = cmd.revision as number;
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_policy' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_disconnect_next_merge') {
      platform.disconnectNextMerge = Boolean(cmd.value);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_disconnect_next_merge' })}\n`);
      return;
    }

    if (cmd.cmd === 'revoke_reviewer_binding') {
      appsService.unbindBinding(mingjianBinding.bindingId);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'revoke_reviewer_binding' })}\n`);
      return;
    }

    if (cmd.cmd === 'advance_clock') {
      clock += Number(cmd.ms ?? 0);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'advance_clock', now: clock })}\n`);
      return;
    }

    if (cmd.cmd === 'get_counters') {
      process.stdout.write(`${JSON.stringify({
        ok: true,
        cmd: 'get_counters',
        counters,
        platform: {
          approved: platform.approved,
          merged: platform.merged,
          mergedBy: platform.mergedBy,
        },
        bindings: {
          gongshu: gongshuBinding.bindingId,
          mingjian: mingjianBinding.bindingId,
        },
      })}\n`);
      return;
    }

    if (cmd.cmd === 'shutdown') {
      await host.close();
      broker.dispose();
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'shutdown' })}\n`);
      process.exit(0);
    }
  });
}

main().catch((err) => {
  process.stderr.write(`${String(err)}\n`);
  process.exit(1);
});
