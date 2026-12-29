import assert from 'node:assert/strict';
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
  type AttestationSource,
  type AttestedActorKind,
  type BrokerAuditEvent,
  type CallerAttestation,
  type IsolationGuard,
} from '../core/index.js';
import {
  createGitHubUserCredentialService,
  createPlatformIsolationGuard,
  type GitHubHttpRequest,
  type GitHubHttpTransport,
  type GitHubUserAuditEvent,
} from '../github-user/index.js';
import {
  createGitHubIntegratedBroker,
  type GitHubExecutorCredentialProvider,
} from './index.js';

const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const REPO = 'org/repo';
const REPO_ID = 'R_kgDOQuest1';
const HUMAN_ID = 'U_kgDOAlice1';
const EXECUTOR_ID = 'BOT_kgDOGongshu1';

function createIntegratedHarness(options?: {
  journal?: FileGrantJournal | MemoryGrantJournal;
  brokerEpochId?: string;
  enableIsolation?: boolean;
  includeExecutorFixture?: boolean;
}) {
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const advance = (ms: number) => { clock += ms; };

  const httpCalls: GitHubHttpRequest[] = [];
  const executorMergeCalls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  const brokerAudits: BrokerAuditEvent[] = [];
  const userAudits: GitHubUserAuditEvent[] = [];

  let tokenSeq = 0;
  const validTokens = new Set<string>();
  const platform = {
    headSha: HEAD_SHA,
    title: 'M3.6.6 A+B integrated broker PR',
    approved: false,
    merged: false,
    pushPermission: true,
    disconnectNextApprove: false,
    force401OnNextApi: false,
  };

  const sessionState = {
    sessionId: 'sess-human-1',
    initiatorId: 'initiator-alice',
    humanId: HUMAN_ID,
    humanLogin: 'alice',
    active: true,
  };

  const taskState = {
    projectId: 'proj-quest',
    taskId: 'task-366',
    provider: 'github' as const,
    repository: REPO,
    repositoryId: REPO_ID,
    pinnedExecutorProfileId: 'gongshu',
    active: true,
    humanDecisionApprovedHeadSha: undefined as string | undefined,
    humanDecisionRevoked: false,
  };

  const reviewState = {
    independentReview: 'passed' as 'passed' | 'failed',
    review: 'Mingjian independent review passed',
    impact: 'Credential broker A+B integration',
  };

  let callerOverride: ((op: 'read' | 'approve' | 'merge') => CallerAttestation | undefined) | undefined;

  const syntheticHttp: GitHubHttpTransport = async (req) => {
    httpCalls.push(req);
    const parsed = new URL(req.url);

    if (req.method === 'POST' && parsed.href === 'https://github.com/login/device/code') {
      return {
        status: 200,
        redirected: false,
        async json() {
          return {
            device_code: `dev_code_${tokenSeq + 1}`,
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 5,
          };
        },
      };
    }

    if (req.method === 'POST' && parsed.href === 'https://github.com/login/oauth/access_token') {
      tokenSeq += 1;
      const accessToken = `gho_syntheticToken${tokenSeq}abcdefghijklmnop`;
      validTokens.add(accessToken);
      return {
        status: 200,
        redirected: false,
        async json() {
          return {
            access_token: accessToken,
            token_type: 'bearer',
            scope: 'repo',
            expires_in: 28800,
          };
        },
      };
    }

    // API calls require valid Bearer token
    const authHeader = req.headers.Authorization ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length) : '';
    if (platform.force401OnNextApi || !validTokens.has(token)) {
      platform.force401OnNextApi = false;
      return {
        status: 401,
        redirected: false,
        async json() { return { message: 'Bad credentials' }; },
      };
    }

    if (req.method === 'GET' && parsed.href === 'https://api.github.com/user') {
      return {
        status: 200,
        redirected: false,
        async json() {
          return { node_id: HUMAN_ID, login: 'alice', type: 'User' };
        },
      };
    }

    if (req.method === 'GET' && parsed.href === `https://api.github.com/repos/${REPO}`) {
      return {
        status: 200,
        redirected: false,
        async json() {
          return {
            node_id: REPO_ID,
            full_name: REPO,
            archived: false,
            disabled: false,
            permissions: {
              admin: false,
              maintain: false,
              push: platform.pushPermission,
              triage: false,
              pull: true,
            },
          };
        },
      };
    }

    if (req.method === 'POST' && parsed.href === 'https://api.github.com/graphql') {
      const parsedBody = JSON.parse(req.body ?? '{}') as { query?: string; variables?: Record<string, unknown> };
      assert.equal(parsedBody.query, QUEST_PULL_QUERY);
      return {
        status: 200,
        redirected: false,
        async json() {
          return {
            data: {
              repository: {
                id: REPO_ID,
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
                  mergedAt: platform.merged ? '2026-12-29T09:00:00Z' : null,
                  mergedBy: platform.merged ? { id: EXECUTOR_ID, login: 'gongshu[bot]' } : null,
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
      if (platform.disconnectNextApprove) {
        platform.disconnectNextApprove = false;
        throw new Error(`ECONNRESET during review write Bearer ${token}`);
      }
      platform.approved = true;
      return {
        status: 200,
        redirected: false,
        async json() { return { id: 9001, state: 'APPROVED' }; },
      };
    }

    throw new Error(`unexpected synthetic GitHub HTTP request: ${req.method} ${req.url}`);
  };

  const enableIsolation = options?.enableIsolation ?? true;
  const trackBIsolation = enableIsolation
    ? createPlatformIsolationGuard({
      platform: 'linux',
      mechanism: 'linux-systemd-user-isolated',
      verified: true,
    })
    : undefined;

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

  const githubUserService = createGitHubUserCredentialService({
    appClientId: 'Iv1.syntheticQuestHumanApp',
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
    promptChannel: {
      open: () => {},
      update: () => {},
    },
    httpTransport: syntheticHttp,
    clock: now,
    audit: e => userAudits.push(e),
  });

  // Synthetic Track C executor fixture plugged into the reserved seam.
  const executorFixture: GitHubExecutorCredentialProvider | undefined = (options?.includeExecutorFixture ?? true)
    ? {
      getExecutorBinding({ profileId, repository, repositoryId }) {
        if (profileId !== 'gongshu' || repository !== REPO || repositoryId !== REPO_ID) return undefined;
        return {
          bindingRefId: 'ref-c-gongshu-fixture',
          provider: 'github',
          origin: 'https://github.com',
          principalKind: 'agent_profile',
          profileId: 'gongshu',
          principalId: EXECUTOR_ID,
          principalLogin: 'gongshu[bot]',
          repository,
          repositoryId,
          allowedOperations: ['read', 'merge'],
          githubMergeMethod: 'squash',
          revision: 'crev-1',
          status: 'active',
        };
      },
      authorizePullRequestMerge({ repository, number, headSha, githubMergeMethod }) {
        return async (request) => {
          assert.equal(request.method, 'PUT');
          assert.equal(request.url, `https://api.github.com/repos/${repository}/pulls/${number}/merge`);
          assert.deepEqual(request.body, { sha: headSha, merge_method: githubMergeMethod });
          executorMergeCalls.push({ url: request.url, method: request.method, body: request.body });
          platform.merged = true;
          return {
            status: 200,
            redirected: false,
            async json() { return { merged: true, sha: MERGE_SHA }; },
          };
        };
      },
    }
    : undefined;

  const journal = options?.journal ?? new MemoryGrantJournal(options?.brokerEpochId ?? 'epoch-int-1');

  const buildBroker = (overrideJournal = journal, epochId = options?.brokerEpochId ?? 'epoch-int-1') =>
    createGitHubIntegratedBroker({
      githubUserService,
      resolveHumanInitiatorId: sid => (sid === sessionState.sessionId ? sessionState.initiatorId : undefined),
      isolationGuard: trackAIsolation,
      callerVerifier: {
        verifyCaller({ operation }) {
          if (callerOverride) return callerOverride(operation);
          if (operation === 'merge') {
            return {
              source: 'kernel-peer-cred',
              actorKind: 'daemon-executor',
              peerProcessId: 3001,
              executorProfileId: 'gongshu',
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
      reviewVerifier: {
        verifyIndependentReview: async version => ({
          ...version,
          independentReview: reviewState.independentReview,
          review: reviewState.review,
          impact: reviewState.impact,
        }),
      },
      executorProvider: executorFixture,
      grantJournal: overrideJournal,
      auditSink: { record: e => brokerAudits.push(e) },
      brokerEpochId: epochId,
      now,
    });

  const integrated = buildBroker();

  async function bindAndVerifyHuman(): Promise<string> {
    const started = await githubUserService.startAuthorization({
      sessionId: sessionState.sessionId,
      initiatorId: sessionState.initiatorId,
      repository: REPO,
    });
    advance(6_000);
    const completed = await githubUserService.pollAuthorization({
      flowId: started.flowId,
      sessionId: sessionState.sessionId,
      initiatorId: sessionState.initiatorId,
    });
    assert.equal(completed.state, 'completed');
    assert.ok(completed.bindingRef);
    return completed.bindingRef.bindingId;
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
    bindAndVerifyHuman,
    advance,
    scope,
    httpCalls,
    executorMergeCalls,
    brokerAudits,
    userAudits,
    validTokens,
    platform,
    sessionState,
    taskState,
    reviewState,
    setCallerOverride: (fn: typeof callerOverride) => { callerOverride = fn; },
  };
}

test('stays disabled by default when no verified OS isolation guard is provided', () => {
  const h = createIntegratedHarness({ enableIsolation: false });
  const access = createChangeAccess(h.integrated.changeBroker);
  assert.equal(access.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} }), undefined);
  assert.equal(h.httpCalls.length, 0);
});

test('A+B end-to-end: Device Flow bind, controlled read, single-use human approve, reserved C merge, zero secret leaks', async () => {
  const h = createIntegratedHarness();
  await h.bindAndVerifyHuman();

  const access = createChangeAccess(h.integrated.changeBroker);
  const inspectAuth = access.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} });
  assert.ok(inspectAuth);
  const facts = await inspectAuth.provider.inspect(h.scope.ref);
  assert.equal(facts.headSha, HEAD_SHA);
  assert.equal(facts.approvedBy, undefined);

  // Single-use human approve through real Track B service + synthetic GitHub HTTP.
  const approveAuth = access.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} });
  assert.ok(approveAuth);
  await approveAuth.provider.approve(facts);
  assert.equal(h.platform.approved, true);

  const reviewPosts = h.httpCalls.filter(c => c.method === 'POST' && c.url.endsWith('/reviews'));
  assert.equal(reviewPosts.length, 1);

  // Second approve attempt for the same version must be rejected with zero extra POSTs.
  await assert.rejects(() => approveAuth.provider.approve(facts), ChangeWriteRejected);
  assert.equal(h.httpCalls.filter(c => c.method === 'POST' && c.url.endsWith('/reviews')).length, 1);

  // Reserved C seam merges using executor fixture once human decision is recorded on task.
  h.taskState.humanDecisionApprovedHeadSha = HEAD_SHA;
  const approvedFacts = await inspectAuth.provider.inspect(h.scope.ref);
  assert.equal(approvedFacts.approvedBy, 'alice');

  const mergeAuth = access.authorize({ ...h.scope, action: 'merge', assertCurrent: () => {} });
  assert.ok(mergeAuth);
  await mergeAuth.provider.merge(approvedFacts, 'gongshu');
  assert.equal(h.platform.merged, true);
  assert.equal(h.executorMergeCalls.length, 1);

  // Verify zero secrets in bindingId, facts, and both audit trails.
  assert.equal(containsSecretMaterial(inspectAuth.bindingId), false);
  assert.equal(containsSecretMaterial(JSON.stringify(approvedFacts)), false);
  assert.equal(containsSecretMaterial(JSON.stringify(h.brokerAudits)), false);
  const serializedAll = JSON.stringify([inspectAuth.bindingId, approvedFacts, h.brokerAudits, h.userAudits]);
  for (const token of h.validTokens) {
    assert.equal(serializedAll.includes(token), false);
  }
  assert.equal(serializedAll.includes('dev_code_'), false);
  assert.equal(serializedAll.includes('Bearer '), false);
});

