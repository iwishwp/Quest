import { accessSync, constants as fsConstants, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { HighRiskOperation, IsolationCheckResult } from '../core/isolation.js';
import type { GitHubAppsCredentialService, GitHubHttpClient } from '../github-apps/index.js';
import type { GitHubHttpTransport, ProtectedPromptChannel, ProtectedTokenStore } from '../github-user/index.js';
import {
  startIsolatedGitHubBotHost,
  type IsolatedGitHubBotHostHandle,
  type IsolatedGitHubBotHostOptions,
} from './bot-host.js';
import {
  startIsolatedBrokerHost,
  type IsolatedBrokerHostHandle,
  type IsolatedBrokerHostOptions,
} from './broker-host.js';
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
  isUsableHelperBinary,
  type SecretStoreDirStat,
} from './linux-peercred.js';
import {
  createLinuxDesktopSessionAttestor,
  inspectLinuxProcessSnapshot,
  parseProcStatus,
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
  readonly botSocketPath?: string;
  readonly botSocketModeOctal?: string;
  readonly changeSocketPath?: string;
  readonly changeSocketModeOctal?: string;
  readonly secretStoreDir?: string;
  readonly masterKeyFile?: string;
  readonly helperBinaryPath?: string;
  readonly expectedBrokerUid?: number;
  readonly trustedClientUids?: readonly number[];
  readonly trustedClientExePaths?: readonly string[];
  readonly trustedParentExePaths?: readonly string[];
  readonly trustedDaemonUids?: readonly number[];
  readonly trustedDaemonExePaths?: readonly string[];
  readonly daemonRunsUnderSeparateUid: boolean;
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
  readonly clientConfigPath?: string;
  readonly preflightOnly: boolean;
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
  let botSocketPath: string | undefined;
  let botSocketModeOctal: string | undefined;
  let changeSocketPath: string | undefined;
  let changeSocketModeOctal: string | undefined;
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
  let daemonRunsUnderSeparateUid = false;
  let autoPollIntervalMs: number | undefined;
  let clientConfigPath: string | undefined;
  let preflightOnly = false;

  const trustedClientUids: number[] = [];
  const trustedClientExePaths: string[] = [];
  const trustedParentExePaths: string[] = [];
  const trustedDaemonUids: number[] = [];
  const trustedDaemonExePaths: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if ((arg === '--socket' || arg === '--auth-socket') && next) {
      socketPath = next;
      i += 1;
    } else if (arg === '--socket-mode' && next && VALID_OCTAL_MODE.test(next)) {
      socketModeOctal = next;
      i += 1;
    } else if (arg === '--bot-socket' && next) {
      botSocketPath = next;
      i += 1;
    } else if (arg === '--bot-socket-mode' && next && VALID_OCTAL_MODE.test(next)) {
      botSocketModeOctal = next;
      i += 1;
    } else if (arg === '--change-socket' && next) {
      changeSocketPath = next;
      i += 1;
    } else if (arg === '--change-socket-mode' && next && VALID_OCTAL_MODE.test(next)) {
      changeSocketModeOctal = next;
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
    } else if (arg === '--trusted-daemon-uid' && next) {
      const parsed = parseNonNegativeInt(next);
      if (parsed !== undefined) trustedDaemonUids.push(parsed);
      i += 1;
    } else if (arg === '--trusted-daemon-exe' && next) {
      trustedDaemonExePaths.push(next);
      i += 1;
    } else if (arg === '--daemon-separate-uid') {
      daemonRunsUnderSeparateUid = true;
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
    } else if (arg === '--client-config-path' && next) {
      clientConfigPath = next;
      i += 1;
    } else if (arg === '--preflight') {
      preflightOnly = true;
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
    botSocketPath,
    botSocketModeOctal,
    changeSocketPath,
    changeSocketModeOctal,
    secretStoreDir,
    masterKeyFile,
    helperBinaryPath,
    expectedBrokerUid,
    trustedClientUids: trustedClientUids.length > 0 ? Object.freeze(trustedClientUids) : undefined,
    trustedClientExePaths: trustedClientExePaths.length > 0 ? Object.freeze(trustedClientExePaths) : undefined,
    trustedParentExePaths: trustedParentExePaths.length > 0 ? Object.freeze(trustedParentExePaths) : undefined,
    trustedDaemonUids: trustedDaemonUids.length > 0 ? Object.freeze(trustedDaemonUids) : undefined,
    trustedDaemonExePaths: trustedDaemonExePaths.length > 0 ? Object.freeze(trustedDaemonExePaths) : undefined,
    daemonRunsUnderSeparateUid,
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
    clientConfigPath,
    preflightOnly,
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

export const GENERIC_INTERPRETER_BASENAMES: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'fish',
  'ksh',
  'csh',
  'tcsh',
  'ash',
  'busybox',
  'node',
  'nodejs',
  'deno',
  'bun',
  'tsx',
  'npx',
  'npm',
  'pnpm',
  'yarn',
  'python',
  'python2',
  'python3',
  'perl',
  'ruby',
  'php',
  'java',
  'env',
]);

