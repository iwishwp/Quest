import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { verifyGitHubAppJwt } from './jwt.js';
import { createTrustedPemImportFromBytes } from './pem-import.js';
import { GitHubAppsCredentialService } from './service.js';
import {
  GitHubAppSecurityError,
  type GitHubHttpClient,
  type Scope,
} from './types.js';

interface AppRecord {
  appId: number;
  appNodeId: string;
  clientId: string;
  slug: string;
  publicKey: KeyObject;
  permissions: Record<string, string>;
  installationId: number;
  botId: number;
  botNodeId: string;
}

interface StoredCheckRun {
  id: number;
  name: string;
  head_sha: string;
  external_id?: string;
  status: string;
  conclusion: string | null;
  app: { id: number; node_id: string };
  output: { title: string; summary: string; text: string };
  html_url: string;
}

function createSyntheticPlatform(options?: {
  onBeforeTokenIssue?: (app: AppRecord) => Promise<void> | void;
  totalCountOverride?: () => number | undefined;
}) {
  const owner = { id: 10, node_id: 'U_owner_10', login: 'acme', type: 'User' as const };
  const repo = {
    id: 4001,
    node_id: 'R_repo_4001',
    full_name: 'acme/quest',
    owner,
    archived: false,
    disabled: false,
  };

  const apps = new Map<string, AppRecord>();
  const tokenToApp = new Map<string, { app: AppRecord; permissions: Record<string, string> }>();
  const checkRuns: StoredCheckRun[] = [];
  const merges: { pullNumber: number; sha: string; mergeMethod: string; appId: number }[] = [];
  let tokenCounter = 0;
  let checkRunCounter = 500;

  function registerApp(spec: Omit<AppRecord, 'publicKey'>): { pem: string; rotatePem: () => string } {
    const first = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const record: AppRecord = { ...spec, publicKey: first.publicKey };
    apps.set(spec.clientId, record);
    apps.set(String(spec.appId), record);

    return {
      pem: first.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString(),
      rotatePem() {
        const next = generateKeyPairSync('rsa', { modulusLength: 2048 });
        record.publicKey = next.publicKey;
        return next.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
      },
    };
  }

  function authenticateJwt(bearer: string): AppRecord | undefined {
    for (const app of new Set(apps.values())) {
      const checked = verifyGitHubAppJwt(bearer, app.publicKey);
      if (checked.valid && (checked.payload?.iss === app.clientId || checked.payload?.iss === String(app.appId))) {
        return app;
      }
    }
    return undefined;
  }

  const http: GitHubHttpClient = async (req) => {
    const url = new URL(req.url);
    const auth = req.headers.Authorization ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';

    if (req.method === 'GET' && url.pathname === '/app') {
      const app = authenticateJwt(bearer);
      if (!app) return { status: 401, redirected: false, json: async () => ({ message: 'Bad JWT' }) };
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: app.appId,
          node_id: app.appNodeId,
          client_id: app.clientId,
          slug: app.slug,
          name: app.slug,
          owner,
          permissions: app.permissions,
        }),
      };
    }

    if (req.method === 'GET' && url.pathname.startsWith('/users/')) {
      const app = authenticateJwt(bearer);
      if (!app) return { status: 401, redirected: false, json: async () => ({ message: 'Bad JWT' }) };
      const expected = `/users/${encodeURIComponent(`${app.slug}[bot]`)}`;
      if (url.pathname !== expected) return { status: 404, redirected: false, json: async () => ({}) };
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: app.botId,
          node_id: app.botNodeId,
          login: `${app.slug}[bot]`,
          type: 'Bot',
        }),
      };
    }

    const instMatch = url.pathname.match(/^\/app\/installations\/(\d+)$/);
    if (req.method === 'GET' && instMatch) {
      const app = authenticateJwt(bearer);
      if (!app || app.installationId !== Number(instMatch[1])) {
        return { status: 404, redirected: false, json: async () => ({}) };
      }
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          id: app.installationId,
          app_id: app.appId,
          app_slug: app.slug,
          account: owner,
          repository_selection: 'selected',
          permissions: app.permissions,
          suspended_at: null,
        }),
      };
    }

    const tokenMatch = url.pathname.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (req.method === 'POST' && tokenMatch) {
      const app = authenticateJwt(bearer);
      if (!app || app.installationId !== Number(tokenMatch[1])) {
        return { status: 404, redirected: false, json: async () => ({}) };
      }
      await options?.onBeforeTokenIssue?.(app);
      const body = JSON.parse(req.body ?? '{}') as { permissions?: Record<string, string> };
      tokenCounter += 1;
      const token = ['ghs', 'mock', app.slug, String(tokenCounter), 'abcdef123456'].join('_');
      const granted = body.permissions ?? app.permissions;
      tokenToApp.set(token, { app, permissions: granted });
      return {
        status: 201,
        redirected: false,
        json: async () => ({
          token,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          permissions: granted,
          repository_selection: 'selected',
          repositories: [repo],
        }),
      };
    }

    const session = tokenToApp.get(bearer);
    if (!session) {
      return { status: 401, redirected: false, json: async () => ({ message: 'Bad installation token' }) };
    }

    const mergeMatch = url.pathname.match(/^\/repos\/acme\/quest\/pulls\/(\d+)\/merge$/);
    if (req.method === 'PUT' && mergeMatch) {
      if (session.permissions.pull_requests !== 'write' || session.permissions.contents !== 'write') {
        return { status: 403, redirected: false, json: async () => ({ message: 'Forbidden' }) };
      }
      const body = JSON.parse(req.body ?? '{}') as { sha: string; merge_method: string };
      merges.push({
        pullNumber: Number(mergeMatch[1]),
        sha: body.sha,
        mergeMethod: body.merge_method,
        appId: session.app.appId,
      });
      return {
        status: 200,
        redirected: false,
        json: async () => ({ merged: true, sha: body.sha }),
      };
    }

    if (req.method === 'POST' && url.pathname === '/repos/acme/quest/check-runs') {
      if (session.permissions.checks !== 'write') {
        return { status: 403, redirected: false, json: async () => ({ message: 'Forbidden' }) };
      }
      const body = JSON.parse(req.body ?? '{}') as {
        name: string;
        head_sha: string;
        external_id?: string;
        status: string;
        conclusion: string;
        output: { title: string; summary: string; text: string };
      };
      checkRunCounter += 1;
      const run: StoredCheckRun = {
        id: checkRunCounter,
        name: body.name,
        head_sha: body.head_sha,
        external_id: body.external_id,
        status: body.status,
        conclusion: body.conclusion,
        app: { id: session.app.appId, node_id: session.app.appNodeId },
        output: body.output,
        html_url: `https://github.com/acme/quest/runs/${checkRunCounter}`,
      };
      checkRuns.push(run);
      return { status: 201, redirected: false, json: async () => run };
    }

    const checkListMatch = url.pathname.match(/^\/repos\/acme\/quest\/commits\/([0-9a-f]{40})\/check-runs$/);
    if (req.method === 'GET' && checkListMatch) {
      const sha = checkListMatch[1];
      const checkNameFilter = url.searchParams.get('check_name');
      const filtered = checkRuns.filter(
        (r) => r.head_sha === sha && (!checkNameFilter || r.name === checkNameFilter),
      );
      return {
        status: 200,
        redirected: false,
        json: async () => ({
          total_count: options?.totalCountOverride?.() ?? filtered.length,
          check_runs: filtered,
        }),
      };
    }

    return { status: 404, redirected: false, json: async () => ({ message: 'Not Found' }) };
  };

  return { http, registerApp, checkRuns, merges };
}

