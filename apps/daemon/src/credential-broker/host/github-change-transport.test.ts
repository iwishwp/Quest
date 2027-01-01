import assert from 'node:assert/strict';
import test from 'node:test';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { ProviderError } from '../../change-providers/common.js';
import { github, QUEST_PULL_QUERY } from '../../change-providers/github.js';
import type { Binding, Scope } from '../../change-providers/types.js';
import {
  createGitHubUserCredentialService,
  GitHubUserCredentialError,
  type GitHubHttpRequest,
  type PlatformIsolationGuard,
  type ProtectedPromptChannel,
  type TrustedSessionVerifier,
} from '../github-user/index.js';
import {
  assertAllowedGitHubChangeRequest,
  createControlledGitHubChangeTransport,
  isAllowedGitHubChangeRequest,
  type GitHubChangeFetchLike,
} from './github-change-transport.js';
import type { FetchLike } from './github-device-transport.js';

const HEAD_SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const SYNTHETIC_TOKEN = ['ghu', 'SyntheticUserToken000123456'].join('_');

function makeVerifiedGuard(): PlatformIsolationGuard {
  return {
    evaluate: () => ({
      platform: 'linux',
      mechanism: 'os-isolated-service',
      verified: true,
    }),
  };
}

function makeSessionVerifier(): TrustedSessionVerifier {
  return {
    verifyHumanSession: (sessionId, initiatorId) =>
      sessionId === 'sess-1' && initiatorId === 'human-1'
        ? {
          sessionId,
          initiatorId,
          principalType: 'human',
          authenticatedAt: 1_000,
        }
        : undefined,
  };
}

function makeNoopPromptChannel(): ProtectedPromptChannel {
  return {
    open() {},
    update() {},
  };
}

function makeDeviceFetch(): FetchLike {
  return async (rawUrl, init) => {
    if (init.method === 'POST' && rawUrl === 'https://github.com/login/device/code') {
      return {
        status: 200,
        redirected: false,
        text: async () =>
          JSON.stringify({
            device_code: 'dc_synthetic_1',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 5,
          }),
      };
    }
    if (init.method === 'POST' && rawUrl === 'https://github.com/login/oauth/access_token') {
      return {
        status: 200,
        redirected: false,
        text: async () =>
          JSON.stringify({
            access_token: SYNTHETIC_TOKEN,
            token_type: 'bearer',
            scope: 'repo',
          }),
      };
    }
    if (init.method === 'GET' && rawUrl === 'https://api.github.com/user') {
      return {
        status: 200,
        redirected: false,
        text: async () =>
          JSON.stringify({
            node_id: 'U_human_1',
            login: 'alice-human',
            type: 'User',
          }),
      };
    }
    if (init.method === 'GET' && rawUrl === 'https://api.github.com/repos/acme/quest') {
      return {
        status: 200,
        redirected: false,
        text: async () =>
          JSON.stringify({
            node_id: 'R_repo_1',
            full_name: 'acme/quest',
            archived: false,
            disabled: false,
            permissions: {
              admin: false,
              maintain: false,
              push: true,
              triage: true,
              pull: true,
            },
          }),
      };
    }
    return { status: 404, redirected: false, text: async () => '{"message":"not found"}' };
  };
}

function makeChangeRequest(overrides: Partial<GitHubHttpRequest> = {}): GitHubHttpRequest {
  return {
    url: 'https://api.github.com/graphql',
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${SYNTHETIC_TOKEN}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Quest-Credential-Broker/1.0',
    },
    body: JSON.stringify({
      query: QUEST_PULL_QUERY,
      variables: { owner: 'acme', name: 'quest', number: 42 },
    }),
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
    ...overrides,
  };
}

async function bindHumanUser(httpTransport: ReturnType<typeof createControlledGitHubChangeTransport>) {
  let now = 10_000;
  const service = createGitHubUserCredentialService({
    appClientId: 'Iv1.testclient123',
    isolationGuard: makeVerifiedGuard(),
    sessionVerifier: makeSessionVerifier(),
    promptChannel: makeNoopPromptChannel(),
    httpTransport,
    clock: () => now,
  });

  const flow = await service.startAuthorization({
    sessionId: 'sess-1',
    initiatorId: 'human-1',
    repository: 'acme/quest',
  });
  now += 6_000;
  const polled = await service.pollAuthorization({
    flowId: flow.flowId,
    sessionId: 'sess-1',
    initiatorId: 'human-1',
  });
  assert.equal(polled.state, 'completed');
  const bindingId = polled.bindingRef!.bindingId;
  return { service, bindingId };
}