const VERSIONED_INTERPRETER_PATTERN = /^(?:node|nodejs|python|perl|ruby|php)\d+(?:\.\d+)*$/;

const DAEMON_FORBIDDEN_CGROUP_PATTERNS: readonly string[] = Object.freeze([
  'quest-agent',
  'sshd.service',
  'ssh.service',
  'cron.service',
  'crond.service',
  'atd.service',
]);

/**
 * Returns true if `exePath` points to a shell or generic runtime/interpreter
 * (e.g. `/usr/bin/node`, `/bin/bash`, `/usr/bin/python3`) that any same-UID
 * process or Agent could invoke directly to spoof a trusted desktop or Daemon peer.
 */
export function isGenericInterpreterPath(exePath: string | undefined | null): boolean {
  if (!exePath || typeof exePath !== 'string') return false;
  const base = path.basename(exePath).toLowerCase();
  return GENERIC_INTERPRETER_BASENAMES.has(base) || VERSIONED_INTERPRETER_PATTERN.test(base);
}

export type LinuxBrokerStartupRejectReason =
  | 'ok'
  | 'unsupported'
  | 'missing_required_config'
  | 'untrusted_or_incomplete_prerequisites';

export interface LinuxBrokerStartupPrerequisiteResult {
  readonly ok: boolean;
  readonly reason: LinuxBrokerStartupRejectReason;
  readonly blockingIssues: readonly string[];
  readonly warnings: readonly string[];
}

export interface LinuxBrokerStartupPrerequisiteDeps {
  readonly platform?: string;
  readonly isHelperUsable?: (binaryPath: string | undefined) => boolean;
  readonly hasInjectedTokenStoreOrMasterKey?: boolean;
}

function isValidUidNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isNonEmptyAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && path.isAbsolute(value);
}

/**
 * Fail-closed prerequisite gate for starting the standalone Linux broker service.
 * Production startup MUST refuse to bind any socket unless all trust roots,
 * session attestation, OS human verification, and isolation prerequisites are configured.
 */
export function evaluateLinuxBrokerHostStartupPrerequisites(
  config: LinuxBrokerHostCliConfig,
  deps: LinuxBrokerStartupPrerequisiteDeps = {},
): LinuxBrokerStartupPrerequisiteResult {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') {
    return Object.freeze({
      ok: false,
      reason: 'unsupported',
      blockingIssues: Object.freeze(['platform_not_linux']),
      warnings: Object.freeze([]),
    });
  }

  if (!isNonEmptyAbsolutePath(config.socketPath) || !isNonEmptyAbsolutePath(config.helperBinaryPath)) {
    return Object.freeze({
      ok: false,
      reason: 'missing_required_config',
      blockingIssues: Object.freeze(['missing_auth_socket_or_helper_binary']),
      warnings: Object.freeze([]),
    });
  }

  const blockingIssues: string[] = [];
  const warnings: string[] = [];

  const helperUsable = deps.isHelperUsable ?? isUsableHelperBinary;
  if (!helperUsable(config.helperBinaryPath)) {
    blockingIssues.push('helper_binary_unusable');
  }

  if (!isValidUidNumber(config.expectedBrokerUid)) {
    blockingIssues.push('missing_expected_broker_uid');
  }

  if (!config.trustedClientUids || config.trustedClientUids.length === 0) {
    blockingIssues.push('missing_trusted_client_uids');
  } else if (
    isValidUidNumber(config.expectedBrokerUid)
    && config.trustedClientUids.includes(config.expectedBrokerUid)
  ) {
    blockingIssues.push('broker_uid_matches_trusted_client_uid');
  }

  if (
    !config.trustedClientExePaths
    || config.trustedClientExePaths.length === 0
    || !config.trustedClientExePaths.every(isNonEmptyAbsolutePath)
  ) {
    blockingIssues.push('missing_trusted_client_exe_paths');
  }

  if (
    !config.trustedParentExePaths
    || config.trustedParentExePaths.length === 0
    || !config.trustedParentExePaths.every(isNonEmptyAbsolutePath)
  ) {
    blockingIssues.push('missing_trusted_parent_exe_paths');
  } else if (config.trustedParentExePaths.some((p) => isGenericInterpreterPath(p))) {
    blockingIssues.push('generic_interpreter_parent_exe_forbidden');
  }

  if (!isNonEmptyAbsolutePath(config.loginctlPath)) {
    blockingIssues.push('missing_loginctl_path');
  }

  if (!isNonEmptyAbsolutePath(config.secretStoreDir)) {
    blockingIssues.push('missing_secret_store_dir');
  }

  if (!deps.hasInjectedTokenStoreOrMasterKey && !isNonEmptyAbsolutePath(config.masterKeyFile)) {
    blockingIssues.push('missing_master_key_file');
  }

  if (config.humanVerifyBackend === 'disabled') {
    blockingIssues.push('human_verification_backend_disabled');
  }
  if (!isNonEmptyAbsolutePath(config.humanVerifyBinaryPath)) {
    blockingIssues.push('missing_human_verify_binary_path');
  }

  if (!config.agentsRunUnderSeparateUid && !config.allowElevatedWithOsHumanVerification) {
    blockingIssues.push('same_uid_agent_isolation_unverified');
  } else if (!config.agentsRunUnderSeparateUid && config.allowElevatedWithOsHumanVerification) {
    warnings.push('same_uid_agent_residual_risk_accepted_with_os_human_verify');
  }

  if (config.botSocketPath !== undefined && !isNonEmptyAbsolutePath(config.botSocketPath)) {
    blockingIssues.push('invalid_bot_socket_path');
  }
  if (config.changeSocketPath !== undefined && !isNonEmptyAbsolutePath(config.changeSocketPath)) {
    blockingIssues.push('invalid_change_socket_path');
  }

  const configuredSockets = [
    config.socketPath,
    config.botSocketPath,
    config.changeSocketPath,
  ].filter((s): s is string => typeof s === 'string' && s.length > 0);
  if (new Set(configuredSockets).size !== configuredSockets.length) {
    blockingIssues.push('duplicate_socket_paths');
  }

  const daemonEval = evaluateDaemonProjectionConfig(config);
  if (daemonEval.partiallyConfigured && !daemonEval.enabled) {
    warnings.push(...daemonEval.issues);
  }

  if (blockingIssues.length > 0) {
    return Object.freeze({
      ok: false,
      reason: 'untrusted_or_incomplete_prerequisites',
      blockingIssues: Object.freeze(blockingIssues),
      warnings: Object.freeze(warnings),
    });
  }

  return Object.freeze({
    ok: true,
    reason: 'ok',
    blockingIssues: Object.freeze([]),
    warnings: Object.freeze(warnings),
  });
}

