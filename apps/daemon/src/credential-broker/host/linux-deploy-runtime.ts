import type { HighRiskOperation, IsolationCheckResult } from '../core/isolation.js';
import type { GitHubHttpTransport, ProtectedPromptChannel, ProtectedTokenStore } from '../github-user/index.js';
import type { IsolatedBrokerHostOptions } from './broker-host.js';
import {
  createControlledGitHubDeviceTransport,
  type FetchLike,
} from './github-device-transport.js';
import {
  createLinuxHumanVerificationProvider,
  type HumanVerificationTier,
  type LinuxHumanVerificationBackend,
  type LinuxHumanVerificationProvider,
  type LinuxHumanVerificationResult,
} from './linux-human-verification.js';
import {
  evaluateLinuxPeerIsolation,
  type SecretStoreDirStat,
} from './linux-peercred.js';
import {
  createLinuxDesktopSessionAttestor,
  type CommandRunner,
  type LinuxDesktopSessionAttestationResult,
  type LinuxDesktopSessionAttestor,
  type ProcFileReader,
  type SameUidSpoofingAssessment,
} from './linux-session-attestation.js';
import { createStdinHelperProtectedPromptChannel } from './protected-prompt.js';
import { createFileProtectedTokenStore } from './protected-token-store.js';
import type { KernelPeerCredentials, PeerIsolationDecision } from './types.js';

export interface LinuxBrokerHostCliConfig {
  readonly socketPath?: string;
  readonly socketModeOctal?: string;
  readonly secretStoreDir?: string;
  readonly masterKeyFile?: string;
  readonly helperBinaryPath?: string;
  readonly expectedBrokerUid?: number;
  readonly trustedClientUids?: readonly number[];
  readonly trustedClientExePaths?: readonly string[];
  readonly trustedParentExePaths?: readonly string[];
  readonly loginctlPath?: string;
  readonly humanVerifyBackend: LinuxHumanVerificationBackend;
  readonly humanVerifyBinaryPath?: string;
  readonly polkitRoutineActionId?: string;
  readonly polkitHighRiskActionId?: string;
  readonly pamServiceName?: string;
  readonly routineCacheTtlMs?: number;
  readonly promptHelperBinaryPath?: string;
  readonly appClientId: string;
  readonly enableGitHubTransport: boolean;
  readonly agentsRunUnderSeparateUid: boolean;
  readonly allowElevatedWithOsHumanVerification: boolean;
  readonly autoPollIntervalMs?: number;
}

export interface LinuxBrokerHostReadinessSummary {
  readonly sessionAttestationConfigured: boolean;
  readonly humanVerificationBackend: LinuxHumanVerificationBackend;
  readonly persistentTokenStoreConfigured: boolean;
  readonly protectedPromptConfigured: boolean;
  readonly upstreamGitHubTransportEnabled: boolean;
  readonly agentsRunUnderSeparateUid: boolean;
  readonly allowElevatedWithOsHumanVerification: boolean;
}

const VALID_OCTAL_MODE = /^0?[0-7]{3,4}$/;
const DEFAULT_APP_CLIENT_ID = 'quest-unconfigured-client';

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseHumanVerifyBackend(raw: string | undefined): LinuxHumanVerificationBackend {
  if (raw === 'polkit' || raw === 'pam') return raw;
  return 'disabled';
}

/**
 * Parses CLI flags for the standalone Linux isolated broker host entrypoint.
 * Strictly fail-closed defaults:
 * - `humanVerifyBackend: 'disabled'`
 * - `enableGitHubTransport: false`
 * - `agentsRunUnderSeparateUid: false`
 * - `allowElevatedWithOsHumanVerification: false`
 * - Never reads bypass flags or secrets from environment variables.
 */
