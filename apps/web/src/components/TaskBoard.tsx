import type { AgentRole, AgentSession, Task, TaskLink, TaskStatus } from '@quest/protocol';
import { GitPullRequest, SlidersHorizontal } from 'lucide-react';
import { useState } from 'react';
import { resolveParticipantDisplayName, resolveRoleDisplayName } from '../utils/agentDisplay';

interface TaskBoardProps {
  tasks: Task[];
  links: TaskLink[];
  roles: AgentRole[];
  sessions: AgentSession[];
  onSelectTask: (taskId: string) => void;
  onOpenNewTask: () => void;
}

const COLUMNS: Array<{ status: TaskStatus; title: string; dotClass: string }> = [
  { status: 'todo', title: '待开始', dotClass: 'bg-content-tertiary' },
  { status: 'in_progress', title: '进行中', dotClass: 'bg-info' },
  { status: 'waiting_human', title: '待我确认', dotClass: 'bg-accent' },
  { status: 'done', title: '已完成', dotClass: 'bg-success' },
];

export function TaskBoard({ tasks, links, roles, sessions, onSelectTask, onOpenNewTask }: TaskBoardProps) {
  const [viewMode, setViewMode] = useState<'board' | 'list'>('board');

  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const getChainSummary = (taskId: string): string | null => {
    const upstream = links.filter((l) => l.toTaskId === taskId).map((l) => taskById.get(l.fromTaskId)?.code).filter(Boolean);
    const downstream = links.filter((l) => l.fromTaskId === taskId).map((l) => taskById.get(l.toTaskId)?.code).filter(Boolean);
    const parts: string[] = [];
    if (upstream.length > 0) parts.push(`↳ 来自 ${upstream.join(', ')}`);
    if (downstream.length > 0) parts.push(`→ 派生 ${downstream.join(', ')}`);
    return parts.length > 0 ? parts.join(' · ') : null;
  };

  return (
    <div className="flex-1 h-full overflow-y-auto bg-surface-bg">
      <div className="max-w-6xl mx-auto w-full px-4 md:px-6 lg:px-8 pt-8 pb-16">
        <div className="flex flex-wrap items-center gap-3 mb-1">
          <h2 className="text-lg font-medium text-content-primary">任务总览</h2>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setViewMode('board')}
              className={`px-2.5 py-1 rounded-md text-xs border border-divider transition-opacity duration-150 ${
                viewMode === 'board'
                  ? 'bg-brand-subtle text-content-primary font-medium'
                  : 'bg-surface-subtle text-content-secondary hover:text-content-primary'
              }`}
            >
              看板视图
            </button>
            <button
              type="button"
              onClick={() => setViewMode('list')}
              className={`px-2.5 py-1 rounded-md text-xs border border-divider transition-opacity duration-150 ${
                viewMode === 'list'
                  ? 'bg-brand-subtle text-content-primary font-medium'
                  : 'bg-surface-subtle text-content-secondary hover:text-content-primary'
              }`}
            >
              列表视图
            </button>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={onOpenNewTask}
              className="flex items-center gap-1.5 border border-divider rounded-btn px-3 py-1.5 text-sm text-content-secondary hover:text-content-primary bg-surface-bg"
            >
              <GitPullRequest className="w-3.5 h-3.5" />
              <span>新建任务</span>
            </button>
            <span className="hidden sm:flex items-center gap-1.5 border border-divider rounded-btn px-3 py-1.5 text-xs text-content-secondary">
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>{tasks.length} 个任务</span>
            </span>
          </div>
        </div>
        <p className="text-sm text-content-secondary mb-4">
          每个 Task 是一个人机协作组，支持通过任务链表连接上游意图与下游开发；点击卡片居中悬浮展开详情。
        </p>

        {viewMode === 'board' ? (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
            {COLUMNS.map((col) => {
              const colTasks = tasks.filter((t) => t.status === col.status);
              return (
                <div
                  key={col.status}
                  className="bg-surface-panel border border-divider rounded-card p-2.5 flex flex-col gap-2.5 min-h-[320px]"
                >
                  <div className="flex items-center justify-between px-1 py-0.5">
                    <span className="text-xs font-medium text-content-primary">{col.title}</span>
                    <span className="text-xs font-mono text-content-tertiary">{colTasks.length}</span>
                  </div>
                  {colTasks.map((t) => {
                    const doneSteps = t.steps.filter((s) => s.status === 'done').length;
                    const chainSummary = getChainSummary(t.id);
                    const memberNames =
                      t.participants.length > 0
                        ? t.participants
                            .map((p) =>
                              p.type === 'agent_role'
                                ? resolveParticipantDisplayName(p.id, p.name, roles)
                                : p.name,
                            )
                            .join(' · ')
                        : sessions
                            .filter((s) => s.taskId === t.id)
                            .map((s) => resolveRoleDisplayName(s.roleId, s.roleName, roles))
                            .join(' · ') || '未指派';
                    const highlight = t.status === 'waiting_human';
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => onSelectTask(t.id)}
                        className={`text-left w-full bg-surface-card rounded-card p-3 border transition-colors duration-150 flex flex-col gap-2 ${
                          highlight
                            ? 'border-content-primary'
                            : 'border-divider hover:border-content-secondary/40'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-1.5 flex-wrap text-xs font-mono text-content-secondary">
                            <span className={`w-1.5 h-1.5 rounded-full ${col.dotClass}`} />
                            {t.code}
                            {t.tags.map((tag) => (
                              <span
                                key={tag}
                                className="px-1.5 py-0.5 rounded-md text-[10px] font-sans bg-surface-subtle text-content-secondary border border-divider"
                              >
                                {tag}
                              </span>
                            ))}
                          </span>
                          <span className="text-[11px] font-mono text-content-secondary shrink-0">
                            {doneSteps}/{t.steps.length}
                          </span>
                        </div>
                        <div className="text-sm font-medium text-content-primary leading-snug">{t.title}</div>
                        <div className="text-[11px] text-content-secondary truncate">{memberNames}</div>
                        {chainSummary || t.worktree ? (
                          <div className="text-[11px] font-mono text-content-tertiary truncate">
                            {[chainSummary, t.worktree && !t.worktree.archived ? `wt: ${t.worktree.branch}` : null]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {tasks.map((t) => {
              const col = COLUMNS.find((c) => c.status === t.status) ?? COLUMNS[0];
              const doneSteps = t.steps.filter((s) => s.status === 'done').length;
              const chainSummary = getChainSummary(t.id);
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onSelectTask(t.id)}
                  className="text-left w-full bg-surface-card border border-divider hover:border-content-secondary/40 rounded-card px-4 py-3 flex items-center justify-between gap-4"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className={`w-2 h-2 rounded-full shrink-0 ${col.dotClass}`} />
                    <span className="text-xs font-mono text-content-secondary shrink-0">{t.code}</span>
                    {t.tags.map((tag) => (
                      <span
                        key={tag}
                        className="px-1.5 py-0.5 rounded-md text-[11px] bg-surface-subtle text-content-secondary border border-divider shrink-0"
                      >
                        {tag}
                      </span>
                    ))}
                    <span className="text-sm font-medium text-content-primary truncate">{t.title}</span>
                    {chainSummary ? (
                      <span className="hidden md:inline text-xs font-mono text-content-tertiary shrink-0">
                        {chainSummary}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-3 shrink-0 text-xs text-content-secondary">
                    <span className="font-mono">
                      {doneSteps}/{t.steps.length}
                    </span>
                    <span>{col.title}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
