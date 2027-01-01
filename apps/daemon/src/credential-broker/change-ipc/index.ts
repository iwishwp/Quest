export {
  createBrokerTrustedHumanDecisionAuthority,
  type BrokerTrustedHumanDecisionAuthority,
  type BrokerTrustedHumanDecisionAuthorityOptions,
  type DecisionAuthorityStateChangeEvent,
  type DecisionRevocationFilter,
  type LiveDecisionTargetFacts,
  type RegisterTrustedHumanDecisionInput,
  type RegisterTrustedHumanDecisionResult,
  type VerifiedOsHumanSessionContext,
} from './decision-authority.js';
export {
  createIsolatedChangeDecisionClient,
  type IsolatedChangeDecisionClient,
  type IsolatedChangeDecisionClientConfig,
  type RecordHumanDecisionClientResult,
  type RevokeHumanDecisionClientResult,
} from './decision-client.js';
export {
  startIsolatedChangeDecisionHost,
  type IsolatedChangeDecisionHostHandle,
  type IsolatedChangeDecisionHostOptions,
} from './decision-host.js';
export {
  DEFAULT_DECISION_TTL_MS,
  MAX_DECISION_IPC_FRAME_BYTES,
  MAX_DECISION_TTL_MS,
  MIN_DECISION_TTL_MS,
  parseChangeDecisionIpcRequest,
  parseChangeDecisionIpcResponse,
  sanitizeChangeDecisionStatus,
  serializeChangeDecisionIpcMessage,
  type ChangeDecisionExpectedSnapshot,
  type ChangeDecisionIpcErrorCode,
  type ChangeDecisionIpcRequest,
  type ChangeDecisionIpcResponse,
  type ChangeDecisionServiceStatus,
  type RecordHumanDecisionPayload,
  type RecordedHumanDecisionReceipt,
  type RevokeHumanDecisionPayload,
} from './decision-protocol.js';
export {
  createIsolatedChangeAccess,
  createIsolatedChangeClient,
  type IsolatedChangeClient,
  type IsolatedChangeClientConfig,
  type IsolatedChangeClientReadiness,
} from './client.js';
export {
  createChangeIpcCallerVerifier,
  startIsolatedChangeIpcHost,
  type IsolatedChangeIpcHostHandle,
  type IsolatedChangeIpcHostOptions,
} from './host.js';
export {
  createLinuxChangeHostFactory,
  type CreateLinuxChangeHostFactoryDeps,
  type LinuxChangeHostFactory,
  type LinuxChangeHostFactoryContext,
  type LinuxChangeHostHandle,
} from './linux-assembly.js';
export {
  createBrokerTrustedChangeState,
  type BindOpaqueHumanSessionInput,
  type BrokerTrustedChangeState,
  type BrokerTrustedChangeStateOptions,
  type OpaqueHumanSessionRecord,
  type TrustedOsDesktopSubject,
  type TrustedProjectPolicyInput,
  type TrustedProjectPolicyRecord,
  type TrustedStateMutationResult,
  type TrustedTaskPinInput,
  type TrustedTaskPinRecord,
} from './trusted-state.js';
export {
  evaluateChangeIpcHostPrerequisites,
  isTrustedHumanDecisionRecordValidForOperation,
  snapshotTrustedHumanDecisionRecord,
  type ChangeIpcPrerequisiteCode,
  type ChangeIpcPrerequisiteGap,
  type ChangeIpcReadinessReport,
  type EvaluateChangeIpcHostPrerequisitesInput,
  type TrustedHumanDecisionAuthority,
  type TrustedHumanDecisionKind,
  type TrustedHumanDecisionQuery,
  type TrustedHumanDecisionRecord,
  type TrustedHumanDecisionSource,
  type ValidateTrustedHumanDecisionExpected,
} from './prerequisites.js';
export {
  MAX_CHANGE_IPC_FRAME_BYTES,
  parseChangeIpcRequest,
  parseChangeIpcResponse,
  sanitizeChangeFacts,
  sanitizeChangeIpcStatus,
  serializeChangeIpcMessage,
  type ChangeIpcAction,
  type ChangeIpcErrorCode,
  type ChangeIpcExpectedFactsPayload,
  type ChangeIpcRequest,
  type ChangeIpcResponse,
  type ChangeIpcScopePayload,
  type ChangeIpcServiceStatus,
} from './protocol.js';
