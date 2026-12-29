import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChangeApproval, ChangeRef } from '@quest/protocol';
import { ChangeWriteRejected } from '../change-flow/contracts.js';
import { ChangeWriteRejected as ProviderRejection } from './index.js';
import { integrationFixture } from './integration-fixture.js';

async function setup(t: TestContext, kind: ChangeRef['provider'], enabled = true) {
  const f = await integrationFixture(kind, 30_000, enabled);
  t.after(f.close);
  return f;
}

function click(c: ChangeApproval) {
  return { expectedRevision: c.revision, expectedHeadSha: c.headSha, clientMsgId: 'decision' };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('state transition timeout');
}

test('unconfigured daemon disables changes in both snapshots and rejects tracking', async t => {
  const { client, input } = await setup(t, 'github', false);
  assert.equal((await client.getSnapshot()).assistant?.changeApprovalEnabled, false);
  assert.equal((await client.getAssistantState()).changeApprovalEnabled, false);
  await assert.rejects(client.trackChange(input), /503/);
});

for (const kind of ['github', 'gitlab'] as const) {
  test(kind + ' uses the pinned task executor and waits for checks even after restart', async t => {
    const { client, state, input, other, original, writes, restart } = await setup(t, kind);
    state.checks = 'pending';
    state.rules = false;
    assert.equal((await client.getSnapshot()).assistant?.changeApprovalEnabled, true);
    await assert.rejects(client.trackChange({ ...input, taskId: other.id }), /403/);
    const c = await client.trackChange(input);
    assert.equal(c.executorName, original.name);
    assert.equal(c.mergeable, false);
    assert.equal((await client.approveChange(c.id, click(c))).status, 'waiting_checks');
    assert.deepEqual(writes.map(w => w.role), ['human']);
    state.checks = 'passed';
    state.rules = true;
    const next = await restart();
    await until(() => next.store.getChange(c.id)?.change.status === 'merged');
    const receipt = await next.client.refreshChange(c.id);
    assert.equal(receipt.merged?.by, 'worker');
    assert.equal(receipt.review, '');
    assert.equal(next.store.getTaskMessages(input.taskId).filter(m => m.content.includes(receipt.merged!.sha)).length, 1);
    assert.equal(next.store.getTaskMessages(other.id).length, 0);
    assert.deepEqual(writes.map(w => w.role), ['human', 'executor']);
  });

  test(kind + ' requires consent for existing approval and never approves twice', async t => {
    const { client, state, input, writes, store } = await setup(t, kind);
    state.approved = true;
    const c = await client.trackChange(input);
    assert.equal(c.approvedBy, 'person');
    assert.equal((await client.refreshChange(c.id)).status, 'pending');
    assert.equal(writes.length, 0);
    await client.approveChange(c.id, click(c));
    await until(() => store.getChange(c.id)?.change.status === 'merged');
    assert.deepEqual(writes.map(w => w.role), ['executor']);
  });

  for (const drift of ['checks', 'review', 'binding', 'membership']) {
    test(kind + ' refuses ' + drift + ' drift during authorization without dispatch', async t => {
      const { client, input, state, config, writes, store } = await setup(t, kind);
      assert.equal(ChangeWriteRejected, ProviderRejection);
      const c = await client.trackChange(input);
      const authorize = config.authorize;
      config.authorize = async grant => {
        if (drift === 'checks') state.checks = 'failed';
        if (drift === 'review') state.review = false;
        if (drift === 'binding') config.executorId = '8';
        if (drift === 'membership') store.upsertTask({ ...store.getTask(input.taskId)!, participants: [] });
        return authorize(grant);
      };
      const result = await client.approveChange(c.id, click(c));
      assert.equal(result.status, 'blocked');
      assert.match(result.reason!, /平台拒绝写入/);
      assert.equal(writes.length, 0);
    });
  }

  for (const drift of ['version', 'withdrawal', 'review-at-merge']) {
    test(kind + ' invalidates consent on ' + drift, async t => {
      const { client, input, state, config, writes } = await setup(t, kind);
      state.checks = 'pending';
      const c = await client.trackChange(input);
      await client.approveChange(c.id, click(c));
      state.checks = 'passed';
      if (drift === 'version') state.head = 'd'.repeat(40);
      if (drift === 'withdrawal') state.approved = false;
      if (drift === 'review-at-merge') {
        const authorize = config.authorize;
        config.authorize = async grant => {
          state.review = false;
          return authorize(grant);
        };
      }
      const result = await client.refreshChange(c.id);
      assert.equal(result.status, drift === 'version' ? 'stale' : 'blocked');
      state.approved = state.review = true;
      await client.refreshChange(c.id);
      assert.deepEqual(writes.map(w => w.role), ['human']);
    });
  }

  test(kind + ' reconciles both lost responses across restarts without replaying either write', async t => {
    const { client, input, state, config, writes, restart } = await setup(t, kind);
    const c = await client.trackChange(input);
    const authorize = config.authorize;
    config.authorize = async grant => {
      const send = await authorize(grant);
      if (!send) return;
      return async req => {
        const result = await send(req);
        if (req.method !== 'GET') {
          state.denied = true;
          throw new Error('simulated response loss');
        }
        return result;
      };
    };
    assert.equal((await client.approveChange(c.id, click(c))).status, 'confirming');
    state.denied = false;
    const second = await restart();
    await until(() => second.store.getChange(c.id)?.change.status === 'merging' && state.denied);
    state.denied = false;
    const third = await restart();
    await until(() => third.store.getChange(c.id)?.change.status === 'merged');
    assert.deepEqual(writes.map(w => w.role), ['human', 'executor']);
  });
}

