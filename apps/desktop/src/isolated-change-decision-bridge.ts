import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface DesktopChangeDecisionStatus {
  readonly platform: string;
  readonly state: 'unavailable' | 'locked' | 'ready';
  readonly reason:
    | 'ok'
    | 'unsupported_platform'
    | 'service_missing'
    | 'isolation_unverified'
    | 'human_verification_required'
    | 'unreachable';
}

export interface DesktopChangeDecisionExpectedSnapshot {
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly title: string;
  readonly review: string;
  readonly impact: string;
  readonly independentReview: 'passed';
}

export interface DesktopRecordHumanDecisionPayload {
  readonly projectId: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly ref: {
    readonly provider: 'github';
    readonly repository: string;
    readonly number: number;
  };
  readonly mergeIdentityMode: 'human' | 'agent_profile';
  readonly mergePolicyRevision: number;
  readonly decisionKind: 'approve_only' | 'approve_and_merge';
  readonly expectedSnapshot: DesktopChangeDecisionExpectedSnapshot;
  readonly ttlMs?: number;
}

export interface DesktopRecordedHumanDecisionReceipt {
  readonly decisionId: string;
  readonly bindingId: string;
  readonly decisionKind: 'approve_only' | 'approve_and_merge';
  readonly headSha: string;
  readonly decidedAtMs: number;
  readonly expiresAtMs: number;
}

export type DesktopRecordHumanDecisionResult =
  | { readonly ok: true; readonly receipt: DesktopRecordedHumanDecisionReceipt }
  | { readonly ok: false; readonly code: string; readonly message?: string };

export type DesktopRevokeHumanDecisionResult =
  | { readonly ok: true; readonly revokedCount: number }
  | { readonly ok: false; readonly code: string; readonly message?: string };

export interface DesktopLinkedHumanSessionReceipt {
  readonly questSessionId: string;
  readonly humanLogin: string;
}

export type DesktopLinkHumanSessionResult =
  | { readonly ok: true; readonly receipt: DesktopLinkedHumanSessionReceipt }
  | { readonly ok: false; readonly code: string; readonly message?: string };

export type DesktopUnlinkHumanSessionResult =
  | { readonly ok: true; readonly unlinked: boolean }
  | { readonly ok: false; readonly code: string; readonly message?: string };

export type DesktopTrackReviewerUnavailableReason =
  | 'binding_missing_or_inactive'
  | 'binding_role_mismatch'
  | 'binding_rebound_confirmation_required'
  | 'repository_not_authorized'
  | 'reviewer_not_independent';

export interface DesktopTrackReviewerReceipt {
  readonly reviewerProfileId?: string;
  readonly revision: number;
  readonly requiresConfirmation?: true;
  readonly reason?: DesktopTrackReviewerUnavailableReason;
}

export type DesktopGetTrackReviewerResult =
  | { readonly ok: true; readonly receipt: DesktopTrackReviewerReceipt }
  | { readonly ok: false; readonly code: string; readonly message?: string };

export interface DesktopExpectedReviewerBindingPayload {
  readonly bindingId: string;
  readonly appId: number;
  readonly appNodeId: string;
  readonly botId: number;
  readonly botNodeId: string;
  readonly installationId: number;
}

export interface DesktopSetTrackReviewerPayload {
  readonly projectId: string;
  readonly repository: string;
  readonly reviewerProfileId: string;
  readonly expectedRevision: number;
  readonly executorProfileId?: string;
  readonly expectedReviewerBinding: DesktopExpectedReviewerBindingPayload;
}

export interface DesktopSetTrackReviewerReceipt {
  readonly reviewerProfileId: string;
  readonly revision: number;
}

export type DesktopSetTrackReviewerResult =
  | { readonly ok: true; readonly receipt: DesktopSetTrackReviewerReceipt }
  | { readonly ok: false; readonly code: string; readonly message?: string };

export interface DesktopPrepareTrackProjectPolicyPayload {
  readonly mergeIdentityMode: 'human' | 'agent_profile';
  readonly mergePolicyRevision: number;
  readonly defaultExecutorProfileId?: string;
}

export interface DesktopPrepareTrackPayload {
  readonly projectId: string;
  readonly taskId: string;
  readonly executorProfileId: string;
  readonly ref: {
    readonly provider: 'github';
    readonly repository: string;
    readonly number: number;
  };
  readonly projectPolicy: DesktopPrepareTrackProjectPolicyPayload;
}

export interface DesktopPreparedTrackReceipt {
  readonly questSessionId: string;
  readonly projectId: string;
  readonly taskId: string;
  readonly repository: string;
  readonly repositoryId: string;
  readonly number: number;
  readonly pinnedExecutorProfileId: string;
  readonly reviewerProfileId: string;
  readonly mergeIdentityMode: 'human' | 'agent_profile';
  readonly mergePolicyRevision: number;
  readonly policyConfirmed: boolean;
}

