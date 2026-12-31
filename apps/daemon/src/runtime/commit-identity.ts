import { createHash } from 'node:crypto';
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

/**
 * Async cross-process trusted host seam (e.g. Unix socket `SO_PEERCRED` projection client).
 */
export interface AsyncTrustedBotIdentitySource {
  getBindingRefForProfile?(
    profileId: string,
  ): Promise<TrustedGitHubBotBindingRef | undefined> | TrustedGitHubBotBindingRef | undefined;
  getCommitIdentityForProfile?(
    profileId: string,
  ): Promise<TrustedBotCommitIdentity | undefined> | TrustedBotCommitIdentity | undefined;
}

export type TrustedBotIdentitySourceLike =
  | TrustedBotIdentitySource
  | AsyncTrustedBotIdentitySource;

export type TaskGitCommitIdentityEnv = Readonly<
  Record<
    'GIT_AUTHOR_NAME' | 'GIT_AUTHOR_EMAIL' | 'GIT_COMMITTER_NAME' | 'GIT_COMMITTER_EMAIL',
    string
  >
>;

export type ResolvedTaskGitCommitIdentity =
  | {
      readonly mode: 'unconfigured';
      readonly fingerprint: string;
      readonly env?: undefined;
    }
  | {
      readonly mode: 'trusted_bot';
      readonly fingerprint: string;
      readonly identity: TrustedBotCommitIdentity;
      readonly env: TaskGitCommitIdentityEnv;
    }
  | {
      readonly mode: 'blocked_no_fallback';
      readonly fingerprint: string;
      readonly reason: string;
      readonly env: TaskGitCommitIdentityEnv;
    };

const BLOCKED_GIT_IDENTITY_ENV: TaskGitCommitIdentityEnv = Object.freeze({
  GIT_AUTHOR_NAME: '',
  GIT_AUTHOR_EMAIL: '',
  GIT_COMMITTER_NAME: '',
  GIT_COMMITTER_EMAIL: '',
});

function computeIdentityFingerprint(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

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
  /** Live Git inspection of the task's actual effective working directory (cwd/worktree). */
  readonly actualRepo?: Pick<Project, 'isGitRepo' | 'remoteUrl'>;
  readonly trustedBotIdentitySource?: TrustedBotIdentitySource;
}): ResolvedTaskGitCommitIdentity {
  const { profileId, project, actualRepo, trustedBotIdentitySource } = input;
  const blocked = (reason: string, repoKey?: string): ResolvedTaskGitCommitIdentity => ({
    mode: 'blocked_no_fallback',
    reason,
    fingerprint: computeIdentityFingerprint(['blocked_no_fallback', reason, repoKey ?? '']),
    env: BLOCKED_GIT_IDENTITY_ENV,
  });

  if (!trustedBotIdentitySource) {
    return { mode: 'unconfigured', fingerprint: 'unconfigured' };
  }

  const projectGitHubRepo = project?.isGitRepo
    ? parseGitHubRepositoryFromRemote(project.remoteUrl)
    : undefined;
  let repoFullName: string | undefined;

  if (actualRepo !== undefined) {
    const actualGitHubRepo = actualRepo.isGitRepo
      ? parseGitHubRepositoryFromRemote(actualRepo.remoteUrl)
      : undefined;
    if (
      projectGitHubRepo
      && (!actualGitHubRepo || actualGitHubRepo.toLowerCase() !== projectGitHubRepo.toLowerCase())
    ) {
      // Never apply reassigned Project B's Bot identity to an actual working directory belonging to Repo A or non-GitHub.
      return blocked('actual_repo_mismatch', `${projectGitHubRepo.toLowerCase()}=>${actualGitHubRepo?.toLowerCase() ?? 'none'}`);
    }
    repoFullName = actualGitHubRepo;
  } else {
    repoFullName = projectGitHubRepo;
  }

  if (!repoFullName) {
    return { mode: 'unconfigured', fingerprint: 'unconfigured' };
  }
  const repoKey = repoFullName.toLowerCase();

  let bindingIdentity: TrustedBotCommitIdentity | undefined;
  let bindingId: string | undefined;
  let bindingVersion: number | string | undefined;
  if (typeof trustedBotIdentitySource.getBindingRefForProfile === 'function') {
    let ref: TrustedGitHubBotBindingRef | undefined;
    try {
      ref = trustedBotIdentitySource.getBindingRefForProfile(profileId);
    } catch {
      return blocked('trusted_binding_lookup_failed', repoKey);
    }
    if (!ref) {
      return blocked('binding_not_found', repoKey);
    }
    if (ref.profileId !== profileId) {
      return blocked('binding_profile_mismatch', repoKey);
    }
    if (ref.status !== 'active') {
      return blocked('binding_not_active', repoKey);
    }
    if (!bindingCoversRepository(ref.repositories, repoFullName)) {
      return blocked('binding_repository_not_authorized', repoKey);
    }
    if (!isValidCommitIdentity(ref.commitIdentity)) {
      return blocked('binding_commit_identity_invalid', repoKey);
    }
    bindingIdentity = ref.commitIdentity;
    bindingId = ref.bindingId;
    bindingVersion = ref.version;
  }

  let directIdentity: TrustedBotCommitIdentity | undefined;
  if (typeof trustedBotIdentitySource.getCommitIdentityForProfile === 'function') {
    let candidate: TrustedBotCommitIdentity | undefined;
    try {
      candidate = trustedBotIdentitySource.getCommitIdentityForProfile(profileId);
    } catch {
      return blocked('commit_identity_lookup_failed', repoKey);
    }
    if (!isValidCommitIdentity(candidate)) {
      return blocked('commit_identity_missing_or_invalid', repoKey);
    }
    directIdentity = candidate;
  }

  if (bindingIdentity && directIdentity && !sameCommitIdentity(bindingIdentity, directIdentity)) {
    return blocked('commit_identity_mismatch', repoKey);
  }

  const resolved = bindingIdentity ?? directIdentity;
  if (!resolved) {
    return blocked('no_trusted_commit_identity', repoKey);
  }

  const env: TaskGitCommitIdentityEnv = Object.freeze({
    GIT_AUTHOR_NAME: resolved.name,
    GIT_AUTHOR_EMAIL: resolved.email,
    GIT_COMMITTER_NAME: resolved.name,
    GIT_COMMITTER_EMAIL: resolved.email,
  });

  return {
    mode: 'trusted_bot',
    fingerprint: computeIdentityFingerprint([
      'trusted_bot',
      repoKey,
      bindingId ?? '',
      bindingVersion ?? '',
      resolved.name,
      resolved.email,
      resolved.botId,
      resolved.botNodeId,
      resolved.botLogin,
    ]),
    identity: Object.freeze({ ...resolved }),
    env,
  };
}

