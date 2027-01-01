import { generateKeyPairSync } from 'node:crypto';
import readline from 'node:readline';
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
const enableHumanBindingSource = process.env.QUEST_TEST_ENABLE_HUMAN_BINDING_SOURCE !== '0';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const REPO = 'org/repo';
const REPO_NUMERIC_ID = 1001;
const REPO_NODE_ID = 'R_kgDOPrepTrack1';
const HUMAN_ID = 'U_kgDOAlicePrep1';
// Real distinct Track B OS session + initiator (distinct from Daemon's hsess-* grantId!)
const REAL_OS_SESSION_ID = 'linux-logind:seat0-prep1';
const REAL_OS_INITIATOR_ID = 'linux-uid:1000:pid:6161:start:777';

const GONGSHU_APP = {
  appId: 94101,
  appNodeId: 'APP_gongshu_prep',
  clientId: 'Iv1.gongshuPrep1',
  slug: 'quest-gongshu',
  name: 'Quest Gongshu',
  botId: 84101,
  botNodeId: 'BOT_gongshu_prep',
  botLogin: 'quest-gongshu[bot]',
  installationId: 74101,
};

const MINGJIAN_APP = {
  appId: 94202,
  appNodeId: 'APP_mingjian_prep',
  clientId: 'Iv1.mingjianPrep2',
  slug: 'quest-mingjian',
  name: 'Quest Mingjian',
  botId: 84202,
  botNodeId: 'BOT_mingjian_prep',
  botLogin: 'quest-mingjian[bot]',
  installationId: 74202,
};

const MINGJIAN_ALT_APP = {
  appId: 94303,
  appNodeId: 'APP_mingjian_alt_prep',
  clientId: 'Iv1.mingjianAltPrep3',
  slug: 'quest-mingjian-alt',
  name: 'Quest Mingjian Alt',
  botId: 84303,
  botNodeId: 'BOT_mingjian_alt_prep',
  botLogin: 'quest-mingjian-alt[bot]',
  installationId: 74303,
};

const MINGJIAN_REBOUND_APP = {
  appId: 94404,
  appNodeId: 'APP_mingjian_rebound_prep',
  clientId: 'Iv1.mingjianReboundPrep4',
  slug: 'quest-mingjian-rebound',
  name: 'Quest Mingjian Rebound',
  botId: 84404,
  botNodeId: 'BOT_mingjian_rebound_prep',
  botLogin: 'quest-mingjian-rebound[bot]',
  installationId: 74404,
};

const MINGJIAN_REBOUND2_APP = {
  appId: 94505,
  appNodeId: 'APP_mingjian_rebound2_prep',
  clientId: 'Iv1.mingjianRebound2Prep5',
  slug: 'quest-mingjian-rebound2',
  name: 'Quest Mingjian Rebound 2',
  botId: 84505,
  botNodeId: 'BOT_mingjian_rebound2_prep',
  botLogin: 'quest-mingjian-rebound2[bot]',
  installationId: 74505,
};

const ALL_APPS = [GONGSHU_APP, MINGJIAN_APP, MINGJIAN_ALT_APP, MINGJIAN_REBOUND_APP, MINGJIAN_REBOUND2_APP] as const;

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

const MINGJIAN_ALT_PEM = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

const MINGJIAN_ROTATED_PEM = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

const MINGJIAN_REBOUND_PEM = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