function evaluateDaemonProjectionConfig(config: LinuxBrokerHostCliConfig): {
  readonly enabled: boolean;
  readonly partiallyConfigured: boolean;
  readonly issues: readonly string[];
} {
  const anyDaemonFlag = Boolean(
    config.daemonRunsUnderSeparateUid
    || (config.trustedDaemonUids && config.trustedDaemonUids.length > 0)
    || (config.trustedDaemonExePaths && config.trustedDaemonExePaths.length > 0),
  );
  if (!anyDaemonFlag) {
    return {
      enabled: false,
      partiallyConfigured: false,
      issues: Object.freeze(['daemon_projection_not_configured']),
    };
  }

  const issues: string[] = [];
  if (!config.daemonRunsUnderSeparateUid) {
    issues.push('daemon_separate_uid_not_verified');
  }
  if (!config.trustedDaemonUids || config.trustedDaemonUids.length === 0) {
    issues.push('missing_trusted_daemon_uids');
  } else {
    if (
      isValidUidNumber(config.expectedBrokerUid)
      && config.trustedDaemonUids.includes(config.expectedBrokerUid)
    ) {
      issues.push('daemon_uid_matches_broker_uid');
    }
    if (
      config.trustedClientUids
      && config.trustedDaemonUids.some((uid) => config.trustedClientUids!.includes(uid))
    ) {
      issues.push('daemon_uid_overlaps_desktop_client_uid');
    }
  }

  if (
    !config.trustedDaemonExePaths
    || config.trustedDaemonExePaths.length === 0
    || !config.trustedDaemonExePaths.every(isNonEmptyAbsolutePath)
  ) {
    issues.push('missing_trusted_daemon_exe_paths');
  } else if (config.trustedDaemonExePaths.some((exe) => isGenericInterpreterPath(exe))) {
    issues.push('generic_interpreter_daemon_exe_forbidden');
  }

  if (!isNonEmptyAbsolutePath(config.secretStoreDir)) {
    issues.push('missing_secret_store_dir');
  }

  return {
    enabled: issues.length === 0,
    partiallyConfigured: true,
    issues: Object.freeze(issues),
  };
}

export interface LinuxDaemonProjectionPeerEvaluator {
  readonly enabled: boolean;
  readonly issues: readonly string[];
  readonly evaluateProjectionPeer: (input: {
    readonly selfCred: KernelPeerCredentials;
    readonly peerCred: KernelPeerCredentials;
  }) => PeerIsolationDecision;
}

/**
 * Strictly separate peer evaluator for standalone Quest Daemon read-only Bot identity
 * projection (`github_bot.get_identity_projection`).
 *
 * Security invariants:
 * - Never grants human-verified status (`humanVerified: false`).
 * - Strictly distinguishes Daemon UID & executable from desktop user UID & executable.
 * - Rejects generic interpreters (`node`, `nodejs`, `python`, `sh`, etc.) and same-UID
 *   configurations to prevent same-UID / generic-node spoofing.
 * - Fails closed (`enabled: false`) whenever prerequisites are unverified.
 */
