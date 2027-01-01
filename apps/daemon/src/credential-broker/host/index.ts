export type {
  BrokerIpcMethod,
  BrokerIpcRequest,
  BrokerIpcResponse,
  DesktopGitHubAuthActionContext,
  DesktopGitHubAuthCancelContext,
  DesktopGitHubAuthStatusContext,
  DesktopIsolatedGitHubAuthService,
  FlowCancelReason,
  GitHubAuthFlowStatus,
  GitHubAuthReason,
  GitHubAuthState,
  GitHubAuthStatus,
  GitHubAuthorizationAction,
  GitHubAuthorizationRequestResult,
  GitHubAuthorizationResultStatus,
  IsolatedFlowLifecycleState,
  KernelPeerCredentials,
  PeerIsolationDecision,
  PlatformHostAdapter,
  PlatformHostBoundaryStatus,
  RestrictedGitHubAuthClient,
} from './types.js';

export {
  isValidAuthorizationAction,
  isValidCorrelationRequestId,
  MAX_IPC_FRAME_BYTES,
  parseBrokerIpcRequest,
  parseBrokerIpcResponse,
  sanitizeAuthorizationResult,
  sanitizeGitHubAuthFlowStatus,
  sanitizeGitHubAuthStatus,
  serializeBrokerIpcMessage,
} from './protocol.js';

export {
  createDesktopGitHubAuthServiceAdapter,
  type DesktopGitHubAuthServiceAdapterOptions,
} from './desktop-client.js';

export {
  cleanupCachedLinuxPeerCredHelper,
  compileLinuxPeerCredHelperForTest,
  evaluateLinuxPeerIsolation,
  isUsableHelperBinary,
  LINUX_DEPLOYMENT_REQUIREMENTS,
  resolveLinuxPeerCredHelperSourcePath,
  sendLinuxPeerCredRequest,
  startLinuxPeerCredServer,
  type LinuxPeerCredClientResult,
  type LinuxPeerCredServerHandle,
  type LinuxPeerIsolationPolicyInput,
  type SecretStoreDirStat,
} from './linux-peercred.js';

export {
  createLinuxUnixSocketHostAdapter,
  createMacOsXpcHostAdapter,
  createUnsupportedPlatformHostAdapter,
  createWindowsNamedPipeHostAdapter,
  describePlatformHostBoundaries,
  MACOS_DEPLOYMENT_REQUIREMENTS,
  WINDOWS_DEPLOYMENT_REQUIREMENTS,
  type LinuxUnixSocketAdapterOptions,
  type MacOsXpcAdapterOptions,
  type WindowsNamedPipeAdapterOptions,
} from './platform-adapters.js';

export {
  describePlatformIsolationBoundaries,
  getPlatformIsolationBoundary,
  type BoundaryComponent,
  type BoundaryComponentStatus,
  type PlatformBoundaryKey,
  type PlatformIsolationBoundary,
} from './platform-boundaries.js';

export {
  startIsolatedBrokerHost,
  type IsolatedBrokerHostHandle,
  type IsolatedBrokerHostOptions,
  type ResolveVerifiedHumanBindingInput,
  type ResolveVerifiedHumanSessionInput,
  type TrustedInProcessSessionVerifier,
  type VerifiedHumanBindingResolution,
  type VerifiedHumanSessionResolution,
} from './broker-host.js';

export {
  createRestrictedGitHubAuthClient,
  type RestrictedGitHubAuthClientOptions,
} from './restricted-client.js';

export {
  createDesktopGitHubBotServiceAdapter,
  type DesktopGitHubBotCallContext,
  type DesktopGitHubBotServiceAdapterOptions,
  type DesktopIsolatedGitHubBotService,
} from './bot-desktop-client.js';

export {
  startIsolatedGitHubBotHost,
  type HighRiskBotOperation,
  type HighRiskVerificationContext,
  type IsolatedGitHubBotHostHandle,
  type IsolatedGitHubBotHostOptions,
  type TrustedBotPeerSession,
} from './bot-host.js';

export {
  formatBrokerStagedPemFileName,
  isValidGitHubRepoName,
  MAX_BOT_IPC_FRAME_BYTES,
  parseBotBrokerIpcRequest,
  parseBotBrokerIpcResponse,
  sanitizeGitHubAppInstallGuidance,
  sanitizeGitHubBotBindingRef,
  sanitizeGitHubBotOperationResult,
  sanitizeGitHubBotStatus,
  serializeBotBrokerIpcMessage,
  type BotBrokerIpcErrorCode,
  type BotBrokerIpcRequest,
  type BotBrokerIpcResponse,
  type GitHubBotImportRequestPayload,
  type GitHubBotOperationResult,
  type GitHubBotPemHandoffMode,
  type GitHubBotPemSourceMode,
  type GitHubBotReason,
  type GitHubBotRotateRequestPayload,
  type GitHubBotServiceStatus,
  type GitHubBotState,
  type GitHubBotUnbindRequestPayload,
} from './bot-protocol.js';