test('reuses device transport when change transport is disabled by default, and fails closed on PR change requests', async () => {
  let changeFetchCalls = 0;
  const httpTransport = createControlledGitHubChangeTransport({
    deviceTransportOptions: {
      enabled: true,
      appClientId: 'Iv1.testclient123',
      fetchImpl: makeDeviceFetch(),
    },
    // enableChangeTransport omitted -> default false (fail-closed)
    fetchImpl: async () => {
      changeFetchCalls += 1;
      return { status: 200, redirected: false, text: async () => '{}' };
    },
  });

  // Device Flow + /user + /repos/:owner/:repo work through reused device transport
  const { service, bindingId } = await bindHumanUser(httpTransport);

  const readSend = service.createScopedReadTransport({
    bindingId,
    sessionId: 'sess-1',
    initiatorId: 'human-1',
    repository: 'acme/quest',
    number: 42,
  });

  // PR GraphQL read MUST fail closed with upstream_github_change_transport_disabled
  await assert.rejects(
    () =>
      readSend({
        url: 'https://api.github.com/graphql',
        method: 'POST',
        body: {
          query: QUEST_PULL_QUERY,
          variables: { owner: 'acme', name: 'quest', number: 42 },
        },
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      }),
    (err: unknown) =>
      err instanceof GitHubUserCredentialError
      && err.code === 'upstream_github_change_transport_disabled',
  );
  assert.equal(changeFetchCalls, 0);
});

