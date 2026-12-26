import type {
  OperationApprovalTicket,
  OperationDefinition,
  Project,
  Task,
} from '@quest/protocol';
import { RefreshCw, ShieldAlert, X } from 'lucide-react';
import { useState } from 'react';
import type { DesktopSystemAuthStatus } from '../utils/desktopBridge';
import { sortOperationApprovals } from '../utils/operationApprovals';
import { OperationApprovalCard } from './OperationApprovalCard';

interface ApprovalSidePanelProps {
  approvals: OperationApprovalTicket[];
  definitions: OperationDefinition[];
  tasks: Task[];
  projects: Project[];
  desktopAuthStatus: DesktopSystemAuthStatus | null;
  resolvingIds: Set<string>;
  feedbackById: Record<string, { kind: 'info' | 'error'; message: string }>;
  syncNotice: string | null;
  refreshing: boolean;
  onRefresh: () => Promise<void>;
  onResolve: (approvalId: string, approved: boolean, note?: string) => Promise<void>;
  onRevoke?: (approvalId: string, note?: string) => Promise<void>;
  onSelectTask?: (taskId: string) => void;
  onClose?: () => void;
  embedded?: boolean;
}

export function ApprovalSidePanel({
  approvals,
  definitions,
  tasks,
  projects,
  desktopAuthStatus,
  resolvingIds,
  feedbackById,
  syncNotice,
  refreshing,
  onRefresh,
  onResolve,
  onRevoke,
  onSelectTask,
  onClose,
  embedded = false,
}: ApprovalSidePanelProps) {
  const [filter, setFilter] = useState<'pending' | 'all'>('pending');

  const sorted = sortOperationApprovals(approvals);
  const pendingCount = sorted.filter((t) => t.status === 'pending').length;
  const visible = filter === 'pending' ? sorted.filter((t) => t.status === 'pending') : sorted;

  return (
    <section
      aria-label="待处理审批"
      data-approval-side-panel="true"
      className={
        embedded
          ? 'flex flex-col gap-2.5'
          : 'w-[360px] max-w-[90vw] shrink-0 h-full bg-surface-panel border-l border-divider flex flex-col'
      }
    >
      {/* Header */}
      <div
        className={`flex items-center justify-between gap-2 ${
          embedded ? '' : 'px-4 py-3 border-b border-divider bg-surface-chrome'
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <ShieldAlert
            className={`w-4 h-4 shrink-0 ${pendingCount > 0 ? 'text-accent' : 'text-content-secondary'}`}
          />
          <h3 className="text-xs font-medium text-content-primary truncate">
            待处理审批
          </h3>
          <span
            className={`px-1.5 py-0.5 rounded-md text-[11px] font-mono ${
              pendingCount > 0
                ? 'bg-brand-subtle text-accent font-medium'
                : 'bg-surface-subtle text-content-tertiary'
            }`}
          >
            {pendingCount}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void onRefresh()}
            disabled={refreshing}
            aria-label="刷新审批列表"
            title="刷新审批列表"
            className="p-1 rounded-btn text-content-secondary hover:text-content-primary hover:bg-surface-subtle disabled:opacity-40"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label="收起待处理审批"
              title="收起待处理审批"
              className="p-1 rounded-btn text-content-secondary hover:text-content-primary hover:bg-surface-subtle"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          ) : null}
        </div>
      </div>

      {/* Filter & Explanation */}
      <div className={`flex flex-col gap-2 ${embedded ? '' : 'px-4 pt-3'}`}>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setFilter('pending')}
            className={`px-2 py-1 rounded-md text-[11px] border border-divider ${
              filter === 'pending'
                ? 'bg-brand-subtle text-content-primary font-medium'
                : 'bg-surface-bg text-content-secondary hover:text-content-primary'
            }`}
          >
            待批准 ({pendingCount})
          </button>
          <button
            type="button"
            onClick={() => setFilter('all')}
            className={`px-2 py-1 rounded-md text-[11px] border border-divider ${
              filter === 'all'
                ? 'bg-brand-subtle text-content-primary font-medium'
                : 'bg-surface-bg text-content-secondary hover:text-content-primary'
            }`}
          >
            全部记录 ({sorted.length})
          </button>
        </div>

        {syncNotice ? (
          <div
            role="alert"
            className="rounded-md border border-divider bg-surface-subtle px-2.5 py-1.5 text-[11px] text-content-secondary"
          >
            {syncNotice}
          </div>
        ) : null}
      </div>

      {/* Cards List */}
      <div
        className={
          embedded
            ? 'flex flex-col gap-2.5'
            : 'flex-1 overflow-y-auto px-4 py-3 flex flex-col gap-2.5'
        }
      >
        {visible.length === 0 ? (
          <div className="rounded-card border border-divider bg-surface-card px-3 py-4 text-center text-xs text-content-tertiary">
            {filter === 'pending'
              ? '当前没有待批准的 Agent 操作申请。'
              : '暂无审批记录。'}
          </div>
        ) : (
          visible.map((ticket) => (
            <OperationApprovalCard
              key={ticket.id}
              ticket={ticket}
              definitions={definitions}
              tasks={tasks}
              projects={projects}
              desktopAuthStatus={desktopAuthStatus}
              resolving={resolvingIds.has(ticket.id)}
              feedback={feedbackById[ticket.id] ?? null}
              compact={embedded}
              onResolve={onResolve}
              onRevoke={onRevoke}
              onSelectTask={onSelectTask}
            />
          ))
        )}
      </div>
    </section>
  );
}
