import { isSupportedDesktopPlatform, type GitHubAuthReason, type GitHubAuthState, type SessionVerificationResult } from './github-auth-coordinator.js';

export type GitHubBotRole = 'executor' | 'reviewer';
export type GitHubBotState = GitHubAuthState;
export type GitHubBotReason = GitHubAuthReason;
export type GitHubBotPemHandoffMode = 'broker_staged_app_id' | 'host_file_picker';
export type GitHubBotPemSourceMode = 'broker_staged' | 'host_selected_path';

export interface GitHubBotExpectedExistingBinding {
  readonly bindingId: string;
  readonly version: number;
}

export interface StagedPemHandoffConfirmRequest {
  readonly operation: 'import_bind' | 'replace_bind' | 'rotate_key';
  readonly profileId: string;
  readonly appId: number;
  readonly appSlug?: string;
  readonly bindingId?: string;
  readonly existingBinding?: {
    readonly bindingId: string;
    readonly version: number;
    readonly appId: number;
    readonly appSlug: string;
  };
  readonly repositories: readonly string[];
  readonly expectedStagedFileName: string;
  readonly title: string;
  readonly message: string;
  readonly detail: string;
}

export interface GitHubBotCommitIdentity {
  readonly name: string;
  readonly email: string;
  readonly botId: number;
  readonly botNodeId: string;
  readonly botLogin: string;
}

export interface GitHubBotRepositoryRef {
  readonly id: number;
  readonly nodeId: string;
  readonly fullName: string;
}

export interface GitHubBotBindingRef {
  readonly bindingId: string;
  readonly version: number;
  readonly profileId: string;
  readonly role: GitHubBotRole;
  readonly status: 'active' | 'disabled' | 'unbound';
  readonly appId: number;
  readonly appNodeId: string;
  readonly clientId: string;
  readonly appSlug: string;
  readonly appName: string;
  readonly ownerLogin: string;
  readonly ownerNodeId: string;
  readonly installationId: number;
  readonly installationAccountLogin: string;
  readonly installationAccountNodeId: string;
  readonly repositorySelection: 'selected' | 'all';
  readonly repositories: readonly GitHubBotRepositoryRef[];
  readonly permissions: Readonly<Record<string, 'read' | 'write' | 'admin'>>;
  readonly publicKeyFingerprint: string;
  readonly commitIdentity: GitHubBotCommitIdentity;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly rotatedAt?: string;
  readonly originalFileReminder: string;
}

export interface GitHubAppInstallGuidance {
  readonly appId: number;
  readonly appNodeId: string;
  readonly clientId: string;
  readonly appSlug: string;
  readonly appName: string;
  readonly ownerLogin: string;
  readonly installUrl: string;
  readonly expectedRepositories: readonly string[];
  readonly reason: 'not_installed' | 'installation_not_found' | 'target_owner_not_installed';
  readonly summary: string;
  readonly steps: readonly string[];
}

export interface GitHubBotStatus {
  readonly platform: string;
  readonly state: GitHubBotState;
  readonly reason: GitHubBotReason;
  readonly bindings: readonly GitHubBotBindingRef[];
  readonly interactiveHumanVerificationAvailable?: boolean;
  readonly pemHandoffMode?: GitHubBotPemHandoffMode;
}

export interface GitHubBotHumanVerificationResult {
  readonly status: 'verified' | 'cancelled' | 'locked' | 'unavailable' | 'failed';
  readonly code?: string;
  readonly message?: string;
}

export interface GitHubBotImportInput {
  readonly profileId: string;
  readonly role: GitHubBotRole;
  readonly appId?: number;
  readonly clientId?: string;
  readonly installationId?: number;
  readonly repositories: readonly string[];
  readonly userConfirmedReplace?: boolean;
}

export interface GitHubBotRotateInput {
  readonly bindingId: string;
  readonly profileId: string;
  readonly installationId?: number;
  readonly repositories?: readonly string[];
  readonly userConfirmedReplace: boolean;
}

export interface GitHubBotUnbindInput {
  readonly bindingId: string;
  readonly profileId: string;
}

export type GitHubBotOperationResult =
  | {
    readonly status: 'bound';
    readonly binding: GitHubBotBindingRef;
    readonly replacedBindingId?: string;
    readonly previousPublicKeyFingerprint?: string;
  }
  | {
    readonly status: 'not_installed';
    readonly guidance: GitHubAppInstallGuidance;
  }
  | {
    readonly status: 'rotated';
    readonly binding: GitHubBotBindingRef;
    readonly previousPublicKeyFingerprint: string;
    readonly gitHubRevocationPrompt: string;
  }
  | {
    readonly status: 'unbound';
    readonly binding: GitHubBotBindingRef;
    readonly gitHubRevocationPrompt: string;
  }
  | {
    readonly status: 'cancelled' | 'unavailable' | 'locked' | 'rejected' | 'failed';
    readonly code?: string;
    readonly message?: string;
  };

