import type { ChangeFacts, ChangeRef } from '@quest/protocol';

export class ChangeError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function parseChange(url: string): ChangeRef {
  const github = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(url);
  const match = github ?? /^https:\/\/gitlab\.com\/([\w.-]+(?:\/[\w.-]+)+)\/-\/merge_requests\/([1-9]\d*)$/.exec(url);
  if (!match || !Number.isSafeInteger(Number(match[2])) || match[1].split('/').some(part => /^\.+$/.test(part))) {
    throw new ChangeError(400, '请提供完整的 GitHub PR 或 GitLab MR 链接');
  }
  return { provider: github ? 'github' : 'gitlab', repository: match[1], number: Number(match[2]) };
}

export function matchesRemote(remote: string | undefined, ref: ChangeRef) {
  const host = ref.provider + '.com';
  const expected = ref.repository.toLowerCase();
  const normalized = remote?.toLowerCase().replace(/\/$/, '').replace(/\.git$/, '');
  return [`https://${host}/`, `git@${host}:`, `ssh://git@${host}/`]
    .some(prefix => normalized === prefix + expected);
}

export function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

function fullSha(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) && !/^0+$/.test(value);
}

// Copy only wire fields. Never trust adapter objects as state or expose errors verbatim.
export function checkedFacts(ref: ChangeRef, url: string, facts: ChangeFacts, login: string): ChangeFacts {
  const { title, baseRef, baseSha, headSha, review, impact, checks, independentReview, approvedBy, mergeable, merged } = facts;
  if (facts.provider !== ref.provider || facts.repository !== ref.repository || facts.number !== ref.number ||
      facts.url !== url || !nonempty(title) || !nonempty(baseRef) ||
      !fullSha(baseSha) || !fullSha(headSha) || baseSha.length !== headSha.length ||
      typeof review !== 'string' || typeof impact !== 'string' || typeof mergeable !== 'boolean' ||
      !['pending', 'passed', 'failed', 'unknown'].includes(checks) ||
      !['passed', 'failed', 'unknown'].includes(independentReview) ||
      (approvedBy !== undefined && approvedBy !== login)) {
    throw new ChangeError(403, '平台身份或变更信息不匹配，请核对授权');
  }
  const result: ChangeFacts = { ...ref, url, title, baseRef, baseSha, headSha, review, impact, checks,
    independentReview, approvedBy, mergeable, merged: undefined };
  if (merged !== undefined) {
    const prefix = `https://${ref.provider}.com/${ref.repository}/${ref.provider === 'gitlab' ? '-/' : ''}commit/`;
    if (!merged || !nonempty(merged.by) || !Number.isSafeInteger(merged.at) || merged.at <= 0 || merged.at > 8.64e15 ||
        !fullSha(merged.sha) || merged.sha.length !== headSha.length ||
        (merged.url !== url && merged.url !== prefix + merged.sha)) {
      throw new ChangeError(409, '无法核实平台合入回执');
    }
    result.merged = { by: merged.by, at: merged.at, sha: merged.sha, url: merged.url };
  }
  return result;
}