test('production GitHubUserService + github() adapter completes inspect, approve, and human merge over synthetic fetch', async () => {
  const seenChangeCalls: string[] = [];
  const changeFetch: GitHubChangeFetchLike = async (url, init) => {
    seenChangeCalls.push(`${init.method} ${url}`);
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');

    if (init.method === 'POST' && url === 'https://api.github.com/graphql') {
      const parsed = JSON.parse(init.body ?? '{}') as { query: string; variables: Record<string, unknown> };
      assert.equal(parsed.query, QUEST_PULL_QUERY);
      assert.deepEqual(parsed.variables, { owner: 'acme', name: 'quest', number: 42 });
      return {
        status: 200,
        redirected: false,
        text: async () =>
          JSON.stringify({
            data: {
              repository: {
                id: 'R_repo_1',
                nameWithOwner: 'acme/quest',
                pullRequest: {
                  number: 42,
                  title: 'Add controlled change transport',
                  state: 'OPEN',
                  isDraft: false,
                  baseRefName: 'main',
                  baseRef: { target: { oid: BASE_SHA } },
                  headRefOid: HEAD_SHA,
                  author: { id: 'U_author_other' },
                  mergedAt: null,
                  mergedBy: null,
                  mergeCommit: null,
                  mergeable: 'MERGEABLE',
                  mergeStateStatus: 'CLEAN',
                  reviewDecision: 'REVIEW_REQUIRED',
                  latestOpinionatedReviews: {
                    pageInfo: { hasNextPage: false },
                    nodes: [],
                  },
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: HEAD_SHA,
                          statusCheckRollup: { state: 'SUCCESS' },
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
      };
    }

    if (init.method === 'POST' && url === 'https://api.github.com/repos/acme/quest/pulls/42/reviews') {
      assert.deepEqual(JSON.parse(init.body ?? '{}'), {
        event: 'APPROVE',
        commit_id: HEAD_SHA,
      });
      return {
        status: 200,
        redirected: false,
        text: async () => JSON.stringify({ id: 9001, state: 'APPROVED' }),
      };
    }

    if (init.method === 'PUT' && url === 'https://api.github.com/repos/acme/quest/pulls/42/merge') {
      assert.deepEqual(JSON.parse(init.body ?? '{}'), {
        sha: HEAD_SHA,
        merge_method: 'squash',
      });
      return {
        status: 200,
        redirected: false,
        text: async () => JSON.stringify({ merged: true, sha: MERGE_SHA }),
      };
    }

    return { status: 404, redirected: false, text: async () => '{}' };
  };

  const httpTransport = createControlledGitHubChangeTransport({
    deviceTransportOptions: {
      enabled: true,
      appClientId: 'Iv1.testclient123',
      fetchImpl: makeDeviceFetch(),
    },
    enableChangeTransport: true,
    fetchImpl: changeFetch,
  });

  const { service, bindingId } = await bindHumanUser(httpTransport);

  const readSend = service.createScopedReadTransport({
    bindingId,
    sessionId: 'sess-1',
    initiatorId: 'human-1',
    repository: 'acme/quest',
    number: 42,
  });

  const scope: Scope = {
    provider: 'github',
    origin: 'https://github.com',
    repository: 'acme/quest',
    repositoryId: 'R_repo_1',
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
  };

  const binding: Binding = {
    provider: 'github',
    repository: 'acme/quest',
    repositoryId: 'R_repo_1',
    number: 42,
    humanId: 'U_human_1',
    executorId: 'BOT_gongshu',
    executorProfileId: 'profile-gongshu',
    githubMergeMethod: 'squash',
    mergeIdentityMode: 'human',
    authorize: async () => undefined,
    review: async () => undefined,
    read: readSend,
  };

  const adapter = github(binding);
  const snapshot = await adapter.inspect();
  assert.equal(snapshot.headSha, HEAD_SHA);
  assert.equal(snapshot.checks, 'passed');

  const approveSend = service.authorizePullRequestApproval({
    bindingId,
    sessionId: 'sess-1',
    initiatorId: 'human-1',
    grant: {
      ...scope,
      operation: 'approve',
      humanId: 'U_human_1',
      title: 'Add controlled change transport',
      review: 'Reviewed cleanly',
      impact: 'Host transport only',
      independentReview: 'passed',
    },
  });
  assert.ok(approveSend);
  await adapter.identify(approveSend, 'approve');
  await adapter.approve(approveSend, scope);

  const mergeSend = service.authorizePullRequestUserMerge({
    bindingId,
    sessionId: 'sess-1',
    initiatorId: 'human-1',
    policyMode: 'human',
    explicitHumanApproveAndMerge: true,
    grant: {
      ...scope,
      operation: 'merge',
      humanId: 'U_human_1',
      githubMergeMethod: 'squash',
      title: 'Add controlled change transport',
      review: 'Reviewed cleanly',
      impact: 'Host transport only',
      independentReview: 'passed',
    },
  });
  assert.ok(mergeSend);
  await adapter.identify(mergeSend, 'merge');
  await adapter.merge(mergeSend, scope);

  assert.deepEqual(seenChangeCalls, [
    'POST https://api.github.com/graphql',
    'POST https://api.github.com/repos/acme/quest/pulls/42/reviews',
    'PUT https://api.github.com/repos/acme/quest/pulls/42/merge',
  ]);
});

test('rejects arbitrary GraphQL, out-of-scope endpoints/bodies, duplicate/unknown headers, redirects, and echoes no secrets', async () => {
  let changeFetchCalls = 0;
  const httpTransport = createControlledGitHubChangeTransport({
    deviceTransportOptions: {
      enabled: true,
      appClientId: 'Iv1.testclient123',
      fetchImpl: makeDeviceFetch(),
    },
    enableChangeTransport: true,
    maxRequestBytes: 1200,
    fetchImpl: async () => {
      changeFetchCalls += 1;
      return { status: 200, redirected: false, text: async () => '{}' };
    },
  });

  const rejected: GitHubHttpRequest[] = [
    // Arbitrary GraphQL query
    makeChangeRequest({
      body: JSON.stringify({
        query: 'query { viewer { login } }',
        variables: { owner: 'acme', name: 'quest', number: 42 },
      }),
    }),
    // Extra GraphQL top-level field
    makeChangeRequest({
      body: JSON.stringify({
        query: QUEST_PULL_QUERY,
        variables: { owner: 'acme', name: 'quest', number: 42 },
        operationName: 'QuestPull',
      }),
    }),
    // Extra GraphQL variable
    makeChangeRequest({
      body: JSON.stringify({
        query: QUEST_PULL_QUERY,
        variables: { owner: 'acme', name: 'quest', number: 42, extra: true },
      }),
    }),
    // Non-APPROVE review event or extra review field
    makeChangeRequest({
      url: 'https://api.github.com/repos/acme/quest/pulls/42/reviews',
      method: 'POST',
      body: JSON.stringify({ event: 'COMMENT', commit_id: HEAD_SHA }),
    }),
    makeChangeRequest({
      url: 'https://api.github.com/repos/acme/quest/pulls/42/reviews',
      method: 'POST',
      body: JSON.stringify({ event: 'APPROVE', commit_id: HEAD_SHA, body: 'extra' }),
    }),
    // Invalid merge method or extra merge field
    makeChangeRequest({
      url: 'https://api.github.com/repos/acme/quest/pulls/42/merge',
      method: 'PUT',
      body: JSON.stringify({ sha: HEAD_SHA, merge_method: 'force' }),
    }),
    makeChangeRequest({
      url: 'https://api.github.com/repos/acme/quest/pulls/42/merge',
      method: 'PUT',
      body: JSON.stringify({ sha: HEAD_SHA, merge_method: 'squash', commit_title: 'injected' }),
    }),
    // Out-of-scope URLs, methods, query strings, traversal, non-HTTPS
    makeChangeRequest({ url: 'https://evil.example.com/graphql' }),
    makeChangeRequest({ url: 'http://api.github.com/graphql' }),
    makeChangeRequest({ url: 'https://api.github.com/graphql?extra=1' }),
    makeChangeRequest({ url: 'https://api.github.com/repos/acme/quest/issues' }),
    makeChangeRequest({ url: 'https://api.github.com/repos/acme/../evil/pulls/42/merge', method: 'PUT' }),
    makeChangeRequest({ url: 'https://api.github.com/repos/acme/quest/pulls/42/merge', method: 'POST' }),
    // Policy / header violations
    makeChangeRequest({ redirect: 'follow' as unknown as 'error' }),
    makeChangeRequest({ cache: 'default' as unknown as 'no-store' }),
    makeChangeRequest({
      headers: {
        ...makeChangeRequest().headers,
        authorization: `Bearer ${SYNTHETIC_TOKEN}`,
      },
    }),
    makeChangeRequest({
      headers: {
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
    }),
  ];

  for (const req of rejected) {
    await assert.rejects(
      () => httpTransport(req),
      (err: unknown) => err instanceof GitHubUserCredentialError,
    );
  }
  assert.equal(changeFetchCalls, 0);
  assert.equal(isAllowedGitHubChangeRequest(makeChangeRequest()), true);
  assert.throws(
    () =>
      assertAllowedGitHubChangeRequest(
        makeChangeRequest({
          url: 'https://api.github.com/repos/acme/quest/pulls/42/reviews',
          method: 'POST',
          body: JSON.stringify({ event: 'REQUEST_CHANGES', commit_id: HEAD_SHA }),
        }),
      ),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'forbidden_change_payload',
  );

  // Unknown header name MUST NOT be echoed in error message
  await assert.rejects(
    () =>
      httpTransport(
        makeChangeRequest({
          headers: {
            ...makeChangeRequest().headers,
            'X-Secret-Header-Token': 'abc',
          },
        }),
      ),
    (err: unknown) => {
      assert.ok(err instanceof GitHubUserCredentialError);
      assert.ok(!err.message.toLowerCase().includes('x-secret-header-token'));
      return true;
    },
  );
});

test('enforces timeout, streaming response byte cap, redirect rejection, and preserves post-dispatch uncertain write semantics', async () => {
  // 1. Streaming response cap cancels stream, aborts signal, and leaks zero sensitive body content
  let pulls = 0;
  let cancelled = false;
  let aborted = false;
  const streamTransport = createControlledGitHubChangeTransport({
    deviceTransportOptions: {
      enabled: true,
      appClientId: 'Iv1.testclient123',
      fetchImpl: makeDeviceFetch(),
    },
    enableChangeTransport: true,
    maxResponseBytes: 64,
    fetchImpl: async (_url, init) => {
      init.signal.addEventListener('abort', () => {
        aborted = true;
      });
      return {
        status: 200,
        redirected: false,
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls += 1;
              controller.enqueue(
                new TextEncoder().encode(`{"chunk":${pulls},"token":"${SYNTHETIC_TOKEN}_padding_data"}`),
              );
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        text: async () => {
          throw new Error('text() should not be called when streaming body exists');
        },
      };
    },
  });

  await assert.rejects(
    () => streamTransport(makeChangeRequest()),
    (err: unknown) => {
      assert.ok(err instanceof GitHubUserCredentialError);
      assert.equal(err.code, 'response_too_large');
      assert.ok(!err.message.includes(SYNTHETIC_TOKEN));
      return true;
    },
  );
  assert.equal(cancelled, true);
  assert.equal(aborted, true);
  assert.ok(pulls <= 2, `Expected early stream cancellation, got ${pulls} pulls`);

  // 2. Content-Length pre-check cancels stream with 0 pulls
  let clPulls = 0;
  let clCancelled = false;
  const clTransport = createControlledGitHubChangeTransport({
    deviceTransportOptions: {
      enabled: true,
      appClientId: 'Iv1.testclient123',
      fetchImpl: makeDeviceFetch(),
    },
    enableChangeTransport: true,
    maxResponseBytes: 64,
    fetchImpl: async () => ({
      status: 200,
      redirected: false,
      headers: { get: (name) => (name.toLowerCase() === 'content-length' ? '4096' : null) },
      body: new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            clPulls += 1;
            controller.enqueue(new Uint8Array(128));
          },
          cancel() {
            clCancelled = true;
          },
        },
        { highWaterMark: 0 },
      ),
      text: async () => '{}',
    }),
  });
  await assert.rejects(
    () => clTransport(makeChangeRequest()),
    (err: unknown) => err instanceof GitHubUserCredentialError && err.code === 'response_too_large',
  );
  assert.equal(clPulls, 0);
  assert.equal(clCancelled, true);

  // 3. Post-dispatch timeout on approve/merge preserves uncertain ProviderError (NOT ChangeWriteRejected)
  //    and blocks replay of the consumed one-time grant!
  let dispatchCount = 0;
  const uncertainTransport = createControlledGitHubChangeTransport({
    deviceTransportOptions: {
      enabled: true,
      appClientId: 'Iv1.testclient123',
      fetchImpl: makeDeviceFetch(),
    },
    enableChangeTransport: true,
    timeoutMs: 30,
    fetchImpl: async (_url, init) => {
      dispatchCount += 1;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error(`Timed out carrying Bearer ${SYNTHETIC_TOKEN}`);
          err.name = 'AbortError';
          reject(err);
        });
      });
    },
  });

  const { service, bindingId } = await bindHumanUser(uncertainTransport);
  const scope: Scope = {
    provider: 'github',
    origin: 'https://github.com',
    repository: 'acme/quest',
    repositoryId: 'R_repo_1',
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
  };
  const binding: Binding = {
    provider: 'github',
    repository: 'acme/quest',
    repositoryId: 'R_repo_1',
    number: 42,
    humanId: 'U_human_1',
    executorId: 'BOT_gongshu',
    executorProfileId: 'profile-gongshu',
    githubMergeMethod: 'squash',
    mergeIdentityMode: 'human',
    authorize: async () => undefined,
    review: async () => undefined,
    read: service.createScopedReadTransport({
      bindingId,
      sessionId: 'sess-1',
      initiatorId: 'human-1',
      repository: 'acme/quest',
      number: 42,
    }),
  };

  const adapter = github(binding);
  const mergeSend = service.authorizePullRequestUserMerge({
    bindingId,
    sessionId: 'sess-1',
    initiatorId: 'human-1',
    policyMode: 'human',
    explicitHumanApproveAndMerge: true,
    grant: {
      ...scope,
      operation: 'merge',
      humanId: 'U_human_1',
      githubMergeMethod: 'squash',
      title: 'Add controlled change transport',
      review: 'Reviewed cleanly',
      impact: 'Host transport only',
      independentReview: 'passed',
    },
  });
  assert.ok(mergeSend);

  // First dispatch times out -> MUST surface uncertain ProviderError (NOT ChangeWriteRejected) and leak zero token
  await assert.rejects(
    () => adapter.merge(mergeSend, scope),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.ok(!(err instanceof ChangeWriteRejected));
      assert.ok(!err.message.includes(SYNTHETIC_TOKEN));
      assert.ok(err.message.includes('未确认'));
      return true;
    },
  );
  assert.equal(dispatchCount, 1);

  // Second attempt on the same consumed grant MUST be rejected pre-send with ChangeWriteRejected (0 new dispatches)
  await assert.rejects(
    () => adapter.merge(mergeSend, scope),
    (err: unknown) => err instanceof ChangeWriteRejected,
  );
  assert.equal(dispatchCount, 1);
});
