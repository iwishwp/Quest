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

export interface IsolatedChangeDecisionClientLike {
  readonly enabled: boolean;
  getStatus(): Promise<DesktopChangeDecisionStatus>;
  recordDecision(payload: DesktopRecordHumanDecisionPayload): Promise<DesktopRecordHumanDecisionResult>;
  revokeDecision(payload: {
    readonly decisionId?: string;
    readonly projectId?: string;
    readonly taskId?: string;
  }): Promise<DesktopRevokeHumanDecisionResult>;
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
  }) => IsolatedChangeDecisionClientLike;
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
): Promise<IsolatedChangeDecisionClientLike | null> {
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
