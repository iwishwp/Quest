import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DesktopChangeTrackCoordinator,
  isValidQuestHumanSessionId,
  parseDesktopTrackChangeRequest,
  type ExpectedReviewerBindingPayload,
  type NativeReviewerSelectionPrompt,
  type PreparedTrackReceipt,
  type TrackAuthoritativeSnapshot,
  type TrackDecisionClientExtension,
  type TrackReviewerReceipt,
} from './change-track-coordinator.js';
import type { GitHubBotBindingRef, GitHubBotStatus } from './github-bot-coordinator.js';

function makeReviewerBinding(
  profileId: string,
  appName: string,
  repo = 'acme/quest',
  overrides?: Partial<GitHubBotBindingRef>,
): GitHubBotBindingRef {
  return {
    bindingId: `bind_${profileId}`,
    version: 1,
    profileId,
    role: 'reviewer',
    status: 'active',
    appId: 8001,
    appNodeId: `APP_${profileId}`,
    clientId: `Iv1.${profileId}`,
    appSlug: `quest-${profileId}`,
    appName,
    ownerLogin: 'acme',
    ownerNodeId: 'U_acme',
    installationId: 9001,
    installationAccountLogin: 'acme',
    installationAccountNodeId: 'U_acme',
    repositorySelection: 'selected',
    repositories: [{ id: 4001, nodeId: 'R_4001', fullName: repo }],
    permissions: { checks: 'write', pull_requests: 'read', contents: 'read', metadata: 'read' },
    publicKeyFingerprint: `sha256:${'a'.repeat(64)}`,
    commitIdentity: {
      name: `${appName}[bot]`,
      email: `8001+${appName}[bot]@users.noreply.github.com`,
      botId: 8001,
      botNodeId: `BOT_${profileId}`,
      botLogin: `${appName}[bot]`,
    },
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
    originalFileReminder: 'reminder',
    ...overrides,
  };
}

function makeSnapshot(overrides?: Partial<TrackAuthoritativeSnapshot>): TrackAuthoritativeSnapshot {
  return {
    tasks: [
      {
        id: 'task_1',
        code: 'Q-10',
        projectId: 'proj_1',
        memberProfiles: [{ id: 'gongshu', name: '公输' }],
      },
    ],
    projects: [
      {
        id: 'proj_1',
        name: 'Quest',
        isGitRepo: true,
        remoteUrl: 'https://github.com/acme/quest.git',
        githubMergePolicy: { mode: 'human' },
        githubMergePolicyRevision: 2,
      },
    ],
    assistantState: {
      changeApprovalEnabled: true,
    },
    ...overrides,
  };
}

const VALID_REQ = {
  taskId: 'task_1',
  url: 'https://github.com/acme/quest/pull/18',
  executorProfileId: 'gongshu',
  clientMsgId: 'msg_1',
};

test('parseDesktopTrackChangeRequest & isValidQuestHumanSessionId reject tokens and smuggled fields', () => {
  assert.equal(isValidQuestHumanSessionId('hsess-abc1234567'), true);
  assert.equal(isValidQuestHumanSessionId('qhs_secret_token_123'), false);
  assert.equal(isValidQuestHumanSessionId('qboot_123'), false);
  assert.equal(isValidQuestHumanSessionId(''), false);

  for (const bad of [
    { ...VALID_REQ, sessionId: 'hsess-1' },
    { ...VALID_REQ, reviewerProfileId: 'mingjian' },
    { ...VALID_REQ, projectId: 'proj_1' },
    { ...VALID_REQ, url: 'https://gitlab.com/acme/quest/-/merge_requests/1' },
    { ...VALID_REQ, url: 'https://github.com/acme/quest/pull/18?token=abc' },
  ]) {
    assert.equal(parseDesktopTrackChangeRequest(bad), null);
  }
  assert.ok(parseDesktopTrackChangeRequest(VALID_REQ));
});

