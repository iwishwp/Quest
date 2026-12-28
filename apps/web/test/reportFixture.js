import './dispatchFixture.js';
import { QuestClient } from '@quest/client';

const proto = QuestClient.prototype;
const snapshot = await proto.getSnapshot();
const [task] = snapshot.tasks;
snapshot.tasks.push({ ...task, id: 'two', code: 'T-2', title: '第二任务', description: '第二内容' });
const home = 'assistant-default';
const original = { id: 'msg', taskId: task.id, kind: 'agent', authorName: '实现者', content: '原始依据甲', createdAt: 1 };
snapshot.messagesByTask = {
  old: [original], two: [{ ...original, taskId: 'two', content: '原始依据乙' }],
};
snapshot.assistant.reports = [];
snapshot.messagesByTask.two.push({
  ...original, taskId: 'two', id: 'review', kind: 'approval', content: '原始依据乙',
  approval: { id: 'check', title: '人工核对', description: '核对任务乙结果', status: 'pending', trustTier: 'external' },
});
const ticket = {
  id: 'permit', operationId: 'task.update_status', scopeKind: 'task', targetId: 'two',
  requesterId: 'dev', requesterName: '实现者', requesterKind: 'agent_session', paramsFingerprint: 'abc',
  paramsSummary: { status: 'done', taskId: 'two' }, status: 'pending', createdAt: 2,
};
const decision = {
  id: 'd', kind: 'decision', status: 'open', taskId: 'old', conversationId: 'topic',
  sourceMessageId: 'msg', summary: '选择方案甲', revision: 1, updatedAt: 2, createdAt: 2,
};
const items = [
  { ...decision, id: 'p', kind: 'progress', summary: '编译完成' }, decision,
  { ...decision, id: 'a', kind: 'approval', approvalId: 'check', taskId: 'two', sourceMessageId: 'review', summary: '核对任务乙', conversationId: home },
  { ...decision, id: 'op', kind: 'approval', approvalId: 'permit', taskId: 'two', sourceMessageId: undefined,
    summary: '更新状态', conversationId: undefined },
  { ...decision, id: 'v', kind: 'acceptance', taskId: 'two', summary: '验收乙', conversationId: home },
];
let emit;
const channel = new BroadcastChannel('fixture-reports');
function upsert(report) {
  emit({ type: 'assistant.report_upserted', report });
}
channel.onmessage = ({ data }) => upsert(data);
window.reports = {
  burst() {
    emit({ type: 'assistant.session_upserted', session: { id: 'session', taskId: home, status: 'working' } });
    emit({ type: 'operation_approval.updated', approval: ticket });
    for (const report of [...items, decision]) upsert(report);
  },
  idle() {
    emit({ type: 'assistant.session_upserted', session: { id: 'session', taskId: home, status: 'idle' } });
    const message = { ...original, id: 'batch', taskId: home, kind: 'system', content: '批量提醒' };
    for (let i = 0; i < 2; i++) emit({ type: 'assistant.message_appended', message });
  },
  replay() { upsert(decision); },
  progress() { upsert({ ...items[0], revision: 2, summary: '测试完成' }); },
  reconnect() {
    emit({ type: 'snapshot', snapshot: {
      ...snapshot, operationApprovals: [ticket], assistant: { ...snapshot.assistant, reports: items },
    } });
  },
  unlink() { upsert({ ...items[3], revision: 2, taskId: 'old' }); },
  delay() {
    proto.sendAssistantMessage = () => new Promise((resolve) => { window.release = resolve; });
  },
};
QuestClient.exchangeLocalBootstrap = async () => ({ token: 'synthetic' });
Object.assign(proto, {
  onEvent(fn) { emit = fn; },
  onUnauthorized(fn) { window.reports.revoke = fn; },
  onConnectionState(fn) { fn('connected'); },
  async listOperationApprovals() { return [ticket]; },
  async resolveApproval(taskId, messageId, input) {
    window.calls.push(['task-approval', taskId, messageId, input.approved]);
    upsert({ ...items[2], status: 'resolved', revision: 2, resolution: '同意' });
  },
  async resolveAssistantReport(id, input) {
    window.calls.push(['report', id, input]);
    const report = { ...items.find((r) => r.id === id), revision: 2, status: 'resolved', resolution: input.note ?? '通过' };
    channel.postMessage(report);
    return report;
  },
});
