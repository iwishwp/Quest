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
async function makeTicket(id, conversationId, input, workspace) {
  const { title, description, members, targetRoleId, projectId } = input;
  const requesterId = 'assistant:profile-personal-assistant:' + conversationId;
  const params = workspace ? {
    binding: '1'.repeat(64), workspaceVersion: workspace.version, workspaceMode: workspace.mode,
    title, conversationId, projectId, projectName: '示例项目',
    cwd: workspace.targetPath, sourcePath: workspace.sourcePath,
    ...(workspace.repoRoot ? { repoRoot: workspace.repoRoot } : {}),
    ...(workspace.branch ? { branch: workspace.branch } : {}),
    ...(workspace.baseRef ? { baseRef: workspace.baseRef } : {}),
    ...(workspace.baseCommit ? { baseCommit: workspace.baseCommit } : {}),
    description, members, targetRoleId, recipient: '实现者',
    impact: workspace.riskSummary,
  } : {
    binding: '1'.repeat(64), title, conversationId, projectId, projectName: '示例项目', cwd: 'demo path',
    description, members, targetRoleId, recipient: '实现者',
    impact: '在项目原目录创建任务并唤醒指定成员，成员可见任务内容，可能写入共享目录。',
  };
  const { paramsFingerprint, paramsSummary } = await window.issueFixtureTicket({
    actorId: requesterId, operationId: 'task.create', targetId: projectId, params,
  });
  return {
    id, operationId: 'task.create', requesterKind: 'agent_session', requesterId,
    requesterName: '助理', paramsFingerprint, paramsSummary, status: 'pending',
    scopeKind: 'quest', targetId: projectId, createdAt: Date.now(),
  };
}
window.fixture = {
  update, event,
  async reconnect(mode) {
    const input = {
      sourceMessageId: 'source', clientMsgId: 'long', title: '长标题'.repeat(110) + '标题末尾',
      description: '长正文'.repeat(110) + '必须可见的末行', projectId: 'p',
      members: [{ roleId: 'dev', responsibility: '开发'.repeat(165) + '分工末尾', model: 'model-a', reasoningEffort: 'high' },
        { roleId: 'review', responsibility: '复核' }], targetRoleId: 'dev',
    };
    item = { ...old, id: 'long', approvalId: 'long-ticket', conversationId: 'topic', input,
      status: 'pending_approval', taskId: undefined };
    ticket = await makeTicket(item.approvalId, item.conversationId, input);
    if (mode === 'title-tail') item.input.title += 'different';
    if (mode === 'description-tail') item.input.description += 'different';
    if (mode === 'member-tail') item.input.members[0].responsibility += 'different';
    if (mode === 'masked') {
      ticket.paramsSummary.description = '[REDACTED]';
      item.input.description = '不可泄露的正文';
    }
    if (mode === 'secret-tail') item.input.description += ' Bearer fakeTailValue';
    if (mode === 'member-secret') item.input.members[0].responsibility = 'password=fakeMemberValue';
    if (mode === 'clipped') item.input.description = ticket.paramsSummary.description;
    if (mode === 'missing') item.approvalId = 'another-ticket';
    if (mode === 'ordinary') {
      ticket = { ...ticket, id: 'ordinary', requesterId: 'other', paramsSummary: { title: '普通任务' } };
    }
    emit({ type: 'snapshot', snapshot: {
      ...snapshot, operationApprovals: mode === 'no-ticket' ? [] : [ticket],
      assistant: { ...snapshot.assistant, dispatches: mode === 'unlinked' ? [] : [item] },
    } });
  },
  archive() {
    emit({ type: 'assistant.conversation_upserted', conversation: { ...conversations[1], status: 'archived' } });
  },
  disconnectApi() {
    QuestClient.prototype.requestAssistantDispatch = async () => { throw new Error('测试连接中断'); };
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
    const workspace = input.workspaceMode ? {
      version: 2,
      mode: input.workspaceMode,
      targetPath: 'demo path',
      sourcePath: 'demo path',
      riskSummary: '非 Git 项目，将在项目原目录创建任务并唤醒指定成员，成员可见任务内容，可能写入共享目录。',
    } : undefined;
    item = { id: 'new', approvalId: 'ticket', conversationId, input, ...(workspace ? { workspace } : {}), createdAt: Date.now() };
    ticket = await makeTicket(item.approvalId, conversationId, input, workspace);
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