export function parseLinuxBrokerHostCliArgs(argv: readonly string[]): LinuxBrokerHostCliConfig {
  let socketPath: string | undefined;
  let socketModeOctal: string | undefined;
  let secretStoreDir: string | undefined;
  let masterKeyFile: string | undefined;
  let helperBinaryPath: string | undefined;
  let expectedBrokerUid: number | undefined;
  let loginctlPath: string | undefined;
  let humanVerifyBackend: LinuxHumanVerificationBackend = 'disabled';
  let humanVerifyBinaryPath: string | undefined;
  let polkitRoutineActionId: string | undefined;
  let polkitHighRiskActionId: string | undefined;
  let pamServiceName: string | undefined;
  let routineCacheTtlMs: number | undefined;
  let promptHelperBinaryPath: string | undefined;
  let appClientId = DEFAULT_APP_CLIENT_ID;
  let enableGitHubTransport = false;
  let agentsRunUnderSeparateUid = false;
  let allowElevatedWithOsHumanVerification = false;
  let autoPollIntervalMs: number | undefined;

  const trustedClientUids: number[] = [];
  const trustedClientExePaths: string[] = [];
  const trustedParentExePaths: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--socket' && next) {
      socketPath = next;
      i += 1;
    } else if (arg === '--socket-mode' && next && VALID_OCTAL_MODE.test(next)) {
      socketModeOctal = next;
      i += 1;
    } else if (arg === '--secret-dir' && next) {
      secretStoreDir = next;
      i += 1;
    } else if (arg === '--master-key-file' && next) {
      masterKeyFile = next;
      i += 1;
    } else if (arg === '--helper-bin' && next) {
      helperBinaryPath = next;
      i += 1;
    } else if (arg === '--expected-broker-uid' && next) {
      const parsed = parseNonNegativeInt(next);
      if (parsed !== undefined) expectedBrokerUid = parsed;
      i += 1;
    } else if (arg === '--trusted-client-uid' && next) {
      const parsed = parseNonNegativeInt(next);
      if (parsed !== undefined) trustedClientUids.push(parsed);
      i += 1;
    } else if (arg === '--trusted-client-exe' && next) {
      trustedClientExePaths.push(next);
      i += 1;
    } else if (arg === '--trusted-parent-exe' && next) {
      trustedParentExePaths.push(next);
      i += 1;
    } else if (arg === '--loginctl-bin' && next) {
      loginctlPath = next;
      i += 1;
    } else if (arg === '--human-verify-backend' && next) {
      humanVerifyBackend = parseHumanVerifyBackend(next);
      i += 1;
    } else if (arg === '--human-verify-bin' && next) {
      humanVerifyBinaryPath = next;
      i += 1;
    } else if (arg === '--polkit-routine-action' && next) {
      polkitRoutineActionId = next;
      i += 1;
    } else if (arg === '--polkit-high-risk-action' && next) {
      polkitHighRiskActionId = next;
      i += 1;
    } else if (arg === '--pam-service' && next) {
      pamServiceName = next;
      i += 1;
    } else if (arg === '--routine-cache-ttl-ms' && next) {
      const parsed = parseNonNegativeInt(next);
      if (parsed !== undefined) routineCacheTtlMs = parsed;
      i += 1;
    } else if (arg === '--prompt-helper-bin' && next) {
      promptHelperBinaryPath = next;
      i += 1;
    } else if (arg === '--app-client-id' && next) {
      appClientId = next;
      i += 1;
    } else if (arg === '--auto-poll-interval-ms' && next) {
      const parsed = parseNonNegativeInt(next);
      if (parsed !== undefined && parsed >= 500) autoPollIntervalMs = parsed;
      i += 1;
    } else if (arg === '--enable-github-transport') {
      enableGitHubTransport = true;
    } else if (arg === '--agents-separate-uid') {
      agentsRunUnderSeparateUid = true;
    } else if (arg === '--allow-elevated-with-os-human-verify') {
      allowElevatedWithOsHumanVerification = true;
    }
  }

  return Object.freeze({
    socketPath,
    socketModeOctal,
    secretStoreDir,
    masterKeyFile,
    helperBinaryPath,
    expectedBrokerUid,
    trustedClientUids: trustedClientUids.length > 0 ? Object.freeze(trustedClientUids) : undefined,
    trustedClientExePaths: trustedClientExePaths.length > 0 ? Object.freeze(trustedClientExePaths) : undefined,
    trustedParentExePaths: trustedParentExePaths.length > 0 ? Object.freeze(trustedParentExePaths) : undefined,
    loginctlPath,
    humanVerifyBackend,
    humanVerifyBinaryPath,
    polkitRoutineActionId,
    polkitHighRiskActionId,
    pamServiceName,
    routineCacheTtlMs,
    promptHelperBinaryPath,
    appClientId,
    enableGitHubTransport,
    agentsRunUnderSeparateUid,
    allowElevatedWithOsHumanVerification,
    autoPollIntervalMs,
  });
}

