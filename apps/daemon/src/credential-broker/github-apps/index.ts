export {
  GitHubAppSecurityError,
  type AuditEntry,
  type ChangeFacts,
  type ChangeRef,
  type ExpectedGitHubAppTarget,
  type ExecutorMergeGrant,
  type GitHubAppBindingMetadata,
  type GitHubAppErrorCode,
  type GitHubAppRole,
  type GitHubHttpClient,
  type GitHubHttpRequest,
  type GitHubHttpResponse,
  type GitHubMergeMethod,
  type GitHubOwnerIdentity,
  type GitHubPermissionLevel,
  type GitHubPermissions,
  type GitHubRepositoryBinding,
  type IndependentReviewRequest,
  type IndependentReviewResult,
  type PlatformIsolationContext,
  type PlatformIsolationMechanism,
  type PublicGitHubAppBinding,
  type Request,
  type ReviewerCheckPublishRequest,
  type ReviewerCheckPublishResult,
  type Scope,
  type SupportedPlatform,
  type Transport,
  type TrustedIsolationMechanism,
  type UntrustedIsolationMechanism,
} from './types.js';

export {
  ROLE_PERMISSION_POLICIES,
  assertIsolationBoundary,
  redactSecrets,
  sanitizeErrorMessage,
  validatePermissionsForRole,
  validateRepositoryFullName,
} from './policy.js';

export {
  createTrustedPemImportFromBytes,
  createTrustedPemImportFromHostSelectedFile,
  createTrustedPemImportFromProtectedFile,
  isTrustedPemSource,
  type ProtectedPemImportFileOptions,
  type TrustedPemSource,
  type TrustedPemSourceKind,
} from './pem-import.js';

export {
  GitHubAppBindingStore,
  type GitHubAppBindingPersistence,
  type PersistedGitHubAppBindingRecord,
  type RotateKeyParams,
  type RotateKeyResult,
  type SaveBindingParams,
  type SaveBindingResult,
  type VerifiedAppSnapshot,
} from './store.js';

export {
  createProtectedGitHubAppBindingPersistence,
  createProtectedGitHubAppBindingStore,
  createProtectedGitHubAppsCredentialService,
  loadGitHubAppsMasterKeyFromFile,
  type ProtectedGitHubAppBindingPersistenceOptions,
  type ProtectedGitHubAppBindingStoreOptions,
  type ProtectedGitHubAppsCredentialServiceOptions,
} from './protected-store.js';

export {
  assertAllowedGitHubAppsApiRequest,
  createRestrictedGitHubHttpClient,
  type GitHubAppsFetchLike,
  type GitHubAppsFetchResponseLike,
  type RestrictedGitHubHttpClientOptions,
} from './restricted-http.js';

export {
  GitHubAppsCredentialService,
  INDEPENDENT_REVIEW_CHECK_NAME,
  type GitHubAppsCredentialServiceOptions,
  type ImportAndBindRequest,
  type RotateBindingKeyRequest,
} from './service.js';

export {
  buildGitHubAppRegistrationGuide,
  deriveGitHubBotCommitIdentity,
  GitHubBotSetupService,
  toGitHubBotBindingRef,
  type ExistingAppImportInput,
  type ExistingAppImportOutcome,
  type GitHubAppInstallGuidance,
  type GitHubAppRegistrationGuide,
  type GitHubBotBindingRef,
  type GitHubBotCommitIdentity,
  type GitHubBotRepositoryRef,
  type RotateBotKeyInput,
  type RotateBotKeyOutcome,
  type UnbindBotOutcome,
} from './bot-setup.js';
