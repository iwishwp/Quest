import assert from 'node:assert/strict';
import test from 'node:test';
import { ChangeWriteRejected, createChangeProvider } from './index.js';
import type { Binding } from './index.js';

import { fixture, head, later, next, time } from './platform-fixture.js';

for (const kind of ['github', 'gitlab'] as const) {
  test(`${kind} confirms human approval and delegated merge from platform reads`, async () => {
    const { provider, ref, state, writes, path } = fixture(kind);
    state.checks = 'pending';
    state.rules = false;
    const change = await provider.inspect(ref);
    assert.equal(change.mergeable, false);
    assert.equal(change.approvedBy, undefined);
    await provider.approve(change);
    await provider.approve(change);
    const approved = await provider.inspect(ref);
    assert.equal(approved.approvedBy, 'person');
    await assert.rejects(provider.merge(approved, 'worker'));
    state.checks = 'passed';
    state.rules = true;
    await provider.merge(approved, 'worker');
    const receipt = await provider.inspect(ref);
    assert.deepEqual(receipt.merged, { by: 'worker', at: Date.parse(later), sha: next, url: receipt.url });
    await assert.rejects(provider.merge(approved, 'worker'));
    assert.deepEqual(writes, [
      { role: 'human', url: path + (kind === 'github' ? '/reviews' : '/approve'), method: 'POST',
        body: kind === 'github' ? { event: 'APPROVE', commit_id: head } : { sha: head } },
      { role: 'executor', url: path + '/merge', method: 'PUT',
        body: kind === 'github' ? { sha: head, merge_method: 'squash' } : { sha: head } },
    ]);
  });

  for (const checks of ['failed', 'unknown']) {
    for (const stage of ['initial', 'authorization', 'identity']) {
      test(`${kind} rejects ${checks} checks at ${stage} before approving`, async () => {
        const { config, ref, state, writes } = fixture(kind);
        let grants = 0;
        const provider = createChangeProvider({ ...config, authorize: async grant => {
          grants++;
          if (stage === 'authorization') state.checks = checks;
          const send = await config.authorize(grant);
          if (!send) return undefined;
          return async request => {
            const response = await send(request);
            if (stage === 'identity' && request.method === 'GET') state.checks = checks;
            return response;
          };
        } });
        const change = await provider.inspect(ref);
        if (stage === 'initial') state.checks = checks;
        const error = await provider.approve(change).catch(reason => reason);
        assert.deepEqual(writes, []);
        assert.ok(error instanceof ChangeWriteRejected);
        assert.equal(grants, stage === 'initial' ? 0 : 1);
      });
    }
  }

  test(`${kind} keeps a disconnected approval uncertain even if checks fail after dispatch`, async () => {
    const { config, ref, state, writes } = fixture(kind);
    const provider = createChangeProvider({ ...config, authorize: async grant => {
      const send = await config.authorize(grant);
      if (!send) return undefined;
      return async request => {
        const response = await send(request);
        if (request.method === 'POST') {
          state.checks = 'failed';
          throw new Error('synthetic-secret');
        }
        return response;
      };
    } });
    await assert.rejects(provider.approve(await provider.inspect(ref)), error =>
      error instanceof Error && !(error instanceof ChangeWriteRejected) && /平台结果未确认/.test(error.message));
    const confirmed = await provider.inspect(ref);
    assert.equal(confirmed.approvedBy, 'person');
    assert.equal(confirmed.checks, 'failed');
    await assert.rejects(provider.merge(confirmed, 'worker'), ChangeWriteRejected);
    assert.equal(writes.length, 1);
  });

  test(`${kind} rechecks approval, rules, version, authorization and checks before merging`, async () => {
    for (const patch of [
      { head: next }, { base: next }, { target: 'release' }, { approved: false }, { approvedId: '3' },
      { allow: false }, { clean: false }, { rules: false }, { checks: 'unknown' }, { checks: 'failed' },
      { review: false }, { reviewerHead: next }, { redirect: true }, { denied: true },
      ...(kind === 'github' ? [{ approvedHead: next }, { partial: true }] : [{ approvedAt: time }, { retain: true }]),
    ]) {
      const { provider, ref, state, writes } = fixture(kind);
      state.approved = true;
      const facts = await provider.inspect(ref);
      Object.assign(state, patch);
      await assert.rejects(provider.merge(facts, 'worker'), JSON.stringify(patch));
      assert.deepEqual(writes, []);
    }
  });

  test(`${kind} rejects untrusted scope, missing grant and bots`, async () => {
    const { provider, ref, state, human, config, writes } = fixture(kind);
    const change = await provider.inspect(ref);
    assert.throws(() => createChangeProvider({ ...config, humanId: config.executorId }));
    assert.throws(() => createChangeProvider({ ...config, repository: '../app' }));
    assert.throws(() => createChangeProvider({ ...config, gitlabOrigin: 'https://lab.example@other.example/' }));
    await assert.rejects(provider.inspect({ ...ref, number: 8 }));
    await assert.rejects(provider.approve({ ...change, url: 'https://other.example' }));
    state.allow = false;
    await assert.rejects(provider.approve(change));
    state.allow = true;
    human.bot = true;
    human.type = human.__typename = 'Bot';
    await assert.rejects(provider.approve(change));
    state.approved = true;
    await assert.rejects(provider.merge({ ...change, approvedBy: 'person' }, 'worker'));
    await assert.rejects(provider.merge(change, 'other'));
    assert.deepEqual(writes, []);
  });

  test(`${kind} recovers ambiguous writes by inspection without automatic replay`, async () => {
    const { provider, ref, state, writes } = fixture(kind);
    const change = await provider.inspect(ref);
    const uncertain = (error: unknown) => error instanceof Error && !(error instanceof ChangeWriteRejected)
      && !error.message.includes('synthetic-secret') && /尚未确认|平台结果未确认/.test(error.message);
    state.noEffect = true;
    await assert.rejects(provider.approve(change), uncertain);
    state.noEffect = false;
    state.disconnect = true;
    await assert.rejects(provider.approve(change), uncertain);
    const approved = await provider.inspect(ref);
    assert.equal(approved.approvedBy, 'person');
    await assert.rejects(provider.merge(approved, 'worker'), uncertain);
    assert.equal((await provider.inspect(ref)).merged?.sha, next);
    assert.equal(writes.length, 3);
  });

  test(`${kind} requires a live grant even with approval and catches revocation during authorization`, async () => {
    const { ref, state, config, writes } = fixture(kind);
    state.approved = true;
    const provider = createChangeProvider({ ...config, authorize: grant => {
      if (grant.operation === 'merge') state.approved = false;
      return config.authorize(grant);
    } });
    const change = await provider.inspect(ref);
    state.allow = false;
    await assert.rejects(provider.approve(change));
    state.allow = true;
    await assert.rejects(provider.merge(change, 'worker'));
    assert.deepEqual(writes, []);
  });

  test(`${kind} distinguishes another merger and suppresses broker errors`, async () => {
    const { ref, state, config, provider } = fixture(kind);
    state.approved = true;
    state.mergedBy = 5;
    const unsafe = createChangeProvider({ ...config, review() { throw new Error('synthetic-secret'); } });
    assert.equal((await unsafe.inspect(ref)).independentReview, 'unknown');
    const change = await provider.inspect(ref);
    await assert.rejects(provider.merge(change, 'worker'), /尚未确认/);
    assert.ok((await provider.inspect(ref)).merged);
  });

  test(`${kind} sanitizes pre-dispatch failures and rejects an unreviewed input`, async () => {
    const { config, ref, provider, writes } = fixture(kind);
    const change = await provider.inspect(ref);
    const denied = createChangeProvider({ ...config, authorize() { throw new Error('synthetic-secret'); } });
    await assert.rejects(denied.approve(change), error =>
      error instanceof ChangeWriteRejected && !error.message.includes('synthetic-secret') && !error.cause);
    await assert.rejects(provider.approve({ ...change, independentReview: 'unknown' }), ChangeWriteRejected);
    assert.deepEqual(writes, []);
  });

  test(`${kind} checks the report after identity lookup and distinguishes a failed readback`, async () => {
    const { ref, config, state, writes } = fixture(kind);
    let revokeDuringLookup = true;
    const provider = createChangeProvider({ ...config, authorize: async grant => {
      const send = await config.authorize(grant);
      if (!send) return undefined;
      return async request => {
        const response = await send(request);
        if (revokeDuringLookup && request.method === 'GET') state.review = false;
        if (request.method === 'POST') state.unreadable = true;
        return response;
      };
    } });
    const change = await provider.inspect(ref);
    await assert.rejects(provider.approve(change), ChangeWriteRejected);
    assert.equal(writes.length, 0);
    state.review = true;
    revokeDuringLookup = false;
    await assert.rejects(provider.approve(change), error =>
      error instanceof Error && !(error instanceof ChangeWriteRejected));
    assert.equal(writes.length, 1);
  });

  for (const operation of ['approve', 'merge'] as const) {
    test(`${kind} ${operation} rejects changes to the reviewed facts before and during authorization`, async () => {
      for (const during of [true, false]) {
        for (const patch of [
          { review: false }, { report: 'replacement' }, { impact: 'different' }, { title: 'renamed' },
          { unreadable: true }, { reviewerHead: next }, { base: next }, { target: 'release' },
        ]) {
          const { ref, state, config, writes } = fixture(kind);
          state.approved = operation === 'merge';
          const provider = createChangeProvider({ ...config, authorize: grant => {
            if (during) Object.assign(state, patch);
            return config.authorize(grant);
          } });
          const change = await provider.inspect(ref);
          if (!during) Object.assign(state, patch);
          const result = operation === 'approve' ? provider.approve(change) : provider.merge(change, 'worker');
          await assert.rejects(result, ChangeWriteRejected, JSON.stringify(patch));
          assert.deepEqual(writes, []);
        }
      }
    });
  }
}

