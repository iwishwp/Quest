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
  startIsolatedBrokerHost,
  type IsolatedBrokerHostHandle,
  type IsolatedBrokerHostOptions,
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
  type GitHubBotReason,
  type GitHubBotRotateRequestPayload,
  type GitHubBotServiceStatus,
  type GitHubBotState,
  type GitHubBotUnbindRequestPayload,
} from './bot-protocol.js';
