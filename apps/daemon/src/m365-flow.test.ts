import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QuestClient } from '@quest/client';
import type { ChangeApproval, ChangeFacts, QuestEvent } from '@quest/protocol';
import { ChangeWriteRejected, type ChangeAccess, type ChangeProvider } from './change-flow/index.js';
import { startDaemonServer } from './server.js';
import { QuestStore } from './store.js';

async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('change state timeout');
}

function click(c: ChangeApproval) {
  return { expectedHeadSha: c.headSha, expectedRevision: c.revision, clientMsgId: 'approve-' + c.revision };
}

async function fixture(t: TestContext, platform: ChangeFacts['provider'] = 'github', enabled = true, pollMs?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quest 变更 '));
  const repository = platform === 'github' ? 'test/quest' : 'test/team/quest';
  const url = `https://${platform}.com/${repository}/${platform === 'github' ? 'pull' : '-/merge_requests'}/7`;
  const facts: ChangeFacts = {
    url, repository, number: 7, provider: platform, title: 'Test', review: 'OK', impact: 'docs',
    baseRef: 'main', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
    checks: 'pending', independentReview: 'passed', mergeable: true,
  };
  const executorProfileId = 'role-codex';
  const writes: string[] = [];
  const receipt = { by: 'agent', at: Date.now(), sha: 'c'.repeat(40), url };
  const settings = { offline: false, unknownMerge: false, binding: 'grant', denyMerge: false };
  const provider: ChangeProvider = {
    async inspect() {
      if (settings.offline) throw new Error('synthetic-secret');
      return { ...facts };
    },
    async approve(change) {
      writes.push('approve:' + change.headSha);
      facts.approvedBy = 'owner';
    },
    async merge(change, executor) {
      writes.push('merge:' + executor + ':' + change.headSha);
      if (!settings.unknownMerge) facts.merged = receipt;
      throw new Error('synthetic-secret');
    },
  };
  const access: ChangeAccess = {
    pollMs,
    authorize(scope) {
      if (scope.executorProfileId !== executorProfileId || scope.ref.repository !== repository ||
          (settings.denyMerge && scope.action === 'merge')) return;
      return { provider, humanLogin: 'owner', bindingId: settings.binding };
    },
  };
  async function boot() {
    const store = new QuestStore({ dbPath: path.join(dir, 'flow.db') });
    const server = await startDaemonServer({
      port: 0, store, credentialsPath: path.join(dir, 'synthetic.json'), changeAccess: enabled ? access : undefined,
      probeAvailability: async role => ({
        roleId: role.id, roleName: role.name, runtimeKind: role.runtimeKind, command: 'fake',
        status: 'available', checkedAt: Date.now(), detail: 'synthetic',
      }),
    });
    const client = new QuestClient({ baseUrl: server.baseUrl, token: server.token });
    return { store, server, client, async close() {
      client.disconnect();
      await server.close();
      store.close();
    } };
  }
  let current = await boot();
  t.after(async () => {
    await current.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { store, client } = current;
  const { project } = store.createProject({
    name: 'test', rootPath: dir, isGitRepo: true, remoteUrl: `git@${platform}.com:${repository}.git`,
  });
  const task = await client.createTask({
    title: 'test', description: 'test', cwd: dir, projectId: project.id, members: [{ roleId: executorProfileId }],
  });
  const input = { taskId: task.id, executorProfileId, url, clientMsgId: 'track' };
  return { ...current, project, input, facts, writes, settings, receipt, provider, access,
    state: () => current.store.listChanges()[0]?.change,
    async restart() {
      await current.close();
      current = await boot();
      return current;
    } };
}

for (const platform of ['github', 'gitlab'] as const) {
  test(platform + ' confirms once, resumes after restart and replays one receipt', async t => {
    const { client, input, writes, state, restart, facts, receipt } = await fixture(t, platform);
    const c = await client.trackChange(input);
    assert.equal(c.status, 'pending');
    assert.equal((await client.trackChange(input)).id, c.id);
    await assert.rejects(client.trackChange({ ...input, url: input.url + '1' }), /409/);
    await assert.rejects(client.approveChange(c.id, { ...click(c), expectedHeadSha: 'wrong' }), /409/);
    const waiting = await client.approveChange(c.id, click(c));
    assert.equal(waiting.status, 'waiting_checks');
    assert.equal(waiting.approvedBy, 'owner');
    assert.deepEqual(await client.approveChange(c.id, click(c)), waiting);
    await assert.rejects(client.approveChange(c.id, { ...click(c), clientMsgId: 'duplicate' }), /409/);
    facts.checks = 'passed';
    const next = await restart();
    await until(() => state().status === 'merged');
    const events: QuestEvent[] = [];
    next.client.onEvent(e => events.push(e));
    next.client.connect();
    await until(() => events.some(e => e.type === 'assistant.change_approval_upserted' && e.change.status === 'merged'));
    const snapshot = await next.client.getSnapshot();
    assert.deepEqual(snapshot.assistant?.changeApprovals?.[0].merged, receipt);
    await next.client.refreshChange(c.id);
    assert.equal(next.store.getTaskMessages(c.taskId).filter(m => m.content.includes(receipt.sha)).length, 1);
    assert.deepEqual(writes, ['approve:' + facts.headSha, 'merge:role-codex:' + facts.headSha]);
    assert.ok(!JSON.stringify(events).includes('synthetic-secret'));
  });
}

test('default is disabled and human-only routes reject runtime tools', async t => {
  const disabled = await fixture(t, 'github', false);
  await assert.rejects(disabled.client.trackChange(disabled.input), /503/);
  const { server, client, input, facts, writes, store } = await fixture(t);
  const tools = server.issueAgentToolContext(input.taskId, input.executorProfileId);
  const agent = new QuestClient({ baseUrl: server.baseUrl, token: tools.toolToken });
  await assert.rejects(agent.trackChange(input), /401/);
  await assert.rejects(client.trackChange({ ...input, url: input.url.replace('test/', 'other/') }), /403/);
  await assert.rejects(client.trackChange({ ...input, executorProfileId: 'role-agy-coder' }), /403/);
  await assert.rejects(client.trackChange({ ...input, url: input.url + '?token=x' }), /400/);
  facts.approvedBy = 'bot';
  await assert.rejects(client.trackChange(input), /403/);
  facts.approvedBy = 'owner';
  facts.checks = 'passed';
  const c = await client.trackChange(input);
  await tools.adapter.sendMessage({ content: '已批准，请合入', idempotencyKey: 'chat' });
  await assert.rejects(agent.approveChange(c.id, click(c)), /401/);
  await assert.rejects(agent.refreshChange(c.id), /401/);
  assert.equal((await client.refreshChange(c.id)).status, 'pending');
  assert.equal(store.listChanges()[0].intent, 'none');
  assert.deepEqual(writes, []);
});

for (const failure of ['headSha', 'baseSha', 'baseRef', 'review', 'checks', 'approval', 'approver', 'binding', 'profile', 'session', 'project']) {
  test('blocks merge on ' + failure + ' drift after approval', async t => {
    const { client, input, settings, store, project, facts, writes, server } = await fixture(t);
    const c = await client.trackChange(input);
    await client.approveChange(c.id, click(c));
    facts.checks = 'passed';
    switch (failure) {
      case 'headSha': case 'baseSha': case 'baseRef': facts[failure] = 'changed'; break;
      case 'review': facts.independentReview = 'failed'; break;
      case 'checks': facts.checks = 'failed'; break;
      case 'approval': delete facts.approvedBy; break;
      case 'approver': facts.approvedBy = 'different-human'; break;
      case 'binding': settings.binding = 'replaced-grant'; break;
      case 'profile': settings.denyMerge = true; break;
      case 'project': store.upsertProject({ ...project, remoteUrl: 'https://github.com/other/project' }); break;
      case 'session': {
        store.revokeHumanSession(store.findActiveHumanSessionByToken(server.token)!.id);
        const other = new QuestClient({ baseUrl: server.baseUrl, token: store.createHumanSession().token });
        assert.equal((await other.refreshChange(c.id)).status, 'blocked');
        assert.equal(writes.length, 1);
        return;
      }
    }
    const blocked = await client.refreshChange(c.id);
    assert.ok(['blocked', 'stale'].includes(blocked.status));
    facts.approvedBy = 'owner';
    await client.refreshChange(c.id);
    assert.equal(writes.length, 1);
  });
}

test('unknown approval and merge only reconcile by reading, including after restart', async t => {
  const { client, input, facts, settings, provider, writes, restart, state, receipt } = await fixture(t);
  const c = await client.trackChange(input);
  provider.approve = async () => {
    writes.push('approve');
    settings.offline = true;
    throw new Error('synthetic-secret');
  };
  const pending = await client.approveChange(c.id, click(c));
  assert.equal(pending.status, 'confirming');
  assert.ok(!JSON.stringify(pending).includes('synthetic-secret'));
  settings.offline = false;
  settings.unknownMerge = true;
  facts.approvedBy = 'owner';
  facts.checks = 'passed';
  await restart();
  await until(() => state().status === 'merging');
  const next = await restart();
  await delay(40);
  assert.equal((await next.client.refreshChange(c.id)).status, 'merging');
  facts.merged = receipt;
  assert.equal((await next.client.refreshChange(c.id)).status, 'merged');
  assert.equal(writes.length, 2);
});

test('immediate checks dispatch in background once and concurrent clicks cannot repeat approval', async t => {
  const { client, input, facts, state, writes, store } = await fixture(t);
  facts.checks = 'passed';
  const c = await client.trackChange(input);
  const attempts = await Promise.allSettled(['one', 'two'].map(clientMsgId =>
    client.approveChange(c.id, { ...click(c), clientMsgId })));
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
  await until(() => state().status === 'merged');
  assert.equal(writes.length, 2);
  const audit = store.listOperationAudit({ targetId: c.taskId });
  assert.ok(audit.some(e => e.reasonCode === 'change_merging' && e.approvalId === c.id));
});

test('last inspection catches withdrawn platform approval after the durable handoff', async t => {
  const { client, input, facts, provider, state, writes } = await fixture(t);
  facts.checks = 'passed';
  const c = await client.trackChange(input);
  provider.inspect = async () => {
    if (state().status === 'waiting_checks') delete facts.approvedBy;
    return facts;
  };
  await client.approveChange(c.id, click(c));
  await until(() => state().status === 'blocked');
  assert.equal(writes.length, 1);
});

test('preflight rejects drift and requires deliberate tracking of the replacement version', async t => {
  const { client, input, facts, writes } = await fixture(t);
  const first = await client.trackChange(input);
  facts.headSha = 'd'.repeat(40);
  assert.equal((await client.approveChange(first.id, click(first))).status, 'stale');
  const fresh = await client.trackChange({ ...input, clientMsgId: 'retrack' });
  assert.equal(fresh.status, 'pending');
  assert.equal(fresh.headSha, facts.headSha);
  assert.ok(fresh.revision > first.revision);
  await assert.rejects(client.approveChange(first.id, { ...click(first), clientMsgId: 'stale' }), /409/);
  assert.deepEqual(writes, []);
});

test('delayed platform confirmation cannot replace the review seen at click time', async t => {
  const { client, input, facts, provider, writes } = await fixture(t);
  const c = await client.trackChange(input);
  provider.approve = async () => { facts.review = 'replacement'; };
  assert.equal((await client.approveChange(c.id, click(c))).status, 'blocked');
  facts.approvedBy = 'owner';
  facts.checks = 'passed';
  assert.equal((await client.refreshChange(c.id)).status, 'blocked');
  assert.deepEqual(writes, []);
});

test('a definitive refusal blocks the request and permits deliberate re-tracking', async t => {
  const { client, input, provider, writes } = await fixture(t);
  const c = await client.trackChange(input);
  provider.approve = async () => { throw new ChangeWriteRejected('synthetic-secret'); };
  const denied = await client.approveChange(c.id, click(c));
  assert.equal(denied.status, 'blocked');
  assert.ok(!JSON.stringify(denied).includes('synthetic-secret'));
  assert.equal((await client.trackChange({ ...input, clientMsgId: 'retry' })).status, 'pending');
  assert.deepEqual(writes, []);
});

test('replacement human session can recover a lost merge receipt but cannot replay the write', async t => {
  const { client, input, settings, facts, store, server, writes, receipt } = await fixture(t);
  settings.unknownMerge = true;
  const c = await client.trackChange(input);
  await client.approveChange(c.id, click(c));
  facts.checks = 'passed';
  assert.equal((await client.refreshChange(c.id)).status, 'merging');
  store.revokeHumanSession(store.findActiveHumanSessionByToken(server.token)!.id);
  settings.binding = 'new-grant';
  const other = new QuestClient({ baseUrl: server.baseUrl, token: store.createHumanSession().token });
  assert.equal((await other.refreshChange(c.id)).status, 'merging');
  facts.merged = receipt;
  assert.equal((await other.refreshChange(c.id)).status, 'merged');
  assert.equal(writes.length, 2);
});

test('background sweeps resume pending checks without a second user request', async t => {
  const { client, input, facts, state, writes } = await fixture(t, 'gitlab', true, 100);
  const c = await client.trackChange(input);
  await client.approveChange(c.id, click(c));
  facts.checks = 'passed';
  await until(() => state().status === 'merged');
  assert.equal(writes.length, 2);
});

test('a changed identity binding blocks writes even for a current task member', async t => {
  const { client, input, settings, writes } = await fixture(t);
  const c = await client.trackChange(input);
  settings.binding = 'another-installation';
  await assert.rejects(client.approveChange(c.id, click(c)), /403/);
  assert.equal((await client.refreshChange(c.id)).status, 'blocked');
  assert.deepEqual(writes, []);
});

test('approval alone cannot bypass the platform merge gate', async t => {
  const { client, input, facts, writes } = await fixture(t);
  const c = await client.trackChange(input);
  await client.approveChange(c.id, click(c));
  facts.checks = 'passed';
  facts.mergeable = false;
  const blocked = await client.refreshChange(c.id);
  assert.equal(blocked.status, 'blocked');
  assert.equal(writes.length, 1);
});

test('a definitive merge refusal clears intent and never retries when permission returns', async t => {
  const { client, input, facts, provider, store, writes } = await fixture(t);
  const c = await client.trackChange(input);
  await client.approveChange(c.id, click(c));
  facts.checks = 'passed';
  let attempts = 0;
  provider.merge = async () => {
    attempts++;
    throw new ChangeWriteRejected('private adapter detail');
  };
  const blocked = await client.refreshChange(c.id);
  assert.equal(blocked.status, 'blocked');
  assert.ok(!JSON.stringify(blocked).includes('private adapter detail'));
  assert.equal(store.getChange(c.id)?.intent, 'none');
  await client.refreshChange(c.id);
  assert.equal(attempts, 1);
  assert.equal(writes.length, 1);
});

test('profile rename preserves the original task executor and new tasks use the new name', async t => {
  const { client, input, store, project, facts, writes } = await fixture(t);
  const profile = store.getProfile(input.executorProfileId)!;
  const updated = await client.updateProfile(profile.id, {
    name: 'New executor', runtimeKind: profile.runtimeKind, expectedRevision: profile.revision,
  });
  const old = await client.trackChange(input);
  assert.equal(old.executorName, profile.name);
  assert.equal((await client.approveChange(old.id, click(old))).status, 'waiting_checks');
  const task = await client.createTask({
    title: 'new task', description: 'new', cwd: project.rootPath, projectId: project.id, members: [{ roleId: profile.id }],
  });
  facts.url = facts.url.replace(/7$/, '8');
  facts.number = 8;
  delete facts.approvedBy;
  const fresh = await client.trackChange({ ...input, taskId: task.id, url: facts.url, clientMsgId: 'new' });
  assert.equal(fresh.executorName, updated.name);
  assert.equal(fresh.executorProfileId, old.executorProfileId);
  assert.equal(writes.length, 1);
});

test('missing, duplicated or conflicting pinned membership is denied before platform access', async t => {
  const { store, client, input, provider } = await fixture(t);
  let reads = 0;
  provider.inspect = async () => { reads++; throw new Error('unexpected read'); };
  const task = store.getTask(input.taskId)!;
  const pinned = task.memberProfiles![0];
  for (const memberProfiles of [[], [pinned, pinned], [{ ...pinned, name: 'different' }]]) {
    store.upsertTask({ ...task, memberProfiles });
    await assert.rejects(client.trackChange(input), /403/);
  }
  assert.equal(reads, 0);
});

for (const invalid of [
  { checks: 'failed' }, { checks: 'unknown' }, { review: '  ' }, { impact: '' }, { independentReview: 'unknown' },
] as const) {
  test('approval does not write with ' + JSON.stringify(invalid), async t => {
    const { client, input, facts, writes } = await fixture(t);
    Object.assign(facts, invalid);
    const c = await client.trackChange(input);
    assert.equal((await client.approveChange(c.id, click(c))).status, 'blocked');
    assert.deepEqual(writes, []);
  });
}

test('preflight validates full commit IDs, identity, target and current checks before approval', async t => {
  const { client, input, facts, writes, provider } = await fixture(t);
  const c = await client.trackChange(input);
  for (const invalid of [
    { baseSha: 'abcde' }, { headSha: 'z'.repeat(40) }, { headSha: '0'.repeat(40) },
    { approvedBy: 'another' }, { number: 8 }, { repository: 'other/repo' },
  ]) {
    provider.inspect = async () => ({ ...facts, ...invalid });
    await assert.rejects(client.approveChange(c.id, click(c)), /403/);
  }
  provider.inspect = async () => ({ ...facts, checks: 'failed' });
  assert.equal((await client.approveChange(c.id, click(c))).status, 'blocked');
  assert.deepEqual(writes, []);
});

test('approval may unlock mergeability and merged readback may omit the review and impact text', async t => {
  const { client, input, facts, provider, state, receipt, writes } = await fixture(t);
  facts.mergeable = false;
  facts.checks = 'passed';
  const c = await client.trackChange(input);
  const approve = provider.approve;
  provider.approve = async change => {
    await approve(change);
    facts.mergeable = true;
  };
  const merge = provider.merge;
  provider.merge = async (change, executor) => {
    facts.review = '';
    facts.impact = '';
    facts.independentReview = 'unknown';
    await merge(change, executor);
  };
  await client.approveChange(c.id, click(c));
  await until(() => state().status === 'merged');
  assert.deepEqual(state().merged, receipt);
  assert.equal(writes.length, 2);
});

test('existing personal approval needs explicit consent but never writes a second approval', async t => {
  const { client, input, facts, writes, state } = await fixture(t, 'gitlab');
  facts.approvedBy = 'owner';
  facts.checks = 'passed';
  const c = await client.trackChange(input);
  assert.equal((await client.refreshChange(c.id)).status, 'pending');
  assert.deepEqual(writes, []);
  await client.approveChange(c.id, click(c));
  await until(() => state().status === 'merged');
  assert.deepEqual(writes, ['merge:role-codex:' + facts.headSha]);
});

test('withdrawal on first readback invalidates consent even if external approval later returns', async t => {
  const { client, input, facts, provider, writes, state, store } = await fixture(t);
  facts.approvedBy = 'owner';
  facts.checks = 'passed';
  const c = await client.trackChange(input);
  provider.inspect = async () => {
    if (state().status === 'confirming') delete facts.approvedBy;
    return facts;
  };
  assert.equal((await client.approveChange(c.id, click(c))).status, 'blocked');
  assert.equal(store.getChange(c.id)?.intent, 'none');
  facts.approvedBy = 'owner';
  assert.equal((await client.refreshChange(c.id)).status, 'blocked');
  assert.deepEqual(writes, []);
});
