import { QuestClient } from '@quest/client';

sessionStorage.setItem('quest.humanToken', 'fixture');
sessionStorage.setItem('quest.activeView', 'assistant');
sessionStorage.setItem('quest.activeAssistantConvId', 'assistant-default');
const roles = [
  { id: 'dev', name: '实现者', runtimeKind: 'codex' },
  { id: 'review', name: '核查员', runtimeKind: 'acp' },
];
const conversations = ['assistant-default', 'topic', 'archive'].map((id, index) => ({
  id, title: ['长期讨论', '专题甲', '存档乙'][index], projectIds: [],
  kind: index ? 'topic' : 'default', status: index === 2 ? 'archived' : 'active',
}));
const messagesByConversation = Object.fromEntries(conversations.map(({ id }) => [id, [
  { id: 'private', kind: 'user', authorName: '用户', content: '其他私聊', createdAt: 1 },
  { id: 'source', kind: 'agent', authorName: '助理', content: id + ' 方案', createdAt: 2,
    quotes: [{ messageId: 'private', authorName: '用户', excerpt: '其他私聊' }] },
]]));
const task = {
  id: 'old', code: 'T-1', projectId: 'p', title: '历史任务', description: '历史内容',
  status: 'done', participants: [], steps: [], artifacts: [], tags: [], createdAt: 1, updatedAt: 1,
};
const old = {
  id: 'archive', conversationId: 'archive', input: {
    title: '历史委派', description: '旧说明', projectId: 'p', members: [{ roleId: 'dev' }], targetRoleId: 'dev',
  }, status: 'dispatched', taskId: 'old', approvalId: 'archive', createdAt: 1, updatedAt: 1,
};
const snapshot = {
  projects: [{ id: 'p', name: '示例项目', rootPath: 'demo path' }],
  tasks: [task], links: [], roles, sessions: [], bridges: [], messagesByTask: {},
  assistant: {
    config: { profile: { name: '助理', runtimeKind: 'codex' } }, capabilities: [],
    conversations, messagesByConversation, sessions: [], dispatches: [old],
  },
};
let emit;
let item;
let ticket;
const calls = window.calls = [];
function update(status) {
  ticket = { ...ticket, status, resolvedAt: Date.now() };
  emit({ type: 'operation_approval.updated', approval: ticket });
  return ticket;
}
function event(status, patch = {}) {
  item = { ...item, status, ...patch, updatedAt: Date.now() };
  emit({ type: 'assistant.dispatch_upserted', dispatch: item });
  return item;
}
window.fixture = {
  update, event,
  archive() {
    emit({ type: 'assistant.conversation_upserted', conversation: { ...conversations[1], status: 'archived' } });
  },
  disconnectApi() {
    delete QuestClient.prototype.requestAssistantDispatch;
  },
  failSession() {
    emit({ type: 'session.upserted', session: {
      id: 'dev-session', taskId: 'new', roleId: 'dev', status: 'error', statusDetail: '运行时中止',
    } });
  },
};
Object.assign(QuestClient.prototype, {
  connect() {},
  onEvent(handler) { emit = handler; },
  async getSnapshot() { return snapshot; },
  async getAgentAvailability() { return []; },
  async getFileTree() { return []; },
  async getGitDiff() { return { diff: "" }; },
  async listOperations() { return []; },
  async listProfiles() { return []; },
  async listOperationApprovals() { return ticket ? [ticket] : []; },
  async getAssistantModels() { return { models: [] }; },
  async getRoleModels() { return { models: [] }; },
  async sendAssistantMessage(id, input) { calls.push(['chat', id, input]); },
  async requestAssistantDispatch(conversationId, input) {
    calls.push(['request', conversationId, input]);
    item = { id: 'new', approvalId: 'ticket', conversationId, input, createdAt: Date.now() };
    ticket = {
      id: 'ticket', operationId: 'task.create', requesterKind: 'human', requesterId: 'fixture',
      requesterName: '用户', paramsSummary: { title: input.title }, paramsFingerprint: 'fixture',
      scopeKind: 'project', targetId: 'p', createdAt: Date.now(),
    };
    event('pending_approval');
    update('pending');
    return item;
  },
  async resolveOperationApproval(id, { approved }) {
    calls.push(['resolve', id, approved]);
    return update(approved ? 'approved' : 'rejected');
  },
  async revokeOperationApproval(id) {
    calls.push(['revoke', id]);
    return update('revoked');
  },
  async resumeAssistantDispatch(id) {
    calls.push(['resume', id]);
    await new Promise((resolve) => { window.fixture.finish = resolve; });
    emit({ type: 'task.upserted', task: {
      ...task, id: 'new', code: 'T-2', title: item.input.title, description: item.input.description,
      status: 'in_progress', steps: [{ id: 'one', title: '第一步', status: 'done' }],
    } });
    return event('dispatched', { taskId: 'new' });
  },
});
