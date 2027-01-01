import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { QUEST_PULL_QUERY } from '../../change-providers/github.js';
import {
  createTrustedPemImportFromBytes,
  type GitHubAppsFetchLike,
} from '../github-apps/index.js';
import { createGitHubAppsBrokerAdapter } from '../integration/index.js';
import type { GitHubChangeFetchLike } from './github-change-transport.js';
import type { FetchLike } from './github-device-transport.js';
import {
  parseLinuxBrokerHostCliArgs,
  startStandaloneLinuxBrokerService,
  type LinuxBrokerSecurityCheckDeps,
  type PreflightPathStat,
  type StandaloneLinuxBrokerServiceHandle,
} from './linux-deploy-runtime.js';
import { createLinuxHumanVerificationProvider } from './linux-human-verification.js';

const tempRoot = process.env.QUEST_ABD_TEMP_ROOT!;
const helperBinaryPath = process.env.QUEST_ABD_HELPER_BIN!;

const REPO = 'org/repo';
const REPO_NUMERIC_ID = 2002;
const REPO_NODE_ID = 'R_kgDOAbdInteg01';
const HUMAN_ID = 'U_kgDOAliceAbd1';
const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const REVIEW_SUMMARY = '明鉴独立审查通过：A+B+D 真实联合验收';
const IMPACT_SUMMARY = '仅影响受控独立宿主变更链路';

const GONGSHU_APP = {
  appId: 95101,
  appNodeId: 'APP_gongshu_abd',
  clientId: 'Iv1.gongshuAbd1',
  slug: 'quest-gongshu',
  name: 'Quest Gongshu',
  botId: 85101,
  botNodeId: 'BOT_gongshu_abd',
  botLogin: 'quest-gongshu[bot]',
  installationId: 75101,
};

const MINGJIAN_APP = {
  appId: 95202,
  appNodeId: 'APP_mingjian_abd',
  clientId: 'Iv1.mingjianAbd2',
  slug: 'quest-mingjian',
  name: 'Quest Mingjian',
  botId: 85202,
  botNodeId: 'BOT_mingjian_abd',
  botLogin: 'quest-mingjian[bot]',
  installationId: 75202,
};

const MINGJIAN_REBOUND_APP = {
  appId: 95303,
  appNodeId: 'APP_mingjian_rebound_abd',
  clientId: 'Iv1.mingjianReboundAbd3',
  slug: 'quest-mingjian-rebound',
  name: 'Quest Mingjian Rebound',
  botId: 85303,
  botNodeId: 'BOT_mingjian_rebound_abd',
  botLogin: 'quest-mingjian-rebound[bot]',
  installationId: 75303,
};

const ALL_APPS = [GONGSHU_APP, MINGJIAN_APP, MINGJIAN_REBOUND_APP] as const;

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

const MINGJIAN_REBOUND_PEM = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

function jsonResponse(status: number, body: unknown) {
  const textBody = JSON.stringify(body);
  return {
    status,
    redirected: false,
    headers: { get: () => 'application/json' },
    async text() {
      return textBody;
    },
    async json() {
      return body;
    },
  };
}

function makeTestSecurityDeps(input: {
  readonly brokerUid: number;
  readonly secretDir: string;
  readonly masterKeyFile: string;
  readonly stagingDir: string;
  readonly socketDir: string;
  readonly helperBin: string;
}): LinuxBrokerSecurityCheckDeps {
  const dirOk: PreflightPathStat = {
    isDirectory: true,
    isFile: false,
    isSymbolicLink: false,
    mode: 0o755,
    uid: 0,
  };
  const execOk: PreflightPathStat = {
    isDirectory: false,
    isFile: true,
    isSymbolicLink: false,
    mode: 0o755,
    uid: 0,
  };
  const brokerDir0700: PreflightPathStat = {
    isDirectory: true,
    isFile: false,
    isSymbolicLink: false,
    mode: 0o700,
    uid: input.brokerUid,
  };
  const brokerFile0600: PreflightPathStat = {
    isDirectory: false,
    isFile: true,
    isSymbolicLink: false,
    mode: 0o600,
    uid: input.brokerUid,
  };
  const socketDirOk: PreflightPathStat = {
    isDirectory: true,
    isFile: false,
    isSymbolicLink: false,
    mode: 0o755,
    uid: input.brokerUid,
  };

  return {
    platform: 'linux',
    currentUid: input.brokerUid,
    statPath(targetPath: string): PreflightPathStat | undefined {
      if (targetPath === input.secretDir || targetPath === input.stagingDir) return brokerDir0700;
      if (targetPath === input.masterKeyFile) return brokerFile0600;
      if (targetPath === input.socketDir) return socketDirOk;
      if (targetPath === input.helperBin) return execOk;
      if (targetPath === '/usr/lib/quest') return dirOk;
      if (targetPath.startsWith('/usr/bin/') || targetPath.startsWith('/usr/lib/quest/')) return execOk;
      return dirOk;
    },
    isExecutable: () => true,
  };
}