export {
  assessSameUidSpoofingRisk,
  createLinuxDesktopSessionAttestor,
  defaultCommandRunner,
  extractLogindSessionIdFromCgroup,
  inspectLinuxProcessSnapshot,
  isTrustedSystemBinaryPath,
  parseLoginctlShowOutput,
  parseProcStat,
  parseProcStatus,
  queryLinuxLogindSession,
  type CommandRunner,
  type LinuxDesktopSessionAttestationResult,
  type LinuxDesktopSessionAttestor,
  type LinuxDesktopSessionAttestorOptions,
  type LinuxDesktopSessionInfo,
  type LinuxProcessSnapshot,
  type ProcFileReader,
  type SameUidSpoofingAssessment,
  type SameUidSpoofingFinding,
  type SameUidSpoofingPolicyInput,
  type SameUidSpoofingRiskLevel,
} from './linux-session-attestation.js';

export {
  createLinuxHumanVerificationProvider,
  type HumanVerificationTier,
  type LinuxHumanVerificationBackend,
  type LinuxHumanVerificationOptions,
  type LinuxHumanVerificationProvider,
  type LinuxHumanVerificationRequest,
  type LinuxHumanVerificationResult,
} from './linux-human-verification.js';

export {
  createFileProtectedTokenStore,
  loadProtectedMasterKeyFromFile,
  type FileProtectedTokenStoreOptions,
} from './protected-token-store.js';

export {
  createStdinHelperProtectedPromptChannel,
  type StdinHelperProtectedPromptOptions,
} from './protected-prompt.js';

export {
  createControlledGitHubDeviceTransport,
  isAllowedGitHubDeviceFlowRequest,
  type ControlledGitHubDeviceTransportOptions,
  type FetchLike,
} from './github-device-transport.js';

export {
  assertAllowedGitHubChangeRequest,
  createControlledGitHubChangeTransport,
  isAllowedGitHubChangeRequest,
  type ControlledGitHubChangeTransportOptions,
  type GitHubChangeFetchLike,
  type GitHubChangeFetchResponseLike,
} from './github-change-transport.js';

export {
  buildLinuxBrokerHostRuntime,
  createBotIsolationGate,
  createLinuxDaemonProjectionPeerEvaluator,
  evaluateLinuxBrokerHostStartupPrerequisites,
  GENERIC_INTERPRETER_BASENAMES,
  isGenericInterpreterPath,
  LinuxBrokerStartupError,
  parseLinuxBrokerHostCliArgs,
  runLinuxBrokerPreflightCheck,
  startStandaloneLinuxBrokerService,
  verifyLinuxTrustedPathChain,
  type BotGateLiveRecheckRequest,
  type BotGateLiveRecheckResult,
  type BotHostDependencies,
  type BotHostDependenciesFactory,
  type BotHostFactoryContext,
  type BotIsolationGate,
  type BotIsolationGateOptions,
  type BotOperationGateDecision,
  type BotOperationGateRequest,
  type ChangeHostFactory,
  type ChangeHostFactoryContext,
  type LinuxBrokerHostCliConfig,
  type LinuxBrokerHostReadinessSummary,
  type LinuxBrokerHostRuntimeOverrides,
  type LinuxBrokerPreflightCheckItem,
  type LinuxBrokerPreflightDeps,
  type LinuxBrokerPreflightReport,
  type LinuxBrokerSecurityCheckDeps,
  type LinuxBrokerStartupPrerequisiteDeps,
  type LinuxBrokerStartupPrerequisiteResult,
  type LinuxBrokerStartupRejectReason,
  type LinuxDaemonProjectionPeerEvaluator,
  type PreflightPathStat,
  type StandaloneLinuxBrokerServiceHandle,
  type StandaloneLinuxBrokerServiceOptions,
  type StandaloneLinuxBrokerServiceReadiness,
  type StandaloneSubHostHandle,
  type StandaloneSubHostReadiness,
} from './linux-deploy-runtime.js';

export {
  createProtectedProjectReviewerStore,
  normalizeExactRepository,
  normalizeProjectId,
  ProtectedReviewerStoreError,
  type PinnedReviewerBindingIdentity,
  type ProtectedProjectReviewerKey,
  type ProtectedProjectReviewerState,
  type ProtectedProjectReviewerStore,
  type ProtectedProjectReviewerStoreOptions,
  type ProtectedReviewerStoreErrorCode,
  type SetProjectReviewerInput,
  type TrustedReviewerAppsServiceSeam,
  type VerifiedProjectReviewerResolution,
} from './protected-reviewer-store.js';

export {
  runBrokerHostEntry,
  type BrokerHostEntryDeps,
  type BrokerHostEntryRunResult,
} from './broker-host-entry.js';