export function createLinuxDaemonProjectionPeerEvaluator(
  config: LinuxBrokerHostCliConfig,
  overrides: {
    readonly platform?: string;
    readonly procReader?: ProcFileReader;
    readonly statSecretStoreDir?: (dir: string) => SecretStoreDirStat | undefined;
  } = {},
): LinuxDaemonProjectionPeerEvaluator {
  const platform = overrides.platform ?? process.platform;
  const check = evaluateDaemonProjectionConfig(config);
  const enabled =
    platform === 'linux'
    && check.enabled
    && isValidUidNumber(config.expectedBrokerUid)
    && Boolean(config.trustedClientExePaths && config.trustedClientExePaths.length > 0);

  if (!enabled) {
    return Object.freeze({
      enabled: false,
      issues: check.issues,
      evaluateProjectionPeer(): PeerIsolationDecision {
        return {
          allowed: false,
          reason: 'isolation_unverified',
          humanVerified: false,
        };
      },
    });
  }

  const expectedBrokerUid = config.expectedBrokerUid!;
  const trustedDaemonUids = new Set(config.trustedDaemonUids!);
  const trustedDesktopUids = new Set(config.trustedClientUids ?? []);
  const trustedHelperExes = new Set(config.trustedClientExePaths!);
  const trustedDaemonExes = new Set(config.trustedDaemonExePaths!);
  const secretStoreDir = config.secretStoreDir!;

  const statSecretDir = overrides.statSecretStoreDir ?? ((dir: string): SecretStoreDirStat | undefined => {
    try {
      const st = lstatSync(dir);
      return {
        isDirectory: st.isDirectory(),
        isSymbolicLink: st.isSymbolicLink(),
        mode: st.mode,
        uid: st.uid,
      };
    } catch {
      return undefined;
    }
  });

  return Object.freeze({
    enabled: true,
    issues: Object.freeze([]),
    evaluateProjectionPeer(input: {
      readonly selfCred: KernelPeerCredentials;
      readonly peerCred: KernelPeerCredentials;
    }): PeerIsolationDecision {
      const { selfCred, peerCred } = input;
      if (selfCred.uid !== expectedBrokerUid || peerCred.uid === selfCred.uid) {
        return { allowed: false, reason: 'isolation_unverified', humanVerified: false };
      }
      if (!trustedDaemonUids.has(peerCred.uid) || trustedDesktopUids.has(peerCred.uid)) {
        return { allowed: false, reason: 'peer_untrusted', humanVerified: false };
      }
      if (typeof peerCred.exe !== 'string' || !trustedHelperExes.has(peerCred.exe)) {
        return { allowed: false, reason: 'peer_untrusted', humanVerified: false };
      }

      const dirStat = statSecretDir(secretStoreDir);
      if (
        !dirStat
        || !dirStat.isDirectory
        || dirStat.isSymbolicLink
        || (dirStat.mode & 0o077) !== 0
        || dirStat.uid !== selfCred.uid
        || dirStat.uid === peerCred.uid
      ) {
        return { allowed: false, reason: 'isolation_unverified', humanVerified: false };
      }

      const snapshot = inspectLinuxProcessSnapshot(peerCred.pid, {
        procReader: overrides.procReader,
      });
      if (!snapshot || snapshot.uid !== peerCred.uid || snapshot.tracerPid !== 0 || snapshot.ppid <= 1) {
        return { allowed: false, reason: 'isolation_unverified', humanVerified: false };
      }

      if (snapshot.cgroup) {
        const lowerCgroup = snapshot.cgroup.toLowerCase();
        if (DAEMON_FORBIDDEN_CGROUP_PATTERNS.some((pattern) => lowerCgroup.includes(pattern))) {
          return { allowed: false, reason: 'peer_untrusted', humanVerified: false };
        }
      }

      if (
        !snapshot.parentExe
        || isGenericInterpreterPath(snapshot.parentExe)
        || !trustedDaemonExes.has(snapshot.parentExe)
      ) {
        return { allowed: false, reason: 'peer_untrusted', humanVerified: false };
      }

      const parentStatusRaw = overrides.procReader
        ? overrides.procReader.readFile(`/proc/${snapshot.ppid}/status`)
        : (() => {
          try {
            return readFileSync(`/proc/${snapshot.ppid}/status`, 'utf8');
          } catch {
            return undefined;
          }
        })();
      const parentStatus = parentStatusRaw ? parseProcStatus(parentStatusRaw) : undefined;
      if (!parentStatus || parentStatus.tracerPid !== 0 || parentStatus.euid !== peerCred.uid) {
        return { allowed: false, reason: 'isolation_unverified', humanVerified: false };
      }

      return {
        allowed: true,
        reason: 'ok',
        humanVerified: false,
      };
    },
  });
}

export class LinuxBrokerStartupError extends Error {
  readonly reason: LinuxBrokerStartupRejectReason;
  readonly blockingIssues: readonly string[];

  constructor(reason: LinuxBrokerStartupRejectReason, blockingIssues: readonly string[]) {
    super(`linux_broker_startup_rejected:${reason}`);
    this.name = 'LinuxBrokerStartupError';
    this.reason = reason;
    this.blockingIssues = Object.freeze([...blockingIssues]);
  }
}

export interface BotHostFactoryContext {
  readonly config: LinuxBrokerHostCliConfig;
  readonly secretStoreDir: string;
  readonly masterKeyFile?: string;
  readonly expectedBrokerUid: number;
  readonly isolationGate: BotIsolationGate;
  readonly clock?: () => number;
}

export interface BotHostDependencies {
  readonly http: GitHubHttpClient;
  readonly appsService?: GitHubAppsCredentialService;
}