async function main() {
  const selfUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const secretStoreDir = path.join(tempRoot, 'secrets');
  const stagingDir = path.join(tempRoot, 'staging');
  const runDir = path.join(tempRoot, 'run');
  const masterKeyFile = path.join(tempRoot, 'master.key');
  const authSocketPath = path.join(runDir, 'auth.sock');
  const botSocketPath = path.join(runDir, 'bot.sock');
  const changeSocketPath = path.join(runDir, 'change.sock');
  const decisionSocketPath = path.join(runDir, 'decision.sock');

  mkdirSync(secretStoreDir, { mode: 0o700 });
  chmodSync(secretStoreDir, 0o700);
  mkdirSync(stagingDir, { mode: 0o700 });
  chmodSync(stagingDir, 0o700);
  mkdirSync(runDir, { mode: 0o755 });
  chmodSync(runDir, 0o755);
  const masterKey = randomBytes(32);
  writeFileSync(masterKeyFile, masterKey.toString('hex'), { mode: 0o600 });
  chmodSync(masterKeyFile, 0o600);

  let clock = 1_700_000_000_000;
  const now = () => clock;

  const securityDeps = makeTestSecurityDeps({
    brokerUid: selfUid,
    secretDir: secretStoreDir,
    masterKeyFile,
    stagingDir,
    socketDir: runDir,
    helperBin: helperBinaryPath,
  });

  const validUserTokens = new Set<string>();
  const installTokens = new Map<string, { app: (typeof ALL_APPS)[number] }>();
  const checkRuns: Array<{
    id: number;
    name: string;
    head_sha: string;
    status: 'completed';
    conclusion: string;
    external_id: string;
    output: { title: string; summary: string; text: string };
    app: { id: number; node_id: string; slug: string };
  }> = [];
  const prs = new Map<number, {
    approved: boolean;
    merged: boolean;
    mergedBy: { id: string; login: string } | null;
  }>([
    [42, { approved: false, merged: false, mergedBy: null }],
    [43, { approved: false, merged: false, mergedBy: null }],
  ]);

  let userTokenSeq = 0;
  let installTokenSeq = 0;
  let checkRunSeq = 600;
  let dropMergeResponseOnPr42 = false;
  const counters = {
    repoGets: 0,
    graphqlInspects: 0,
    approvePosts: 0,
    mergePutsPr42: 0,
    mergePutsPr43: 0,
  };

  const deviceFetchImpl: FetchLike = async (url, init) => {
    const parsed = new URL(url);
    if (init.method === 'POST' && parsed.href === 'https://github.com/login/device/code') {
      return jsonResponse(200, {
        device_code: `dev_abd_${userTokenSeq + 1}`,
        user_code: 'ABDI-1234',
        verification_uri: 'https://github.com/login/device',
        expires_in: 900,
        interval: 5,
      });
    }
    if (init.method === 'POST' && parsed.href === 'https://github.com/login/oauth/access_token') {
      userTokenSeq += 1;
      const tok = `gho_abdUserTok${userTokenSeq}abcdefgh`;
      validUserTokens.add(tok);
      return jsonResponse(200, {
        access_token: tok,
        token_type: 'bearer',
        scope: 'repo',
        expires_in: 28800,
      });
    }
    const auth = init.headers.Authorization ?? init.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
    if (!validUserTokens.has(token)) {
      return jsonResponse(401, { message: 'Bad credentials' });
    }
    if (init.method === 'GET' && parsed.href === 'https://api.github.com/user') {
      return jsonResponse(200, { node_id: HUMAN_ID, login: 'alice', type: 'User' });
    }
    if (init.method === 'GET' && parsed.href === `https://api.github.com/repos/${REPO}`) {
      counters.repoGets += 1;
      return jsonResponse(200, {
        node_id: REPO_NODE_ID,
        full_name: REPO,
        archived: false,
        disabled: false,
        permissions: { admin: false, maintain: false, push: true, triage: false, pull: true },
      });
    }
    return jsonResponse(404, { message: 'Not found' });
  };

  const changeFetchImpl: GitHubChangeFetchLike = async (url, init) => {
    const parsed = new URL(url);
    const auth = init.headers.Authorization ?? init.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
    if (!validUserTokens.has(token)) {
      return jsonResponse(401, { message: 'Bad credentials' });
    }
    if (init.method === 'POST' && parsed.href === 'https://api.github.com/graphql') {
      counters.graphqlInspects += 1;
      const parsedBody = JSON.parse(init.body ?? '{}') as { query?: string; variables?: { number?: number } };
      if (parsedBody.query !== QUEST_PULL_QUERY) {
        return jsonResponse(400, { message: 'Unexpected query' });
      }
      const prNum = parsedBody.variables?.number ?? 42;
      const st = prs.get(prNum) ?? { approved: false, merged: false, mergedBy: null };
      return jsonResponse(200, {
        data: {
          repository: {
            id: REPO_NODE_ID,
            nameWithOwner: REPO,
            pullRequest: {
              number: prNum,
              title: `PR #${prNum} Real A+B+D Integration`,
              state: st.merged ? 'MERGED' : 'OPEN',
              isDraft: false,
              baseRefName: 'main',
              baseRef: { target: { oid: BASE_SHA } },
              headRefOid: HEAD_SHA,
              author: { id: 'U_author_other' },
              mergedAt: st.merged ? '2027-01-01T12:00:00Z' : null,
              mergedBy: st.merged ? st.mergedBy : null,
              mergeCommit: st.merged ? { oid: MERGE_SHA } : null,
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              reviewDecision: st.approved ? 'APPROVED' : 'REVIEW_REQUIRED',
              latestOpinionatedReviews: {
                pageInfo: { hasNextPage: false },
                nodes: st.approved
                  ? [{ state: 'APPROVED', author: { __typename: 'User', id: HUMAN_ID, login: 'alice' }, commit: { oid: HEAD_SHA } }]
                  : [],
              },
              commits: {
                nodes: [{ commit: { oid: HEAD_SHA, statusCheckRollup: { state: 'SUCCESS' } } }],
              },
            },
          },
        },
      });
    }
    const reviewMatch = /^\/repos\/org\/repo\/pulls\/(\d+)\/reviews$/.exec(parsed.pathname);
    if (init.method === 'POST' && reviewMatch) {
      counters.approvePosts += 1;
      const prNum = Number(reviewMatch[1]);
      const st = prs.get(prNum);
      if (st) st.approved = true;
      return jsonResponse(200, { id: 900 + prNum, state: 'APPROVED' });
    }
    return jsonResponse(404, { message: 'Not found' });
  };

  const botFetchImpl: GitHubAppsFetchLike = async (url, init) => {
    const parsed = new URL(url);
    const auth = init.headers.Authorization ?? init.headers.authorization ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';

    if (init.method === 'GET' && parsed.href === 'https://api.github.com/app') {
      const payloadJson = JSON.parse(Buffer.from(bearer.split('.')[1] ?? '', 'base64url').toString('utf8')) as { iss?: string };
      const iss = String(payloadJson.iss ?? '');
      const app = ALL_APPS.find((a) => iss === String(a.appId) || iss === a.clientId) ?? MINGJIAN_APP;
      const permissions = app === GONGSHU_APP
        ? { contents: 'write', pull_requests: 'write', metadata: 'read' }
        : { checks: 'write', pull_requests: 'read', metadata: 'read' };
      return jsonResponse(200, {
        id: app.appId,
        node_id: app.appNodeId,
        client_id: app.clientId,
        slug: app.slug,
        name: app.name,
        owner: { id: 1, node_id: 'O_org_abd', login: 'org', type: 'Organization' },
        permissions,
      });
    }
    if (init.method === 'GET' && parsed.pathname.startsWith('/app/installations/')) {
      const instId = Number(parsed.pathname.split('/').pop());
      const app = ALL_APPS.find((a) => a.installationId === instId) ?? MINGJIAN_APP;
      return jsonResponse(200, {
        id: app.installationId,
        app_id: app.appId,
        app_slug: app.slug,
        suspended_at: null,
        account: { id: 1, login: 'org', node_id: 'O_org_abd', type: 'Organization' },
        repository_selection: 'selected',
        permissions: app === GONGSHU_APP
          ? { contents: 'write', pull_requests: 'write', metadata: 'read' }
          : { checks: 'write', pull_requests: 'read', metadata: 'read' },
      });
    }
    if (init.method === 'POST' && parsed.pathname.endsWith('/access_tokens')) {
      const instId = Number(parsed.pathname.split('/')[3]);
      const app = ALL_APPS.find((a) => a.installationId === instId) ?? MINGJIAN_APP;
      installTokenSeq += 1;
      const tok = `ghs_abdInstTok${installTokenSeq}_${app.slug}`;
      installTokens.set(tok, { app });
      const body = init.body ? JSON.parse(init.body) as { permissions?: Record<string, string> } : {};
      return jsonResponse(201, {
        token: tok,
        expires_at: new Date(now() + 3_600_000).toISOString(),
        permissions: { metadata: 'read', ...(body.permissions ?? {}) },
        repository_selection: 'selected',
        repositories: [{
          id: REPO_NUMERIC_ID,
          node_id: REPO_NODE_ID,
          full_name: REPO,
          owner: { id: 1, node_id: 'O_org_abd', login: 'org', type: 'Organization' },
        }],
      });
    }
    if (init.method === 'GET' && parsed.pathname.startsWith('/users/')) {
      const login = decodeURIComponent(parsed.pathname.slice('/users/'.length));
      const app = ALL_APPS.find((a) => a.botLogin === login) ?? MINGJIAN_APP;
      return jsonResponse(200, {
        id: app.botId,
        node_id: app.botNodeId,
        login: app.botLogin,
        type: 'Bot',
      });
    }
    const inst = installTokens.get(bearer);
    if (!inst) {
      return jsonResponse(401, { message: 'Bad installation token' });
    }
    if (init.method === 'GET' && parsed.href === 'https://api.github.com/installation/repositories') {
      return jsonResponse(200, {
        total_count: 1,
        repositories: [{
          id: REPO_NUMERIC_ID,
          node_id: REPO_NODE_ID,
          full_name: REPO,
          owner: { id: 1, node_id: 'O_org_abd', login: 'org', type: 'Organization' },
        }],
      });
    }
    if (init.method === 'POST' && parsed.href === `https://api.github.com/repos/${REPO}/check-runs`) {
      const body = JSON.parse(init.body ?? '{}') as {
        name: string;
        head_sha: string;
        conclusion: string;
        external_id: string;
        output: { title: string; summary: string; text: string };
      };
      checkRunSeq += 1;
      const created = {
        id: checkRunSeq,
        name: body.name,
        head_sha: body.head_sha,
        status: 'completed' as const,
        conclusion: body.conclusion,
        external_id: body.external_id,
        output: body.output,
        app: { id: inst.app.appId, node_id: inst.app.appNodeId, slug: inst.app.slug },
      };
      checkRuns.push(created);
      return jsonResponse(201, {
        id: created.id,
        html_url: `https://github.com/${REPO}/runs/${created.id}`,
        head_sha: created.head_sha,
        conclusion: created.conclusion,
      });
    }
    if (init.method === 'GET' && parsed.pathname === `/repos/${REPO}/commits/${HEAD_SHA}/check-runs`) {
      return jsonResponse(200, {
        total_count: checkRuns.length,
        check_runs: checkRuns.filter((cr) => cr.head_sha === HEAD_SHA),
      });
    }
    if (init.method === 'PUT' && parsed.href === `https://api.github.com/repos/${REPO}/pulls/42/merge`) {
      counters.mergePutsPr42 += 1;
      const st = prs.get(42)!;
      st.merged = true;
      st.mergedBy = { id: GONGSHU_APP.botNodeId, login: GONGSHU_APP.botLogin };
      if (dropMergeResponseOnPr42) {
        throw new Error('ECONNRESET: synthetic network drop after merge PUT dispatched');
      }
      return jsonResponse(200, { merged: true, sha: MERGE_SHA });
    }
    if (init.method === 'PUT' && parsed.href === `https://api.github.com/repos/${REPO}/pulls/43/merge`) {
      counters.mergePutsPr43 += 1;
      const st = prs.get(43)!;
      st.merged = true;
      st.mergedBy = { id: GONGSHU_APP.botNodeId, login: GONGSHU_APP.botLogin };
      return jsonResponse(200, { merged: true, sha: MERGE_SHA });
    }
    return jsonResponse(404, { message: 'Not found' });
  };

  let desktopLocked = false;
  const REAL_OS_SESSION_ID = 'linux-logind:seat0-abd1';
  const REAL_DESKTOP_SESSION_ID = 'seat0-abd1';
  const REAL_SUBJECT_PID = 7171;
  const REAL_SUBJECT_TICKS = '9001';
  const REAL_INITIATOR_ID = `linux-uid:${selfUid}:pid:${REAL_SUBJECT_PID}:start:${REAL_SUBJECT_TICKS}`;

  const makeSessionAttestor = () => ({
    async attestPeer() {
      if (desktopLocked) {
        return {
          attested: false as const,
          assessment: {
            riskLevel: 'elevated' as const,
            trusted: false,
            requiresOsHumanVerification: true,
            findings: [],
            summary: 'desktop_locked',
          },
        };
      }
      return {
        attested: true as const,
        session: {
          sessionId: REAL_OS_SESSION_ID,
          initiatorId: REAL_INITIATOR_ID,
          desktopSessionId: REAL_DESKTOP_SESSION_ID,
          startTimeTicks: '1000',
          subjectPid: REAL_SUBJECT_PID,
          subjectStartTimeTicks: REAL_SUBJECT_TICKS,
        },
        desktopSession: {
          sessionId: REAL_DESKTOP_SESSION_ID,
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
          riskLevel: 'mitigated' as const,
          trusted: true,
          requiresOsHumanVerification: false,
          findings: [],
          summary: 'ok',
        },
      };
    },
    async verifySubjectLive() {
      return !desktopLocked;
    },
    async reverifySubject() {
      return this.attestPeer();
    },
  });

  const makeCommandRunner = () => async () => ({
    exitCode: desktopLocked ? 1 : 0,
    stdout: '',
    stderr: '',
  });

  const makeCliArgs = (extra: readonly string[] = []) => [
    '--socket', authSocketPath,
    '--bot-socket', botSocketPath,
    '--change-socket', changeSocketPath,
    '--decision-socket', decisionSocketPath,
    '--secret-dir', secretStoreDir,
    '--master-key-file', masterKeyFile,
    '--bot-pem-staging-dir', stagingDir,
    '--helper-bin', helperBinaryPath,
    '--expected-broker-uid', String(selfUid),
    '--trusted-client-uid', String(selfUid + 1),
    '--trusted-client-exe', '/usr/lib/quest/quest-desktop',
    '--trusted-parent-exe', '/usr/lib/quest/quest-launcher',
    '--daemon-separate-uid',
    '--trusted-daemon-uid', String(selfUid + 2),
    '--trusted-daemon-exe', '/usr/lib/quest/quest-daemon',
    '--loginctl-bin', '/usr/bin/loginctl',
    '--human-verify-backend', 'polkit',
    '--human-verify-bin', '/usr/bin/pkcheck',
    '--agents-separate-uid',
    '--app-client-id', 'Iv1.questAbdTestClient',
    ...extra,
  ];

  const startRealBroker = async (opts?: { readonly enableWrites?: boolean }) => {
    const cliArgs = makeCliArgs(
      opts?.enableWrites
        ? ['--enable-github-transport', '--enable-github-bot-transport', '--enable-github-change-transport']
        : [],
    );
    const config = parseLinuxBrokerHostCliArgs(cliArgs);
    const statSecretDir = () => ({
      isDirectory: true,
      isSymbolicLink: false,
      mode: 0o700,
      uid: selfUid,
    });
    const sessionAttestor = makeSessionAttestor();
    const commandRunner = makeCommandRunner();
    const humanVerificationProvider = createLinuxHumanVerificationProvider({
      backend: 'polkit',
      binaryPath: '/usr/bin/pkcheck',
      commandRunner,
      clock: now,
    });
    let gateInvalidationSeq = 0;
    const gateInvalidatedAt = new Map<string, number>();
    const botIsolationGateOverride = {
      async verifyPeerForBotOperation(req: {
        readonly selfCred: { readonly pid: number; readonly uid: number; readonly gid: number; readonly exe?: string | null };
        readonly peerCred: { readonly pid: number; readonly uid: number; readonly gid: number; readonly exe?: string | null };
        readonly tier: 'routine' | 'high_risk';
        readonly action: string;
        readonly allowUserInteraction?: boolean;
      }) {
        const startSeq = gateInvalidationSeq;
        const attestation = await sessionAttestor.attestPeer();
        if (!attestation.attested || !attestation.session) {
          return {
            allowed: false,
            decision: { allowed: false, reason: 'human_verification_required' as const, humanVerified: false },
            coreCheck: { allowed: true as const, platform: 'linux' as const, mode: 'os-isolated' as const, highRiskVerified: false },
            assessment: attestation.assessment,
            attestation,
            invalidationEpoch: startSeq,
          };
        }
        const humanVerification = await humanVerificationProvider.verify({
          tier: req.tier,
          action: req.action,
          peerCred: { ...req.peerCred, pid: attestation.session.subjectPid },
          startTimeTicks: attestation.session.subjectStartTimeTicks,
          sessionId: attestation.session.sessionId,
          allowUserInteraction: req.allowUserInteraction ?? (req.tier === 'high_risk'),
        });
        const live = humanVerification.verified === true
          ? await sessionAttestor.verifySubjectLive()
          : false;
        const revoked = (gateInvalidatedAt.get(attestation.session.sessionId) ?? 0) > startSeq;
        const ok = humanVerification.verified === true && live && !revoked;
        return {
          allowed: ok,
          decision: ok
            ? { allowed: true, reason: 'ok' as const, humanVerified: true }
            : { allowed: false, reason: 'human_verification_required' as const, humanVerified: false },
          coreCheck: {
            allowed: true as const,
            platform: 'linux' as const,
            mode: 'os-isolated' as const,
            highRiskVerified: ok && req.tier === 'high_risk',
          },
          assessment: attestation.assessment,
          attestation,
          humanVerification,
          invalidationEpoch: startSeq,
        };
      },
      async reverifyLiveSubjectForBotWrite(req: { readonly sessionId: string; readonly invalidationEpoch: number }) {
        if ((gateInvalidatedAt.get(req.sessionId) ?? 0) > req.invalidationEpoch) {
          return { allowed: false as const, reason: 'human_verification_required' as const };
        }
        const live = await sessionAttestor.verifySubjectLive();
        return live
          ? { allowed: true as const, reason: 'ok' as const }
          : { allowed: false as const, reason: 'human_verification_required' as const };
      },
      invalidateSession(sessionId: string) {
        gateInvalidationSeq += 1;
        gateInvalidatedAt.set(sessionId, gateInvalidationSeq);
        humanVerificationProvider.invalidateSession(sessionId);
      },
    };
    return startStandaloneLinuxBrokerService(config, {
      platform: 'linux',
      securityDeps,
      botIsolationGateOverride,
      runtimeOverrides: {
        clock: now,
        masterKey,
        sessionAttestor,
        commandRunner,
        promptChannel: { open: () => {}, update: () => {} },
        fetchImpl: deviceFetchImpl,
        changeFetchImpl,
        botFetchImpl,
        evaluatePeerPolicy: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
        statSecretStoreDir: statSecretDir,
      },
      botEvaluatePeerPolicy: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
      changeDaemonPeerEvaluatorOverride: () => ({ allowed: true, reason: 'ok', humanVerified: true }),
    });
  };

  // First verify default-disabled writes readiness before starting write-enabled instance
  const disabledSvc = await startRealBroker({ enableWrites: false });
  const defaultDisabledReadiness = disabledSvc.readiness;
  await disabledSvc.close();

  let service: StandaloneLinuxBrokerServiceHandle = await startRealBroker({ enableWrites: true });

  process.stdout.write(`${JSON.stringify({
    ready: true,
    uid: selfUid,
    authSocketPath,
    botSocketPath,
    changeSocketPath,
    decisionSocketPath,
    secretStoreDir,
    defaultDisabledReadiness,
    enabledReadiness: service.readiness,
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

    if (cmd.cmd === 'poll_auth') {
      clock += 6_000;
      await service.authHost.pollActiveFlowOnce();
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'poll_auth' })}\n`);
      return;
    }

    if (cmd.cmd === 'import_bots') {
      const appsService = service.botHost!.appsService;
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
      const m = await appsService.importAndBind({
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
      process.stdout.write(`${JSON.stringify({
        ok: true,
        cmd: 'import_bots',
        mingjianBinding: {
          bindingId: m.binding.bindingId,
          appId: m.binding.appId,
          appNodeId: m.binding.appNodeId,
          botId: m.binding.botId,
          botNodeId: m.binding.botNodeId,
          installationId: m.binding.installationId,
        },
      })}\n`);
      return;
    }

    if (cmd.cmd === 'rebind_mingjian') {
      const appsService = service.botHost!.appsService;
      const active = appsService.getActiveBindingByProfile('mingjian');
      if (active) appsService.unbindBinding(active.bindingId);
      const m = await appsService.importAndBind({
        profileId: 'mingjian',
        role: 'reviewer',
        pemSource: createTrustedPemImportFromBytes(Buffer.from(MINGJIAN_REBOUND_PEM, 'utf8'), { sourceKind: 'host-file-dialog' }),
        target: {
          expectedAppId: MINGJIAN_REBOUND_APP.appId,
          expectedClientId: MINGJIAN_REBOUND_APP.clientId,
          installationId: MINGJIAN_REBOUND_APP.installationId,
          repositories: [{ fullName: REPO, id: REPO_NUMERIC_ID, nodeId: REPO_NODE_ID }],
        },
      });
      process.stdout.write(`${JSON.stringify({
        ok: true,
        cmd: 'rebind_mingjian',
        mingjianBinding: {
          bindingId: m.binding.bindingId,
          appId: m.binding.appId,
          appNodeId: m.binding.appNodeId,
          botId: m.binding.botId,
          botNodeId: m.binding.botNodeId,
          installationId: m.binding.installationId,
        },
      })}\n`);
      return;
    }

    if (cmd.cmd === 'publish_reviews') {
      const appsService = service.botHost!.appsService;
      const appsAdapter = createGitHubAppsBrokerAdapter({
        appsService,
        githubMergeMethod: 'squash',
        resolveReviewerProfileId: () => 'mingjian',
      });
      for (const [taskId, prNumber] of [['task-abd-42', 42], ['task-abd-43', 43]] as const) {
        await appsAdapter.publishIndependentReview({
          sessionId: REAL_OS_SESSION_ID,
          projectId: 'proj-abd',
          taskId,
          executorProfileId: 'gongshu',
          version: {
            provider: 'github',
            origin: 'https://github.com',
            repository: REPO,
            repositoryId: REPO_NODE_ID,
            number: prNumber,
            baseRef: 'main',
            baseSha: BASE_SHA,
            headSha: HEAD_SHA,
          },
          conclusion: 'success',
          reviewSummary: REVIEW_SUMMARY,
          impactSummary: IMPACT_SUMMARY,
          assertSessionLive: () => {},
        });
      }
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'publish_reviews' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_locked') {
      desktopLocked = Boolean(cmd.value);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_locked' })}\n`);
      return;
    }

    if (cmd.cmd === 'set_drop_merge_42') {
      dropMergeResponseOnPr42 = Boolean(cmd.value);
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'set_drop_merge_42' })}\n`);
      return;
    }

    if (cmd.cmd === 'restart') {
      await service.close();
      service = await startRealBroker({ enableWrites: true });
      process.stdout.write(`${JSON.stringify({
        ok: true,
        cmd: 'restart',
        readiness: service.readiness,
      })}\n`);
      return;
    }

    if (cmd.cmd === 'get_state') {
      const journalPath = path.join(secretStoreDir, 'change-grants.journal.json');
      process.stdout.write(`${JSON.stringify({
        ok: true,
        cmd: 'get_state',
        counters,
        hasReviewerStoreFile: existsSync(path.join(secretStoreDir, 'project-reviewers.enc.json')),
        hasJournalFile: existsSync(journalPath),
        journalContent: existsSync(journalPath) ? readFileSync(journalPath, 'utf8') : '',
      })}\n`);
      return;
    }

    if (cmd.cmd === 'shutdown') {
      await service.close();
      process.stdout.write(`${JSON.stringify({ ok: true, cmd: 'shutdown' })}\n`);
      process.exit(0);
    }
  });
}

main().catch((err) => {
  process.stderr.write(`${String(err)}\n`);
  process.exit(1);
});
