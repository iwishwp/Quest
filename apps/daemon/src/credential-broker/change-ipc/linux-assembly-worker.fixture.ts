import { generateKeyPairSync } from 'node:crypto';
import readline from 'node:readline';
import type { GitHubMergeIdentityMode } from '@quest/protocol';
import { QUEST_PULL_QUERY } from '../../change-providers/github.js';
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
import type { BotIsolationGate } from '../host/linux-deploy-runtime.js';
import { createGitHubAppsBrokerAdapter } from '../integration/index.js';
import {
  createBrokerTrustedChangeState,
  createLinuxChangeHostFactory,
} from './index.js';

const changeSocketPath = process.env.QUEST_TEST_CHANGE_SOCKET!;
const decisionSocketPath = process.env.QUEST_TEST_DECISION_SOCKET!;
const helperBinaryPath = process.env.QUEST_TEST_HELPER_BIN!;
const secretStoreDir = process.env.QUEST_TEST_SECRET_DIR!;

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const REPO = 'org/repo';
const REPO_NUMERIC_ID = 1001;
const REPO_NODE_ID = 'R_kgDOAssembly1';
const HUMAN_ID = 'U_kgDOAliceAsm1';

const GONGSHU_APP = {
  appId: 93101,
  appNodeId: 'APP_gongshu_asm',
  clientId: 'Iv1.gongshuAsm1',
  slug: 'quest-gongshu',
  name: 'Quest Gongshu',
  botId: 83101,
  botNodeId: 'BOT_gongshu_asm',
  botLogin: 'quest-gongshu[bot]',
  installationId: 73101,
};

