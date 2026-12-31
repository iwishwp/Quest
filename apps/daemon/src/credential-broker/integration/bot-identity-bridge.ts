import type {
  AsyncTrustedBotIdentitySource,
  TrustedBotCommitIdentity,
  TrustedBotIdentitySource,
  TrustedGitHubBotBindingRef,
} from '../../runtime/commit-identity.js';
import type {
  GitHubBotBindingRef,
  GitHubBotCommitIdentity,
} from '../github-apps/bot-setup.js';
import {
  parseBotBrokerIpcResponse,
  serializeBotBrokerIpcMessage,
} from '../host/bot-protocol.js';
import {
  sendLinuxPeerCredRequest,
  type LinuxPeerCredClientResult,
} from '../host/linux-peercred.js';

export interface TrustedBotHostReadSeam {
  getBindingRefForProfile(profileId: string): GitHubBotBindingRef | undefined;
  getCommitIdentityForProfile(profileId: string): GitHubBotCommitIdentity | undefined;
}

export interface CrossProcessBotIdentitySourceOptions {
  readonly platform?: string;
  readonly linux?: {
    readonly socketPath?: string;
    readonly expectServerUid?: number;
    readonly helperBinaryPath?: string;
    readonly timeoutMs?: number;
    /**
     * Test-only seam for unprivileged same-UID local integration tests.
     * Production callers MUST leave this unset (`true`).
     */
    readonly forbidSameUid?: boolean;
    readonly transport?: (input: {
      readonly socketPath: string;
      readonly payload: string;
      readonly forbidSameUid: boolean;
      readonly expectServerUid?: number;
      readonly helperBinaryPath?: string;
      readonly timeoutMs?: number;
    }) => Promise<LinuxPeerCredClientResult>;
  };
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

/**
 * Real cross-process trusted narrow client (Line C -> Line B/D isolated Bot host)
 * over Linux Unix socket + kernel `SO_PEERCRED`.
 *
 * Security invariants:
 * - Reads ONLY non-secret Bot binding & commit-identity projections (`github_bot.get_identity_projection`).
 * - Never touches private keys, installation tokens, or in-process broker host objects.
 * - Fails closed (`undefined` -> `blocked_no_fallback`) whenever the isolated broker
 *   socket is missing, unreachable, unverified, non-Linux, or returns malformed data.
 * - Production default enforces `forbidSameUid: true`.
 */
export function createCrossProcessBotIdentitySource(
  options: CrossProcessBotIdentitySourceOptions = {},
): AsyncTrustedBotIdentitySource {
  const platform = options.platform ?? process.platform;
  const linuxOpts = options.linux;
  const send = linuxOpts?.transport ?? sendLinuxPeerCredRequest;
  const forbidSameUid = linuxOpts?.forbidSameUid ?? true;

  async function fetchProjection(profileId: string): Promise<GitHubBotBindingRef | undefined> {
    if (platform !== 'linux') {
      return undefined;
    }
    if (!linuxOpts?.socketPath || linuxOpts.socketPath.trim().length === 0) {
      return undefined;
    }
    if (typeof profileId !== 'string' || profileId.trim().length === 0) {
      return undefined;
    }
    const raw = await send({
      socketPath: linuxOpts.socketPath,
      payload: serializeBotBrokerIpcMessage({
        version: 1,
        method: 'github_bot.get_identity_projection',
        payload: { profileId },
      }),
      forbidSameUid,
      expectServerUid: linuxOpts.expectServerUid,
      helperBinaryPath: linuxOpts.helperBinaryPath,
      timeoutMs: linuxOpts.timeoutMs,
    });
    if (!raw.ok || !raw.response) {
      return undefined;
    }
    const parsed = parseBotBrokerIpcResponse(raw.response);
    if (
      !parsed
      || !parsed.ok
      || parsed.method !== 'github_bot.get_identity_projection'
      || !parsed.binding
    ) {
      return undefined;
    }
    return parsed.binding;
  }

  return Object.freeze({
    async getBindingRefForProfile(profileId: string): Promise<TrustedGitHubBotBindingRef | undefined> {
      const ref = await fetchProjection(profileId);
      return projectBindingRef(ref);
    },
    async getCommitIdentityForProfile(profileId: string): Promise<TrustedBotCommitIdentity | undefined> {
      const ref = await fetchProjection(profileId);
      return projectCommitIdentity(ref?.commitIdentity);
    },
  });
}
