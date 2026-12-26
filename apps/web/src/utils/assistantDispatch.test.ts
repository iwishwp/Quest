import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchClient, upsertDispatch, type AssistantDispatch, type DispatchState } from './assistantDispatch';

const state: DispatchState = {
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

test('a missing client never reports a successful request', () => {
  assert.throws(() => dispatchClient(null), /尚未接入/);
});
