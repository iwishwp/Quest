export { createDeviceFlowManager } from './device-flow.js';
export type { DeviceFlowManager, DeviceFlowManagerConfig } from './device-flow.js';

export {
  assertIsolationVerified,
  createDefaultDisabledIsolationGuard,
  createPlatformIsolationGuard,
  redactSensitiveText,
} from './isolation.js';

export { createGitHubUserCredentialService } from './service.js';
export type {
  GitHubUserCredentialService,
  GitHubUserCredentialServiceConfig,
} from './service.js';

export { createInMemoryProtectedTokenStore, toPublicBindingRef } from './store.js';

export {
  createFetchGitHubHttpTransport,
  createGitHubUserTransportClient,
  GITHUB_ACCESS_TOKEN_URL,
  GITHUB_API_ORIGIN,
  GITHUB_API_VERSION,
  GITHUB_DEVICE_CODE_URL,
  GITHUB_DEVICE_GRANT_TYPE,
  GITHUB_WEB_ORIGIN,
  validateGitHubRepositoryName,
  validateVerificationUri,
} from './transport.js';
export type {
  DeviceCodeGrantResponse,
  DeviceTokenPollResponse,
  GitHubUserTransportClient,
} from './transport.js';

export { GitHubUserCredentialError } from './types.js';
export type {
  AuditSink,
  Binding,
  BindingStatus,
  CancelDeviceFlowRequest,
  ChangeBroker,
  ChangeFacts,
  ChangeProviderRequest,
  ChangeProviderScope,
  ChangeProviderTransport,
  ChangeProviderVersion,
  ChangeRef,
  Clock,
  DeviceFlowPromptPayload,
  DeviceFlowPromptUpdate,
  DeviceFlowState,
  DeviceFlowStatusView,
  ExpectedGitHubAccount,
  GitHubHttpRequest,
  GitHubHttpResponse,
  GitHubHttpTransport,
  GitHubMergeMethod,
  GitHubRepositoryAccess,
  GitHubUserApprovalGrant,
  GitHubUserAuditEvent,
  GitHubUserBindingRef,
  GitHubUserIdentity,
  IsolationMechanism,
  PlatformIsolationGuard,
  PlatformIsolationReport,
  PollDeviceFlowRequest,
  ProtectedPromptChannel,
  ProtectedTokenStore,
  ScopedApprovalRequest,
  ScopedReadRequest,
  StartDeviceFlowRequest,
  StoredGitHubUserTokenRecord,
  SupportedPlatform,
  TrustedHumanSession,
  TrustedSessionVerifier,
  UnbindRequest,
  UnbindResult,
} from './types.js';
