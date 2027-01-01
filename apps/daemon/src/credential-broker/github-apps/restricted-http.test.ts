import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyGitHubAppJwt } from './jwt.js';
import { createTrustedPemImportFromBytes } from './pem-import.js';
import { createProtectedGitHubAppsCredentialService } from './protected-store.js';
import {
  assertAllowedGitHubAppsApiRequest,
  createRestrictedGitHubHttpClient,
  type GitHubAppsFetchLike,
} from './restricted-http.js';
import { INDEPENDENT_REVIEW_CHECK_NAME } from './service.js';
import { GitHubAppSecurityError, type GitHubHttpRequest } from './types.js';

function makeRequest(overrides: Partial<GitHubHttpRequest> = {}): GitHubHttpRequest {
  return {
    url: 'https://api.github.com/app',
    method: 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${['eyJhbGciOiJSUzI1NiJ9', 'payload', 'signature'].join('.')}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Quest-Credential-Broker/1.0',
    },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
    ...overrides,
  };
}

test('createRestrictedGitHubHttpClient fails closed when disabled without calling fetch', async () => {
  let called = false;
  const client = createRestrictedGitHubHttpClient({
    enabled: false,
    fetchImpl: async () => {
      called = true;
      return { status: 200, redirected: false, text: async () => '{}' };
    },
  });

  await assert.rejects(
    () => client(makeRequest()),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'REQUEST_FORBIDDEN',
  );
  assert.equal(called, false);
});

test('createRestrictedGitHubHttpClient allows strictly allowlisted GitHub Apps endpoints and validates bodies', async () => {
  const seenUrls: string[] = [];
  const fetchImpl: GitHubAppsFetchLike = async (url, init) => {
    seenUrls.push(`${init.method} ${url}`);
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    return {
      status: init.method === 'POST' ? 201 : 200,
      redirected: false,
      text: async () => JSON.stringify({ ok: true }),
    };
  };

  const client = createRestrictedGitHubHttpClient({
    enabled: true,
    fetchImpl,
  });

  const sha = 'a'.repeat(40);
  const allowedRequests: GitHubHttpRequest[] = [
    makeRequest({ url: 'https://api.github.com/app', method: 'GET' }),
    makeRequest({ url: 'https://api.github.com/app/installations', method: 'GET' }),
    makeRequest({ url: 'https://api.github.com/app/installations/3001', method: 'GET' }),
    makeRequest({
      url: 'https://api.github.com/app/installations/3001/access_tokens',
      method: 'POST',
      headers: {
        ...makeRequest().headers,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        permissions: { contents: 'write', pull_requests: 'write' },
        repository_ids: [4001],
      }),
    }),
    makeRequest({ url: 'https://api.github.com/users/gongshu-bot%5Bbot%5D', method: 'GET' }),
    makeRequest({ url: 'https://api.github.com/repos/acme-owner/quest', method: 'GET' }),
    makeRequest({
      url: 'https://api.github.com/repos/acme-owner/quest/pulls/42/merge',
      method: 'PUT',
      headers: {
        ...makeRequest().headers,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sha, merge_method: 'squash' }),
    }),
    makeRequest({
      url: `https://api.github.com/repos/acme-owner/quest/commits/${sha}/check-runs?check_name=${encodeURIComponent(INDEPENDENT_REVIEW_CHECK_NAME)}&per_page=100`,
      method: 'GET',
    }),
    makeRequest({
      url: 'https://api.github.com/repos/acme-owner/quest/check-runs',
      method: 'POST',
      headers: {
        ...makeRequest().headers,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: INDEPENDENT_REVIEW_CHECK_NAME,
        head_sha: sha,
        external_id: 'quest-review-v1:0123456789abcdef:' + 'f'.repeat(64),
        status: 'completed',
        conclusion: 'success',
        output: {
          title: INDEPENDENT_REVIEW_CHECK_NAME,
          summary: 'Reviewed',
          text: 'No regressions',
        },
      }),
    }),
  ];

  for (const req of allowedRequests) {
    const res = await client(req);
    assert.equal(res.redirected, false);
    assert.deepEqual(await res.json(), { ok: true });
  }
  assert.equal(seenUrls.length, allowedRequests.length);
});

