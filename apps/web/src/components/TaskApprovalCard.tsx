import type { ApprovalRequest } from '@quest/protocol';
import { Check } from 'lucide-react';
import { useState } from 'react';

interface Props {
  approval: ApprovalRequest;
  onResolve: (approved: boolean) => Promise<void>;
}

export function TaskApprovalCard({ approval, onResolve }: Props) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = approval.status === 'pending';
  async function resolve(approved: boolean) {
    if (!pending || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await onResolve(approved);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <div
      className="bg-surface-card border border-divider rounded-card p-3.5 flex flex-col gap-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={`w-2 h-2 rounded-full ${
              pending
                ? approval.trustTier === 'external'
                  ? 'bg-danger'
                  : 'bg-accent'
                : 'bg-success'
            }`}
          />
          <span className="text-sm font-medium text-content-primary">
            {approval.title}
          </span>
        </div>
        <span
          className={`px-2 py-0.5 rounded-md text-[11px] font-medium ${
            pending
              ? 'bg-danger-light text-danger'
              : 'bg-surface-subtle text-content-secondary'
          }`}
        >
          {pending
            ? approval.trustTier === 'external'
              ? '对外操作'
              : '需确认'
            : approval.status === 'approved'
              ? '已同意'
              : '已打回'}
        </span>
      </div>
      <p className="text-xs text-content-secondary leading-relaxed">
        {approval.description}
      </p>
      {failed && pending && <p role="alert" className="text-danger text-xs">提交失败，请先核对最新审批状态。</p>}
      {pending ? (
        <div className="flex items-center gap-2 pt-0.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => void resolve(true)}
            className="flex items-center gap-1.5 bg-content-primary text-surface-bg rounded-btn px-3 py-1.5 text-xs font-medium hover:opacity-90"
          >
            <Check className="w-3.5 h-3.5" />
            <span>同意并继续</span>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void resolve(false)}
            className="border border-divider rounded-btn px-3 py-1.5 text-xs text-content-secondary hover:text-content-primary bg-surface-bg"
          >
            打回修改
          </button>
        </div>
      ) : null}
    </div>
  );
}