test('external Daemon is disabled fail-closed; linkSession/unlinkSession use exact hsess-* and discard late link', async () => {
  const linkedCalls: string[] = [];
  const unlinkedCalls: string[] = [];
  let releaseLink!: () => void;
  let pauseLink = false;

  const client: TrackDecisionClientExtension = {
    enabled: true,
    async linkSession(p) {
      linkedCalls.push(p.questSessionId);
      if (pauseLink) {
        await new Promise<void>((r) => {
          releaseLink = r;
        });
      }
      return { ok: true, receipt: { questSessionId: p.questSessionId, humanLogin: 'alice' } };
    },
    async unlinkSession(p) {
      unlinkedCalls.push(p.questSessionId);
      return { ok: true, unlinked: true };
    },
    async getTrackReviewer() {
      return { ok: true, receipt: { revision: 0 } };
    },
    async setTrackReviewer(p) {
      return { ok: true, receipt: { reviewerProfileId: p.reviewerProfileId, revision: p.expectedRevision + 1 } };
    },
    async prepareTrack(p) {
      return {
        ok: true,
        receipt: {
          questSessionId: 'hsess-1111111111',
          projectId: p.projectId,
          taskId: p.taskId,
          repository: p.ref.repository,
          repositoryId: 'R_4001',
          number: p.ref.number,
          pinnedExecutorProfileId: p.executorProfileId,
          reviewerProfileId: 'mingjian_a',
          mergeIdentityMode: p.projectPolicy.mergeIdentityMode,
          mergePolicyRevision: p.projectPolicy.mergePolicyRevision,
          policyConfirmed: true,
        },
      };
    },
  };

  let managed = false;
  let activeSession = 'hsess-1111111111';

  const coord = new DesktopChangeTrackCoordinator({
    platform: 'linux',
    client,
    isManagedDaemon: () => managed,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSession,
    verifyActiveSession: async () => ({ valid: true, sessionId: activeSession }),
    getBotStatus: async () => ({ platform: 'linux', state: 'ready', reason: 'ok', bindings: [] }),
    readAuthoritativeSnapshot: async () => makeSnapshot(),
    selectReviewerNative: async () => 'cancel',
    submitDaemonTrack: async () => ({ ok: true, change: { id: 'chg_1' } }),
  });

  // 1. External / unmanaged Daemon -> strictly disabled
  const extRes = await coord.prepareAndTrack(VALID_REQ);
  assert.equal(extRes.status, 'unavailable');
  assert.equal(extRes.code, 'EXTERNAL_DAEMON_UNSUPPORTED');
  assert.equal(linkedCalls.length, 0);

  // 2. Managed Daemon: non-hsess token rejected
  managed = true;
  activeSession = 'qhs_never_allowed';
  const badIdRes = await coord.ensureSessionLinked();
  assert.equal(badIdRes.ok, false);
  assert.equal(linkedCalls.length, 0);

  // 3. Valid hsess-* links and exact unlinks on invalidation
  activeSession = 'hsess-aaaaaaaaaa';
  const linked = await coord.ensureSessionLinked();
  assert.equal(linked.ok, true);
  assert.deepEqual(linkedCalls, ['hsess-aaaaaaaaaa']);
  assert.equal(coord.getLinkedSessionId(), 'hsess-aaaaaaaaaa');

  await coord.handleSessionInvalidated('hsess-aaaaaaaaaa');
  assert.deepEqual(unlinkedCalls, ['hsess-aaaaaaaaaa']);
  assert.equal(coord.getLinkedSessionId(), undefined);

  // 4. Late linkSession completing after invalidation immediately unlinks stale hsess-*
  pauseLink = true;
  activeSession = 'hsess-bbbbbbbbbb';
  const pendingLink = coord.ensureSessionLinked();
  await new Promise((r) => setTimeout(r, 10));
  await coord.handleScreenLocked();
  releaseLink();
  const lateRes = await pendingLink;
  assert.equal(lateRes.ok, false);
  assert.equal(coord.getLinkedSessionId(), undefined);
  assert.ok(unlinkedCalls.includes('hsess-bbbbbbbbbb'), 'late linkSession must immediately unlink stale session');
});

