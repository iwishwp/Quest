import { isUsableHelperBinary } from './linux-peercred.js';
import { defaultCommandRunner, type CommandRunner } from './linux-session-attestation.js';
import type { KernelPeerCredentials } from './types.js';

export type HumanVerificationTier = 'routine' | 'high_risk';

export type LinuxHumanVerificationBackend = 'disabled' | 'polkit' | 'pam';

export interface LinuxHumanVerificationRequest {
  readonly tier: HumanVerificationTier;
  readonly action: string;
  readonly peerCred: KernelPeerCredentials;
  readonly startTimeTicks?: string;
  readonly sessionId: string;
  readonly allowUserInteraction?: boolean;
}

export interface LinuxHumanVerificationResult {
  readonly verified: boolean;
  readonly backend: LinuxHumanVerificationBackend;
  readonly tier: HumanVerificationTier;
  readonly reason:
    | 'ok'
    | 'disabled'
    | 'unavailable'
    | 'denied'
    | 'interaction_required'
    | 'cancelled'
    | 'session_invalidated'
    | 'missing_process_start_time'
    | 'invalid_config';
  readonly cached?: boolean;
  readonly verifiedAt?: number;
}

export interface LinuxHumanVerificationProvider {
  readonly backend: LinuxHumanVerificationBackend;
  verify(request: LinuxHumanVerificationRequest): Promise<LinuxHumanVerificationResult>;
  invalidateSession(sessionId: string): void;
  clear(): void;
}

export interface LinuxHumanVerificationOptions {
  readonly backend: LinuxHumanVerificationBackend;
  readonly binaryPath?: string;
  readonly routineActionId?: string;
  readonly highRiskActionId?: string;
  readonly pamServiceName?: string;
  readonly routineCacheTtlMs?: number;
  readonly timeoutMs?: number;
  readonly clock?: () => number;
  readonly commandRunner?: CommandRunner;
}

const DEFAULT_POLKIT_ROUTINE_ACTION = 'com.quest.credential-broker.session';
const DEFAULT_POLKIT_HIGH_RISK_ACTION = 'com.quest.credential-broker.high-risk';
const DEFAULT_PAM_SERVICE = 'quest-credential-broker';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_ROUTINE_CACHE_TTL_MS = 60_000;
const MAX_ROUTINE_CACHE_TTL_MS = 300_000;

const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function isSafeIdentifier(value: string | undefined): value is string {
  return typeof value === 'string' && SAFE_IDENTIFIER_PATTERN.test(value);
}

/**
 * Creates a fail-closed Linux OS-level human verification provider backed by
 * Polkit (`pkcheck`) or a pre-provisioned PAM verifier binary.
 *
 * Security invariants:
 * - Default/disabled backend ALWAYS returns `{ verified: false, reason: 'disabled' }`.
 * - Never searches PATH or invokes a shell; requires an absolute, non-symlink executable.
 * - Polkit uses `pid,startTime,uid` to defeat PID reuse races.
 * - `high_risk` operations NEVER reuse cached grants; they always trigger fresh OS auth.
 * - Passive checks (`allowUserInteraction: false`) never trigger unexpected UI prompts.
 */
