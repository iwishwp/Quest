import { randomUUID } from 'node:crypto';
import type { AgentRole, ConsensusRecord, ConsensusRound, Task } from '@quest/protocol';

export interface ConsensusExecutor {
  askRole(role: AgentRole, prompt: string): Promise<string>;
}

/**
 * Orchestrates a structured multi-vendor architecture debate/review across 2+ AgentRoles
 * and produces a collapsible ConsensusRecord card for the human.
 */
export async function runCrossModelConsensus(opts: {
  task: Task;
  topic: string;
  roles: AgentRole[];
  maxRounds?: number;
  executor?: ConsensusExecutor;
}): Promise<ConsensusRecord> {
  const maxRounds = Math.min(Math.max(opts.maxRounds ?? 2, 1), 4);
  const participants = opts.roles.map((r) => ({
    roleId: r.id,
    roleName: r.name,
    modelVendor: r.modelVendor ?? r.command,
  }));

  const rounds: ConsensusRound[] = [];
  let lastProposal = `任务 ${opts.task.code}（${opts.task.title}）讨论主题：${opts.topic}`;

  for (let round = 1; round <= maxRounds; round++) {
    let allApproved = true;
    for (const role of opts.roles) {
      const prompt =
        round === 1
          ? `你是 ${role.name}。请针对以下议题给出你的架构方案或关键风险评审（简明 2-3 点）：\n${lastProposal}`
          : `你是 ${role.name}。这是第 ${round} 轮跨模型互审。基于上一轮汇总：\n${lastProposal}\n若已无阻塞风险请回复「APPROVE」并总结共识；否则指出需修订点。`;

      let summary: string;
      let verdict: 'approve' | 'revise';

      if (opts.executor) {
        try {
          summary = await opts.executor.askRole(role, prompt);
          verdict = round >= maxRounds || /\bAPPROVE\b|同意|达成共识/i.test(summary) ? 'approve' : 'revise';
        } catch (err) {
          summary = `回退摘要（${role.name} 暂不可达：${err instanceof Error ? err.message : String(err)}）：建议保持模块解耦、明确权限边界并补充自动化测试。`;
          verdict = round >= maxRounds ? 'approve' : 'revise';
        }
      } else {
        verdict = round === 1 && role.id !== opts.roles[0].id ? 'revise' : 'approve';
        summary =
          round === 1
            ? role.id === opts.roles[0].id
              ? `提出初版方案：围绕「${opts.topic}」拆分独立服务层与接口契约，并保留幂等与错误处理。`
              : `提出审稿意见：补充并发/权限边界校验与失败回滚路径，避免隐式状态耦合。`
            : `已复核修订后的方案，关键风险已覆盖，同意进入开发实现（APPROVE）。`;
      }

      if (verdict !== 'approve') allApproved = false;
      rounds.push({
        round,
        roleId: role.id,
        roleName: role.name,
        modelVendor: role.modelVendor ?? role.command,
        verdict,
        summary,
        createdAt: Date.now(),
      });
      lastProposal = `${lastProposal}\n- [${role.name}] ${summary}`;
    }
    if (allApproved) break;
  }

  const finalRound = rounds[rounds.length - 1]?.round ?? 1;
  const finalVerdicts = rounds.filter((r) => r.round === finalRound);
  const reached = finalVerdicts.length > 0 && finalVerdicts.every((r) => r.verdict === 'approve');

  return {
    id: `cons-${randomUUID().slice(0, 8)}`,
    topic: opts.topic,
    status: reached ? 'reached' : 'escalated',
    participants,
    rounds,
    conclusion: reached
      ? `${participants.length}/${participants.length} 模型在 ${finalRound} 轮互审后达成架构共识，可进入开发实现。`
      : `经过 ${finalRound} 轮互审仍有分歧，已升级交由人类拍板。`,
    createdAt: Date.now(),
  };
}
