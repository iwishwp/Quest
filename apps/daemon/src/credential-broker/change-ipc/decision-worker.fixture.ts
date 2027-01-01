import { generateKeyPairSync } from 'node:crypto';
import readline from 'node:readline';
import type { GitHubMergeIdentityMode } from '@quest/protocol';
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
import type { BotIsolationGate } from '../host/linux-deploy-runtime.js';
import {
  createGitHubAppsBrokerAdapter,
  createGitHubIntegratedBroker,
} from '../integration/index.js';
import {
  createBrokerTrustedHumanDecisionAuthority,
  createChangeIpcCallerVerifier,
  startIsolatedChangeDecisionHost,
  startIsolatedChangeIpcHost,
} from './index.js';

const changeSocketPath = process.env.QUEST_TEST_CHANGE_SOCKET!;
const decisionSocketPath = process.env.QUEST_TEST_DECISION_SOCKET!;
const helperBinaryPath = process.env.QUEST_TEST_HELPER_BIN!;
const journalPath = process.env.QUEST_TEST_JOURNAL_PATH!;
const brokerEpochId = process.env.QUEST_TEST_BROKER_EPOCH ?? 'epoch-decision-test-1';
const enableIsolationGate = process.env.QUEST_TEST_ENABLE_ISOLATION_GATE !== '0';
const enableSessionMapper = process.env.QUEST_TEST_ENABLE_SESSION_MAPPER !== '0';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const REPO = 'org/repo';
const REPO_NUMERIC_ID = 1001;
const REPO_NODE_ID = 'R_kgDODecisionIpc1';
const HUMAN_ID = 'U_kgDOAliceDec1';

const GONGSHU_APP = {
  appId: 92101,
  appNodeId: 'APP_gongshu_dec',
  clientId: 'Iv1.gongshuDec1',
  slug: 'quest-gongshu',
  name: 'Quest Gongshu',
  botId: 82101,
  botNodeId: 'BOT_gongshu_dec',
  botLogin: 'quest-gongshu[bot]',
  installationId: 72101,
};

const MINGJIAN_APP = {
  appId: 92202,
  appNodeId: 'APP_mingjian_dec',
  clientId: 'Iv1.mingjianDec2',
  slug: 'quest-mingjian',
  name: 'Quest Mingjian',
  botId: 82202,
  botNodeId: 'BOT_mingjian_dec',
  botLogin: 'quest-mingjian[bot]',
  installationId: 72202,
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
  osHighRiskVerifications: 0,
};

const platform = {
  headSha: HEAD_SHA,
  title: 'M3.6.8 Trusted Decision PR',
  approved: false,
  merged: false,
  mergedBy: null as { id: string; login: string } | null,
  checksState: 'SUCCESS' as 'SUCCESS' | 'PENDING' | 'FAILURE',
  inspectDelayMs: 0,
};

const osGateState = {
  peerMode: 'trusted_desktop' as 'trusted_desktop' | 'untrusted_daemon' | 'human_cancelled',
  desktopSessionLive: true,
  hasRoutineCache: true,
  invalidationEpoch: 0,
  activeQuestSessionId: 'sess-human-dec',
  switchSessionDuringNextHighRiskPromptTo: undefined as string | undefined,
  revokeOldSessionOnPromptSwitch: false,
  switchSessionDuringNextRevokeTo: undefined as string | undefined,
};

const sessionState = {
  sessionId: 'sess-human-dec',
  initiatorId: 'init-alice-dec',
  humanId: HUMAN_ID,
  humanLogin: 'alice',
  active: true,
};

const sessionBState = {
  sessionId: 'sess-human-dec-b',
  initiatorId: 'init-alice-dec-b',
  humanId: HUMAN_ID,
  humanLogin: 'alice',
  active: true,
};

