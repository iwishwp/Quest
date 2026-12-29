import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { WebSocket } from 'ws';
import { QuestClient } from '@quest/client';
import type { QuestEvent } from '@quest/protocol';
import type { AgentRuntime, LiveAgentHandle } from './runtime/types.js';
import { AcpAgentRuntime } from './runtime/acp.js';
import { startTestDaemonServer as startDaemonServer } from './test-helpers.js';
import { MockAgentRuntime } from './runtime/mock.js';
import { QuestStore } from './store.js';

test('Quest Daemon enforces Bearer auth, clientMsgId idempotency, and seq event replay', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: true });
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: { mock: new MockAgentRuntime() },
  });

  try {
    const unauth = await fetch(`${daemon.baseUrl}/api/snapshot`);
    assert.equal(unauth.status, 401);

    // M3.5.0: unauthenticated loopback GET /api/local-bootstrap is disabled
    const openBootRes = await fetch(`${daemon.baseUrl}/api/local-bootstrap`);
    assert.equal(openBootRes.status, 403);

    // Exchange one-time bootstrap code for a revocable human session token
    const exchangeRes = await fetch(`${daemon.baseUrl}/api/local-bootstrap/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: daemon.bootstrapCode, label: 'server-test' }),
    });
    assert.equal(exchangeRes.status, 200);
    const { token } = (await exchangeRes.json()) as { sessionId: string; token: string };
    assert.ok(token.startsWith('qhs_'));

    // Replaying the consumed one-time bootstrap code must fail
    const replayRes = await fetch(`${daemon.baseUrl}/api/local-bootstrap/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: daemon.bootstrapCode }),
    });
    assert.equal(replayRes.status, 401);

    const client = new QuestClient({
      baseUrl: daemon.baseUrl,
      wsUrl: daemon.wsUrl,
      token,
      WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket,
    });
    const snap = await client.getSnapshot();
    assert.ok(snap.tasks.length >= 4);
    assert.ok(snap.links.length >= 1);
    const seqBefore = snap.seq;

    const created1 = await client.createTask({
      clientMsgId: 'idem-create-1',
      tags: ['需求'],
      title: '测试纯 Bot 模式任务',
      description: '验证幂等与事件流',
      roleId: 'role-demo-bot',
    });
    const created2 = await client.createTask({
      clientMsgId: 'idem-create-1',
      tags: ['需求'],
      title: '测试纯 Bot 模式任务',
      description: '验证幂等与事件流',
      roleId: 'role-demo-bot',
    });
    assert.equal(created1.id, created2.id);

    const replayed: QuestEvent[] = [];
    const ws = new WebSocket(`${daemon.wsUrl}?token=${token}&afterSeq=${seqBefore}`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for replay')), 3000);
      ws.on('message', (data) => {
        const ev = JSON.parse(String(data)) as QuestEvent;
        replayed.push(ev);
        if (ev.type === 'task.upserted' && ev.task.id === created1.id) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    ws.close();
    assert.ok(replayed.some((e) => e.type === 'task.upserted' && e.task.id === created1.id));

    await client.sendMessage(created1.id, {
      clientMsgId: 'idem-msg-1',
      content: '你好 Quest Bot',
      targetRoleId: 'role-demo-bot',
    });
    await new Promise((r) => setTimeout(r, 350));
    const msgs = store.getTaskMessages(created1.id);
    assert.ok(msgs.some((m) => m.kind === 'user' && m.content === '你好 Quest Bot'));
    assert.ok(msgs.some((m) => m.kind === 'agent' && m.content.includes('你好 Quest Bot')));
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M1: TaskLink spawn, Worktree lifecycle + setup.sh, file tree, Markdown read, and path traversal guard', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m1-'));
  const repoDir = path.join(tmpRoot, 'sample-repo');
  const wtRoot = path.join(tmpRoot, 'worktrees');
  fs.mkdirSync(path.join(repoDir, '.quest'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'DESIGN.md'), '# Sample Design\n\nHello **Quest**.\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.quest', 'setup.sh'), '#!/usr/bin/env bash\necho ok > .setup-ran\n', 'utf8');

  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const daemon = await startDaemonServer({ host: '127.0.0.1', port: 0, store, worktreesRoot: wtRoot });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, wsUrl: daemon.wsUrl, token: daemon.token });

    // 1. Create upstream intent task
    const upstream = await client.createTask({
      tags: ['需求'],
      title: '设计导出功能',
      description: '明确需求与边界',
      cwd: repoDir,
    });

    // 2. Spawn downstream delivery task (linked via TaskLink)
    const spawned = await client.spawnDownstreamTask(upstream.id, {
      clientMsgId: 'idem-spawn-1',
      tags: ['开发', '后端'],
      title: '开发导出功能',
      roleId: 'role-codex',
    });
    assert.deepEqual(spawned.task.tags, ['开发', '后端']);
    assert.equal(spawned.link.fromTaskId, upstream.id);
    assert.equal(spawned.link.toTaskId, spawned.task.id);
    assert.equal(spawned.link.relation, 'spawns');

    // 3. Create Worktree and verify .quest/setup.sh ran
    const withWt = await client.createWorktree(spawned.task.id, { repoPath: repoDir });
    assert.ok(withWt.worktree);
    assert.equal(withWt.worktree.archived, false);
    assert.ok(fs.existsSync(path.join(withWt.worktree.path, '.setup-ran')));

    // Modify DESIGN.md inside the worktree to verify gitStatus + diff
    fs.appendFileSync(path.join(withWt.worktree.path, 'DESIGN.md'), '\nUpdated line.\n', 'utf8');

    const { tree } = await client.getFileTree(spawned.task.id);
    const designNode = tree.find((n) => n.name === 'DESIGN.md');
    assert.ok(designNode);
    assert.equal(designNode.gitStatus, 'M');

    const fileRes = await client.readFile(spawned.task.id, 'DESIGN.md');
    assert.equal(fileRes.isMarkdown, true);
    assert.ok(fileRes.content.includes('Updated line.'));
    assert.ok(fileRes.diff?.includes('+Updated line.'));

    // 4. Path traversal must be rejected with 403
    const badRes = await fetch(
      `${daemon.baseUrl}/api/tasks/${encodeURIComponent(spawned.task.id)}/file?path=../../etc/passwd`,
      { headers: { Authorization: `Bearer ${daemon.token}` } },
    );
    assert.equal(badRes.status, 403);

    // 5. Explicitly archive & remove Worktree
    const archived = await client.archiveWorktree(spawned.task.id);
    assert.equal(archived.worktree?.archived, true);
    assert.equal(fs.existsSync(withWt.worktree.path), false);
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M2: Cross-model consensus card, ChannelBridge snapshot, and per-role GitLab Bot vs personal PAT guard', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m2-'));
  const credsPath = path.join(tmpRoot, 'credentials.json');
  const recordedCalls: Array<{ method: string; url: string; token: string | undefined }> = [];

  // Local mock self-hosted GitLab REST API v4 server
  const mockGitLab = http.createServer((req, res) => {
    recordedCalls.push({
      method: req.method ?? '',
      url: req.url ?? '',
      token: req.headers['private-token'] as string | undefined,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'POST' && req.url?.endsWith('/merge_requests')) {
      res.end(JSON.stringify({ iid: 77, title: 'Draft: 报表导出', web_url: 'http://gitlab.local/mr/77' }));
    } else if (req.method === 'POST' && req.url?.endsWith('/notes')) {
      res.end(JSON.stringify({ id: 901 }));
    } else {
      res.end(JSON.stringify({ ok: true }));
    }
  });
  await new Promise<void>((resolve) => mockGitLab.listen(0, '127.0.0.1', () => resolve()));
  const glAddr = mockGitLab.address();
  const glPort = typeof glAddr === 'object' && glAddr ? glAddr.port : 0;
  const glBaseUrl = `http://127.0.0.1:${glPort}`;

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const daemon = await startDaemonServer({ host: '127.0.0.1', port: 0, store, credentialsPath: credsPath });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, wsUrl: daemon.wsUrl, token: daemon.token });

    // 1. Snapshot includes ChannelBridges
    const snap = await client.getSnapshot();
    assert.ok(snap.bridges.some((b) => b.kind === 'runtime' && b.status === 'connected'));
    assert.ok(snap.bridges.some((b) => b.kind === 'feishu' && b.status === 'unconfigured'));

    // 2. Save GitLab Bot tokens WITHOUT personal PAT first
    const cfg1 = await client.saveGitLabConfig({
      baseUrl: glBaseUrl,
      projectId: 'team/quest',
      roleBotTokens: {
        'role-agy-coder': 'glpat-coder-bot',
        'role-pi-reviewer': 'glpat-reviewer-bot',
      },
    });
    assert.equal(cfg1.hasPersonalPat, false);
    assert.equal(cfg1.roleBots.find((b) => b.roleId === 'role-agy-coder')?.configured, true);
    assert.equal(cfg1.roleBots.find((b) => b.roleId === 'role-pi-reviewer')?.configured, true);
    // Verify 0600 file permissions
    const mode = fs.statSync(credsPath).mode & 0o777;
    assert.equal(mode, 0o600);

    const task = await client.createTask({
      tags: ['开发'],
      title: '报表导出',
      description: '跨模型互审与 GitLab Bot 提交流程',
    });

    // 3. Cross-model consensus debate
    const consMsg = await client.startConsensus(task.id, {
      topic: '异步流式导出架构',
      roleIds: ['role-agy-coder', 'role-pi-reviewer'],
      maxRounds: 2,
    });
    assert.equal(consMsg.kind, 'consensus');
    assert.equal(consMsg.consensus?.status, 'reached');
    assert.equal(consMsg.consensus?.participants.length, 2);

    // 4. Coder Bot opens Draft MR
    const { workItem } = await client.openDraftMr(task.id, {
      roleId: 'role-agy-coder',
      sourceBranch: 'quest/77-export',
    });
    assert.equal(workItem.number, '!77');
    assert.equal(recordedCalls[0].token, 'glpat-coder-bot');

    // 5. Reviewer Bot posts review comment
    const { noteId } = await client.postReviewComment(task.id, {
      roleId: 'role-pi-reviewer',
      mrIid: '77',
      body: 'LGTM from Quest Reviewer Bot',
    });
    assert.equal(noteId, 901);
    assert.equal(recordedCalls[1].token, 'glpat-reviewer-bot');

    // 6. Approve & Merge MUST fail with 403 (retired personal PAT flow)
    await assert.rejects(
      () => client.approveAndMergeMr(task.id, { mrIid: '77' }),
      /403/,
    );

    // 7. Writing a non-empty personal PAT is rejected without echoing secret or partial writes
    const rejectedPat = 'synth_human_personal_retired';
    const rawBeforeReject = fs.readFileSync(credsPath, 'utf8');
    const rejectRes = await fetch(`${daemon.baseUrl}/api/providers/gitlab/config`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        baseUrl: 'http://127.0.0.1:9',
        projectId: 'should/not-write',
        personalPat: rejectedPat,
        roleBotTokens: { 'role-agy-coder': 'synth_partial_write_forbidden' },
      }),
    });
    assert.equal(rejectRes.status, 403);
    const rejectText = await rejectRes.text();
    assert.ok(!rejectText.includes(rejectedPat), 'error response must never echo personalPat');
    assert.equal(fs.readFileSync(credsPath, 'utf8'), rawBeforeReject, 'rejected write must not mutate disk');
    const cfgAfterReject = await client.getGitLabConfig();
    assert.equal(cfgAfterReject.baseUrl, glBaseUrl);
    assert.equal(cfgAfterReject.projectId, 'team/quest');
    assert.equal(cfgAfterReject.hasPersonalPat, false);

    // 8. Legacy clients sending empty/whitespace personalPat still succeed without breaking normal config
    const cfgBlankPat = await client.saveGitLabConfig({
      baseUrl: glBaseUrl,
      projectId: 'team/quest-updated',
      personalPat: '   ',
    });
    assert.equal(cfgBlankPat.projectId, 'team/quest-updated');
    assert.equal(cfgBlankPat.hasPersonalPat, false);

    await assert.rejects(() => client.approveAndMergeMr(task.id, { mrIid: '77' }), /403/);
    assert.equal(recordedCalls.length, 2);
    assert.notEqual(store.getTask(task.id)?.status, 'done');
  } finally {
    await daemon.close();
    store.close();
    await new Promise<void>((resolve) => mockGitLab.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Codex AgentSession lifecycle: interrupt, idle handle recovery, startup failure, and seq rollback snapshot', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  let startCount = 0;
  let shouldFailStart = false;
  let alive = true;
  let resumedThreadId: string | undefined;

  const fakeCodexRuntime: AgentRuntime = {
    kind: 'codex',
    async start(_task, _role, callbacks, threadId): Promise<LiveAgentHandle> {
      startCount += 1;
      resumedThreadId = threadId;
      if (shouldFailStart) {
        throw new Error('simulated codex startup failure');
      }
      alive = true;
      callbacks.onExternalSessionId(threadId ?? 'thread-sim-1');
      let resolveTurn: ((text: string) => void) | null = null;
      let turnText = '';
      let currentTurnId: string | null = null;
      return {
        isAlive: () => alive,
        async sendTurn(prompt: string): Promise<string> {
          turnText = '';
          currentTurnId = `turn-${startCount}`;
          callbacks.onStatus('working', 'Codex 执行中', currentTurnId);
          if (prompt.includes('long-task')) {
            turnText = 'partial-output';
            callbacks.onDelta(turnText);
            return await new Promise<string>((resolve) => {
              resolveTurn = resolve;
            });
          }
          turnText = `reply:${prompt}`;
          callbacks.onDelta(turnText);
          currentTurnId = null;
          callbacks.onStatus('idle');
          return turnText;
        },
        async steer(turnId: string, prompt: string): Promise<void> {
          if (turnId !== currentTurnId) throw new Error('回合已结束');
          turnText += ` + ${prompt}`;
          callbacks.onDelta(` + ${prompt}`);
        },
        async interrupt(turnId: string): Promise<void> {
          if (turnId !== currentTurnId || !resolveTurn) throw new Error('回合已结束');
          const finish = resolveTurn;
          resolveTurn = null;
          currentTurnId = null;
          callbacks.onStatus('idle', '已中断');
          finish(`${turnText}\n\n[已中断]`);
        },
        stop(): void {
          alive = false;
        },
      };
    },
  };

  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: { codex: fakeCodexRuntime },
  });

  try {
    const client = new QuestClient({
      baseUrl: daemon.baseUrl,
      wsUrl: daemon.wsUrl,
      token: daemon.token,
      WebSocketImpl: WebSocket as unknown as typeof globalThis.WebSocket,
    });

    const taskA = await client.createTask({
      title: 'Codex Task A',
      description: 'Verify Codex lifecycle',
      roleId: 'role-codex',
    });
    const taskB = await client.createTask({
      title: 'Codex Task B',
      description: 'Isolation check',
      roleId: 'role-pi-reviewer',
    });

    // 1. Start long turn, steer in flight, interrupt, and continue
    await client.sendMessage(taskA.id, { content: 'long-task', targetRoleId: 'role-codex' });
    await new Promise((r) => setTimeout(r, 40));
    const runningSession = store.getTaskSessions(taskA.id).find((s) => s.roleId === 'role-codex');
    assert.ok(runningSession?.activeTurnId);

    await client.sendMessage(taskA.id, {
      content: 'steer-note',
      targetRoleId: 'role-codex',
      steerTurnId: runningSession.activeTurnId,
    });
    const interruptRes = await client.interrupt(taskA.id, 'role-codex', runningSession.activeTurnId);
    assert.equal(interruptRes.accepted, true);
    await new Promise((r) => setTimeout(r, 40));

    const msgsAfterInterrupt = store.getTaskMessages(taskA.id);
    assert.ok(msgsAfterInterrupt.some((m) => m.kind === 'agent' && m.content.includes('partial-output + steer-note') && m.content.includes('[已中断]')));
    assert.equal(store.getTaskMessages(taskB.id).length, 0);

    // 2. Simulate idle process crash -> next turn seamlessly restarts and resumes threadId
    alive = false;
    await client.sendMessage(taskA.id, { content: 'after-crash', targetRoleId: 'role-codex' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(startCount, 2);
    assert.equal(resumedThreadId, 'thread-sim-1');
    assert.ok(store.getTaskMessages(taskA.id).some((m) => m.kind === 'agent' && m.content === 'reply:after-crash'));

    // 3. Startup failure sets session status to error, clears activeTurnId, and appends system message
    alive = false;
    shouldFailStart = true;
    await client.sendMessage(taskA.id, { content: 'will-fail', targetRoleId: 'role-codex' });
    await new Promise((r) => setTimeout(r, 40));
    const failedSession = store.getTaskSessions(taskA.id).find((s) => s.roleId === 'role-codex');
    assert.equal(failedSession?.status, 'error');
    assert.equal(failedSession?.activeTurnId, undefined);
    assert.match(failedSession?.recoveryError ?? '', /SESSION_RESUME_FAILED/);
    assert.ok(store.getTaskMessages(taskA.id).some((m) => m.kind === 'system' && m.content.includes('SESSION_RESUME_FAILED')));

    // 4. Reconnect with afterSeq > currentSeq must return a full snapshot
    const futureSeq = store.getCurrentSeq() + 500;
    const ws = new WebSocket(`${daemon.wsUrl}?token=${daemon.token}&afterSeq=${futureSeq}`);
    const firstEvent = await new Promise<QuestEvent>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for snapshot')), 3000);
      ws.on('message', (data) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(data)) as QuestEvent);
      });
    });
    ws.close();
    assert.equal(firstEvent.type, 'snapshot');
  } finally {
    await daemon.close();
    store.close();
  }
});

