import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { QUEST_PULL_QUERY } from '../../change-providers/github.js';
import { ChangeWriteRejected } from '../../change-flow/contracts.js';
import { createChangeAccess } from '../../change-providers/access.js';
import {
  createCredentialBrokerCore,
  createInProcessFixtureEvidence,
  FileGrantJournal,
  MemoryGrantJournal,
  verifyIsolationBoundary,
  containsSecretMaterial,
  type AttestationSource,
  type AttestedActorKind,
  type BrokerAuditEvent,
  type CallerAttestation,
  type ChangeFacts,
  type CredentialBindingRef,
  type IsolatedExecutionRequest,
  type IsolationGuard,
  type LiveBrokerStateProvider,
  type LiveSessionRecord,
  type LiveTaskRecord,
} from './index.js';

const HEAD_SHA = 'b'.repeat(40);
const BASE_SHA = 'a'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);

function createSyntheticTestHarness(options?: {
  isolationGuard?: IsolationGuard;
  journal?: FileGrantJournal | MemoryGrantJournal;
  brokerEpochId?: string;
  now?: () => number;
}) {
  let clock = 10_000;
  const now = options?.now ?? (() => clock);
  const audits: BrokerAuditEvent[] = [];
  const executions: IsolatedExecutionRequest[] = [];

  // Synthetic test-only guard: explicitly distinct from default fail-closed guard.
  let isolationAllowed = true;
  let highRiskOsAuth = false;
  const syntheticGuard: IsolationGuard = options?.isolationGuard ?? {
    verify(opts) {
      if (!isolationAllowed) {
        return {
          allowed: false,
          code: 'missing_os_isolation',
          reason: 'synthetic isolation revoked',
          remediation: 'restore synthetic guard',
        };
      }
      if (opts?.highRiskOperation && !highRiskOsAuth) {
        return {
          allowed: false,
          code: 'high_risk_os_auth_required',
          reason: 'high risk os auth required',
          remediation: 'verify os auth',
        };
      }
      return {
        allowed: true,
        platform: 'linux',
        mode: 'os-isolated',
        highRiskVerified: highRiskOsAuth,
      };
    },
  };

  const session: LiveSessionRecord & { active: boolean; revokedAtMs?: number } = {
    sessionId: 'sess-human-1',
    humanId: 'U_human1',
    humanLogin: 'alice',
    active: true,
  };

  const task: LiveTaskRecord & {
    active: boolean;
    pinnedExecutorProfileId: string;
    humanDecisionApprovedHeadSha?: string;
    humanDecisionRevoked?: boolean;
  } = {
    projectId: 'proj-1',
    taskId: 'task-1',
    provider: 'github',
    repository: 'org/repo',
    repositoryId: 'R_repo1',
    pinnedExecutorProfileId: 'gongshu',
    active: true,
    humanDecisionApprovedHeadSha: undefined,
    humanDecisionRevoked: false,
  };

  const humanBinding: {
    bindingRefId: string;
    provider: 'github';
    origin: string;
    principalKind: 'human';
    principalId: string;
    principalLogin: string;
    repository: string;
    repositoryId: string;
    allowedOperations: ('read' | 'approve')[];
    revision: string;
    status: 'active' | 'revoked' | 'disabled';
  } = {
    bindingRefId: 'ref-human-github-1',
    provider: 'github',
    origin: 'https://github.com',
    principalKind: 'human',
    principalId: 'U_human1',
    principalLogin: 'alice',
    repository: 'org/repo',
    repositoryId: 'R_repo1',
    allowedOperations: ['read', 'approve'],
    revision: 'hrev-1',
    status: 'active',
  };

  const executorBinding: {
    bindingRefId: string;
    provider: 'github';
    origin: string;
    principalKind: 'agent_profile';
    profileId: string;
    principalId: string;
    principalLogin: string;
    repository: string;
    repositoryId: string;
    allowedOperations: ('read' | 'merge')[];
    githubMergeMethod: 'squash';
    revision: string;
    status: 'active' | 'revoked' | 'disabled';
  } = {
    bindingRefId: 'ref-gongshu-github-1',
    provider: 'github',
    origin: 'https://github.com',
    principalKind: 'agent_profile',
    profileId: 'gongshu',
    principalId: 'BOT_gongshu',
    principalLogin: 'gongshu[bot]',
    repository: 'org/repo',
    repositoryId: 'R_repo1',
    allowedOperations: ['read', 'merge'],
    githubMergeMethod: 'squash',
    revision: 'erev-1',
    status: 'active',
  };

  const reviewState = {
    independentReview: 'passed' as 'passed' | 'failed',
    review: 'Independent review by Mingjian passed',
    impact: 'Isolated broker core change',
  };

  const platformState = {
    approved: false,
    merged: false,
    failNextWriteWithSecretError: false,
    rejectNextWriteBeforeDispatch: false,
  };

  let callerOverride: ((op: 'read' | 'approve' | 'merge') => CallerAttestation | undefined) | undefined;
  let onVerifyReviewHook: (() => void) | undefined;

  const stateProvider: LiveBrokerStateProvider = {
    getSession(id) {
      return id === session.sessionId ? { ...session } : undefined;
    },
    getTask(projectId, taskId) {
      return projectId === task.projectId && taskId === task.taskId ? { ...task } : undefined;
    },
    getHumanBinding(input) {
      if (input.sessionId !== session.sessionId) return undefined;
      return { ...humanBinding } as CredentialBindingRef;
    },
    getExecutorBinding(input) {
      if (input.profileId !== executorBinding.profileId) return undefined;
      return { ...executorBinding } as CredentialBindingRef;
    },
    async verifyIndependentReview(version) {
      onVerifyReviewHook?.();
      return {
        ...version,
        independentReview: reviewState.independentReview,
        review: reviewState.review,
        impact: reviewState.impact,
      };
    },
  };

  const journal = options?.journal ?? new MemoryGrantJournal(options?.brokerEpochId ?? 'epoch-test-1');

  const core = createCredentialBrokerCore({
    isolationGuard: syntheticGuard,
    brokerEpochId: options?.brokerEpochId ?? 'epoch-test-1',
    grantJournal: journal,
    now,
    auditSink: { record: e => audits.push(e) },
    callerVerifier: {
      verifyCaller({ operation }) {
        if (callerOverride) return callerOverride(operation);
        if (operation === 'merge') {
          return {
            source: 'kernel-peer-cred',
            actorKind: 'daemon-executor',
            peerProcessId: 2002,
            executorProfileId: 'gongshu',
            verifiedAtMs: now(),
          };
        }
        return {
          source: 'trusted-host-channel',
          actorKind: 'human',
          peerProcessId: 1001,
          sessionId: session.sessionId,
          humanId: session.humanId,
          humanInteractionVerified: true,
          highRiskOsAuthVerified: highRiskOsAuth,
          verifiedAtMs: now(),
        };
      },
    },
    stateProvider,
    executor: {
      async execute(input) {
        executions.push(input);
        const { url, method } = input.request;
        if (method === 'POST' && url === 'https://api.github.com/graphql') {
          return {
            status: 200,
            redirected: false,
            async json() {
              return {
                data: {
                  repository: {
                    id: 'R_repo1',
                    nameWithOwner: 'org/repo',
                    pullRequest: {
                      number: 42,
                      title: 'Add credential broker core',
                      state: platformState.merged ? 'MERGED' : 'OPEN',
                      isDraft: false,
                      baseRefName: 'main',
                      baseRef: { target: { oid: BASE_SHA } },
                      headRefOid: HEAD_SHA,
                      author: { id: 'U_author' },
                      mergedAt: platformState.merged ? '2026-12-29T08:00:00Z' : null,
                      mergedBy: platformState.merged ? { id: 'BOT_gongshu', login: 'gongshu[bot]' } : null,
                      mergeCommit: platformState.merged ? { oid: MERGE_SHA } : null,
                      mergeable: 'MERGEABLE',
                      mergeStateStatus: 'CLEAN',
                      reviewDecision: platformState.approved ? 'APPROVED' : 'REVIEW_REQUIRED',
                      latestOpinionatedReviews: {
                        pageInfo: { hasNextPage: false },
                        nodes: platformState.approved
                          ? [{
                            state: 'APPROVED',
                            author: { __typename: 'User', id: 'U_human1', login: 'alice' },
                            commit: { oid: HEAD_SHA },
                          }]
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
        if (method === 'GET' && url === 'https://api.github.com/user') {
          return {
            status: 200,
            redirected: false,
            async json() {
              return { node_id: 'U_human1', type: 'User', login: 'alice' };
            },
          };
        }
        if (method === 'POST' && url === 'https://api.github.com/repos/org/repo/pulls/42/reviews') {
          if (platformState.rejectNextWriteBeforeDispatch) {
            platformState.rejectNextWriteBeforeDispatch = false;
            throw new ChangeWriteRejected('pre-dispatch rejected');
          }
          if (platformState.failNextWriteWithSecretError) {
            platformState.failNextWriteWithSecretError = false;
            throw new Error('socket hang up with ghp_1234567890abcdef1234567890 and -----BEGIN PRIVATE KEY-----');
          }
          platformState.approved = true;
          return { status: 200, redirected: false, async json() { return { id: 1 }; } };
        }
        if (method === 'PUT' && url === 'https://api.github.com/repos/org/repo/pulls/42/merge') {
          if (platformState.failNextWriteWithSecretError) {
            platformState.failNextWriteWithSecretError = false;
            throw new Error('timeout Bearer synthetic_secret_token_value_12345');
          }
          platformState.merged = true;
          return { status: 200, redirected: false, async json() { return { merged: true, sha: MERGE_SHA }; } };
        }
        throw new Error(`unexpected synthetic request: ${method} ${url}`);
      },
    },
  });

  const baseScope = {
    sessionId: 'sess-human-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    executorProfileId: 'gongshu',
    ref: { provider: 'github' as const, repository: 'org/repo', number: 42 },
  };

  return {
    core,
    journal,
    audits,
    executions,
    session,
    task,
    humanBinding,
    executorBinding,
    reviewState,
    platformState,
    baseScope,
    setClock: (ms: number) => { clock = ms; },
    setIsolationAllowed: (v: boolean) => { isolationAllowed = v; },
    setHighRiskOsAuth: (v: boolean) => { highRiskOsAuth = v; },
    setCallerOverride: (fn: typeof callerOverride) => { callerOverride = fn; },
    setOnVerifyReviewHook: (fn: typeof onVerifyReviewHook) => { onVerifyReviewHook = fn; },
  };
}

test('default broker core fails closed when OS isolation is missing or uses an in-process fixture', () => {
  const unconfigured = createCredentialBrokerCore({
    callerVerifier: { verifyCaller: () => undefined },
    stateProvider: {
      getSession: () => undefined,
      getTask: () => undefined,
      getHumanBinding: () => undefined,
      getExecutorBinding: () => undefined,
      verifyIndependentReview: async () => undefined,
    },
    executor: {
      execute: async () => { throw new Error('must never execute'); },
    },
    grantJournal: new MemoryGrantJournal('epoch-default'),
  });

  const resolved = unconfigured.changeBroker.resolve({
    sessionId: 'sess-human-1',
    projectId: 'proj-1',
    taskId: 'task-1',
    executorProfileId: 'gongshu',
    ref: { provider: 'github', repository: 'org/repo', number: 42 },
    action: 'inspect',
  });
  assert.equal(resolved, undefined);

  // Even when explicitly passing in-process fixture evidence, verifyIsolationBoundary rejects it.
  const fixtureGuard: IsolationGuard = {
    verify: opts => verifyIsolationBoundary(createInProcessFixtureEvidence('linux'), opts),
  };
  const h = createSyntheticTestHarness({ isolationGuard: fixtureGuard });
  assert.equal(h.core.changeBroker.resolve({ ...h.baseScope, action: 'approve' }), undefined);
  assert.equal(h.executions.length, 0);
});

test('ordinary processes, agent subprocesses, and untrusted attestations cannot self-claim human or executor', () => {
  const h = createSyntheticTestHarness();
  const spoofedCases: Array<{ source: AttestationSource; actorKind: AttestedActorKind; action: 'approve' | 'merge' }> = [
    { source: 'kernel-peer-cred', actorKind: 'ordinary-process', action: 'approve' },
    { source: 'kernel-peer-cred', actorKind: 'ordinary-process', action: 'merge' },
    { source: 'kernel-peer-cred', actorKind: 'agent-subprocess', action: 'approve' },
    { source: 'kernel-peer-cred', actorKind: 'agent-subprocess', action: 'merge' },
    { source: 'self-reported', actorKind: 'human', action: 'approve' },
    { source: 'frontend-flag', actorKind: 'human', action: 'approve' },
    { source: 'agent-text', actorKind: 'human', action: 'approve' },
    { source: 'loopback-only', actorKind: 'daemon-executor', action: 'merge' },
    { source: 'kernel-peer-cred', actorKind: 'daemon-executor', action: 'approve' },
    { source: 'trusted-host-channel', actorKind: 'human', action: 'merge' },
  ];

  for (const tc of spoofedCases) {
    h.setCallerOverride(() => ({
      source: tc.source,
      actorKind: tc.actorKind,
      sessionId: 'sess-human-1',
      humanId: 'U_human1',
      executorProfileId: 'gongshu',
      humanInteractionVerified: true,
      verifiedAtMs: 10_000,
    }));
    const grant = h.core.changeBroker.resolve({ ...h.baseScope, action: tc.action });
    assert.equal(grant, undefined, `expected denial for ${tc.source}/${tc.actorKind}/${tc.action}`);
  }
  assert.equal(h.executions.length, 0);
});

test('rejects personal token fallback when human and executor share the same principalId', () => {
  const h = createSyntheticTestHarness();
  h.executorBinding.principalId = h.humanBinding.principalId;
  assert.equal(h.core.changeBroker.resolve({ ...h.baseScope, action: 'merge' }), undefined);
});

test('end-to-end ChangeAccess flow: routine one-click approve, delegated executor merge, binding rotation, and zero secret leaks', async () => {
  const h = createSyntheticTestHarness();
  const access = createChangeAccess(h.core.changeBroker);

  const inspectAuth = access.authorize({ ...h.baseScope, action: 'inspect', assertCurrent: () => {} });
  assert.ok(inspectAuth);
  const facts: ChangeFacts = await inspectAuth.provider.inspect(h.baseScope.ref);
  assert.equal(facts.headSha, HEAD_SHA);
  assert.equal(facts.independentReview, 'passed');

  // Human approves via routine one-click verified human origin.
  const approveAuth = access.authorize({ ...h.baseScope, action: 'approve', assertCurrent: () => {} });
  assert.ok(approveAuth);
  await approveAuth.provider.approve(facts);
  assert.equal(h.platformState.approved, true);

  // Merge without persisted human decision on task is refused.
  const mergeAuth = access.authorize({ ...h.baseScope, action: 'merge', assertCurrent: () => {} });
  assert.ok(mergeAuth);
  const approvedFacts = await inspectAuth.provider.inspect(h.baseScope.ref);
  await assert.rejects(
    () => mergeAuth.provider.merge(approvedFacts, 'gongshu'),
    ChangeWriteRejected,
  );
  assert.equal(h.platformState.merged, false);

  // Once human decision is persisted for this exact headSha, executor merges using executor binding ref.
  h.task.humanDecisionApprovedHeadSha = HEAD_SHA;
  await mergeAuth.provider.merge(approvedFacts, 'gongshu');
  assert.equal(h.platformState.merged, true);

  const mergeWrite = h.executions.find(e => e.operation === 'merge');
  assert.equal(mergeWrite?.bindingRefId, 'ref-gongshu-github-1');
  const approveWrite = h.executions.find(e => e.operation === 'approve' && e.request.method === 'POST');
  assert.equal(approveWrite?.bindingRefId, 'ref-human-github-1');

  // Rotating executor binding changes bindingId automatically.
  const beforeRotate = approveAuth.bindingId;
  h.executorBinding.revision = 'erev-2';
  const afterRotate = access.authorize({ ...h.baseScope, action: 'inspect', assertCurrent: () => {} })?.bindingId;
  assert.ok(afterRotate && afterRotate !== beforeRotate);

  // Audit trail contains zero secret material.
  assert.ok(h.audits.length > 0);
  for (const event of h.audits) {
    assert.equal(containsSecretMaterial(JSON.stringify(event)), false);
  }
});

test('blocks arbitrary URLs, generic forwarding, GraphQL mutations, and mismatched commit payloads', async () => {
  const h = createSyntheticTestHarness();
  const resolved = h.core.changeBroker.resolve({ ...h.baseScope, action: 'approve' });
  assert.ok(resolved);

  // Read transport rejects arbitrary URL and GraphQL mutations.
  await assert.rejects(
    () => resolved.binding.read({
      url: 'https://evil.example/exfiltrate',
      method: 'GET',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
    }),
    /非受信/,
  );
  await assert.rejects(
    () => resolved.binding.read({
      url: 'https://api.github.com/graphql',
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
      body: { query: 'mutation { mergePullRequest(input:{}) { clientMutationId } }' },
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
        query: 'query ArbitraryRead { viewer { login } }',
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
        variables: { owner: 'org', name: 'other-repo', number: 42 },
      },
    }),
    /查询参数与绑定仓库或 PR 不一致/,
  );

  // Authorize a one-time approve transport, then attempt arbitrary URL and wrong commit_id.
  const writeTransport = await resolved.binding.authorize({
    provider: 'github',
    origin: 'https://github.com',
    repository: 'org/repo',
    repositoryId: 'R_repo1',
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Add credential broker core',
    review: h.reviewState.review,
    impact: h.reviewState.impact,
    independentReview: 'passed',
    githubMergeMethod: 'squash',
    operation: 'approve',
    humanId: 'U_human1',
  });
  assert.ok(writeTransport);

  await assert.rejects(
    () => writeTransport({
      url: 'https://api.github.com/repos/org/other-repo/pulls/99/reviews',
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
      body: { event: 'APPROVE', commit_id: HEAD_SHA },
    }),
    ChangeWriteRejected,
  );
  await assert.rejects(
    () => writeTransport({
      url: 'https://api.github.com/repos/org/repo/pulls/42/reviews',
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
      body: { event: 'APPROVE', commit_id: 'f'.repeat(40) },
    }),
    ChangeWriteRejected,
  );
  assert.equal(h.executions.length, 0);
});

test('prevents replay after uncertain outcome across broker restart and redacts transport secrets', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-broker-e2e-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const journalPath = path.join(tmpDir, 'broker-grants.json');

  const journal1 = new FileGrantJournal(journalPath, 'epoch-1', 10_000);
  const h1 = createSyntheticTestHarness({ journal: journal1, brokerEpochId: 'epoch-1' });
  h1.platformState.failNextWriteWithSecretError = true;

  const resolved1 = h1.core.changeBroker.resolve({ ...h1.baseScope, action: 'approve' });
  assert.ok(resolved1);
  const send1 = await resolved1.binding.authorize({
    provider: 'github',
    origin: 'https://github.com',
    repository: 'org/repo',
    repositoryId: 'R_repo1',
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Add credential broker core',
    review: h1.reviewState.review,
    impact: h1.reviewState.impact,
    independentReview: 'passed',
    githubMergeMethod: 'squash',
    operation: 'approve',
    humanId: 'U_human1',
  });
  assert.ok(send1);

  // Uncertain transport failure must NOT leak synthetic secret in thrown error.
  await assert.rejects(
    () => send1({
      url: 'https://api.github.com/repos/org/repo/pulls/42/reviews',
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
      body: { event: 'APPROVE', commit_id: HEAD_SHA },
    }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err instanceof ChangeWriteRejected, false);
      assert.equal(containsSecretMaterial(err.message), false);
      return true;
    },
  );

  // Replaying the same transport immediately is blocked.
  await assert.rejects(
    () => send1({
      url: 'https://api.github.com/repos/org/repo/pulls/42/reviews',
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
      body: { event: 'APPROVE', commit_id: HEAD_SHA },
    }),
    ChangeWriteRejected,
  );

  // Restart broker with new epoch loading the same durable journal: replay is still blocked!
  const journal2 = new FileGrantJournal(journalPath, 'epoch-2', 12_000);
  const h2 = createSyntheticTestHarness({ journal: journal2, brokerEpochId: 'epoch-2' });
  const resolved2 = h2.core.changeBroker.resolve({ ...h2.baseScope, action: 'approve' });
  assert.ok(resolved2);
  const send2 = await resolved2.binding.authorize({
    provider: 'github',
    origin: 'https://github.com',
    repository: 'org/repo',
    repositoryId: 'R_repo1',
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Add credential broker core',
    review: h2.reviewState.review,
    impact: h2.reviewState.impact,
    independentReview: 'passed',
    githubMergeMethod: 'squash',
    operation: 'approve',
    humanId: 'U_human1',
  });
  assert.equal(send2, undefined);
  assert.equal(h2.executions.length, 0);
});

test('enforces live drift checks before write dispatch and OS auth for high-risk operations', async () => {
  const h = createSyntheticTestHarness();

  // High-risk operation is denied without OS verification, then allowed when verified.
  const deniedHighRisk = h.core.verifyHighRiskOperation({
    sessionId: 'sess-human-1',
    taskId: 'task-1',
    executorProfileId: 'gongshu',
    operation: 'import_key',
  });
  assert.equal(deniedHighRisk.allowed, false);

  h.setHighRiskOsAuth(true);
  const allowedHighRisk = h.core.verifyHighRiskOperation({
    sessionId: 'sess-human-1',
    taskId: 'task-1',
    executorProfileId: 'gongshu',
    operation: 'import_key',
  });
  assert.equal(allowedHighRisk.allowed, true);

  // Live review drift after authorize() must block write before dispatch.
  const resolved = h.core.changeBroker.resolve({ ...h.baseScope, action: 'approve' });
  assert.ok(resolved);
  const send = await resolved.binding.authorize({
    provider: 'github',
    origin: 'https://github.com',
    repository: 'org/repo',
    repositoryId: 'R_repo1',
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Add credential broker core',
    review: h.reviewState.review,
    impact: h.reviewState.impact,
    independentReview: 'passed',
    githubMergeMethod: 'squash',
    operation: 'approve',
    humanId: 'U_human1',
  });
  assert.ok(send);

  h.reviewState.independentReview = 'failed';
  await assert.rejects(
    () => send({
      url: 'https://api.github.com/repos/org/repo/pulls/42/reviews',
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
      body: { event: 'APPROVE', commit_id: HEAD_SHA },
    }),
    ChangeWriteRejected,
  );
  assert.equal(h.executions.length, 0);
});

test('synchronously re-verifies session, decision, task, binding, caller, isolation and request after await verifyIndependentReview', async () => {
  const driftScenarios: Array<{
    name: string;
    operation: 'approve' | 'merge';
    mutateDuringReview: (h: ReturnType<typeof createSyntheticTestHarness>, req: {
      url: string;
      method: 'POST' | 'PUT';
      redirect: 'error';
      cache: 'no-store';
      signal: AbortSignal;
      body: Record<string, unknown>;
    }) => void;
  }> = [
    {
      name: 'session deactivated during pre-write review check',
      operation: 'approve',
      mutateDuringReview: h => { h.session.active = false; },
    },
    {
      name: 'human decision revoked during pre-merge review check',
      operation: 'merge',
      mutateDuringReview: h => { h.task.humanDecisionRevoked = true; },
    },
    {
      name: 'task executor changed during pre-merge review check',
      operation: 'merge',
      mutateDuringReview: h => { h.task.pinnedExecutorProfileId = 'other-agent'; },
    },
    {
      name: 'binding rotated during pre-write review check',
      operation: 'approve',
      mutateDuringReview: h => { h.humanBinding.revision = 'hrev-rotated'; },
    },
    {
      name: 'caller downgraded to ordinary-process during pre-write review check',
      operation: 'approve',
      mutateDuringReview: h => {
        h.setCallerOverride(() => ({
          source: 'kernel-peer-cred',
          actorKind: 'ordinary-process',
          sessionId: 'sess-human-1',
          humanId: 'U_human1',
          verifiedAtMs: 10_000,
        }));
      },
    },
    {
      name: 'isolation lost during pre-write review check',
      operation: 'approve',
      mutateDuringReview: h => { h.setIsolationAllowed(false); },
    },
    {
      name: 'request payload mutated during pre-write review check',
      operation: 'approve',
      mutateDuringReview: (_h, req) => { req.body.commit_id = 'e'.repeat(40); },
    },
  ];

  for (const scenario of driftScenarios) {
    const h = createSyntheticTestHarness();
    h.task.humanDecisionApprovedHeadSha = HEAD_SHA;
    const resolved = h.core.changeBroker.resolve({ ...h.baseScope, action: scenario.operation });
    assert.ok(resolved, scenario.name);

    const send = await resolved.binding.authorize(
      scenario.operation === 'approve'
        ? {
          provider: 'github',
          origin: 'https://github.com',
          repository: 'org/repo',
          repositoryId: 'R_repo1',
          number: 42,
          baseRef: 'main',
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          title: 'Add credential broker core',
          review: h.reviewState.review,
          impact: h.reviewState.impact,
          independentReview: 'passed',
          githubMergeMethod: 'squash',
          operation: 'approve',
          humanId: 'U_human1',
        }
        : {
          provider: 'github',
          origin: 'https://github.com',
          repository: 'org/repo',
          repositoryId: 'R_repo1',
          number: 42,
          baseRef: 'main',
          baseSha: BASE_SHA,
          headSha: HEAD_SHA,
          title: 'Add credential broker core',
          review: h.reviewState.review,
          impact: h.reviewState.impact,
          independentReview: 'passed',
          githubMergeMethod: 'squash',
          operation: 'merge',
          executorId: 'BOT_gongshu',
          executorProfileId: 'gongshu',
        },
    );
    assert.ok(send, scenario.name);

    const mutableReq: {
      url: string;
      method: 'POST' | 'PUT';
      redirect: 'error';
      cache: 'no-store';
      signal: AbortSignal;
      body: Record<string, unknown>;
    } = scenario.operation === 'approve'
      ? {
        url: 'https://api.github.com/repos/org/repo/pulls/42/reviews',
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5_000),
        body: { event: 'APPROVE', commit_id: HEAD_SHA },
      }
      : {
        url: 'https://api.github.com/repos/org/repo/pulls/42/merge',
        method: 'PUT',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(5_000),
        body: { sha: HEAD_SHA, merge_method: 'squash' },
      };

    h.setOnVerifyReviewHook(() => scenario.mutateDuringReview(h, mutableReq));

    await assert.rejects(
      () => send(mutableReq),
      ChangeWriteRejected,
      `expected ChangeWriteRejected for: ${scenario.name}`,
    );
    assert.equal(h.executions.length, 0, `expected zero executions for: ${scenario.name}`);
  }

  // Also verify authorize() itself rejects if session becomes inactive during await verifyIndependentReview.
  const hAuth = createSyntheticTestHarness();
  const resolvedAuth = hAuth.core.changeBroker.resolve({ ...hAuth.baseScope, action: 'approve' });
  assert.ok(resolvedAuth);
  hAuth.setOnVerifyReviewHook(() => { hAuth.session.active = false; });
  const deniedSend = await resolvedAuth.binding.authorize({
    provider: 'github',
    origin: 'https://github.com',
    repository: 'org/repo',
    repositoryId: 'R_repo1',
    number: 42,
    baseRef: 'main',
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    title: 'Add credential broker core',
    review: hAuth.reviewState.review,
    impact: hAuth.reviewState.impact,
    independentReview: 'passed',
    githubMergeMethod: 'squash',
    operation: 'approve',
    humanId: 'U_human1',
  });
  assert.equal(deniedSend, undefined);
  assert.equal(hAuth.journal.listAll().length, 0);
});
