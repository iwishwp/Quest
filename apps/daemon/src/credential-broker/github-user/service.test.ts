import assert from 'node:assert/strict';
import test from 'node:test';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { createChangeProvider } from '../../change-providers/index.js';
import type { Binding } from '../../change-providers/types.js';
import {
  createGitHubUserCredentialService,
  createPlatformIsolationGuard,
  GITHUB_ACCESS_TOKEN_URL,
  GITHUB_API_ORIGIN,
  GITHUB_DEVICE_CODE_URL,
  GitHubUserCredentialError,
} from './index.js';
import type {
  GitHubHttpRequest,
  GitHubHttpResponse,
  GitHubUserAuditEvent,
  TrustedSessionVerifier,
} from './index.js';

const HEAD_SHA = '1111111111111111111111111111111111111111';
const BASE_SHA = '2222222222222222222222222222222222222222';

function jsonResponse(body: unknown, status = 200, redirected = false): GitHubHttpResponse {
  return { status, redirected, json: async () => body };
}

function createServiceHarness(options?: {
  verifiedIsolation?: boolean;
  repoPermissions?: { admin: boolean; maintain: boolean; push: boolean; triage: boolean; pull: boolean };
  tokenExpiresIn?: number;
}) {
  let now = 1_700_000_000_000;
  let sessionAlive = true;
  let tokenCounter = 0;
  let approvedCommit: string | undefined;
  const reviewCalls: Array<{ url: string; method: string; body?: string }> = [];
  const audits: GitHubUserAuditEvent[] = [];

  const sessionVerifier: TrustedSessionVerifier = {
    verifyHumanSession(sessionId, initiatorId) {
      if (!sessionAlive) return undefined;
      if (sessionId === 'sess-human-1' && initiatorId === 'user-1') {
        return {
          sessionId,
          initiatorId,
          principalType: 'human',
          authenticatedAt: 1_699_999_000_000,
        };
      }
      return undefined;
    },
  };

  const repoPermissions = options?.repoPermissions ?? {
    admin: false,
    maintain: false,
    push: true,
    triage: true,
    pull: true,
  };

  const httpTransport = async (req: GitHubHttpRequest): Promise<GitHubHttpResponse> => {
    if (req.url === GITHUB_DEVICE_CODE_URL) {
      return jsonResponse({
        device_code: `synth_dc_${tokenCounter + 1}`,
        user_code: 'QST1-2345',
        verification_uri: 'https://github.com/login/device',
        expires_in: 600,
        interval: 5,
      });
    }
    if (req.url === GITHUB_ACCESS_TOKEN_URL) {
      tokenCounter += 1;
      return jsonResponse({
        access_token: `ghu_syntheticUserToken_${tokenCounter}_SECRET`,
        token_type: 'bearer',
        scope: '',
        expires_in: options?.tokenExpiresIn ?? 3600,
      });
    }
    if (req.url === `${GITHUB_API_ORIGIN}/user`) {
      return jsonResponse({ node_id: 'U_kgDOHuman1', login: 'alice', type: 'User' });
    }
    if (req.url === `${GITHUB_API_ORIGIN}/repos/acme/quest`) {
      return jsonResponse({
        node_id: 'R_kgDORepo1',
        full_name: 'acme/quest',
        archived: false,
        disabled: false,
        permissions: repoPermissions,
      });
    }
    if (req.url === `${GITHUB_API_ORIGIN}/graphql` && req.method === 'POST') {
      return jsonResponse({
        data: {
          repository: {
            id: 'R_kgDORepo1',
            nameWithOwner: 'acme/quest',
            pullRequest: {
              number: 42,
              title: 'Synthetic PR',
              state: 'OPEN',
              isDraft: false,
              baseRefName: 'main',
              baseRef: { target: { oid: BASE_SHA } },
              headRefOid: HEAD_SHA,
              author: { id: 'U_kgDOAuthorOther' },
              mergedAt: null,
              mergedBy: null,
              mergeCommit: null,
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              reviewDecision: approvedCommit === HEAD_SHA ? 'APPROVED' : 'REVIEW_REQUIRED',
              latestOpinionatedReviews: {
                pageInfo: { hasNextPage: false },
                nodes: approvedCommit
                  ? [{ state: 'APPROVED', author: { __typename: 'User', login: 'alice', id: 'U_kgDOHuman1' }, commit: { oid: approvedCommit } }]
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
    if (req.url === `${GITHUB_API_ORIGIN}/repos/acme/quest/pulls/42/reviews` && req.method === 'POST') {
      reviewCalls.push({ url: req.url, method: req.method, body: req.body });
      const parsed = JSON.parse(req.body ?? '{}') as { commit_id?: string };
      approvedCommit = parsed.commit_id;
      return jsonResponse({ id: 9001, state: 'APPROVED' }, 200);
    }
    throw new Error(`Unexpected GitHub request: ${req.method} ${req.url}`);
  };

  const service = createGitHubUserCredentialService({
    appClientId: 'Iv1.syntheticApp',
    isolationGuard: options?.verifiedIsolation === false
      ? undefined
      : createPlatformIsolationGuard({
        platform: 'linux',
        mechanism: 'linux-systemd-user-isolated',
        verified: true,
      }),
    sessionVerifier,
    promptChannel: { open() {}, update() {} },
    httpTransport,
    clock: () => now,
    audit: (event) => audits.push(event),
  });

  async function bindUser(repository = 'acme/quest') {
    const flow = await service.startAuthorization({
      sessionId: 'sess-human-1',
      initiatorId: 'user-1',
      expectedAccount: { login: 'alice' },
      repository,
    });
    now += 5_000;
    const completed = await service.pollAuthorization({
      flowId: flow.flowId,
      sessionId: 'sess-human-1',
      initiatorId: 'user-1',
    });
    assert.equal(completed.state, 'completed');
    assert.ok(completed.bindingRef);
    return completed.bindingRef;
  }

  return {
    service,
    bindUser,
    reviewCalls,
    audits,
    advance(ms: number) {
      now += ms;
    },
    revokeSession() {
      sessionAlive = false;
    },
  };
}

test('service defaults to disabled when no verified isolation guard is provided', async () => {
  const harness = createServiceHarness({ verifiedIsolation: false });
  assert.equal(harness.service.getIsolationStatus().verified, false);
  await assert.rejects(
    () => harness.service.startAuthorization({ sessionId: 'sess-human-1', initiatorId: 'user-1' }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'isolation_disabled',
  );
});

test('service authorizes single-use PR approval compatible with createChangeProvider and forbids merge', async () => {
  const harness = createServiceHarness();
  const ref = await harness.bindUser('acme/quest');

  const readTransport = harness.service.createScopedReadTransport({
    bindingId: ref.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/quest',
    number: 42,
  });

  // Read transport rejects arbitrary URLs and GraphQL mutations.
  await assert.rejects(
    () => readTransport({
      url: 'https://api.github.com/repos/acme/quest/pulls/42/merge',
      method: 'PUT',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
    }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'forbidden_read_endpoint',
  );
  await assert.rejects(
    () => readTransport({
      url: `${GITHUB_API_ORIGIN}/graphql`,
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
      body: { query: 'mutation { mergePullRequest(input: {}) { clientMutationId } }' },
    }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'forbidden_graphql_mutation',
  );

  // Merge operation is unconditionally refused by user credential service.
  const deniedMerge = harness.service.authorizePullRequestApproval({
    bindingId: ref.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    grant: {
      provider: 'github',
      origin: 'https://github.com',
      repository: 'acme/quest',
      repositoryId: 'R_kgDORepo1',
      number: 42,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      operation: 'merge',
      executorId: 'BOT_kgDOExec1',
      executorProfileId: 'role-codex',
    },
  });
  assert.equal(deniedMerge, undefined);

  // Wire into M3.6.5 createChangeProvider and execute human PR approval.
  const binding: Binding = {
    provider: 'github',
    repository: 'acme/quest',
    repositoryId: 'R_kgDORepo1',
    number: 42,
    humanId: ref.humanId,
    executorId: 'BOT_kgDOExec1',
    executorProfileId: 'role-codex',
    read: readTransport,
    authorize: async (grant) => harness.service.authorizePullRequestApproval({
      bindingId: ref.bindingId,
      sessionId: 'sess-human-1',
      initiatorId: 'user-1',
      grant,
    }),
    review: async (version) => ({
      ...version,
      independentReview: 'passed',
      review: 'Independent review passed.',
      impact: 'Scoped credential service only.',
    }),
  };

  const provider = createChangeProvider(binding);
  const facts = await provider.inspect({ provider: 'github', repository: 'acme/quest', number: 42 });
  assert.equal(facts.approvedBy, undefined);

  await provider.approve(facts);
  assert.equal(harness.reviewCalls.length, 1);
  assert.deepEqual(JSON.parse(harness.reviewCalls[0].body ?? '{}'), {
    event: 'APPROVE',
    commit_id: HEAD_SHA,
  });

  // Attempting merge through the provider with user credential service fails closed with ChangeWriteRejected.
  const afterApprove = await provider.inspect({ provider: 'github', repository: 'acme/quest', number: 42 });
  assert.equal(afterApprove.approvedBy, 'alice');
  await assert.rejects(
    () => provider.merge(afterApprove, 'role-codex'),
    ChangeWriteRejected,
  );
});

test('scoped approve transport blocks direct merge URL, wrong commit_id, replay, and pre-write revocation', async () => {
  const harness = createServiceHarness();
  const ref = await harness.bindUser('acme/quest');

  const approveTransport = harness.service.authorizePullRequestApproval({
    bindingId: ref.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    grant: {
      provider: 'github',
      origin: 'https://github.com',
      repository: 'acme/quest',
      repositoryId: 'R_kgDORepo1',
      number: 42,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      title: 'Synthetic PR',
      review: 'Reviewed',
      impact: 'Isolated',
      independentReview: 'passed',
      operation: 'approve',
      humanId: ref.humanId,
    },
  });
  assert.ok(approveTransport);

  // Direct /merge attempt throws ChangeWriteRejected
  await assert.rejects(
    () => approveTransport({
      url: `${GITHUB_API_ORIGIN}/repos/acme/quest/pulls/42/merge`,
      method: 'PUT',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
      body: { sha: HEAD_SHA, merge_method: 'squash' },
    }),
    ChangeWriteRejected,
  );

  // Wrong commit_id throws ChangeWriteRejected without consuming
  await assert.rejects(
    () => approveTransport({
      url: `${GITHUB_API_ORIGIN}/repos/acme/quest/pulls/42/reviews`,
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
      body: { event: 'APPROVE', commit_id: BASE_SHA },
    }),
    ChangeWriteRejected,
  );

  // First valid approve succeeds
  const res = await approveTransport({
    url: `${GITHUB_API_ORIGIN}/repos/acme/quest/pulls/42/reviews`,
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(1000),
    body: { event: 'APPROVE', commit_id: HEAD_SHA },
  });
  assert.equal(res.status, 200);

  // Second write on same single-use transport throws ChangeWriteRejected
  await assert.rejects(
    () => approveTransport({
      url: `${GITHUB_API_ORIGIN}/repos/acme/quest/pulls/42/reviews`,
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
      body: { event: 'APPROVE', commit_id: HEAD_SHA },
    }),
    ChangeWriteRejected,
  );

  // Pre-write session revocation blocks write with ChangeWriteRejected
  const secondTransport = harness.service.authorizePullRequestApproval({
    bindingId: ref.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    grant: {
      provider: 'github',
      origin: 'https://github.com',
      repository: 'acme/quest',
      repositoryId: 'R_kgDORepo1',
      number: 42,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      title: 'Synthetic PR',
      review: 'Reviewed',
      impact: 'Isolated',
      independentReview: 'passed',
      operation: 'approve',
      humanId: ref.humanId,
    },
  });
  assert.ok(secondTransport);
  harness.revokeSession();
  await assert.rejects(
    () => secondTransport({
      url: `${GITHUB_API_ORIGIN}/repos/acme/quest/pulls/42/reviews`,
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
      body: { event: 'APPROVE', commit_id: HEAD_SHA },
    }),
    ChangeWriteRejected,
  );
});

test('reauthentication rotates bindingId and unbind immediately invalidates token and pending flows', async () => {
  const harness = createServiceHarness({ tokenExpiresIn: 60 });
  const initial = await harness.bindUser('acme/quest');

  // Token expires -> triggers reauth_required
  harness.advance(61_000);
  const deniedAfterExpiry = harness.service.authorizePullRequestApproval({
    bindingId: initial.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    grant: {
      provider: 'github',
      origin: 'https://github.com',
      repository: 'acme/quest',
      repositoryId: 'R_kgDORepo1',
      number: 42,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      title: 'Synthetic PR',
      review: 'Reviewed',
      impact: 'Isolated',
      independentReview: 'passed',
      operation: 'approve',
      humanId: initial.humanId,
    },
  });
  assert.equal(deniedAfterExpiry, undefined);
  assert.equal(
    harness.service.getBindingRef(initial.bindingId, 'sess-human-1', 'user-1')?.status,
    'reauth_required',
  );

  // Re-authenticate -> produces new bindingId and removes old one
  const reauthFlow = await harness.service.startReauthentication({
    bindingId: initial.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/quest',
  });
  assert.equal(reauthFlow.purpose, 'reauth');
  harness.advance(5_000);
  const reauthDone = await harness.service.pollAuthorization({
    flowId: reauthFlow.flowId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
  });
  assert.equal(reauthDone.state, 'completed');
  assert.ok(reauthDone.bindingRef);
  assert.notEqual(reauthDone.bindingRef.bindingId, initial.bindingId);
  assert.equal(harness.service.getBindingRef(initial.bindingId, 'sess-human-1', 'user-1'), undefined);

  // Unbind removes active binding and returns GitHub revocation hint
  const unbindResult = await harness.service.unbind({
    bindingId: reauthDone.bindingRef.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
  });
  assert.equal(unbindResult.unbound, true);
  assert.match(unbindResult.githubRevocationHint, /GitHub/);
  assert.equal(harness.service.listBindingRefs('sess-human-1', 'user-1').length, 0);

  // Ensure no synthetic token ever leaked into audit events.
  assert.equal(JSON.stringify(harness.audits).includes('ghu_syntheticUserToken'), false);
});

test('repository without write permission cannot be authorized for PR approval', async () => {
  const harness = createServiceHarness({
    repoPermissions: { admin: false, maintain: false, push: false, triage: true, pull: true },
  });
  const flow = await harness.service.startAuthorization({
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/quest',
  });
  harness.advance(5_000);
  const result = await harness.service.pollAuthorization({
    flowId: flow.flowId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
  });
  assert.equal(result.state, 'failed');
  assert.equal(harness.service.listBindingRefs('sess-human-1', 'user-1').length, 0);
});