test('prepareAndTrack: locked Bot guides unlock without popup; 0/1/multi reviewer flows; flat D receipts & expectedReviewerBinding', async () => {
  let pinnedReviewer: string | undefined;
  let reviewerRev = 0;
  let botStatus: GitHubBotStatus = {
    platform: 'linux',
    state: 'locked',
    reason: 'human_verification_required',
    bindings: [],
    interactiveHumanVerificationAvailable: true,
  };
  const setCalls: Array<{
    reviewerProfileId: string;
    expectedRevision: number;
    executorProfileId?: string;
    expectedReviewerBinding: ExpectedReviewerBindingPayload;
  }> = [];
  const prepPayloads: Array<Record<string, unknown>> = [];
  let daemonTrackCalls = 0;
  const dialogPrompts: NativeReviewerSelectionPrompt[] = [];
  let nextChoice: 'cancel' | string = 'cancel';

  const client: TrackDecisionClientExtension = {
    enabled: true,
    async linkSession(p) {
      return { ok: true, receipt: { questSessionId: p.questSessionId, humanLogin: 'alice' } };
    },
    async unlinkSession() {
      return { ok: true, unlinked: true };
    },
    async getTrackReviewer() {
      return {
        ok: true,
        receipt: {
          ...(pinnedReviewer ? { reviewerProfileId: pinnedReviewer } : {}),
          revision: reviewerRev,
        },
      };
    },
    async setTrackReviewer(p) {
      setCalls.push({
        reviewerProfileId: p.reviewerProfileId,
        expectedRevision: p.expectedRevision,
        executorProfileId: p.executorProfileId,
        expectedReviewerBinding: p.expectedReviewerBinding,
      });
      pinnedReviewer = p.reviewerProfileId;
      reviewerRev += 1;
      return { ok: true, receipt: { reviewerProfileId: pinnedReviewer, revision: reviewerRev } };
    },
    async prepareTrack(p) {
      prepPayloads.push(p as unknown as Record<string, unknown>);
      return {
        ok: true,
        receipt: {
          questSessionId: 'hsess-1234567890',
          projectId: p.projectId,
          taskId: p.taskId,
          repository: p.ref.repository,
          repositoryId: 'R_4001',
          number: p.ref.number,
          pinnedExecutorProfileId: p.executorProfileId,
          reviewerProfileId: pinnedReviewer ?? 'missing',
          mergeIdentityMode: p.projectPolicy.mergeIdentityMode,
          mergePolicyRevision: p.projectPolicy.mergePolicyRevision,
          policyConfirmed: true,
        },
      };
    },
  };

  const coord = new DesktopChangeTrackCoordinator({
    platform: 'linux',
    client,
    isManagedDaemon: () => true,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'hsess-1234567890',
    verifyActiveSession: async () => ({ valid: true, sessionId: 'hsess-1234567890' }),
    getBotStatus: async () => botStatus,
    readAuthoritativeSnapshot: async () => makeSnapshot(),
    selectReviewerNative: async (prompt) => {
      dialogPrompts.push(prompt);
      return nextChoice;
    },
    submitDaemonTrack: async () => {
      daemonTrackCalls += 1;
      return { ok: true, change: { id: 'chg_18', status: 'pending' } };
    },
  });

  // 1. Locked Bot -> guides explicit routine unlock, zero dialog, zero prepareTrack/track
  const lockedRes = await coord.prepareAndTrack(VALID_REQ);
  assert.equal(lockedRes.status, 'locked');
  assert.equal(lockedRes.code, 'BOT_VERIFICATION_REQUIRED');
  assert.equal(dialogPrompts.length, 0);
  assert.equal(prepPayloads.length, 0);

  // 2. 0 eligible reviewers (only executor or other-repo reviewer) -> NO_BOUND_REVIEWER
  botStatus = {
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    bindings: [
      makeReviewerBinding('gongshu', '公输', 'acme/quest', { role: 'executor' }),
      makeReviewerBinding('other_rev', '他仓审查', 'acme/other-repo', { role: 'reviewer' }),
    ],
  };
  const zeroRes = await coord.prepareAndTrack(VALID_REQ);
  assert.equal(zeroRes.status, 'unavailable');
  assert.equal(zeroRes.code, 'NO_BOUND_REVIEWER');
  assert.equal(dialogPrompts.length, 0);

  // 3. 1 eligible reviewer -> native confirm (Cancel aborts; Confirm pins via setTrackReviewer)
  botStatus = {
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    bindings: [makeReviewerBinding('mingjian_a', '明鉴A', 'acme/quest')],
  };
  nextChoice = 'cancel';
  const cancelSingle = await coord.prepareAndTrack(VALID_REQ);
  assert.equal(cancelSingle.status, 'cancelled');
  assert.equal(dialogPrompts[0]?.kind, 'confirm_single');
  assert.equal(dialogPrompts[0]?.defaultId, 0);
  assert.equal(setCalls.length, 0);
  assert.equal(prepPayloads.length, 0);

  // 4. Multiple eligible reviewers -> native selection lists all (user chooses 2nd, never guesses 1st)
  const bindingB = makeReviewerBinding('mingjian_b', '明鉴B', 'acme/quest', {
    appId: 8002,
    installationId: 9002,
  });
  botStatus = {
    platform: 'linux',
    state: 'ready',
    reason: 'ok',
    bindings: [
      makeReviewerBinding('mingjian_a', '明鉴A', 'acme/quest'),
      bindingB,
    ],
  };
  nextChoice = 'mingjian_b';
  const multiOk = await coord.prepareAndTrack(VALID_REQ);
  assert.equal(multiOk.status, 'tracked');
  assert.equal(multiOk.reviewerProfileId, 'mingjian_b');
  assert.equal(dialogPrompts[1]?.kind, 'select_multiple');
  assert.deepEqual(setCalls, [{
    reviewerProfileId: 'mingjian_b',
    expectedRevision: 0,
    executorProfileId: 'gongshu',
    expectedReviewerBinding: {
      bindingId: bindingB.bindingId,
      appId: bindingB.appId,
      appNodeId: bindingB.appNodeId,
      botId: bindingB.commitIdentity.botId,
      botNodeId: bindingB.commitIdentity.botNodeId,
      installationId: bindingB.installationId,
    },
  }]);
  assert.equal(prepPayloads.length, 1);
  // CRITICAL: prepareTrack payload uses nested projectPolicy and MUST NOT carry sessionId or reviewerProfileId
  assert.equal('sessionId' in prepPayloads[0]!, false);
  assert.equal('questSessionId' in prepPayloads[0]!, false);
  assert.equal('reviewerProfileId' in prepPayloads[0]!, false);
  assert.deepEqual(prepPayloads[0]!.projectPolicy, {
    mergeIdentityMode: 'human',
    mergePolicyRevision: 2,
  });
  assert.equal(daemonTrackCalls, 1);

  // 5. Subsequent track with valid pinned reviewer (including PEM-only rotation keeping bindingId) reuses directly
  const dialogsBefore = dialogPrompts.length;
  const setsBefore = setCalls.length;
  const reusedOk = await coord.prepareAndTrack(VALID_REQ);
  assert.equal(reusedOk.status, 'tracked');
  assert.equal(reusedOk.reviewerProfileId, 'mingjian_b');
  assert.equal(dialogPrompts.length, dialogsBefore);
  assert.equal(setCalls.length, setsBefore);
  assert.equal(prepPayloads.length, 2);
  assert.equal(daemonTrackCalls, 2);
});