export interface LinuxBrokerHostRuntimeOverrides {
  readonly procReader?: ProcFileReader;
  readonly commandRunner?: CommandRunner;
  readonly fetchImpl?: FetchLike;
  readonly deliverPromptFrame?: (frameJson: string) => Promise<void>;
  readonly masterKey?: Buffer;
  readonly tokenStore?: ProtectedTokenStore;
  readonly httpTransport?: GitHubHttpTransport;
  readonly promptChannel?: ProtectedPromptChannel;
  readonly statSecretStoreDir?: (dir: string) => SecretStoreDirStat | undefined;
  readonly evaluatePeerPolicy?: IsolatedBrokerHostOptions['evaluatePeerPolicy'];
  readonly clock?: () => number;
}

/**
 * Builds production-grade, fail-closed `IsolatedBrokerHostOptions` for Linux
 * from parsed CLI arguments. Every missing security layer degrades strictly to
 * disabled/fail-closed instead of silently falling back to insecure defaults.
 */
export function buildLinuxBrokerHostRuntime(
  config: LinuxBrokerHostCliConfig,
  overrides: LinuxBrokerHostRuntimeOverrides = {},
): {
  readonly options: IsolatedBrokerHostOptions;
  readonly readiness: LinuxBrokerHostReadinessSummary;
  readonly sessionAttestor?: LinuxDesktopSessionAttestor;
  readonly humanVerificationProvider: LinuxHumanVerificationProvider;
} {
  if (!config.socketPath || !config.helperBinaryPath) {
    throw new Error('missing_required_config');
  }

  const sessionAttestationConfigured = Boolean(
    config.loginctlPath
    && config.trustedClientExePaths
    && config.trustedClientExePaths.length > 0
    && config.trustedParentExePaths
    && config.trustedParentExePaths.length > 0,
  );

  const sessionAttestor = sessionAttestationConfigured
    ? createLinuxDesktopSessionAttestor({
      loginctlPath: config.loginctlPath!,
      trustedClientExePaths: config.trustedClientExePaths!,
      trustedParentExePaths: config.trustedParentExePaths!,
      requireTrustedParent: true,
      agentsRunUnderSeparateUid: config.agentsRunUnderSeparateUid,
      allowElevatedWithOsHumanVerification: config.allowElevatedWithOsHumanVerification,
      procReader: overrides.procReader,
      commandRunner: overrides.commandRunner,
    })
    : undefined;

  const humanVerificationProvider = createLinuxHumanVerificationProvider({
    backend: config.humanVerifyBackend,
    binaryPath: config.humanVerifyBinaryPath,
    routineActionId: config.polkitRoutineActionId,
    highRiskActionId: config.polkitHighRiskActionId,
    pamServiceName: config.pamServiceName,
    routineCacheTtlMs: config.routineCacheTtlMs,
    clock: overrides.clock,
    commandRunner: overrides.commandRunner,
  });

  const tokenStore = overrides.tokenStore ?? (
    config.secretStoreDir && (overrides.masterKey || config.masterKeyFile)
      ? createFileProtectedTokenStore({
        secretStoreDir: config.secretStoreDir,
        masterKey: overrides.masterKey,
        masterKeyFile: config.masterKeyFile,
        expectedOwnerUid: config.expectedBrokerUid,
      })
      : undefined
  );

  const promptChannel = overrides.promptChannel ?? (
    config.promptHelperBinaryPath
      ? createStdinHelperProtectedPromptChannel({
        binaryPath: config.promptHelperBinaryPath,
        deliverFrame: overrides.deliverPromptFrame,
      })
      : undefined
  );

  const httpTransport = overrides.httpTransport ?? createControlledGitHubDeviceTransport({
    enabled: config.enableGitHubTransport,
    appClientId: config.appClientId,
    fetchImpl: overrides.fetchImpl,
  });

  const upstreamGitHubTransportEnabled = Boolean(
    overrides.httpTransport
    || (config.enableGitHubTransport && config.appClientId !== DEFAULT_APP_CLIENT_ID),
  );

  const options: IsolatedBrokerHostOptions = {
    socketPath: config.socketPath,
    socketModeOctal: config.socketModeOctal ?? '0600',
    helperBinaryPath: config.helperBinaryPath,
    appClientId: config.appClientId,
    httpTransport,
    promptChannel,
    tokenStore,
    secretStoreDir: config.secretStoreDir,
    expectedBrokerUid: config.expectedBrokerUid,
    trustedClientUids: config.trustedClientUids,
    trustedClientExePaths: config.trustedClientExePaths,
    sessionAttestor,
    humanVerificationProvider,
    interactiveAuthReady: promptChannel !== undefined && upstreamGitHubTransportEnabled,
    statSecretStoreDir: overrides.statSecretStoreDir,
    evaluatePeerPolicy: overrides.evaluatePeerPolicy,
    autoPollIntervalMs: config.autoPollIntervalMs,
    clock: overrides.clock,
    isTrustedHostAttested: () => false,
    isHumanVerificationVerified: () => false,
  };

  const readiness: LinuxBrokerHostReadinessSummary = Object.freeze({
    sessionAttestationConfigured,
    humanVerificationBackend: config.humanVerifyBackend,
    persistentTokenStoreConfigured: tokenStore !== undefined,
    protectedPromptConfigured: promptChannel !== undefined,
    upstreamGitHubTransportEnabled: config.enableGitHubTransport && config.appClientId !== DEFAULT_APP_CLIENT_ID,
    agentsRunUnderSeparateUid: config.agentsRunUnderSeparateUid,
    allowElevatedWithOsHumanVerification: config.allowElevatedWithOsHumanVerification,
  });

  return {
    options,
    readiness,
    sessionAttestor,
    humanVerificationProvider,
  };
}