export type DesktopPrepareTrackResult =
  | { readonly ok: true; readonly receipt: DesktopPreparedTrackReceipt }
  | { readonly ok: false; readonly code: string; readonly message?: string };

/**
 * Full narrow client interface matching Track D's `IsolatedChangeDecisionClient`
 * (`apps/daemon/src/credential-broker/change-ipc/decision-client.ts`).
 */
export interface IsolatedChangeDecisionClientLike {
  readonly enabled: boolean;
  getStatus(): Promise<DesktopChangeDecisionStatus>;
  linkSession?(payload: { readonly questSessionId: string }): Promise<DesktopLinkHumanSessionResult>;
  unlinkSession?(payload: { readonly questSessionId: string }): Promise<DesktopUnlinkHumanSessionResult>;
  getTrackReviewer?(payload: {
    readonly projectId: string;
    readonly repository: string;
  }): Promise<DesktopGetTrackReviewerResult>;
  setTrackReviewer?(payload: DesktopSetTrackReviewerPayload): Promise<DesktopSetTrackReviewerResult>;
  prepareTrack?(payload: DesktopPrepareTrackPayload): Promise<DesktopPrepareTrackResult>;
  recordDecision(payload: DesktopRecordHumanDecisionPayload): Promise<DesktopRecordHumanDecisionResult>;
  revokeDecision(payload: {
    readonly decisionId?: string;
    readonly projectId?: string;
    readonly taskId?: string;
  }): Promise<DesktopRevokeHumanDecisionResult>;
}

/**
 * Strict full Track D decision client interface required by `DesktopChangeTrackCoordinator`.
 */
export interface IsolatedChangeDecisionFullClient extends IsolatedChangeDecisionClientLike {
  linkSession(payload: { readonly questSessionId: string }): Promise<DesktopLinkHumanSessionResult>;
  unlinkSession(payload: { readonly questSessionId: string }): Promise<DesktopUnlinkHumanSessionResult>;
  getTrackReviewer(payload: {
    readonly projectId: string;
    readonly repository: string;
  }): Promise<DesktopGetTrackReviewerResult>;
  setTrackReviewer(payload: DesktopSetTrackReviewerPayload): Promise<DesktopSetTrackReviewerResult>;
  prepareTrack(payload: DesktopPrepareTrackPayload): Promise<DesktopPrepareTrackResult>;
}

export function isFullTrackDecisionClient(
  client: IsolatedChangeDecisionClientLike | null | undefined,
): client is IsolatedChangeDecisionFullClient {
  return Boolean(
    client
    && typeof client.linkSession === 'function'
    && typeof client.unlinkSession === 'function'
    && typeof client.getTrackReviewer === 'function'
    && typeof client.setTrackReviewer === 'function'
    && typeof client.prepareTrack === 'function',
  );
}

export interface LoadDesktopChangeDecisionClientOptions {
  readonly platform?: string;
  readonly baseDir?: string;
  readonly decisionSocketPath?: string;
  readonly brokerUid?: number;
  readonly helperBinaryPath?: string;
  readonly timeoutMs?: number;
}

interface DecisionClientModuleExports {
  createIsolatedChangeDecisionClient?: (config?: {
    readonly platform?: string;
    readonly decisionSocketPath?: string;
    readonly brokerUid?: number;
    readonly helperBinaryPath?: string;
    readonly timeoutMs?: number;
  }) => IsolatedChangeDecisionFullClient;
}

/**
 * Resolves the compiled narrow decision client exclusively for Desktop Main
 * relative to the trusted installation directory (`baseDir`).
 *
 * Security invariants:
 * - NEVER falls back to `process.cwd()` or environment variables.
 * - Rejects symlinks and non-regular files.
 */
export function resolveChangeDecisionClientModulePath(
  baseDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  const candidate = path.resolve(
    baseDir,
    '../../daemon/dist/credential-broker/change-ipc/decision-client.js',
  );
  try {
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return undefined;
    }
    return candidate;
  } catch {
    return undefined;
  }
}

export async function loadDesktopIsolatedChangeDecisionClient(
  options: LoadDesktopChangeDecisionClientOptions = {},
): Promise<IsolatedChangeDecisionFullClient | null> {
  const modulePath = resolveChangeDecisionClientModulePath(options.baseDir);
  if (!modulePath) {
    return null;
  }

  try {
    const loaded = (await import(pathToFileURL(modulePath).href)) as DecisionClientModuleExports;
    if (typeof loaded.createIsolatedChangeDecisionClient !== 'function') {
      return null;
    }
    return loaded.createIsolatedChangeDecisionClient({
      platform: options.platform ?? process.platform,
      decisionSocketPath: options.decisionSocketPath,
      brokerUid: options.brokerUid,
      helperBinaryPath: options.helperBinaryPath,
      timeoutMs: options.timeoutMs,
    });
  } catch {
    return null;
  }
}