test('re-bound same-profile reconfirmation: requiresConfirmation:true forces explicit native confirmation showing App, installation, and repo; Cancel=0 writes; Confirm writes expectedReviewerBinding', async () => {
  let reviewerReceipt: TrackReviewerReceipt = {
    revision: 3,
    requiresConfirmation: true,
    reason: 'binding_rebound_confirmation_required',
  };
  let setCalls = 0;
  const setPayloads: Array<Record<string, unknown>> = [];
  let prepCalls = 0;
  let trackCalls = 0;
  const prompts: NativeReviewerSelectionPrompt[] = [];
  let nextChoice: 'cancel' | string = 'cancel';

  const reboundBinding = makeReviewerBinding('mingjian_a', '明鉴新App', 'acme/quest', {
    bindingId: 'bind_mingjian_a_new_app',
    appId: 8899,
    appNodeId: 'APP_NEW_8899',
    installationId: 776655,
    installationAccountLogin: 'acme-org',
    commitIdentity: {
      name: '明鉴新App[bot]',
      email: '8899+mingjian-new[bot]@users.noreply.github.com',
      botId: 88991,
      botNodeId: 'BOT_NEW_88991',
      botLogin: 'mingjian-new[bot]',
    },
  });

  const client: TrackDecisionClientExtension = {
    enabled: true,
    async linkSession(p) {
      return { ok: true, receipt: { questSessionId: p.questSessionId, humanLogin: 'alice' } };
    },
    async unlinkSession() {
      return { ok: true, unlinked: true };
    },
    async getTrackReviewer() {
      return { ok: true, receipt: reviewerReceipt };
    },
    async setTrackReviewer(p) {
      setCalls += 1;
      setPayloads.push(p as unknown as Record<string, unknown>);
      reviewerReceipt = { reviewerProfileId: p.reviewerProfileId, revision: p.expectedRevision + 1 };
      return { ok: true, receipt: { reviewerProfileId: p.reviewerProfileId, revision: p.expectedRevision + 1 } };
    },
    async prepareTrack(p) {
      prepCalls += 1;
      return {
        ok: true,
        receipt: {
          questSessionId: 'hsess-rebind-01',
          projectId: p.projectId,
          taskId: p.taskId,
          repository: p.ref.repository,
          repositoryId: 'R_4001',
          number: p.ref.number,
          pinnedExecutorProfileId: p.executorProfileId,
          reviewerProfileId: 'mingjian_a',
          mergeIdentityMode: p.projectPolicy.mergeIdentityMode,
          mergePolicyRevision: p.projectPolicy.mergePolicyRevision,
          policyConfirmed: true,
        },
      };
    },
  };

  const coord = new DesktopChangeTrackCoordinator({
    platform: 'linux',
    client,
    isManagedDaemon: () => true,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'hsess-rebind-01',
    verifyActiveSession: async () => ({ valid: true, sessionId: 'hsess-rebind-01' }),
    getBotStatus: async () => ({
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      bindings: [reboundBinding],
    }),
    readAuthoritativeSnapshot: async () => makeSnapshot(),
    selectReviewerNative: async (prompt) => {
      prompts.push(prompt);
      return nextChoice;
    },
    submitDaemonTrack: async () => {
      trackCalls += 1;
      return { ok: true, change: { id: 'chg_rebind' } };
    },
  });

  // 1. Cancel on reconfirmation -> 0 writes, prompt MUST show current App, installation identity, and repo
  nextChoice = 'cancel';
  const cancelled = await coord.prepareAndTrack(VALID_REQ);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.detail.includes('明鉴新App'), true);
  assert.equal(prompts[0]!.detail.includes('8899'), true);
  assert.equal(prompts[0]!.detail.includes('acme-org'), true);
  assert.equal(prompts[0]!.detail.includes('776655'), true);
  assert.equal(prompts[0]!.detail.includes('acme/quest'), true);
  assert.equal(setCalls, 0);
  assert.equal(prepCalls, 0);
  assert.equal(trackCalls, 0);

  // 2. Forged response with BOTH requiresConfirmation:true AND reviewerProfileId MUST fail closed
  reviewerReceipt = {
    reviewerProfileId: 'mingjian_a',
    revision: 3,
    requiresConfirmation: true,
  };
  const malformed = await coord.prepareAndTrack(VALID_REQ);
  assert.equal(malformed.status, 'rejected');
  assert.equal(malformed.code, 'REVIEWER_RECEIPT_INVALID');
  assert.equal(setCalls, 0);

  // 3. Explicit confirmation re-pins the SAME profileId with real revision & new expectedReviewerBinding
  reviewerReceipt = {
    revision: 3,
    requiresConfirmation: true,
    reason: 'binding_rebound_confirmation_required',
  };
  nextChoice = 'mingjian_a';
  const confirmed = await coord.prepareAndTrack(VALID_REQ);
  assert.equal(confirmed.status, 'tracked');
  assert.equal(confirmed.reviewerProfileId, 'mingjian_a');
  assert.equal(setCalls, 1);
  assert.equal(setPayloads.at(-1)?.expectedRevision, 3);
  assert.deepEqual(setPayloads.at(-1)?.expectedReviewerBinding, {
    bindingId: 'bind_mingjian_a_new_app',
    appId: 8899,
    appNodeId: 'APP_NEW_8899',
    botId: 88991,
    botNodeId: 'BOT_NEW_88991',
    installationId: 776655,
  });
  assert.equal(prepCalls, 1);
  assert.equal(trackCalls, 1);

  // 4. Subsequent PEM-only rotation (binding unchanged, requiresConfirmation absent) reuses with 0 dialogs
  const promptsBeforePem = prompts.length;
  const pemReuse = await coord.prepareAndTrack(VALID_REQ);
  assert.equal(pemReuse.status, 'tracked');
  assert.equal(prompts.length, promptsBeforePem);
  assert.equal(setCalls, 1);
  assert.equal(prepCalls, 2);
  assert.equal(trackCalls, 2);
});

