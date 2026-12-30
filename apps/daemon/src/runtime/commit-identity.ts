import type { AgentRole, Project } from '@quest/protocol';
import { parseGitHubRepositoryFromRemote } from '../projects.js';

/**
 * Trusted Bot commit identity contract aligned with B-line `github-apps/bot-setup.ts`
 * and `host/bot-host.ts` (`getCommitIdentityForProfile` / `GitHubBotBindingRef.commitIdentity`).
 */
export interface TrustedBotCommitIdentity {
  readonly name: string;
  readonly email: string;
  readonly botId: number;
  readonly botNodeId: string;
  readonly botLogin: string;
}

export type TrustedBotRepositoryEntry =
  | string
  | {
      readonly fullName: string;
    };

/**
 * Structural contract aligned with B-line `GitHubBotBindingRef` returned by
 * `getBindingRefForProfile(profileId)` on the trusted host.
 */
export interface TrustedGitHubBotBindingRef {
  readonly profileId: string;
  readonly role: string;
  readonly status: string;
  readonly bindingId: string;
  readonly version: number | string;
  readonly repositories: readonly TrustedBotRepositoryEntry[];
  readonly commitIdentity?: TrustedBotCommitIdentity;
}

/**
 * Trusted host seam for resolving task-level Git commit identity from verified Bot bindings.
 * Ordinary clients can never supply or override this source; missing or inactive bindings
 * must fail closed and never fall back to a personal Git identity.
 */
export interface TrustedBotIdentitySource {
  getBindingRefForProfile?(profileId: string): TrustedGitHubBotBindingRef | undefined;
  getCommitIdentityForProfile?(profileId: string): TrustedBotCommitIdentity | undefined;
}

export type TaskGitCommitIdentityEnv = Readonly<
  Record<
    'GIT_AUTHOR_NAME' | 'GIT_AUTHOR_EMAIL' | 'GIT_COMMITTER_NAME' | 'GIT_COMMITTER_EMAIL',
    string
  >
>;

export type ResolvedTaskGitCommitIdentity =
  | {
      readonly mode: 'unconfigured';
      readonly env?: undefined;
    }
  | {
      readonly mode: 'trusted_bot';
      readonly identity: TrustedBotCommitIdentity;
      readonly env: TaskGitCommitIdentityEnv;
    }
  | {
      readonly mode: 'blocked_no_fallback';
      readonly reason: string;
      readonly env: TaskGitCommitIdentityEnv;
    };

const BLOCKED_GIT_IDENTITY_ENV: TaskGitCommitIdentityEnv = Object.freeze({
  GIT_AUTHOR_NAME: '',
  GIT_AUTHOR_EMAIL: '',
  GIT_COMMITTER_NAME: '',
  GIT_COMMITTER_EMAIL: '',
});

function isSafeGitIdentValue(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return false;
  // Disallow control chars, CR/LF, NUL, and angle brackets that corrupt Git ident lines.
  return !/[\r\n\0<>]/.test(trimmed);
}

function isValidCommitIdentity(value: unknown): value is TrustedBotCommitIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    isSafeGitIdentValue(rec.name) &&
    isSafeGitIdentValue(rec.email) &&
    rec.email.includes('@') &&
    typeof rec.botId === 'number' &&
    Number.isSafeInteger(rec.botId) &&
    rec.botId > 0 &&
    isSafeGitIdentValue(rec.botNodeId) &&
    isSafeGitIdentValue(rec.botLogin)
  );
}

function sameCommitIdentity(a: TrustedBotCommitIdentity, b: TrustedBotCommitIdentity): boolean {
  return (
    a.name === b.name &&
    a.email === b.email &&
    a.botId === b.botId &&
    a.botNodeId === b.botNodeId &&
    a.botLogin === b.botLogin
  );
}

function bindingCoversRepository(
  repositories: readonly TrustedBotRepositoryEntry[] | undefined,
  repoFullName: string,
): boolean {
  if (!Array.isArray(repositories) || repositories.length === 0) return false;
  const expected = repoFullName.toLowerCase();
  return repositories.some((entry) => {
    const candidate =
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object' && typeof entry.fullName === 'string'
          ? entry.fullName
          : '';
    return candidate.trim().toLowerCase() === expected;
  });
}

/**
 * Resolves task-scoped Git author/committer environment variables from a trusted host Bot binding.
 * Never mutates global or repository Git config and never rewrites history.
 */
