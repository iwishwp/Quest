import { contextBridge, ipcRenderer } from 'electron';

export interface SelectDirectoryOptions {
  title?: string;
  defaultPath?: string;
}

export interface DesktopRuntimeInfo {
  mode: 'stable' | 'dev';
  profile: string;
  platform: string;
}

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

export type GitHubAuthActionStatus = 'opened' | 'cancelled' | 'unavailable' | 'failed';

export interface GitHubAuthActionResult {
  status: GitHubAuthActionStatus;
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
  readonly isDesktop: true;
  readonly platform: string;
  selectDirectory(options?: SelectDirectoryOptions): Promise<string | null>;
  getRuntimeInfo(): Promise<DesktopRuntimeInfo>;
  getSystemAuthStatus(): Promise<DesktopSystemAuthStatus>;
  getGitHubAuthStatus(): Promise<GitHubAuthStatus>;
  requestGitHubAuthorization(action: GitHubAuthAction): Promise<GitHubAuthActionResult>;
  getGitHubBotStatus(): Promise<GitHubBotStatus>;
  verifyGitHubBotHuman(): Promise<GitHubBotHumanVerificationResult>;
  importGitHubBotBinding(request: GitHubBotImportRequest): Promise<GitHubBotOperationResult>;
  rotateGitHubBotKey(request: GitHubBotRotateRequest): Promise<GitHubBotOperationResult>;
  unbindGitHubBotBinding(request: GitHubBotUnbindRequest): Promise<GitHubBotOperationResult>;
  getChangeDecisionStatus(): Promise<ChangeDecisionServiceStatus>;
  confirmAndApproveChange(request: DesktopChangeApprovalRequest): Promise<DesktopChangeApprovalResult>;
  retryPendingChangeRevocation(
    request: DesktopRetryPendingRevocationRequest,
  ): Promise<DesktopRetryPendingRevocationResult>;
  prepareAndTrackChange(
    request: DesktopTrackChangeRequest,
  ): Promise<DesktopTrackChangeResult>;
  onSessionRotationState(
    listener: (payload: { readonly state: 'started' | 'failed'; readonly rotationId: string }) => void,
  ): () => void;
  onSessionRotated(listener: (payload: { readonly token: string; readonly rotationId?: string }) => void): () => void;
}

function isAllowedGitHubAuthAction(action: unknown): action is GitHubAuthAction {
  return action === 'connect' || action === 'reauthenticate' || action === 'cancel';
}