test('createRestrictedGitHubHttpClient rejects non-official origins, redirects, traversal, forbidden paths/bodies/headers', async () => {
  let fetchCalls = 0;
  const client = createRestrictedGitHubHttpClient({
    enabled: true,
    maxRequestBytes: 256,
    maxResponseBytes: 128,
    fetchImpl: async () => {
      fetchCalls += 1;
      return { status: 200, redirected: false, text: async () => '{}' };
    },
  });

  const sha = 'a'.repeat(40);
  const rejectedRequests: GitHubHttpRequest[] = [
    // Non-official origin / scheme / credentials / fragment
    makeRequest({ url: 'http://api.github.com/app' }),
    makeRequest({ url: 'https://evil.example.com/app' }),
    makeRequest({ url: 'https://user:pass@api.github.com/app' }),
    makeRequest({ url: 'https://api.github.com/app#frag' }),
    // Path traversal / encoded traversal
    makeRequest({ url: 'https://api.github.com/repos/acme/../evil/quest' }),
    makeRequest({ url: 'https://api.github.com/repos/acme/%2e%2e/quest' }),
    // Non-allowlisted endpoints
    makeRequest({ url: 'https://api.github.com/user' }),
    makeRequest({ url: 'https://api.github.com/repos/acme/quest/contents/README.md' }),
    makeRequest({ url: 'https://api.github.com/users/ordinary-human' }),
    // Unexpected query params
    makeRequest({ url: 'https://api.github.com/app?foo=bar' }),
    makeRequest({
      url: `https://api.github.com/repos/acme/quest/commits/${sha}/check-runs?check_name=ok&extra=1`,
    }),
    // GET with body
    makeRequest({ url: 'https://api.github.com/app', method: 'GET', body: '{}' }),
    // Invalid merge body (extra field or invalid method)
    makeRequest({
      url: 'https://api.github.com/repos/acme/quest/pulls/1/merge',
      method: 'PUT',
      body: JSON.stringify({ sha, merge_method: 'squash', commit_title: 'injected' }),
    }),
    makeRequest({
      url: 'https://api.github.com/repos/acme/quest/pulls/1/merge',
      method: 'PUT',
      body: JSON.stringify({ sha, merge_method: 'force' }),
    }),
    // Access token body without explicit repository scoping or with invalid/unrecognized/mixed permissions
    makeRequest({
      url: 'https://api.github.com/app/installations/1/access_tokens',
      method: 'POST',
      body: JSON.stringify({ permissions: { contents: 'write', pull_requests: 'write' } }),
    }),
    makeRequest({
      url: 'https://api.github.com/app/installations/1/access_tokens',
      method: 'POST',
      body: JSON.stringify({
        permissions: { unrecognized_permission: 'invalid' },
        repository_ids: [1],
      }),
    }),
    makeRequest({
      url: 'https://api.github.com/app/installations/1/access_tokens',
      method: 'POST',
      body: JSON.stringify({
        permissions: { contents: 'write', pull_requests: 'write', checks: 'write' },
        repository_ids: [1],
      }),
    }),
    makeRequest({
      url: 'https://api.github.com/app/installations/1/access_tokens',
      method: 'POST',
      body: JSON.stringify({
        permissions: { contents: 'admin', pull_requests: 'write' },
        repository_ids: [1],
      }),
    }),
    // Check-run POST with arbitrary name, bad external_id, wrong output.title, or extra output key
    makeRequest({
      url: 'https://api.github.com/repos/acme/quest/check-runs',
      method: 'POST',
      body: JSON.stringify({
        name: 'Arbitrary Check',
        head_sha: sha,
        external_id: 'quest-review-v1:0123456789abcdef:' + 'f'.repeat(64),
        status: 'completed',
        conclusion: 'success',
        output: { title: INDEPENDENT_REVIEW_CHECK_NAME, summary: 'ok', text: 'ok' },
      }),
    }),
    makeRequest({
      url: 'https://api.github.com/repos/acme/quest/check-runs',
      method: 'POST',
      body: JSON.stringify({
        name: INDEPENDENT_REVIEW_CHECK_NAME,
        head_sha: sha,
        external_id: 'arbitrary-external-id',
        status: 'completed',
        conclusion: 'success',
        output: { title: INDEPENDENT_REVIEW_CHECK_NAME, summary: 'ok', text: 'ok' },
      }),
    }),
    makeRequest({
      url: 'https://api.github.com/repos/acme/quest/check-runs',
      method: 'POST',
      body: JSON.stringify({
        name: INDEPENDENT_REVIEW_CHECK_NAME,
        head_sha: sha,
        external_id: 'quest-review-v1:0123456789abcdef:' + 'f'.repeat(64),
        status: 'completed',
        conclusion: 'success',
        output: {
          title: INDEPENDENT_REVIEW_CHECK_NAME,
          summary: 'ok',
          text: 'ok',
          extra: 'disallowed',
        },
      }),
    }),
    // Duplicate query params or non-fixed check_name on check-runs GET
    makeRequest({
      url: `https://api.github.com/repos/acme/quest/commits/${sha}/check-runs?check_name=${encodeURIComponent(INDEPENDENT_REVIEW_CHECK_NAME)}&check_name=other`,
    }),
    makeRequest({
      url: `https://api.github.com/repos/acme/quest/commits/${sha}/check-runs?check_name=OtherCheck&per_page=10`,
    }),
    // Oversized request body (> maxRequestBytes=256)
    makeRequest({
      url: 'https://api.github.com/repos/acme/quest/check-runs',
      method: 'POST',
      body: JSON.stringify({
        name: INDEPENDENT_REVIEW_CHECK_NAME,
        head_sha: sha,
        external_id: 'quest-review-v1:0123456789abcdef:' + 'f'.repeat(64),
        status: 'completed',
        conclusion: 'success',
        output: { title: INDEPENDENT_REVIEW_CHECK_NAME, summary: 'x'.repeat(300), text: 'y' },
      }),
    }),
    // Duplicate case-insensitive header
    makeRequest({
      headers: {
        ...makeRequest().headers,
        authorization: 'Bearer duplicate',
      },
    }),
    // Forbidden header / CRLF injection / missing auth
    makeRequest({
      headers: {
        ...makeRequest().headers,
        Cookie: 'session=abc',
      },
    }),
    makeRequest({
      headers: {
        Accept: 'application/vnd.github+json\r\nX-Injected: 1',
        Authorization: 'Bearer tok',
      },
    }),
    makeRequest({
      headers: {
        Accept: 'application/vnd.github+json',
      },
    }),
    // Redirect / cache policy mismatch
    makeRequest({ redirect: 'follow' as unknown as 'error' }),
    makeRequest({ cache: 'default' as unknown as 'no-store' }),
  ];

  for (const req of rejectedRequests) {
    await assert.rejects(
      () => client(req),
      (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'REQUEST_FORBIDDEN',
    );
  }
  assert.equal(fetchCalls, 0);

  // Redirect response (redirected: true or 302) rejected
  const redirectClient = createRestrictedGitHubHttpClient({
    enabled: true,
    fetchImpl: async () => ({ status: 302, redirected: true, text: async () => '' }),
  });
  await assert.rejects(
    () => redirectClient(makeRequest()),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'REQUEST_FORBIDDEN',
  );

  // Oversized response body rejected
  const oversizedClient = createRestrictedGitHubHttpClient({
    enabled: true,
    maxResponseBytes: 64,
    fetchImpl: async () => ({ status: 200, redirected: false, text: async () => JSON.stringify({ pad: 'x'.repeat(100) }) }),
  });
  await assert.rejects(
    () => oversizedClient(makeRequest()),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'UPSTREAM_ERROR',
  );
});

test('createRestrictedGitHubHttpClient enforces timeout and redacts/sanitizes errors containing secrets', async () => {
  const secretJwt = ['eyJhbGciOiJSUzI1NiJ9', 'eyJpc3MiOiJJdjEuMTIzIn0', 'syntheticSig123456'].join('.');
  const secretToken = ['ghs', 'SyntheticInstallToken999999'].join('_');

  // Timeout test: fetch never resolves until signal aborts
  const timeoutClient = createRestrictedGitHubHttpClient({
    enabled: true,
    timeoutMs: 30,
    fetchImpl: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error(`Aborted with Bearer ${secretToken} and ${secretJwt}`);
          err.name = 'AbortError';
          reject(err);
        });
      }),
  });

  await assert.rejects(
    () => timeoutClient(makeRequest()),
    (err: unknown) => {
      assert.ok(err instanceof GitHubAppSecurityError);
      assert.equal(err.code, 'UPSTREAM_ERROR');
      assert.ok(!err.message.includes(secretToken));
      assert.ok(!err.message.includes(secretJwt));
      assert.ok(err.message.includes('超时'));
      return true;
    },
  );

  // Network error containing raw token/JWT/PEM must never leak to caller
  const errorClient = createRestrictedGitHubHttpClient({
    enabled: true,
    fetchImpl: async () => {
      throw new Error(`ECONNREFUSED Authorization: Bearer ${secretToken} ${secretJwt}`);
    },
  });
  await assert.rejects(
    () => errorClient(makeRequest()),
    (err: unknown) => {
      assert.ok(err instanceof GitHubAppSecurityError);
      assert.equal(err.code, 'UPSTREAM_ERROR');
      assert.ok(!err.message.includes(secretToken));
      assert.ok(!err.message.includes(secretJwt));
      return true;
    },
  );
});