const taskState = {
  projectId: 'proj-dec',
  taskId: 'task-dec',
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

const REVIEW_SUMMARY = '明鉴独立审查通过：决定来源隔离完备';
const IMPACT_SUMMARY = '仅影响 change-ipc 决定登记通道';

const userHttp: GitHubHttpTransport = async (req) => {
  const parsed = new URL(req.url);

  if (req.method === 'POST' && parsed.href === 'https://github.com/login/device/code') {
    return {
      status: 200,
      redirected: false,
      async json() {
        return {
          device_code: `dev_dec_${userTokenSeq + 1}`,
          user_code: 'DEC1-2345',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        };
      },
    };
  }

  if (req.method === 'POST' && parsed.href === 'https://github.com/login/oauth/access_token') {
    userTokenSeq += 1;
    const tok = `gho_decisionUserTok${userTokenSeq}abcdefgh`;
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
    if (platform.inspectDelayMs > 0) {
      await new Promise((r) => setTimeout(r, platform.inspectDelayMs));
    }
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
                mergedAt: platform.merged ? '2026-12-31T10:00:00Z' : null,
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
          owner: { id: 1, node_id: 'O_org_dec', login: 'org', type: 'Organization' },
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
          account: { id: 1, login: 'org', node_id: 'O_org_dec', type: 'Organization' },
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
    const tok = `ghs_decInstTok${installTokenSeq}_${app.slug}`;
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
            owner: { id: 1, node_id: 'O_org_dec', login: 'org', type: 'Organization' },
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
            owner: { id: 1, node_id: 'O_org_dec', login: 'org', type: 'Organization' },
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
    platform.merged = true;
    platform.mergedBy = { id: GONGSHU_APP.botNodeId, login: GONGSHU_APP.botLogin };
    return { status: 200, redirected: false, async json() { return { merged: true, sha: MERGE_SHA }; } };
  }

  return { status: 404, redirected: false, async json() { return { message: 'Not found' }; } };
};

function createSyntheticOsGate(
  onPromptSwitchRevoke: (oldSessionId: string) => void,
): BotIsolationGate {
  return {
    async verifyPeerForBotOperation(req) {
      if (osGateState.peerMode === 'untrusted_daemon') {
        return {
          allowed: false,
          decision: { allowed: false, reason: 'peer_untrusted', humanVerified: false },
          coreCheck: {
            allowed: false,
            code: 'peer_auth_unverified',
            reason: 'Daemon or ordinary process rejected on desktop decision channel',
            remediation: 'Use trusted Desktop Main process',
          },
          assessment: {
            riskLevel: 'blocked',
            trusted: false,
            requiresOsHumanVerification: true,
            findings: ['untrusted_peer_exe'],
            summary: 'Daemon or ordinary process rejected on desktop decision channel',
          },
          attestation: {
            attested: false,
            assessment: {
              riskLevel: 'blocked',
              trusted: false,
              requiresOsHumanVerification: true,
              findings: ['untrusted_peer_exe'],
              summary: 'untrusted peer',
            },
          },
          invalidationEpoch: osGateState.invalidationEpoch,
        };
      }

      if (!osGateState.desktopSessionLive || osGateState.peerMode === 'human_cancelled') {
        return {
          allowed: false,
          decision: { allowed: false, reason: 'human_verification_required', humanVerified: false },
          coreCheck: { allowed: true, platform: 'linux', mode: 'os-isolated', highRiskVerified: false },
          assessment: {
            riskLevel: 'mitigated',
            trusted: true,
            requiresOsHumanVerification: true,
            findings: [],
            summary: 'human cancelled or locked',
          },
          attestation: {
            attested: osGateState.desktopSessionLive,
            session: osGateState.desktopSessionLive
              ? {
                sessionId: 'os-desktop-sess-1',
                initiatorId: 'os-init-1',
                desktopSessionId: 'logind-sess-1',
                startTimeTicks: '1000',
                subjectPid: 4242,
                subjectStartTimeTicks: '900',
              }
              : undefined,
            assessment: {
              riskLevel: 'mitigated',
              trusted: true,
              requiresOsHumanVerification: true,
              findings: [],
              summary: 'ok',
            },
          },
          humanVerification: {
            verified: false,
            backend: 'polkit',
            tier: req.tier,
            reason: 'cancelled',
          },
          invalidationEpoch: osGateState.invalidationEpoch,
        };
      }

      if (req.tier === 'routine' && req.action === 'change_decision.pre_attest' && !osGateState.hasRoutineCache) {
        return {
          allowed: false,
          decision: { allowed: false, reason: 'human_verification_required', humanVerified: false },
          coreCheck: { allowed: true, platform: 'linux', mode: 'os-isolated', highRiskVerified: false },
          assessment: {
            riskLevel: 'mitigated',
            trusted: true,
            requiresOsHumanVerification: true,
            findings: [],
            summary: 'desktop main attested without routine cache',
          },
          attestation: {
            attested: true,
            session: {
              sessionId: 'os-desktop-sess-1',
              initiatorId: 'os-init-1',
              desktopSessionId: 'logind-sess-1',
              startTimeTicks: '1000',
              subjectPid: 4242,
              subjectStartTimeTicks: '900',
            },
            desktopSession: {
              sessionId: 'logind-sess-1',
              uid: req.peerCred.uid,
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
              requiresOsHumanVerification: true,
              findings: [],
              summary: 'desktop main attested without routine cache',
            },
          },
          humanVerification: {
            verified: false,
            backend: 'polkit',
            tier: 'routine',
            reason: 'interaction_required',
          },
          invalidationEpoch: osGateState.invalidationEpoch,
        };
      }

      if (req.tier === 'routine' && req.action === 'change_decision.revoke' && osGateState.switchSessionDuringNextRevokeTo) {
        osGateState.activeQuestSessionId = osGateState.switchSessionDuringNextRevokeTo;
        osGateState.switchSessionDuringNextRevokeTo = undefined;
      }

      if (req.tier === 'high_risk') {
        counters.osHighRiskVerifications += 1;
        if (osGateState.switchSessionDuringNextHighRiskPromptTo) {
          const prev = osGateState.activeQuestSessionId;
          osGateState.activeQuestSessionId = osGateState.switchSessionDuringNextHighRiskPromptTo;
          osGateState.switchSessionDuringNextHighRiskPromptTo = undefined;
          if (osGateState.revokeOldSessionOnPromptSwitch) {
            osGateState.revokeOldSessionOnPromptSwitch = false;
            onPromptSwitchRevoke(prev);
          }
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
            sessionId: 'os-desktop-sess-1',
            initiatorId: 'os-init-1',
            desktopSessionId: 'logind-sess-1',
            startTimeTicks: '1000',
            subjectPid: 4242,
            subjectStartTimeTicks: '900',
          },
          desktopSession: {
            sessionId: 'logind-sess-1',
            uid: req.peerCred.uid,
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
        invalidationEpoch: osGateState.invalidationEpoch,
      };
    },

    async reverifyLiveSubjectForBotWrite(req) {
      if (!osGateState.desktopSessionLive || req.invalidationEpoch !== osGateState.invalidationEpoch) {
        return { allowed: false, reason: 'human_verification_required' };
      }
      return { allowed: true, reason: 'ok' };
    },

    invalidateSession() {
      osGateState.invalidationEpoch += 1;
    },
  };
}

async function main() {
  const userService = createGitHubUserCredentialService({
    appClientId: 'Iv1.questUserDecTest',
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
        if (sessionBState.active && sessionId === sessionBState.sessionId && initiatorId === sessionBState.initiatorId) {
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

  for (const s of [sessionState, sessionBState]) {
    const started = await userService.startAuthorization({
      sessionId: s.sessionId,
      initiatorId: s.initiatorId,
      repository: REPO,
    });
    clock += 6_000;
    const polled = await userService.pollAuthorization({
      flowId: started.flowId,
      sessionId: s.sessionId,
      initiatorId: s.initiatorId,
    });
    if (polled.state !== 'completed' || !polled.bindingRef) {
      throw new Error(`device_flow_failed:${polled.state}`);
    }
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
    resolveReviewerProfileId: () => taskState.reviewerProfileId,
  });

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
    reviewSummary: REVIEW_SUMMARY,
    impactSummary: IMPACT_SUMMARY,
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

  const callerVerifier = createChangeIpcCallerVerifier({ now });
  const grantJournal = new FileGrantJournal(journalPath, brokerEpochId, now());

  const broker = createGitHubIntegratedBroker({
    githubUserService: userService,
    resolveHumanInitiatorId: (sid) => {
      if (sid === sessionState.sessionId && sessionState.active) return sessionState.initiatorId;
      if (sid === sessionBState.sessionId && sessionBState.active) return sessionBState.initiatorId;
      return undefined;
    },
    isolationGuard,
    callerVerifier,
    sessionProvider: {
      getSession: (sid) => {
        if (sid === sessionState.sessionId) return sessionState;
        if (sid === sessionBState.sessionId) return sessionBState;
        return undefined;
      },
    },
    taskProvider: {
      getTask: (pid, tid) => (pid === taskState.projectId && tid === taskState.taskId ? taskState : undefined),
    },
    reviewVerifier: appsAdapter.reviewVerifier,
    executorProvider: appsAdapter.executorProvider,
    grantJournal,
    brokerEpochId,
    grantTtlMs: 30_000,
    now,
  });

  const authority = createBrokerTrustedHumanDecisionAuthority({
    brokerEpochId,
    now,
    isSessionLive: (sid) =>
      osGateState.desktopSessionLive
      && ((sid === sessionState.sessionId && sessionState.active)
        || (sid === sessionBState.sessionId && sessionBState.active)),
    onDecisionChanged(event) {
      if (event.kind === 'registered') {
        taskState.humanDecisionRevoked = false;
        taskState.humanDecisionApprovedHeadSha = event.headSha;
        taskState.humanMergeAuthorizedHeadSha =
          event.decisionKind === 'approve_and_merge' ? event.headSha : undefined;
      } else {
        taskState.humanDecisionRevoked = true;
        taskState.humanMergeAuthorizedHeadSha = undefined;
      }
    },
  });

  const changeHost = await startIsolatedChangeIpcHost({
    socketPath: changeSocketPath,
    helperBinaryPath,
    broker,
    decisionAuthority: authority,
    hasIndependentReviewSource: true,
    now,
    evaluatePeerPolicy: () => ({
      allowed: true,
      reason: 'ok',
      humanVerified: true,
    }),
  });

  const decisionHost = await startIsolatedChangeDecisionHost({
    socketPath: decisionSocketPath,
    helperBinaryPath,
    broker,
    authority,
    isolationGate: enableIsolationGate
      ? createSyntheticOsGate((oldSessionId) => {
        authority.revokeSession(oldSessionId);
      })
      : undefined,
    resolveQuestSessionId: enableSessionMapper
      ? (gateDecision) => {
        if (gateDecision.attestation.session?.sessionId !== 'os-desktop-sess-1') return undefined;
        if (osGateState.activeQuestSessionId === sessionState.sessionId && sessionState.active) {
          return sessionState.sessionId;
        }
        if (osGateState.activeQuestSessionId === sessionBState.sessionId && sessionBState.active) {
          return sessionBState.sessionId;
        }
        return undefined;
      }
      : undefined,
    now,
  });

  process.stdout.write(`${JSON.stringify({
    ready: true,
    pid: process.pid,
    uid: changeHost.selfCred.uid,
    brokerEpochId,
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

    if (cmd.cmd === 'set_policy') {
      taskState.mergeIdentityMode = cmd.mode as GitHubMergeIdentityMode;
      taskState.mergePolicyRevision = cmd.revision as number;
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_policy' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_checks_state') {
      platform.checksState = cmd.state as 'SUCCESS' | 'PENDING' | 'FAILURE';
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_checks_state' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_peer_mode') {
      osGateState.peerMode = cmd.mode as typeof osGateState.peerMode;
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_peer_mode' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_desktop_session_live') {
      osGateState.desktopSessionLive = Boolean(cmd.live);
      if (!osGateState.desktopSessionLive) {
        osGateState.invalidationEpoch += 1;
        authority.revokeSession(sessionState.sessionId);
      }
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_desktop_session_live' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_inspect_delay') {
      platform.inspectDelayMs = Number(cmd.ms ?? 0);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_inspect_delay' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_routine_cache') {
      osGateState.hasRoutineCache = Boolean(cmd.value);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_routine_cache' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_active_quest_session') {
      osGateState.activeQuestSessionId = String(cmd.sessionId);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_active_quest_session' })}\n`);
      return;
    }

    if (cmd.cmd === 'arm_session_switch_during_prompt') {
      osGateState.switchSessionDuringNextHighRiskPromptTo = String(cmd.toSessionId);
      osGateState.revokeOldSessionOnPromptSwitch = Boolean(cmd.revokeOld);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'arm_session_switch_during_prompt' })}\n`);
      return;
    }

    if (cmd.cmd === 'arm_session_switch_during_revoke') {
      osGateState.switchSessionDuringNextRevokeTo = String(cmd.toSessionId);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'arm_session_switch_during_revoke' })}\n`);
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
      })}\n`);
      return;
    }

    if (cmd.cmd === 'shutdown') {
      await decisionHost.close();
      await changeHost.close();
      authority.dispose();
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
