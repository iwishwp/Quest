import { record, reference, request, requireFact, sha, string, timestamp, writeRequest } from './common.js';
import type { Adapter, Snapshot } from './common.js';
import type { Binding } from './types.js';

export const QUEST_PULL_QUERY = `query QuestPull($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    id nameWithOwner
    pullRequest(number:$number) {
      number title state isDraft baseRefName baseRef { target { oid } } headRefOid
      author { ... on User { id } }
      mergedAt mergedBy { login ... on User { id } ... on Bot { id } } mergeCommit { oid }
      mergeable mergeStateStatus reviewDecision
      latestOpinionatedReviews(first:100, writersOnly:true) {
        pageInfo { hasNextPage }
        nodes { state author { __typename login ... on User { id } } commit { oid } }
      }
      commits(last:1) { nodes { commit { oid statusCheckRollup { state } } } }
    }
  }
}`;

const query = QUEST_PULL_QUERY;

function checks(pr: Record<string, unknown>, head: string): Snapshot['checks'] {
  const nodes = record(pr.commits).nodes;
  requireFact(Array.isArray(nodes) && nodes.length === 1);
  const commit = record(record(nodes[0]).commit);
  requireFact(commit.oid === head);
  if (!commit.statusCheckRollup) return 'unknown';
  switch (record(commit.statusCheckRollup).state) {
    case 'SUCCESS': return 'passed';
    case 'EXPECTED':
    case 'PENDING': return 'pending';
    case 'ERROR':
    case 'FAILURE': return 'failed';
    default: return 'unknown';
  }
}

export function github(binding: Binding): Adapter {
  const ref = reference(binding);
  const [owner, name] = ref.repository.split('/');
  const root = 'https://api.github.com';
  const pull = `${root}/repos/${ref.repository}/pulls/${ref.number}`;
  const url = `https://github.com/${ref.repository}/pull/${ref.number}`;
  return {
    async inspect() {
      const result = record(await request(binding.read, root + '/graphql', 'POST', {
        query, variables: { owner, name, number: ref.number },
      }));
      requireFact(!result.errors);
      const repo = record(record(result.data).repository);
      const pr = record(repo.pullRequest);
      requireFact(repo.id === binding.repositoryId && repo.nameWithOwner === ref.repository && pr.number === ref.number);
      const facts: Snapshot = {
        ...ref, url, title: string(pr.title), baseRef: string(pr.baseRefName),
        baseSha: sha(record(record(pr.baseRef).target).oid), headSha: sha(pr.headRefOid),
        checks: 'unknown', mergeable: false,
      };
      if (pr.state === 'MERGED') {
        const actor = record(pr.mergedBy);
        if (typeof actor.id === 'string') facts.mergedById = actor.id;
        facts.merged = { by: string(record(pr.mergedBy).login), at: timestamp(pr.mergedAt),
          sha: sha(record(pr.mergeCommit).oid), url };
        return facts;
      }
      requireFact(pr.state === 'OPEN' && pr.isDraft === false && pr.mergedAt === null, '请求已关闭或仍为草稿');
      requireFact(record(pr.author).id !== binding.humanId, '不可审批自己的变更');
      facts.checks = checks(pr, facts.headSha);
      const reviews = record(pr.latestOpinionatedReviews);
      requireFact(record(reviews.pageInfo).hasNextPage === false && Array.isArray(reviews.nodes));
      const mine = reviews.nodes.map(record).filter(review => {
        const actor = record(review.author);
        return actor.__typename === 'User' && actor.id === binding.humanId;
      });
      if (mine.length === 1 && mine[0].state === 'APPROVED' && record(mine[0].commit).oid === facts.headSha) {
        facts.approvedBy = string(record(mine[0].author).login);
      }
      facts.mergeable = pr.mergeable === 'MERGEABLE' && pr.mergeStateStatus === 'CLEAN'
        && pr.reviewDecision === 'APPROVED';
      return facts;
    },
    async identify(send, operation) {
      const mergeMode = binding.mergeIdentityMode ?? 'agent_profile';
      // Installation tokens cannot call /user. The isolated service must verify
      // App and installation identity before issuing the Bot merge capability.
      // In human-merge mode, verify the authenticated GitHub User matches humanId before merging.
      if (operation === 'merge' && mergeMode !== 'human') return;
      const user = record(await request(send, root + '/user'));
      requireFact(user.node_id === binding.humanId && user.type === 'User', '请重新核对本人账号');
    },
    async approve(send, version) {
      await writeRequest(send, pull + '/reviews', 'POST', { event: 'APPROVE', commit_id: version.headSha });
    },
    async merge(send, version) {
      const result = record(await writeRequest(send, pull + '/merge', 'PUT', {
        sha: version.headSha, merge_method: binding.githubMergeMethod,
      }));
      requireFact(result.merged === true, '平台尚未确认合入，请刷新核实');
    },
  };
}