test('createProtectedGitHubAppsCredentialService composes cleanly with createRestrictedGitHubHttpClient', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'quest-m368-composed-'));
  chmodSync(dir, 0o700);
  try {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = pair.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
    const owner = { id: 10, node_id: 'U_owner_10', login: 'acme-owner', type: 'User' as const };
    const repo = {
      id: 4001,
      node_id: 'R_repo_4001',
      full_name: 'acme-owner/quest',
      owner,
      archived: false,
      disabled: false,
    };

    const fetchImpl: GitHubAppsFetchLike = async (rawUrl, init) => {
      const url = new URL(rawUrl);
      const bearer = (init.headers.Authorization ?? '').replace(/^Bearer\s+/, '');
      const verified = verifyGitHubAppJwt(bearer, pair.publicKey);
      if (!verified.valid) {
        return { status: 401, redirected: false, text: async () => '{"message":"bad jwt"}' };
      }
      if (init.method === 'GET' && url.pathname === '/app') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              id: 1001,
              node_id: 'APP_node_gongshu',
              client_id: 'Iv1.gongshu0001',
              slug: 'gongshu-bot',
              name: 'Gongshu Bot',
              owner,
              permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
            }),
        };
      }
      if (init.method === 'GET' && url.pathname === '/users/gongshu-bot%5Bbot%5D') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              id: 2001,
              node_id: 'BOT_node_gongshu',
              login: 'gongshu-bot[bot]',
              type: 'Bot',
            }),
        };
      }
      if (init.method === 'GET' && url.pathname === '/app/installations/3001') {
        return {
          status: 200,
          redirected: false,
          text: async () =>
            JSON.stringify({
              id: 3001,
              app_id: 1001,
              app_slug: 'gongshu-bot',
              account: owner,
              repository_selection: 'selected',
              permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
              suspended_at: null,
            }),
        };
      }
      if (init.method === 'POST' && url.pathname === '/app/installations/3001/access_tokens') {
        return {
          status: 201,
          redirected: false,
          text: async () =>
            JSON.stringify({
              token: 'ghs_composed_token_123456',
              expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
              permissions: { contents: 'write', pull_requests: 'write' },
              repository_selection: 'selected',
              repositories: [repo],
            }),
        };
      }
      return { status: 404, redirected: false, text: async () => '{}' };
    };

    const http = createRestrictedGitHubHttpClient({ enabled: true, fetchImpl });
    const service = createProtectedGitHubAppsCredentialService({
      isolation: { platform: 'linux', mechanism: 'separate-os-user', verified: true },
      http,
      secretStoreDir: dir,
      masterKey: Buffer.alloc(32, 0x42),
    });

    const bound = await service.importAndBind({
      profileId: 'profile-gongshu',
      role: 'executor',
      pemSource: createTrustedPemImportFromBytes(pem, { sourceKind: 'host-file-dialog' }),
      target: {
        expectedAppId: 1001,
        installationId: 3001,
        repositories: [{ fullName: 'acme-owner/quest', id: 4001, nodeId: 'R_repo_4001' }],
      },
    });
    assert.equal(bound.binding.status, 'active');
    assert.equal(bound.binding.appSlug, 'gongshu-bot');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M1: direct assertAllowedGitHubAppsApiRequest rejects unknown permissions/output.extra and unknown header names are never echoed', async () => {
  // Direct offline call matches review repro
  assert.throws(
    () =>
      assertAllowedGitHubAppsApiRequest({
        url: 'https://api.github.com/app/installations/1/access_tokens',
        method: 'POST',
        body: JSON.stringify({
          permissions: { unrecognized_permission: 'invalid' },
          repository_ids: [1],
        }),
        redirect: 'error',
        cache: 'no-store',
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'REQUEST_FORBIDDEN',
  );

  // Unknown header name must NOT be interpolated into error message
  const client = createRestrictedGitHubHttpClient({
    enabled: true,
    fetchImpl: async () => ({ status: 200, redirected: false, text: async () => '{}' }),
  });
  await assert.rejects(
    () =>
      client(
        makeRequest({
          headers: {
            ...makeRequest().headers,
            'X-Sensitive-Custom-Header': 'secret',
          },
        }),
      ),
    (err: unknown) => {
      assert.ok(err instanceof GitHubAppSecurityError);
      assert.equal(err.code, 'REQUEST_FORBIDDEN');
      assert.ok(!err.message.toLowerCase().includes('x-sensitive-custom-header'));
      return true;
    },
  );
});