export type BotHostDependenciesFactory = (
  ctx: BotHostFactoryContext,
) => Promise<BotHostDependencies | undefined> | BotHostDependencies | undefined;

export interface StandaloneSubHostHandle {
  readonly socketPath: string;
  revokeSession?(sessionId: string): void;
  close(): Promise<void>;
}

export interface ChangeHostFactoryContext {
  readonly config: LinuxBrokerHostCliConfig;
  readonly socketPath: string;
  readonly socketModeOctal: string;
  readonly helperBinaryPath: string;
  readonly expectedBrokerUid: number;
  readonly trustedClientUids: readonly number[];
  readonly trustedClientExePaths: readonly string[];
  readonly secretStoreDir: string;
  readonly sessionAttestor: LinuxDesktopSessionAttestor;
  readonly humanVerificationProvider: LinuxHumanVerificationProvider;
  readonly isolationGate: BotIsolationGate;
  readonly authHost: IsolatedBrokerHostHandle;
  readonly botHost?: IsolatedGitHubBotHostHandle;
  readonly clock?: () => number;
}

export type ChangeHostFactory = (
  ctx: ChangeHostFactoryContext,
) => Promise<StandaloneSubHostHandle | undefined> | StandaloneSubHostHandle | undefined;

export interface StandaloneLinuxBrokerServiceOptions {
  readonly platform?: string;
  readonly runtimeOverrides?: LinuxBrokerHostRuntimeOverrides;
  /**
   * Minimal factory injection seam for Track B (persistent encrypted GitHub App store +
   * dedicated controlled GitHub HTTP client). When omitted or returning `undefined`,
   * Bot host remains disabled (fail-closed; never fabricates mock/in-memory success).
   */
  readonly botHostDependenciesFactory?: BotHostDependenciesFactory;
  /**
   * Minimal factory injection seam for Track D (isolated change approval/merge IPC host).
   * When omitted or returning `undefined`, Change IPC host remains disabled (fail-closed).
   */
  readonly changeHostFactory?: ChangeHostFactory;
  /**
   * Programmatic test-only peer policy for Bot host. Never wired to env vars or CLI flags.
   */
  readonly botEvaluatePeerPolicy?: IsolatedGitHubBotHostOptions['evaluatePeerPolicy'];
  readonly isHelperUsable?: (binaryPath: string | undefined) => boolean;
}

export interface StandaloneSubHostReadiness {
  readonly enabled: boolean;
  readonly reason: string;
}

export interface StandaloneLinuxBrokerServiceReadiness {
  readonly authHost: LinuxBrokerHostReadinessSummary;
  readonly botHost: StandaloneSubHostReadiness;
  readonly daemonProjection: StandaloneSubHostReadiness;
  readonly changeHost: StandaloneSubHostReadiness;
  readonly warnings: readonly string[];
}

export interface StandaloneLinuxBrokerServiceHandle {
  readonly authHost: IsolatedBrokerHostHandle;
  readonly botHost?: IsolatedGitHubBotHostHandle;
  readonly changeHost?: StandaloneSubHostHandle;
  readonly botIsolationGate: BotIsolationGate;
  readonly readiness: StandaloneLinuxBrokerServiceReadiness;
  revokeSession(sessionId: string): void;
  close(): Promise<void>;
}

/**
 * Starts the standalone Linux credential broker service (Auth + optional Bot + optional Change IPC).
 *
 * Security & lifecycle invariants:
 * - Refuses to start (throws `LinuxBrokerStartupError`) unless all trusted prerequisites are configured.
 * - Keeps Bot host disabled when Track B factory is missing; keeps Change IPC disabled when Track D factory is missing.
 * - Strictly separates Desktop human sessions from Standalone Daemon read-only projection peers.
 * - Partial startup rollback: if Bot or Change host fails to start after Auth host binds, all already-started
 *   hosts are closed cleanly before propagating the error.
 * - Unified `revokeSession` and idempotent single-flight `close()`.
 */
