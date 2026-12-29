export type {
  BrokerIpcMethod,
  BrokerIpcRequest,
  BrokerIpcResponse,
  GitHubAuthReason,
  GitHubAuthState,
  GitHubAuthStatus,
  GitHubAuthorizationAction,
  GitHubAuthorizationRequestResult,
  GitHubAuthorizationResultStatus,
  KernelPeerCredentials,
  PeerIsolationDecision,
  PlatformHostAdapter,
  PlatformHostBoundaryStatus,
  RestrictedGitHubAuthClient,
} from './types.js';

export {
  isValidAuthorizationAction,
  MAX_IPC_FRAME_BYTES,
  parseBrokerIpcRequest,
  parseBrokerIpcResponse,
  sanitizeAuthorizationResult,
  sanitizeGitHubAuthStatus,
  serializeBrokerIpcMessage,
} from './protocol.js';

export {
  cleanupCachedLinuxPeerCredHelper,
  ensureLinuxPeerCredHelperBinary,
  evaluateLinuxPeerIsolation,
  LINUX_DEPLOYMENT_REQUIREMENTS,
  resolveLinuxPeerCredHelperSourcePath,
  sendLinuxPeerCredRequest,
  startLinuxPeerCredServer,
  type LinuxPeerCredClientResult,
  type LinuxPeerCredServerHandle,
  type LinuxPeerIsolationPolicyInput,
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
