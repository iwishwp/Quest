// Local until the shared protocol lands.
export interface ChangeRef {
  provider: 'github' | 'gitlab';
  repository: string;
  number: number;
}

export interface ChangeFacts extends ChangeRef {
  url: string;
  title: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  review: string;
  impact: string;
  checks: 'pending' | 'passed' | 'failed' | 'unknown';
  independentReview: 'passed' | 'failed' | 'unknown';
  approvedBy?: string;
  mergeable: boolean;
  merged?: { by: string; at: number; sha: string; url: string };
}

export interface ChangeProvider {
  inspect(ref: ChangeRef): Promise<ChangeFacts>;
  approve(change: ChangeFacts): Promise<void>;
  merge(change: ChangeFacts, executorProfileId: string): Promise<void>;
}

export type Version = ChangeRef & Pick<ChangeFacts, 'baseRef' | 'baseSha' | 'headSha'>;

export type Scope = Version & { repositoryId: string; origin: string };

export interface Request {
  url: string;
  method: 'GET' | 'POST' | 'PUT';
  redirect: 'error';
  cache: 'no-store';
  signal: AbortSignal;
  body?: Record<string, unknown>;
}

// Credential service owns authentication, deadline, no redirects and no retries.
// A write capability must atomically check/consume its live session + task grant
// for this exact version, operation and reviewed content. Reads and dispatch
// are not atomic: enforce live review, approval and policy at the write boundary,
// with no platform bypass. Never expose these handles to an Agent.
export type Transport = (request: Request) => Promise<{
  status: number;
  redirected: boolean;
  json(): Promise<unknown>;
}>;

export type GitHubMergeMethod = 'squash' | 'merge' | 'rebase';

export interface Binding extends ChangeRef {
  githubMergeMethod?: GitHubMergeMethod;
  // Immutable platform IDs (GitHub GraphQL node IDs or decimal GitLab IDs).
  repositoryId: string;
  gitlabOrigin?: string;
  humanId: string;
  executorId: string;
  executorProfileId: string;
  read: Transport;
  // Return a scoped transport only after checking an explicit human decision
  // or its delegated merge grant, respectively. The broker verifies principal IDs.
  authorize: (grant: Scope & { githubMergeMethod?: GitHubMergeMethod } & Pick<ChangeFacts, 'title' | 'review' | 'impact' | 'independentReview'> & (
    | { operation: 'approve'; humanId: string }
    | { operation: 'merge'; executorId: string; executorProfileId: string }
  )) => Promise<Transport | undefined>;
  // Trusted independent reviewer service checks signer and task separation.
  review: (version: Scope) => Promise<(Scope & Pick<ChangeFacts, 'independentReview' | 'review' | 'impact'>) | undefined>;
}
