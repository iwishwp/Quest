import type {
  AssistantConversation,
  AssistantDispatch,
  AssistantState,
  DispatchReconciliation,
  DispatchWorkspaceMode,
  Project,
} from '@quest/protocol';

export const reconciliationLabels: Record<DispatchReconciliation, string> = {
  confirm_delivered: '人工确认已投递',
  cancel: '人工取消投递',
};

export function resolveTopicDefaultProject(
  conversation: AssistantConversation,
  projects: Project[],
): { preselectedProjectId: string; validLinkedProjects: Project[] } {
  if (conversation.kind !== 'topic') {
    return { preselectedProjectId: '', validLinkedProjects: [] };
  }
  const seen = new Set<string>();
  const validLinkedProjects: Project[] = [];
  for (const id of conversation.projectIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const project = projects.find((p) => p.id === id);
    if (project) validLinkedProjects.push(project);
  }
  return {
    preselectedProjectId: validLinkedProjects.length === 1 ? validLinkedProjects[0].id : '',
    validLinkedProjects,
  };
}

export function defaultWorkspaceModeForProject(project?: Project): DispatchWorkspaceMode | undefined {
  if (!project) return undefined;
  return project.isGitRepo ? 'worktree' : 'shared';
}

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