export async function startStandaloneLinuxBrokerService(
  config: LinuxBrokerHostCliConfig,
  options: StandaloneLinuxBrokerServiceOptions = {},
): Promise<StandaloneLinuxBrokerServiceHandle> {
  const prereq = evaluateLinuxBrokerHostStartupPrerequisites(config, {
    platform: options.platform,
    isHelperUsable: options.isHelperUsable,
    hasInjectedTokenStoreOrMasterKey: Boolean(
      options.runtimeOverrides?.tokenStore || options.runtimeOverrides?.masterKey,
    ),
  });
  if (!prereq.ok) {
    throw new LinuxBrokerStartupError(prereq.reason, prereq.blockingIssues);
  }

  const runtime = buildLinuxBrokerHostRuntime(config, options.runtimeOverrides);
  if (!runtime.sessionAttestor) {
    throw new LinuxBrokerStartupError('untrusted_or_incomplete_prerequisites', [
      'session_attestor_unavailable',
    ]);
  }

  const botIsolationGate = createBotIsolationGate({
    expectedBrokerUid: config.expectedBrokerUid!,
    trustedClientUids: config.trustedClientUids!,
    trustedClientExePaths: config.trustedClientExePaths!,
    secretStoreDir: config.secretStoreDir!,
    sessionAttestor: runtime.sessionAttestor,
    humanVerificationProvider: runtime.humanVerificationProvider,
    statSecretStoreDir: options.runtimeOverrides?.statSecretStoreDir,
  });

  const daemonProjectionEvaluator = createLinuxDaemonProjectionPeerEvaluator(config, {
    platform: options.platform,
    procReader: options.runtimeOverrides?.procReader,
    statSecretStoreDir: options.runtimeOverrides?.statSecretStoreDir,
  });

  const startedClosers: Array<() => Promise<void>> = [];
  const rollback = async (): Promise<void> => {
    for (let i = startedClosers.length - 1; i >= 0; i -= 1) {
      try {
        await startedClosers[i]!();
      } catch {
        // Best-effort rollback of already-started hosts
      }
    }
  };

  let authHost: IsolatedBrokerHostHandle;
  let botHost: IsolatedGitHubBotHostHandle | undefined;
  let changeHost: StandaloneSubHostHandle | undefined;

  let botHostReadiness: StandaloneSubHostReadiness = config.botSocketPath
    ? Object.freeze({ enabled: false, reason: 'missing_bot_dependencies' })
    : Object.freeze({ enabled: false, reason: 'not_configured' });
  let changeHostReadiness: StandaloneSubHostReadiness = config.changeSocketPath
    ? Object.freeze({ enabled: false, reason: 'missing_change_host_factory' })
    : Object.freeze({ enabled: false, reason: 'not_configured' });

  try {
    authHost = await startIsolatedBrokerHost(runtime.options);
    startedClosers.push(() => authHost.close());

    if (config.botSocketPath && options.botHostDependenciesFactory) {
      const botDeps = await options.botHostDependenciesFactory({
        config,
        secretStoreDir: config.secretStoreDir!,
        masterKeyFile: config.masterKeyFile,
        expectedBrokerUid: config.expectedBrokerUid!,
        isolationGate: botIsolationGate,
        clock: options.runtimeOverrides?.clock,
      });
      if (botDeps) {
        botHost = await startIsolatedGitHubBotHost({
          socketPath: config.botSocketPath,
          socketModeOctal: config.botSocketModeOctal ?? '0600',
          helperBinaryPath: config.helperBinaryPath!,
          http: botDeps.http,
          appsService: botDeps.appsService,
          secretStoreDir: config.secretStoreDir,
          expectedBrokerUid: config.expectedBrokerUid,
          trustedClientUids: config.trustedClientUids,
          trustedClientExePaths: config.trustedClientExePaths,
          isolationGate: botIsolationGate,
          evaluateProjectionPeer: daemonProjectionEvaluator.evaluateProjectionPeer,
          now: options.runtimeOverrides?.clock,
          evaluatePeerPolicy: options.botEvaluatePeerPolicy,
        });
        startedClosers.push(() => botHost!.close());
        botHostReadiness = Object.freeze({ enabled: true, reason: 'ok' });
      }
    }

    if (config.changeSocketPath && options.changeHostFactory) {
      const handle = await options.changeHostFactory({
        config,
        socketPath: config.changeSocketPath,
        socketModeOctal: config.changeSocketModeOctal ?? '0600',
        helperBinaryPath: config.helperBinaryPath!,
        expectedBrokerUid: config.expectedBrokerUid!,
        trustedClientUids: config.trustedClientUids!,
        trustedClientExePaths: config.trustedClientExePaths!,
        secretStoreDir: config.secretStoreDir!,
        sessionAttestor: runtime.sessionAttestor,
        humanVerificationProvider: runtime.humanVerificationProvider,
        isolationGate: botIsolationGate,
        authHost,
        botHost,
        clock: options.runtimeOverrides?.clock,
      });
      if (handle) {
        changeHost = handle;
        startedClosers.push(() => changeHost!.close());
        changeHostReadiness = Object.freeze({ enabled: true, reason: 'ok' });
      }
    }
  } catch (error) {
    await rollback();
    throw error;
  }

  const daemonProjectionReadiness: StandaloneSubHostReadiness = Object.freeze(
    botHost && daemonProjectionEvaluator.enabled
      ? { enabled: true, reason: 'ok' }
      : !botHost
        ? { enabled: false, reason: 'bot_host_disabled' }
        : {
          enabled: false,
          reason: daemonProjectionEvaluator.issues[0] ?? 'daemon_projection_unverified',
        },
  );

  const readiness: StandaloneLinuxBrokerServiceReadiness = Object.freeze({
    authHost: runtime.readiness,
    botHost: botHostReadiness,
    daemonProjection: daemonProjectionReadiness,
    changeHost: changeHostReadiness,
    warnings: prereq.warnings,
  });

  let closePromise: Promise<void> | undefined;

  return {
    authHost,
    botHost,
    changeHost,
    botIsolationGate,
    readiness,
    revokeSession(sessionId: string): void {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      authHost.revokeSession(sessionId);
      botHost?.revokeSession(sessionId);
      botIsolationGate.invalidateSession(sessionId);
      runtime.humanVerificationProvider.invalidateSession(sessionId);
      changeHost?.revokeSession?.(sessionId);
    },
    close(): Promise<void> {
      if (!closePromise) {
        closePromise = (async () => {
          for (let i = startedClosers.length - 1; i >= 0; i -= 1) {
            try {
              await startedClosers[i]!();
            } catch {
              // Best-effort shutdown cleanup of remaining hosts
            }
          }
        })();
      }
      return closePromise;
    },
  };
}

