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
