import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantConversation } from '@quest/protocol';
import { type AssistantReport, type ReportState, restoreReportState, upsertReport, visibleReports } from './assistantReports';

const empty: ReportState = {
  config: null, conversations: [], capabilities: [], sessions: [], messagesByConversation: {},
};
const report: AssistantReport = {
  id: 'a', kind: 'decision', status: 'open', taskId: 'one', conversationId: 'topic',
  summary: '等待决定', revision: 1, createdAt: 1, updatedAt: 1,
};
const topic = { kind: 'topic', id: 'topic' } as AssistantConversation;
const home = { kind: 'default', id: 'default' } as AssistantConversation;

test('重复事件和迟到响应不会恢复已办事项或已收回的回报', () => {
  const state = upsertReport(empty, report);
  assert.equal(upsertReport(state, report), state);
  const done = upsertReport(state, { ...report, status: 'resolved', revision: 3 });
  assert.equal(upsertReport(done, { ...report, revision: 2 }, true), done);
  assert.equal(upsertReport(empty, report, true), empty);
});

test('先按版本去重再过滤专题，默认对话按时间汇总同一份待办与历史', () => {
  const latest = { ...report, revision: 2, conversationId: 'elsewhere' };
  const other = { ...report, id: 'b', createdAt: 2 };
  const state = { ...empty, reports: [other, latest, report] };
  assert.deepEqual(visibleReports(state, home), [latest, other]);
  assert.deepEqual(visibleReports(state, topic), [other]);
  assert.deepEqual(visibleReports(state, null), []);
});

test('旧快照不回退已处理状态，未列出的事项和旧服务不保留先前回报', () => {
  const done = { ...report, status: 'resolved' as const, revision: 2 };
  const previous = { ...empty, reports: [done, { ...report, id: 'removed' }] };
  assert.deepEqual(restoreReportState(previous, { ...empty, reports: [report] }).reports, [done]);
  assert.equal(restoreReportState(previous, empty).reports, undefined);
});