test('Role model catalog, task creation with model/effort, and live session-config switching', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  let listCalls = 0;
  const seenConfigs: Array<{ phase: string; model?: string; reasoningEffort?: string }> = [];

  const fakeCodexRuntime: AgentRuntime = {
    kind: 'codex',
    async listModels() {
      listCalls += 1;
      return [
        {
          id: 'gpt-6.3-astra',
          displayName: 'GPT-6.3-Astra',
          isDefault: true,
          defaultReasoningEffort: 'low',
          supportedReasoningEfforts: [
            { id: 'low', label: 'Low' },
            { id: 'high', label: 'High' },
          ],
        },
        {
          id: 'gpt-6.2-sol',
          displayName: 'GPT-6.2-Sol',
          isDefault: false,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [{ id: 'medium', label: 'Medium' }],
        },
      ];
    },
    async start(_task, _role, callbacks, _threadId, modelConfig): Promise<LiveAgentHandle> {
      let current = { ...modelConfig };
      seenConfigs.push({ phase: 'start', ...current });
      return {
        isAlive: () => true,
        async setModelConfig(next) {
          current = { ...next };
          seenConfigs.push({ phase: 'set', ...current });
        },
        async sendTurn(prompt: string) {
          callbacks.onStatus('working', 'running', 't1');
          const out = `${prompt} [${current.model ?? 'default'}/${current.reasoningEffort ?? 'default'}]`;
          callbacks.onDelta(out);
          callbacks.onStatus('idle');
          return out;
        },
        stop() {},
      };
    },
  };

  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: { codex: fakeCodexRuntime },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, wsUrl: daemon.wsUrl, token: daemon.token });

    // 1. Model catalog is cached unless refresh=true
    const cat1 = await client.getRoleModels('role-codex');
    const cat2 = await client.getRoleModels('role-codex');
    assert.equal(cat1.models.length, 2);
    assert.equal(cat1.defaultModelId, 'gpt-6.3-astra');
    assert.equal(listCalls, 1);
    assert.equal(cat2.models.length, 2);
    await client.getRoleModels('role-codex', true);
    assert.equal(listCalls, 2);

    // 2. Create Task A with explicit model + reasoningEffort, Task B with default
    const taskA = await client.createTask({
      title: 'Model Task A',
      description: 'Test model selection',
      roleId: 'role-codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
    });
    const taskB = await client.createTask({
      title: 'Model Task B',
      description: 'Default config task',
      roleId: 'role-codex',
    });

    await client.sendMessage(taskA.id, { content: 'turn1', targetRoleId: 'role-codex' });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      store.getTaskMessages(taskA.id).some(
        (m) => m.kind === 'agent' && m.content.includes('turn1') && m.content.endsWith('[gpt-6.3-astra/high]'),
      ),
    );

    // 3. Switch model & reasoningEffort in Task A live via PATCH session-config
    const updatedSession = await client.updateSessionConfig(taskA.id, {
      roleId: 'role-codex',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'medium',
    });
    assert.equal(updatedSession.model, 'gpt-6.2-sol');
    assert.equal(updatedSession.reasoningEffort, 'medium');

    // Task B must remain untouched
    const sessB = store.getTaskSessions(taskB.id).find((s) => s.roleId === 'role-codex');
    assert.equal(sessB?.model, undefined);
    assert.equal(sessB?.reasoningEffort, undefined);

    await client.sendMessage(taskA.id, { content: 'turn2', targetRoleId: 'role-codex' });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      store.getTaskMessages(taskA.id).some((m) => m.kind === 'agent' && m.content === 'turn2 [gpt-6.2-sol/medium]'),
    );
    assert.ok(seenConfigs.some((c) => c.phase === 'set' && c.model === 'gpt-6.2-sol' && c.reasoningEffort === 'medium'));

    // 4. Persisted session config must survive turn2's onStatus updates and apply to turn3
    const persistedAfterTurn2 = store.getTaskSessions(taskA.id).find((s) => s.roleId === 'role-codex');
    assert.equal(persistedAfterTurn2?.model, 'gpt-6.2-sol');
    assert.equal(persistedAfterTurn2?.reasoningEffort, 'medium');

    await client.sendMessage(taskA.id, { content: 'turn3', targetRoleId: 'role-codex' });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      store.getTaskMessages(taskA.id).some((m) => m.kind === 'agent' && m.content === 'turn3 [gpt-6.2-sol/medium]'),
    );
    const snap = await client.getSnapshot();
    const snapSessA = snap.sessions.find((s) => s.taskId === taskA.id && s.roleId === 'role-codex');
    const snapSessB = snap.sessions.find((s) => s.taskId === taskB.id && s.roleId === 'role-codex');
    assert.equal(snapSessA?.model, 'gpt-6.2-sol');
    assert.equal(snapSessA?.reasoningEffort, 'medium');
    assert.equal(snapSessB?.model, undefined);
    assert.equal(snapSessB?.reasoningEffort, undefined);
  } finally {
    await daemon.close();
    store.close();
  }
});

