import { reference, requireFact, sameVersion, string } from './common.js';
import { github } from './github.js';
import { gitlab } from './gitlab.js';
import type { Binding, ChangeFacts, ChangeProvider, ChangeRef, Version } from './types.js';

export type { Binding, ChangeFacts, ChangeProvider, ChangeRef, Request, Scope, Transport, Version } from './types.js';

function validate(binding: Binding) {
  const parts = string(binding.repository).split('/');
  requireFact(parts.length >= 2 && parts.every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..'));
  requireFact(Number.isSafeInteger(binding.number) && binding.number > 0);
  const ids = [binding.repositoryId, binding.humanId, binding.executorId];
  ids.forEach(string);
  string(binding.executorProfileId);
  requireFact(binding.humanId !== binding.executorId);
  if (binding.provider === 'github') {
    requireFact(parts.length === 2 && binding.gitlabOrigin === undefined);
  } else {
    requireFact(binding.provider === 'gitlab' && ids.every(id => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))));
  }
}

// One trusted task binding per change. No implicit account or environment fallback.
export function createChangeProvider(config: Binding): ChangeProvider {
  const binding = Object.freeze({ ...config });
  validate(binding);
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
    requireFact(current.independentReview === 'passed', '当前版本尚未通过独立审查');
    return current;
  }

  async function authorize({ baseRef, baseSha, headSha }: Version, operation: 'approve' | 'merge') {
    const version = { ...scope, baseRef, baseSha, headSha };
    const { humanId, executorId, executorProfileId } = binding;
    let send;
    try {
      send = await binding.authorize(operation === 'approve'
        ? { ...version, operation, humanId }
        : { ...version, operation, executorId, executorProfileId });
    } catch {
      // Credential broker errors may contain secrets.
    }
    requireFact(typeof send === 'function' && send !== binding.read, '缺少有效操作授权，请重新认证');
    await adapter.identify(send, operation);
    // Re-read after asynchronous review, grant resolution and identity checks.
    const latest = await adapter.inspect();
    requireFact(!latest.merged && sameVersion(latest, version), '变更已更新，请重新审查');
    return { send, latest };
  }

  return {
    inspect,
    async approve(input) {
      const facts = await verify(input);
      const { send, latest } = await authorize(facts, 'approve');
      if (latest.approvedBy) return;
      requireFact(!facts.approvedBy, '审批已撤回，请重新确认');
      await adapter.approve(send, facts);
      const confirmed = await inspect(ref);
      requireFact(sameVersion(facts, confirmed) && confirmed.approvedBy, '审批尚未确认，请刷新核实');
    },
    async merge(input, executorProfileId) {
      requireFact(executorProfileId === binding.executorProfileId, '执行器未授权');
      const facts = await verify(input);
      requireFact(facts.approvedBy && facts.approvedBy === input.approvedBy
        && facts.checks === 'passed' && facts.mergeable, '本人审批、检查或平台规则未通过');
      const { send, latest } = await authorize(facts, 'merge');
      requireFact(latest.approvedBy === facts.approvedBy && latest.checks === 'passed' && latest.mergeable,
        '审批或平台规则已变化，请刷新核实');
      await adapter.merge(send, facts);
      const confirmed = await adapter.inspect();
      requireFact(confirmed.merged && confirmed.mergedById === binding.executorId
        && confirmed.headSha === facts.headSha && confirmed.baseRef === facts.baseRef,
        '合入尚未确认，请刷新核实');
    },
  };
}
