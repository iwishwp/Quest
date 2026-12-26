import type { AgentRole, ConsensusRecord } from '@quest/protocol';
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { resolveTaskMemberName, type AgentProfile } from '../utils/agentProfiles';

interface ConsensusCardProps {
  consensus: ConsensusRecord;
  roles: AgentRole[];
  memberProfiles?: AgentProfile[];
}

export function ConsensusCard({ consensus, roles, memberProfiles }: ConsensusCardProps) {
  const [expanded, setExpanded] = useState(false);
  const reached = consensus.status === 'reached';

  return (
    <div className="bg-surface-subtle border border-divider rounded-card p-3.5 flex flex-col gap-2.5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full text-left flex items-center justify-between gap-2"
      >
        <div className="flex items-center gap-2 min-w-0">
          {reached ? (
            <CheckCircle2 className="w-4 h-4 text-success shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-accent shrink-0" />
          )}
          <span className="text-xs font-medium text-content-primary truncate">
            跨模型架构互审：{consensus.topic}
          </span>
        </div>
        <span className="flex items-center gap-1 text-xs text-content-secondary shrink-0">
          <span>{expanded ? '收起' : `${consensus.rounds.length} 条记录`}</span>
          {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        </span>
      </button>

      <div className="flex flex-wrap gap-1.5">
        {consensus.participants.map((p) => (
          <span
            key={p.roleId}
            className="px-2 py-0.5 rounded-md text-[11px] font-mono bg-surface-bg text-content-secondary border border-divider"
          >
            {resolveTaskMemberName(p.roleId, p.roleName, { memberProfiles, roles })} · {p.modelVendor}{' '}
            {reached ? '✓' : ''}
          </span>
        ))}
      </div>

      {consensus.conclusion ? (
        <p className="text-xs text-content-secondary leading-relaxed">{consensus.conclusion}</p>
      ) : null}

      {expanded ? (
        <div className="border-t border-divider pt-2.5 flex flex-col gap-2">
          {consensus.rounds.map((r, idx) => (
            <div
              key={`${r.round}-${r.roleId}-${idx}`}
              className="bg-surface-bg border border-divider rounded-btn p-2.5 flex flex-col gap-1"
            >
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-medium text-content-primary">
                  第 {r.round} 轮 ·{' '}
                  {resolveTaskMemberName(r.roleId, r.roleName, { memberProfiles, roles })}{' '}
                  <span className="font-mono text-content-tertiary">({r.modelVendor})</span>
                </span>
                <span
                  className={`font-mono ${
                    r.verdict === 'approve' ? 'text-success' : 'text-accent'
                  }`}
                >
                  {r.verdict === 'approve' ? 'APPROVE' : 'REVISE'}
                </span>
              </div>
              <p className="text-xs text-content-secondary leading-relaxed">{r.summary}</p>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
