export interface DesktopSystemAuthStatus {
  platform: string;
  encryptionAvailable: boolean;
  providerLabel: string;
  detail: string;
}

export type GitHubAuthState = 'unavailable' | 'locked' | 'ready';

export type GitHubAuthReason =
  | 'unsupported'
  | 'service_missing'
  | 'isolation_unverified'
  | 'human_verification_required'
  | 'unreachable'
  | 'ok';

export interface GitHubAuthStatus {
  platform: string;
  state: GitHubAuthState;
  reason: GitHubAuthReason;
  account?: string;
  repositories: string[];
  authorizationPending?: boolean;
  interactiveHumanVerificationAvailable?: boolean;
}

export type GitHubAuthAction = 'connect' | 'reauthenticate' | 'cancel';

export type GitHubAuthRequestStatus = 'opened' | 'cancelled' | 'unavailable' | 'failed';

export interface GitHubAuthRequestResult {
  status: GitHubAuthRequestStatus;
}

export type GitHubBotRole = 'executor' | 'reviewer';

export interface GitHubBotCommitIdentity {
  name: string;
  email: string;
  botId: number;
  botNodeId: string;
  botLogin: string;
}

export interface GitHubBotRepositoryRef {
  id: number;
  nodeId: string;
  fullName: string;
}

export interface GitHubBotBindingRef {
  bindingId: string;
  version: number;
  profileId: string;
  role: GitHubBotRole;
  status: 'active' | 'disabled' | 'unbound';
  appId: number;
  appNodeId: string;
  clientId: string;
  appSlug: string;
  appName: string;
  ownerLogin: string;
  ownerNodeId: string;
  installationId: number;
  installationAccountLogin: string;
  installationAccountNodeId: string;
  repositorySelection: 'selected' | 'all';
  repositories: GitHubBotRepositoryRef[];
  permissions: Record<string, 'read' | 'write' | 'admin'>;
  publicKeyFingerprint: string;
  commitIdentity: GitHubBotCommitIdentity;
  createdAt: string;
  updatedAt: string;
  rotatedAt?: string;
  originalFileReminder: string;
}

export interface GitHubAppInstallGuidance {
  appId: number;
  appNodeId: string;
  clientId: string;
  appSlug: string;
  appName: string;
  ownerLogin: string;
  installUrl: string;
  expectedRepositories: string[];
  reason: 'not_installed' | 'installation_not_found' | 'target_owner_not_installed';
  summary: string;
  steps: string[];
}

export interface GitHubBotStatus {
  platform: string;
  state: GitHubAuthState;
  reason: GitHubAuthReason;
  bindings: GitHubBotBindingRef[];
  interactiveHumanVerificationAvailable?: boolean;
  pemHandoffMode?: 'broker_staged_app_id' | 'host_file_picker';
}

export interface GitHubBotHumanVerificationResult {
  status: 'verified' | 'cancelled' | 'locked' | 'unavailable' | 'failed';
  code?: string;
  message?: string;
}

export interface GitHubBotImportRequest {
  profileId: string;
  role: GitHubBotRole;
  appId?: number;
  clientId?: string;
  installationId?: number;
  repositories: string[];
  userConfirmedReplace?: boolean;
}

export interface GitHubBotRotateRequest {
  bindingId: string;
  profileId: string;
  installationId?: number;
  repositories?: string[];
  userConfirmedReplace: boolean;
}

export interface GitHubBotUnbindRequest {
  bindingId: string;
  profileId: string;
}

export type GitHubBotOperationResult =
  | {
    status: 'bound';
    binding: GitHubBotBindingRef;
    replacedBindingId?: string;
    previousPublicKeyFingerprint?: string;
  }
  | {
    status: 'not_installed';
    guidance: GitHubAppInstallGuidance;
  }
  | {
    status: 'rotated';
    binding: GitHubBotBindingRef;
    previousPublicKeyFingerprint: string;
    gitHubRevocationPrompt: string;
  }
  | {
    status: 'unbound';
    binding: GitHubBotBindingRef;
    gitHubRevocationPrompt: string;
  }
  | {
    status: 'cancelled' | 'unavailable' | 'locked' | 'rejected' | 'failed';
    code?: string;
    message?: string;
  };

export interface ChangeDecisionServiceStatus {
  platform: string;
  state: 'unavailable' | 'locked' | 'ready';
  reason:
    | 'ok'
    | 'unsupported_platform'
    | 'service_missing'
    | 'isolation_unverified'
    | 'human_verification_required'
    | 'unreachable';
}

