import type {
  OperationApprovalTicket,
  OperationDefinition,
  Project,
  Task,
} from '@quest/protocol';
import {
  AlertTriangle,
  Ban,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  KeyRound,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useState } from 'react';
import type { DesktopSystemAuthStatus } from '../utils/desktopBridge';
import {
  formatApprovalParamsSummary,
  type DispatchReview,
  getApprovalBlockers,
  isAssistantDispatchTicket,
  redactDispatchText,
  getApprovalStatusMeta,
  getCredentialGuidance,
  getOperationDisplayMeta,
  getRequesterKindLabel,
  isCredentialRelatedFailure,
  redactSensitiveText,
  resolveApprovalTargetSummary,
} from '../utils/operationApprovals';

export interface OperationApprovalCardProps {
  ticket: OperationApprovalTicket;
  dispatchReview?: DispatchReview;
  definitions?: OperationDefinition[];
  tasks: Task[];
  projects: Project[];
  desktopAuthStatus: DesktopSystemAuthStatus | null;
  resolving: boolean;
  feedback?: { kind: 'info' | 'error'; message: string } | null;
  compact?: boolean;
  onResolve: (approvalId: string, approved: boolean, note?: string) => Promise<void>;
  onRevoke?: (approvalId: string, note?: string) => Promise<void>;
  onSelectTask?: (taskId: string) => void;
}