export function createLinuxHumanVerificationProvider(
  options: LinuxHumanVerificationOptions,
): LinuxHumanVerificationProvider {
  const clock = options.clock ?? (() => Date.now());
  const runner = options.commandRunner ?? defaultCommandRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const routineCacheTtlMs = Math.min(
    MAX_ROUTINE_CACHE_TTL_MS,
    Math.max(0, options.routineCacheTtlMs ?? DEFAULT_ROUTINE_CACHE_TTL_MS),
  );

  // Cache ONLY for routine tier, keyed by `${sessionId}\0${uid}\0${pid}\0${startTimeTicks}`.
  const routineGrants = new Map<string, { readonly sessionId: string; readonly expiresAt: number }>();
  // Monotonic invalidation sequence to reject late-resolving in-flight verifications.
  let invalidationSeq = 0;
  let clearedAtSeq = 0;
  const sessionInvalidatedAt = new Map<string, number>();

  function wasInvalidatedSince(sessionId: string, startSeq: number): boolean {
    return clearedAtSeq > startSeq || (sessionInvalidatedAt.get(sessionId) ?? 0) > startSeq;
  }

  function cacheKey(req: LinuxHumanVerificationRequest): string | undefined {
    if (!req.startTimeTicks || !/^\d+$/.test(req.startTimeTicks)) return undefined;
    return `${req.sessionId}\0${req.peerCred.uid}\0${req.peerCred.pid}\0${req.startTimeTicks}`;
  }

  function readCachedRoutine(req: LinuxHumanVerificationRequest): boolean {
    if (req.tier !== 'routine' || routineCacheTtlMs <= 0) return false;
    const key = cacheKey(req);
    if (!key) return false;
    const entry = routineGrants.get(key);
    if (!entry) return false;
    if (clock() >= entry.expiresAt) {
      routineGrants.delete(key);
      return false;
    }
    return true;
  }

  function writeCachedRoutine(req: LinuxHumanVerificationRequest, nowMs: number): void {
    if (req.tier !== 'routine' || routineCacheTtlMs <= 0) return;
    const key = cacheKey(req);
    if (!key) return;
    routineGrants.set(key, {
      sessionId: req.sessionId,
      expiresAt: nowMs + routineCacheTtlMs,
    });
  }

  return {
    backend: options.backend,

    async verify(request: LinuxHumanVerificationRequest): Promise<LinuxHumanVerificationResult> {
      if (options.backend === 'disabled') {
        return {
          verified: false,
          backend: 'disabled',
          tier: request.tier,
          reason: 'disabled',
        };
      }

      if (!isSafeIdentifier(request.action) || !request.sessionId.trim()) {
        return {
          verified: false,
          backend: options.backend,
          tier: request.tier,
          reason: 'invalid_config',
        };
      }

      if (!request.startTimeTicks || !/^\d+$/.test(request.startTimeTicks)) {
        return {
          verified: false,
          backend: options.backend,
          tier: request.tier,
          reason: 'missing_process_start_time',
        };
      }

      if (readCachedRoutine(request)) {
        return {
          verified: true,
          backend: options.backend,
          tier: request.tier,
          reason: 'ok',
          cached: true,
          verifiedAt: clock(),
        };
      }

      if (!options.binaryPath || (!options.commandRunner && !isUsableHelperBinary(options.binaryPath))) {
        return {
          verified: false,
          backend: options.backend,
          tier: request.tier,
          reason: 'unavailable',
        };
      }

      const startSeq = invalidationSeq;

      if (options.backend === 'polkit') {
        const actionId = request.tier === 'high_risk'
          ? (options.highRiskActionId ?? DEFAULT_POLKIT_HIGH_RISK_ACTION)
          : (options.routineActionId ?? DEFAULT_POLKIT_ROUTINE_ACTION);
        if (!isSafeIdentifier(actionId)) {
          return {
            verified: false,
            backend: 'polkit',
            tier: request.tier,
            reason: 'invalid_config',
          };
        }

        const args = [
          '--action-id',
          actionId,
          '--process',
          `${request.peerCred.pid},${request.startTimeTicks},${request.peerCred.uid}`,
        ];
        if (request.allowUserInteraction === true) {
          args.push('--allow-user-interaction');
        }

        const res = await runner(options.binaryPath, args, timeoutMs);
        if (wasInvalidatedSince(request.sessionId, startSeq)) {
          return {
            verified: false,
            backend: 'polkit',
            tier: request.tier,
            reason: 'session_invalidated',
          };
        }
        if (res.exitCode === 0) {
          const nowMs = clock();
          writeCachedRoutine(request, nowMs);
          return {
            verified: true,
            backend: 'polkit',
            tier: request.tier,
            reason: 'ok',
            cached: false,
            verifiedAt: nowMs,
          };
        }
        if (res.exitCode === 1) {
          return {
            verified: false,
            backend: 'polkit',
            tier: request.tier,
            reason: 'denied',
          };
        }
        // pkcheck(1): 0 authorized, 1 not authorized, 2 obtainable with interaction,
        // 3 dialog dismissed, other values are errors.
        if (res.exitCode === 2) {
          return {
            verified: false,
            backend: 'polkit',
            tier: request.tier,
            reason: 'interaction_required',
          };
        }
        if (res.exitCode === 3) {
          return {
            verified: false,
            backend: 'polkit',
            tier: request.tier,
            reason: 'cancelled',
          };
        }
        return {
          verified: false,
          backend: 'polkit',
          tier: request.tier,
          reason: 'unavailable',
        };
      }

      // PAM external non-shell verifier adapter
      const pamService = options.pamServiceName ?? DEFAULT_PAM_SERVICE;
      if (!isSafeIdentifier(pamService)) {
        return {
          verified: false,
          backend: 'pam',
          tier: request.tier,
          reason: 'invalid_config',
        };
      }
      const args = [
        '--service',
        pamService,
        '--uid',
        String(request.peerCred.uid),
        '--pid',
        String(request.peerCred.pid),
        '--start-time',
        request.startTimeTicks,
        '--tier',
        request.tier,
        '--action',
        request.action,
      ];
      if (request.allowUserInteraction === true) {
        args.push('--interactive');
      }

      const res = await runner(options.binaryPath, args, timeoutMs);
      if (wasInvalidatedSince(request.sessionId, startSeq)) {
        return {
          verified: false,
          backend: 'pam',
          tier: request.tier,
          reason: 'session_invalidated',
        };
      }
      if (res.exitCode === 0) {
        try {
          const parsed = JSON.parse(res.stdout.trim()) as { verified?: unknown; reason?: unknown };
          if (parsed.verified === true) {
            const nowMs = clock();
            writeCachedRoutine(request, nowMs);
            return {
              verified: true,
              backend: 'pam',
              tier: request.tier,
              reason: 'ok',
              cached: false,
              verifiedAt: nowMs,
            };
          }
          if (parsed.reason === 'interaction_required') {
            return {
              verified: false,
              backend: 'pam',
              tier: request.tier,
              reason: 'interaction_required',
            };
          }
        } catch {
          // Malformed stdout fails closed
        }
      }
      if (res.exitCode === 3) {
        return {
          verified: false,
          backend: 'pam',
          tier: request.tier,
          reason: 'interaction_required',
        };
      }
      if (res.exitCode === 2) {
        return {
          verified: false,
          backend: 'pam',
          tier: request.tier,
          reason: 'cancelled',
        };
      }
      if (res.exitCode === 1) {
        return {
          verified: false,
          backend: 'pam',
          tier: request.tier,
          reason: 'denied',
        };
      }
      return {
        verified: false,
        backend: 'pam',
        tier: request.tier,
        reason: 'unavailable',
      };
    },

    invalidateSession(sessionId: string): void {
      invalidationSeq += 1;
      sessionInvalidatedAt.set(sessionId, invalidationSeq);
      for (const [key, entry] of routineGrants.entries()) {
        if (entry.sessionId === sessionId) {
          routineGrants.delete(key);
        }
      }
    },

    clear(): void {
      invalidationSeq += 1;
      clearedAtSeq = invalidationSeq;
      routineGrants.clear();
    },
  };
}
