import type { QuestClient } from '@quest/client';
import type { AgentGroupMember, AssistantState, QuestEvent } from '@quest/protocol';

// M3.6.3 并行开发期间的局部契约。共享包合入后改为直接导入。
export interface AssistantDispatchInput {
  clientMsgId: string;
  sourceMessageId: string;
  title: string;
  description: string;
  projectId: string;
  members: AgentGroupMember[];
  targetRoleId: string;
}

export interface AssistantDispatch {
  id: string;
  conversationId: string;
  input: AssistantDispatchInput;
  status: 'pending_approval' | 'dispatching' | 'dispatched' | 'failed' | 'rejected' | 'expired' | 'revoked' | 'interrupted';
  approvalId: string;
  taskId?: string;
  errorCode?: string;
  createdAt: number;
  updatedAt: number;
}

export type DispatchState = AssistantState & { dispatches?: AssistantDispatch[] };
export type DispatchEvent = QuestEvent | { type: 'assistant.dispatch_upserted'; dispatch: AssistantDispatch };

interface DispatchClient {
  requestAssistantDispatch(conversationId: string, input: AssistantDispatchInput): Promise<AssistantDispatch>;
  resumeAssistantDispatch(dispatchId: string): Promise<AssistantDispatch>;
}

export function dispatchClient(client: QuestClient | null): DispatchClient {
  const api: Partial<DispatchClient> | null = client as (QuestClient & Partial<DispatchClient>) | null;
  if (!api || !api.requestAssistantDispatch || !api.resumeAssistantDispatch) {
    throw new Error('当前客户端尚未接入委派接口，请升级后重试。');
  }
  return api as DispatchClient;
}

export function upsertDispatch(state: DispatchState, next: AssistantDispatch): DispatchState {
  const items = state.dispatches ?? [];
  const previous = items.find((item) => item.id === next.id);
  // HTTP 回包可能晚于执行事件。同毫秒也不能将终态回退为可执行。
  if (previous && (previous.updatedAt > next.updatedAt ||
    (previous.status !== 'pending_approval' && next.status === 'pending_approval') ||
    (previous.status !== 'pending_approval' && previous.status !== 'dispatching' && next.status === 'dispatching'))) {
    return state;
  }
  return { ...state, dispatches: [next, ...items.filter((item) => item.id !== next.id)] };
}