test('GitHub binds both grants and the merge request to the trusted method only', async () => {
  for (const method of [undefined, 'merge', 'rebase', 'squash'] as const) {
    const { config, ref, writes } = fixture('github');
    const grants: unknown[] = [];
    const binding: Binding = { ...config, githubMergeMethod: method, authorize: grant => {
      grants.push(grant.githubMergeMethod);
      return config.authorize(grant);
    } };
    const provider = createChangeProvider(binding);
    binding.githubMergeMethod = 'merge';
    const override = { githubMergeMethod: 'rebase', merge_method: 'merge' };
    await provider.approve({ ...await provider.inspect(ref), ...override });
    await provider.merge({ ...await provider.inspect(ref), ...override }, 'worker');
    const expected = method ?? 'squash';
    assert.deepEqual(grants, [expected, expected]);
    assert.deepEqual(writes[1].body, { sha: head, merge_method: expected });
  }
});

test('rejects unknown GitHub merge methods and cross-platform configuration', () => {
  const { config } = fixture('github');
  for (const method of ['auto', null, '']) {
    assert.throws(() => createChangeProvider({ ...config, githubMergeMethod: method } as Binding));
  }
  assert.throws(() => createChangeProvider({ ...fixture('gitlab').config, githubMergeMethod: 'merge' }));
});

test('GitLab rejects a title change on the last MR read even with unchanged updated_at', async () => {
  for (const operation of ['approve', 'merge']) {
    const { config, ref, state, writes, path } = fixture('gitlab');
    state.approved = operation === 'merge';
    let readsAfterGrant = 0;
    let granted = false;
    const provider = createChangeProvider({
      ...config,
      authorize: grant => {
        granted = true;
        return config.authorize(grant);
      },
      read: request => {
        if (granted && request.url === path && ++readsAfterGrant === 2) state.title = 'renamed';
        return config.read(request);
      },
    });
    const facts = await provider.inspect(ref);
    const result = operation === 'approve' ? provider.approve(facts) : provider.merge(facts, 'worker');
    await assert.rejects(result, ChangeWriteRejected);
    assert.equal(readsAfterGrant, 2);
    assert.deepEqual(writes, []);
  }
});