test('handles 401 revocation, reauthentication binding rotation, repo revoke, and unbind', async () => {
  const h = createIntegratedHarness();
  const initialBindingId = await h.bindAndVerifyHuman();
  const access = createChangeAccess(h.integrated.changeBroker);

  const before = access.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} });
  assert.ok(before);

  // Trigger 401 from GitHub API -> Track B marks binding reauth_required -> Track A rejects further resolve.
  h.platform.force401OnNextApi = true;
  await assert.rejects(() => before.provider.inspect(h.scope.ref));
  assert.equal(access.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} }), undefined);

  // Complete Device Flow reauthentication -> new bindingId & rotated token -> inspect & approve work again.
  const reauth = await h.githubUserService.startReauthentication({
    bindingId: initialBindingId,
    sessionId: h.sessionState.sessionId,
    initiatorId: h.sessionState.initiatorId,
    repository: REPO,
  });
  h.advance(6_000);
  const done = await h.githubUserService.pollAuthorization({
    flowId: reauth.flowId,
    sessionId: h.sessionState.sessionId,
    initiatorId: h.sessionState.initiatorId,
  });
  assert.equal(done.state, 'completed');
  const rotatedBindingId = done.bindingRef!.bindingId;
  assert.notEqual(rotatedBindingId, initialBindingId);

  const afterReauth = access.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} });
  assert.ok(afterReauth);
  assert.notEqual(afterReauth.bindingId, before.bindingId);
  const facts = await afterReauth.provider.inspect(h.scope.ref);
  assert.equal(facts.headSha, HEAD_SHA);

  // Revoking repo push permission invalidates authorization.
  h.platform.pushPermission = false;
  const repoAccess = await h.githubUserService.verifyRepositoryAccess({
    bindingId: rotatedBindingId,
    sessionId: h.sessionState.sessionId,
    initiatorId: h.sessionState.initiatorId,
    repository: REPO,
  });
  assert.equal(repoAccess.canApprove, false);
  assert.equal(access.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} }), undefined);

  // Restoring repo permission then unbinding immediately blocks access.
  h.platform.pushPermission = true;
  await h.githubUserService.verifyRepositoryAccess({
    bindingId: rotatedBindingId,
    sessionId: h.sessionState.sessionId,
    initiatorId: h.sessionState.initiatorId,
    repository: REPO,
  });
  assert.ok(access.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} }));
  await h.githubUserService.unbind({
    bindingId: rotatedBindingId,
    sessionId: h.sessionState.sessionId,
    initiatorId: h.sessionState.initiatorId,
  });
  assert.equal(access.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} }), undefined);
});

