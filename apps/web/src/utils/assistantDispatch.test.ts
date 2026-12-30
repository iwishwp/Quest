import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantConversation, AssistantDispatch, AssistantState, Project } from '@quest/protocol';
import {
  defaultWorkspaceModeForProject,
  resolveTopicDefaultProject,
  upsertDispatch,
} from './assistantDispatch';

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


const gitProject: Project = {
  id: 'proj-git', name: 'Git项目', rootPath: '/repo/git', isGitRepo: true, createdAt: 1, updatedAt: 1,
};
const plainProject: Project = {
  id: 'proj-plain', name: '非Git项目', rootPath: '/repo/plain', isGitRepo: false, createdAt: 1, updatedAt: 1,
};

function makeConv(kind: 'default' | 'topic', projectIds: string[]): AssistantConversation {
  return {
    id: kind === 'default' ? 'assistant-default' : 'topic-1',
    kind, title: '测试', projectIds, status: 'active', createdAt: 1, updatedAt: 1,
  };
}

test('topic with exactly one valid linked project preselects it; multiple or zero projects do not guess', () => {
  const single = resolveTopicDefaultProject(makeConv('topic', ['proj-git']), [gitProject, plainProject]);
  assert.equal(single.preselectedProjectId, 'proj-git');
  assert.equal(single.validLinkedProjects.length, 1);

  const oneValidOneRemoved = resolveTopicDefaultProject(
    makeConv('topic', ['removed-id', 'proj-plain', 'proj-plain']),
    [gitProject, plainProject],
  );
  assert.equal(oneValidOneRemoved.preselectedProjectId, 'proj-plain');
  assert.equal(oneValidOneRemoved.validLinkedProjects.length, 1);

  const multi = resolveTopicDefaultProject(
    makeConv('topic', ['proj-git', 'proj-plain']),
    [gitProject, plainProject],
  );
  assert.equal(multi.preselectedProjectId, '');
  assert.equal(multi.validLinkedProjects.length, 2);

  const none = resolveTopicDefaultProject(makeConv('topic', []), [gitProject, plainProject]);
  assert.equal(none.preselectedProjectId, '');

  const defConv = resolveTopicDefaultProject(makeConv('default', ['proj-git']), [gitProject]);
  assert.equal(defConv.preselectedProjectId, '');
});

test('Git project defaults to worktree mode and non-Git project defaults to shared mode', () => {
  assert.equal(defaultWorkspaceModeForProject(gitProject), 'worktree');
  assert.equal(defaultWorkspaceModeForProject(plainProject), 'shared');
  assert.equal(defaultWorkspaceModeForProject(undefined), undefined);
});