export interface BotIsolationGateOptions {
  readonly expectedBrokerUid: number;
  readonly trustedClientUids: readonly number[];
  readonly trustedClientExePaths: readonly string[];
  readonly secretStoreDir: string;
  readonly sessionAttestor: LinuxDesktopSessionAttestor;
  readonly humanVerificationProvider: LinuxHumanVerificationProvider;
  readonly statSecretStoreDir?: (dir: string) => SecretStoreDirStat | undefined;
}

export interface BotOperationGateRequest {
  readonly selfCred: KernelPeerCredentials;
  readonly peerCred: KernelPeerCredentials;
  readonly tier: HumanVerificationTier;
  readonly action: string;
  readonly highRiskOperation?: HighRiskOperation;
  readonly allowUserInteraction?: boolean;
}

export interface BotOperationGateDecision {
  readonly allowed: boolean;
  readonly decision: PeerIsolationDecision;
  readonly coreCheck: IsolationCheckResult;
  readonly assessment: SameUidSpoofingAssessment;
  readonly attestation: LinuxDesktopSessionAttestationResult;
  readonly humanVerification?: LinuxHumanVerificationResult;
  readonly invalidationEpoch: number;
}

export interface BotGateLiveRecheckRequest {
  readonly selfCred: KernelPeerCredentials;
  readonly peerCred: KernelPeerCredentials;
  readonly subjectPid: number;
  readonly subjectStartTimeTicks: string;
  readonly uid: number;
  readonly desktopSessionId: string;
  readonly sessionId: string;
  readonly invalidationEpoch: number;
}

export interface BotGateLiveRecheckResult {
  readonly allowed: boolean;
  readonly reason: 'ok' | 'human_verification_required' | 'isolation_unverified';
}

