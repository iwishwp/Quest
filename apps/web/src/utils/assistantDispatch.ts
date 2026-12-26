import type { AssistantDispatch, AssistantState, DispatchReconciliation } from '@quest/protocol';

export const reconciliationLabels: Record<DispatchReconciliation, string> = {
  confirm_delivered: '人工确认已投递',
  cancel: '人工取消投递',
};

export function upsertDispatch(state: AssistantState, next: AssistantDispatch): AssistantState {
  const items = state.dispatches ?? [];
  const previous = items.find((item) => item.id === next.id);
  // HTTP 回包可能晚于执行事件。同毫秒也不能将终态回退为可执行。
  if (previous && (previous.reconciliation || previous.updatedAt > next.updatedAt ||
    (previous.status !== 'pending_approval' && next.status === 'pending_approval') ||
    (previous.status !== 'pending_approval' && previous.status !== 'dispatching' && next.status === 'dispatching'))) {
    return state;
  }
  return { ...state, dispatches: [next, ...items.filter((item) => item.id !== next.id)] };
}
