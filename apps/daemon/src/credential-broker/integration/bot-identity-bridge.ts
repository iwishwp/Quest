import type {
  TrustedBotCommitIdentity,
  TrustedBotIdentitySource,
  TrustedGitHubBotBindingRef,
} from '../../runtime/commit-identity.js';
import type {
  GitHubBotBindingRef,
  GitHubBotCommitIdentity,
} from '../github-apps/bot-setup.js';

export interface TrustedBotHostReadSeam {
  getBindingRefForProfile(profileId: string): GitHubBotBindingRef | undefined;
  getCommitIdentityForProfile(profileId: string): GitHubBotCommitIdentity | undefined;
}

function projectCommitIdentity(
  identity: GitHubBotCommitIdentity | undefined,
): TrustedBotCommitIdentity | undefined {
  if (!identity) return undefined;
  return Object.freeze({
    name: identity.name,
    email: identity.email,
    botId: identity.botId,
    botNodeId: identity.botNodeId,
    botLogin: identity.botLogin,
  });
}

function projectBindingRef(
  ref: GitHubBotBindingRef | undefined,
): TrustedGitHubBotBindingRef | undefined {
  if (!ref) return undefined;
  return Object.freeze({
    profileId: ref.profileId,
    role: ref.role,
    status: ref.status,
    bindingId: ref.bindingId,
    version: ref.version,
    repositories: Object.freeze(
      ref.repositories.map((repo) => Object.freeze({ fullName: repo.fullName })),
    ),
    commitIdentity: projectCommitIdentity(ref.commitIdentity),
  });
}

/**
 * Narrow, read-only, non-secret projection bridging Line B's trusted Bot host
 * (`IsolatedGitHubBotHostHandle` / `GitHubBotSetupService`) to Line C's
 * `TrustedBotIdentitySource` without exposing `appsService`, private keys,
 * tokens, socket handles, or host lifecycle methods across the isolation boundary.
 */
export function createTrustedBotIdentitySourceFromHost(
  host: TrustedBotHostReadSeam,
): TrustedBotIdentitySource {
  return Object.freeze({
    getBindingRefForProfile(profileId: string): TrustedGitHubBotBindingRef | undefined {
      return projectBindingRef(host.getBindingRefForProfile(profileId));
    },
    getCommitIdentityForProfile(profileId: string): TrustedBotCommitIdentity | undefined {
      return projectCommitIdentity(host.getCommitIdentityForProfile(profileId));
    },
  });
}
