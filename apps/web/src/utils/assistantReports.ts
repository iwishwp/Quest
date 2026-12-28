import type { AssistantConversation, AssistantState, QuestEvent } from '@quest/protocol';
import type { QuestClient } from '@quest/client';

// 临时兼容尚未导出回报契约的共享包。缺少能力时不自行拼接 HTTP 请求。
export interface AssistantReport {
  id: string;
  kind: 'progress' | 'approval' | 'decision' | 'acceptance';
  status: 'open' | 'resolved' | 'superseded';
  taskId?: string;
  conversationId?: string;
  sourceMessageId?: string;
  approvalId?: string;
  summary: string;
  createdAt: number;
  updatedAt: number;
  revision: number;
  resolution?: string;
}
export interface ReportInput {
  clientMsgId: string;
  expectedRevision: number;
  action: 'decide' | 'accept' | 'request_changes';
  note?: string;
}
export type ReportState = AssistantState & { reports?: AssistantReport[] };
export type ReportClient = QuestClient & {
  resolveAssistantReport?: (id: string, input: ReportInput) => Promise<AssistantReport>;
};
export type AssistantEvent = QuestEvent | { type: 'assistant.report_upserted'; report: AssistantReport };

export function upsertReport(state: ReportState, report: AssistantReport, fromResponse = false): ReportState {
  const reports = state.reports ?? [];
  const old = reports.find((item) => item.id === report.id);
  // 重连后快照可收回可见范围，旧请求不能把已移除的事项带回来。
  if ((!old && fromResponse) || (old && old.revision >= report.revision)) return state;
  return { ...state, reports: [...reports.filter((item) => item.id !== report.id), report] };
}

export function visibleReports(state: ReportState, conversation: AssistantConversation | null) {
  const latest = new Map<string, AssistantReport>();
  for (const report of state.reports ?? []) {
    const old = latest.get(report.id);
    if (!old || report.revision > old.revision) latest.set(report.id, report);
  }
  return [...latest.values()].filter((item) =>
    conversation && (conversation.kind === 'default' || item.conversationId === conversation.id))
    .sort((a, b) => a.createdAt - b.createdAt);
}
