import assert from 'node:assert/strict';
import test from 'node:test';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { QUEST_PULL_QUERY } from '../../change-providers/github.js';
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
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'forbidden_graphql_query',
  );
  // Arbitrary read-only GraphQL queries, wrong PR/repo variables, and extra fields are also rejected (B1).
  await assert.rejects(
    () => readTransport({
      url: `${GITHUB_API_ORIGIN}/graphql`,
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
      body: { query: 'query { viewer { login } }', variables: { owner: 'acme', name: 'quest', number: 42 } },
    }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'forbidden_graphql_query',
  );
  await assert.rejects(
    () => readTransport({
      url: `${GITHUB_API_ORIGIN}/graphql`,
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
      body: { query: QUEST_PULL_QUERY, variables: { owner: 'acme', name: 'quest', number: 43 } },
    }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'forbidden_graphql_variables',
  );
  await assert.rejects(
    () => readTransport({
      url: `${GITHUB_API_ORIGIN}/graphql`,
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
      body: { query: QUEST_PULL_QUERY, variables: { owner: 'other', name: 'repo', number: 42 } },
    }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'forbidden_graphql_variables',
  );
  await assert.rejects(
    () => readTransport({
      url: `${GITHUB_API_ORIGIN}/graphql`,
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
      body: {
        query: QUEST_PULL_QUERY,
        variables: { owner: 'acme', name: 'quest', number: 42 },
        extensions: { persistedQuery: {} },
      },
    }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'forbidden_graphql_query',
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

test('B2: concurrent reauth flows for the same binding replace it at most once', async () => {
  const harness = createServiceHarness();
  const initial = await harness.bindUser('acme/quest');

  const reauth1 = await harness.service.startReauthentication({
    bindingId: initial.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/quest',
  });
  const reauth2 = await harness.service.startReauthentication({
    bindingId: initial.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/quest',
  });

  harness.advance(5_000);
  const done1 = await harness.service.pollAuthorization({
    flowId: reauth1.flowId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
  });
  assert.equal(done1.state, 'completed');
  assert.ok(done1.bindingRef);

  // Second reauth targeting the already-replaced binding must not succeed or create a duplicate.
  await assert.rejects(
    () => harness.service.pollAuthorization({
      flowId: reauth2.flowId,
      sessionId: 'sess-human-1',
      initiatorId: 'user-1',
    }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'flow_not_active',
  );
  const refs = harness.service.listBindingRefs('sess-human-1', 'user-1');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].bindingId, done1.bindingRef.bindingId);
});

test('B2: unbind while requestDeviceCode is suspended prevents flow creation and late rebind', async () => {
  let now = 1_700_000_000_000;
  let deviceCodeCalls = 0;
  let releaseSecondDeviceCode!: () => void;
  const secondDeviceCodeStarted = new Promise<void>((resolve) => {
    releaseSecondDeviceCode = resolve;
  });
  let finishSecondDeviceCode!: (res: GitHubHttpResponse) => void;

  const service = createGitHubUserCredentialService({
    appClientId: 'Iv1.syntheticApp',
    isolationGuard: createPlatformIsolationGuard({
      platform: 'linux',
      mechanism: 'linux-systemd-user-isolated',
      verified: true,
    }),
    sessionVerifier: {
      verifyHumanSession: (sessionId, initiatorId) => ({
        sessionId,
        initiatorId,
        principalType: 'human',
        authenticatedAt: 1_699_999_000_000,
      }),
    },
    promptChannel: { open() {}, update() {} },
    httpTransport: async (req) => {
      if (req.url === GITHUB_DEVICE_CODE_URL) {
        deviceCodeCalls += 1;
        if (deviceCodeCalls === 1) {
          return jsonResponse({
            device_code: 'synth_dc_initial',
            user_code: 'INIT-0001',
            verification_uri: 'https://github.com/login/device',
            expires_in: 600,
            interval: 5,
          });
        }
        releaseSecondDeviceCode();
        return new Promise<GitHubHttpResponse>((resolve) => {
          finishSecondDeviceCode = resolve;
        });
      }
      if (req.url === GITHUB_ACCESS_TOKEN_URL) {
        return jsonResponse({
          access_token: 'ghu_syntheticInitialToken12345',
          token_type: 'bearer',
          scope: '',
        });
      }
      if (req.url === `${GITHUB_API_ORIGIN}/user`) {
        return jsonResponse({ node_id: 'U_kgDOHuman1', login: 'alice', type: 'User' });
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    },
    clock: () => now,
  });

  // Bind initial user
  const f1 = await service.startAuthorization({ sessionId: 'sess-human-1', initiatorId: 'user-1' });
  now += 5_000;
  const done1 = await service.pollAuthorization({ flowId: f1.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.ok(done1.bindingRef);

  // Start reauth -> suspends inside requestDeviceCode
  const pendingReauth = service.startReauthentication({
    bindingId: done1.bindingRef.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
  });
  await secondDeviceCodeStarted;

  // Unbind runs while requestDeviceCode is suspended
  await service.unbind({
    bindingId: done1.bindingRef.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
  });

  // Now requestDeviceCode resolves -> must reject and leave zero bindings
  finishSecondDeviceCode(jsonResponse({
    device_code: 'synth_dc_late_reauth',
    user_code: 'LATE-0002',
    verification_uri: 'https://github.com/login/device',
    expires_in: 600,
    interval: 5,
  }));
  await assert.rejects(
    () => pendingReauth,
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'flow_cancelled_by_unbind',
  );
  assert.equal(service.listBindingRefs('sess-human-1', 'user-1').length, 0);
});

test('revoking repository permission on re-verification invalidates previously authorized repository', async () => {
  let now = 1_700_000_000_000;
  let allowPush = true;

  const service = createGitHubUserCredentialService({
    appClientId: 'Iv1.syntheticApp',
    isolationGuard: createPlatformIsolationGuard({
      platform: 'linux',
      mechanism: 'linux-systemd-user-isolated',
      verified: true,
    }),
    sessionVerifier: {
      verifyHumanSession: (sessionId, initiatorId) => ({
        sessionId,
        initiatorId,
        principalType: 'human',
        authenticatedAt: 1_699_999_000_000,
      }),
    },
    promptChannel: { open() {}, update() {} },
    httpTransport: async (req) => {
      if (req.url === GITHUB_DEVICE_CODE_URL) {
        return jsonResponse({
          device_code: 'synth_dc_repo_revoke',
          user_code: 'REPO-0001',
          verification_uri: 'https://github.com/login/device',
          expires_in: 600,
          interval: 5,
        });
      }
      if (req.url === GITHUB_ACCESS_TOKEN_URL) {
        return jsonResponse({
          access_token: 'ghu_syntheticRepoToken12345',
          token_type: 'bearer',
          scope: '',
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
          permissions: { admin: false, maintain: false, push: allowPush, triage: true, pull: true },
        });
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    },
    clock: () => now,
  });

  const flow = await service.startAuthorization({
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/quest',
  });
  now += 5_000;
  const done = await service.pollAuthorization({ flowId: flow.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.ok(done.bindingRef);
  assert.deepEqual(done.bindingRef.authorizedRepositories, ['acme/quest']);

  const readTransport = service.createScopedReadTransport({
    bindingId: done.bindingRef.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/quest',
    number: 42,
  });

  // Downgrade permissions on platform and re-verify
  allowPush = false;
  const recheck = await service.verifyRepositoryAccess({
    bindingId: done.bindingRef.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/quest',
  });
  assert.equal(recheck.canApprove, false);
  assert.deepEqual(
    service.getBindingRef(done.bindingRef.bindingId, 'sess-human-1', 'user-1')?.authorizedRepositories,
    [],
  );

  // Existing read transport and new approval authorization must now be denied
  await assert.rejects(
    () => readTransport({
      url: `${GITHUB_API_ORIGIN}/user`,
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
    }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'repository_not_authorized',
  );
  const deniedApproval = service.authorizePullRequestApproval({
    bindingId: done.bindingRef.bindingId,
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
      humanId: done.bindingRef.humanId,
    },
  });
  assert.equal(deniedApproval, undefined);
});

test('concurrent verifyRepositoryAccess does not let stale push:true restore revoked repo and leaves other repos intact', async () => {
  let now = 1_700_000_000_000;
  let questRepoCalls = 0;
  let sessionAlive = true;
  let releaseFirstRecheck!: () => void;
  const firstRecheckStarted = new Promise<void>((resolve) => {
    releaseFirstRecheck = resolve;
  });
  let finishFirstRecheck!: (res: GitHubHttpResponse) => void;

  const service = createGitHubUserCredentialService({
    appClientId: 'Iv1.syntheticApp',
    isolationGuard: createPlatformIsolationGuard({
      platform: 'linux',
      mechanism: 'linux-systemd-user-isolated',
      verified: true,
    }),
    sessionVerifier: {
      verifyHumanSession: (sessionId, initiatorId) => (
        sessionAlive
          ? { sessionId, initiatorId, principalType: 'human', authenticatedAt: 1_699_999_000_000 }
          : undefined
      ),
    },
    promptChannel: { open() {}, update() {} },
    httpTransport: async (req) => {
      if (req.url === GITHUB_DEVICE_CODE_URL) {
        return jsonResponse({
          device_code: 'synth_dc_concurrent_repo',
          user_code: 'CREP-0001',
          verification_uri: 'https://github.com/login/device',
          expires_in: 600,
          interval: 5,
        });
      }
      if (req.url === GITHUB_ACCESS_TOKEN_URL) {
        return jsonResponse({
          access_token: 'ghu_syntheticConcurrentRepoToken12345',
          token_type: 'bearer',
          scope: '',
        });
      }
      if (req.url === `${GITHUB_API_ORIGIN}/user`) {
        return jsonResponse({ node_id: 'U_kgDOHuman1', login: 'alice', type: 'User' });
      }
      if (req.url === `${GITHUB_API_ORIGIN}/repos/acme/quest`) {
        questRepoCalls += 1;
        if (questRepoCalls === 1) {
          return jsonResponse({
            node_id: 'R_kgDORepo1',
            full_name: 'acme/quest',
            archived: false,
            disabled: false,
            permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
          });
        }
        if (questRepoCalls === 2) {
          releaseFirstRecheck();
          return new Promise<GitHubHttpResponse>((resolve) => {
            finishFirstRecheck = resolve;
          });
        }
        return jsonResponse({
          node_id: 'R_kgDORepo1',
          full_name: 'acme/quest',
          archived: false,
          disabled: false,
          permissions: { admin: false, maintain: false, push: false, triage: true, pull: true },
        });
      }
      if (req.url === `${GITHUB_API_ORIGIN}/repos/acme/other`) {
        return jsonResponse({
          node_id: 'R_kgDORepo2',
          full_name: 'acme/other',
          archived: false,
          disabled: false,
          permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
        });
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    },
    clock: () => now,
  });

  // Bind with acme/quest and also authorize acme/other.
  const flow = await service.startAuthorization({
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/quest',
  });
  now += 5_000;
  const done = await service.pollAuthorization({ flowId: flow.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.ok(done.bindingRef);
  const bindingId = done.bindingRef.bindingId;

  const otherCheck = await service.verifyRepositoryAccess({
    bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/other',
  });
  assert.equal(otherCheck.canApprove, true);

  const questReadTransport = service.createScopedReadTransport({
    bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/quest',
    number: 42,
  });
  const otherReadTransport = service.createScopedReadTransport({
    bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/other',
    number: 7,
  });

  // Start recheck #1 (will resolve late with stale push:true)
  const recheck1 = service.verifyRepositoryAccess({
    bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/quest',
  });
  await firstRecheckStarted;

  // Start recheck #2 (resolves first with push:false, revoking acme/quest)
  const recheck2 = await service.verifyRepositoryAccess({
    bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/quest',
  });
  assert.equal(recheck2.canApprove, false);
  assert.deepEqual(
    service.getBindingRef(bindingId, 'sess-human-1', 'user-1')?.authorizedRepositories,
    ['acme/other'],
  );

  // Release stale recheck #1 with push:true -> must reject and MUST NOT restore acme/quest.
  finishFirstRecheck(jsonResponse({
    node_id: 'R_kgDORepo1',
    full_name: 'acme/quest',
    archived: false,
    disabled: false,
    permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
  }));
  await assert.rejects(
    () => recheck1,
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'stale_repository_verification',
  );
  assert.deepEqual(
    service.getBindingRef(bindingId, 'sess-human-1', 'user-1')?.authorizedRepositories,
    ['acme/other'],
  );

  // Old quest readTransport and new quest approval must stay denied.
  await assert.rejects(
    () => questReadTransport({
      url: `${GITHUB_API_ORIGIN}/user`,
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(1000),
    }),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'repository_not_authorized',
  );
  assert.equal(
    service.authorizePullRequestApproval({
      bindingId,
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
        humanId: done.bindingRef.humanId,
      },
    }),
    undefined,
  );

  // Unrelated repository acme/other remains fully operational.
  const otherUserRes = await otherReadTransport({
    url: `${GITHUB_API_ORIGIN}/user`,
    method: 'GET',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(1000),
  });
  assert.equal(otherUserRes.status, 200);
  assert.ok(
    service.authorizePullRequestApproval({
      bindingId,
      sessionId: 'sess-human-1',
      initiatorId: 'user-1',
      grant: {
        provider: 'github',
        origin: 'https://github.com',
        repository: 'acme/other',
        repositoryId: 'R_kgDORepo2',
        number: 7,
        baseRef: 'main',
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        title: 'Other PR',
        review: 'Reviewed',
        impact: 'Isolated',
        independentReview: 'passed',
        operation: 'approve',
        humanId: done.bindingRef.humanId,
      },
    }),
  );

  // Revoking session while verifyRepositoryAccess is in-flight prevents commit and rejects.
  let releaseInFlightRevoke!: () => void;
  const inFlightRevokeStarted = new Promise<void>((resolve) => {
    releaseInFlightRevoke = resolve;
  });
  let finishInFlightRevoke!: (res: GitHubHttpResponse) => void;
  let revokeSessionAlive = true;
  const revokeService = createGitHubUserCredentialService({
    appClientId: 'Iv1.syntheticApp',
    isolationGuard: createPlatformIsolationGuard({
      platform: 'linux',
      mechanism: 'linux-systemd-user-isolated',
      verified: true,
    }),
    sessionVerifier: {
      verifyHumanSession: (sessionId, initiatorId) => (
        revokeSessionAlive
          ? { sessionId, initiatorId, principalType: 'human', authenticatedAt: 1_699_999_000_000 }
          : undefined
      ),
    },
    promptChannel: { open() {}, update() {} },
    httpTransport: async (req) => {
      if (req.url === GITHUB_DEVICE_CODE_URL) {
        return jsonResponse({
          device_code: 'synth_dc_revoke_inflight',
          user_code: 'REVK-0001',
          verification_uri: 'https://github.com/login/device',
          expires_in: 600,
          interval: 5,
        });
      }
      if (req.url === GITHUB_ACCESS_TOKEN_URL) {
        return jsonResponse({
          access_token: 'ghu_syntheticRevokeInFlight12345',
          token_type: 'bearer',
          scope: '',
        });
      }
      if (req.url === `${GITHUB_API_ORIGIN}/user`) {
        return jsonResponse({ node_id: 'U_kgDOHuman1', login: 'alice', type: 'User' });
      }
      if (req.url === `${GITHUB_API_ORIGIN}/repos/acme/late`) {
        releaseInFlightRevoke();
        return new Promise<GitHubHttpResponse>((resolve) => {
          finishInFlightRevoke = resolve;
        });
      }
      throw new Error(`Unexpected URL: ${req.url}`);
    },
    clock: () => now,
  });
  const rf = await revokeService.startAuthorization({ sessionId: 'sess-human-1', initiatorId: 'user-1' });
  now += 5_000;
  const rd = await revokeService.pollAuthorization({ flowId: rf.flowId, sessionId: 'sess-human-1', initiatorId: 'user-1' });
  assert.ok(rd.bindingRef);
  const inFlightCheck = revokeService.verifyRepositoryAccess({
    bindingId: rd.bindingRef.bindingId,
    sessionId: 'sess-human-1',
    initiatorId: 'user-1',
    repository: 'acme/late',
  });
  await inFlightRevokeStarted;
  revokeSessionAlive = false;
  finishInFlightRevoke(jsonResponse({
    node_id: 'R_kgDORepoLate',
    full_name: 'acme/late',
    archived: false,
    disabled: false,
    permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
  }));
  await assert.rejects(
    () => inFlightCheck,
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'untrusted_session',
  );
  // Restore session briefly to verify acme/late was NOT added to authorizedRepositories.
  revokeSessionAlive = true;
  assert.deepEqual(
    revokeService.getBindingRef(rd.bindingRef.bindingId, 'sess-human-1', 'user-1')?.authorizedRepositories,
    [],
  );
});
