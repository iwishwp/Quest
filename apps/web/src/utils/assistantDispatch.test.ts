import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantDispatch, AssistantState } from '@quest/protocol';
import { upsertDispatch } from './assistantDispatch';

const state: AssistantState = {
  config: null, conversations: [], capabilities: [], sessions: [], messagesByConversation: {},
};
const pending: AssistantDispatch = {
  id: 'one', conversationId: 'topic', approvalId: 'ticket', status: 'pending_approval',
  input: {
    clientMsgId: 'request', sourceMessageId: 'source', title: 'test', description: 'body',
    projectId: 'project', members: [{ roleId: 'dev' }], targetRoleId: 'dev',
  },
  createdAt: 1, updatedAt: 1,
};

test('a delayed request response or replay cannot reopen a finished dispatch', () => {
  const started = upsertDispatch(state, { ...pending, status: 'dispatching' });
  assert.equal(upsertDispatch(started, pending), started);
  const done = upsertDispatch(started, { ...pending, status: 'dispatched', taskId: 'task', updatedAt: 2 });
  assert.equal(upsertDispatch(done, pending), done);
  assert.equal(upsertDispatch(done, { ...pending, status: 'dispatching', updatedAt: 2 }), done);
  assert.equal(done.dispatches?.length, 1);
  assert.equal(done.dispatches?.[0].taskId, 'task');
});

test('manual decisions survive late interrupted responses at the same timestamp', () => {
  const interrupted = { ...pending, status: 'interrupted' as const, taskId: 'task' };
  const uncertain = upsertDispatch(state, interrupted);
  for (const reconciliation of ['confirm_delivered', 'cancel'] as const) {
    const resolved = upsertDispatch(uncertain, {
      ...interrupted, reconciliation, status: reconciliation === 'cancel' ? 'failed' : 'dispatched',
    });
    assert.equal(resolved.dispatches?.[0].reconciliation, reconciliation);
    assert.equal(upsertDispatch(resolved, interrupted), resolved);
  }
});
