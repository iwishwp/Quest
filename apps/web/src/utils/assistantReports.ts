import type { AssistantConversation, AssistantReport, AssistantState } from '@quest/protocol';

export function upsertReport(state: AssistantState, report: AssistantReport, fromResponse = false): AssistantState {
  const reports = state.reports ?? [];
  const old = reports.find((item) => item.id === report.id);
  // 重连后快照可收回可见范围，旧请求不能把已移除的事项带回来。
  if ((!old && fromResponse) || (old && old.revision >= report.revision)) return state;
  return { ...state, reports: [...reports.filter((item) => item.id !== report.id), report] };
}

function latestReports(state: AssistantState) {
  const latest = new Map<string, AssistantReport>();
  for (const report of state.reports ?? []) {
    const old = latest.get(report.id);
    if (!old || report.revision > old.revision) latest.set(report.id, report);
  }
  return latest;
}

export function restoreReportState(previous: AssistantState, snapshot: AssistantState): AssistantState {
  // 快照决定可见范围，同一事项可能已有较新的 HTTP 处理结果。
  if (!snapshot.reports) return snapshot;
  const known = latestReports(previous);
  const reports = [...latestReports(snapshot).values()].map((item) => {
    const old = known.get(item.id);
    return old && old.revision > item.revision ? old : item;
  });
  return { ...snapshot, reports };
}

export function visibleReports(state: AssistantState, conversation: AssistantConversation | null) {
  return [...latestReports(state).values()].filter((item) =>
    conversation && (conversation.kind === 'default' || item.conversationId === conversation.id))
    .sort((a, b) => a.createdAt - b.createdAt);
}