test('One-shot user_version migrations normalize b2b04ba/77a8f60/c41632f defaults while protecting custom configs and higher versions', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-store-upgrade-'));
  const readUserVersion = (dbPath: string): number => {
    const db = new DatabaseSync(dbPath);
    try {
      return Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    } finally {
      db.close();
    }
  };

  try {
    // 1. Fresh DB starts at user_version = 1 and preserves subsequent custom edits even if matching legacy defaults
    const freshPath = path.join(tmpRoot, 'fresh.sqlite');
    const freshStore = new QuestStore({ dbPath: freshPath, seedDemo: true });
    const freshAgy = freshStore.getRole('role-agy-coder');
    const freshPi = freshStore.getRole('role-pi-reviewer');
    assert.equal(freshAgy?.name, 'Antigravity');
    assert.equal(freshAgy?.modelVendor, 'Google');
    assert.equal(freshAgy?.providerBot?.gitName, 'Quest Coder');
    assert.equal(freshAgy?.providerBot?.displayName, 'Quest Coder');
    assert.equal(freshPi?.name, 'Pi');
    assert.equal(freshPi?.modelVendor, 'Pi');
    assert.equal(freshPi?.providerBot?.gitName, 'Quest Reviewer');
    assert.equal(freshPi?.providerBot?.displayName, 'Quest Reviewer');

    const freshT102 = freshStore.getTask('task-102');
    assert.ok(freshT102?.steps.some((s) => s.title.includes('Antigravity')));
    assert.ok(freshT102?.steps.some((s) => s.title.includes('Pi')));
    assert.ok(!freshT102?.steps.some((s) => s.title.includes('Quest Coder') || s.title.includes('Quest Reviewer')));
    const freshConsensus = freshStore.getTaskMessages('task-102').find((m) => m.kind === 'consensus')?.consensus;
    assert.deepEqual(
      freshConsensus?.participants.map((p) => ({ name: p.roleName, vendor: p.modelVendor })),
      [
        { name: 'Antigravity', vendor: 'Google' },
        { name: 'Pi', vendor: 'Pi' },
      ],
    );
    freshStore.close();
    assert.equal(readUserVersion(freshPath), 2);

    // Customize fresh DB with mixed & same-as-legacy names, reopen twice -> must stay untouched
    const rawFresh = new DatabaseSync(freshPath);
    const customFreshAgy = JSON.parse((rawFresh.prepare('SELECT json FROM roles WHERE id = ?').get('role-agy-coder') as { json: string }).json);
    customFreshAgy.name = 'Internal AI';
    customFreshAgy.modelVendor = 'Antigravity';
    customFreshAgy.providerBot.displayName = 'Custom';
    customFreshAgy.providerBot.gitName = 'Antigravity';
    rawFresh.prepare('UPDATE roles SET json = ? WHERE id = ?').run(JSON.stringify(customFreshAgy), 'role-agy-coder');
    rawFresh.close();

    for (let i = 0; i < 2; i += 1) {
      const reopened = new QuestStore({ dbPath: freshPath, seedDemo: true });
      const kept = reopened.getRole('role-agy-coder');
      assert.equal(kept?.name, 'Internal AI');
      assert.equal(kept?.modelVendor, 'Antigravity');
      assert.equal(kept?.providerBot?.displayName, 'Custom');
      assert.equal(kept?.providerBot?.gitName, 'Antigravity');
      reopened.close();
    }

    // 2. b2b04ba unversioned DB (user_version = 0): migrates defaults once, preserves history, new consensus uses Google/Pi
    const legacyB2Path = path.join(tmpRoot, 'legacy-b2b04ba.sqlite');
    new QuestStore({ dbPath: legacyB2Path, seedDemo: true }).close();
    const rawB2 = new DatabaseSync(legacyB2Path);
    rawB2.exec('PRAGMA user_version = 0;');
    const b2Agy = JSON.parse((rawB2.prepare('SELECT json FROM roles WHERE id = ?').get('role-agy-coder') as { json: string }).json);
    b2Agy.name = 'Quest Coder (agy)';
    b2Agy.modelVendor = 'Antigravity';
    rawB2.prepare('UPDATE roles SET json = ? WHERE id = ?').run(JSON.stringify(b2Agy), 'role-agy-coder');
    const b2Pi = JSON.parse((rawB2.prepare('SELECT json FROM roles WHERE id = ?').get('role-pi-reviewer') as { json: string }).json);
    b2Pi.name = 'Quest Reviewer (pi)';
    b2Pi.modelVendor = 'Pi (Multi-Model)';
    rawB2.prepare('UPDATE roles SET json = ? WHERE id = ?').run(JSON.stringify(b2Pi), 'role-pi-reviewer');
    const b2T102 = JSON.parse((rawB2.prepare('SELECT json FROM tasks WHERE id = ?').get('task-102') as { json: string }).json);
    b2T102.participants = [
      { type: 'human', id: 'human-a', name: '你 (验收)' },
      { type: 'agent_role', id: 'role-agy-coder', name: 'Quest Coder', badge: 'agy · acp' },
    ];
    rawB2.prepare('UPDATE tasks SET json = ? WHERE id = ?').run(JSON.stringify(b2T102), 'task-102');
    const b2HistCons = JSON.parse((rawB2.prepare('SELECT json FROM messages WHERE id = ?').get('msg-102-1') as { json: string }).json);
    b2HistCons.consensus.participants[0].modelVendor = 'Antigravity';
    b2HistCons.consensus.participants[1].modelVendor = 'Pi (Multi-Model)';
    rawB2.prepare('UPDATE messages SET json = ? WHERE id = ?').run(JSON.stringify(b2HistCons), 'msg-102-1');
    rawB2.close();

    const upgradedB2 = new QuestStore({ dbPath: legacyB2Path, seedDemo: true });
    assert.equal(upgradedB2.getRole('role-agy-coder')?.name, 'Antigravity');
    assert.equal(upgradedB2.getRole('role-agy-coder')?.modelVendor, 'Google');
    assert.equal(upgradedB2.getRole('role-agy-coder')?.providerBot?.gitName, 'Quest Coder');
    assert.equal(upgradedB2.getRole('role-pi-reviewer')?.name, 'Pi');
    assert.equal(upgradedB2.getRole('role-pi-reviewer')?.modelVendor, 'Pi');
    assert.equal(upgradedB2.getRole('role-pi-reviewer')?.providerBot?.gitName, 'Quest Reviewer');
    assert.equal(upgradedB2.getTask('task-102')?.participants[1]?.name, 'Quest Coder');
    assert.equal(upgradedB2.getMessage('msg-102-1')?.consensus?.participants[0]?.modelVendor, 'Antigravity');

    const daemon = await startDaemonServer({ host: '127.0.0.1', port: 0, store: upgradedB2 });
    try {
      const client = new QuestClient({ baseUrl: daemon.baseUrl, wsUrl: daemon.wsUrl, token: daemon.token });
      const newCons = await client.startConsensus('task-102', {
        topic: '升级后新互审主题',
        roleIds: ['role-agy-coder', 'role-pi-reviewer'],
        maxRounds: 1,
      });
      assert.deepEqual(
        newCons.consensus?.participants.map((p) => ({ name: p.roleName, vendor: p.modelVendor })),
        [
          { name: 'Antigravity', vendor: 'Google' },
          { name: 'Pi', vendor: 'Pi' },
        ],
      );
      assert.ok(newCons.consensus?.rounds.every((r) => r.modelVendor === 'Google' || r.modelVendor === 'Pi'));
    } finally {
      await daemon.close();
      upgradedB2.close();
    }
    assert.equal(readUserVersion(legacyB2Path), 2);

    // After migration to v1, user changes gitName to 'Antigravity' and name to 'Quest Coder (agy)' -> preserved across restarts
    const rawPostMig = new DatabaseSync(legacyB2Path);
    const postAgy = JSON.parse((rawPostMig.prepare('SELECT json FROM roles WHERE id = ?').get('role-agy-coder') as { json: string }).json);
    postAgy.name = 'Quest Coder (agy)';
    postAgy.providerBot.gitName = 'Antigravity';
    rawPostMig.prepare('UPDATE roles SET json = ? WHERE id = ?').run(JSON.stringify(postAgy), 'role-agy-coder');
    rawPostMig.close();

    for (let i = 0; i < 2; i += 1) {
      const reopened = new QuestStore({ dbPath: legacyB2Path, seedDemo: true });
      assert.equal(reopened.getRole('role-agy-coder')?.name, 'Quest Coder (agy)');
      assert.equal(reopened.getRole('role-agy-coder')?.providerBot?.gitName, 'Antigravity');
      reopened.close();
    }

    // 3. 77a8f60 unversioned DB (user_version = 0): restores full built-in providerBot defaults to Quest Coder / Quest Reviewer
    const legacy77Path = path.join(tmpRoot, 'legacy-77a8f60.sqlite');
    new QuestStore({ dbPath: legacy77Path, seedDemo: false }).close();
    const raw77 = new DatabaseSync(legacy77Path);
    raw77.exec('PRAGMA user_version = 0;');
    for (const [id, uiName] of [
      ['role-agy-coder', 'Antigravity'],
      ['role-pi-reviewer', 'Pi'],
    ] as const) {
      const row = JSON.parse((raw77.prepare('SELECT json FROM roles WHERE id = ?').get(id) as { json: string }).json);
      row.providerBot.displayName = uiName;
      row.providerBot.gitName = uiName;
      raw77.prepare('UPDATE roles SET json = ? WHERE id = ?').run(JSON.stringify(row), id);
    }
    raw77.close();

    const upgraded77 = new QuestStore({ dbPath: legacy77Path, seedDemo: false });
    assert.equal(upgraded77.getRole('role-agy-coder')?.name, 'Antigravity');
    assert.equal(upgraded77.getRole('role-agy-coder')?.providerBot?.displayName, 'Quest Coder');
    assert.equal(upgraded77.getRole('role-agy-coder')?.providerBot?.gitName, 'Quest Coder');
    assert.equal(upgraded77.getRole('role-pi-reviewer')?.name, 'Pi');
    assert.equal(upgraded77.getRole('role-pi-reviewer')?.providerBot?.displayName, 'Quest Reviewer');
    assert.equal(upgraded77.getRole('role-pi-reviewer')?.providerBot?.gitName, 'Quest Reviewer');
    upgraded77.close();
    assert.equal(readUserVersion(legacy77Path), 2);

    // 4. c41632f unversioned DB (user_version = 0, already has Antigravity/Pi names & Quest Coder/Reviewer bots, but legacy vendors)
    const legacyC4Path = path.join(tmpRoot, 'legacy-c41632f.sqlite');
    new QuestStore({ dbPath: legacyC4Path, seedDemo: false }).close();
    const rawC4 = new DatabaseSync(legacyC4Path);
    rawC4.exec('PRAGMA user_version = 0;');
    const c4Agy = JSON.parse((rawC4.prepare('SELECT json FROM roles WHERE id = ?').get('role-agy-coder') as { json: string }).json);
    c4Agy.modelVendor = 'Antigravity';
    rawC4.prepare('UPDATE roles SET json = ? WHERE id = ?').run(JSON.stringify(c4Agy), 'role-agy-coder');
    const c4Pi = JSON.parse((rawC4.prepare('SELECT json FROM roles WHERE id = ?').get('role-pi-reviewer') as { json: string }).json);
    c4Pi.modelVendor = 'Pi (Multi-Model)';
    rawC4.prepare('UPDATE roles SET json = ? WHERE id = ?').run(JSON.stringify(c4Pi), 'role-pi-reviewer');
    rawC4.close();

    const upgradedC4 = new QuestStore({ dbPath: legacyC4Path, seedDemo: false });
    assert.equal(upgradedC4.getRole('role-agy-coder')?.modelVendor, 'Google');
    assert.equal(upgradedC4.getRole('role-pi-reviewer')?.modelVendor, 'Pi');
    upgradedC4.close();
    assert.equal(readUserVersion(legacyC4Path), 2);

    // 5. Unversioned (user_version = 0) mixed custom identity is preserved on first upgrade
    const mixedLegacyPath = path.join(tmpRoot, 'mixed-unversioned.sqlite');
    new QuestStore({ dbPath: mixedLegacyPath, seedDemo: false }).close();
    const rawMixed = new DatabaseSync(mixedLegacyPath);
    rawMixed.exec('PRAGMA user_version = 0;');
    const mixedAgy = JSON.parse((rawMixed.prepare('SELECT json FROM roles WHERE id = ?').get('role-agy-coder') as { json: string }).json);
    mixedAgy.name = 'Internal AI';
    mixedAgy.modelVendor = 'Internal Gateway';
    mixedAgy.providerBot.displayName = 'Custom';
    mixedAgy.providerBot.gitName = 'Antigravity';
    rawMixed.prepare('UPDATE roles SET json = ? WHERE id = ?').run(JSON.stringify(mixedAgy), 'role-agy-coder');
    rawMixed.close();

    const upgradedMixed = new QuestStore({ dbPath: mixedLegacyPath, seedDemo: false });
    const keptMixed = upgradedMixed.getRole('role-agy-coder');
    assert.equal(keptMixed?.name, 'Internal AI');
    assert.equal(keptMixed?.modelVendor, 'Internal Gateway');
    assert.equal(keptMixed?.providerBot?.displayName, 'Custom');
    assert.equal(keptMixed?.providerBot?.gitName, 'Antigravity');
    upgradedMixed.close();
    assert.equal(readUserVersion(mixedLegacyPath), 2);

    // 6. Higher user_version is never downgraded and skips older migrations
    const futurePath = path.join(tmpRoot, 'future-v99.sqlite');
    new QuestStore({ dbPath: futurePath, seedDemo: false }).close();
    const rawFuture = new DatabaseSync(futurePath);
    rawFuture.exec('PRAGMA user_version = 99;');
    const futureAgy = JSON.parse((rawFuture.prepare('SELECT json FROM roles WHERE id = ?').get('role-agy-coder') as { json: string }).json);
    futureAgy.name = 'Quest Coder (agy)';
    rawFuture.prepare('UPDATE roles SET json = ? WHERE id = ?').run(JSON.stringify(futureAgy), 'role-agy-coder');
    rawFuture.close();

    const openedFuture = new QuestStore({ dbPath: futurePath, seedDemo: false });
    assert.equal(openedFuture.getRole('role-agy-coder')?.name, 'Quest Coder (agy)');
    openedFuture.close();
    assert.equal(readUserVersion(futurePath), 99);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Model discovery distinguishes unsupported, empty without poisoning cache, ACP error with stderr, and task isolation', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-model-discovery-'));
  const fakeAcpScript = path.join(tmpRoot, 'fake-acp.mjs');
  const stateFile = path.join(tmpRoot, 'acp-mode.txt');
  fs.writeFileSync(stateFile, 'empty');
  fs.writeFileSync(
    fakeAcpScript,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const mode = fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8').trim();
if (mode === 'crash') {
  process.stderr.write('SECRET_TOKEN_LEAK_GUARD_9999 internal path /private/creds\\n');
  process.exit(2);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
    return;
  }
  if (msg.method === 'session/new') {
    if (mode === 'empty') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-empty', configOptions: [], models: { availableModels: [] } } }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 's-ok',
        models: {
          currentModelId: 'model-a-high',
          availableModels: [
            { modelId: 'model-a-low', name: 'Model A (Low)' },
            { modelId: 'model-a-high', name: 'Model A (High)' },
            { modelId: 'model-b', name: 'Model B' },
          ],
        },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'model-a',
            options: [
              { value: 'model-a', name: 'Model A' },
              { value: 'model-b', name: 'Model B' },
            ],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    }) + '\\n');
  }
});
`,
  );

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  store.upsertRole({
    id: 'role-acp-test',
    name: 'Fake ACP',
    runtimeKind: 'acp',
    command: process.execPath,
    args: [fakeAcpScript],
  });
  store.upsertRole({
    id: 'role-acp-missing',
    name: 'Missing ACP',
    runtimeKind: 'acp',
    command: path.join(tmpRoot, 'nonexistent-acp-bin'),
    args: [],
  });

  const daemon = await startDaemonServer({ host: '127.0.0.1', port: 0, store });
  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    // 1. Unsupported runtime (pi-rpc) reports supported: false
    const piCatalog = await client.getRoleModels('role-pi-reviewer');
    assert.equal(piCatalog.supported, false);
    assert.deepEqual(piCatalog.models, []);

    // 2. Empty result from supported ACP runtime reports supported: true, models: []
    const emptyCatalog = await client.getRoleModels('role-acp-test');
    assert.equal(emptyCatalog.supported, true);
    assert.deepEqual(emptyCatalog.models, []);

    // 3. Empty result is NOT cached for 5 minutes: once models become available, next call loads them without refresh=1
    fs.writeFileSync(stateFile, 'ok');
    const loadedCatalog = await client.getRoleModels('role-acp-test');
    assert.equal(loadedCatalog.supported, true);
    assert.equal(loadedCatalog.models.length, 2);
    assert.equal(loadedCatalog.defaultModelId, 'model-a');
    assert.deepEqual(
      loadedCatalog.models[0].supportedReasoningEfforts?.map((e) => e.id),
      ['low', 'high'],
    );
    assert.deepEqual(loadedCatalog.models[1].supportedReasoningEfforts, []);

    // 4. Crash surfaces safe reason code WITHOUT leaking raw stderr, and missing binary returns 500 without crashing daemon
    fs.writeFileSync(stateFile, 'crash');
    await assert.rejects(
      () => client.getRoleModels('role-acp-test', true),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /ACP_PROCESS_EXITED/);
        assert.doesNotMatch(msg, /SECRET_TOKEN_LEAK_GUARD_9999/);
        assert.doesNotMatch(msg, /\/private\/creds/);
        return true;
      },
    );
    await assert.rejects(
      () => client.getRoleModels('role-acp-missing'),
      /ACP_BINARY_NOT_FOUND/,
    );

    // 5. Task A vs Task B session model/effort isolation
    const taskA = await client.createTask({
      title: 'Model Iso A',
      description: 'A',
      roleId: 'role-acp-test',
      model: 'model-a',
      reasoningEffort: 'low',
    });
    const taskB = await client.createTask({
      title: 'Model Iso B',
      description: 'B',
      roleId: 'role-acp-test',
      model: 'model-b',
    });
    await client.updateSessionConfig(taskA.id, {
      roleId: 'role-acp-test',
      model: 'model-a',
      reasoningEffort: 'high',
    });
    const snap = await client.getSnapshot();
    const sessA = snap.sessions.find((s) => s.taskId === taskA.id && s.roleId === 'role-acp-test');
    const sessB = snap.sessions.find((s) => s.taskId === taskB.id && s.roleId === 'role-acp-test');
    assert.equal(sessA?.model, 'model-a');
    assert.equal(sessA?.reasoningEffort, 'high');
    assert.equal(sessB?.model, 'model-b');
    assert.equal(sessB?.reasoningEffort, undefined);
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ACP RPC timeout rejects caller and allows retry without killing long-running session/prompt', async () => {
  const rpcTimeoutMs = 1200;
  const slowPromptDelayMs = rpcTimeoutMs + 300;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-acp-timeout-'));
  const script = path.join(tmpRoot, 'acp-timeout.mjs');
  const modeFile = path.join(tmpRoot, 'mode.txt');
  fs.writeFileSync(modeFile, 'hang');
  fs.writeFileSync(
    script,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
if (mode === 'hang') {
  process.stdin.resume();
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
    } else if (msg.method === 'session/new') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: 'sess-slow-prompt',
          models: { availableModels: [{ modelId: 'm1', name: 'Model 1' }], currentModelId: 'm1' },
        },
      }) + '\\n');
    } else if (msg.method === 'session/prompt') {
      // Respond AFTER rpcTimeoutMs to verify long-running turns are not killed
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'long turn ok' } } },
        }) + '\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
      }, ${slowPromptDelayMs});
    }
  });
}
`,
  );

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  store.upsertRole({
    id: 'role-acp-timeout',
    name: 'Timeout ACP',
    runtimeKind: 'acp',
    command: process.execPath,
    args: [script],
  });
  const acpRuntime = new AcpAgentRuntime({ rpcTimeoutMs });
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: { acp: acpRuntime },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    // 1. Hanging ACP rejects promptly with ACP_TIMEOUT instead of hanging forever
    const t0 = Date.now();
    await assert.rejects(
      () => client.getRoleModels('role-acp-timeout'),
      /ACP_TIMEOUT/,
    );
    assert.ok(Date.now() - t0 < rpcTimeoutMs * 4, 'timeout should reject within bounded window');

    // 2. Subsequent normal request retries cleanly (in-flight cleared) and succeeds
    fs.writeFileSync(modeFile, 'ok');
    const catalog = await client.getRoleModels('role-acp-timeout');
    assert.equal(catalog.supported, true);
    assert.equal(catalog.models.length, 1);
    assert.equal(catalog.models[0].id, 'm1');

    // 3. Long-running session/prompt (> rpcTimeoutMs) completes without being killed
    const task = await client.createTask({
      title: 'Long Prompt Task',
      description: 'Verify no false timeout on prompt',
      roleId: 'role-acp-timeout',
    });
    const handle = await acpRuntime.start(task, store.getRole('role-acp-timeout')!, {
      onStatus: () => {},
      onDelta: () => {},
      onProcess: () => {},
      onApprovalRequest: async () => false,
      onExternalSessionId: () => {},
    });
    try {
      const reply = await handle.sendTurn('slow prompt');
      assert.equal(reply, 'long turn ok');
    } finally {
      handle.stop();
    }
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Concurrent refresh=1 model discovery ignores late stale non-empty and empty responses', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  const resolvers: Array<(models: Array<{ id: string; displayName: string; isDefault?: boolean }>) => void> = [];
  const resolvedFlags: boolean[] = [];
  const resolveAt = (
    idx: number,
    models: Array<{ id: string; displayName: string; isDefault?: boolean }>,
  ) => {
    if (resolvedFlags[idx]) return;
    resolvedFlags[idx] = true;
    resolvers[idx]?.(models);
  };
  const waitForResolvers = async (expectedCount: number, timeoutMs = 2000) => {
    const start = Date.now();
    while (resolvers.length < expectedCount) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for ${expectedCount} listModels calls (got ${resolvers.length})`);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const withTimeout = <T>(promise: Promise<T>, label: string, timeoutMs = 3000): Promise<T> =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs).unref(),
      ),
    ]);

  const controlledRuntime = {
    kind: 'acp' as const,
    async start() {
      throw new Error('not used');
    },
    listModels() {
      return new Promise<Array<{ id: string; displayName: string; isDefault?: boolean }>>((resolve) => {
        resolvers.push(resolve);
        resolvedFlags.push(false);
      });
    },
  };
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: { acp: controlledRuntime },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    // Case A: late non-empty Old response arrives after newer New response.
    // Ensure req1 enters listModels first so resolvers[0] deterministically maps to req1 and resolvers[1] to req2.
    const req1 = client.getRoleModels('role-agy-coder', true);
    await waitForResolvers(1);
    const req2 = client.getRoleModels('role-agy-coder', true);
    await waitForResolvers(2);
    assert.equal(resolvers.length, 2);

    // Resolve second (newer) request first with New while req1 is still in flight
    resolveAt(1, [{ id: 'model-new', displayName: 'New Model', isDefault: true }]);
    const res2 = await withTimeout(req2, 'req2');
    assert.equal(res2.models[0].id, 'model-new');

    // Resolve first (older) request later with Old
    resolveAt(0, [{ id: 'model-old', displayName: 'Old Model', isDefault: true }]);
    await withTimeout(req1, 'req1');

    // Normal cached API call must still return New, not Old
    const cachedAfterNonEmpty = await withTimeout(client.getRoleModels('role-agy-coder'), 'cachedAfterNonEmpty');
    assert.equal(cachedAfterNonEmpty.models.length, 1);
    assert.equal(cachedAfterNonEmpty.models[0].id, 'model-new');
    assert.equal(resolvers.length, 2, 'should have served from cache');

    // Case B: late empty [] response arrives after newer Fresh response
    const req3 = client.getRoleModels('role-agy-coder', true);
    await waitForResolvers(3);
    const req4 = client.getRoleModels('role-agy-coder', true);
    await waitForResolvers(4);
    assert.equal(resolvers.length, 4);

    resolveAt(3, [{ id: 'model-fresh', displayName: 'Fresh Model', isDefault: true }]);
    await withTimeout(req4, 'req4');
    // Older request resolves late with empty []
    resolveAt(2, []);
    await withTimeout(req3, 'req3');

    // Normal cached API call must still return Fresh (cache not deleted by stale empty response)
    const cachedAfterEmpty = await withTimeout(client.getRoleModels('role-agy-coder'), 'cachedAfterEmpty');
    assert.equal(cachedAfterEmpty.models.length, 1);
    assert.equal(cachedAfterEmpty.models[0].id, 'model-fresh');
    assert.equal(resolvers.length, 4, 'should still have served from cache');
  } finally {
    // Unblock any pending listModels promises so daemon.close() never hangs on assertion failure
    for (let i = 0; i < resolvers.length; i++) {
      resolveAt(i, []);
    }
    await daemon.close();
    store.close();
  }
});

test('Model discovery sanitizes structured JSON-RPC errors from ACP and Codex without leaking private markers', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-rpc-redact-'));
  const fakeAcp = path.join(tmpRoot, 'acp-rpc-err.mjs');
  const fakeCodex = path.join(tmpRoot, 'codex-rpc-err.mjs');

  fs.writeFileSync(
    fakeAcp,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32603, message: 'login TEST_PRIVATE_MARKER_ACP' },
    }) + '\\n');
  }
});
`,
  );

  fs.writeFileSync(
    fakeCodex,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'model/list') {
    process.stdout.write(JSON.stringify({
      id: msg.id,
      error: { message: 'ACP_TIMEOUT: TEST_PRIVATE_MARKER_CODEX' },
    }) + '\\n');
  }
});
`,
  );

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  store.upsertRole({
    id: 'role-acp-rpc-err',
    name: 'ACP RPC Err',
    runtimeKind: 'acp',
    command: process.execPath,
    args: [fakeAcp],
  });
  store.upsertRole({
    id: 'role-codex-rpc-err',
    name: 'Codex RPC Err',
    runtimeKind: 'codex',
    command: process.execPath,
    args: [fakeCodex],
  });

  const daemon = await startDaemonServer({ host: '127.0.0.1', port: 0, store });
  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    await assert.rejects(
      () => client.getRoleModels('role-acp-rpc-err'),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /MODEL_DISCOVERY_AUTH_REQUIRED/);
        assert.doesNotMatch(msg, /TEST_PRIVATE_MARKER_ACP/);
        return true;
      },
    );

    await assert.rejects(
      () => client.getRoleModels('role-codex-rpc-err'),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /ACP_TIMEOUT|MODEL_DISCOVERY_FAILED/);
        assert.doesNotMatch(msg, /TEST_PRIVATE_MARKER_CODEX/);
        return true;
      },
    );
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M3.1: AgentGroup presets, multi-member task isolation, BaseAgent uniqueness, and native resume failure reopen decision', async () => {
  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  store.upsertRole({
    id: 'role-pi-alt',
    name: 'Pi Alt',
    runtimeKind: 'pi-rpc',
    command: 'pi',
    args: ['--mode', 'rpc'],
  });

  const failResumeFor = new Set<string>(['ext-broken-thread']);
  let startCounter = 0;
  const fakeCodexRuntime = {
    kind: 'codex' as const,
    async start(
      _task: unknown,
      _role: unknown,
      cb: {
        onStatus: (s: 'idle' | 'working' | 'blocked' | 'done' | 'error', d?: string) => void;
        onDelta: (t: string) => void;
        onExternalSessionId: (id: string) => void;
      },
      threadId?: string,
    ) {
      if (threadId && failResumeFor.has(threadId)) {
        throw new Error('thread not found on server');
      }
      startCounter += 1;
      const extId = threadId ?? `ext-fresh-${startCounter}`;
      cb.onExternalSessionId(extId);
      cb.onStatus('idle', 'ready');
      return {
        isAlive: () => true,
        async sendTurn(prompt: string) {
          cb.onStatus('working', 'running');
          cb.onDelta(`[${extId}] `);
          cb.onStatus('idle');
          return `[${extId}] echo:${prompt}`;
        },
        stop() {},
      };
    },
  };

  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: { codex: fakeCodexRuntime },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    // 1. Default preset exists; create custom AgentGroup preset
    const initialGroups = await client.listAgentGroups();
    assert.ok(initialGroups.length >= 1);

    // Reject duplicate BaseAgent in AgentGroup
    await assert.rejects(
      () =>
        client.createAgentGroup({
          name: 'Invalid Duplicate',
          members: [
            { roleId: 'role-pi-reviewer', responsibility: '开发' },
            { roleId: 'role-pi-alt', responsibility: '审查' },
          ],
        }),
      /duplicate_base_agent/,
    );

    const group = await client.createAgentGroup({
      name: '核心双人组',
      description: 'Codex 开发 + Pi 审查',
      members: [
        { roleId: 'role-codex', model: 'gpt-5', reasoningEffort: 'high', responsibility: '开发' },
        { roleId: 'role-pi-reviewer', responsibility: '审查' },
      ],
    });

    // 2. Create Task A copying preset directly, and Task B copying & adjusting preset
    const taskA = await client.createTask({
      title: 'Preset Task A',
      description: 'Copied directly',
      agentGroupId: group.id,
    });
    const taskB = await client.createTask({
      title: 'Adjusted Task B',
      description: 'Adjusted responsibility & model',
      members: [
        { roleId: 'role-codex', model: 'gpt-5-mini', reasoningEffort: 'low', responsibility: '审查' },
        { roleId: 'role-pi-reviewer', responsibility: '开发' },
      ],
    });

    // Modify and then delete the original AgentGroup preset
    await client.updateAgentGroup(group.id, {
      name: '核心双人组（已改）',
      members: [{ roleId: 'role-codex', model: 'other-model', responsibility: '方案' }],
    });
    await client.deleteAgentGroup(group.id);

    // Existing Task A & Task B must be completely unaffected by preset mutation/deletion
    const snapAfterGroupDelete = await client.getSnapshot();
    const sessACodex = snapAfterGroupDelete.sessions.find(
      (s) => s.taskId === taskA.id && s.roleId === 'role-codex',
    );
    const sessAPi = snapAfterGroupDelete.sessions.find(
      (s) => s.taskId === taskA.id && s.roleId === 'role-pi-reviewer',
    );
    const sessBCodex = snapAfterGroupDelete.sessions.find(
      (s) => s.taskId === taskB.id && s.roleId === 'role-codex',
    );
    assert.equal(sessACodex?.model, 'gpt-5');
    assert.equal(sessACodex?.reasoningEffort, 'high');
    assert.equal(sessACodex?.responsibility, '开发');
    assert.equal(sessAPi?.responsibility, '审查');
    assert.equal(sessBCodex?.model, 'gpt-5-mini');
    assert.equal(sessBCodex?.responsibility, '审查');

    // 3. Enforce BaseAgent uniqueness on addTaskMember & createTask
    await assert.rejects(
      () => client.addTaskMember(taskA.id, { roleId: 'role-pi-alt', responsibility: '重复测试' }),
      /duplicate_base_agent/,
    );
    const added = await client.addTaskMember(taskA.id, {
      roleId: 'role-agy-coder',
      responsibility: '设计',
    });
    assert.equal(added.session.roleId, 'role-agy-coder');
    assert.equal(added.session.responsibility, '设计');

    // 4. Native session resume failure preserves externalSessionId, sets recoveryError, and lets user decide to reopen
    assert.ok(sessACodex);
    sessACodex.externalSessionId = 'ext-broken-thread';
    store.upsertSession(sessACodex);

    await client.sendMessage(taskA.id, {
      content: '尝试恢复上下文',
      targetRoleId: 'role-codex',
    });

    let failedSession = (await client.getSnapshot()).sessions.find(
      (s) => s.taskId === taskA.id && s.roleId === 'role-codex',
    );
    for (let i = 0; i < 20 && !failedSession?.recoveryError; i++) {
      await new Promise((r) => setTimeout(r, 25));
      failedSession = (await client.getSnapshot()).sessions.find(
        (s) => s.taskId === taskA.id && s.roleId === 'role-codex',
      );
    }
    assert.equal(failedSession?.status, 'error');
    assert.equal(failedSession?.externalSessionId, 'ext-broken-thread');
    assert.match(failedSession?.recoveryError ?? '', /SESSION_RESUME_NOT_FOUND/);
    assert.doesNotMatch(failedSession?.recoveryError ?? '', /ext-broken-thread/);

    const msgsAfterFail = (await client.getSnapshot()).messagesByTask[taskA.id] ?? [];
    assert.ok(msgsAfterFail.some((m) => m.kind === 'system' && m.content.includes('原生会话恢复失败')));

    // User explicitly decides to reopen fresh session -> clears externalSessionId & recoveryError, preserves channel history
    const reopened = await client.reopenSession(taskA.id, 'role-codex', {
      expectedExternalSessionId: 'ext-broken-thread',
    });
    assert.equal(reopened.externalSessionId, undefined);
    assert.equal(reopened.recoveryError, undefined);
    assert.equal(reopened.status, 'idle');

    // Duplicate reopen after clearing recoveryError must be rejected (409)
    await assert.rejects(
      () => client.reopenSession(taskA.id, 'role-codex', { expectedExternalSessionId: 'ext-broken-thread' }),
      /409/,
    );

    // Sending next message succeeds on a fresh native session
    await client.sendMessage(taskA.id, {
      content: '重开后的第一条消息',
      targetRoleId: 'role-codex',
    });
    let recoveredMsgs = (await client.getSnapshot()).messagesByTask[taskA.id] ?? [];
    for (let i = 0; i < 20 && !recoveredMsgs.some((m) => m.kind === 'agent' && m.content.includes('重开后的第一条消息')); i++) {
      await new Promise((r) => setTimeout(r, 25));
      recoveredMsgs = (await client.getSnapshot()).messagesByTask[taskA.id] ?? [];
    }
    assert.ok(recoveredMsgs.some((m) => m.kind === 'agent' && m.content.includes('重开后的第一条消息')));
    assert.ok(recoveredMsgs.some((m) => m.kind === 'user' && m.content === '尝试恢复上下文'));
  } finally {
    await daemon.close();
    store.close();
  }
});

test('M3.1 review regressions: B1 per-task lock, B2 member & reopen guards, M1 retry-resume, M2 error redaction (ACP/Codex), M3 preset deletion persistence', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quest-m3-regressions-'));
  const dbPath = path.join(tmpRoot, 'quest.sqlite');

  // M3: Deleting the last AgentGroup preset persists across SQLite reopen
  {
    const store1 = new QuestStore({ dbPath, seedDemo: false });
    const initial = store1.getAgentGroups();
    assert.equal(initial.length, 1);
    store1.deleteAgentGroup(initial[0].id);
    assert.equal(store1.getAgentGroups().length, 0);
    store1.close();

    const store2 = new QuestStore({ dbPath, seedDemo: false });
    assert.equal(store2.getAgentGroups().length, 0, 'deleted default preset must not re-seed on reopen');
    store2.close();
  }

  const store = new QuestStore({ dbPath: ':memory:', seedDemo: false });
  store.upsertRole({
    id: 'role-codex-2',
    name: 'Codex Alt',
    runtimeKind: 'codex',
    command: 'codex',
    args: ['app-server'],
  });

  let releaseCodexTurn: (() => void) | null = null;
  let codexResumeShouldFail = false;
  let codexStartCount = 0;
  let agyTurnCount = 0;
  let agyResumeShouldFail = false;

  const controlledCodex = {
    kind: 'codex' as const,
    async start(
      _task: unknown,
      _role: unknown,
      cb: {
        onStatus: (s: 'idle' | 'working' | 'blocked' | 'done' | 'error', d?: string) => void;
        onDelta: (t: string) => void;
        onExternalSessionId: (id: string) => void;
      },
      threadId?: string,
    ) {
      codexStartCount += 1;
      if (threadId && codexResumeShouldFail) {
        throw new Error('login PRIVATE_MARKER_CODEX_RESUME');
      }
      const extId = threadId ?? `ext-codex-secret-${codexStartCount}`;
      cb.onExternalSessionId(extId);
      cb.onStatus('idle');
      return {
        isAlive: () => true,
        async sendTurn(prompt: string) {
          cb.onStatus('working', 'running');
          if (prompt.includes('HOLD_TURN')) {
            await new Promise<void>((resolve) => {
              releaseCodexTurn = resolve;
            });
          }
          cb.onStatus('idle');
          return `codex:${prompt}`;
        },
        stop() {},
      };
    },
  };

  const controlledAcp = {
    kind: 'acp' as const,
    async start(
      _task: unknown,
      _role: unknown,
      cb: {
        onStatus: (s: 'idle' | 'working' | 'blocked' | 'done' | 'error', d?: string) => void;
        onDelta: (t: string) => void;
        onExternalSessionId: (id: string) => void;
      },
      threadId?: string,
    ) {
      if (threadId && agyResumeShouldFail) {
        throw new Error('login PRIVATE_MARKER_ACP_RESUME');
      }
      const extId = threadId ?? 'ext-acp-secret-1';
      cb.onExternalSessionId(extId);
      cb.onStatus('idle');
      return {
        isAlive: () => true,
        async sendTurn(prompt: string) {
          agyTurnCount += 1;
          cb.onStatus('idle');
          return `agy:${prompt}`;
        },
        stop() {},
      };
    },
  };

  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    store,
    runtimes: { codex: controlledCodex, acp: controlledAcp },
  });

  try {
    const client = new QuestClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    const taskA = await client.createTask({
      title: 'Serial Lock Task A',
      description: 'Two members',
      members: [
        { roleId: 'role-codex', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
      ],
    });
    const taskB = await client.createTask({
      title: 'Independent Task B',
      description: 'Other task',
      members: [{ roleId: 'role-agy-coder', responsibility: '开发' }],
    });

    // B1 (updated for M3.2): Start a long-running turn on Task A Codex -> second send on Task A queues serially (never runs in parallel!), explicit steer fails 409 when unsupported, Task B still runs!
    await client.sendMessage(taskA.id, { content: 'HOLD_TURN', targetRoleId: 'role-codex' });
    for (let i = 0; i < 30 && !releaseCodexTurn; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(releaseCodexTurn, 'Codex turn should be active');

    const queuedAgy = await client.sendMessage(taskA.id, { content: 'concurrent agy', targetRoleId: 'role-agy-coder' });
    assert.equal(queuedAgy.deliveries?.[0]?.status, 'queued');
    await assert.rejects(
      () => client.sendMessage(taskA.id, { content: 'explicit steer unsupported', targetRoleId: 'role-codex', deliveryMode: 'steer' }),
      /409/,
    );
    assert.equal(agyTurnCount, 0, 'agy must not enter sendTurn while Task A Codex is running');

    // B2: Reopen on actively running Codex session must be rejected (409) and NOT stop it
    await assert.rejects(
      () => client.reopenSession(taskA.id, 'role-codex', { expectedExternalSessionId: 'ext-codex-secret-1' }),
      /409/,
    );

    // B1: Different Task B is NOT locked by Task A
    await client.sendMessage(taskB.id, { content: 'parallel task B', targetRoleId: 'role-agy-coder' });
    for (let i = 0; i < 30 && agyTurnCount < 1; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(agyTurnCount, 1, 'Task B should run independently of Task A');

    // Release Task A Codex turn -> lock releases -> queued Task A agy automatically runs serially next!
    releaseCodexTurn!();
    releaseCodexTurn = null;
    for (let i = 0; i < 40 && agyTurnCount < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(agyTurnCount, 2, 'queued Task A agy should run serially after Codex finishes');
    const msgsAfterQueue = (await client.getSnapshot()).messagesByTask[taskA.id] ?? [];
    assert.ok(msgsAfterQueue.some((m) => m.kind === 'agent' && m.content.includes('HOLD_TURN')));
    assert.ok(msgsAfterQueue.some((m) => m.kind === 'agent' && m.content.includes('concurrent agy')));

    // B2: Non-member & unknown roles rejected across message / config / reopen; healthy session cannot reopen
    await assert.rejects(
      () => client.sendMessage(taskA.id, { content: 'hi', targetRoleId: 'role-codex-2' }),
      /role_not_in_task/,
    );
    await assert.rejects(
      () => client.sendMessage(taskA.id, { content: 'hi', targetRoleId: 'role-nonexistent' }),
      /role_not_found/,
    );
    await assert.rejects(
      () => client.updateSessionConfig(taskA.id, { roleId: 'role-codex-2', model: 'x' }),
      /role_not_in_task/,
    );
    await assert.rejects(
      () => client.reopenSession(taskA.id, 'role-codex-2', { expectedExternalSessionId: 'any' }),
      /role_not_in_task/,
    );
    await assert.rejects(
      () => client.reopenSession(taskA.id, 'role-codex', { expectedExternalSessionId: 'ext-codex-secret-1' }),
      /session_not_in_recovery_error/,
    );

    // M2 + M1: ACP & Codex resume failures redact raw errors and native IDs; retry-resume actually retries original ID!
    // Force fresh handles to be dropped by creating a new task or using externalSessionId directly on fresh tasks
    const taskC = await client.createTask({
      title: 'Resume Redaction & Retry Task',
      description: 'Test M1 and M2',
      members: [
        { roleId: 'role-codex', responsibility: '开发' },
        { roleId: 'role-agy-coder', responsibility: '审查' },
      ],
    });
    const snapC = await client.getSnapshot();
    const sessCCodex = snapC.sessions.find((s) => s.taskId === taskC.id && s.roleId === 'role-codex')!;
    const sessCAgy = snapC.sessions.find((s) => s.taskId === taskC.id && s.roleId === 'role-agy-coder')!;
    sessCCodex.externalSessionId = 'ext-codex-priv-id-123';
    sessCAgy.externalSessionId = 'ext-acp-priv-id-456';
    store.upsertSession(sessCCodex);
    store.upsertSession(sessCAgy);

    codexResumeShouldFail = true;
    agyResumeShouldFail = true;

    const startsBeforeCodexFail = codexStartCount;
    await client.sendMessage(taskC.id, { content: 'trigger codex fail', targetRoleId: 'role-codex' });
    let cCodex = (await client.getSnapshot()).sessions.find((s) => s.taskId === taskC.id && s.roleId === 'role-codex')!;
    for (let i = 0; i < 30 && !cCodex.recoveryError; i++) {
      await new Promise((r) => setTimeout(r, 15));
      cCodex = (await client.getSnapshot()).sessions.find((s) => s.taskId === taskC.id && s.roleId === 'role-codex')!;
    }
    assert.equal(codexStartCount, startsBeforeCodexFail + 1);
    assert.match(cCodex.recoveryError ?? '', /SESSION_RESUME_AUTH_REQUIRED/);
    assert.doesNotMatch(cCodex.recoveryError ?? '', /PRIVATE_MARKER_CODEX_RESUME/);
    assert.doesNotMatch(cCodex.recoveryError ?? '', /ext-codex-priv-id-123/);
    assert.doesNotMatch(cCodex.statusDetail ?? '', /PRIVATE_MARKER_CODEX_RESUME/);

    await client.sendMessage(taskC.id, { content: 'trigger acp fail', targetRoleId: 'role-agy-coder' });
    let cAgy = (await client.getSnapshot()).sessions.find((s) => s.taskId === taskC.id && s.roleId === 'role-agy-coder')!;
    for (let i = 0; i < 30 && !cAgy.recoveryError; i++) {
      await new Promise((r) => setTimeout(r, 15));
      cAgy = (await client.getSnapshot()).sessions.find((s) => s.taskId === taskC.id && s.roleId === 'role-agy-coder')!;
    }
    assert.match(cAgy.recoveryError ?? '', /SESSION_RESUME_AUTH_REQUIRED/);
    assert.doesNotMatch(cAgy.recoveryError ?? '', /PRIVATE_MARKER_ACP_RESUME/);
    assert.doesNotMatch(cAgy.recoveryError ?? '', /ext-acp-priv-id-456/);

    const msgsC = (await client.getSnapshot()).messagesByTask[taskC.id] ?? [];
    for (const m of msgsC) {
      assert.doesNotMatch(m.content, /PRIVATE_MARKER_/);
      assert.doesNotMatch(m.content, /ext-codex-priv-id-123/);
      assert.doesNotMatch(m.content, /ext-acp-priv-id-456/);
    }

    // M1: Retry resume while still failing increments start count and returns safe 502
    await assert.rejects(
      () => client.retrySessionResume(taskC.id, 'role-codex'),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /SESSION_RESUME_AUTH_REQUIRED/);
        assert.doesNotMatch(msg, /PRIVATE_MARKER_CODEX_RESUME/);
        return true;
      },
    );
    assert.equal(codexStartCount, startsBeforeCodexFail + 2, 'retrySessionResume must actually invoke runtime.start');

    // M1: Fix auth -> retrySessionResume succeeds on original externalSessionId without auto-replaying message
    codexResumeShouldFail = false;
    const resumed = await client.retrySessionResume(taskC.id, 'role-codex');
    assert.equal(codexStartCount, startsBeforeCodexFail + 3);
    assert.equal(resumed.externalSessionId, 'ext-codex-priv-id-123');
    assert.equal(resumed.recoveryError, undefined);
    assert.equal(resumed.status, 'idle');

    // B2 edge 1: reopen MUST require matching expectedExternalSessionId (missing / empty / stale -> rejected without side effects)
    const rawReopenMissing = await fetch(
      `${daemon.baseUrl}/api/tasks/${taskC.id}/sessions/role-agy-coder/reopen`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    assert.equal(rawReopenMissing.status, 400);

    const rawReopenEmpty = await fetch(
      `${daemon.baseUrl}/api/tasks/${taskC.id}/sessions/role-agy-coder/reopen`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedExternalSessionId: '   ' }),
      },
    );
    assert.equal(rawReopenEmpty.status, 400);

    await assert.rejects(
      () => client.reopenSession(taskC.id, 'role-agy-coder', { expectedExternalSessionId: 'ext-old-id' }),
      /stale_reopen_request/,
    );

    // Verify ZERO side effects from missing/empty/stale reopen attempts
    const agyStillFailed = (await client.getSnapshot()).sessions.find(
      (s) => s.taskId === taskC.id && s.roleId === 'role-agy-coder',
    );
    assert.equal(agyStillFailed?.externalSessionId, 'ext-acp-priv-id-456');
    assert.ok(agyStillFailed?.recoveryError);

    // Exact expectedExternalSessionId succeeds
    const agyReopened = await client.reopenSession(taskC.id, 'role-agy-coder', {
      expectedExternalSessionId: 'ext-acp-priv-id-456',
    });
    assert.equal(agyReopened.externalSessionId, undefined);
    assert.equal(agyReopened.recoveryError, undefined);

    // B2 edge 2: Task creation normalizes & validates members / agentGroupId / roleId / participants consistently with zero half-baked tasks
    const taskCountBefore = store.getTasks().length;
    const sessionCountBefore = store.getSessions().length;
    const defaultGroupId = (await client.listAgentGroups())[0].id;

    // Conflict: members=[role-codex] + participants=[alias codex2]
    await assert.rejects(
      () =>
        client.createTask({
          title: 'Conflict Members Participants',
          description: 'must reject',
          members: [{ roleId: 'role-codex' }],
          participants: [{ type: 'agent_role', id: 'role-codex-2', name: 'Codex Alt' }],
        }),
      /conflicting_task_members/,
    );

    // Conflict: agentGroupId + conflicting participants
    await assert.rejects(
      () =>
        client.createTask({
          title: 'Conflict Group Participants',
          description: 'must reject',
          agentGroupId: defaultGroupId,
          participants: [{ type: 'agent_role', id: 'role-pi-reviewer', name: 'Pi' }],
        }),
      /conflicting_task_members/,
    );

    // Conflict: legacy roleId + conflicting participants
    await assert.rejects(
      () =>
        client.createTask({
          title: 'Conflict RoleId Participants',
          description: 'must reject',
          roleId: 'role-codex',
          participants: [{ type: 'agent_role', id: 'role-codex-2', name: 'Codex Alt' }],
        }),
      /conflicting_task_members/,
    );

    // Conflict: participants-only with duplicate BaseAgent
    await assert.rejects(
      () =>
        client.createTask({
          title: 'Duplicate BaseAgent Participants',
          description: 'must reject',
          participants: [
            { type: 'agent_role', id: 'role-codex', name: 'Codex' },
            { type: 'agent_role', id: 'role-codex-2', name: 'Codex Alt' },
          ],
        }),
      /duplicate_base_agent/,
    );

    // Confirm ZERO half-baked tasks or sessions were created
    assert.equal(store.getTasks().length, taskCountBefore);
    assert.equal(store.getSessions().length, sessionCountBefore);

    // Valid: members + custom human participant -> preserves human & 1-to-1 sessions
    const taskWithHuman = await client.createTask({
      title: 'Valid Custom Human',
      description: 'ok',
      members: [{ roleId: 'role-codex', responsibility: '开发' }],
      participants: [{ type: 'human', id: 'human-alice', name: 'Alice' }],
    });
    assert.ok(taskWithHuman.participants.some((p) => p.type === 'human' && p.id === 'human-alice'));
    assert.deepEqual(
      taskWithHuman.participants.filter((p) => p.type === 'agent_role').map((p) => p.id),
      ['role-codex'],
    );
    assert.deepEqual(
      store.getTaskSessions(taskWithHuman.id).map((s) => s.roleId),
      ['role-codex'],
    );

    // Valid: legacy participants-only (human + valid agent_role) -> 1-to-1 sessions
    const taskLegacyParticipants = await client.createTask({
      title: 'Valid Legacy Participants',
      description: 'ok',
      participants: [
        { type: 'human', id: 'human-bob', name: 'Bob' },
        { type: 'agent_role', id: 'role-agy-coder', name: 'Antigravity' },
      ],
    });
    assert.deepEqual(
      taskLegacyParticipants.participants.filter((p) => p.type === 'agent_role').map((p) => p.id),
      ['role-agy-coder'],
    );
    assert.deepEqual(
      store.getTaskSessions(taskLegacyParticipants.id).map((s) => s.roleId),
      ['role-agy-coder'],
    );
  } finally {
    await daemon.close();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