/**
 * Async variant of `resolveTaskGitCommitIdentity` that supports real cross-process
 * trusted Bot identity projection sources (e.g. Unix socket `SO_PEERCRED` clients)
 * as well as synchronous sources. Any lookup error or missing/inactive binding fails
 * closed with `blocked_no_fallback` and never falls back to personal Git identity.
 */
export async function resolveTaskGitCommitIdentityAsync(input: {
  readonly profileId: string;
  readonly project?: Pick<Project, 'isGitRepo' | 'remoteUrl'>;
  readonly actualRepo?: Pick<Project, 'isGitRepo' | 'remoteUrl'>;
  readonly trustedBotIdentitySource?: TrustedBotIdentitySourceLike;
}): Promise<ResolvedTaskGitCommitIdentity> {
  const { profileId, project, actualRepo, trustedBotIdentitySource } = input;
  if (!trustedBotIdentitySource) {
    return { mode: 'unconfigured', fingerprint: 'unconfigured' };
  }

  const projectGitHubRepo = project?.isGitRepo
    ? parseGitHubRepositoryFromRemote(project.remoteUrl)
    : undefined;
  let repoFullName: string | undefined;

  if (actualRepo !== undefined) {
    const actualGitHubRepo = actualRepo.isGitRepo
      ? parseGitHubRepositoryFromRemote(actualRepo.remoteUrl)
      : undefined;
    if (
      projectGitHubRepo
      && (!actualGitHubRepo || actualGitHubRepo.toLowerCase() !== projectGitHubRepo.toLowerCase())
    ) {
      return {
        mode: 'blocked_no_fallback',
        reason: 'actual_repo_mismatch',
        fingerprint: computeIdentityFingerprint([
          'blocked_no_fallback',
          'actual_repo_mismatch',
          `${projectGitHubRepo.toLowerCase()}=>${actualGitHubRepo?.toLowerCase() ?? 'none'}`,
        ]),
        env: BLOCKED_GIT_IDENTITY_ENV,
      };
    }
    repoFullName = actualGitHubRepo;
  } else {
    repoFullName = projectGitHubRepo;
  }

  if (!repoFullName) {
    return { mode: 'unconfigured', fingerprint: 'unconfigured' };
  }
  const repoKey = repoFullName.toLowerCase();

  let preloadedBinding: TrustedGitHubBotBindingRef | undefined;
  let bindingLookupFailed = false;
  if (typeof trustedBotIdentitySource.getBindingRefForProfile === 'function') {
    try {
      preloadedBinding = await trustedBotIdentitySource.getBindingRefForProfile(profileId);
    } catch {
      bindingLookupFailed = true;
    }
  }
  if (bindingLookupFailed) {
    return {
      mode: 'blocked_no_fallback',
      reason: 'trusted_binding_lookup_failed',
      fingerprint: computeIdentityFingerprint([
        'blocked_no_fallback',
        'trusted_binding_lookup_failed',
        repoKey,
      ]),
      env: BLOCKED_GIT_IDENTITY_ENV,
    };
  }

  let preloadedDirect: TrustedBotCommitIdentity | undefined;
  let directLookupFailed = false;
  if (typeof trustedBotIdentitySource.getCommitIdentityForProfile === 'function') {
    try {
      preloadedDirect = await trustedBotIdentitySource.getCommitIdentityForProfile(profileId);
    } catch {
      directLookupFailed = true;
    }
  }
  if (directLookupFailed) {
    return {
      mode: 'blocked_no_fallback',
      reason: 'commit_identity_lookup_failed',
      fingerprint: computeIdentityFingerprint([
        'blocked_no_fallback',
        'commit_identity_lookup_failed',
        repoKey,
      ]),
      env: BLOCKED_GIT_IDENTITY_ENV,
    };
  }

  const syncAdapter: TrustedBotIdentitySource = {
    ...(typeof trustedBotIdentitySource.getBindingRefForProfile === 'function'
      ? { getBindingRefForProfile: () => preloadedBinding }
      : {}),
    ...(typeof trustedBotIdentitySource.getCommitIdentityForProfile === 'function'
      ? { getCommitIdentityForProfile: () => preloadedDirect }
      : {}),
  };

  return resolveTaskGitCommitIdentity({
    profileId,
    project,
    actualRepo,
    trustedBotIdentitySource: syncAdapter,
  });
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