test('enforces version binding: headSha or review drift rejects approval with zero POSTs', async () => {
  const h = createIntegratedHarness();
  await h.bindAndVerifyHuman();
  const access = createChangeAccess(h.integrated.changeBroker);

  const inspectAuth = access.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} });
  assert.ok(inspectAuth);
  const facts = await inspectAuth.provider.inspect(h.scope.ref);

  // PR receives a new commit after inspect.
  h.platform.headSha = 'd'.repeat(40);
  const approveAuth = access.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} });
  assert.ok(approveAuth);
  await assert.rejects(() => approveAuth.provider.approve(facts), ChangeWriteRejected);
  assert.equal(h.httpCalls.filter(c => c.method === 'POST' && c.url.endsWith('/reviews')).length, 0);
});

test('rejects arbitrary GraphQL documents, unknown URLs, and ordinary process impersonation', async () => {
  const h = createIntegratedHarness();
  await h.bindAndVerifyHuman();

  const resolved = h.integrated.changeBroker.resolve({ ...h.scope, action: 'inspect' });
  assert.ok(resolved);
  const callsBefore = h.httpCalls.length;

  await assert.rejects(
    () => resolved.binding.read({
      url: 'https://api.github.com/graphql',
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
      body: {
        query: 'query ArbitraryViewer { viewer { login } }',
        variables: { owner: 'org', name: 'repo', number: 42 },
      },
    }),
    /固定 QuestPull/,
  );

  await assert.rejects(
    () => resolved.binding.read({
      url: 'https://api.github.com/graphql',
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
      body: {
        query: QUEST_PULL_QUERY,
        variables: { owner: 'org', name: 'repo', number: 999 },
      },
    }),
    /查询参数与绑定仓库或 PR 不一致/,
  );

  await assert.rejects(
    () => resolved.binding.read({
      url: 'https://api.github.com/user/repos',
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
    }),
    /禁止访问该 GitHub 接口/,
  );

  // Ordinary process / Agent subprocess / untrusted attestation cannot impersonate human or executor.
  const spoofCases: Array<{ source: AttestationSource; actorKind: AttestedActorKind; action: 'approve' | 'merge' }> = [
    { source: 'kernel-peer-cred', actorKind: 'ordinary-process', action: 'approve' },
    { source: 'kernel-peer-cred', actorKind: 'ordinary-process', action: 'merge' },
    { source: 'kernel-peer-cred', actorKind: 'agent-subprocess', action: 'approve' },
    { source: 'self-reported', actorKind: 'human', action: 'approve' },
    { source: 'frontend-flag', actorKind: 'human', action: 'approve' },
    { source: 'agent-text', actorKind: 'daemon-executor', action: 'merge' },
  ];
  for (const tc of spoofCases) {
    h.setCallerOverride(() => ({
      source: tc.source,
      actorKind: tc.actorKind,
      sessionId: h.sessionState.sessionId,
      humanId: HUMAN_ID,
      executorProfileId: 'gongshu',
      humanInteractionVerified: true,
      verifiedAtMs: 1_700_000_000_000,
    }));
    assert.equal(h.integrated.changeBroker.resolve({ ...h.scope, action: tc.action }), undefined);
  }

  assert.equal(h.httpCalls.length, callsBefore);
});