export interface BotIsolationGate {
  verifyPeerForBotOperation(request: BotOperationGateRequest): Promise<BotOperationGateDecision>;
  /**
   * Non-interactive OS liveness, isolation, and session-invalidation re-check executed
   * before reading sensitive PEM material and right before committing a verified Bot write.
   * Never triggers a second Polkit/PAM prompt.
   */
  reverifyLiveSubjectForBotWrite?(
    request: BotGateLiveRecheckRequest,
  ): Promise<BotGateLiveRecheckResult>;
  invalidateSession(sessionId: string): void;
}

/**
 * Reusable Track-D isolation & human-verification gate for Track-B Bot credential
 * operations (e.g. GitHub App PEM import, key rotation, unbind, scope expansion,
 * and scoped Bot execution).
 *
 * Security invariants:
 * - High-risk operations (`highRiskOperation` or `tier: 'high_risk'`) ALWAYS invoke
 *   fresh OS-level Polkit/PAM verification (never reuse routine cache).
 * - Untrusted peers, same-UID broker, traced processes, shell parents, locked/remote
 *   sessions, or missing OS verification ALWAYS fail closed.
 */
export function createBotIsolationGate(
  options: BotIsolationGateOptions,
): BotIsolationGate {
  let invalidationSeq = 0;
  const sessionInvalidatedAt = new Map<string, number>();

  function wasSessionInvalidatedSince(sessionId: string, startSeq: number): boolean {
    return (sessionInvalidatedAt.get(sessionId) ?? 0) > startSeq;
  }

  return {
    async verifyPeerForBotOperation(
      request: BotOperationGateRequest,
    ): Promise<BotOperationGateDecision> {
      const startSeq = invalidationSeq;
      const attestation = await options.sessionAttestor.attestPeer({
        selfCred: request.selfCred,
        peerCred: request.peerCred,
      });

      const effectiveTier: HumanVerificationTier =
        request.highRiskOperation !== undefined ? 'high_risk' : request.tier;

      if (!attestation.attested || !attestation.session) {
        const evaluated = evaluateLinuxPeerIsolation({
          platform: 'linux',
          selfCred: request.selfCred,
          peerCred: request.peerCred,
          expectedBrokerUid: options.expectedBrokerUid,
          trustedClientUids: options.trustedClientUids,
          trustedClientExePaths: options.trustedClientExePaths,
          secretStoreDir: options.secretStoreDir,
          trustedHostAttested: false,
          humanVerificationVerified: false,
          highRiskOsAuthVerified: false,
          statSecretStoreDir: options.statSecretStoreDir,
        });
        return Object.freeze({
          allowed: false,
          decision: evaluated.decision,
          coreCheck: evaluated.coreCheck,
          assessment: attestation.assessment,
          attestation,
          invalidationEpoch: startSeq,
        });
      }

      if (wasSessionInvalidatedSince(attestation.session.sessionId, startSeq)) {
        const evaluated = evaluateLinuxPeerIsolation({
          platform: 'linux',
          selfCred: request.selfCred,
          peerCred: request.peerCred,
          expectedBrokerUid: options.expectedBrokerUid,
          trustedClientUids: options.trustedClientUids,
          trustedClientExePaths: options.trustedClientExePaths,
          secretStoreDir: options.secretStoreDir,
          trustedHostAttested: true,
          humanVerificationVerified: false,
          highRiskOsAuthVerified: false,
          statSecretStoreDir: options.statSecretStoreDir,
        });
        return Object.freeze({
          allowed: false,
          decision: {
            allowed: false,
            reason: 'human_verification_required' as const,
            humanVerified: false,
          },
          coreCheck: evaluated.coreCheck,
          assessment: attestation.assessment,
          attestation,
          invalidationEpoch: startSeq,
        });
      }

      const humanVerification = await options.humanVerificationProvider.verify({
        tier: effectiveTier,
        action: request.action,
        peerCred: { ...request.peerCred, pid: attestation.session.subjectPid },
        startTimeTicks: attestation.session.subjectStartTimeTicks,
        sessionId: attestation.session.sessionId,
        allowUserInteraction: request.allowUserInteraction ?? (effectiveTier === 'high_risk'),
      });

      let subjectStillLive = true;
      if (humanVerification.verified === true && !wasSessionInvalidatedSince(attestation.session.sessionId, startSeq)) {
        subjectStillLive = await options.sessionAttestor.verifySubjectLive({
          subjectPid: attestation.session.subjectPid,
          subjectStartTimeTicks: attestation.session.subjectStartTimeTicks,
          uid: attestation.desktopSession?.uid ?? request.peerCred.uid,
          desktopSessionId: attestation.session.desktopSessionId,
        });
      }

      const revokedDuringVerify = wasSessionInvalidatedSince(attestation.session.sessionId, startSeq);
      const effectiveHumanVerified = humanVerification.verified === true && !revokedDuringVerify;
      const effectiveTrustedHost = subjectStillLive;
      const highRiskOsAuthVerified =
        effectiveTier === 'high_risk' ? effectiveHumanVerified && effectiveTrustedHost : false;

      const evaluated = evaluateLinuxPeerIsolation({
        platform: 'linux',
        selfCred: request.selfCred,
        peerCred: request.peerCred,
        expectedBrokerUid: options.expectedBrokerUid,
        trustedClientUids: options.trustedClientUids,
        trustedClientExePaths: options.trustedClientExePaths,
        secretStoreDir: options.secretStoreDir,
        trustedHostAttested: effectiveTrustedHost,
        humanVerificationVerified: effectiveHumanVerified,
        highRiskOsAuthVerified,
        statSecretStoreDir: options.statSecretStoreDir,
      });

      const allowed =
        evaluated.decision.allowed
        && effectiveTrustedHost
        && effectiveHumanVerified
        && (request.highRiskOperation === undefined || highRiskOsAuthVerified);

      return Object.freeze({
        allowed,
        decision: allowed
          ? evaluated.decision
          : {
            allowed: false,
            reason: evaluated.decision.allowed ? 'human_verification_required' : evaluated.decision.reason,
            humanVerified: false,
          },
        coreCheck: evaluated.coreCheck,
        assessment: attestation.assessment,
        attestation,
        humanVerification,
        invalidationEpoch: startSeq,
      });
    },

    async reverifyLiveSubjectForBotWrite(
      request: BotGateLiveRecheckRequest,
    ): Promise<BotGateLiveRecheckResult> {
      if (wasSessionInvalidatedSince(request.sessionId, request.invalidationEpoch)) {
        return Object.freeze({ allowed: false, reason: 'human_verification_required' });
      }

      const subjectStillLive = await options.sessionAttestor.verifySubjectLive({
        subjectPid: request.subjectPid,
        subjectStartTimeTicks: request.subjectStartTimeTicks,
        uid: request.uid,
        desktopSessionId: request.desktopSessionId,
      });

      if (wasSessionInvalidatedSince(request.sessionId, request.invalidationEpoch)) {
        return Object.freeze({ allowed: false, reason: 'human_verification_required' });
      }

      if (!subjectStillLive) {
        return Object.freeze({ allowed: false, reason: 'human_verification_required' });
      }

      const evaluated = evaluateLinuxPeerIsolation({
        platform: 'linux',
        selfCred: request.selfCred,
        peerCred: request.peerCred,
        expectedBrokerUid: options.expectedBrokerUid,
        trustedClientUids: options.trustedClientUids,
        trustedClientExePaths: options.trustedClientExePaths,
        secretStoreDir: options.secretStoreDir,
        trustedHostAttested: true,
        humanVerificationVerified: true,
        highRiskOsAuthVerified: true,
        statSecretStoreDir: options.statSecretStoreDir,
      });

      if (!evaluated.decision.allowed) {
        return Object.freeze({
          allowed: false,
          reason:
            evaluated.decision.reason === 'human_verification_required'
              ? 'human_verification_required'
              : 'isolation_unverified',
        });
      }

      return Object.freeze({ allowed: true, reason: 'ok' });
    },

    invalidateSession(sessionId: string): void {
      invalidationSeq += 1;
      sessionInvalidatedAt.set(sessionId, invalidationSeq);
      options.humanVerificationProvider.invalidateSession(sessionId);
    },
  };
}