test('D-contract regressions: strict memberProfiles, project defaultExecutor, flat receipt mismatch, policyConfirmed:false, and in-flight drift', async () => {
  const activeSession = 'hsess-D111111111';
  let receiptOverride: Partial<PreparedTrackReceipt> | null = null;
  let snap: TrackAuthoritativeSnapshot = makeSnapshot({
    projects: [
      {
        id: 'proj_1',
        name: 'Quest',
        isGitRepo: true,
        remoteUrl: 'https://github.com/acme/quest.git',
        githubMergePolicy: { mode: 'agent_profile', executorProfileId: 'gongshu' },
        githubMergePolicyRevision: 4,
      },
    ],
  });
  let daemonTrackCalls = 0;
  const prepPayloads: Array<Record<string, unknown>> = [];
  let onSelect: (() => void) | undefined;

  const client: TrackDecisionClientExtension = {
    enabled: true,
    async linkSession(p) {
      return { ok: true, receipt: { questSessionId: p.questSessionId, humanLogin: 'alice' } };
    },
    async unlinkSession() {
      return { ok: true, unlinked: true };
    },
    async getTrackReviewer() {
      return { ok: true, receipt: { revision: 0 } };
    },
    async setTrackReviewer(p) {
      return { ok: true, receipt: { reviewerProfileId: p.reviewerProfileId, revision: p.expectedRevision + 1 } };
    },
    async prepareTrack(p) {
      prepPayloads.push(p as unknown as Record<string, unknown>);
      const base: PreparedTrackReceipt = {
        questSessionId: activeSession,
        projectId: p.projectId,
        taskId: p.taskId,
        repository: p.ref.repository,
        repositoryId: 'R_4001',
        number: p.ref.number,
        pinnedExecutorProfileId: p.executorProfileId,
        reviewerProfileId: 'mingjian_a',
        mergeIdentityMode: p.projectPolicy.mergeIdentityMode,
        mergePolicyRevision: p.projectPolicy.mergePolicyRevision,
        policyConfirmed: true,
      };
      return {
        ok: true,
        receipt: { ...base, ...(receiptOverride ?? {}) },
      };
    },
  };

  const coord = new DesktopChangeTrackCoordinator({
    platform: 'linux',
    client,
    isManagedDaemon: () => true,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSession,
    verifyActiveSession: async () => ({ valid: true, sessionId: activeSession }),
    getBotStatus: async () => ({
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      bindings: [makeReviewerBinding('mingjian_a', '明鉴A', 'acme/quest')],
    }),
    readAuthoritativeSnapshot: async () => snap,
    selectReviewerNative: async () => {
      onSelect?.();
      return 'mingjian_a';
    },
    submitDaemonTrack: async () => {
      daemonTrackCalls += 1;
      return { ok: true, change: { id: 'chg_1' } };
    },
  });

  // 1. Missing/empty memberProfiles MUST be rejected
  snap = makeSnapshot({ tasks: [{ id: 'task_1', projectId: 'proj_1', memberProfiles: [] }] });
  assert.equal((await coord.prepareAndTrack(VALID_REQ)).status, 'rejected');
  assert.equal(daemonTrackCalls, 0);

  // 2. Project defaultExecutorProfileId mismatch MUST be rejected
  snap = makeSnapshot({
    tasks: [{ id: 'task_1', projectId: 'proj_1', memberProfiles: [{ id: 'other_exec', name: '其他' }] }],
    projects: [{
      id: 'proj_1',
      isGitRepo: true,
      remoteUrl: 'https://github.com/acme/quest.git',
      githubMergePolicy: { mode: 'agent_profile', executorProfileId: 'gongshu' },
      githubMergePolicyRevision: 4,
    }],
  });
  assert.equal((await coord.prepareAndTrack({ ...VALID_REQ, executorProfileId: 'other_exec' })).status, 'rejected');
  assert.equal(daemonTrackCalls, 0);

  // 3. In-flight memberProfiles drift during reviewer selection MUST block prepareTrack & submit
  snap = makeSnapshot({
    projects: [{
      id: 'proj_1',
      isGitRepo: true,
      remoteUrl: 'https://github.com/acme/quest.git',
      githubMergePolicy: { mode: 'agent_profile', executorProfileId: 'gongshu' },
      githubMergePolicyRevision: 4,
    }],
  });
  onSelect = () => {
    snap = makeSnapshot({
      tasks: [{ id: 'task_1', projectId: 'proj_1', memberProfiles: [{ id: 'gongshu', name: '改名后' }] }],
      projects: snap.projects,
    });
    onSelect = undefined;
  };
  assert.equal((await coord.prepareAndTrack(VALID_REQ)).status, 'drifted');
  assert.equal(prepPayloads.length, 0);
  assert.equal(daemonTrackCalls, 0);

  // 4. Flat prepareTrack receipt mismatches (wrong sessionId, non-boolean/missing policyConfirmed, empty repositoryId) -> 0 submit
  snap = makeSnapshot({
    projects: [{
      id: 'proj_1',
      isGitRepo: true,
      remoteUrl: 'https://github.com/acme/quest.git',
      githubMergePolicy: { mode: 'agent_profile', executorProfileId: 'gongshu' },
      githubMergePolicyRevision: 4,
    }],
  });
  for (const badPatch of [
    { questSessionId: 'hsess-OLD_SESSION' },
    { policyConfirmed: undefined as unknown as boolean },
    { policyConfirmed: 'true' as unknown as boolean },
    { policyConfirmed: 1 as unknown as boolean },
    { repositoryId: '' },
    { pinnedExecutorProfileId: 'wrong_exec' },
    { reviewerProfileId: 'wrong_rev' },
    { mergePolicyRevision: 99 },
  ] satisfies Partial<PreparedTrackReceipt>[]) {
    receiptOverride = badPatch;
    const res = await coord.prepareAndTrack(VALID_REQ);
    assert.equal(res.status, 'rejected');
    assert.equal(res.code, 'PREPARE_RECEIPT_MISMATCH');
    assert.equal(daemonTrackCalls, 0);
  }
  assert.deepEqual(prepPayloads[0]!.projectPolicy, {
    mergeIdentityMode: 'agent_profile',
    mergePolicyRevision: 4,
    defaultExecutorProfileId: 'gongshu',
  });

  // 5. Dual-PR & same-PR recovery: PR #42 returns policyConfirmed: true (first confirmation),
  //    PR #43 returns policyConfirmed: false (reusing unchanged confirmed policy) -> BOTH MUST succeed!
  //    Re-tracking PR #42 again with policyConfirmed: false also succeeds cleanly.
  receiptOverride = { policyConfirmed: true };
  const pr42 = await coord.prepareAndTrack({
    ...VALID_REQ,
    url: 'https://github.com/acme/quest/pull/42',
    clientMsgId: 'msg_42',
  });
  assert.equal(pr42.status, 'tracked');
  assert.equal(daemonTrackCalls, 1);

  receiptOverride = { policyConfirmed: false };
  const pr43 = await coord.prepareAndTrack({
    ...VALID_REQ,
    url: 'https://github.com/acme/quest/pull/43',
    clientMsgId: 'msg_43',
  });
  assert.equal(pr43.status, 'tracked');
  assert.equal(daemonTrackCalls, 2);

  const pr42Retry = await coord.prepareAndTrack({
    ...VALID_REQ,
    url: 'https://github.com/acme/quest/pull/42',
    clientMsgId: 'msg_42_retry',
  });
  assert.equal(pr42Retry.status, 'tracked');
  assert.equal(daemonTrackCalls, 3);
  receiptOverride = null;
});