export interface IsolatedGitHubBotService {
  getStatus(context: { readonly platform: string; readonly signal?: AbortSignal }): Promise<unknown>;
  verifyHuman?(context: { readonly platform: string; readonly signal?: AbortSignal }): Promise<unknown>;
  importAndBind(
    payload: GitHubBotImportInput & {
      readonly expectedExistingBinding?: GitHubBotExpectedExistingBinding | null;
      readonly pemSourceMode?: GitHubBotPemSourceMode;
      readonly hostSelectedPemPath?: string;
    },
    context: { readonly platform: string; readonly signal?: AbortSignal },
  ): Promise<unknown>;
  rotateKey(
    payload: GitHubBotRotateInput & {
      readonly expectedBindingVersion?: number;
      readonly pemSourceMode?: GitHubBotPemSourceMode;
      readonly hostSelectedPemPath?: string;
    },
    context: { readonly platform: string; readonly signal?: AbortSignal },
  ): Promise<unknown>;
  unbind(
    payload: GitHubBotUnbindInput,
    context: { readonly platform: string; readonly signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface DesktopGitHubBotCoordinatorOptions {
  readonly platform?: string;
  readonly service?: IsolatedGitHubBotService | null;
  readonly isWindowAlive: () => boolean;
  readonly getActiveSessionId: () => string | undefined;
  readonly verifyActiveSession?: (signal: AbortSignal) => Promise<SessionVerificationResult>;
  readonly selectPemFile: (options: { readonly title: string }) => Promise<string | null>;
  /**
   * Protected Desktop main-process confirmation dialog used in production controlled
   * staging mode (`pemHandoffMode === 'broker_staged_app_id'`).
   * MUST explicitly show App ID, AgentProfile, operation, and required staged filename
   * (`github-app-<appId>.pem`). Missing confirmation handler ALWAYS fails closed
   * (no silent / unprompted import).
   */
  readonly confirmStagedPemHandoff?: (request: StagedPemHandoffConfirmRequest) => Promise<boolean>;
  readonly requestTimeoutMs?: number;
}

const ALLOWED_STATES = new Set<string>(['unavailable', 'locked', 'ready']);
const ALLOWED_REASONS = new Set<string>([
  'unsupported',
  'service_missing',
  'isolation_unverified',
  'human_verification_required',
  'unreachable',
  'ok',
]);
const ALLOWED_ROLES = new Set<string>(['executor', 'reviewer']);
const ALLOWED_PERM_LEVELS = new Set<string>(['read', 'write', 'admin']);
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const GITHUB_BOT_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\[bot\]$/;
const GITHUB_REPO_SEGMENT_RE = /^[A-Za-z0-9._-]{1,100}$/;
const FINGERPRINT_RE = /^sha256:[0-9a-f]{64}$/;
const SAFE_INSTALL_URL_RE = /^https:\/\/github\.com\/apps\/[A-Za-z0-9-]+\/installations\/new$/;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN\b/i,
  /(?:^|[^A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}/i,
  /(?:^|[^A-Za-z0-9])github_pat_[A-Za-z0-9_]{12,}/i,
  /(?:^|[^A-Za-z0-9])(?:qboot|qhs|qag|qat)_[A-Za-z0-9_-]{4,}/i,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasSecretPattern(value: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

function isSafeText(value: unknown, maxLen = 256): value is string {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && value.length <= maxLen
    && !/[\r\n\0]/.test(value)
    && !hasSecretPattern(value)
  );
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isValidGitHubRepo(value: unknown): value is string {
  if (!isSafeText(value, 200) || value.trim() !== value || value.includes(' ')) return false;
  const parts = value.split('/');
  if (parts.length !== 2) return false;
  const [owner, repo] = parts;
  if (!owner || !repo || repo === '.' || repo === '..') return false;
  return GITHUB_LOGIN_RE.test(owner) && GITHUB_REPO_SEGMENT_RE.test(repo);
}

/**
 * Strict whitelist parser for renderer -> main import requests.
 * Explicitly rejects any unexpected keys (such as PEM text, file paths, tokens, or identity spoofing).
 */
export function parseGitHubBotImportInput(raw: unknown): GitHubBotImportInput | null {
  if (!isPlainRecord(raw)) return null;
  const allowedKeys = new Set([
    'profileId',
    'role',
    'appId',
    'clientId',
    'installationId',
    'repositories',
    'userConfirmedReplace',
  ]);
  if (!Object.keys(raw).every((k) => allowedKeys.has(k))) return null;

  if (
    !isSafeText(raw.profileId, 128)
    || !SAFE_ID_RE.test(raw.profileId)
    || typeof raw.role !== 'string'
    || !ALLOWED_ROLES.has(raw.role)
    || !Array.isArray(raw.repositories)
    || raw.repositories.length === 0
    || raw.repositories.length > 50
  ) {
    return null;
  }

  const repositories: string[] = [];
  const seen = new Set<string>();
  for (const repo of raw.repositories) {
    if (!isValidGitHubRepo(repo)) return null;
    if (!seen.has(repo)) {
      seen.add(repo);
      repositories.push(repo);
    }
  }

  let appId: number | undefined;
  if (raw.appId !== undefined) {
    if (!isPositiveInt(raw.appId)) return null;
    appId = raw.appId;
  }

  let clientId: string | undefined;
  if (raw.clientId !== undefined) {
    if (!isSafeText(raw.clientId, 128)) return null;
    clientId = raw.clientId.trim();
  }

  if (appId === undefined && clientId === undefined) {
    return null;
  }

  let installationId: number | undefined;
  if (raw.installationId !== undefined) {
    if (!isPositiveInt(raw.installationId)) return null;
    installationId = raw.installationId;
  }

  let userConfirmedReplace: boolean | undefined;
  if (raw.userConfirmedReplace !== undefined) {
    if (typeof raw.userConfirmedReplace !== 'boolean') return null;
    userConfirmedReplace = raw.userConfirmedReplace;
  }

  return {
    profileId: raw.profileId.trim(),
    role: raw.role as GitHubBotRole,
    ...(appId !== undefined ? { appId } : {}),
    ...(clientId !== undefined ? { clientId } : {}),
    ...(installationId !== undefined ? { installationId } : {}),
    repositories,
    ...(userConfirmedReplace !== undefined ? { userConfirmedReplace } : {}),
  };
}

export function parseGitHubBotRotateInput(raw: unknown): GitHubBotRotateInput | null {
  if (!isPlainRecord(raw)) return null;
  const allowedKeys = new Set([
    'bindingId',
    'profileId',
    'installationId',
    'repositories',
    'userConfirmedReplace',
  ]);
  if (!Object.keys(raw).every((k) => allowedKeys.has(k))) return null;

  if (
    !isSafeText(raw.bindingId, 128)
    || !SAFE_ID_RE.test(raw.bindingId)
    || !isSafeText(raw.profileId, 128)
    || !SAFE_ID_RE.test(raw.profileId)
    || typeof raw.userConfirmedReplace !== 'boolean'
  ) {
    return null;
  }

  let installationId: number | undefined;
  if (raw.installationId !== undefined) {
    if (!isPositiveInt(raw.installationId)) return null;
    installationId = raw.installationId;
  }

  let repositories: string[] | undefined;
  if (raw.repositories !== undefined) {
    if (!Array.isArray(raw.repositories) || raw.repositories.length > 50) return null;
    repositories = [];
    for (const repo of raw.repositories) {
      if (!isValidGitHubRepo(repo)) return null;
      repositories.push(repo);
    }
  }

  return {
    bindingId: raw.bindingId.trim(),
    profileId: raw.profileId.trim(),
    ...(installationId !== undefined ? { installationId } : {}),
    ...(repositories !== undefined ? { repositories } : {}),
    userConfirmedReplace: raw.userConfirmedReplace,
  };
}

export function parseGitHubBotUnbindInput(raw: unknown): GitHubBotUnbindInput | null {
  if (!isPlainRecord(raw)) return null;
  if (!Object.keys(raw).every((k) => k === 'bindingId' || k === 'profileId')) return null;
  if (
    !isSafeText(raw.bindingId, 128)
    || !SAFE_ID_RE.test(raw.bindingId)
    || !isSafeText(raw.profileId, 128)
    || !SAFE_ID_RE.test(raw.profileId)
  ) {
    return null;
  }
  return {
    bindingId: raw.bindingId.trim(),
    profileId: raw.profileId.trim(),
  };
}

function sanitizeBindingRef(raw: unknown): GitHubBotBindingRef | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (
    !isSafeText(raw.bindingId, 128)
    || !SAFE_ID_RE.test(raw.bindingId)
    || !isPositiveInt(raw.version)
    || !isSafeText(raw.profileId, 128)
    || !SAFE_ID_RE.test(raw.profileId)
    || typeof raw.role !== 'string'
    || !ALLOWED_ROLES.has(raw.role)
    || (raw.status !== 'active' && raw.status !== 'disabled' && raw.status !== 'unbound')
    || !isPositiveInt(raw.appId)
    || !isSafeText(raw.appNodeId, 128)
    || !isSafeText(raw.clientId, 128)
    || !isSafeText(raw.appSlug, 100)
    || !isSafeText(raw.appName, 160)
    || !isSafeText(raw.ownerLogin, 64)
    || !GITHUB_LOGIN_RE.test(raw.ownerLogin)
    || !isSafeText(raw.ownerNodeId, 128)
    || !isPositiveInt(raw.installationId)
    || !isSafeText(raw.installationAccountLogin, 64)
    || !GITHUB_LOGIN_RE.test(raw.installationAccountLogin)
    || !isSafeText(raw.installationAccountNodeId, 128)
    || (raw.repositorySelection !== 'selected' && raw.repositorySelection !== 'all')
    || !isSafeText(raw.publicKeyFingerprint, 80)
    || !FINGERPRINT_RE.test(raw.publicKeyFingerprint)
    || !isSafeText(raw.createdAt, 64)
    || !isSafeText(raw.updatedAt, 64)
    || !isSafeText(raw.originalFileReminder, 400)
  ) {
    return undefined;
  }

  if (!Array.isArray(raw.repositories)) return undefined;
  const repositories: GitHubBotRepositoryRef[] = [];
  for (const item of raw.repositories) {
    if (
      !isPlainRecord(item)
      || !isPositiveInt(item.id)
      || !isSafeText(item.nodeId, 128)
      || !isValidGitHubRepo(item.fullName)
    ) {
      return undefined;
    }
    repositories.push({ id: item.id, nodeId: item.nodeId, fullName: item.fullName });
  }

  if (!isPlainRecord(raw.permissions)) return undefined;
  const permissions: Record<string, 'read' | 'write' | 'admin'> = {};
  for (const [k, v] of Object.entries(raw.permissions)) {
    if (!isSafeText(k, 64) || typeof v !== 'string' || !ALLOWED_PERM_LEVELS.has(v)) {
      return undefined;
    }
    permissions[k] = v as 'read' | 'write' | 'admin';
  }

  if (!isPlainRecord(raw.commitIdentity)) return undefined;
  const ci = raw.commitIdentity;
  if (
    !isSafeText(ci.name, 100)
    || !GITHUB_BOT_LOGIN_RE.test(ci.name)
    || !isSafeText(ci.email, 200)
    || !ci.email.endsWith('@users.noreply.github.com')
    || !isPositiveInt(ci.botId)
    || !isSafeText(ci.botNodeId, 128)
    || !isSafeText(ci.botLogin, 100)
    || !GITHUB_BOT_LOGIN_RE.test(ci.botLogin)
  ) {
    return undefined;
  }

  return {
    bindingId: raw.bindingId,
    version: raw.version,
    profileId: raw.profileId,
    role: raw.role as GitHubBotRole,
    status: raw.status,
    appId: raw.appId,
    appNodeId: raw.appNodeId,
    clientId: raw.clientId,
    appSlug: raw.appSlug,
    appName: raw.appName,
    ownerLogin: raw.ownerLogin,
    ownerNodeId: raw.ownerNodeId,
    installationId: raw.installationId,
    installationAccountLogin: raw.installationAccountLogin,
    installationAccountNodeId: raw.installationAccountNodeId,
    repositorySelection: raw.repositorySelection,
    repositories,
    permissions,
    publicKeyFingerprint: raw.publicKeyFingerprint,
    commitIdentity: {
      name: ci.name,
      email: ci.email,
      botId: ci.botId,
      botNodeId: ci.botNodeId,
      botLogin: ci.botLogin,
    },
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    ...(isSafeText(raw.rotatedAt, 64) ? { rotatedAt: raw.rotatedAt } : {}),
    originalFileReminder: raw.originalFileReminder,
  };
}

function sanitizeInstallGuidance(raw: unknown): GitHubAppInstallGuidance | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (
    !isPositiveInt(raw.appId)
    || !isSafeText(raw.appNodeId, 128)
    || !isSafeText(raw.clientId, 128)
    || !isSafeText(raw.appSlug, 100)
    || !isSafeText(raw.appName, 160)
    || !isSafeText(raw.ownerLogin, 64)
    || !GITHUB_LOGIN_RE.test(raw.ownerLogin)
    || !isSafeText(raw.installUrl, 256)
    || !SAFE_INSTALL_URL_RE.test(raw.installUrl)
    || (raw.reason !== 'not_installed' && raw.reason !== 'installation_not_found' && raw.reason !== 'target_owner_not_installed')
    || !isSafeText(raw.summary, 400)
    || !Array.isArray(raw.expectedRepositories)
    || !Array.isArray(raw.steps)
  ) {
    return undefined;
  }

  const expectedRepositories: string[] = [];
  for (const repo of raw.expectedRepositories) {
    if (!isValidGitHubRepo(repo)) return undefined;
    expectedRepositories.push(repo);
  }
  const steps: string[] = [];
  for (const step of raw.steps) {
    if (!isSafeText(step, 400)) return undefined;
    steps.push(step);
  }

  return {
    appId: raw.appId,
    appNodeId: raw.appNodeId,
    clientId: raw.clientId,
    appSlug: raw.appSlug,
    appName: raw.appName,
    ownerLogin: raw.ownerLogin,
    installUrl: raw.installUrl,
    expectedRepositories,
    reason: raw.reason,
    summary: raw.summary,
    steps,
  };
}

export function sanitizeGitHubBotStatus(
  platform: string,
  raw: unknown,
  hasLiveSession: boolean,
): GitHubBotStatus {
  if (!isSupportedDesktopPlatform(platform)) {
    return { platform, state: 'unavailable', reason: 'unsupported', bindings: [] };
  }
  if (!isPlainRecord(raw)) {
    return { platform, state: 'unavailable', reason: 'unreachable', bindings: [] };
  }
  if (raw.platform !== undefined && raw.platform !== platform) {
    return { platform, state: 'unavailable', reason: 'unreachable', bindings: [] };
  }
  if (typeof raw.state !== 'string' || !ALLOWED_STATES.has(raw.state)) {
    return { platform, state: 'unavailable', reason: 'unreachable', bindings: [] };
  }
  if (typeof raw.reason !== 'string' || !ALLOWED_REASONS.has(raw.reason)) {
    return { platform, state: 'unavailable', reason: 'unreachable', bindings: [] };
  }

  if (raw.state === 'unavailable') {
    return {
      platform,
      state: 'unavailable',
      reason: raw.reason === 'ok' ? 'unreachable' : (raw.reason as GitHubBotReason),
      bindings: [],
    };
  }

  if (raw.state === 'locked') {
    const canInteractive =
      hasLiveSession
      && raw.reason === 'human_verification_required'
      && raw.interactiveHumanVerificationAvailable === true;
    return {
      platform,
      state: 'locked',
      reason: 'human_verification_required',
      bindings: [],
      ...(canInteractive ? { interactiveHumanVerificationAvailable: true } : {}),
    };
  }

  if (raw.reason !== 'ok') {
    return { platform, state: 'unavailable', reason: 'unreachable', bindings: [] };
  }
  if (!hasLiveSession) {
    return { platform, state: 'locked', reason: 'human_verification_required', bindings: [] };
  }

  const bindings: GitHubBotBindingRef[] = [];
  if (Array.isArray(raw.bindings)) {
    for (const item of raw.bindings) {
      const sanitized = sanitizeBindingRef(item);
      if (sanitized) {
        bindings.push(sanitized);
      }
    }
  }
  const pemHandoffMode: GitHubBotPemHandoffMode | undefined =
    raw.pemHandoffMode === 'broker_staged_app_id' || raw.pemHandoffMode === 'host_file_picker'
      ? raw.pemHandoffMode
      : undefined;
  return {
    platform,
    state: 'ready',
    reason: 'ok',
    bindings,
    ...(pemHandoffMode ? { pemHandoffMode } : {}),
  };
}

export function sanitizeGitHubBotOperationResult(raw: unknown): GitHubBotOperationResult {
  if (!isPlainRecord(raw) || typeof raw.status !== 'string') {
    return { status: 'failed', message: '凭据服务返回了无效结果' };
  }

  if (raw.status === 'bound') {
    const binding = sanitizeBindingRef(raw.binding);
    if (!binding) return { status: 'failed', message: '绑定结果校验失败' };
    return {
      status: 'bound',
      binding,
      ...(isSafeText(raw.replacedBindingId, 128) ? { replacedBindingId: raw.replacedBindingId } : {}),
      ...(isSafeText(raw.previousPublicKeyFingerprint, 80) && FINGERPRINT_RE.test(raw.previousPublicKeyFingerprint)
        ? { previousPublicKeyFingerprint: raw.previousPublicKeyFingerprint }
        : {}),
    };
  }

  if (raw.status === 'not_installed') {
    const guidance = sanitizeInstallGuidance(raw.guidance);
    if (!guidance) return { status: 'failed', message: '安装引导数据校验失败' };
    return { status: 'not_installed', guidance };
  }

  if (raw.status === 'rotated') {
    const binding = sanitizeBindingRef(raw.binding);
    if (
      !binding
      || !isSafeText(raw.previousPublicKeyFingerprint, 80)
      || !FINGERPRINT_RE.test(raw.previousPublicKeyFingerprint)
      || !isSafeText(raw.gitHubRevocationPrompt, 400)
    ) {
      return { status: 'failed', message: '轮换结果校验失败' };
    }
    return {
      status: 'rotated',
      binding,
      previousPublicKeyFingerprint: raw.previousPublicKeyFingerprint,
      gitHubRevocationPrompt: raw.gitHubRevocationPrompt,
    };
  }

  if (raw.status === 'unbound') {
    const binding = sanitizeBindingRef(raw.binding);
    if (!binding || !isSafeText(raw.gitHubRevocationPrompt, 400)) {
      return { status: 'failed', message: '解绑结果校验失败' };
    }
    return {
      status: 'unbound',
      binding,
      gitHubRevocationPrompt: raw.gitHubRevocationPrompt,
    };
  }

  if (
    raw.status === 'cancelled'
    || raw.status === 'unavailable'
    || raw.status === 'locked'
    || raw.status === 'rejected'
    || raw.status === 'failed'
  ) {
    return {
      status: raw.status,
      ...(isSafeText(raw.code, 64) ? { code: raw.code } : {}),
      ...(isSafeText(raw.message, 300) ? { message: raw.message } : {}),
    };
  }

  return { status: 'failed', message: '操作失败' };
}

export function sanitizeGitHubBotHumanVerificationResult(
  raw: unknown,
): GitHubBotHumanVerificationResult {
  if (!isPlainRecord(raw) || typeof raw.status !== 'string') {
    return { status: 'failed', message: '系统核验返回了无效结果' };
  }
  if (
    raw.status === 'verified'
    || raw.status === 'cancelled'
    || raw.status === 'locked'
    || raw.status === 'unavailable'
    || raw.status === 'failed'
  ) {
    return {
      status: raw.status,
      ...(isSafeText(raw.code, 64) ? { code: raw.code } : {}),
      ...(isSafeText(raw.message, 300) ? { message: raw.message } : {}),
    };
  }
  return { status: 'failed', message: '系统核验失败' };
}

/**
 * Coordinates GitHub Bot (GitHub App) configuration, native PEM file selection,
 * key rotation, and unbinding between the Electron main window and the OS-isolated
 * Bot Broker Service.
 *
 * Security invariants:
 * - Fail-closed by default when no verified isolated service is attached.
 * - Renderer NEVER passes or receives PEM contents or local file paths.
 * - Main process opens OS native file dialog ONLY after verifying window, session,
 *   and isolated service readiness.
 */
export class DesktopGitHubBotCoordinator {
  private readonly platform: string;
  private service: IsolatedGitHubBotService | null;
  private readonly isWindowAlive: () => boolean;
  private readonly getActiveSessionId: () => string | undefined;
  private readonly verifyActiveSession?: (signal: AbortSignal) => Promise<SessionVerificationResult>;
  private readonly selectPemFile: (options: { readonly title: string }) => Promise<string | null>;
  private readonly confirmStagedPemHandoff?: (request: StagedPemHandoffConfirmRequest) => Promise<boolean>;
  private readonly requestTimeoutMs: number;
  private shuttingDown = false;
  private epoch = 0;
  private verifyInFlight = false;

  constructor(options: DesktopGitHubBotCoordinatorOptions) {
    this.platform = options.platform ?? process.platform;
    this.service = options.service ?? null;
    this.isWindowAlive = options.isWindowAlive;
    this.getActiveSessionId = options.getActiveSessionId;
    this.verifyActiveSession = options.verifyActiveSession;
    this.selectPemFile = options.selectPemFile;
    this.confirmStagedPemHandoff = options.confirmStagedPemHandoff;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  }

  setService(service: IsolatedGitHubBotService | null): void {
    if (service === this.service) return;
    this.epoch += 1;
    this.service = service;
  }

  handleWindowDestroyed(): void {
    this.epoch += 1;
  }

  handleMainDocumentReloaded(): void {
    this.epoch += 1;
  }

  handleSessionInvalidated(): void {
    this.epoch += 1;
  }

  shutdown(): void {
    this.shuttingDown = true;
    this.epoch += 1;
  }

  private async verifyLiveSessionId(signal: AbortSignal): Promise<string | null> {
    if (this.shuttingDown || !this.isWindowAlive()) return null;
    if (!this.verifyActiveSession) {
      const id = this.getActiveSessionId();
      return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null;
    }
    try {
      const verified = await this.verifyActiveSession(signal);
      if (verified.valid === true && typeof verified.sessionId === 'string' && verified.sessionId.trim().length > 0) {
        return verified.sessionId.trim();
      }
      return null;
    } catch {
      return null;
    }
  }

  private async hasLiveSession(signal: AbortSignal): Promise<boolean> {
    return (await this.verifyLiveSessionId(signal)) !== null;
  }

  async getGitHubBotStatus(): Promise<GitHubBotStatus> {
    if (!isSupportedDesktopPlatform(this.platform)) {
      return { platform: this.platform, state: 'unavailable', reason: 'unsupported', bindings: [] };
    }
    if (this.shuttingDown || !this.isWindowAlive()) {
      return { platform: this.platform, state: 'unavailable', reason: 'unreachable', bindings: [] };
    }
    if (!this.service) {
      return { platform: this.platform, state: 'unavailable', reason: 'service_missing', bindings: [] };
    }

    const startEpoch = this.epoch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    timer.unref();
    try {
      const liveSession = await this.hasLiveSession(controller.signal);
      if (this.shuttingDown || this.epoch !== startEpoch || !this.isWindowAlive()) {
        return { platform: this.platform, state: 'unavailable', reason: 'unreachable', bindings: [] };
      }
      const raw = await this.service.getStatus({
        platform: this.platform,
        signal: controller.signal,
      });
      if (this.shuttingDown || this.epoch !== startEpoch || !this.isWindowAlive()) {
        return { platform: this.platform, state: 'unavailable', reason: 'unreachable', bindings: [] };
      }
      return sanitizeGitHubBotStatus(this.platform, raw, liveSession);
    } catch {
      return { platform: this.platform, state: 'unavailable', reason: 'unreachable', bindings: [] };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Explicit user-triggered routine system verification for Bot settings.
   * Never invoked automatically on passive status refresh.
   * Re-reads live status after completion to prevent fake success or uncached loops,
   * and discards any late result if the window, service, or human session changed.
   */
  async verifyHuman(): Promise<GitHubBotHumanVerificationResult> {
    if (!isSupportedDesktopPlatform(this.platform)) {
      return { status: 'unavailable', code: 'unsupported', message: '当前平台暂不支持受保护 Bot 凭据托管' };
    }
    if (this.shuttingDown || !this.isWindowAlive()) {
      return { status: 'cancelled', message: '窗口不可用，已取消核验' };
    }
    const service = this.service;
    if (!service || typeof service.verifyHuman !== 'function') {
      return { status: 'unavailable', code: 'service_missing', message: '受保护 GitHub Bot 凭据服务不可用' };
    }
    if (this.verifyInFlight) {
      return { status: 'failed', code: 'VERIFY_IN_PROGRESS', message: '系统级真人核验正在进行中，请完成当前验证' };
    }

    // Acquire single-flight lock and pin context synchronously BEFORE any await.
    this.verifyInFlight = true;
    const startEpoch = this.epoch;
    const verifyHumanFn = service.verifyHuman.bind(service);
    const initialSyncSessionId = this.getActiveSessionId()?.trim() || null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(this.requestTimeoutMs, 35_000));
    timer.unref();

    const isHostContextUnchanged = (): boolean =>
      !this.shuttingDown
      && this.epoch === startEpoch
      && this.isWindowAlive()
      && this.service === service;

    const isSyncSessionPinned = (pinnedSessionId: string): boolean => {
      const currentSyncId = this.getActiveSessionId()?.trim() || null;
      if (initialSyncSessionId !== null) {
        return currentSyncId === pinnedSessionId;
      }
      return currentSyncId === null || currentSyncId === pinnedSessionId;
    };

    const assertPinnedSessionLive = async (
      pinnedSessionId: string,
    ): Promise<GitHubBotHumanVerificationResult | null> => {
      if (!isHostContextUnchanged()) {
        return { status: 'cancelled', message: '窗口或会话状态已变化，已忽略核验结果' };
      }
      if (!isSyncSessionPinned(pinnedSessionId)) {
        return { status: 'locked', code: 'human_verification_required', message: '人类会话已失效或切换，已拒绝放行' };
      }
      const liveId = await this.verifyLiveSessionId(controller.signal);
      if (!isHostContextUnchanged()) {
        return { status: 'cancelled', message: '窗口或会话状态已变化，已忽略核验结果' };
      }
      if (!liveId || liveId !== pinnedSessionId || !isSyncSessionPinned(pinnedSessionId)) {
        return { status: 'locked', code: 'human_verification_required', message: '人类会话已失效或切换，已拒绝放行' };
      }
      return null;
    };

    try {
      const verifiedStartSessionId = await this.verifyLiveSessionId(controller.signal);
      if (!isHostContextUnchanged()) {
        return { status: 'cancelled', message: '窗口或会话状态已变化，已取消核验' };
      }
      const pinnedSessionId = initialSyncSessionId ?? verifiedStartSessionId;
      if (
        !pinnedSessionId
        || !verifiedStartSessionId
        || verifiedStartSessionId !== pinnedSessionId
        || !isSyncSessionPinned(pinnedSessionId)
      ) {
        return { status: 'locked', code: 'human_verification_required', message: '人类会话已失效，已拒绝核验' };
      }

      const precheck = await this.getGitHubBotStatus();
      const afterPrecheckErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterPrecheckErr) {
        return afterPrecheckErr;
      }

      if (precheck.state === 'ready' && precheck.reason === 'ok') {
        return { status: 'verified' };
      }
      if (precheck.state === 'unavailable') {
        return {
          status: 'unavailable',
          code: precheck.reason,
          message: '受保护 GitHub Bot 凭据服务不可用',
        };
      }
      if (
        precheck.state !== 'locked'
        || precheck.reason !== 'human_verification_required'
        || precheck.interactiveHumanVerificationAvailable !== true
      ) {
        return {
          status: 'locked',
          code: 'human_verification_required',
          message: '当前环境不支持交互式系统核验或会话已锁定',
        };
      }

      const rawResult = await verifyHumanFn({
        platform: this.platform,
        signal: controller.signal,
      });
      const afterPromptErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterPromptErr) {
        return afterPromptErr;
      }

      const sanitized = sanitizeGitHubBotHumanVerificationResult(rawResult);
      if (sanitized.status !== 'verified') {
        return sanitized;
      }

      const postStatus = await this.getGitHubBotStatus();
      const afterPostStatusErr = await assertPinnedSessionLive(pinnedSessionId);
      if (afterPostStatusErr) {
        return afterPostStatusErr;
      }

      if (postStatus.state === 'ready' && postStatus.reason === 'ok') {
        return { status: 'verified' };
      }
      if (postStatus.state === 'locked') {
        return {
          status: 'locked',
          code: 'routine_verification_not_cached',
          message: '系统核验已完成但未保持会话有效状态，请检查系统例行核验缓存策略后重试',
        };
      }
      return {
        status: 'unavailable',
        code: postStatus.reason,
        message: '受保护 GitHub Bot 凭据服务不可用',
      };
    } catch {
      return { status: 'failed', message: '系统级真人核验失败，请稍后重试' };
    } finally {
      this.verifyInFlight = false;
      clearTimeout(timer);
    }
  }

  private createPinnedMutationGuard(
    startEpoch: number,
    service: IsolatedGitHubBotService,
    initialSyncSessionId: string | null,
    signal: AbortSignal,
  ): {
    readonly isHostContextUnchanged: () => boolean;
    readonly resolvePinnedSessionId: () => Promise<
      | { readonly ok: true; readonly pinnedSessionId: string }
      | { readonly ok: false; readonly result: GitHubBotOperationResult }
    >;
    readonly assertPinnedSessionLive: (pinnedSessionId: string) => Promise<GitHubBotOperationResult | null>;
  } {
    const isHostContextUnchanged = (): boolean =>
      !this.shuttingDown
      && this.epoch === startEpoch
      && this.isWindowAlive()
      && this.service === service;

    const isSyncSessionPinned = (pinnedSessionId: string): boolean => {
      const currentSyncId = this.getActiveSessionId()?.trim() || null;
      if (initialSyncSessionId !== null) {
        return currentSyncId === pinnedSessionId;
      }
      return currentSyncId === null || currentSyncId === pinnedSessionId;
    };

    const resolvePinnedSessionId = async (): Promise<
      | { readonly ok: true; readonly pinnedSessionId: string }
      | { readonly ok: false; readonly result: GitHubBotOperationResult }
    > => {
      const verifiedStartSessionId = await this.verifyLiveSessionId(signal);
      if (!isHostContextUnchanged()) {
        return {
          ok: false,
          result: { status: 'cancelled', message: '窗口或会话状态已变化，已取消操作（未触碰或删除暂存文件）' },
        };
      }
      const pinnedSessionId = initialSyncSessionId ?? verifiedStartSessionId;
      if (
        !pinnedSessionId
        || !verifiedStartSessionId
        || verifiedStartSessionId !== pinnedSessionId
        || !isSyncSessionPinned(pinnedSessionId)
      ) {
        return {
          ok: false,
          result: {
            status: 'locked',
            code: 'human_verification_required',
            message: '人类会话已失效或切换，已拒绝操作（未触碰或删除暂存文件）',
          },
        };
      }
      return { ok: true, pinnedSessionId };
    };

    const assertPinnedSessionLive = async (
      pinnedSessionId: string,
    ): Promise<GitHubBotOperationResult | null> => {
      if (!isHostContextUnchanged()) {
        return { status: 'cancelled', message: '窗口或会话状态已变化，已取消操作（未触碰或删除暂存文件）' };
      }
      if (!isSyncSessionPinned(pinnedSessionId)) {
        return {
          status: 'locked',
          code: 'human_verification_required',
          message: '人类会话已失效或切换，已拒绝派发（未触碰或删除暂存文件）',
        };
      }
      const liveId = await this.verifyLiveSessionId(signal);
      if (!isHostContextUnchanged()) {
        return { status: 'cancelled', message: '窗口或会话状态已变化，已取消操作（未触碰或删除暂存文件）' };
      }
      if (!liveId || liveId !== pinnedSessionId || !isSyncSessionPinned(pinnedSessionId)) {
        return {
          status: 'locked',
          code: 'human_verification_required',
          message: '人类会话已失效或切换，已拒绝派发（未触碰或删除暂存文件）',
        };
      }
      return null;
    };

    return { isHostContextUnchanged, resolvePinnedSessionId, assertPinnedSessionLive };
  }

  async importAndBind(rawInput: unknown): Promise<GitHubBotOperationResult> {
    const input = parseGitHubBotImportInput(rawInput);
    if (!input) {
      return {
        status: 'rejected',
        code: 'INVALID_REQUEST',
        message: '请求参数无效（禁止由渲染层传入私钥或路径，请提供 App ID/Client ID 与目标仓库）',
      };
    }

    // B1: Pin epoch, service, and sync session identity BEFORE the first await.
    const startEpoch = this.epoch;
    const service = this.service;
    const initialSyncSessionId = this.getActiveSessionId()?.trim() || null;
    if (this.shuttingDown || !this.isWindowAlive()) {
      return { status: 'cancelled', message: '窗口已关闭或正在退出，已取消导入' };
    }
    if (!service) {
      return { status: 'unavailable', code: 'service_missing', message: '受保护 GitHub Bot 凭据服务不可用，已禁用导入绑定' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(this.requestTimeoutMs, 35_000));
    timer.unref();
    const guard = this.createPinnedMutationGuard(startEpoch, service, initialSyncSessionId, controller.signal);

    let dispatched = false;
    try {
      const pinned = await guard.resolvePinnedSessionId();
      if (!pinned.ok) return pinned.result;
      const pinnedSessionId = pinned.pinnedSessionId;

      const precheck = await this.getGitHubBotStatus();
      const afterPrecheckErr = await guard.assertPinnedSessionLive(pinnedSessionId);
      if (afterPrecheckErr) return afterPrecheckErr;

      if (precheck.state === 'unavailable') {
        return {
          status: 'unavailable',
          code: precheck.reason,
          message: '受保护 GitHub Bot 凭据服务不可用，已禁用导入绑定',
        };
      }
      if (precheck.state === 'locked') {
        return {
          status: 'locked',
          code: 'human_verification_required',
          message: '请先完成系统级真人核验后再导入 GitHub App 私钥',
        };
      }

      // B2: Derive actual operation (first import vs replace) strictly from trusted precheck bindings;
      // NEVER rely on renderer's `userConfirmedReplace` boolean alone.
      const existingBinding = precheck.bindings.find(
        (item) => item.profileId === input.profileId && item.status === 'active',
      );
      const isReplace = existingBinding !== undefined;
      const expectedExistingBinding: GitHubBotExpectedExistingBinding | null = existingBinding
        ? { bindingId: existingBinding.bindingId, version: existingBinding.version }
        : null;

      const useBrokerStagedMode = precheck.pemHandoffMode === 'broker_staged_app_id';
      let selectedPemPath: string | null = null;

      if (useBrokerStagedMode) {
        if (input.appId === undefined) {
          return {
            status: 'rejected',
            code: 'IDENTITY_MISMATCH',
            message: '受控暂存导入模式必须填写明确的数字 GitHub App ID，以便核对预置的 github-app-<AppID>.pem',
          };
        }
        if (!this.confirmStagedPemHandoff) {
          return {
            status: 'unavailable',
            code: 'confirmation_unavailable',
            message: '桌面端未配置受保护确认对话框，已拒绝无提示导入',
          };
        }
        const expectedStagedFileName = `github-app-${input.appId}.pem`;
        const roleLabel = input.role === 'executor' ? '公输（执行者）' : '明鉴（独立审查者）';
        const repoListText = input.repositories.join(', ');
        let confirmed: boolean;
        try {
          confirmed = await this.confirmStagedPemHandoff({
            operation: isReplace ? 'replace_bind' : 'import_bind',
            profileId: input.profileId,
            appId: input.appId,
            ...(existingBinding
              ? {
                existingBinding: {
                  bindingId: existingBinding.bindingId,
                  version: existingBinding.version,
                  appId: existingBinding.appId,
                  appSlug: existingBinding.appSlug,
                },
              }
              : {}),
            repositories: [...input.repositories],
            expectedStagedFileName,
            title: isReplace ? '确认覆盖替换 GitHub App 绑定' : '确认受控暂存导入 GitHub App 私钥',
            message: isReplace
              ? `将为智能体 ${input.profileId}（${roleLabel}）覆盖替换既有绑定为 GitHub App #${input.appId}`
              : `将为智能体 ${input.profileId}（${roleLabel}）首次导入并绑定 GitHub App #${input.appId}`,
            detail: [
              isReplace ? '操作：替换已有绑定（将停用并覆盖旧绑定）' : '操作：首次导入并绑定',
              `目标 Profile：${input.profileId}（${roleLabel}）`,
              ...(existingBinding
                ? [`原有绑定：${existingBinding.appSlug}（App ID: ${existingBinding.appId}, v${existingBinding.version}）`]
                : []),
              `新目标 GitHub App ID：${input.appId}`,
              `授权目标仓库：${repoListText}`,
              `需由管理员在独立服务 0700 暂存目录预置 0600 一次性副本：${expectedStagedFileName}`,
              '继续后将触发独立系统级高风险真人核验；原下载 PEM 文件不会被修改，取消不会触碰暂存文件。',
            ].join('\n'),
          });
        } catch {
          return { status: 'failed', message: '无法打开受保护确认对话框' };
        }
        if (!confirmed) {
          return { status: 'cancelled', message: '已取消受控暂存导入（未接触或删除暂存文件）' };
        }
      } else {
        if (isReplace && input.userConfirmedReplace !== true) {
          return {
            status: 'rejected',
            code: 'CONFIRMATION_REQUIRED',
            message: '该 AgentProfile 已存在活跃绑定，需要明确确认后才可替换',
          };
        }
        try {
          selectedPemPath = await this.selectPemFile({
            title: isReplace
              ? `选择新 GitHub App 私钥 (.pem) 以替换 ${existingBinding!.appSlug}`
              : input.role === 'executor'
                ? '选择公输 GitHub App 私钥 (.pem)'
                : '选择明鉴 GitHub App 私钥 (.pem)',
          });
        } catch {
          return { status: 'failed', message: '无法打开系统文件选择器' };
        }
        if (!selectedPemPath) {
          return { status: 'cancelled', message: '已取消选择 PEM 文件' };
        }
      }

      // B1: Re-verify pinned session (both sync & async) right BEFORE dispatching IPC write!
      const beforeDispatchErr = await guard.assertPinnedSessionLive(pinnedSessionId);
      if (beforeDispatchErr) return beforeDispatchErr;

      dispatched = true;
      const rawResult = await service.importAndBind(
        useBrokerStagedMode
          ? {
            ...input,
            userConfirmedReplace: isReplace,
            expectedExistingBinding,
            pemSourceMode: 'broker_staged',
          }
          : {
            ...input,
            userConfirmedReplace: isReplace,
            expectedExistingBinding,
            hostSelectedPemPath: selectedPemPath!,
          },
        { platform: this.platform, signal: controller.signal },
      );

      // B1: If session/window changed AFTER dispatch, report truthfully so user re-checks binding state.
      const afterDispatchErr = await guard.assertPinnedSessionLive(pinnedSessionId);
      if (afterDispatchErr) {
        return {
          status: 'failed',
          code: 'SESSION_CHANGED_AFTER_DISPATCH',
          message: '导入请求已提交至凭据服务，但窗口或会话状态随后发生变化，请重新核对最新绑定状态',
        };
      }
      return sanitizeGitHubBotOperationResult(rawResult);
    } catch {
      return {
        status: 'failed',
        message: dispatched
          ? '导入请求已派发但未确认结果，请重新核对最新绑定状态'
          : '核验或绑定 GitHub App 失败，请稍后重试',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async rotateKey(rawInput: unknown): Promise<GitHubBotOperationResult> {
    const input = parseGitHubBotRotateInput(rawInput);
    if (!input) {
      return { status: 'rejected', code: 'INVALID_REQUEST', message: '轮换请求参数无效' };
    }
    if (!input.userConfirmedReplace) {
      return { status: 'rejected', code: 'CONFIRMATION_REQUIRED', message: '轮换私钥需要明确确认' };
    }

    // B1: Pin epoch, service, and sync session identity BEFORE the first await.
    const startEpoch = this.epoch;
    const service = this.service;
    const initialSyncSessionId = this.getActiveSessionId()?.trim() || null;
    if (this.shuttingDown || !this.isWindowAlive()) {
      return { status: 'cancelled', message: '窗口已关闭或正在退出，已取消轮换' };
    }
    if (!service) {
      return { status: 'unavailable', code: 'service_missing', message: '受保护 GitHub Bot 凭据服务不可用' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(this.requestTimeoutMs, 35_000));
    timer.unref();
    const guard = this.createPinnedMutationGuard(startEpoch, service, initialSyncSessionId, controller.signal);

    let dispatched = false;
    try {
      const pinned = await guard.resolvePinnedSessionId();
      if (!pinned.ok) return pinned.result;
      const pinnedSessionId = pinned.pinnedSessionId;

      const precheck = await this.getGitHubBotStatus();
      const afterPrecheckErr = await guard.assertPinnedSessionLive(pinnedSessionId);
      if (afterPrecheckErr) return afterPrecheckErr;

      if (precheck.state === 'unavailable') {
        return { status: 'unavailable', code: precheck.reason, message: '受保护 GitHub Bot 凭据服务不可用' };
      }
      if (precheck.state === 'locked') {
        return { status: 'locked', code: 'human_verification_required', message: '请先完成系统级真人核验后再轮换私钥' };
      }

      const existingBinding = precheck.bindings.find(
        (item) => item.bindingId === input.bindingId && item.profileId === input.profileId && item.status === 'active',
      );
      const useBrokerStagedMode = precheck.pemHandoffMode === 'broker_staged_app_id';
      let selectedPemPath: string | null = null;

      if (useBrokerStagedMode) {
        if (!existingBinding) {
          return {
            status: 'rejected',
            code: 'IDENTITY_MISMATCH',
            message: '未找到匹配的活跃 GitHub App 绑定记录，已拒绝轮换',
          };
        }
        if (!this.confirmStagedPemHandoff) {
          return {
            status: 'unavailable',
            code: 'confirmation_unavailable',
            message: '桌面端未配置受保护确认对话框，已拒绝无提示轮换',
          };
        }
        const expectedStagedFileName = `github-app-${existingBinding.appId}.pem`;
        const effectiveRepos =
          input.repositories && input.repositories.length > 0
            ? [...input.repositories]
            : existingBinding.repositories.map((r) => r.fullName);
        let confirmed: boolean;
        try {
          confirmed = await this.confirmStagedPemHandoff({
            operation: 'rotate_key',
            profileId: input.profileId,
            appId: existingBinding.appId,
            appSlug: existingBinding.appSlug,
            bindingId: input.bindingId,
            existingBinding: {
              bindingId: existingBinding.bindingId,
              version: existingBinding.version,
              appId: existingBinding.appId,
              appSlug: existingBinding.appSlug,
            },
            repositories: effectiveRepos,
            expectedStagedFileName,
            title: '确认受控暂存轮换 GitHub App 私钥',
            message: `将为智能体 ${input.profileId} 轮换 GitHub App「${existingBinding.appSlug}」(#${existingBinding.appId}, v${existingBinding.version}) 私钥`,
            detail: [
              `操作：轮换已有绑定私钥（将覆盖旧私钥版本 v${existingBinding.version}）`,
              `目标 Profile：${input.profileId}`,
              `目标 GitHub App：${existingBinding.appSlug}（App ID: ${existingBinding.appId}）`,
              `授权目标仓库：${effectiveRepos.join(', ')}`,
              `需由管理员在独立服务 0700 暂存目录预置新密钥 0600 一次性副本：${expectedStagedFileName}`,
              '继续后将触发独立系统级高风险真人核验；原下载 PEM 文件不会被修改，取消不会触碰暂存文件。',
            ].join('\n'),
          });
        } catch {
          return { status: 'failed', message: '无法打开受保护确认对话框' };
        }
        if (!confirmed) {
          return { status: 'cancelled', message: '已取消受控暂存轮换（未接触或删除暂存文件）' };
        }
      } else {
        try {
          selectedPemPath = await this.selectPemFile({
            title: '选择新的 GitHub App 私钥 (.pem) 以完成轮换',
          });
        } catch {
          return { status: 'failed', message: '无法打开系统文件选择器' };
        }
        if (!selectedPemPath) {
          return { status: 'cancelled', message: '已取消选择新 PEM 文件' };
        }
      }

      // B1: Re-verify pinned session right BEFORE dispatching IPC write!
      const beforeDispatchErr = await guard.assertPinnedSessionLive(pinnedSessionId);
      if (beforeDispatchErr) return beforeDispatchErr;

      dispatched = true;
      const rawResult = await service.rotateKey(
        useBrokerStagedMode
          ? {
            ...input,
            expectedBindingVersion: existingBinding!.version,
            pemSourceMode: 'broker_staged',
          }
          : {
            ...input,
            ...(existingBinding ? { expectedBindingVersion: existingBinding.version } : {}),
            hostSelectedPemPath: selectedPemPath!,
          },
        { platform: this.platform, signal: controller.signal },
      );

      const afterDispatchErr = await guard.assertPinnedSessionLive(pinnedSessionId);
      if (afterDispatchErr) {
        return {
          status: 'failed',
          code: 'SESSION_CHANGED_AFTER_DISPATCH',
          message: '轮换请求已提交至凭据服务，但窗口或会话状态随后发生变化，请重新核对最新绑定状态',
        };
      }
      return sanitizeGitHubBotOperationResult(rawResult);
    } catch {
      return {
        status: 'failed',
        message: dispatched
          ? '轮换请求已派发但未确认结果，请重新核对最新绑定状态'
          : '轮换 GitHub App 私钥失败，请稍后重试',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async unbind(rawInput: unknown): Promise<GitHubBotOperationResult> {
    const input = parseGitHubBotUnbindInput(rawInput);
    if (!input) {
      return { status: 'rejected', code: 'INVALID_REQUEST', message: '解绑请求参数无效' };
    }

    // B1: Pin epoch, service, and sync session identity BEFORE the first await.
    const startEpoch = this.epoch;
    const service = this.service;
    const initialSyncSessionId = this.getActiveSessionId()?.trim() || null;
    if (this.shuttingDown || !this.isWindowAlive()) {
      return { status: 'cancelled', message: '窗口已关闭或正在退出，已取消解绑' };
    }
    if (!service) {
      return { status: 'unavailable', code: 'service_missing', message: '受保护 GitHub Bot 凭据服务不可用' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(this.requestTimeoutMs, 35_000));
    timer.unref();
    const guard = this.createPinnedMutationGuard(startEpoch, service, initialSyncSessionId, controller.signal);

    let dispatched = false;
    try {
      const pinned = await guard.resolvePinnedSessionId();
      if (!pinned.ok) return pinned.result;
      const pinnedSessionId = pinned.pinnedSessionId;

      const precheck = await this.getGitHubBotStatus();
      const afterPrecheckErr = await guard.assertPinnedSessionLive(pinnedSessionId);
      if (afterPrecheckErr) return afterPrecheckErr;

      if (precheck.state === 'unavailable') {
        return { status: 'unavailable', code: precheck.reason, message: '受保护 GitHub Bot 凭据服务不可用' };
      }
      if (precheck.state === 'locked') {
        return { status: 'locked', code: 'human_verification_required', message: '请先完成系统级真人核验后再解绑' };
      }

      const beforeDispatchErr = await guard.assertPinnedSessionLive(pinnedSessionId);
      if (beforeDispatchErr) return beforeDispatchErr;

      dispatched = true;
      const rawResult = await service.unbind(input, {
        platform: this.platform,
        signal: controller.signal,
      });

      const afterDispatchErr = await guard.assertPinnedSessionLive(pinnedSessionId);
      if (afterDispatchErr) {
        return {
          status: 'failed',
          code: 'SESSION_CHANGED_AFTER_DISPATCH',
          message: '解绑请求已提交至凭据服务，但窗口或会话状态随后发生变化，请重新核对最新绑定状态',
        };
      }
      return sanitizeGitHubBotOperationResult(rawResult);
    } catch {
      return {
        status: 'failed',
        message: dispatched
          ? '解绑请求已派发但未确认结果，请重新核对最新绑定状态'
          : '解绑 GitHub App 失败，请稍后重试',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