test('disconnect during approval marks uncertain durably and blocks replay even after broker restart', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m366-ab-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const journalPath = path.join(tmpDir, 'grants.json');

  const journal1 = new FileGrantJournal(journalPath, 'epoch-ab-1', 1_700_000_000_000);
  const h = createIntegratedHarness({ journal: journal1, brokerEpochId: 'epoch-ab-1' });
  await h.bindAndVerifyHuman();

  const access1 = createChangeAccess(h.integrated.changeBroker);
  const inspectAuth = access1.authorize({ ...h.scope, action: 'inspect', assertCurrent: () => {} });
  assert.ok(inspectAuth);
  const facts = await inspectAuth.provider.inspect(h.scope.ref);

  // Simulate network disconnect during POST /reviews.
  h.platform.disconnectNextApprove = true;
  const approveAuth1 = access1.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} });
  assert.ok(approveAuth1);

  await assert.rejects(
    () => approveAuth1.provider.approve(facts),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err instanceof ChangeWriteRejected, false);
      assert.equal(containsSecretMaterial(err.message), false);
      return true;
    },
  );
  assert.equal(h.httpCalls.filter(c => c.method === 'POST' && c.url.endsWith('/reviews')).length, 1);

  // Immediate replay is blocked with zero extra POSTs.
  await assert.rejects(() => approveAuth1.provider.approve(facts), ChangeWriteRejected);
  assert.equal(h.httpCalls.filter(c => c.method === 'POST' && c.url.endsWith('/reviews')).length, 1);

  // Restart broker with new epoch loading the same durable FileGrantJournal -> replay STILL blocked!
  const journal2 = new FileGrantJournal(journalPath, 'epoch-ab-2', 1_700_000_020_000);
  const restarted = h.buildBroker(journal2, 'epoch-ab-2');
  const access2 = createChangeAccess(restarted.changeBroker);
  const approveAuth2 = access2.authorize({ ...h.scope, action: 'approve', assertCurrent: () => {} });
  assert.ok(approveAuth2);
  await assert.rejects(() => approveAuth2.provider.approve(facts), ChangeWriteRejected);
  assert.equal(h.httpCalls.filter(c => c.method === 'POST' && c.url.endsWith('/reviews')).length, 1);
});