export interface DesktopChangeApprovalRequest {
  changeId: string;
  expectedRevision: number;
  requestedAction: 'approve_only' | 'approve_and_merge' | 'authorize';
}

export type DesktopChangeApprovalResult =
  | {
    status: 'approved';
    action: 'approve_only' | 'approve_and_merge';
    change: Record<string, unknown>;
  }
  | {
    status: 'cancelled' | 'unavailable' | 'locked' | 'drifted' | 'rejected' | 'uncertain' | 'failed';
    code?: string;
    pendingRevision?: number;
    message: string;
  };

export interface DesktopRetryPendingRevocationRequest {
  changeId: string;
  expectedRevision: number;
}

export interface DesktopRetryPendingRevocationResult {
  status: 'revoked' | 'already_resolved' | 'uncertain' | 'locked' | 'cancelled' | 'unavailable' | 'rejected' | 'failed';
  code?: string;
  pendingRevision?: number;
  message: string;
}

export interface DesktopTrackChangeRequest {
  taskId: string;
  url: string;
  executorProfileId: string;
  clientMsgId: string;
  changeReviewer?: boolean;
}

export type DesktopTrackChangeResult =
  | {
    status: 'tracked';
    change: Record<string, unknown>;
    reviewerProfileId: string;
  }
  | {
    status: 'cancelled' | 'unavailable' | 'locked' | 'drifted' | 'rejected' | 'failed';
    code?: string;
    message: string;
  };

export interface QuestDesktopBridge {
  readonly isDesktop?: true;
  readonly platform?: string;
  selectDirectory?: (options?: { title?: string; defaultPath?: string }) => Promise<string | null>;
  getSystemAuthStatus?: () => Promise<DesktopSystemAuthStatus>;
  getGitHubAuthStatus?: () => Promise<GitHubAuthStatus>;
  requestGitHubAuthorization?: (action: GitHubAuthAction) => Promise<GitHubAuthRequestResult>;
  getGitHubBotStatus?: () => Promise<GitHubBotStatus>;
  verifyGitHubBotHuman?: () => Promise<GitHubBotHumanVerificationResult>;
  importGitHubBotBinding?: (request: GitHubBotImportRequest) => Promise<GitHubBotOperationResult>;
  rotateGitHubBotKey?: (request: GitHubBotRotateRequest) => Promise<GitHubBotOperationResult>;
  unbindGitHubBotBinding?: (request: GitHubBotUnbindRequest) => Promise<GitHubBotOperationResult>;
  getChangeDecisionStatus?: () => Promise<ChangeDecisionServiceStatus>;
  confirmAndApproveChange?: (request: DesktopChangeApprovalRequest) => Promise<DesktopChangeApprovalResult>;
  retryPendingChangeRevocation?: (
    request: DesktopRetryPendingRevocationRequest,
  ) => Promise<DesktopRetryPendingRevocationResult>;
  prepareAndTrackChange?: (
    request: DesktopTrackChangeRequest,
  ) => Promise<DesktopTrackChangeResult>;
  onSessionRotationState?: (
    listener: (payload: { readonly state: 'started' | 'failed'; readonly rotationId: string }) => void,
  ) => () => void;
  onSessionRotated?: (listener: (payload: { readonly token: string; readonly rotationId?: string }) => void) => () => void;
}

declare global {
  interface Window {
    questDesktop?: QuestDesktopBridge;
  }
}

export function hasDesktopDirectoryPicker(): boolean {
  return typeof window !== 'undefined' && typeof window.questDesktop?.selectDirectory === 'function';
}

export async function pickDesktopDirectory(options?: {
  title?: string;
  defaultPath?: string;
}): Promise<string | null> {
  if (!hasDesktopDirectoryPicker()) return null;
  const selected = await window.questDesktop!.selectDirectory!(options);
  return typeof selected === 'string' && selected.trim() ? selected.trim() : null;
}

export async function getDesktopSystemAuthStatus(): Promise<DesktopSystemAuthStatus | null> {
  if (typeof window === 'undefined' || typeof window.questDesktop?.getSystemAuthStatus !== 'function') {
    return null;
  }
  try {
    return await window.questDesktop.getSystemAuthStatus();
  } catch {
    return null;
  }
}
