import { accessSync, constants as fsConstants, existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createLinuxChangeHostFactory } from '../change-ipc/index.js';
import type { HighRiskOperation, IsolationCheckResult, IsolationGuard } from '../core/isolation.js';
import {
  createProtectedGitHubAppsCredentialService,
  createRestrictedGitHubHttpClient,
  createTrustedPemImportFromProtectedFile,
  GitHubAppSecurityError,
  type GitHubAppsCredentialService,
  type GitHubAppsFetchLike,
  type GitHubHttpClient,
  type TrustedPemSource,
} from '../github-apps/index.js';
import { formatBrokerStagedPemFileName } from './bot-protocol.js';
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
  createControlledGitHubChangeTransport,
  type GitHubChangeFetchLike,
} from './github-change-transport.js';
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
  inspectLinuxProcessSnapshot,
  parseProcStatus,
  type CommandRunner,
  type LinuxDesktopSessionAttestationResult,
  type LinuxDesktopSessionAttestor,
  type ProcFileReader,
  type SameUidSpoofingAssessment,
} from './linux-session-attestation.js';
import { createStdinHelperProtectedPromptChannel } from './protected-prompt.js';
import {
  createProtectedProjectReviewerStore,
  ProtectedReviewerStoreError,
  type ProtectedProjectReviewerStore,
} from './protected-reviewer-store.js';
import { createFileProtectedTokenStore } from './protected-token-store.js';
import type { KernelPeerCredentials, PeerIsolationDecision } from './types.js';