test('in-flight drift during prepareTrack await aborts before submitDaemonTrack', async () => {
  let snap = makeSnapshot();
  let submitCalls = 0;

  const client: TrackDecisionClientExtension = {
    enabled: true,
    async linkSession(p) {
      return { ok: true, receipt: { questSessionId: p.questSessionId, humanLogin: 'alice' } };
    },
    async unlinkSession() {
      return { ok: true, unlinked: true };
    },
    async getTrackReviewer() {
      return { ok: true, receipt: { reviewerProfileId: 'mingjian_a', revision: 1 } };
    },
    async setTrackReviewer(p) {
      return { ok: true, receipt: { reviewerProfileId: p.reviewerProfileId, revision: p.expectedRevision + 1 } };
    },
    async prepareTrack(p) {
      // Simulate project policy revision drifting while prepareTrack is in flight!
      snap = makeSnapshot({
        projects: [{
          id: 'proj_1',
          name: 'Quest',
          isGitRepo: true,
          remoteUrl: 'https://github.com/acme/quest.git',
          githubMergePolicy: { mode: 'human' },
          githubMergePolicyRevision: 3,
        }],
      });
      return {
        ok: true,
        receipt: {
          questSessionId: 'hsess-drift-01',
          projectId: p.projectId,
          taskId: p.taskId,
          repository: p.ref.repository,
          repositoryId: 'R_4001',
          number: p.ref.number,
          pinnedExecutorProfileId: p.executorProfileId,
          reviewerProfileId: 'mingjian_a',
          mergeIdentityMode: p.projectPolicy.mergeIdentityMode,
          mergePolicyRevision: p.projectPolicy.mergePolicyRevision,
          policyConfirmed: false,
        },
      };
    },
  };

  const coord = new DesktopChangeTrackCoordinator({
    platform: 'linux',
    client,
    isManagedDaemon: () => true,
    isWindowAlive: () => true,
    getActiveSessionId: () => 'hsess-drift-01',
    verifyActiveSession: async () => ({ valid: true, sessionId: 'hsess-drift-01' }),
    getBotStatus: async () => ({
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      bindings: [makeReviewerBinding('mingjian_a', '明鉴A', 'acme/quest')],
    }),
    readAuthoritativeSnapshot: async () => snap,
    selectReviewerNative: async () => 'mingjian_a',
    submitDaemonTrack: async () => {
      submitCalls += 1;
      return { ok: true, change: { id: 'chg_drift' } };
    },
  });

  const drifted = await coord.prepareAndTrack(VALID_REQ);
  assert.equal(drifted.status, 'drifted');
  assert.equal(drifted.code, 'TRACK_SCOPE_DRIFTED');
  assert.equal(submitCalls, 0);
});