export function resolveTaskGitCommitIdentity(input: {
  readonly profileId: string;
  readonly project?: Pick<Project, 'isGitRepo' | 'remoteUrl'>;
  readonly trustedBotIdentitySource?: TrustedBotIdentitySource;
}): ResolvedTaskGitCommitIdentity {
  const { profileId, project, trustedBotIdentitySource } = input;
  if (!trustedBotIdentitySource) {
    return { mode: 'unconfigured' };
  }
  if (!project?.isGitRepo) {
    return { mode: 'unconfigured' };
  }
  const repoFullName = parseGitHubRepositoryFromRemote(project.remoteUrl);
  if (!repoFullName) {
    return { mode: 'unconfigured' };
  }

  let bindingIdentity: TrustedBotCommitIdentity | undefined;
  if (typeof trustedBotIdentitySource.getBindingRefForProfile === 'function') {
    let ref: TrustedGitHubBotBindingRef | undefined;
    try {
      ref = trustedBotIdentitySource.getBindingRefForProfile(profileId);
    } catch {
      return { mode: 'blocked_no_fallback', reason: 'trusted_binding_lookup_failed', env: BLOCKED_GIT_IDENTITY_ENV };
    }
    if (!ref) {
      return { mode: 'blocked_no_fallback', reason: 'binding_not_found', env: BLOCKED_GIT_IDENTITY_ENV };
    }
    if (ref.profileId !== profileId) {
      return { mode: 'blocked_no_fallback', reason: 'binding_profile_mismatch', env: BLOCKED_GIT_IDENTITY_ENV };
    }
    if (ref.status !== 'active') {
      return { mode: 'blocked_no_fallback', reason: 'binding_not_active', env: BLOCKED_GIT_IDENTITY_ENV };
    }
    if (!bindingCoversRepository(ref.repositories, repoFullName)) {
      return { mode: 'blocked_no_fallback', reason: 'binding_repository_not_authorized', env: BLOCKED_GIT_IDENTITY_ENV };
    }
    if (!isValidCommitIdentity(ref.commitIdentity)) {
      return { mode: 'blocked_no_fallback', reason: 'binding_commit_identity_invalid', env: BLOCKED_GIT_IDENTITY_ENV };
    }
    bindingIdentity = ref.commitIdentity;
  }

  let directIdentity: TrustedBotCommitIdentity | undefined;
  if (typeof trustedBotIdentitySource.getCommitIdentityForProfile === 'function') {
    let candidate: TrustedBotCommitIdentity | undefined;
    try {
      candidate = trustedBotIdentitySource.getCommitIdentityForProfile(profileId);
    } catch {
      return { mode: 'blocked_no_fallback', reason: 'commit_identity_lookup_failed', env: BLOCKED_GIT_IDENTITY_ENV };
    }
    if (!isValidCommitIdentity(candidate)) {
      return { mode: 'blocked_no_fallback', reason: 'commit_identity_missing_or_invalid', env: BLOCKED_GIT_IDENTITY_ENV };
    }
    directIdentity = candidate;
  }

  if (bindingIdentity && directIdentity && !sameCommitIdentity(bindingIdentity, directIdentity)) {
    return { mode: 'blocked_no_fallback', reason: 'commit_identity_mismatch', env: BLOCKED_GIT_IDENTITY_ENV };
  }

  const resolved = bindingIdentity ?? directIdentity;
  if (!resolved) {
    return { mode: 'blocked_no_fallback', reason: 'no_trusted_commit_identity', env: BLOCKED_GIT_IDENTITY_ENV };
  }

  return {
    mode: 'trusted_bot',
    identity: Object.freeze({ ...resolved }),
    env: Object.freeze({
      GIT_AUTHOR_NAME: resolved.name,
      GIT_AUTHOR_EMAIL: resolved.email,
      GIT_COMMITTER_NAME: resolved.name,
      GIT_COMMITTER_EMAIL: resolved.email,
    }),
  };
}

/**
 * Computes task-scoped Git environment overrides for a runtime subprocess.
 * When `gitCommitIdentityEnv` is explicitly provided by the daemon (either a verified Bot
 * identity or the fail-closed empty override), legacy `role.providerBot` is never used.
 */
export function buildGitIdentityEnvOverrides(
  role: Pick<AgentRole, 'providerBot'>,
  gitCommitIdentityEnv?: TaskGitCommitIdentityEnv,
  opts?: { allowLegacyProviderBot?: boolean },
): Record<string, string> | undefined {
  if (gitCommitIdentityEnv) {
    return { ...gitCommitIdentityEnv };
  }
  if (opts?.allowLegacyProviderBot && role.providerBot) {
    return {
      GIT_AUTHOR_NAME: role.providerBot.gitName,
      GIT_AUTHOR_EMAIL: role.providerBot.gitEmail,
      GIT_COMMITTER_NAME: role.providerBot.gitName,
      GIT_COMMITTER_EMAIL: role.providerBot.gitEmail,
    };
  }
  return undefined;
}