const bridge: QuestDesktopBridge = Object.freeze({
  isDesktop: true,
  platform: process.platform,
  selectDirectory: (options?: SelectDirectoryOptions): Promise<string | null> => {
    const safeOptions: SelectDirectoryOptions = {};
    if (options && typeof options.title === 'string') {
      safeOptions.title = options.title.slice(0, 120);
    }
    if (options && typeof options.defaultPath === 'string') {
      safeOptions.defaultPath = options.defaultPath.slice(0, 1024);
    }
    return ipcRenderer.invoke('quest:select-directory', safeOptions) as Promise<string | null>;
  },
  getRuntimeInfo: (): Promise<DesktopRuntimeInfo> =>
    ipcRenderer.invoke('quest:runtime-info') as Promise<DesktopRuntimeInfo>,
  getSystemAuthStatus: (): Promise<DesktopSystemAuthStatus> =>
    ipcRenderer.invoke('quest:system-auth-status') as Promise<DesktopSystemAuthStatus>,
  getGitHubAuthStatus: (): Promise<GitHubAuthStatus> =>
    ipcRenderer.invoke('quest:github-auth-status') as Promise<GitHubAuthStatus>,
  requestGitHubAuthorization: (action: GitHubAuthAction): Promise<GitHubAuthActionResult> => {
    if (!isAllowedGitHubAuthAction(action)) {
      return Promise.reject(new Error('Invalid authorization action'));
    }
    return ipcRenderer.invoke(
      'quest:github-auth-request',
      action,
    ) as Promise<GitHubAuthActionResult>;
  },
  getGitHubBotStatus: (): Promise<GitHubBotStatus> =>
    ipcRenderer.invoke('quest:github-bot-status') as Promise<GitHubBotStatus>,
  verifyGitHubBotHuman: (): Promise<GitHubBotHumanVerificationResult> =>
    ipcRenderer.invoke('quest:github-bot-verify-human') as Promise<GitHubBotHumanVerificationResult>,
  importGitHubBotBinding: (request: GitHubBotImportRequest): Promise<GitHubBotOperationResult> =>
    ipcRenderer.invoke('quest:github-bot-import-bind', request) as Promise<GitHubBotOperationResult>,
  rotateGitHubBotKey: (request: GitHubBotRotateRequest): Promise<GitHubBotOperationResult> =>
    ipcRenderer.invoke('quest:github-bot-rotate-key', request) as Promise<GitHubBotOperationResult>,
  unbindGitHubBotBinding: (request: GitHubBotUnbindRequest): Promise<GitHubBotOperationResult> =>
    ipcRenderer.invoke('quest:github-bot-unbind', request) as Promise<GitHubBotOperationResult>,
  getChangeDecisionStatus: (): Promise<ChangeDecisionServiceStatus> =>
    ipcRenderer.invoke('quest:change-decision-status') as Promise<ChangeDecisionServiceStatus>,
  confirmAndApproveChange: (
    request: DesktopChangeApprovalRequest,
  ): Promise<DesktopChangeApprovalResult> =>
    ipcRenderer.invoke('quest:change-confirm-approve', request) as Promise<DesktopChangeApprovalResult>,
  retryPendingChangeRevocation: (
    request: DesktopRetryPendingRevocationRequest,
  ): Promise<DesktopRetryPendingRevocationResult> =>
    ipcRenderer.invoke('quest:change-retry-pending-revoke', request) as Promise<DesktopRetryPendingRevocationResult>,
  prepareAndTrackChange: (
    request: DesktopTrackChangeRequest,
  ): Promise<DesktopTrackChangeResult> =>
    ipcRenderer.invoke('quest:change-prepare-and-track', request) as Promise<DesktopTrackChangeResult>,
  onSessionRotationState: (
    listener: (payload: { readonly state: 'started' | 'failed'; readonly rotationId: string }) => void,
  ): (() => void) => {
    if (typeof listener !== 'function') {
      return () => {};
    }
    const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
      if (
        raw
        && typeof raw === 'object'
        && !Array.isArray(raw)
        && ((raw as { state?: unknown }).state === 'started' || (raw as { state?: unknown }).state === 'failed')
        && typeof (raw as { rotationId?: unknown }).rotationId === 'string'
        && (raw as { rotationId: string }).rotationId.trim().length > 0
        && (raw as { rotationId: string }).rotationId.length <= 128
      ) {
        listener({
          state: (raw as { state: 'started' | 'failed' }).state,
          rotationId: (raw as { rotationId: string }).rotationId.trim(),
        });
      }
    };
    ipcRenderer.on('quest:session-rotation-state', handler);
    return () => {
      ipcRenderer.removeListener('quest:session-rotation-state', handler);
    };
  },
  onSessionRotated: (listener: (payload: { readonly token: string; readonly rotationId?: string }) => void): (() => void) => {
    if (typeof listener !== 'function') {
      return () => {};
    }
    const handler = (_event: Electron.IpcRendererEvent, raw: unknown) => {
      if (
        raw
        && typeof raw === 'object'
        && !Array.isArray(raw)
        && typeof (raw as { token?: unknown }).token === 'string'
        && (raw as { token: string }).token.startsWith('qhs_')
      ) {
        const rotationId =
          typeof (raw as { rotationId?: unknown }).rotationId === 'string'
          && (raw as { rotationId: string }).rotationId.trim().length > 0
            ? (raw as { rotationId: string }).rotationId.trim()
            : undefined;
        listener({
          token: (raw as { token: string }).token,
          ...(rotationId ? { rotationId } : {}),
        });
      }
    };
    ipcRenderer.on('quest:session-rotated', handler);
    return () => {
      ipcRenderer.removeListener('quest:session-rotated', handler);
    };
  },
});

contextBridge.exposeInMainWorld('questDesktop', bridge);