export interface PreflightPathStat {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
  readonly mode: number;
  readonly uid: number;
}

export interface LinuxBrokerPreflightCheckItem {
  readonly id: string;
  readonly status: 'pass' | 'warn' | 'fail';
  readonly reason: string;
}

export interface LinuxBrokerPreflightReport {
  readonly ok: boolean;
  readonly platform: string;
  readonly checks: readonly LinuxBrokerPreflightCheckItem[];
  readonly blockingIssues: readonly string[];
  readonly warnings: readonly string[];
}

export interface LinuxBrokerPreflightDeps {
  readonly platform?: string;
  readonly currentUid?: number;
  readonly statPath?: (targetPath: string) => PreflightPathStat | undefined;
  readonly isExecutable?: (targetPath: string) => boolean;
  readonly readTextFile?: (targetPath: string) => string | undefined;
  readonly requireRootOwnedClientConfig?: boolean;
}

function defaultPreflightStat(targetPath: string): PreflightPathStat | undefined {
  try {
    const st = lstatSync(targetPath);
    return {
      isFile: st.isFile(),
      isDirectory: st.isDirectory(),
      isSymbolicLink: st.isSymbolicLink(),
      mode: st.mode,
      uid: st.uid,
    };
  } catch {
    return undefined;
  }
}

