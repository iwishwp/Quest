import { record, reference, request, requireFact, sha, string, timestamp, writeRequest } from './common.js';
import type { Adapter, Snapshot } from './common.js';
import type { Binding, Transport } from './types.js';

function checks(value: unknown, head: string): Snapshot['checks'] {
  if (!value) return 'unknown';
  const pipeline = record(value);
  if (pipeline.sha !== head) return 'unknown';
  switch (pipeline.status) {
    case 'success': return 'passed';
    case 'failed':
    case 'canceled': return 'failed';
    case 'created':
    case 'preparing':
    case 'running':
    case 'pending': return 'pending';
    default: return 'unknown';
  }
}

export function gitlab(binding: Binding): Adapter {
  const ref = reference(binding);
  const origin = binding.gitlabOrigin ?? 'https://gitlab.com';
  requireFact(new URL(origin).origin === origin && origin.startsWith('https://'), '请核对受信 GitLab 地址');
  const api = origin + '/api/v4';
  const project = api + '/projects/' + encodeURIComponent(ref.repository);
  const path = project + '/merge_requests/' + ref.number;
  const url = origin + '/' + ref.repository + '/-/merge_requests/' + ref.number;
  const read = async (endpoint: string) => record(await request(binding.read, endpoint));

  async function human(send: Transport, actor: unknown) {
    const user = record(actor);
    const name = string(user.username);
    requireFact(user.id === Number(binding.humanId) && user.state === 'active', '请重新核对本人账号');
    const users = await request(send, api + '/users?humans=true&username=' + encodeURIComponent(name));
    requireFact(Array.isArray(users) && users.length === 1 && record(users[0]).id === user.id
      && record(users[0]).bot !== true && user.bot !== true, '无法确认本人身份');
    return name;
  }

  async function readMergeRequest() {
    const mr = await read(path);
    requireFact(mr.iid === ref.number && mr.project_id === Number(binding.repositoryId) && mr.web_url === url);
    return mr;
  }

  return {
    async inspect() {
      const mr = await readMergeRequest();
      const baseRef = string(mr.target_branch);
      requireFact(baseRef !== '.' && baseRef !== '..');
      const branch = await read(project + '/repository/branches/' + encodeURIComponent(baseRef));
      requireFact(branch.name === baseRef);
      const facts: Snapshot = {
        ...ref, url, title: string(mr.title), baseRef, baseSha: sha(record(branch.commit).id),
        headSha: sha(mr.sha), checks: 'unknown', mergeable: false,
      };
      if (mr.state === 'merged') {
        const actor = record(mr.merge_user);
        if (typeof actor.id === 'number') facts.mergedById = String(actor.id);
        facts.merged = { by: string(record(mr.merge_user).username), at: timestamp(mr.merged_at),
          sha: sha(mr.merge_commit_sha), url };
        return facts;
      }
      requireFact(mr.state === 'opened' && mr.draft === false && mr.merged_at === null, '请求已关闭或仍为草稿');
      requireFact(typeof record(mr.author).id === 'number' && record(mr.author).id !== Number(binding.humanId),
        '不可审批自己的变更');
      const settings = await read(project + '/merge_request_approval_setting');
      requireFact(record(settings.retain_approvals_on_push).value === false
        && record(settings.selective_code_owner_removals).value === false, '无法确认推送后重置全部审批');
      // The approvals list alone has no commit ID. Reject approvals predating
      // the current diff, retained approvals and asynchronous diff processing.
      const versions = await request(binding.read, path + '/versions?per_page=1');
      requireFact(Array.isArray(versions) && versions.length === 1);
      const latest = record(versions[0]);
      requireFact(latest.head_commit_sha === facts.headSha && record(mr.diff_refs).head_sha === facts.headSha);
      const created = timestamp(latest.created_at);
      const approvals = await read(path + '/approvals');
      requireFact(approvals.iid === ref.number && approvals.project_id === mr.project_id
        && Array.isArray(approvals.approved_by));
      const mine = approvals.approved_by.map(record).filter(item => record(item.user).id === Number(binding.humanId));
      if (mine.length === 1 && timestamp(mine[0].approved_at) > created) {
        facts.approvedBy = await human(binding.read, mine[0].user);
      }
      const current = await readMergeRequest();
      requireFact(current.state === 'opened' && current.draft === false && current.sha === facts.headSha
        && current.target_branch === baseRef && current.title === facts.title
        && current.updated_at === string(mr.updated_at)
        && ['mergeable', 'not_approved', 'ci_still_running', 'ci_must_pass'].includes(string(current.detailed_merge_status)),
      '合并请求已变化或平台规则未确认，请刷新核实');
      facts.checks = checks(current.head_pipeline, facts.headSha);
      facts.mergeable = branch.protected === true && approvals.approved === true && approvals.approvals_left === 0
        && Array.isArray(approvals.invalid_approvers_rules) && approvals.invalid_approvers_rules.length === 0
        && current.detailed_merge_status === 'mergeable' && current.has_conflicts === false
        && current.blocking_discussions_resolved === true;
      return facts;
    },
    async identify(send, operation) {
      const user = record(await request(send, api + '/user'));
      if (operation === 'approve') await human(send, user);
      else requireFact(user.id === Number(binding.executorId) && user.state === 'active', '请核对执行器账号');
    },
    async approve(send, version) {
      await writeRequest(send, path + '/approve', 'POST', { sha: version.headSha });
    },
    async merge(send, version) {
      await writeRequest(send, path + '/merge', 'PUT', { sha: version.headSha });
    },
  };
}