function formatShortTime(ts?: number): string {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

function formatDateTime(ts?: number): string {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleString([], {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export function OperationApprovalCard({
  ticket,
  dispatchReview,
  definitions,
  tasks,
  projects,
  desktopAuthStatus,
  resolving,
  feedback,
  compact = false,
  onResolve,
  onRevoke,
  onSelectTask,
}: OperationApprovalCardProps) {
  const [note, setNote] = useState('');
  const [showNoteInput, setShowNoteInput] = useState(false);
  const [revokeNote, setRevokeNote] = useState('');
  const [showRevokeNoteInput, setShowRevokeNoteInput] = useState(false);
  const [showCredentialHelp, setShowCredentialHelp] = useState(false);

  const isDispatch = Boolean(dispatchReview) || isAssistantDispatchTicket(ticket);
  const dispatchMode = dispatchReview?.dispatch.workspace?.mode ??
    (ticket.paramsSummary?.workspaceMode === 'worktree' ? 'worktree'
      : ticket.paramsSummary?.workspaceMode === 'shared' ? 'shared' : undefined);
  const opMeta = isDispatch ? {
    title: '个人助理委派任务',
    impact: dispatchMode === 'worktree'
      ? '批准后仍需核对方案并点击「继续派发」。届时将在独立 Git Worktree 创建任务，仅向收件人投递并启动该 Agent；创建失败不会回落主目录。'
      : '批准后仍需核对方案并点击「继续派发」。届时将在项目原目录创建任务，仅向收件人投递并启动该 Agent。任务成员可见任务内容，Agent 可能写入共享目录。',
    mayRequireCredentials: false,
  } : getOperationDisplayMeta(ticket.operationId, definitions);
  const statusMeta = getApprovalStatusMeta(ticket.status);
  const target = isDispatch ? undefined : resolveApprovalTargetSummary(ticket, tasks, projects);
  const params = isDispatch ? [] : formatApprovalParamsSummary(ticket.paramsSummary);
  const approvalBlockers = statusMeta.isActionable ? getApprovalBlockers(ticket, dispatchReview) : [];
  const approveBlocked = approvalBlockers.length > 0;
  const credentialFailure = ticket.status === 'failed' && isCredentialRelatedFailure(ticket.note);
  const needsCredentialNotice = opMeta.mayRequireCredentials || credentialFailure;
  const credentialGuidance = needsCredentialNotice ? getCredentialGuidance(desktopAuthStatus) : null;
  const redact = isDispatch ? redactDispatchText : redactSensitiveText;
  const sanitizedNote = ticket.note ? redact(ticket.note) : undefined;
  const safeRequesterName = redact(ticket.requesterName);
  const safeRequesterId = redact(ticket.requesterId);
  const fingerprintPreview = ticket.paramsFingerprint.slice(0, 12);

  const statusUpdatedAt = ticket.revokedAt ?? ticket.expiredAt ?? ticket.resolvedAt;
  const canRevoke = ticket.status === 'approved' && Boolean(onRevoke);

  const handleAction = async (approved: boolean) => {
    if (resolving || !statusMeta.isActionable) return;
    if (approved && approveBlocked) return;
    const trimmed = note.trim();
    await onResolve(ticket.id, approved, trimmed || undefined);
    setNote('');
    setShowNoteInput(false);
  };

  const handleRevoke = async () => {
    if (resolving || !canRevoke || !onRevoke) return;
    const trimmed = revokeNote.trim();
    await onRevoke(ticket.id, trimmed || undefined);
    setRevokeNote('');
    setShowRevokeNoteInput(false);
  };

  return (
    <article
      data-approval-card={ticket.id}
      data-approval-status={ticket.status}
      aria-label={`操作审批：${opMeta.title}`}
      className={`bg-surface-card border border-divider rounded-card flex flex-col gap-2.5 ${
        compact ? 'p-3' : 'p-3.5'
      }`}
    >
      {/* Header: Operation title + Status badge */}
      <div className="flex items-start justify-between gap-2 min-w-0">
        <div className="flex items-start gap-2 min-w-0">
          <span
            className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${statusMeta.dotClass}`}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <div className="text-sm font-medium text-content-primary leading-snug break-words">
              {opMeta.title}
            </div>
            <div className="text-[11px] font-mono text-content-tertiary truncate" title={ticket.operationId}>
              {ticket.operationId} · {ticket.id}
            </div>
          </div>
        </div>
        <span
          className={`shrink-0 px-2 py-0.5 rounded-md text-[11px] font-medium ${statusMeta.badgeClass}`}
        >
          {statusMeta.label}
        </span>
      </div>

      {/* Trusted Requester & Target metadata */}
      <div className="grid grid-cols-1 gap-1.5 rounded-md bg-surface-subtle border border-divider/70 px-2.5 py-2 text-xs">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <span className="text-content-tertiary shrink-0">可信申请者</span>
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="px-1.5 py-0.5 rounded-md bg-surface-card border border-divider text-[10px] text-content-secondary shrink-0">
              {getRequesterKindLabel(ticket.requesterKind)}
            </span>
            <span className="text-content-primary font-medium truncate" title={safeRequesterId}>
              {safeRequesterName}
            </span>
          </div>
        </div>
        {target ? <div className="flex items-center justify-between gap-2 min-w-0">
          <span className="text-content-tertiary shrink-0">目标对象</span>
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="px-1.5 py-0.5 rounded-md bg-surface-card border border-divider text-[10px] text-content-secondary shrink-0">
              {target.scopeLabel}
            </span>
            {target.isTaskless ? (
              <span className="px-1.5 py-0.5 rounded-md bg-surface-card border border-divider text-[10px] text-content-tertiary shrink-0">
                无关联任务
              </span>
            ) : null}
            {target.linkedTaskId && onSelectTask ? (
              <button
                type="button"
                onClick={() => onSelectTask(target.linkedTaskId!)}
                className="text-content-primary underline decoration-divider hover:decoration-content-primary truncate text-left"
                title={target.targetLabel}
              >
                {target.targetLabel}
              </button>
            ) : (
              <span className="text-content-primary truncate" title={target.targetLabel}>
                {target.targetLabel}
              </span>
            )}
          </div>
        </div> : null}
        {target?.targetSubLabel ? (
          <div className="text-[11px] font-mono text-content-tertiary truncate" title={target.targetSubLabel}>
            {target.targetSubLabel}
          </div>
        ) : null}
      </div>

      {/* Parameter Summary (redacted + bound to fingerprint) */}
      {params.length > 0 ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2 text-[11px] text-content-tertiary">
            <span>参数摘要（已绑定当前申请）</span>
            <span className="font-mono" title={`参数指纹：${ticket.paramsFingerprint}`}>
              #{fingerprintPreview}
            </span>
          </div>
          <dl className="rounded-md bg-surface-code border border-divider px-2.5 py-2 flex flex-col gap-1 text-xs">
            {params.map((entry) => (
              <div key={entry.key} className="flex items-baseline gap-2 min-w-0">
                <dt className="text-content-tertiary shrink-0">{entry.label}：</dt>
                <dd
                  className={`font-mono text-[11px] break-all min-w-0 ${
                    entry.redacted ? 'text-accent' : 'text-content-primary'
                  }`}
                >
                  {entry.value}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 text-[11px] text-content-tertiary">
          <span>{dispatchReview ? '委派审批票据' : isDispatch ? '完整方案见个人助理的「委派记录」' : '参数摘要：无额外参数'}</span>
          <span className="font-mono" title={`参数指纹：${ticket.paramsFingerprint}`}>
            #{fingerprintPreview}
          </span>
        </div>
      )}

      {/* Impact & Status Semantic Explanation */}
      <div className="flex flex-col gap-1 text-xs leading-relaxed">
        <p className="text-content-secondary">
          <span className="font-medium text-content-primary">影响：</span>
          {opMeta.impact}
        </p>
        <p className="text-[11px] text-content-tertiary">
          {statusMeta.detail}
          {statusUpdatedAt ? `（更新于 ${formatShortTime(statusUpdatedAt)}）` : ''}
        </p>
        {ticket.status === 'approved' && ticket.expiresAt ? (
          <div className="inline-flex items-center gap-1 text-[11px] text-content-secondary font-mono">
            <Clock className="w-3 h-3 text-info shrink-0" />
            <span>有效期至 {formatDateTime(ticket.expiresAt)}（满 24 小时未开始执行将自动过期）</span>
          </div>
        ) : null}
        {sanitizedNote ? (
          <div
            role={ticket.status === 'failed' ? 'alert' : undefined}
            className={`rounded-md border border-divider px-2.5 py-1.5 text-[11px] break-words ${
              ticket.status === 'failed'
                ? 'bg-danger-light text-danger'
                : 'bg-surface-subtle text-content-secondary'
            }`}
          >
            {ticket.status === 'failed' ? '执行失败原因：' : '审批备注：'}
            {sanitizedNote}
          </div>
        ) : null}
      </div>

      {/* Trusted System Credential Guidance (NO plaintext password/token input) */}
      {credentialGuidance ? (
        <div className="rounded-md border border-divider bg-surface-subtle px-2.5 py-2 flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0 text-xs font-medium text-content-primary">
              <KeyRound className="w-3.5 h-3.5 text-accent shrink-0" />
              <span className="truncate">
                受保护系统凭据说明（{credentialGuidance.platformLabel}）
              </span>
            </div>
            <button
              type="button"
              onClick={() => setShowCredentialHelp((v) => !v)}
              aria-expanded={showCredentialHelp}
              className="inline-flex items-center gap-1 text-[11px] text-content-secondary hover:text-content-primary shrink-0"
            >
              <span>{showCredentialHelp ? '收起指引' : '配置指引'}</span>
              {showCredentialHelp ? (
                <ChevronUp className="w-3 h-3" />
              ) : (
                <ChevronDown className="w-3 h-3" />
              )}
            </button>
          </div>
          <p className="text-[11px] text-content-secondary leading-relaxed">
            {credentialGuidance.summary}
          </p>
          {showCredentialHelp || credentialFailure ? (
            <ul className="list-disc pl-4 flex flex-col gap-1 text-[11px] text-content-secondary">
              {credentialGuidance.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {/* Feedback / Conflict Recovery Banner */}
      {feedback ? (
        <div
          role="alert"
          className={`rounded-md border border-divider px-2.5 py-1.5 text-xs flex items-start gap-1.5 ${
            feedback.kind === 'error'
              ? 'bg-danger-light text-danger'
              : 'bg-surface-subtle text-content-secondary'
          }`}
        >
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span className="break-words">{redact(feedback.message)}</span>
        </div>
      ) : null}

      {/* Explicit Approve / Reject Actions (pending only) */}
      {statusMeta.isActionable ? (
        <div className="flex flex-col gap-2 pt-0.5 border-t border-divider/60">
          <div className="flex items-center justify-between gap-2 text-[11px] text-content-tertiary">
            <span className="inline-flex items-center gap-1 min-w-0">
              <ShieldAlert className="w-3.5 h-3.5 text-accent shrink-0" />
              <span className="truncate">对话回复不会批准；变更参数须重新申请</span>
            </span>
            <button
              type="button"
              onClick={() => setShowNoteInput((v) => !v)}
              className="text-content-secondary hover:text-content-primary shrink-0"
            >
              {showNoteInput ? '隐藏备注' : '添加备注'}
            </button>
          </div>

          {showNoteInput ? (
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                  e.stopPropagation();
                  setShowNoteInput(false);
                }
              }}
              placeholder="可选备注（请勿输入密码或令牌）"
              aria-label="审批备注"
              className="w-full border border-divider rounded-md px-2.5 py-1.5 text-xs bg-surface-bg text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
            />
          ) : null}

          {approveBlocked && !(dispatchReview && dispatchReview.verification === undefined) ? (
            <div
              role="alert"
              data-approval-blind-blocked="true"
              className="rounded-md border border-divider bg-danger-light text-danger px-2.5 py-1.5 text-xs flex items-start gap-1.5"
            >
              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span className="break-words">
                {isDispatch
                  ? approvalBlockers.join('、') + '。无法核对时可拒绝并重新申请。'
                  : <>关键目标信息不足（{approvalBlockers.join('、')}），禁止盲批；请拒绝并核实参数后重新申请。</>}
              </span>
            </div>
          ) : null}

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              disabled={resolving || approveBlocked}
              onClick={() => void handleAction(true)}
              className="inline-flex items-center gap-1.5 bg-content-primary text-surface-bg rounded-btn px-3 py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-40"
            >
              <Check className="w-3.5 h-3.5" />
              <span>{resolving ? '提交中…' : '批准此申请'}</span>
            </button>
            <button
              type="button"
              disabled={resolving}
              onClick={() => void handleAction(false)}
              className="inline-flex items-center gap-1.5 border border-divider rounded-btn px-3 py-1.5 text-xs text-content-secondary hover:text-danger hover:bg-surface-subtle bg-surface-bg disabled:opacity-40"
            >
              <X className="w-3.5 h-3.5" />
              <span>拒绝</span>
            </button>
          </div>
        </div>
      ) : canRevoke ? (
        <div className="flex flex-col gap-2 pt-0.5 border-t border-divider/60">
          <div className="flex items-center justify-between gap-2 text-[11px] text-content-tertiary">
            <span className="inline-flex items-center gap-1 min-w-0">
              <ShieldCheck className="w-3.5 h-3.5 text-info shrink-0" />
              <span className="truncate">仅人类可在执行开始前撤销；Agent 与对话无法撤销</span>
            </span>
            <button
              type="button"
              onClick={() => setShowRevokeNoteInput((v) => !v)}
              className="text-content-secondary hover:text-content-primary shrink-0"
            >
              {showRevokeNoteInput ? '隐藏备注' : '添加备注'}
            </button>
          </div>

          {showRevokeNoteInput ? (
            <input
              type="text"
              value={revokeNote}
              onChange={(e) => setRevokeNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                  e.stopPropagation();
                  setShowRevokeNoteInput(false);
                }
              }}
              placeholder="可选撤销备注（请勿输入密码或令牌）"
              aria-label="撤销备注"
              className="w-full border border-divider rounded-md px-2.5 py-1.5 text-xs bg-surface-bg text-content-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-content-primary/25"
            />
          ) : null}

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <button
              type="button"
              data-approval-revoke={ticket.id}
              disabled={resolving}
              onClick={() => void handleRevoke()}
              className="inline-flex items-center gap-1.5 border border-divider rounded-btn px-3 py-1.5 text-xs text-danger hover:bg-danger-light bg-surface-bg disabled:opacity-40"
            >
              <Ban className="w-3.5 h-3.5" />
              <span>{resolving ? '撤销中…' : '撤销批准'}</span>
            </button>
            {ticket.createdAt ? <span className="text-[11px] font-mono text-content-tertiary">{formatShortTime(ticket.createdAt)}</span> : null}
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 text-[11px] text-content-tertiary pt-0.5 border-t border-divider/60">
          <span className="inline-flex items-center gap-1">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span>
              {ticket.status === 'approved'
                ? (isDispatch ? '已批准，等待用户继续派发' : '已放行，等待申请方执行')
                : ticket.status === 'revoked'
                  ? '已撤销，可用新请求重新申请'
                  : ticket.status === 'expired'
                    ? '已过期（满 24 小时未执行），可用新请求重新申请'
                    : ticket.status === 'executing'
                      ? '操作执行中，尚未确认结果'
                      : ticket.status === 'interrupted'
                        ? '执行中断，结果未知（需人工核对）'
                        : ticket.status === 'succeeded'
                          ? '执行成功'
                          : ticket.status === 'consumed'
                            ? '已核销，结果未知（请核实）'
                            : ticket.status === 'rejected'
                              ? '已拒绝'
                              : '批准后执行失败'}
            </span>
          </span>
          {ticket.createdAt ? <span className="font-mono">{formatShortTime(ticket.createdAt)}</span> : null}
        </div>
      )}
    </article>
  );
}