function defaultPreflightIsExecutable(targetPath: string): boolean {
  try {
    accessSync(targetPath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultPreflightReadText(targetPath: string): string | undefined {
  try {
    return readFileSync(targetPath, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Strictly read-only Linux deployment preflight checker.
 * Never creates directories, modifies permissions, writes files, compiles binaries,
 * or mutates system/Git configuration.
 */
export function runLinuxBrokerPreflightCheck(
  config: LinuxBrokerHostCliConfig,
  deps: LinuxBrokerPreflightDeps = {},
): LinuxBrokerPreflightReport {
  const platform = deps.platform ?? process.platform;
  const checks: LinuxBrokerPreflightCheckItem[] = [];
  const blockingIssues: string[] = [];
  const warnings: string[] = [];

  const record = (id: string, status: 'pass' | 'warn' | 'fail', reason: string) => {
    checks.push(Object.freeze({ id, status, reason }));
    if (status === 'fail') blockingIssues.push(`${id}:${reason}`);
    if (status === 'warn') warnings.push(`${id}:${reason}`);
  };

  if (platform !== 'linux') {
    record('platform', 'fail', 'unsupported_platform');
    return Object.freeze({
      ok: false,
      platform,
      checks: Object.freeze(checks),
      blockingIssues: Object.freeze(blockingIssues),
      warnings: Object.freeze(warnings),
    });
  }
  record('platform', 'pass', 'linux');

  const statPath = deps.statPath ?? defaultPreflightStat;
  const isExecutable = deps.isExecutable ?? defaultPreflightIsExecutable;
  const readTextFile = deps.readTextFile ?? defaultPreflightReadText;

  const isBinaryUsable = (binPath: string | undefined): boolean => {
    if (!isNonEmptyAbsolutePath(binPath)) return false;
    const st = statPath(binPath);
    if (!st || !st.isFile || st.isSymbolicLink) return false;
    return isExecutable(binPath);
  };

  const prereq = evaluateLinuxBrokerHostStartupPrerequisites(config, {
    platform,
    isHelperUsable: isBinaryUsable,
  });
  if (!prereq.ok) {
    for (const issue of prereq.blockingIssues) {
      record('prerequisites', 'fail', issue);
    }
  } else {
    record('prerequisites', 'pass', 'ok');
  }
  for (const warn of prereq.warnings) {
    record('prerequisites_warning', 'warn', warn);
  }

  const currentUid = deps.currentUid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  if (currentUid !== undefined && isValidUidNumber(config.expectedBrokerUid)) {
    if (currentUid === config.expectedBrokerUid) {
      record('current_uid', 'pass', 'matches_expected_broker_uid');
    } else {
      record('current_uid', 'warn', 'running_preflight_under_different_uid');
    }
  }

  const checkExecutableBinary = (id: string, binPath: string | undefined, required: boolean) => {
    if (!binPath) {
      if (required) record(id, 'fail', 'missing');
      return;
    }
    if (!path.isAbsolute(binPath)) {
      record(id, 'fail', 'not_absolute');
      return;
    }
    const st = statPath(binPath);
    if (!st) {
      record(id, 'fail', 'not_found');
      return;
    }
    if (st.isSymbolicLink || !st.isFile) {
      record(id, 'fail', 'not_regular_non_symlink_file');
      return;
    }
    if ((st.mode & 0o022) !== 0) {
      record(id, 'fail', 'group_or_world_writable');
      return;
    }
    if (!isExecutable(binPath)) {
      record(id, 'fail', 'not_executable');
      return;
    }
    record(id, 'pass', 'ok');
  };

  checkExecutableBinary('helper_binary', config.helperBinaryPath, true);
  checkExecutableBinary('loginctl_binary', config.loginctlPath, true);
  checkExecutableBinary('human_verify_binary', config.humanVerifyBinaryPath, true);
  checkExecutableBinary('prompt_helper_binary', config.promptHelperBinaryPath, false);

  if (isNonEmptyAbsolutePath(config.secretStoreDir) && isValidUidNumber(config.expectedBrokerUid)) {
    const st = statPath(config.secretStoreDir);
    if (!st || !st.isDirectory || st.isSymbolicLink) {
      record('secret_store_dir', 'fail', 'missing_or_not_directory');
    } else if ((st.mode & 0o077) !== 0) {
      record('secret_store_dir', 'fail', 'permissions_not_0700');
    } else if (st.uid !== config.expectedBrokerUid) {
      record('secret_store_dir', 'fail', 'owner_uid_mismatch');
    } else {
      record('secret_store_dir', 'pass', 'ok');
    }
  }

  if (isNonEmptyAbsolutePath(config.masterKeyFile) && isValidUidNumber(config.expectedBrokerUid)) {
    const st = statPath(config.masterKeyFile);
    if (!st || !st.isFile || st.isSymbolicLink) {
      record('master_key_file', 'fail', 'missing_or_not_regular_file');
    } else if ((st.mode & 0o077) !== 0) {
      record('master_key_file', 'fail', 'permissions_not_0600');
    } else if (st.uid !== config.expectedBrokerUid) {
      record('master_key_file', 'fail', 'owner_uid_mismatch');
    } else {
      record('master_key_file', 'pass', 'ok');
    }
  }

  const socketEntries: Array<[string, string | undefined]> = [
    ['auth_socket_parent_dir', config.socketPath],
    ['bot_socket_parent_dir', config.botSocketPath],
    ['change_socket_parent_dir', config.changeSocketPath],
  ];
  for (const [id, sockPath] of socketEntries) {
    if (!sockPath || !path.isAbsolute(sockPath)) continue;
    const parentDir = path.dirname(sockPath);
    const st = statPath(parentDir);
    if (!st || !st.isDirectory || st.isSymbolicLink) {
      record(id, 'fail', 'parent_dir_missing_or_symlink');
    } else if ((st.mode & 0o022) !== 0) {
      record(id, 'fail', 'parent_dir_group_or_world_writable');
    } else {
      record(id, 'pass', 'ok');
    }
  }

  const daemonCheck = evaluateDaemonProjectionConfig(config);
  if (daemonCheck.enabled) {
    record('daemon_projection', 'pass', 'ok');
  } else if (daemonCheck.partiallyConfigured) {
    record('daemon_projection', 'warn', daemonCheck.issues.join(','));
  } else {
    record('daemon_projection', 'pass', 'disabled_by_default');
  }

  if (config.clientConfigPath) {
    if (!path.isAbsolute(config.clientConfigPath)) {
      record('client_config', 'fail', 'not_absolute');
    } else {
      const st = statPath(config.clientConfigPath);
      if (!st || !st.isFile || st.isSymbolicLink) {
        record('client_config', 'fail', 'missing_or_symlink');
      } else if ((st.mode & 0o022) !== 0) {
        record('client_config', 'fail', 'group_or_world_writable');
      } else if ((deps.requireRootOwnedClientConfig ?? true) && st.uid !== 0) {
        record('client_config', 'fail', 'not_owned_by_root');
      } else {
        const raw = readTextFile(config.clientConfigPath);
        if (!raw) {
          record('client_config', 'fail', 'unreadable');
        } else {
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            const validVersion = parsed.version === 1;
            const matchesBrokerUid = parsed.brokerUid === config.expectedBrokerUid;
            const matchesHelper = parsed.helperBinaryPath === config.helperBinaryPath;
            const matchesAuthSocket = parsed.authSocketPath === config.socketPath;
            const matchesBotSocket =
              config.botSocketPath === undefined
                ? (parsed.botSocketPath === undefined || isNonEmptyAbsolutePath(parsed.botSocketPath))
                : parsed.botSocketPath === config.botSocketPath;
            const matchesChangeSocket =
              parsed.changeSocketPath === undefined
                ? true
                : isNonEmptyAbsolutePath(parsed.changeSocketPath)
                  && (config.changeSocketPath === undefined || parsed.changeSocketPath === config.changeSocketPath);

            if (
              !validVersion
              || !matchesBrokerUid
              || !matchesHelper
              || !matchesAuthSocket
              || !matchesBotSocket
              || !matchesChangeSocket
            ) {
              record('client_config', 'fail', 'schema_or_host_config_mismatch');
            } else {
              record('client_config', 'pass', 'ok');
            }
          } catch {
            record('client_config', 'fail', 'invalid_json');
          }
        }
      }
    }
  }

  return Object.freeze({
    ok: blockingIssues.length === 0,
    platform,
    checks: Object.freeze(checks),
    blockingIssues: Object.freeze(blockingIssues),
    warnings: Object.freeze(warnings),
  });
}