test('M1: streaming response byte cap cancels stream, aborts request, and leaks zero sensitive body content', async () => {
  const secretToken = ['ghs', 'StreamSecretToken12345678'].join('_');
  let pulls = 0;
  let streamCancelled = false;
  let signalAborted = false;

  const client = createRestrictedGitHubHttpClient({
    enabled: true,
    maxResponseBytes: 64,
    fetchImpl: async (_url, init) => {
      init.signal.addEventListener('abort', () => {
        signalAborted = true;
      });
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          controller.enqueue(
            new TextEncoder().encode(`{"chunk":${pulls},"leak":"${secretToken}_padding_bytes"}`),
          );
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return {
        status: 200,
        redirected: false,
        body,
        text: async () => {
          throw new Error('text() should not be called when streaming body is present');
        },
      };
    },
  });

  await assert.rejects(
    () => client(makeRequest()),
    (err: unknown) => {
      assert.ok(err instanceof GitHubAppSecurityError);
      assert.equal(err.code, 'UPSTREAM_ERROR');
      assert.ok(!err.message.includes(secretToken));
      assert.ok(err.message.includes('大小上限'));
      return true;
    },
  );
  assert.equal(streamCancelled, true);
  assert.equal(signalAborted, true);
  assert.ok(pulls <= 3, `Expected streaming to abort early, got ${pulls} pulls`);

  // Content-Length exceeding maxResponseBytes rejects before pulling any chunk
  let clPulls = 0;
  let clCancelled = false;
  const clClient = createRestrictedGitHubHttpClient({
    enabled: true,
    maxResponseBytes: 64,
    fetchImpl: async () => ({
      status: 200,
      redirected: false,
      headers: { get: (name) => (name.toLowerCase() === 'content-length' ? '99999' : null) },
      body: new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            clPulls += 1;
            controller.enqueue(new Uint8Array(100));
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
    () => clClient(makeRequest()),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'UPSTREAM_ERROR',
  );
  assert.equal(clPulls, 0);
  assert.equal(clCancelled, true);
});