const MINGJIAN_REBOUND2_PEM = generateKeyPairSync('rsa', {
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
  osHighRiskVerifications: 0,
  graphqlInspects: 0,
  approvePosts: 0,
  mergePuts: 0,
};

const osGateState = {
  cancelHighRisk: false,
  screenLocked: false,
  forceCanApproveFalse: false,
  alternateSubject: false,
  postBindingMutation: 'none' as 'none' | 'change_reviewer' | 'revoke_session' | 'lock_screen',
  postBindingTargetSession: 'hsess-desktop-prep-1',
  bindingCallsSinceReset: 0,
  highRiskMutation: 'none' as 'none' | 'rebind_mingjian' | 'rotate_mingjian_key',
  reverifyMutation: 'none' as 'none' | 'rebind_mingjian' | 'revoke_session',
  reverifyTargetSession: 'hsess-desktop-prep-1',
};

const platform = {
  approved: false,
  merged: false,
  mergedBy: null as { id: string; login: string } | null,
};

const REVIEW_SUMMARY = '明鉴独立审查通过：未预置态准备追踪';
const IMPACT_SUMMARY = '仅影响 prepare_track 路径';

const userHttp: GitHubHttpTransport = async (req) => {
  const parsed = new URL(req.url);
  if (req.method === 'POST' && parsed.href === 'https://github.com/login/device/code') {
    return {
      status: 200,
      redirected: false,
      async json() {
        return {
          device_code: `dev_prep_${userTokenSeq + 1}`,
          user_code: 'PREP-2345',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        };
      },
    };
  }
  if (req.method === 'POST' && parsed.href === 'https://github.com/login/oauth/access_token') {
    userTokenSeq += 1;
    const tok = `gho_prepUserTok${userTokenSeq}abcdefgh`;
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
    const parsedBody = JSON.parse(req.body ?? '{}') as { query?: string; variables?: { number?: number } };
    if (parsedBody.query !== QUEST_PULL_QUERY) {
      return { status: 400, redirected: false, async json() { return { message: 'Unexpected query' }; } };
    }
    const prNum = parsedBody.variables?.number ?? 42;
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
                number: prNum,
                title: `PR #${prNum} Unseeded Track`,
                state: platform.merged ? 'MERGED' : 'OPEN',
                isDraft: false,
                baseRefName: 'main',
                baseRef: { target: { oid: BASE_SHA } },
                headRefOid: HEAD_SHA,
                author: { id: 'U_author_other' },
                mergedAt: platform.merged ? '2027-01-01T10:30:00Z' : null,
                mergedBy: platform.merged ? platform.mergedBy : null,
                mergeCommit: platform.merged ? { oid: MERGE_SHA } : null,
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'CLEAN',
                reviewDecision: platform.approved ? 'APPROVED' : 'REVIEW_REQUIRED',
                latestOpinionatedReviews: {
                  pageInfo: { hasNextPage: false },
                  nodes: platform.approved
                    ? [{ state: 'APPROVED', author: { __typename: 'User', id: HUMAN_ID, login: 'alice' }, commit: { oid: HEAD_SHA } }]
                    : [],
                },
                commits: {
                  nodes: [{ commit: { oid: HEAD_SHA, statusCheckRollup: { state: 'SUCCESS' } } }],
                },
              },
            },
          },
        };
      },
    };
  }
  if (req.method === 'POST' && parsed.pathname.endsWith('/reviews')) {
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
    const app = ALL_APPS.find((a) => iss === String(a.appId) || iss === a.clientId) ?? MINGJIAN_APP;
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
          owner: { id: 1, node_id: 'O_org_prep', login: 'org', type: 'Organization' },
          permissions,
        };
      },
    };
  }
  if (req.method === 'GET' && parsed.pathname.startsWith('/app/installations/')) {
    const instId = Number(parsed.pathname.split('/').pop());
    const app = ALL_APPS.find((a) => a.installationId === instId) ?? MINGJIAN_APP;
    return {
      status: 200,
      redirected: false,
      async json() {
        return {
          id: app.installationId,
          app_id: app.appId,
          app_slug: app.slug,
          suspended_at: null,
          account: { id: 1, login: 'org', node_id: 'O_org_prep', type: 'Organization' },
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
    const app = ALL_APPS.find((a) => a.installationId === instId) ?? MINGJIAN_APP;
    installTokenSeq += 1;
    const tok = `ghs_prepInstTok${installTokenSeq}_${app.slug}`;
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
            owner: { id: 1, node_id: 'O_org_prep', login: 'org', type: 'Organization' },
          }],
        };
      },
    };
  }
  if (req.method === 'GET' && parsed.pathname.startsWith('/users/')) {
    const login = decodeURIComponent(parsed.pathname.slice('/users/'.length));
    const app = ALL_APPS.find((a) => a.botLogin === login) ?? MINGJIAN_APP;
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
            owner: { id: 1, node_id: 'O_org_prep', login: 'org', type: 'Organization' },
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
  if (req.method === 'GET' && parsed.pathname === `/repos/${REPO}/commits/${HEAD_SHA}/check-runs`) {
    return {
      status: 200,
      redirected: false,
      async json() {
        return {
          total_count: checkRuns.length,
          check_runs: checkRuns.filter((cr) => cr.head_sha === HEAD_SHA),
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
  // IMPORTANT: Start with a COMPLETELY EMPTY trustedState (no pre-seeded policy, pin, or session!)
  const trustedState = createBrokerTrustedChangeState({ now });

  const userService = createGitHubUserCredentialService({
    appClientId: 'Iv1.questUserPrepTest',
    isolationGuard: createPlatformIsolationGuard({
      platform: 'linux',
      mechanism: 'linux-systemd-user-isolated',
      verified: true,
    }),
    sessionVerifier: {
      verifyHumanSession(sessionId, initiatorId) {
        if (sessionId === REAL_OS_SESSION_ID && initiatorId === REAL_OS_INITIATOR_ID) {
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

  // Simulate real Track B Device Flow (broker-host.startAuthorization does NOT pass `repository`,
  // so `authorizedRepositories` starts literally `[]`, matching `device-flow.ts:608`).
  const started = await userService.startAuthorization({
    sessionId: REAL_OS_SESSION_ID,
    initiatorId: REAL_OS_INITIATOR_ID,
  });
  clock += 6_000;
  const polled = await userService.pollAuthorization({
    flowId: started.flowId,
    sessionId: REAL_OS_SESSION_ID,
    initiatorId: REAL_OS_INITIATOR_ID,
  });
  if (polled.state !== 'completed' || !polled.bindingRef) {
    throw new Error(`device_flow_failed:${polled.state}`);
  }
  const humanBindingRef = polled.bindingRef;
  if (humanBindingRef.authorizedRepositories.length !== 0) {
    throw new Error(`expected_empty_initial_authorized_repos:${humanBindingRef.authorizedRepositories.join(',')}`);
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

  await appsService.importAndBind({
    profileId: 'mingjian-alt',
    role: 'reviewer',
    pemSource: createTrustedPemImportFromBytes(Buffer.from(MINGJIAN_ALT_PEM, 'utf8'), { sourceKind: 'host-file-dialog' }),
    target: {
      expectedAppId: MINGJIAN_ALT_APP.appId,
      expectedClientId: MINGJIAN_ALT_APP.clientId,
      installationId: MINGJIAN_ALT_APP.installationId,
      repositories: [{ fullName: REPO, id: REPO_NUMERIC_ID, nodeId: REPO_NODE_ID }],
    },
  });

  const appsAdapter = createGitHubAppsBrokerAdapter({
    appsService,
    githubMergeMethod: 'squash',
    resolveReviewerProfileId: () => 'mingjian',
  });

  await appsAdapter.publishIndependentReview({
    sessionId: REAL_OS_SESSION_ID,
    projectId: 'proj-prep',
    taskId: 'task-prep-1',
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
    assertSessionLive: () => {},
  });

  let rebindCycle = 0;
  async function rebindMingjianToNextApp(): Promise<void> {
    const active = appsService.getActiveBindingByProfile('mingjian');
    if (active) {
      appsService.unbindBinding(active.bindingId);
    }
    rebindCycle += 1;
    const nextApp = rebindCycle % 2 === 1 ? MINGJIAN_REBOUND_APP : MINGJIAN_REBOUND2_APP;
    const nextPem = rebindCycle % 2 === 1 ? MINGJIAN_REBOUND_PEM : MINGJIAN_REBOUND2_PEM;
    await appsService.importAndBind({
      profileId: 'mingjian',
      role: 'reviewer',
      pemSource: createTrustedPemImportFromBytes(Buffer.from(nextPem, 'utf8'), {
        sourceKind: 'host-file-dialog',
      }),
      target: {
        expectedAppId: nextApp.appId,
        expectedClientId: nextApp.clientId,
        installationId: nextApp.installationId,
        repositories: [{ fullName: REPO, id: REPO_NUMERIC_ID, nodeId: REPO_NODE_ID }],
      },
    });
  }

  async function rotateCurrentMingjianKey(): Promise<void> {
    const active = appsService.getActiveBindingByProfile('mingjian');
    if (!active) throw new Error('missing_mingjian_binding');
    const appDef = ALL_APPS.find((a) => a.appId === active.appId) ?? MINGJIAN_APP;
    await appsService.rotateBindingKey({
      bindingId: active.bindingId,
      pemSource: createTrustedPemImportFromBytes(Buffer.from(MINGJIAN_ROTATED_PEM, 'utf8'), {
        sourceKind: 'host-file-dialog',
      }),
      target: {
        expectedAppId: appDef.appId,
        expectedClientId: appDef.clientId,
        installationId: appDef.installationId,
        repositories: [{ fullName: REPO, id: REPO_NUMERIC_ID, nodeId: REPO_NODE_ID }],
      },
      userConfirmedReplace: true,
    });
  }

  const isolationGate: BotIsolationGate = {
    async verifyPeerForBotOperation(req) {
      if (osGateState.screenLocked) {
        return {
          allowed: false,
          decision: { allowed: false, reason: 'human_verification_required', humanVerified: false },
          coreCheck: { allowed: true, platform: 'linux', mode: 'os-isolated', highRiskVerified: false },
          assessment: { riskLevel: 'elevated', trusted: false, requiresOsHumanVerification: true, findings: [], summary: 'screen_locked' },
          attestation: {
            attested: false,
            assessment: { riskLevel: 'elevated', trusted: false, requiresOsHumanVerification: true, findings: [], summary: 'screen_locked' },
          },
          humanVerification: { verified: false, backend: 'polkit', tier: req.tier, reason: 'session_invalidated' },
          invalidationEpoch: 0,
        };
      }
      const activeDesktopSessionId = osGateState.alternateSubject ? 'seat0-prep-other' : 'seat0-prep1';
      const activeSubjectPid = osGateState.alternateSubject ? 6162 : 6161;
      const activeStartTicks = osGateState.alternateSubject ? '888' : '777';
      if (req.tier === 'high_risk') {
        counters.osHighRiskVerifications += 1;
        if (
          req.action === 'change_decision.set_track_reviewer'
          && osGateState.highRiskMutation !== 'none'
        ) {
          const mut = osGateState.highRiskMutation;
          osGateState.highRiskMutation = 'none';
          if (mut === 'rebind_mingjian') {
            await rebindMingjianToNextApp();
          } else if (mut === 'rotate_mingjian_key') {
            await rotateCurrentMingjianKey();
          }
        }
        if (osGateState.cancelHighRisk) {
          return {
            allowed: false,
            decision: { allowed: false, reason: 'human_verification_required', humanVerified: false },
            coreCheck: { allowed: true, platform: 'linux', mode: 'os-isolated', highRiskVerified: false },
            assessment: { riskLevel: 'mitigated', trusted: true, requiresOsHumanVerification: true, findings: [], summary: 'cancelled' },
            attestation: {
              attested: true,
              session: {
                sessionId: REAL_OS_SESSION_ID,
                initiatorId: REAL_OS_INITIATOR_ID,
                desktopSessionId: activeDesktopSessionId,
                startTimeTicks: '1000',
                subjectPid: activeSubjectPid,
                subjectStartTimeTicks: activeStartTicks,
              },
              desktopSession: {
                sessionId: activeDesktopSessionId,
                uid: selfUid,
                user: 'alice',
                state: 'active',
                type: 'wayland',
                class: 'user',
                remote: false,
                active: true,
                lockedHint: false,
              },
              assessment: { riskLevel: 'mitigated', trusted: true, requiresOsHumanVerification: true, findings: [], summary: 'cancelled' },
            },
            humanVerification: { verified: false, backend: 'polkit', tier: 'high_risk', reason: 'cancelled' },
            invalidationEpoch: 0,
          };
        }
      }
      return {
        allowed: true,
        decision: { allowed: true, reason: 'ok', humanVerified: true },
        coreCheck: {
          allowed: true,
          platform: 'linux',
          mode: 'os-isolated',
          highRiskVerified: req.tier === 'high_risk',
        },
        assessment: { riskLevel: 'mitigated', trusted: true, requiresOsHumanVerification: false, findings: [], summary: 'ok' },
        attestation: {
          attested: true,
          session: {
            sessionId: REAL_OS_SESSION_ID,
            initiatorId: REAL_OS_INITIATOR_ID,
            desktopSessionId: activeDesktopSessionId,
            startTimeTicks: '1000',
            subjectPid: activeSubjectPid,
            subjectStartTimeTicks: activeStartTicks,
          },
          desktopSession: {
            sessionId: activeDesktopSessionId,
            uid: selfUid,
            user: 'alice',
            state: 'active',
            type: 'wayland',
            class: 'user',
            remote: false,
            active: true,
            lockedHint: false,
          },
          assessment: { riskLevel: 'mitigated', trusted: true, requiresOsHumanVerification: false, findings: [], summary: 'ok' },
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
      if (osGateState.reverifyMutation !== 'none') {
        const mut = osGateState.reverifyMutation;
        osGateState.reverifyMutation = 'none';
        if (mut === 'rebind_mingjian') {
          await rebindMingjianToNextApp();
        } else if (mut === 'revoke_session') {
          trustedState.revokeSession(osGateState.reverifyTargetSession);
        }
      }
      if (osGateState.screenLocked) {
        return { allowed: false, reason: 'human_verification_required' };
      }
      return { allowed: true, reason: 'ok' };
    },
    invalidateSession() {},
  };

  // Synthetic Track A `0ad0c51`-compatible protected (projectId, repository) reviewer store.
  interface StoredPinnedBinding {
    readonly bindingId: string;
    readonly appId: number;
    readonly appNodeId: string;
    readonly botId: number;
    readonly botNodeId: string;
    readonly installationId: number;
  }
  const reviewerRecords = new Map<string, {
    reviewerProfileId?: string;
    pinnedBinding?: StoredPinnedBinding;
    revision: number;
  }>();
  const reviewerKey = (projectId: string, repository: string) =>
    `${projectId}::${repository.toLowerCase()}`;

  function extractPinned(binding: NonNullable<ReturnType<typeof appsService.getActiveBindingByProfile>>): StoredPinnedBinding {
    return Object.freeze({
      bindingId: binding.bindingId,
      appId: binding.appId,
      appNodeId: binding.appNodeId,
      botId: binding.botId,
      botNodeId: binding.botNodeId,
      installationId: binding.installationId,
    });
  }

  function pinnedEqual(a: StoredPinnedBinding, b: StoredPinnedBinding): boolean {
    return (
      a.bindingId === b.bindingId
      && a.appId === b.appId
      && a.appNodeId === b.appNodeId
      && a.botId === b.botId
      && a.botNodeId === b.botNodeId
      && a.installationId === b.installationId
    );
  }

  const protectedReviewerStore = {
    enabled: true,
    getProjectReviewer({ projectId, repository }: { readonly projectId: string; readonly repository: string }) {
      const existing = reviewerRecords.get(reviewerKey(projectId, repository));
      return existing
        ? {
          projectId,
          repository: repository.toLowerCase(),
          ...(existing.reviewerProfileId !== undefined ? { reviewerProfileId: existing.reviewerProfileId } : {}),
          ...(existing.pinnedBinding !== undefined ? { pinnedBinding: existing.pinnedBinding } : {}),
          revision: existing.revision,
        }
        : { projectId, repository: repository.toLowerCase(), revision: 0 };
    },
    async setProjectReviewer(input: {
      readonly projectId: string;
      readonly repository: string;
      readonly reviewerProfileId: string | null;
      readonly expectedRevision: number;
      readonly executorProfileId?: string;
      readonly assertBeforeCommit: () => Promise<void> | void;
    }) {
      const key = reviewerKey(input.projectId, input.repository);
      const current = reviewerRecords.get(key);
      const currentRev = current?.revision ?? 0;
      if (input.expectedRevision !== currentRev) {
        const err = new Error('reviewer_revision_conflict') as Error & { code: string };
        err.code = 'REVISION_CONFLICT';
        throw err;
      }
      if (input.reviewerProfileId && input.executorProfileId && input.executorProfileId === input.reviewerProfileId) {
        const err = new Error('reviewer_executor_conflict') as Error & { code: string };
        err.code = 'REVIEWER_NOT_INDEPENDENT';
        throw err;
      }
      const preBinding = input.reviewerProfileId
        ? appsService.getActiveBindingByProfile(input.reviewerProfileId)
        : undefined;
      if (input.reviewerProfileId && (!preBinding || preBinding.status !== 'active' || preBinding.role !== 'reviewer')) {
        const err = new Error('reviewer_binding_invalid') as Error & { code: string };
        err.code = 'REVIEWER_BINDING_INVALID';
        throw err;
      }
      await input.assertBeforeCommit();
      const postBinding = input.reviewerProfileId
        ? appsService.getActiveBindingByProfile(input.reviewerProfileId)
        : undefined;
      if (
        input.reviewerProfileId
        && (!postBinding || !preBinding || !pinnedEqual(extractPinned(preBinding), extractPinned(postBinding)))
      ) {
        const err = new Error('reviewer_binding_changed') as Error & { code: string };
        err.code = 'REVIEWER_BINDING_CHANGED';
        throw err;
      }
      const next = {
        ...(input.reviewerProfileId ? { reviewerProfileId: input.reviewerProfileId } : {}),
        ...(postBinding ? { pinnedBinding: extractPinned(postBinding) } : {}),
        revision: currentRev + 1,
      };
      reviewerRecords.set(key, next);
      return {
        projectId: input.projectId,
        repository: input.repository.toLowerCase(),
        ...next,
      };
    },
    resolveVerifiedProjectReviewer(input: {
      readonly projectId: string;
      readonly repository: string;
      readonly executorProfileId?: string;
    }) {
      const current = reviewerRecords.get(reviewerKey(input.projectId, input.repository));
      const repoNorm = input.repository.toLowerCase();
      if (!current || !current.reviewerProfileId || !current.pinnedBinding) {
        return {
          ok: false as const,
          projectId: input.projectId,
          repository: repoNorm,
          revision: current?.revision ?? 0,
          reason: 'not_configured' as const,
        };
      }
      if (input.executorProfileId && input.executorProfileId === current.reviewerProfileId) {
        return {
          ok: false as const,
          projectId: input.projectId,
          repository: repoNorm,
          reviewerProfileId: current.reviewerProfileId,
          pinnedBinding: current.pinnedBinding,
          revision: current.revision,
          reason: 'reviewer_not_independent' as const,
        };
      }
      const liveBinding = appsService.getActiveBindingByProfile(current.reviewerProfileId);
      if (!liveBinding || liveBinding.status !== 'active') {
        return {
          ok: false as const,
          projectId: input.projectId,
          repository: repoNorm,
          reviewerProfileId: current.reviewerProfileId,
          pinnedBinding: current.pinnedBinding,
          revision: current.revision,
          reason: 'binding_missing_or_inactive' as const,
        };
      }
      if (liveBinding.role !== 'reviewer') {
        return {
          ok: false as const,
          projectId: input.projectId,
          repository: repoNorm,
          reviewerProfileId: current.reviewerProfileId,
          pinnedBinding: current.pinnedBinding,
          revision: current.revision,
          reason: 'binding_role_mismatch' as const,
        };
      }
      const livePinned = extractPinned(liveBinding);
      if (!pinnedEqual(livePinned, current.pinnedBinding)) {
        // Real Track A `0ad0c51` behavior: returns ok:false WITH reviewerProfileId still populated!
        return {
          ok: false as const,
          projectId: input.projectId,
          repository: repoNorm,
          reviewerProfileId: current.reviewerProfileId,
          pinnedBinding: current.pinnedBinding,
          revision: current.revision,
          reason: 'binding_rebound_confirmation_required' as const,
        };
      }
      const repoAllowed = liveBinding.repositories.some(
        (r) => r.fullName.toLowerCase() === repoNorm,
      );
      if (!repoAllowed) {
        return {
          ok: false as const,
          projectId: input.projectId,
          repository: repoNorm,
          reviewerProfileId: current.reviewerProfileId,
          pinnedBinding: current.pinnedBinding,
          revision: current.revision,
          reason: 'repository_not_authorized' as const,
        };
      }
      return {
        ok: true as const,
        projectId: input.projectId,
        repository: repoNorm,
        reviewerProfileId: current.reviewerProfileId,
        pinnedBinding: livePinned,
        revision: current.revision,
      };
    },
  };

  const factory = createLinuxChangeHostFactory({
    decisionSocketPath,
    githubUserService: userService,
    appsService,
    trustedState,
    isolationGuard: {
      verify: () => ({ allowed: true, platform: 'linux', mode: 'os-isolated', highRiskVerified: false }),
    },
    resolveVerifiedHumanSession: enableHumanBindingSource
      ? (subject) => {
        if (
          subject.osSessionId !== REAL_OS_SESSION_ID
          || subject.uid !== selfUid
        ) {
          return undefined;
        }
        const liveRef = userService.getBindingRef(
          humanBindingRef.bindingId,
          REAL_OS_SESSION_ID,
          REAL_OS_INITIATOR_ID,
        );
        if (!liveRef) return undefined;
        return {
          osSessionId: REAL_OS_SESSION_ID,
          initiatorId: REAL_OS_INITIATOR_ID,
          humanId: liveRef.humanId,
          humanLogin: liveRef.humanLogin,
          bindingId: liveRef.bindingId,
          authorizedRepositories: liveRef.authorizedRepositories,
        };
      }
      : undefined,
    resolveVerifiedHumanBinding: enableHumanBindingSource
      ? async (input) => {
        if (
          input.osSessionId !== REAL_OS_SESSION_ID
          || input.uid !== selfUid
        ) {
          return undefined;
        }
        osGateState.bindingCallsSinceReset += 1;
        if (
          osGateState.postBindingMutation !== 'none'
          && osGateState.bindingCallsSinceReset === 2
        ) {
          const mutation = osGateState.postBindingMutation;
          osGateState.postBindingMutation = 'none';
          if (mutation === 'change_reviewer') {
            const key = reviewerKey('proj-prep', REPO);
            const cur = reviewerRecords.get(key);
            if (cur) {
              const nextProfile = cur.reviewerProfileId === 'mingjian' ? 'mingjian-alt' : 'mingjian';
              const nextBinding = appsService.getActiveBindingByProfile(nextProfile);
              reviewerRecords.set(key, {
                reviewerProfileId: nextProfile,
                ...(nextBinding ? { pinnedBinding: extractPinned(nextBinding) } : {}),
                revision: cur.revision + 1,
              });
            }
          } else if (mutation === 'revoke_session') {
            trustedState.revokeSession(osGateState.postBindingTargetSession);
          } else if (mutation === 'lock_screen') {
            osGateState.screenLocked = true;
          }
        }
        const liveRef = userService.getBindingRef(
          humanBindingRef.bindingId,
          REAL_OS_SESSION_ID,
          REAL_OS_INITIATOR_ID,
        );
        if (!liveRef) return undefined;
        try {
          // Real Track B on-demand repository authorization (works even when initial authorizedRepositories === []).
          const access = await userService.verifyRepositoryAccess({
            bindingId: liveRef.bindingId,
            sessionId: REAL_OS_SESSION_ID,
            initiatorId: REAL_OS_INITIATOR_ID,
            repository: input.repository,
          });
          return {
            sessionId: REAL_OS_SESSION_ID,
            initiatorId: REAL_OS_INITIATOR_ID,
            humanId: liveRef.humanId,
            humanLogin: liveRef.humanLogin,
            bindingId: liveRef.bindingId,
            repository: access.repository,
            repositoryId: access.repositoryId,
            canApprove: osGateState.forceCanApproveFalse ? false : access.canApprove,
          };
        } catch {
          return undefined;
        }
      }
      : undefined,
    protectedReviewerStore: enableHumanBindingSource ? protectedReviewerStore : undefined,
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
    throw new Error('prepare_track_factory_returned_undefined');
  }

  process.stdout.write(`${JSON.stringify({ ready: true, uid: selfUid })}\n`);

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

    if (cmd.cmd === 'set_cancel_high_risk') {
      osGateState.cancelHighRisk = Boolean(cmd.value);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_cancel_high_risk' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_force_can_approve_false') {
      osGateState.forceCanApproveFalse = Boolean(cmd.value);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_force_can_approve_false' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_lock_screen') {
      osGateState.screenLocked = Boolean(cmd.value);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_lock_screen' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_alternate_subject') {
      osGateState.alternateSubject = Boolean(cmd.value);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_alternate_subject' })}\n`);
      return;
    }

    if (cmd.cmd === 'rotate_mingjian_key') {
      await rotateCurrentMingjianKey();
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'rotate_mingjian_key' })}\n`);
      return;
    }

    if (cmd.cmd === 'rebind_mingjian_to_new_app') {
      await rebindMingjianToNextApp();
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'rebind_mingjian_to_new_app' })}\n`);
      return;
    }

    if (cmd.cmd === 'arm_high_risk_mutation') {
      osGateState.highRiskMutation = (cmd.mutation as typeof osGateState.highRiskMutation) ?? 'none';
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'arm_high_risk_mutation' })}\n`);
      return;
    }

    if (cmd.cmd === 'arm_reverify_mutation') {
      osGateState.reverifyMutation = (cmd.mutation as typeof osGateState.reverifyMutation) ?? 'none';
      if (typeof cmd.sessionId === 'string') {
        osGateState.reverifyTargetSession = cmd.sessionId;
      }
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'arm_reverify_mutation' })}\n`);
      return;
    }

    if (cmd.cmd === 'get_mingjian_binding_identity' || cmd.cmd === 'get_profile_binding_identity') {
      const profileId = typeof cmd.profileId === 'string' ? cmd.profileId : 'mingjian';
      const active = appsService.getActiveBindingByProfile(profileId);
      process.stdout.write(`${JSON.stringify({
        ok: true,
        cmd: cmd.cmd,
        binding: active ? extractPinned(active) : null,
      })}\n`);
      return;
    }

    if (cmd.cmd === 'set_post_binding_mutation') {
      osGateState.bindingCallsSinceReset = 0;
      osGateState.postBindingMutation = (cmd.mutation as typeof osGateState.postBindingMutation) ?? 'none';
      if (typeof cmd.sessionId === 'string') {
        osGateState.postBindingTargetSession = cmd.sessionId;
      }
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_post_binding_mutation' })}\n`);
      return;
    }

    if (cmd.cmd === 'get_binding_repos') {
      const liveRef = userService.getBindingRef(
        humanBindingRef.bindingId,
        REAL_OS_SESSION_ID,
        REAL_OS_INITIATOR_ID,
      );
      process.stdout.write(`${JSON.stringify({
        ok: true,
        cmd: 'get_binding_repos',
        bindingId: liveRef?.bindingId ?? null,
        authorizedRepositories: liveRef?.authorizedRepositories ?? [],
      })}\n`);
      return;
    }

    if (cmd.cmd === 'get_state_summary') {
      process.stdout.write(`${JSON.stringify({
        ok: true,
        cmd: 'get_state_summary',
        counters,
        hasProject: Boolean(trustedState.getProjectPolicy('proj-prep')?.active),
        hasPin1: Boolean(trustedState.getTaskPin('proj-prep', 'task-prep-1')?.active),
        hasPin2: Boolean(trustedState.getTaskPin('proj-prep', 'task-prep-2')?.active),
        hasPin3: Boolean(trustedState.getTaskPin('proj-prep', 'task-prep-3')?.active),
        hasSession: trustedState.isSessionLive('hsess-desktop-prep-1'),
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