for (const operation of ['approve', 'merge'] as const) {
  test(operation + ' respects a definitive broker refusal at dispatch', async t => {
    const { client, input, config, state, writes } = await setup(t, 'github');
    state.checks = 'pending';
    const c = await client.trackChange(input);
    const authorize = config.authorize;
    config.authorize = async grant => {
      const send = await authorize(grant);
      if (!send) return;
      return req => {
        if (req.method !== 'GET' && grant.operation === operation) throw new ChangeWriteRejected('private');
        return send(req);
      };
    };
    let result = await client.approveChange(c.id, click(c));
    if (operation === 'merge') {
      state.checks = 'passed';
      result = await client.refreshChange(c.id);
    }
    assert.equal(result.status, 'blocked');
    assert.ok(!result.reason?.includes('private'));
    assert.deepEqual(writes.map(w => w.role), operation === 'approve' ? [] : ['human']);
  });

  test(operation + ' cannot dispatch after an authorization timeout', async t => {
    const f = await integrationFixture('gitlab', 30_000, true, 80);
    t.after(f.close);
    const { client, input, config, state, writes } = f;
    state.checks = 'pending';
    const c = await client.trackChange(input);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const authorize = config.authorize;
    let resumed = false;
    config.authorize = async grant => {
      if (grant.operation === operation) {
        await gate;
        resumed = true;
      }
      return authorize(grant);
    };
    let result = await client.approveChange(c.id, click(c));
    if (operation === 'merge') {
      state.checks = 'passed';
      result = await client.refreshChange(c.id);
    }
    assert.equal(result.status, operation === 'approve' ? 'confirming' : 'merging');
    release();
    await until(() => resumed);
    await delay(20);
    assert.deepEqual(writes.map(w => w.role), operation === 'approve' ? [] : ['human']);
  });
}

test('first approval readback is durable before the next observation can retract it', async t => {
  const { client, input, config, state, writes, store } = await setup(t, 'github');
  const c = await client.trackChange(input);
  const read = config.read;
  let observations = 0;
  config.read = req => {
    if (state.approved && ++observations === 2) state.approved = false;
    return read(req);
  };
  await client.approveChange(c.id, click(c));
  await until(() => store.getChange(c.id)?.change.status === 'blocked');
  state.approved = true;
  assert.equal((await client.refreshChange(c.id)).status, 'blocked');
  assert.deepEqual(writes.map(w => w.role), ['human']);
});

test('a missing report invalidates a confirmed decision even if restored later', async t => {
  const { client, input, state, writes } = await setup(t, 'gitlab');
  state.checks = 'pending';
  const c = await client.trackChange(input);
  await client.approveChange(c.id, click(c));
  state.report = ' ';
  assert.equal((await client.refreshChange(c.id)).status, 'blocked');
  state.report = 'report';
  state.checks = 'passed';
  assert.equal((await client.refreshChange(c.id)).status, 'blocked');
  assert.deepEqual(writes.map(w => w.role), ['human']);
});