const MINGJIAN_APP = {
  appId: 93202,
  appNodeId: 'APP_mingjian_asm',
  clientId: 'Iv1.mingjianAsm2',
  slug: 'quest-mingjian',
  name: 'Quest Mingjian',
  botId: 83202,
  botNodeId: 'BOT_mingjian_asm',
  botLogin: 'quest-mingjian[bot]',
  installationId: 73202,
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

const counters = { graphqlInspects: 0, approvePosts: 0, mergePuts: 0 };
let isolationAllowed = true;
const platform = {
  headSha: HEAD_SHA,
  title: 'M3.6.8 Linux Assembly PR',
  approved: false,
  merged: false,
  mergedBy: null as { id: string; login: string } | null,
};

const REVIEW_SUMMARY = '明鉴独立审查通过：双 socket 装配完备';
const IMPACT_SUMMARY = '仅影响 change-ipc Linux 装配工厂';

const userHttp: GitHubHttpTransport = async (req) => {
  const parsed = new URL(req.url);
  if (req.method === 'POST' && parsed.href === 'https://github.com/login/device/code') {
    return {
      status: 200,
      redirected: false,
      async json() {
        return {
          device_code: `dev_asm_${userTokenSeq + 1}`,
          user_code: 'ASM1-2345',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        };
      },
    };
  }
  if (req.method === 'POST' && parsed.href === 'https://github.com/login/oauth/access_token') {
    userTokenSeq += 1;
    const tok = `gho_asmUserTok${userTokenSeq}abcdefgh`;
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
    counters.graphqlInspects += 1;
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
                mergedAt: platform.merged ? '2026-12-31T10:30:00Z' : null,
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
    counters.approvePosts += 1;
    platform.approved = true;
    return { status: 200, redirected: false, async json() { return { id: 901, state: 'APPROVED' }; } };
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
          owner: { id: 1, node_id: 'O_org_asm', login: 'org', type: 'Organization' },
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
          account: { id: 1, login: 'org', node_id: 'O_org_asm', type: 'Organization' },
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
    const tok = `ghs_asmInstTok${installTokenSeq}_${app.slug}`;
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
            owner: { id: 1, node_id: 'O_org_asm', login: 'org', type: 'Organization' },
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
            owner: { id: 1, node_id: 'O_org_asm', login: 'org', type: 'Organization' },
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
    platform.merged = true;
    platform.mergedBy = { id: GONGSHU_APP.botNodeId, login: GONGSHU_APP.botLogin };
    return { status: 200, redirected: false, async json() { return { merged: true, sha: MERGE_SHA }; } };
  }
  return { status: 404, redirected: false, async json() { return { message: 'Not found' }; } };
};

async function main() {
  const selfUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const trustedState = createBrokerTrustedChangeState({ now });

  // Bind opaque Quest session from OS desktop subject (Decision 3)
  const boundSession = trustedState.bindOpaqueSession({
    desktopSubject: {
      osSessionId: 'os-desktop-asm-1',
      desktopSessionId: 'logind-asm-1',
      subjectPid: 5151,
      subjectStartTimeTicks: '888',
      uid: selfUid,
    },
    initiatorId: 'init-alice-asm',
    humanId: HUMAN_ID,
    humanLogin: 'alice',
  });
  if (!boundSession.ok) throw new Error(boundSession.code);
  const opaqueQuestSessionId = boundSession.record.questSessionId;

  // Register trusted project policy with project-fixed Mingjian reviewer (Decision 2)
  const projRes = trustedState.upsertProjectPolicy({
    projectId: 'proj-asm',
    repository: REPO,
    repositoryId: REPO_NODE_ID,
    mergeIdentityMode: 'agent_profile',
    mergePolicyRevision: 0,
    reviewerProfileId: 'mingjian',
    defaultExecutorProfileId: 'gongshu',
  });
  if (!projRes.ok) throw new Error(projRes.code);

  // Pin task PR #42 before read-only inspect (Decision 1 & 4)
  const pinRes = trustedState.pinTaskPullRequest({
    projectId: 'proj-asm',
    taskId: 'task-asm',
    repository: REPO,
    repositoryId: REPO_NODE_ID,
    number: 42,
    pinnedExecutorProfileId: 'gongshu',
  });
  if (!pinRes.ok) throw new Error(pinRes.code);

  const userService = createGitHubUserCredentialService({
    appClientId: 'Iv1.questUserAsmTest',
    isolationGuard: createPlatformIsolationGuard({
      platform: 'linux',
      mechanism: 'linux-systemd-user-isolated',
      verified: true,
    }),
    sessionVerifier: {
      verifyHumanSession(sessionId, initiatorId) {
        if (sessionId === 'os-desktop-asm-1' && initiatorId === 'init-alice-asm') {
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
    promptChannel: { open: () => {}, update: () => {} },
    clock: now,
  });

  // Track B userService stores bindings under the real OS session ID ('os-desktop-asm-1'),
  // distinct from Daemon's opaque questSessionId ('qhs_*' / 'hsess-*').
  const started = await userService.startAuthorization({
    sessionId: 'os-desktop-asm-1',
    initiatorId: 'init-alice-asm',
    repository: REPO,
  });
  clock += 6_000;
  const polled = await userService.pollAuthorization({
    flowId: started.flowId,
    sessionId: 'os-desktop-asm-1',
    initiatorId: 'init-alice-asm',
  });
  if (polled.state !== 'completed' || !polled.bindingRef) {
    throw new Error(`device_flow_failed:${polled.state}`);
  }

  const appsService = new GitHubAppsCredentialService({
    isolation: { platform: 'linux', mechanism: 'separate-os-user', verified: true },
    http: appHttp,
    now,
  });

  await appsService.importAndBind({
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

  await appsService.importAndBind({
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

  const appsAdapter = createGitHubAppsBrokerAdapter({
    appsService,
    githubMergeMethod: 'squash',
    resolveReviewerProfileId: (input) => trustedState.resolveReviewerProfileId(input),
  });

  await appsAdapter.publishIndependentReview({
    sessionId: opaqueQuestSessionId,
    projectId: 'proj-asm',
    taskId: 'task-asm',
    executorProfileId: 'gongshu',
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
    reviewSummary: REVIEW_SUMMARY,
    impactSummary: IMPACT_SUMMARY,
    assertSessionLive: () => {
      if (!trustedState.isSessionLive(opaqueQuestSessionId)) throw new Error('session_inactive');
    },
  });

  const isolationGate: BotIsolationGate = {
    async verifyPeerForBotOperation(req) {
      return {
        allowed: true,
        decision: { allowed: true, reason: 'ok', humanVerified: true },
        coreCheck: {
          allowed: true,
          platform: 'linux',
          mode: 'os-isolated',
          highRiskVerified: req.tier === 'high_risk',
        },
        assessment: {
          riskLevel: 'mitigated',
          trusted: true,
          requiresOsHumanVerification: false,
          findings: [],
          summary: 'desktop main attested',
        },
        attestation: {
          attested: true,
          session: {
            sessionId: 'os-desktop-asm-1',
            initiatorId: 'init-alice-asm',
            desktopSessionId: 'logind-asm-1',
            startTimeTicks: '1000',
            subjectPid: 5151,
            subjectStartTimeTicks: '888',
          },
          desktopSession: {
            sessionId: 'logind-asm-1',
            uid: selfUid,
            user: 'alice',
            state: 'active',
            type: 'wayland',
            class: 'user',
            remote: false,
            active: true,
            lockedHint: false,
          },
          assessment: {
            riskLevel: 'mitigated',
            trusted: true,
            requiresOsHumanVerification: false,
            findings: [],
            summary: 'desktop main attested',
          },
        },
        humanVerification: {
          verified: true,
          backend: 'polkit',
          tier: req.tier,
          reason: 'ok',
          verifiedAt: now(),
        },
        invalidationEpoch: 0,
      };
    },
    async reverifyLiveSubjectForBotWrite() {
      return { allowed: true, reason: 'ok' };
    },
    invalidateSession() {},
  };

  const factory = createLinuxChangeHostFactory({
    decisionSocketPath,
    githubUserService: userService,
    appsService,
    trustedState,
    isolationGuard: {
      verify() {
        if (!isolationAllowed) {
          return {
            allowed: false,
            code: 'unverified_platform_isolation',
            reason: 'synthetic_degraded',
            remediation: 'restore isolation',
          };
        }
        return {
          allowed: true,
          platform: 'linux',
          mode: 'os-isolated',
          highRiskVerified: false,
        };
      },
    },
    daemonPeerEvaluator: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
  });

  const handle = await factory({
    socketPath: changeSocketPath,
    socketModeOctal: '0600',
    helperBinaryPath,
    expectedBrokerUid: selfUid,
    trustedClientUids: [selfUid],
    trustedClientExePaths: ['/usr/bin/node'],
    secretStoreDir,
    isolationGate,
    clock: now,
  });
  if (!handle) {
    throw new Error('linux_change_host_factory_returned_undefined');
  }

  process.stdout.write(`${JSON.stringify({
    ready: true,
    uid: selfUid,
    questSessionId: opaqueQuestSessionId,
    brokerEpochId: handle.brokerEpochId,
    grantJournalPath: handle.grantJournalPath,
  })}\n`);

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

    if (cmd.cmd === 'update_project_policy') {
      const res = trustedState.upsertProjectPolicy({
        projectId: 'proj-asm',
        repository: REPO,
        repositoryId: REPO_NODE_ID,
        mergeIdentityMode: (cmd.mode as GitHubMergeIdentityMode) ?? 'agent_profile',
        mergePolicyRevision: Number(cmd.revision ?? 1),
        reviewerProfileId: String(cmd.reviewerProfileId ?? 'mingjian'),
        defaultExecutorProfileId: 'gongshu',
      });
      process.stdout.write(`${JSON.stringify({ ok: res.ok, cmd: 'update_project_policy' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_isolation_allowed') {
      isolationAllowed = Boolean(cmd.allowed);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_isolation_allowed' })}\n`);
      return;
    }

    if (cmd.cmd === 'revoke_session') {
      handle.revokeSession(opaqueQuestSessionId);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'revoke_session' })}\n`);
      return;
    }

    if (cmd.cmd === 'get_counters') {
      process.stdout.write(`${JSON.stringify({
        ok: true,
        cmd: 'get_counters',
        counters,
        platform: { approved: platform.approved, merged: platform.merged, mergedBy: platform.mergedBy },
      })}\n`);
      return;
    }

    if (cmd.cmd === 'shutdown') {
      await handle.close();
      trustedState.dispose();
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'shutdown' })}\n`);
      process.exit(0);
    }
  });
}

main().catch((err) => {
  process.stderr.write(`${String(err)}\n`);
  process.exit(1);
});
