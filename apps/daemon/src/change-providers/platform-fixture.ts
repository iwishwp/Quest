import assert from 'node:assert/strict';
import { createChangeProvider, type Binding, type ChangeRef, type Request, type Transport } from './index.js';

export const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
export const next = 'c'.repeat(40);
export const time = '2026-01-01T00:00:00Z';
export const later = '2026-01-02T00:00:00Z';

export function fixture(provider: ChangeRef['provider'], profileId = 'worker', origin = 'https://lab.example') {
  const github = provider === 'github';
  const ref = { provider, repository: github ? 'org/app' : 'org/team/app', number: 7 };
  const human = { id: 2, node_id: '2', type: 'User', __typename: 'User', state: 'active',
    login: 'person', username: 'person', bot: false };
  const state = {
    approved: false, merged: false, mergedBy: 3, head, base, target: 'main', reviewerHead: head,
    approvedHead: head, approvedAt: later, approvedId: '2', allow: true, clean: true,
    rules: true, checks: 'passed', retain: false, partial: false, redirect: false,
    noEffect: false, disconnect: false, denied: false, review: true, title: 'Change', report: 'report', impact: 'unit', unreadable: false,
  };
  const writes: { role: string; url: string; method: string; body: Request['body'] }[] = [];
  const api = github ? 'https://api.github.com' : origin + '/api/v4';
  const project = api + '/projects/org%2Fteam%2Fapp';
  const path = github ? api + '/repos/org/app/pulls/7' : project + '/merge_requests/7';
  const transport = (role: string): Transport => async req => {
    assert.equal(req.redirect, 'error');
    assert.equal(req.cache, 'no-store');
    assert.ok(req.signal instanceof AbortSignal);
    const respond = (data: unknown) => ({ status: 200, redirected: false, json: async () => data });
    if (state.redirect) return { ...respond({}), status: 307, redirected: true };
    if (state.denied) return { ...respond({}), status: 403 };
    const url = req.url;
    if (url === api + '/user') return respond(role === 'executor' ? { id: 3, state: 'active' } : human);
    if (url === api + '/users?humans=true&username=person') return respond([human]);
    if (github && url === api + '/graphql') {
      assert.equal(req.method, 'POST');
      assert.deepEqual(req.body?.variables, { owner: 'org', name: 'app', number: 7 });
      const pr = {
        title: state.title, state: state.merged ? 'MERGED' : 'OPEN', number: 7,
        isDraft: false, baseRefName: state.target, baseRef: { target: { oid: state.base } },
        headRefOid: state.head, author: { id: '4' }, mergedAt: state.merged ? later : null,
        mergedBy: { id: String(state.mergedBy), login: 'worker' }, mergeCommit: { oid: next },
        mergeable: 'MERGEABLE', mergeStateStatus: state.clean ? 'CLEAN' : 'BLOCKED',
        reviewDecision: state.rules ? 'APPROVED' : 'REVIEW_REQUIRED',
        latestOpinionatedReviews: { pageInfo: { hasNextPage: state.partial }, nodes: state.approved
          ? [{ state: 'APPROVED', author: { ...human, id: state.approvedId }, commit: { oid: state.approvedHead } }] : [] },
        commits: { nodes: [{ commit: { oid: state.head, statusCheckRollup: {
          state: state.checks === 'passed' ? 'SUCCESS' : state.checks === 'failed' ? 'FAILURE' : state.checks.toUpperCase(),
        } } }] },
      };
      return respond({ data: { repository: { id: '1', nameWithOwner: ref.repository, pullRequest: pr } } });
    }
    if (!github && url === path) return respond({
      iid: 7, project_id: 1, web_url: origin + '/org/team/app/-/merge_requests/7',
      state: state.merged ? 'merged' : 'opened', title: state.title, target_branch: state.target,
      draft: false, merged_at: state.merged ? later : null, merge_user: { id: state.mergedBy, username: 'worker' },
      merge_commit_sha: next, author: { id: 4 }, sha: state.head, diff_refs: { head_sha: state.head },
      updated_at: later, detailed_merge_status: state.clean ? 'mergeable' : 'checking',
      has_conflicts: false, blocking_discussions_resolved: true,
      head_pipeline: { sha: state.head, status: state.checks === 'passed' ? 'success' : state.checks },
    });
    if (url === project + '/repository/branches/' + state.target) {
      return respond({ name: state.target, protected: true, commit: { id: state.base } });
    }
    if (url === project + '/merge_request_approval_setting') return respond({
      retain_approvals_on_push: { value: state.retain }, selective_code_owner_removals: { value: false },
    });
    if (url === path + '/versions?per_page=1') return respond([{ head_commit_sha: state.head, created_at: time }]);
    if (url === path + '/approvals') return respond({
      iid: 7, project_id: 1, approved: state.rules, approvals_left: 0, invalid_approvers_rules: [],
      approved_by: state.approved ? [{ user: { ...human, id: Number(state.approvedId) }, approved_at: state.approvedAt }] : [],
    });
    writes.push({ role, url, method: req.method, body: req.body });
    if (!state.noEffect) {
      if (url === path + '/merge') state.merged = true;
      else if (url === path + (github ? '/reviews' : '/approve')) state.approved = true;
    }
    if (state.disconnect) throw new Error('synthetic-secret');
    return respond({ merged: true });
  };
  const config: Binding = {
    ...ref, repositoryId: '1', humanId: '2', executorId: '3', executorProfileId: profileId,
    gitlabOrigin: github ? undefined : origin,
    read: transport('reader'),
    authorize: async grant => {
      if (!state.allow) return undefined;
      if (grant.operation === 'approve' && grant.humanId === '2') return transport('human');
      if (grant.operation === 'merge' && grant.executorId === '3' && grant.executorProfileId === profileId) {
        return transport('executor');
      }
    },
    review: async version => state.unreadable ? undefined : ({ ...version, headSha: state.reviewerHead,
      review: state.report, impact: state.impact,
      independentReview: state.review ? 'passed' : 'failed' }),
  };
  return { ref, config, provider: createChangeProvider(config), human, state, writes, path };
}