test('screen-lock & disconnect-reconnect closed-loop: unlink-ok rotates without relying on broker error; unlink-disconnect confirms unlink on reconnect before rotating; generic unauthorized NEVER rotates', async () => {
  // Simulated Broker state: tracks currently linked session AND permanently revoked sessions.
  let brokerLinkedSession: string | null = null;
  const brokerRevokedSessions = new Set<string>();
  let brokerDisconnected = false;
  let forceUnauthorizedFor: string | null = null;

  const linkAttempts: string[] = [];
  const unlinkAttempts: string[] = [];
  let rotateCalls = 0;
  let activeSession = 'hsess-A111111111';
  let nextRotatedSession: string | null = 'hsess-B222222222';

  const client: TrackDecisionClientExtension = {
    enabled: true,
    async linkSession(p) {
      linkAttempts.push(p.questSessionId);
      if (brokerDisconnected) {
        return { ok: false, code: 'service_unavailable', message: 'disconnected' };
      }
      if (forceUnauthorizedFor === p.questSessionId) {
        return { ok: false, code: 'unauthorized', message: 'not authorized' };
      }
      // Mimic real Track D behavior where linking a revoked session previously returned unauthorized
      if (brokerRevokedSessions.has(p.questSessionId)) {
        return { ok: false, code: 'unauthorized', message: 'session revoked' };
      }
      brokerLinkedSession = p.questSessionId;
      return { ok: true, receipt: { questSessionId: p.questSessionId, humanLogin: 'alice' } };
    },
    async unlinkSession(p) {
      unlinkAttempts.push(p.questSessionId);
      if (brokerDisconnected) {
        throw new Error('ECONNREFUSED');
      }
      const wasLinked = brokerLinkedSession === p.questSessionId;
      if (wasLinked) brokerLinkedSession = null;
      brokerRevokedSessions.add(p.questSessionId);
      return { ok: true, unlinked: wasLinked };
    },
    async getTrackReviewer() {
      return { ok: true, receipt: { reviewerProfileId: 'mingjian_a', revision: 1 } };
    },
    async setTrackReviewer(p) {
      return { ok: true, receipt: { reviewerProfileId: p.reviewerProfileId, revision: p.expectedRevision + 1 } };
    },
    async prepareTrack(p) {
      return {
        ok: true,
        receipt: {
          questSessionId: brokerLinkedSession ?? '',
          projectId: p.projectId,
          taskId: p.taskId,
          repository: p.ref.repository,
          repositoryId: 'R_4001',
          number: p.ref.number,
          pinnedExecutorProfileId: p.executorProfileId,
          reviewerProfileId: 'mingjian_a',
          mergeIdentityMode: p.projectPolicy.mergeIdentityMode,
          mergePolicyRevision: p.projectPolicy.mergePolicyRevision,
          policyConfirmed: true,
        },
      };
    },
  };

  const coord = new DesktopChangeTrackCoordinator({
    platform: 'linux',
    client,
    isManagedDaemon: () => true,
    isWindowAlive: () => true,
    getActiveSessionId: () => activeSession,
    verifyActiveSession: async () => ({ valid: true, sessionId: activeSession }),
    rotateHumanSession: async () => {
      rotateCalls += 1;
      if (!nextRotatedSession) return { valid: false };
      activeSession = nextRotatedSession;
      return { valid: true, sessionId: activeSession };
    },
    getBotStatus: async () => ({
      platform: 'linux',
      state: 'ready',
      reason: 'ok',
      bindings: [makeReviewerBinding('mingjian_a', '明鉴A', 'acme/quest')],
    }),
    readAuthoritativeSnapshot: async () => makeSnapshot(),
    selectReviewerNative: async () => 'mingjian_a',
    submitDaemonTrack: async () => ({ ok: true, change: { id: 'chg_1' } }),
  });

  // Case 1: Screen lock with reachable broker -> unlink succeeds, Daemon still holds hsess-A ->
  //         next ensureSessionLinked proactively rotates to hsess-B WITHOUT calling linkSession(hsess-A)
  assert.equal((await coord.ensureSessionLinked()).ok, true);
  assert.equal(brokerLinkedSession, 'hsess-A111111111');

  await coord.handleScreenLocked();
  assert.equal(brokerLinkedSession, null);
  assert.equal(coord.getLinkedSessionId(), undefined);
  assert.deepEqual(coord.getPendingUnlinkSessionIds(), []);

  // Daemon still holds hsess-A111111111 after unlock!
  const linkCountBeforeUnlock = linkAttempts.length;
  const unlockRes = await coord.ensureSessionLinked();
  assert.equal(unlockRes.ok, true);
  if (unlockRes.ok) assert.equal(unlockRes.sessionId, 'hsess-B222222222');
  assert.equal(rotateCalls, 1, 'must rotate proactively without relying on broker error code');
  assert.deepEqual(
    linkAttempts.slice(linkCountBeforeUnlock),
    ['hsess-B222222222'],
    'must NEVER attempt to re-link invalidated hsess-A',
  );
  assert.equal(brokerLinkedSession, 'hsess-B222222222');

  // Case 2: Screen lock while broker is DISCONNECTED -> broker STILL holds hsess-B ->
  //         while still disconnected, ensureSessionLinked MUST fail closed (0 link, 0 rotate) ->
  //         once broker reconnects, ensureSessionLinked MUST FIRST confirm unlinkSession(hsess-B)
  //         on broker, THEN rotate to hsess-C and link hsess-C!
  brokerDisconnected = true;
  await coord.handleScreenLocked();
  assert.equal(brokerLinkedSession, 'hsess-B222222222', 'broker still holds B while disconnected');
  assert.deepEqual(coord.getPendingUnlinkSessionIds(), ['hsess-B222222222']);

  // Still disconnected: MUST NOT reuse B or rotate
  const stillDown = await coord.ensureSessionLinked();
  assert.equal(stillDown.ok, false);
  if (!stillDown.ok) assert.equal(stillDown.code, 'PENDING_UNLINK_UNCONFIRMED');
  assert.equal(rotateCalls, 1);

  // Broker reconnects! Daemon still holds hsess-B222222222.
  brokerDisconnected = false;
  nextRotatedSession = 'hsess-C333333333';
  const unlinksBeforeReconnect = unlinkAttempts.length;
  const linksBeforeReconnect = linkAttempts.length;
  const reconnectedRes = await coord.ensureSessionLinked();
  assert.equal(reconnectedRes.ok, true);
  if (reconnectedRes.ok) assert.equal(reconnectedRes.sessionId, 'hsess-C333333333');
  assert.deepEqual(
    unlinkAttempts.slice(unlinksBeforeReconnect),
    ['hsess-B222222222'],
    'must confirm exact unlink of hsess-B on broker upon reconnect',
  );
  assert.equal(brokerRevokedSessions.has('hsess-B222222222'), true);
  assert.deepEqual(coord.getPendingUnlinkSessionIds(), []);
  assert.equal(rotateCalls, 2);
  assert.deepEqual(linkAttempts.slice(linksBeforeReconnect), ['hsess-C333333333']);
  assert.equal(brokerLinkedSession, 'hsess-C333333333');

  // Case 3: Generic `unauthorized` on a fresh non-invalidated session MUST NEVER trigger rotation!
  activeSession = 'hsess-Z999999999';
  forceUnauthorizedFor = 'hsess-Z999999999';
  const rotatesBeforeUnauth = rotateCalls;
  const unauthRes = await coord.ensureSessionLinked();
  assert.equal(unauthRes.ok, false);
  if (!unauthRes.ok) assert.equal(unauthRes.code, 'unauthorized');
  assert.equal(rotateCalls, rotatesBeforeUnauth, 'generic unauthorized MUST NOT trigger session rotation');
});
