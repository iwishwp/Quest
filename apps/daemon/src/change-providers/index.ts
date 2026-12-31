import { ChangeWriteRejected } from '../change-flow/contracts.js';
import { ProviderError, reference, requireFact, sameVersion, string } from './common.js';
import { github } from './github.js';
import { gitlab } from './gitlab.js';
import type { Binding, ChangeFacts, ChangeProvider, ChangeRef } from './types.js';

export type { Binding, ChangeFacts, ChangeProvider, ChangeRef, GitHubMergeMethod, Request, Scope, Transport, Version } from './types.js';

export { ChangeWriteRejected };

function validate(binding: Binding) {
  const parts = string(binding.repository).split('/');
  requireFact(parts.length >= 2 && parts.every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..'));
  requireFact(Number.isSafeInteger(binding.number) && binding.number > 0);
  const ids = [binding.repositoryId, binding.humanId, binding.executorId];
  ids.forEach(string);
  string(binding.executorProfileId);
  const mergeMode = binding.mergeIdentityMode ?? 'agent_profile';
  requireFact(mergeMode === 'human' || mergeMode === 'agent_profile', '不支持的合入身份策略');
  if (mergeMode === 'human') {
    requireFact(binding.provider === 'github', '仅 GitHub 支持本人合入策略');
    requireFact(binding.humanId === binding.executorId, '本人合入策略必须绑定本人账号');
  } else {
    requireFact(binding.humanId !== binding.executorId);
  }
  if (binding.provider === 'github') {
    requireFact(binding.githubMergeMethod === undefined || ['squash', 'merge', 'rebase'].includes(binding.githubMergeMethod),
      '不支持的 GitHub 合入方式');
    requireFact(parts.length === 2 && binding.gitlabOrigin === undefined);
  } else {
    requireFact(binding.githubMergeMethod === undefined);
    requireFact(binding.provider === 'gitlab' && ids.every(id => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))));
  }
}

// One trusted task binding per change. No implicit account or environment fallback.
export function createChangeProvider(
  config: Binding,
  flowGuard?: (operation: 'approve' | 'merge') => void,
): ChangeProvider {
  const snapshot = { ...config };
  validate(snapshot);
  if (snapshot.provider === 'github') snapshot.githubMergeMethod ??= 'squash';
  const binding = Object.freeze(snapshot);
  const ref = reference(binding);
  const scope = { ...ref, repositoryId: binding.repositoryId,
    origin: ref.provider === 'github' ? 'https://github.com' : binding.gitlabOrigin ?? 'https://gitlab.com' };
  const adapter = binding.provider === 'github' ? github(binding) : gitlab(binding);

  async function inspect(input: ChangeRef): Promise<ChangeFacts> {
    requireFact(input.provider === ref.provider && input.repository === ref.repository && input.number === ref.number,
      '变更不在授权范围内');
    const { mergedById: _, ...facts } = await adapter.inspect();
    const result: ChangeFacts = { ...facts, independentReview: 'unknown', review: '', impact: '' };
    if (facts.merged) return result;
    const { baseRef, baseSha, headSha } = facts;
    const version = Object.freeze({ ...scope, baseRef, baseSha, headSha });
    let report;
    try {
      report = await binding.review(version);
    } catch {
      return result;
    }
    if (report && sameVersion(report, version) && report.origin === scope.origin && report.repositoryId === scope.repositoryId
      && typeof report.review === 'string' && report.review.trim()
      && typeof report.impact === 'string' && report.impact.trim()
      && (report.independentReview === 'passed' || report.independentReview === 'failed')) {
      result.review = string(report.review);
      result.impact = string(report.impact);
      result.independentReview = report.independentReview;
    }
    return result;
  }

  async function verify(input: ChangeFacts) {
    const expected = { ...input };
    const current = await inspect(expected);
    requireFact(sameVersion(current, expected) && expected.url === current.url && !current.merged && !expected.merged,
      '变更已更新或合入，请刷新核实');
    requireFact(expected.independentReview === 'passed' && current.independentReview === 'passed'
      && current.title === expected.title && current.review === expected.review && current.impact === expected.impact,
      '独立审查未通过或审批内容已变化，请重新审查');
    requireFact(expected.approvedBy === undefined || expected.approvedBy === current.approvedBy,
      '审批已撤回或变化，请重新确认');
    return current;
  }

  function checkWrite(facts: ChangeFacts, operation: 'approve' | 'merge') {
    if (operation === 'approve') {
      requireFact(facts.checks === 'pending' || facts.checks === 'passed',
        '检查失败或状态未知，请刷新核实后再审批');
      return;
    }
    requireFact(facts.approvedBy && facts.checks === 'passed' && facts.mergeable,
      '本人审批、检查或平台规则未通过');
  }

  async function prepare(input: ChangeFacts, operation: 'approve' | 'merge', profileId?: string) {
    try {
      const expected = { ...input };
      const { humanId, executorId, executorProfileId } = binding;
      if (operation === 'merge') {
        requireFact(profileId === executorProfileId && expected.approvedBy, '缺少执行器授权或本人审批');
      }
      const facts = await verify(expected);
      checkWrite(facts, operation);
      const { baseRef, baseSha, headSha, title, review, impact, independentReview } = facts;
      const decision = { ...scope, baseRef, baseSha, headSha, title, review, impact, independentReview,
        githubMergeMethod: binding.githubMergeMethod,
        mergeIdentityMode: binding.mergeIdentityMode ?? 'agent_profile' };
      let send;
      try {
        send = await binding.authorize(operation === 'approve'
          ? { ...decision, operation, humanId }
          : { ...decision, operation, executorId, executorProfileId });
      } catch {
        // Credential broker errors may contain secrets.
      }
      requireFact(typeof send === 'function' && send !== binding.read, '缺少有效操作授权，请重新认证');
      await adapter.identify(send, operation);
      const latest = await verify(facts);
      checkWrite(latest, operation);
      return { send, facts: latest };
    } catch (error) {
      throw new ChangeWriteRejected(error instanceof ProviderError ? error.message : '无法核实写入条件，请刷新');
    }
  }

  function recheck(operation: 'approve' | 'merge') {
    try {
      flowGuard?.(operation);
    } catch {
      throw new ChangeWriteRejected('授权已失效，请重新核实');
    }
  }

  return {
    inspect,
    async approve(input) {
      const { send, facts } = await prepare(input, 'approve');
      if (facts.approvedBy) {
        if (flowGuard && !input.approvedBy) throw new ChangeWriteRejected('平台审批已变化，请重新授权');
        return;
      }
      recheck('approve');
      await adapter.approve(send, facts);
      // The durable flow must own the first readback so a withdrawal cannot be missed.
      if (flowGuard) return;
      const confirmed = await verify(facts);
      requireFact(confirmed.approvedBy, '审批尚未确认，请刷新核实');
    },
    async merge(input, executorProfileId) {
      const { send, facts } = await prepare(input, 'merge', executorProfileId);
      recheck('merge');
      await adapter.merge(send, facts);
      const confirmed = await adapter.inspect();
      requireFact(confirmed.merged && confirmed.mergedById === binding.executorId
        && confirmed.headSha === facts.headSha && confirmed.baseRef === facts.baseRef,
        '合入尚未确认，请刷新核实');
    },
  };
}