export interface LinuxBrokerHostCliConfig {
  readonly socketPath?: string;
  readonly socketModeOctal?: string;
  readonly botSocketPath?: string;
  readonly botSocketModeOctal?: string;
  readonly botPemStagingDir?: string;
  readonly enableGitHubBotTransport: boolean;
  readonly githubBotHttpTimeoutMs?: number;
  readonly changeSocketPath?: string;
  readonly changeSocketModeOctal?: string;
  readonly decisionSocketPath?: string;
  readonly decisionSocketModeOctal?: string;
  readonly enableGitHubChangeTransport: boolean;
  readonly githubChangeHttpTimeoutMs?: number;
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
  readonly upstreamGitHubChangeTransportEnabled: boolean;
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
  let botPemStagingDir: string | undefined;
  let enableGitHubBotTransport = false;
  let githubBotHttpTimeoutMs: number | undefined;
  let changeSocketPath: string | undefined;
  let changeSocketModeOctal: string | undefined;
  let decisionSocketPath: string | undefined;
  let decisionSocketModeOctal: string | undefined;
  let enableGitHubChangeTransport = false;
  let githubChangeHttpTimeoutMs: number | undefined;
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
    } else if (arg === '--bot-pem-staging-dir' && next) {
      botPemStagingDir = next;
      i += 1;
    } else if (arg === '--enable-github-bot-transport') {
      enableGitHubBotTransport = true;
    } else if (arg === '--github-bot-http-timeout-ms' && next) {
      const parsed = parseNonNegativeInt(next);
      if (parsed !== undefined && parsed >= 1_000) githubBotHttpTimeoutMs = parsed;
      i += 1;
    } else if (arg === '--change-socket' && next) {
      changeSocketPath = next;
      i += 1;
    } else if (arg === '--change-socket-mode' && next && VALID_OCTAL_MODE.test(next)) {
      changeSocketModeOctal = next;
      i += 1;
    } else if (arg === '--decision-socket' && next) {
      decisionSocketPath = next;
      i += 1;
    } else if (arg === '--decision-socket-mode' && next && VALID_OCTAL_MODE.test(next)) {
      decisionSocketModeOctal = next;
      i += 1;
    } else if (arg === '--enable-github-change-transport') {
      enableGitHubChangeTransport = true;
    } else if (arg === '--github-change-http-timeout-ms' && next) {
      const parsed = parseNonNegativeInt(next);
      if (parsed !== undefined && parsed >= 1_000 && parsed <= 60_000) {
        githubChangeHttpTimeoutMs = parsed;
      }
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
    botPemStagingDir,
    enableGitHubBotTransport,
    githubBotHttpTimeoutMs,
    changeSocketPath,
    changeSocketModeOctal,
    decisionSocketPath,
    decisionSocketModeOctal,
    enableGitHubChangeTransport,
    githubChangeHttpTimeoutMs,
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
  readonly sessionAttestor?: LinuxDesktopSessionAttestor;
  readonly fetchImpl?: FetchLike;
  readonly changeFetchImpl?: GitHubChangeFetchLike;
  readonly botFetchImpl?: GitHubAppsFetchLike;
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

  const sessionAttestor = overrides.sessionAttestor ?? (
    sessionAttestationConfigured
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
      : undefined
  );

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

  const deviceTransport = createControlledGitHubDeviceTransport({
    enabled: config.enableGitHubTransport,
    appClientId: config.appClientId,
    fetchImpl: overrides.fetchImpl,
  });

  const httpTransport = overrides.httpTransport ?? createControlledGitHubChangeTransport({
    deviceTransport,
    enableChangeTransport: config.enableGitHubChangeTransport,
    timeoutMs: config.githubChangeHttpTimeoutMs,
    fetchImpl: overrides.changeFetchImpl,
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
    upstreamGitHubChangeTransportEnabled: config.enableGitHubChangeTransport,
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

export interface PreflightPathStat {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
  readonly mode: number;
  readonly uid: number;
}

export interface LinuxBrokerSecurityCheckDeps {
  readonly platform?: string;
  readonly currentUid?: number;
  readonly statPath?: (targetPath: string) => PreflightPathStat | undefined;
  readonly isExecutable?: (targetPath: string) => boolean;
  readonly readTextFile?: (targetPath: string) => string | undefined;
  readonly hasInjectedTokenStoreOrMasterKey?: boolean;
}

export type LinuxBrokerStartupPrerequisiteDeps = LinuxBrokerSecurityCheckDeps;
export type LinuxBrokerPreflightDeps = LinuxBrokerSecurityCheckDeps;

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

export interface LinuxBrokerStartupPrerequisiteResult {
  readonly ok: boolean;
  readonly reason: LinuxBrokerStartupRejectReason;
  readonly checks: readonly LinuxBrokerPreflightCheckItem[];
  readonly blockingIssues: readonly string[];
  readonly warnings: readonly string[];
}

function isValidUidNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function pathsOverlapOrNest(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function isNormalizedAbsolutePosixPath(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 1
    && value.startsWith('/')
    && !value.includes('\0')
    && !value.endsWith('/')
    && path.posix.normalize(value) === value
  );
}

function defaultSecurityStat(targetPath: string): PreflightPathStat | undefined {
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

function defaultSecurityIsExecutable(targetPath: string): boolean {
  try {
    accessSync(targetPath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultSecurityReadText(targetPath: string): string | undefined {
  try {
    return readFileSync(targetPath, 'utf8');
  } catch {
    return undefined;
  }
}

function listAncestorDirectories(targetPath: string): readonly string[] {
  const ancestors: string[] = [];
  let current = path.posix.dirname(targetPath);
  while (true) {
    ancestors.push(current);
    if (current === '/') break;
    const parent = path.posix.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  ancestors.reverse();
  return ancestors;
}

/**
 * Verifies every ancestor directory in `targetPath` from `/` down to `dirname(targetPath)`
 * is a real non-symlink directory, not group/world-writable, and owned by an allowed UID.
 * Prevents unprivileged users from swapping or replacing directories along the path chain.
 */
export function verifyLinuxTrustedPathChain(
  targetPath: string,
  options: {
    readonly statPath?: (targetPath: string) => PreflightPathStat | undefined;
    readonly allowedOwnerUids: ReadonlySet<number>;
  },
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!isNormalizedAbsolutePosixPath(targetPath)) {
    return { ok: false, reason: 'not_normalized_absolute_path' };
  }
  const statPath = options.statPath ?? defaultSecurityStat;
  for (const dir of listAncestorDirectories(targetPath)) {
    const st = statPath(dir);
    if (!st) {
      return { ok: false, reason: 'path_chain_ancestor_missing' };
    }
    if (st.isSymbolicLink || !st.isDirectory) {
      return { ok: false, reason: 'path_chain_ancestor_symlink_or_not_dir' };
    }
    if ((st.mode & 0o022) !== 0) {
      return { ok: false, reason: 'path_chain_ancestor_group_or_world_writable' };
    }
    if (!options.allowedOwnerUids.has(st.uid)) {
      return { ok: false, reason: 'path_chain_ancestor_untrusted_owner' };
    }
  }
  return { ok: true };
}

function verifyTrustedExecutableFile(
  binPath: string,
  statPath: (targetPath: string) => PreflightPathStat | undefined,
  isExecutable: (targetPath: string) => boolean,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!isNormalizedAbsolutePosixPath(binPath)) {
    return { ok: false, reason: 'not_normalized_absolute_path' };
  }
  const chain = verifyLinuxTrustedPathChain(binPath, {
    statPath,
    allowedOwnerUids: new Set([0]),
  });
  if (!chain.ok) {
    return chain;
  }
  const st = statPath(binPath);
  if (!st) {
    return { ok: false, reason: 'not_found' };
  }
  if (st.isSymbolicLink || !st.isFile) {
    return { ok: false, reason: 'not_regular_non_symlink_file' };
  }
  if (st.uid !== 0) {
    return { ok: false, reason: 'not_owned_by_root' };
  }
  if ((st.mode & 0o022) !== 0) {
    return { ok: false, reason: 'group_or_world_writable' };
  }
  if (!isExecutable(binPath)) {
    return { ok: false, reason: 'not_executable' };
  }
  return { ok: true };
}

/**
 * Unified, strictly read-only, fail-closed security validator shared by BOTH
 * formal startup (`startStandaloneLinuxBrokerService` / `broker-host-entry`) and
 * read-only preflight (`--preflight` / `runLinuxBrokerPreflightCheck`).
 *
 * Enforces BEFORE reading any key file, spawning any helper/child, or opening any socket:
 * - Linux platform only.
 * - Actual runtime UID is non-root (`!== 0`) and matches `expectedBrokerUid`, distinct from client/Daemon UIDs.
 * - Trusted executable files (`helperBinaryPath`, `loginctlPath`, `humanVerifyBinaryPath`,
 *   optional `promptHelperBinaryPath`, `trustedClientExePaths`, `trustedParentExePaths`,
 *   and enabled `trustedDaemonExePaths`) are root-owned, non-symlink, non-group/world-writable,
 *   executable, and every ancestor directory in their path chain is root-owned, non-symlink,
 *   and not group/world-writable.
 * - `secretStoreDir` (`0700`) and `masterKeyFile` (`0600`) are non-symlink, owned by `expectedBrokerUid`,
 *   with non-writable ancestor chains owned by root or `expectedBrokerUid`.
 * - Socket parent directories are non-symlink, non-group/world-writable, owned by root or `expectedBrokerUid`.
 * - Optional `/etc/quest/broker-client.json` is root-owned, non-symlink, non-group/world-writable,
 *   and schema/path consistent.
 */
function evaluateLinuxBrokerSecurity(
  config: LinuxBrokerHostCliConfig,
  deps: LinuxBrokerSecurityCheckDeps = {},
): LinuxBrokerStartupPrerequisiteResult {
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
      reason: 'unsupported',
      checks: Object.freeze(checks),
      blockingIssues: Object.freeze(blockingIssues),
      warnings: Object.freeze(warnings),
    });
  }
  record('platform', 'pass', 'linux');

  if (!isNormalizedAbsolutePosixPath(config.socketPath) || !isNormalizedAbsolutePosixPath(config.helperBinaryPath)) {
    record('required_config', 'fail', 'missing_auth_socket_or_helper_binary');
    return Object.freeze({
      ok: false,
      reason: 'missing_required_config',
      checks: Object.freeze(checks),
      blockingIssues: Object.freeze(blockingIssues),
      warnings: Object.freeze(warnings),
    });
  }
  record('required_config', 'pass', 'ok');

  const statPath = deps.statPath ?? defaultSecurityStat;
  const isExecutable = deps.isExecutable ?? defaultSecurityIsExecutable;
  const readTextFile = deps.readTextFile ?? defaultSecurityReadText;

  // 1. Non-root dedicated broker principal & runtime UID match
  const currentUid = deps.currentUid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  if (!isValidUidNumber(config.expectedBrokerUid)) {
    record('broker_principal', 'fail', 'missing_expected_broker_uid');
  } else if (config.expectedBrokerUid === 0) {
    record('broker_principal', 'fail', 'expected_broker_uid_root_forbidden');
  } else if (currentUid === undefined) {
    record('broker_principal', 'fail', 'current_uid_unavailable');
  } else if (currentUid === 0) {
    record('broker_principal', 'fail', 'broker_running_as_root_forbidden');
  } else if (currentUid !== config.expectedBrokerUid) {
    record('broker_principal', 'fail', 'current_uid_mismatch_expected_broker_uid');
  } else {
    record('broker_principal', 'pass', 'ok');
  }

  // 2. Desktop client UID separation
  if (!config.trustedClientUids || config.trustedClientUids.length === 0) {
    record('trusted_client_uids', 'fail', 'missing_trusted_client_uids');
  } else if (
    isValidUidNumber(config.expectedBrokerUid)
    && config.trustedClientUids.includes(config.expectedBrokerUid)
  ) {
    record('trusted_client_uids', 'fail', 'broker_uid_matches_trusted_client_uid');
  } else {
    record('trusted_client_uids', 'pass', 'ok');
  }

  // 3. Trusted executable binaries & full root-owned path chains
  const checkBin = (id: string, binPath: string | undefined, required: boolean) => {
    if (!binPath) {
      if (required) record(id, 'fail', 'missing');
      return;
    }
    const res = verifyTrustedExecutableFile(binPath, statPath, isExecutable);
    if (!res.ok) {
      record(id, 'fail', res.reason);
    } else {
      record(id, 'pass', 'ok');
    }
  };

  checkBin('helper_binary', config.helperBinaryPath, true);
  checkBin('loginctl_binary', config.loginctlPath, true);
  if (config.humanVerifyBackend === 'disabled') {
    record('human_verify_backend', 'fail', 'human_verification_backend_disabled');
  } else {
    record('human_verify_backend', 'pass', config.humanVerifyBackend);
  }
  checkBin('human_verify_binary', config.humanVerifyBinaryPath, true);
  checkBin('prompt_helper_binary', config.promptHelperBinaryPath, false);

  if (
    !config.trustedClientExePaths
    || config.trustedClientExePaths.length === 0
  ) {
    record('trusted_client_exe_paths', 'fail', 'missing_trusted_client_exe_paths');
  } else {
    let allOk = true;
    for (const exePath of config.trustedClientExePaths) {
      const res = verifyTrustedExecutableFile(exePath, statPath, isExecutable);
      if (!res.ok) {
        record('trusted_client_exe_paths', 'fail', res.reason);
        allOk = false;
      }
    }
    if (allOk) record('trusted_client_exe_paths', 'pass', 'ok');
  }

  if (
    !config.trustedParentExePaths
    || config.trustedParentExePaths.length === 0
  ) {
    record('trusted_parent_exe_paths', 'fail', 'missing_trusted_parent_exe_paths');
  } else if (config.trustedParentExePaths.some((p) => isGenericInterpreterPath(p))) {
    record('trusted_parent_exe_paths', 'fail', 'generic_interpreter_parent_exe_forbidden');
  } else {
    let allOk = true;
    for (const exePath of config.trustedParentExePaths) {
      const res = verifyTrustedExecutableFile(exePath, statPath, isExecutable);
      if (!res.ok) {
        record('trusted_parent_exe_paths', 'fail', res.reason);
        allOk = false;
      }
    }
    if (allOk) record('trusted_parent_exe_paths', 'pass', 'ok');
  }

  // 4. Same-UID Agent isolation policy
  if (!config.agentsRunUnderSeparateUid && !config.allowElevatedWithOsHumanVerification) {
    record('same_uid_agent_policy', 'fail', 'same_uid_agent_isolation_unverified');
  } else if (!config.agentsRunUnderSeparateUid && config.allowElevatedWithOsHumanVerification) {
    record('same_uid_agent_policy', 'warn', 'same_uid_agent_residual_risk_accepted_with_os_human_verify');
  } else {
    record('same_uid_agent_policy', 'pass', 'agents_separate_uid');
  }

  // 5. Secret store directory (0700, broker-owned, non-symlink, safe ancestor chain)
  const brokerAllowedAncestors = isValidUidNumber(config.expectedBrokerUid)
    ? new Set([0, config.expectedBrokerUid])
    : new Set([0]);

  if (!isNormalizedAbsolutePosixPath(config.secretStoreDir)) {
    record('secret_store_dir', 'fail', 'missing_secret_store_dir');
  } else {
    const chain = verifyLinuxTrustedPathChain(config.secretStoreDir, {
      statPath,
      allowedOwnerUids: brokerAllowedAncestors,
    });
    if (!chain.ok) {
      record('secret_store_dir', 'fail', chain.reason);
    } else {
      const st = statPath(config.secretStoreDir);
      if (!st || !st.isDirectory || st.isSymbolicLink) {
        record('secret_store_dir', 'fail', 'missing_or_not_directory');
      } else if ((st.mode & 0o777) !== 0o700) {
        record('secret_store_dir', 'fail', 'permissions_not_0700');
      } else if (isValidUidNumber(config.expectedBrokerUid) && st.uid !== config.expectedBrokerUid) {
        record('secret_store_dir', 'fail', 'owner_uid_mismatch');
      } else {
        record('secret_store_dir', 'pass', 'ok');
      }
    }
  }

  // 5b. Dedicated Bot PEM staging directory (optional; required when Bot host is enabled)
  if (config.botPemStagingDir !== undefined) {
    if (!isNormalizedAbsolutePosixPath(config.botPemStagingDir)) {
      record('bot_pem_staging_dir', 'fail', 'not_normalized_absolute_path');
    } else if (
      isNormalizedAbsolutePosixPath(config.secretStoreDir)
      && pathsOverlapOrNest(config.botPemStagingDir, config.secretStoreDir)
    ) {
      record('bot_pem_staging_dir', 'fail', 'overlaps_or_nests_with_secret_store_dir');
    } else if (
      isNormalizedAbsolutePosixPath(config.masterKeyFile)
      && pathsOverlapOrNest(config.botPemStagingDir, config.masterKeyFile)
    ) {
      record('bot_pem_staging_dir', 'fail', 'master_key_file_inside_bot_pem_staging_dir');
    } else if (
      [config.socketPath, config.botSocketPath, config.changeSocketPath, config.decisionSocketPath].some(
        (sockPath) =>
          isNormalizedAbsolutePosixPath(sockPath)
          && (
            pathsOverlapOrNest(config.botPemStagingDir!, sockPath)
            || pathsOverlapOrNest(config.botPemStagingDir!, path.posix.dirname(sockPath))
          ),
      )
    ) {
      record('bot_pem_staging_dir', 'fail', 'socket_path_overlaps_bot_pem_staging_dir');
    } else {
      const chain = verifyLinuxTrustedPathChain(config.botPemStagingDir, {
        statPath,
        allowedOwnerUids: brokerAllowedAncestors,
      });
      if (!chain.ok) {
        record('bot_pem_staging_dir', 'fail', chain.reason);
      } else {
        const st = statPath(config.botPemStagingDir);
        if (!st || !st.isDirectory || st.isSymbolicLink) {
          record('bot_pem_staging_dir', 'fail', 'missing_or_not_directory');
        } else if ((st.mode & 0o777) !== 0o700) {
          record('bot_pem_staging_dir', 'fail', 'permissions_not_0700');
        } else if (isValidUidNumber(config.expectedBrokerUid) && st.uid !== config.expectedBrokerUid) {
          record('bot_pem_staging_dir', 'fail', 'owner_uid_mismatch');
        } else {
          record('bot_pem_staging_dir', 'pass', 'ok');
        }
      }
    }
  }

  // 6. Master key file (0600, broker-owned, non-symlink, safe ancestor chain)
  if (!deps.hasInjectedTokenStoreOrMasterKey) {
    if (!isNormalizedAbsolutePosixPath(config.masterKeyFile)) {
      record('master_key_file', 'fail', 'missing_master_key_file');
    } else {
      const chain = verifyLinuxTrustedPathChain(config.masterKeyFile, {
        statPath,
        allowedOwnerUids: brokerAllowedAncestors,
      });
      if (!chain.ok) {
        record('master_key_file', 'fail', chain.reason);
      } else {
        const st = statPath(config.masterKeyFile);
        const filePerm = st ? st.mode & 0o777 : -1;
        if (!st || !st.isFile || st.isSymbolicLink) {
          record('master_key_file', 'fail', 'missing_or_not_regular_file');
        } else if (filePerm !== 0o400 && filePerm !== 0o600) {
          record('master_key_file', 'fail', 'permissions_not_0400_or_0600');
        } else if (isValidUidNumber(config.expectedBrokerUid) && st.uid !== config.expectedBrokerUid) {
          record('master_key_file', 'fail', 'owner_uid_mismatch');
        } else {
          record('master_key_file', 'pass', 'ok');
        }
      }
    }
  }

  // 7. Socket paths distinctness & parent directory safety
  if (config.botSocketPath !== undefined && !isNormalizedAbsolutePosixPath(config.botSocketPath)) {
    record('bot_socket', 'fail', 'invalid_bot_socket_path');
  }
  if (config.changeSocketPath !== undefined && !isNormalizedAbsolutePosixPath(config.changeSocketPath)) {
    record('change_socket', 'fail', 'invalid_change_socket_path');
  }
  if (config.decisionSocketPath !== undefined && !isNormalizedAbsolutePosixPath(config.decisionSocketPath)) {
    record('decision_socket', 'fail', 'invalid_decision_socket_path');
  }

  const configuredSockets = [
    config.socketPath,
    config.botSocketPath,
    config.changeSocketPath,
    config.decisionSocketPath,
  ].filter((s): s is string => typeof s === 'string' && s.length > 0);
  if (new Set(configuredSockets).size !== configuredSockets.length) {
    record('socket_paths', 'fail', 'duplicate_socket_paths');
  }

  const socketEntries: Array<[string, string | undefined]> = [
    ['auth_socket_parent_dir', config.socketPath],
    ['bot_socket_parent_dir', config.botSocketPath],
    ['change_socket_parent_dir', config.changeSocketPath],
    ['decision_socket_parent_dir', config.decisionSocketPath],
  ];
  for (const [id, sockPath] of socketEntries) {
    if (!sockPath || !isNormalizedAbsolutePosixPath(sockPath)) continue;
    const parentDir = path.posix.dirname(sockPath);
    const chain = verifyLinuxTrustedPathChain(sockPath, {
      statPath,
      allowedOwnerUids: brokerAllowedAncestors,
    });
    if (!chain.ok) {
      record(id, 'fail', chain.reason);
      continue;
    }
    const st = statPath(parentDir);
    if (!st || !st.isDirectory || st.isSymbolicLink) {
      record(id, 'fail', 'parent_dir_missing_or_symlink');
    } else if ((st.mode & 0o022) !== 0) {
      record(id, 'fail', 'parent_dir_group_or_world_writable');
    } else if (!brokerAllowedAncestors.has(st.uid)) {
      record(id, 'fail', 'parent_dir_untrusted_owner');
    } else {
      record(id, 'pass', 'ok');
    }
  }

  // 8. Daemon projection (optional; if enabled, its trusted executables must also pass root path-chain checks)
  const daemonCheck = evaluateDaemonProjectionConfig(config);
  if (daemonCheck.enabled) {
    let daemonBinOk = true;
    for (const exePath of config.trustedDaemonExePaths ?? []) {
      const res = verifyTrustedExecutableFile(exePath, statPath, isExecutable);
      if (!res.ok) {
        record('daemon_projection_exe', 'fail', res.reason);
        daemonBinOk = false;
      }
    }
    if (daemonBinOk) {
      record('daemon_projection', 'pass', 'ok');
    }
  } else if (daemonCheck.partiallyConfigured) {
    record('daemon_projection', 'warn', daemonCheck.issues.join(','));
  } else {
    record('daemon_projection', 'pass', 'disabled_by_default');
  }

  // 9. Optional non-secret client config consistency (/etc/quest/broker-client.json)
  if (config.clientConfigPath) {
    if (!isNormalizedAbsolutePosixPath(config.clientConfigPath)) {
      record('client_config', 'fail', 'not_normalized_absolute_path');
    } else {
      const chain = verifyLinuxTrustedPathChain(config.clientConfigPath, {
        statPath,
        allowedOwnerUids: new Set([0]),
      });
      if (!chain.ok) {
        record('client_config', 'fail', chain.reason);
      } else {
        const st = statPath(config.clientConfigPath);
        if (!st || !st.isFile || st.isSymbolicLink) {
          record('client_config', 'fail', 'missing_or_symlink');
        } else if ((st.mode & 0o022) !== 0) {
          record('client_config', 'fail', 'group_or_world_writable');
        } else if (st.uid !== 0) {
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
                  ? (parsed.botSocketPath === undefined || isNormalizedAbsolutePosixPath(parsed.botSocketPath))
                  : parsed.botSocketPath === config.botSocketPath;
              const matchesChangeSocket =
                parsed.changeSocketPath === undefined
                  ? true
                  : isNormalizedAbsolutePosixPath(parsed.changeSocketPath)
                    && (config.changeSocketPath === undefined || parsed.changeSocketPath === config.changeSocketPath);
              const matchesDecisionSocket =
                parsed.decisionSocketPath === undefined
                  ? true
                  : isNormalizedAbsolutePosixPath(parsed.decisionSocketPath)
                    && (config.decisionSocketPath === undefined || parsed.decisionSocketPath === config.decisionSocketPath);

              if (
                !validVersion
                || !matchesBrokerUid
                || !matchesHelper
                || !matchesAuthSocket
                || !matchesBotSocket
                || !matchesChangeSocket
                || !matchesDecisionSocket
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
  }

  if (blockingIssues.length > 0) {
    return Object.freeze({
      ok: false,
      reason: 'untrusted_or_incomplete_prerequisites',
      checks: Object.freeze(checks),
      blockingIssues: Object.freeze(blockingIssues),
      warnings: Object.freeze(warnings),
    });
  }

  return Object.freeze({
    ok: true,
    reason: 'ok',
    checks: Object.freeze(checks),
    blockingIssues: Object.freeze([]),
    warnings: Object.freeze(warnings),
  });
}

/**
 * Fail-closed prerequisite gate for starting the standalone Linux broker service.
 * Reuses the exact same security rules as `runLinuxBrokerPreflightCheck` before
 * reading keys, spawning any helper/child process, or opening any Unix socket.
 */
export function evaluateLinuxBrokerHostStartupPrerequisites(
  config: LinuxBrokerHostCliConfig,
  deps: LinuxBrokerStartupPrerequisiteDeps = {},
): LinuxBrokerStartupPrerequisiteResult {
  return evaluateLinuxBrokerSecurity(config, deps);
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
    || !config.trustedDaemonExePaths.every(isNormalizedAbsolutePosixPath)
  ) {
    issues.push('missing_trusted_daemon_exe_paths');
  } else if (config.trustedDaemonExePaths.some((exe) => isGenericInterpreterPath(exe))) {
    issues.push('generic_interpreter_daemon_exe_forbidden');
  }

  if (!isNormalizedAbsolutePosixPath(config.secretStoreDir)) {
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
  readonly pemImporter?: (hostSelectedPemPath: string) => Promise<TrustedPemSource>;
  readonly stagedPemImporter?: (context: {
    readonly operation: 'import_bind' | 'rotate_key';
    readonly appId: number;
  }) => Promise<TrustedPemSource>;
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
  readonly decisionSocketPath?: string;
  readonly decisionSocketModeOctal?: string;
  readonly helperBinaryPath: string;
  readonly expectedBrokerUid: number;
  readonly trustedClientUids: readonly number[];
  readonly trustedClientExePaths: readonly string[];
  readonly secretStoreDir: string;
  readonly sessionAttestor: LinuxDesktopSessionAttestor;
  readonly humanVerificationProvider: LinuxHumanVerificationProvider;
  readonly isolationGate: BotIsolationGate;
  /**
   * Real-time fail-closed `IsolationGuard` for the in-process `changeHost`.
   * Re-checks service liveness, `0700` broker-owned `secretStoreDir` integrity,
   * and live bound human session state on every call; immediately denies on
   * revocation, permission drift, service close, or high-risk operations.
   * NEVER defaults to `allowed: true`.
   */
  readonly isolationGuard: IsolationGuard;
  /**
   * Real Daemon peer evaluator wired ONLY when `--daemon-separate-uid`,
   * `--trusted-daemon-uid`, and `--trusted-daemon-exe` are validly configured.
   * Strictly `undefined` when prerequisites are missing (never fabricated).
   */
  readonly daemonPeerEvaluator?: (input: {
    readonly selfCred: KernelPeerCredentials;
    readonly peerCred: KernelPeerCredentials;
  }) => PeerIsolationDecision;
  readonly authHost: IsolatedBrokerHostHandle;
  readonly botHost?: IsolatedGitHubBotHostHandle;
  /**
   * Minimal protected project fixed-reviewer store assembled by the trusted host
   * ONLY when verified Linux isolation, Bot host `appsService`, `0700` `secretStoreDir`,
   * and master key are all ready. Strictly `undefined` when prerequisites are missing.
   * Exposes ONLY narrow read/write/resolve methods — never masterKey, raw appsService,
   * or internal storage fields.
   */
  readonly protectedReviewerStore?: ProtectedProjectReviewerStore;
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
  /**
   * Programmatic test-only Daemon peer evaluator override for verifying real Unix socket IPC ->
   * changeHost wiring in non-root sandboxes. Never wired to env vars or CLI flags; production
   * entrypoints MUST leave this undefined.
   */
  readonly changeDaemonPeerEvaluatorOverride?: ChangeHostFactoryContext['daemonPeerEvaluator'];
  /**
   * Programmatic test-only BotIsolationGate override for verifying real Unix socket IPC ->
   * bot-host -> pemImporter -> protected store wiring in non-root sandboxes.
   * Production entrypoints MUST leave this undefined.
   */
  readonly botIsolationGateOverride?: BotIsolationGate;
  /**
   * Programmatic test-only filesystem/UID probe overrides for startup security checks.
   * Production entrypoints MUST leave this undefined so real OS stat/UID rules apply.
   */
  readonly securityDeps?: LinuxBrokerSecurityCheckDeps;
}

export interface StandaloneSubHostReadiness {
  readonly enabled: boolean;
  readonly reason: string;
}

export interface StandaloneLinuxBrokerServiceReadiness {
  readonly authHost: LinuxBrokerHostReadinessSummary;
  readonly botHost: StandaloneSubHostReadiness;
  readonly daemonProjection: StandaloneSubHostReadiness;
  readonly protectedReviewerStore: StandaloneSubHostReadiness;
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
    ...options.securityDeps,
    platform: options.platform ?? options.securityDeps?.platform,
    hasInjectedTokenStoreOrMasterKey:
      options.securityDeps?.hasInjectedTokenStoreOrMasterKey
      ?? Boolean(options.runtimeOverrides?.tokenStore || options.runtimeOverrides?.masterKey),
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

  const botIsolationGate =
    options.botIsolationGateOverride
    ?? createBotIsolationGate({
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
    // Synchronously invalidate all lent-out host handles (e.g. protectedReviewerStore,
    // liveChangeIsolationGuard) before closing already-started subhosts.
    serviceClosed = true;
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
  let protectedReviewerStore: ProtectedProjectReviewerStore | undefined;
  let serviceClosed = false;

  let botHostReadiness: StandaloneSubHostReadiness = config.botSocketPath
    ? config.botPemStagingDir
      ? Object.freeze({ enabled: false, reason: 'missing_bot_dependencies' })
      : Object.freeze({ enabled: false, reason: 'missing_bot_pem_staging_dir' })
    : Object.freeze({ enabled: false, reason: 'not_configured' });
  let protectedReviewerStoreReadiness: StandaloneSubHostReadiness = Object.freeze({
    enabled: false,
    reason: 'bot_host_disabled',
  });
  let changeHostReadiness: StandaloneSubHostReadiness = config.changeSocketPath
    ? Object.freeze({ enabled: false, reason: 'missing_change_host_factory' })
    : Object.freeze({ enabled: false, reason: 'not_configured' });

  const effectiveBotFactory: BotHostDependenciesFactory | undefined =
    options.botHostDependenciesFactory
    ?? (config.botSocketPath && config.botPemStagingDir
      ? (ctx: BotHostFactoryContext): BotHostDependencies | undefined => {
        const masterKey = options.runtimeOverrides?.masterKey;
        const masterKeyFile = masterKey ? undefined : ctx.masterKeyFile;
        if (!masterKey && !masterKeyFile) {
          return undefined;
        }
        const http = createRestrictedGitHubHttpClient({
          enabled: ctx.config.enableGitHubBotTransport,
          timeoutMs: ctx.config.githubBotHttpTimeoutMs,
          fetchImpl: options.runtimeOverrides?.botFetchImpl,
        });
        const appsService = createProtectedGitHubAppsCredentialService({
          isolation: {
            platform: 'linux',
            mechanism: 'broker-process-verified',
            verified: true,
            detail: 'standalone-linux-broker',
          },
          http,
          secretStoreDir: ctx.secretStoreDir,
          masterKey,
          masterKeyFile,
          expectedOwnerUid: ctx.expectedBrokerUid,
          now: ctx.clock,
        });
        const allowedBaseDir = ctx.config.botPemStagingDir!;
        const expectedOwnerUid = ctx.expectedBrokerUid;
        return {
          http,
          appsService,
          stagedPemImporter: async ({ appId }) => {
            const fileName = formatBrokerStagedPemFileName(appId);
            const stagedPath = path.posix.join(allowedBaseDir, fileName);
            try {
              return await createTrustedPemImportFromProtectedFile(stagedPath, {
                allowedBaseDir,
                expectedOwnerUid,
                requireStrictPrivateMode: true,
                deleteStagingFileAfterRead: true,
              });
            } catch (error) {
              if (error instanceof GitHubAppSecurityError && error.code === 'INVALID_PEM' && !existsSync(stagedPath)) {
                throw new GitHubAppSecurityError(
                  'INVALID_PEM',
                  `未在独立服务受控暂存目录找到 ${fileName}（请由管理员预置属主为服务账号的 0600 一次性副本，原下载文件不会被修改）`,
                );
              }
              throw error;
            }
          },
        };
      }
      : undefined);

  try {
    authHost = await startIsolatedBrokerHost(runtime.options);
    startedClosers.push(() => authHost.close());

    if (config.botSocketPath && effectiveBotFactory) {
      const botDeps = await effectiveBotFactory({
        config,
        secretStoreDir: config.secretStoreDir!,
        masterKeyFile: config.masterKeyFile,
        expectedBrokerUid: config.expectedBrokerUid!,
        isolationGate: botIsolationGate,
        clock: options.runtimeOverrides?.clock,
      });
      if (botDeps) {
        const strictStagedPemImporter =
          botDeps.stagedPemImporter
          ?? (config.botPemStagingDir
            ? async ({ appId }: { readonly operation: 'import_bind' | 'rotate_key'; readonly appId: number }) => {
              const fileName = formatBrokerStagedPemFileName(appId);
              const stagedPath = path.posix.join(config.botPemStagingDir!, fileName);
              try {
                return await createTrustedPemImportFromProtectedFile(stagedPath, {
                  allowedBaseDir: config.botPemStagingDir!,
                  expectedOwnerUid: config.expectedBrokerUid!,
                  requireStrictPrivateMode: true,
                  deleteStagingFileAfterRead: true,
                });
              } catch (error) {
                if (error instanceof GitHubAppSecurityError && error.code === 'INVALID_PEM' && !existsSync(stagedPath)) {
                  throw new GitHubAppSecurityError(
                    'INVALID_PEM',
                    `未在独立服务受控暂存目录找到 ${fileName}（请由管理员预置属主为服务账号的 0600 一次性副本，原下载文件不会被修改）`,
                  );
                }
                throw error;
              }
            }
            : undefined);
        if (!strictStagedPemImporter && !botDeps.pemImporter && !options.botHostDependenciesFactory) {
          throw new LinuxBrokerStartupError('untrusted_or_incomplete_prerequisites', [
            'bot_pem_staging_dir:missing_bot_pem_staging_dir',
          ]);
        }
        botHost = await startIsolatedGitHubBotHost({
          socketPath: config.botSocketPath,
          socketModeOctal: config.botSocketModeOctal ?? '0600',
          helperBinaryPath: config.helperBinaryPath!,
          http: botDeps.http,
          appsService: botDeps.appsService,
          pemImporter: strictStagedPemImporter ? undefined : botDeps.pemImporter,
          stagedPemImporter: strictStagedPemImporter,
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

    const effectivePlatform = options.platform ?? process.platform;
    if (botHost) {
      const reviewerMasterKey = options.runtimeOverrides?.masterKey;
      const reviewerMasterKeyFile = reviewerMasterKey ? undefined : config.masterKeyFile;
      if (effectivePlatform !== 'linux') {
        protectedReviewerStoreReadiness = Object.freeze({
          enabled: false,
          reason: 'unsupported_platform',
        });
      } else if (!config.secretStoreDir || (!reviewerMasterKey && !reviewerMasterKeyFile)) {
        protectedReviewerStoreReadiness = Object.freeze({
          enabled: false,
          reason: 'missing_reviewer_store_prerequisites',
        });
      } else {
        const botApps = botHost.appsService;
        const innerStore = createProtectedProjectReviewerStore({
          isolation: {
            platform: 'linux',
            mechanism: 'broker-process-verified',
            verified: true,
            detail: 'standalone-linux-broker',
          },
          appsService: {
            getActiveBindingByProfile: (profileId) => botApps.getActiveBindingByProfile(profileId),
            listBindings: () => botApps.listBindings(),
          },
          secretStoreDir: config.secretStoreDir,
          masterKey: reviewerMasterKey,
          masterKeyFile: reviewerMasterKeyFile,
          expectedOwnerUid: config.expectedBrokerUid,
          isLifecycleOpen: () => !serviceClosed,
          now: options.runtimeOverrides?.clock
            ? () => new Date(options.runtimeOverrides!.clock!()).toISOString()
            : undefined,
        });
        if (innerStore.enabled) {
          const assertOpen = (): void => {
            if (serviceClosed) {
              throw new ProtectedReviewerStoreError(
                'STORE_DISABLED',
                '独立凭据服务已关闭，受保护项目固定审查者存储已停用',
              );
            }
          };
          const wrappedReviewerStore: ProtectedProjectReviewerStore = Object.freeze<ProtectedProjectReviewerStore>({
            get enabled(): boolean {
              return !serviceClosed && innerStore.enabled;
            },
            getProjectReviewer(input: Parameters<ProtectedProjectReviewerStore['getProjectReviewer']>[0]) {
              assertOpen();
              return innerStore.getProjectReviewer(input);
            },
            async setProjectReviewer(input: Parameters<ProtectedProjectReviewerStore['setProjectReviewer']>[0]) {
              assertOpen();
              return innerStore.setProjectReviewer(input);
            },
            resolveVerifiedProjectReviewer(
              input: Parameters<ProtectedProjectReviewerStore['resolveVerifiedProjectReviewer']>[0],
            ) {
              assertOpen();
              return innerStore.resolveVerifiedProjectReviewer(input);
            },
          });
          protectedReviewerStore = wrappedReviewerStore;
          protectedReviewerStoreReadiness = Object.freeze({ enabled: true, reason: 'ok' });
        } else {
          protectedReviewerStoreReadiness = Object.freeze({
            enabled: false,
            reason: 'missing_reviewer_store_prerequisites',
          });
        }
      }
    }

    const effectiveChangeHostFactory: ChangeHostFactory | undefined =
      options.changeHostFactory
      ?? (
        config.changeSocketPath
        && config.decisionSocketPath
        && botHost
        && protectedReviewerStore?.enabled
        && daemonProjectionEvaluator.enabled
          ? createLinuxChangeHostFactory({
            platform: effectivePlatform,
            statSecretStoreDir: options.runtimeOverrides?.statSecretStoreDir,
          })
          : undefined
      );

    if (config.changeSocketPath && !effectiveChangeHostFactory) {
      changeHostReadiness = Object.freeze({
        enabled: false,
        reason: !config.decisionSocketPath
          ? 'missing_decision_socket_path'
          : !botHost
            ? 'bot_host_disabled'
            : !protectedReviewerStore?.enabled
              ? 'protected_reviewer_store_disabled'
              : 'daemon_peer_evaluator_disabled',
      });
    }

    if (config.changeSocketPath && effectiveChangeHostFactory) {
      const liveSecretDirStat: (dir: string) => SecretStoreDirStat | undefined =
        options.runtimeOverrides?.statSecretStoreDir
        ?? ((dir: string) => {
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
      const liveChangeIsolationGuard: IsolationGuard = Object.freeze({
        verify(verifyOptions?: { readonly highRiskOperation?: HighRiskOperation }): IsolationCheckResult {
          if (serviceClosed) {
            return Object.freeze({
              allowed: false as const,
              code: 'unverified_platform_isolation' as const,
              reason: '独立凭据服务已关闭，拒绝访问凭据能力',
              remediation: '请重启受信任的独立凭据服务后重试',
            });
          }
          if (effectivePlatform !== 'linux') {
            return Object.freeze({
              allowed: false as const,
              code: 'unsupported_platform' as const,
              reason: '当前操作系统平台未完成隔离实机验证，已禁用变更凭据能力',
              remediation: '请在已验证的 Linux 独立隔离凭据服务上运行',
            });
          }
          const dirStat = liveSecretDirStat(config.secretStoreDir!);
          if (
            !dirStat
            || !dirStat.isDirectory
            || dirStat.isSymbolicLink
            || (dirStat.mode & 0o777) !== 0o700
            || dirStat.uid !== config.expectedBrokerUid!
          ) {
            return Object.freeze({
              allowed: false as const,
              code: 'secret_storage_not_isolated' as const,
              reason: '受保护凭据存储目录权限、属主或类型校验未通过，已阻断变更凭据能力',
              remediation: '请恢复 broker 账号独占 0700 非符号链接凭据目录',
            });
          }
          if (!authHost.sessionVerifier.hasAnyLiveBoundSession()) {
            return Object.freeze({
              allowed: false as const,
              code: 'peer_auth_unverified' as const,
              reason: '当前不存在已核验且未撤销的受信人类会话，拒绝启用变更凭据能力',
              remediation: '请先在受信桌面完成系统级身份核验并建立会话',
            });
          }
          if (verifyOptions?.highRiskOperation) {
            return Object.freeze({
              allowed: false as const,
              code: 'high_risk_os_auth_required' as const,
              reason: '高风险操作必须通过独立系统级交互核验，禁止复用日常隔离检查',
              remediation: '请通过受信桌面触发该高风险操作的独立系统级真人核验',
            });
          }
          return Object.freeze({
            allowed: true as const,
            platform: 'linux' as const,
            mode: 'os-isolated' as const,
            highRiskVerified: false,
          });
        },
      });

      const handle = await effectiveChangeHostFactory({
        config,
        socketPath: config.changeSocketPath,
        socketModeOctal: config.changeSocketModeOctal ?? '0600',
        decisionSocketPath: config.decisionSocketPath,
        decisionSocketModeOctal: config.decisionSocketPath
          ? (config.decisionSocketModeOctal ?? '0600')
          : undefined,
        helperBinaryPath: config.helperBinaryPath!,
        expectedBrokerUid: config.expectedBrokerUid!,
        trustedClientUids: config.trustedClientUids!,
        trustedClientExePaths: config.trustedClientExePaths!,
        secretStoreDir: config.secretStoreDir!,
        sessionAttestor: runtime.sessionAttestor,
        humanVerificationProvider: runtime.humanVerificationProvider,
        isolationGate: botIsolationGate,
        isolationGuard: liveChangeIsolationGuard,
        daemonPeerEvaluator: daemonProjectionEvaluator.enabled
          ? (options.changeDaemonPeerEvaluatorOverride ?? daemonProjectionEvaluator.evaluateProjectionPeer)
          : undefined,
        authHost,
        botHost,
        protectedReviewerStore,
        clock: options.runtimeOverrides?.clock,
      });
      if (handle) {
        changeHost = handle;
        startedClosers.push(() => changeHost!.close());
        changeHostReadiness = Object.freeze({ enabled: true, reason: 'ok' });
      } else {
        changeHostReadiness = Object.freeze({
          enabled: false,
          reason: 'missing_change_host_prerequisites',
        });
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
    protectedReviewerStore: protectedReviewerStoreReadiness,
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
      serviceClosed = true;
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

/**
 * Strictly read-only Linux deployment preflight checker.
 * Reuses the exact same security rules as `evaluateLinuxBrokerHostStartupPrerequisites`
 * and `startStandaloneLinuxBrokerService`. Never creates directories, modifies permissions,
 * writes files, compiles binaries, or mutates system/Git configuration.
 */
export function runLinuxBrokerPreflightCheck(
  config: LinuxBrokerHostCliConfig,
  deps: LinuxBrokerPreflightDeps = {},
): LinuxBrokerPreflightReport {
  const platform = deps.platform ?? process.platform;
  const result = evaluateLinuxBrokerSecurity(config, {
    ...deps,
    platform,
  });
  return Object.freeze({
    ok: result.ok,
    platform,
    checks: result.checks,
    blockingIssues: result.blockingIssues,
    warnings: result.warnings,
  });
}