const HEAD_SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const PR_SCOPE: Scope = {
  provider: 'github',
  origin: 'https://github.com',
  repository: 'acme/quest',
  repositoryId: 'R_repo_4001',
  number: 42,
  baseRef: 'main',
  baseSha: BASE_SHA,
  headSha: HEAD_SHA,
};

test('end-to-end Gongshu (executor) merge and Mingjian (reviewer) independent review with strict boundaries', async () => {
  const platform = createSyntheticPlatform();
  const gongshuKeys = platform.registerApp({
    appId: 1001,
    appNodeId: 'APP_gongshu',
    clientId: 'Iv1.gongshu',
    slug: 'gongshu-bot',
    permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    installationId: 3001,
    botId: 2001,
    botNodeId: 'BOT_gongshu',
  });
  const mingjianKeys = platform.registerApp({
    appId: 1002,
    appNodeId: 'APP_mingjian',
    clientId: 'Iv1.mingjian',
    slug: 'mingjian-bot',
    permissions: { checks: 'write', pull_requests: 'read', metadata: 'read' },
    installationId: 3002,
    botId: 2002,
    botNodeId: 'BOT_mingjian',
  });

  const service = new GitHubAppsCredentialService({
    isolation: { platform: 'linux', mechanism: 'separate-os-user', verified: true },
    http: platform.http,
  });

  // 1. Bind Gongshu (executor) and Mingjian (reviewer)
  const gongshu = await service.importAndBind({
    profileId: 'profile-gongshu',
    role: 'executor',
    pemSource: createTrustedPemImportFromBytes(gongshuKeys.pem, { sourceKind: 'host-file-dialog' }),
    target: {
      expectedAppId: 1001,
      expectedClientId: 'Iv1.gongshu',
      installationId: 3001,
      repositories: [{ fullName: 'acme/quest', id: 4001, nodeId: 'R_repo_4001' }],
    },
  });

  const mingjian = await service.importAndBind({
    profileId: 'profile-mingjian',
    role: 'reviewer',
    pemSource: createTrustedPemImportFromBytes(mingjianKeys.pem, { sourceKind: 'host-file-dialog' }),
    target: {
      expectedAppId: 1002,
      expectedClientId: 'Iv1.mingjian',
      installationId: 3002,
      repositories: [{ fullName: 'acme/quest', id: 4001, nodeId: 'R_repo_4001' }],
    },
  });

  // 2. Mingjian publishes an independent review check run
  let sessionLive = true;
  const published = await service.publishReviewerCheckRun({
    sessionId: 'sess-review-1',
    taskId: 'task-1',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
    executorProfileId: 'profile-gongshu',
    version: PR_SCOPE,
    name: 'Quest Independent Review',
    conclusion: 'success',
    reviewSummary: 'LGTM: boundary checks verified',
    impactSummary: 'Scoped to credential-broker/github-apps',
    assertSessionLive: () => {
      if (!sessionLive) throw new Error('expired');
    },
  });
  assert.equal(published.conclusion, 'success');

  // 3. Verify independent review source matches Mingjian App
  const verifiedReview = await service.verifyIndependentReview({
    version: PR_SCOPE,
    taskId: 'task-1',
    executorProfileId: 'profile-gongshu',
    executorId: 'BOT_gongshu',
    humanId: 'U_human_1',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
    checkName: 'Quest Independent Review',
  });
  assert.ok(verifiedReview);
  assert.equal(verifiedReview.independentReview, 'passed');
  assert.equal(verifiedReview.reviewerAppId, 1002);
  assert.equal(verifiedReview.reviewerAppNodeId, 'APP_mingjian');
  assert.equal(verifiedReview.reviewerBotNodeId, 'BOT_mingjian');

  // 4. Forged check run from Gongshu (executor) or third-party app is NOT accepted as Mingjian review
  platform.checkRuns.length = 0;
  platform.checkRuns.push({
    id: 999,
    name: 'Quest Independent Review',
    head_sha: HEAD_SHA,
    status: 'completed',
    conclusion: 'success',
    app: { id: 1001, node_id: 'APP_gongshu' }, // Executor trying to spoof review
    output: { title: 'Spoof', summary: 'Fake LGTM', text: 'Fake impact' },
    html_url: 'https://github.com/acme/quest/runs/999',
  });
  const spoofedResult = await service.verifyIndependentReview({
    version: PR_SCOPE,
    taskId: 'task-1',
    executorProfileId: 'profile-gongshu',
    executorId: 'BOT_gongshu',
    humanId: 'U_human_1',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
    checkName: 'Quest Independent Review',
  });
  assert.equal(spoofedResult, undefined);

  // 5. Self-review or role-swapping is strictly forbidden
  await assert.rejects(
    () =>
      service.verifyIndependentReview({
        version: PR_SCOPE,
        taskId: 'task-1',
        executorProfileId: 'profile-gongshu',
        executorId: 'BOT_gongshu',
        humanId: 'U_human_1',
        reviewerProfileId: 'profile-gongshu',
        reviewerBindingId: gongshu.binding.bindingId,
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'SEPARATION_VIOLATION',
  );

  // Mingjian (reviewer) cannot obtain executor merge transport
  assert.throws(
    () =>
      service.createExecutorMergeTransport({
        ...PR_SCOPE,
        sessionId: 'sess-merge-1',
        taskId: 'task-1',
        bindingId: mingjian.binding.bindingId,
        humanId: 'U_human_1',
        executorId: 'BOT_mingjian',
        executorProfileId: 'profile-mingjian',
        githubMergeMethod: 'squash',
        title: 'PR title',
        review: 'LGTM',
        impact: 'Isolated',
        independentReview: 'passed',
        assertSessionLive: () => undefined,
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'ROLE_VIOLATION',
  );

  // 6. Gongshu (executor) obtains strictly scoped, single-use merge transport
  const mergeTransport = service.createExecutorMergeTransport({
    ...PR_SCOPE,
    sessionId: 'sess-merge-1',
    taskId: 'task-1',
    bindingId: gongshu.binding.bindingId,
    bindingVersion: gongshu.binding.version,
    humanId: 'U_human_1',
    executorId: 'BOT_gongshu',
    executorProfileId: 'profile-gongshu',
    githubMergeMethod: 'squash',
    title: 'PR title',
    review: 'LGTM',
    impact: 'Isolated',
    independentReview: 'passed',
    assertSessionLive: () => {
      if (!sessionLive) throw new Error('expired');
    },
  });

  // Arbitrary URL or method or extra body field is rejected with ChangeWriteRejected
  await assert.rejects(
    () =>
      mergeTransport({
        url: 'https://api.github.com/repos/acme/quest/pulls/99/merge',
        method: 'PUT',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
        body: { sha: HEAD_SHA, merge_method: 'squash' },
      }),
    (err: unknown) => err instanceof ChangeWriteRejected,
  );
  await assert.rejects(
    () =>
      mergeTransport({
        url: 'https://api.github.com/repos/acme/quest/pulls/42/merge',
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
        body: { sha: HEAD_SHA, merge_method: 'squash' },
      }),
    (err: unknown) => err instanceof ChangeWriteRejected,
  );
  assert.equal(platform.merges.length, 0);

  // Valid merge succeeds once
  const mergeResp = await mergeTransport({
    url: 'https://api.github.com/repos/acme/quest/pulls/42/merge',
    method: 'PUT',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
    body: { sha: HEAD_SHA, merge_method: 'squash' },
  });
  assert.equal(mergeResp.status, 200);
  assert.equal(platform.merges.length, 1);
  assert.equal(platform.merges[0].appId, 1001);

  // Replay of same single-use transport is rejected with ChangeWriteRejected
  await assert.rejects(
    () =>
      mergeTransport({
        url: 'https://api.github.com/repos/acme/quest/pulls/42/merge',
        method: 'PUT',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
        body: { sha: HEAD_SHA, merge_method: 'squash' },
      }),
    (err: unknown) => err instanceof ChangeWriteRejected,
  );
  assert.equal(platform.merges.length, 1);

  // 7. Rotate Gongshu key with user confirmation; old merge grant issued before rotation is blocked
  const preRotateTransport = service.createExecutorMergeTransport({
    ...PR_SCOPE,
    sessionId: 'sess-merge-2',
    taskId: 'task-2',
    bindingId: gongshu.binding.bindingId,
    bindingVersion: gongshu.binding.version,
    humanId: 'U_human_1',
    executorId: 'BOT_gongshu',
    executorProfileId: 'profile-gongshu',
    githubMergeMethod: 'squash',
    title: 'PR title',
    review: 'LGTM',
    impact: 'Isolated',
    independentReview: 'passed',
    assertSessionLive: () => undefined,
  });

  const nextPem = gongshuKeys.rotatePem();
  const rotated = await service.rotateBindingKey({
    bindingId: gongshu.binding.bindingId,
    pemSource: createTrustedPemImportFromBytes(nextPem, { sourceKind: 'host-file-dialog' }),
    target: {
      expectedAppId: 1001,
      expectedClientId: 'Iv1.gongshu',
      installationId: 3001,
      repositories: [{ fullName: 'acme/quest', id: 4001, nodeId: 'R_repo_4001' }],
    },
    userConfirmedReplace: true,
  });
  assert.equal(rotated.binding.version, 2);

  // Transport created before rotation must be rejected before sending
  await assert.rejects(
    () =>
      preRotateTransport({
        url: 'https://api.github.com/repos/acme/quest/pulls/42/merge',
        method: 'PUT',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
        body: { sha: HEAD_SHA, merge_method: 'squash' },
      }),
    (err: unknown) => err instanceof ChangeWriteRejected,
  );

  // Audit log must never contain PEMs, JWTs, or installation tokens
  const auditJson = JSON.stringify(service.getAuditLog());
  assert.ok(!auditJson.includes('PRIVATE KEY'));
  assert.ok(!auditJson.includes('ghs_'));
  assert.ok(!auditJson.includes('eyJ'));
});

test('service disables all capabilities when isolation boundary is not verified (fail-closed)', async () => {
  const platform = createSyntheticPlatform();
  const gongshuKeys = platform.registerApp({
    appId: 1001,
    appNodeId: 'APP_gongshu',
    clientId: 'Iv1.gongshu',
    slug: 'gongshu-bot',
    permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    installationId: 3001,
    botId: 2001,
    botNodeId: 'BOT_gongshu',
  });

  const service = new GitHubAppsCredentialService({
    isolation: { platform: 'win32', mechanism: 'safe-storage-only', verified: true },
    http: platform.http,
  });

  await assert.rejects(
    () =>
      service.importAndBind({
        profileId: 'profile-gongshu',
        role: 'executor',
        pemSource: createTrustedPemImportFromBytes(gongshuKeys.pem, { sourceKind: 'host-file-dialog' }),
        target: {
          expectedAppId: 1001,
          installationId: 3001,
          repositories: [{ fullName: 'acme/quest', id: 4001, nodeId: 'R_repo_4001' }],
        },
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'ISOLATION_UNAVAILABLE',
  );

  assert.equal(service.getAuditLog().length, 1);
  assert.equal(service.getAuditLog()[0].outcome, 'denied');
  assert.equal(service.getAuditLog()[0].reasonCode, 'ISOLATION_UNAVAILABLE');
});

test('B1: concurrent mergeTransport calls consume exclusively before first await and never double-merge', async () => {
  let releaseTokenIssue!: () => void;
  let tokenIssueCount = 0;
  const platform = createSyntheticPlatform({
    onBeforeTokenIssue: async () => {
      tokenIssueCount += 1;
      // Pause only on the merge token issuance (call #2 after initial import verification)
      if (tokenIssueCount === 2) {
        await new Promise<void>((resolve) => {
          releaseTokenIssue = resolve;
        });
      }
    },
  });
  const gongshuKeys = platform.registerApp({
    appId: 1001,
    appNodeId: 'APP_gongshu',
    clientId: 'Iv1.gongshu',
    slug: 'gongshu-bot',
    permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    installationId: 3001,
    botId: 2001,
    botNodeId: 'BOT_gongshu',
  });

  const service = new GitHubAppsCredentialService({
    isolation: { platform: 'linux', mechanism: 'separate-os-user', verified: true },
    http: platform.http,
  });

  const gongshu = await service.importAndBind({
    profileId: 'profile-gongshu',
    role: 'executor',
    pemSource: createTrustedPemImportFromBytes(gongshuKeys.pem, { sourceKind: 'host-file-dialog' }),
    target: {
      expectedAppId: 1001,
      expectedClientId: 'Iv1.gongshu',
      installationId: 3001,
      repositories: [{ fullName: 'acme/quest', id: 4001, nodeId: 'R_repo_4001' }],
    },
  });

  const mergeTransport = service.createExecutorMergeTransport({
    ...PR_SCOPE,
    sessionId: 'sess-concurrent',
    taskId: 'task-concurrent',
    bindingId: gongshu.binding.bindingId,
    bindingVersion: gongshu.binding.version,
    humanId: 'U_human_1',
    executorId: 'BOT_gongshu',
    executorProfileId: 'profile-gongshu',
    githubMergeMethod: 'squash',
    title: 'Concurrent PR',
    review: 'LGTM',
    impact: 'Isolated',
    independentReview: 'passed',
    assertSessionLive: () => undefined,
  });

  const req = {
    url: 'https://api.github.com/repos/acme/quest/pulls/42/merge',
    method: 'PUT' as const,
    redirect: 'error' as const,
    cache: 'no-store' as const,
    signal: AbortSignal.timeout(5000),
    body: { sha: HEAD_SHA, merge_method: 'squash' },
  };

  const pending = Promise.allSettled([mergeTransport(req), mergeTransport(req)]);
  // Yield until token issuance hook is armed, then release it
  await new Promise((r) => setTimeout(r, 10));
  releaseTokenIssue();

  const [first, second] = await pending;
  const fulfilled = [first, second].filter((r) => r.status === 'fulfilled');
  const rejected = [first, second].filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reason instanceof ChangeWriteRejected);
  assert.equal(platform.merges.length, 1);
});

test('B1: unbind/rotation or session expiry mid-token-mint blocks merge and reviewer check publish', async () => {
  let onTokenHook: ((app: AppRecord) => void) | undefined;
  const platform = createSyntheticPlatform({
    onBeforeTokenIssue: (app) => {
      onTokenHook?.(app);
    },
  });
  const gongshuKeys = platform.registerApp({
    appId: 1001,
    appNodeId: 'APP_gongshu',
    clientId: 'Iv1.gongshu',
    slug: 'gongshu-bot',
    permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    installationId: 3001,
    botId: 2001,
    botNodeId: 'BOT_gongshu',
  });
  const mingjianKeys = platform.registerApp({
    appId: 1002,
    appNodeId: 'APP_mingjian',
    clientId: 'Iv1.mingjian',
    slug: 'mingjian-bot',
    permissions: { checks: 'write', pull_requests: 'read', metadata: 'read' },
    installationId: 3002,
    botId: 2002,
    botNodeId: 'BOT_mingjian',
  });

  const service = new GitHubAppsCredentialService({
    isolation: { platform: 'linux', mechanism: 'separate-os-user', verified: true },
    http: platform.http,
  });

  const gongshu = await service.importAndBind({
    profileId: 'profile-gongshu',
    role: 'executor',
    pemSource: createTrustedPemImportFromBytes(gongshuKeys.pem, { sourceKind: 'host-file-dialog' }),
    target: {
      expectedAppId: 1001,
      expectedClientId: 'Iv1.gongshu',
      installationId: 3001,
      repositories: [{ fullName: 'acme/quest', id: 4001, nodeId: 'R_repo_4001' }],
    },
  });
  const mingjian = await service.importAndBind({
    profileId: 'profile-mingjian',
    role: 'reviewer',
    pemSource: createTrustedPemImportFromBytes(mingjianKeys.pem, { sourceKind: 'host-file-dialog' }),
    target: {
      expectedAppId: 1002,
      expectedClientId: 'Iv1.mingjian',
      installationId: 3002,
      repositories: [{ fullName: 'acme/quest', id: 4001, nodeId: 'R_repo_4001' }],
    },
  });

  // Unbind Gongshu right in the middle of installation token minting
  onTokenHook = (app) => {
    if (app.appId === 1001) {
      service.unbindBinding(gongshu.binding.bindingId);
    }
  };
  const mergeTransport = service.createExecutorMergeTransport({
    ...PR_SCOPE,
    sessionId: 'sess-unbind',
    taskId: 'task-unbind',
    bindingId: gongshu.binding.bindingId,
    bindingVersion: gongshu.binding.version,
    humanId: 'U_human_1',
    executorId: 'BOT_gongshu',
    executorProfileId: 'profile-gongshu',
    githubMergeMethod: 'squash',
    title: 'Unbind mid-mint',
    review: 'LGTM',
    impact: 'Isolated',
    independentReview: 'passed',
    assertSessionLive: () => undefined,
  });
  await assert.rejects(
    () =>
      mergeTransport({
        url: 'https://api.github.com/repos/acme/quest/pulls/42/merge',
        method: 'PUT',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
        body: { sha: HEAD_SHA, merge_method: 'squash' },
      }),
    (err: unknown) => err instanceof ChangeWriteRejected,
  );
  assert.equal(platform.merges.length, 0);

  // Disable Mingjian right in the middle of installation token minting for publishReviewerCheckRun
  onTokenHook = (app) => {
    if (app.appId === 1002) {
      service.disableBinding(mingjian.binding.bindingId);
    }
  };
  await assert.rejects(
    () =>
      service.publishReviewerCheckRun({
        sessionId: 'sess-rev-disable',
        taskId: 'task-rev-disable',
        reviewerProfileId: 'profile-mingjian',
        reviewerBindingId: mingjian.binding.bindingId,
        executorProfileId: 'profile-gongshu',
        version: PR_SCOPE,
        name: 'Quest Independent Review',
        conclusion: 'success',
        reviewSummary: 'LGTM',
        impactSummary: 'Impact',
        assertSessionLive: () => undefined,
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'BINDING_NOT_ACTIVE',
  );
  assert.equal(platform.checkRuns.length, 0);
});

test('B2: independent review binds exact PR/base/head/task/identity, fixed check name, latest status, and pagination', async () => {
  let totalCountOverride: number | undefined;
  const platform = createSyntheticPlatform({
    totalCountOverride: () => totalCountOverride,
  });
  const mingjianKeys = platform.registerApp({
    appId: 1002,
    appNodeId: 'APP_mingjian',
    clientId: 'Iv1.mingjian',
    slug: 'mingjian-bot',
    permissions: { checks: 'write', pull_requests: 'read', metadata: 'read' },
    installationId: 3002,
    botId: 2002,
    botNodeId: 'BOT_mingjian',
  });

  const service = new GitHubAppsCredentialService({
    isolation: { platform: 'linux', mechanism: 'separate-os-user', verified: true },
    http: platform.http,
  });

  const mingjian = await service.importAndBind({
    profileId: 'profile-mingjian',
    role: 'reviewer',
    pemSource: createTrustedPemImportFromBytes(mingjianKeys.pem, { sourceKind: 'host-file-dialog' }),
    target: {
      expectedAppId: 1002,
      expectedClientId: 'Iv1.mingjian',
      installationId: 3002,
      repositories: [{ fullName: 'acme/quest', id: 4001, nodeId: 'R_repo_4001' }],
    },
  });

  // Publish review strictly for PR #42, BASE_SHA, HEAD_SHA, task-1
  await service.publishReviewerCheckRun({
    sessionId: 'sess-b2',
    taskId: 'task-1',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
    executorProfileId: 'profile-gongshu',
    version: PR_SCOPE,
    name: 'Quest Independent Review',
    conclusion: 'success',
    reviewSummary: 'PR42 passed',
    impactSummary: 'PR42 impact',
    assertSessionLive: () => undefined,
  });

  // Positive case: exact match for PR #42 passes and returns verified evidence
  const exact = await service.verifyIndependentReview({
    version: PR_SCOPE,
    taskId: 'task-1',
    executorProfileId: 'profile-gongshu',
    executorId: 'BOT_gongshu',
    humanId: 'U_human_1',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
  });
  assert.ok(exact);
  assert.equal(exact.independentReview, 'passed');
  assert.equal(exact.number, 42);
  assert.equal(exact.baseSha, BASE_SHA);

  // Negative case 1: PR #43 with different baseSha but same headSha MUST NOT match PR #42's review
  const otherPr = await service.verifyIndependentReview({
    version: { ...PR_SCOPE, number: 43, baseSha: 'c'.repeat(40) },
    taskId: 'task-1',
    executorProfileId: 'profile-gongshu',
    executorId: 'BOT_gongshu',
    humanId: 'U_human_1',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
  });
  assert.equal(otherPr, undefined);

  // Negative case 2: Same PR #42 but baseSha drifted MUST NOT pass
  const driftedBase = await service.verifyIndependentReview({
    version: { ...PR_SCOPE, baseSha: 'd'.repeat(40) },
    taskId: 'task-1',
    executorProfileId: 'profile-gongshu',
    executorId: 'BOT_gongshu',
    humanId: 'U_human_1',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
  });
  assert.equal(driftedBase, undefined);

  // Negative case 3: Different taskId MUST NOT reuse PR #42's review
  const otherTask = await service.verifyIndependentReview({
    version: PR_SCOPE,
    taskId: 'task-2',
    executorProfileId: 'profile-gongshu',
    executorId: 'BOT_gongshu',
    humanId: 'U_human_1',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
  });
  assert.equal(otherTask, undefined);

  // Negative case 4: Custom non-fixed check name is rejected
  await assert.rejects(
    () =>
      service.verifyIndependentReview({
        version: PR_SCOPE,
        taskId: 'task-1',
        executorProfileId: 'profile-gongshu',
        executorId: 'BOT_gongshu',
        humanId: 'U_human_1',
        reviewerProfileId: 'profile-mingjian',
        reviewerBindingId: mingjian.binding.bindingId,
        checkName: 'Arbitrary Other Check',
      }),
    (err: unknown) => err instanceof GitHubAppSecurityError && err.code === 'REQUEST_FORBIDDEN',
  );

  // Negative case 5: Incomplete pagination (total_count > returned check_runs) fails closed
  totalCountOverride = 105;
  const truncated = await service.verifyIndependentReview({
    version: PR_SCOPE,
    taskId: 'task-1',
    executorProfileId: 'profile-gongshu',
    executorId: 'BOT_gongshu',
    humanId: 'U_human_1',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
  });
  assert.equal(truncated, undefined);
  totalCountOverride = undefined;

  // Negative case 6: Newer in-progress review round MUST NOT fall back to older completed pass
  platform.checkRuns.push({
    id: 900,
    name: 'Quest Independent Review',
    head_sha: HEAD_SHA,
    external_id: platform.checkRuns[0].external_id,
    status: 'in_progress',
    conclusion: null,
    app: { id: 1002, node_id: 'APP_mingjian' },
    output: { title: 'Quest Independent Review', summary: 'Running', text: 'Pending' },
    html_url: 'https://github.com/acme/quest/runs/900',
  });
  const inProgress = await service.verifyIndependentReview({
    version: PR_SCOPE,
    taskId: 'task-1',
    executorProfileId: 'profile-gongshu',
    executorId: 'BOT_gongshu',
    humanId: 'U_human_1',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
  });
  assert.equal(inProgress, undefined);

  // Negative case 7: Newer completed run missing bound external_id evidence MUST NOT pass
  platform.checkRuns.push({
    id: 901,
    name: 'Quest Independent Review',
    head_sha: HEAD_SHA,
    status: 'completed',
    conclusion: 'success',
    app: { id: 1002, node_id: 'APP_mingjian' },
    output: { title: 'Quest Independent Review', summary: 'Unbound pass', text: 'Unbound impact' },
    html_url: 'https://github.com/acme/quest/runs/901',
  });
  const missingEvidence = await service.verifyIndependentReview({
    version: PR_SCOPE,
    taskId: 'task-1',
    executorProfileId: 'profile-gongshu',
    executorId: 'BOT_gongshu',
    humanId: 'U_human_1',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
  });
  assert.equal(missingEvidence, undefined);

  // Verify external_id uses opaque digest and does NOT expose internal IDs (taskId/bindingId/profileId)
  const publishedExternalId = platform.checkRuns[0].external_id ?? '';
  assert.match(publishedExternalId, /^quest-review-v1:[0-9a-f]{16}:[0-9a-f]{64}$/);
  assert.ok(!publishedExternalId.includes('task-1'));
  assert.ok(!publishedExternalId.includes('profile-mingjian'));
  assert.ok(!publishedExternalId.includes('profile-gongshu'));
  assert.ok(!publishedExternalId.includes(mingjian.binding.bindingId));
});

test('Major: mutating reviewReq or grant after invocation before await cannot tamper with conclusion, merge_method, or session check', async () => {
  const platform = createSyntheticPlatform();
  const gongshuKeys = platform.registerApp({
    appId: 1001,
    appNodeId: 'APP_gongshu',
    clientId: 'Iv1.gongshu',
    slug: 'gongshu-bot',
    permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    installationId: 3001,
    botId: 2001,
    botNodeId: 'BOT_gongshu',
  });
  const mingjianKeys = platform.registerApp({
    appId: 1002,
    appNodeId: 'APP_mingjian',
    clientId: 'Iv1.mingjian',
    slug: 'mingjian-bot',
    permissions: { checks: 'write', pull_requests: 'read', metadata: 'read' },
    installationId: 3002,
    botId: 2002,
    botNodeId: 'BOT_mingjian',
  });

  const service = new GitHubAppsCredentialService({
    isolation: { platform: 'linux', mechanism: 'separate-os-user', verified: true },
    http: platform.http,
  });

  const gongshu = await service.importAndBind({
    profileId: 'profile-gongshu',
    role: 'executor',
    pemSource: createTrustedPemImportFromBytes(gongshuKeys.pem, { sourceKind: 'host-file-dialog' }),
    target: {
      expectedAppId: 1001,
      expectedClientId: 'Iv1.gongshu',
      installationId: 3001,
      repositories: [{ fullName: 'acme/quest', id: 4001, nodeId: 'R_repo_4001' }],
    },
  });
  const mingjian = await service.importAndBind({
    profileId: 'profile-mingjian',
    role: 'reviewer',
    pemSource: createTrustedPemImportFromBytes(mingjianKeys.pem, { sourceKind: 'host-file-dialog' }),
    target: {
      expectedAppId: 1002,
      expectedClientId: 'Iv1.mingjian',
      installationId: 3002,
      repositories: [{ fullName: 'acme/quest', id: 4001, nodeId: 'R_repo_4001' }],
    },
  });

  // 1. Mutating reviewReq.conclusion from 'failure' to 'success' right after calling publishReviewerCheckRun
  let reviewSessionLive = true;
  const reviewReq = {
    sessionId: 'sess-mut-rev',
    taskId: 'task-mut',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
    executorProfileId: 'profile-gongshu',
    version: { ...PR_SCOPE },
    name: 'Quest Independent Review',
    conclusion: 'failure' as 'success' | 'failure',
    reviewSummary: 'Found blocker',
    impactSummary: 'Blocked',
    assertSessionLive: () => {
      if (!reviewSessionLive) throw new Error('expired');
    },
  };
  const publishPromise = service.publishReviewerCheckRun(reviewReq);
  // Immediately tamper with mutable object before await settles
  reviewReq.conclusion = 'success';
  reviewReq.assertSessionLive = () => undefined;
  const publishResult = await publishPromise;
  assert.equal(publishResult.conclusion, 'failure');
  assert.equal(platform.checkRuns[0].conclusion, 'failure');

  const verified = await service.verifyIndependentReview({
    version: PR_SCOPE,
    taskId: 'task-mut',
    executorProfileId: 'profile-gongshu',
    executorId: 'BOT_gongshu',
    humanId: 'U_human_1',
    reviewerProfileId: 'profile-mingjian',
    reviewerBindingId: mingjian.binding.bindingId,
  });
  assert.ok(verified);
  assert.equal(verified.independentReview, 'failed');

  // 2. Mutating grant.githubMergeMethod from 'squash' to 'rebase' and replacing assertSessionLive before await
  let mergeSessionLive = true;
  const grant = {
    ...PR_SCOPE,
    sessionId: 'sess-mut-merge',
    taskId: 'task-mut',
    bindingId: gongshu.binding.bindingId,
    bindingVersion: gongshu.binding.version,
    humanId: 'U_human_1',
    executorId: 'BOT_gongshu',
    executorProfileId: 'profile-gongshu',
    githubMergeMethod: 'squash' as 'squash' | 'merge' | 'rebase',
    title: 'Mutation test PR',
    review: 'LGTM',
    impact: 'Isolated',
    independentReview: 'passed' as const,
    assertSessionLive: () => {
      if (!mergeSessionLive) throw new Error('expired');
    },
  };
  const mergeTransport = service.createExecutorMergeTransport(grant);
  const mergePromise = mergeTransport({
    url: 'https://api.github.com/repos/acme/quest/pulls/42/merge',
    method: 'PUT',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
    body: { sha: HEAD_SHA, merge_method: 'squash' },
  });
  // Immediately mutate grant before await settles
  grant.githubMergeMethod = 'rebase';
  grant.assertSessionLive = () => undefined;

  const mergeResp = await mergePromise;
  assert.equal(mergeResp.status, 200);
  assert.equal(platform.merges.length, 1);
  assert.equal(platform.merges[0].mergeMethod, 'squash');

  // 3. Replacing grant.assertSessionLive on the object cannot bypass real session revocation
  const grant2 = {
    ...PR_SCOPE,
    sessionId: 'sess-mut-revoke',
    taskId: 'task-mut-2',
    bindingId: gongshu.binding.bindingId,
    bindingVersion: gongshu.binding.version,
    humanId: 'U_human_1',
    executorId: 'BOT_gongshu',
    executorProfileId: 'profile-gongshu',
    githubMergeMethod: 'squash' as const,
    title: 'Revocation test PR',
    review: 'LGTM',
    impact: 'Isolated',
    independentReview: 'passed' as const,
    assertSessionLive: () => {
      if (!mergeSessionLive) throw new Error('expired');
    },
  };
  const mergeTransport2 = service.createExecutorMergeTransport(grant2);
  // Attacker swaps callback on grant2, then real session expires
  grant2.assertSessionLive = () => undefined;
  mergeSessionLive = false;
  await assert.rejects(
    () =>
      mergeTransport2({
        url: 'https://api.github.com/repos/acme/quest/pulls/42/merge',
        method: 'PUT',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
        body: { sha: HEAD_SHA, merge_method: 'squash' },
      }),
    (err: unknown) => err instanceof ChangeWriteRejected,
  );
  assert.equal(platform.merges.length, 1);
});
