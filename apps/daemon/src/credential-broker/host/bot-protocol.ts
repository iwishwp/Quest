import { containsSecretMaterial } from '../core/sanitize.js';
import type {
  GitHubAppInstallGuidance,
  GitHubAppRegistrationGuide,
  GitHubBotBindingRef,
  GitHubBotCommitIdentity,
  GitHubBotRepositoryRef,
} from '../github-apps/bot-setup.js';
import type { GitHubAppRole, GitHubPermissionLevel, GitHubPermissions } from '../github-apps/types.js';
import type { GitHubAuthReason, GitHubAuthState } from './types.js';

export const MAX_BOT_IPC_FRAME_BYTES = 32 * 1024;

export type GitHubBotState = GitHubAuthState;
export type GitHubBotReason = GitHubAuthReason;

export type GitHubBotPemHandoffMode = 'broker_staged_app_id' | 'host_file_picker';
export type GitHubBotPemSourceMode = 'broker_staged' | 'host_selected_path';

/**
 * Canonical one-time staged PEM filename derived strictly from a validated
 * positive GitHub App ID (`github-app-<appId>.pem`). Never accepts custom names.
 */
export function formatBrokerStagedPemFileName(appId: number): string {
  if (typeof appId !== 'number' || !Number.isSafeInteger(appId) || appId <= 0) {
    throw new Error('invalid_github_app_id_for_staged_pem');
  }
  return `github-app-${appId}.pem`;
}

export interface GitHubBotServiceStatus {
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

export interface GitHubBotExpectedExistingBinding {
  readonly bindingId: string;
  readonly version: number;
}

export interface GitHubBotImportRequestPayload {
  readonly profileId: string;
  readonly role: GitHubAppRole;
  readonly appId?: number;
  readonly clientId?: string;
  readonly installationId?: number;
  readonly repositories: readonly string[];
  readonly userConfirmedReplace?: boolean;
  /**
   * Expected existing active binding snapshot confirmed by Desktop main process:
   * - `null`: explicitly expects NO active binding for `profileId` (first import).
   * - `{ bindingId, version }`: explicitly expects replacing that exact binding version.
   * Required in `pemSourceMode === 'broker_staged'` to prevent first-import -> replace drift.
   */
  readonly expectedExistingBinding?: GitHubBotExpectedExistingBinding | null;
  /**
   * Selects how the broker resolves the PEM import source:
   * - `'broker_staged'`: production controlled staging mode; broker resolves
   *   `github-app-<appId>.pem` inside its dedicated `0700` staging directory.
   *   `hostSelectedPemPath` MUST be omitted.
   * - `'host_selected_path'` (or omitted): legacy/dev fixture mode passing a
   *   host-selected path from Desktop main process. Never accepted by production staging hosts.
   */
  readonly pemSourceMode?: GitHubBotPemSourceMode;
  /**
   * Host-selected PEM file path passed ONLY from the trusted Desktop main process
   * in legacy/dev fixture mode. NEVER accepted from renderer/web clients or in broker_staged mode.
   */
  readonly hostSelectedPemPath?: string;
}

export interface GitHubBotRotateRequestPayload {
  readonly bindingId: string;
  readonly profileId: string;
  readonly installationId?: number;
  readonly repositories?: readonly string[];
  readonly userConfirmedReplace: boolean;
  /**
   * Expected existing active binding version confirmed by Desktop main process.
   * Required in `pemSourceMode === 'broker_staged'` to block concurrent version drift
   * before touching or deleting any staged PEM file.
   */
  readonly expectedBindingVersion?: number;
  readonly pemSourceMode?: GitHubBotPemSourceMode;
  readonly hostSelectedPemPath?: string;
}

export interface GitHubBotUnbindRequestPayload {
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

export type BotBrokerIpcRequest =
  | {
    readonly version: 1;
    readonly method: 'github_bot.get_status';
  }
  | {
    readonly version: 1;
    readonly method: 'github_bot.verify_human';
  }
  | {
    readonly version: 1;
    readonly method: 'github_bot.get_identity_projection';
    readonly payload: {
      readonly profileId: string;
    };
  }
  | {
    readonly version: 1;
    readonly method: 'github_bot.import_bind';
    readonly payload: GitHubBotImportRequestPayload;
  }
  | {
    readonly version: 1;
    readonly method: 'github_bot.rotate_key';
    readonly payload: GitHubBotRotateRequestPayload;
  }
  | {
    readonly version: 1;
    readonly method: 'github_bot.unbind';
    readonly payload: GitHubBotUnbindRequestPayload;
  };

export type BotBrokerIpcErrorCode =
  | 'invalid_request'
  | 'forbidden_method'
  | 'isolation_unverified'
  | 'peer_untrusted'
  | 'human_verification_required'
  | 'service_unavailable'
  | 'failed';

export type BotBrokerIpcResponse =
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'github_bot.get_status';
    readonly status: GitHubBotServiceStatus;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'github_bot.verify_human';
    readonly result: GitHubBotHumanVerificationResult;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'github_bot.get_identity_projection';
    readonly binding: GitHubBotBindingRef | null;
  }
  | {
    readonly version: 1;
    readonly ok: true;
    readonly method: 'github_bot.import_bind' | 'github_bot.rotate_key' | 'github_bot.unbind';
    readonly result: GitHubBotOperationResult;
  }
  | {
    readonly version: 1;
    readonly ok: false;
    readonly code: BotBrokerIpcErrorCode;
    readonly interactiveHumanVerificationAvailable?: boolean;
  };

export type { GitHubAppInstallGuidance, GitHubAppRegistrationGuide, GitHubBotBindingRef, GitHubBotCommitIdentity };

const VALID_STATES = new Set<GitHubBotState>(['unavailable', 'locked', 'ready']);
const VALID_REASONS = new Set<GitHubBotReason>([
  'unsupported',
  'service_missing',
  'isolation_unverified',
  'human_verification_required',
  'unreachable',
  'ok',
]);
const VALID_ROLES = new Set<GitHubAppRole>(['executor', 'reviewer']);
const VALID_PERM_LEVELS = new Set<GitHubPermissionLevel>(['read', 'write', 'admin']);
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const GITHUB_BOT_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\[bot\]$/;
const GITHUB_REPO_SEGMENT_RE = /^[A-Za-z0-9._-]{1,100}$/;
const FINGERPRINT_RE = /^sha256:[0-9a-f]{64}$/;
const SAFE_INSTALL_URL_RE = /^https:\/\/github\.com\/apps\/[A-Za-z0-9-]+\/installations\/new$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeString(value: unknown, maxLen = 256): value is string {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && value.length <= maxLen
    && !containsSecretMaterial(value)
    && !/[\r\n\0]/.test(value)
  );
}

export function isValidGitHubRepoName(value: unknown): value is string {
  if (!isSafeString(value, 200) || value.trim() !== value || value.includes(' ')) {
    return false;
  }
  const parts = value.split('/');
  if (parts.length !== 2) return false;
  const [owner, repo] = parts;
  if (!owner || !repo || repo === '.' || repo === '..') return false;
  return GITHUB_LOGIN_RE.test(owner) && GITHUB_REPO_SEGMENT_RE.test(repo);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isSafeHostPemPath(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && value.length <= 4096
    && !/[\r\n\0]/.test(value)
    && !value.includes('-----BEGIN')
  );
}

export function sanitizeGitHubBotBindingRef(raw: unknown): GitHubBotBindingRef | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (
    !isSafeString(raw.bindingId, 128)
    || !SAFE_ID_RE.test(raw.bindingId)
    || !isPositiveInt(raw.version)
    || !isSafeString(raw.profileId, 128)
    || !SAFE_ID_RE.test(raw.profileId)
    || typeof raw.role !== 'string'
    || !VALID_ROLES.has(raw.role as GitHubAppRole)
    || (raw.status !== 'active' && raw.status !== 'disabled' && raw.status !== 'unbound')
    || !isPositiveInt(raw.appId)
    || !isSafeString(raw.appNodeId, 128)
    || !isSafeString(raw.clientId, 128)
    || !isSafeString(raw.appSlug, 100)
    || !isSafeString(raw.appName, 160)
    || !isSafeString(raw.ownerLogin, 64)
    || !GITHUB_LOGIN_RE.test(raw.ownerLogin)
    || !isSafeString(raw.ownerNodeId, 128)
    || !isPositiveInt(raw.installationId)
    || !isSafeString(raw.installationAccountLogin, 64)
    || !GITHUB_LOGIN_RE.test(raw.installationAccountLogin)
    || !isSafeString(raw.installationAccountNodeId, 128)
    || (raw.repositorySelection !== 'selected' && raw.repositorySelection !== 'all')
    || !isSafeString(raw.publicKeyFingerprint, 80)
    || !FINGERPRINT_RE.test(raw.publicKeyFingerprint)
    || !isSafeString(raw.createdAt, 64)
    || !isSafeString(raw.updatedAt, 64)
    || !isSafeString(raw.originalFileReminder, 400)
  ) {
    return undefined;
  }

  if (!Array.isArray(raw.repositories)) return undefined;
  const repositories: GitHubBotRepositoryRef[] = [];
  for (const item of raw.repositories) {
    if (
      !isPlainObject(item)
      || !isPositiveInt(item.id)
      || !isSafeString(item.nodeId, 128)
      || !isValidGitHubRepoName(item.fullName)
    ) {
      return undefined;
    }
    repositories.push(
      Object.freeze({
        id: item.id,
        nodeId: item.nodeId,
        fullName: item.fullName,
      }),
    );
  }

  if (!isPlainObject(raw.permissions)) return undefined;
  const permissions: Record<string, GitHubPermissionLevel> = {};
  for (const [k, v] of Object.entries(raw.permissions)) {
    if (!isSafeString(k, 64) || typeof v !== 'string' || !VALID_PERM_LEVELS.has(v as GitHubPermissionLevel)) {
      return undefined;
    }
    permissions[k] = v as GitHubPermissionLevel;
  }

  if (!isPlainObject(raw.commitIdentity)) return undefined;
  const ci = raw.commitIdentity;
  if (
    !isSafeString(ci.name, 100)
    || !GITHUB_BOT_LOGIN_RE.test(ci.name)
    || !isSafeString(ci.email, 200)
    || !ci.email.endsWith('@users.noreply.github.com')
    || !isPositiveInt(ci.botId)
    || !isSafeString(ci.botNodeId, 128)
    || !isSafeString(ci.botLogin, 100)
    || !GITHUB_BOT_LOGIN_RE.test(ci.botLogin)
  ) {
    return undefined;
  }

  const rotatedAt = isSafeString(raw.rotatedAt, 64) ? raw.rotatedAt : undefined;

  return Object.freeze({
    bindingId: raw.bindingId,
    version: raw.version,
    profileId: raw.profileId,
    role: raw.role as GitHubAppRole,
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
    repositories: Object.freeze(repositories),
    permissions: Object.freeze(permissions),
    publicKeyFingerprint: raw.publicKeyFingerprint,
    commitIdentity: Object.freeze({
      name: ci.name,
      email: ci.email,
      botId: ci.botId,
      botNodeId: ci.botNodeId,
      botLogin: ci.botLogin,
    }),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    ...(rotatedAt ? { rotatedAt } : {}),
    originalFileReminder: raw.originalFileReminder,
  });
}

export function sanitizeGitHubAppInstallGuidance(raw: unknown): GitHubAppInstallGuidance | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (
    !isPositiveInt(raw.appId)
    || !isSafeString(raw.appNodeId, 128)
    || !isSafeString(raw.clientId, 128)
    || !isSafeString(raw.appSlug, 100)
    || !isSafeString(raw.appName, 160)
    || !isSafeString(raw.ownerLogin, 64)
    || !GITHUB_LOGIN_RE.test(raw.ownerLogin)
    || !isSafeString(raw.installUrl, 256)
    || !SAFE_INSTALL_URL_RE.test(raw.installUrl)
    || (raw.reason !== 'not_installed' && raw.reason !== 'installation_not_found' && raw.reason !== 'target_owner_not_installed')
    || !isSafeString(raw.summary, 400)
    || !Array.isArray(raw.expectedRepositories)
    || !Array.isArray(raw.steps)
  ) {
    return undefined;
  }

  const expectedRepositories: string[] = [];
  for (const repo of raw.expectedRepositories) {
    if (!isValidGitHubRepoName(repo)) return undefined;
    expectedRepositories.push(repo);
  }
  const steps: string[] = [];
  for (const step of raw.steps) {
    if (!isSafeString(step, 400)) return undefined;
    steps.push(step);
  }

  return Object.freeze({
    appId: raw.appId,
    appNodeId: raw.appNodeId,
    clientId: raw.clientId,
    appSlug: raw.appSlug,
    appName: raw.appName,
    ownerLogin: raw.ownerLogin,
    installUrl: raw.installUrl,
    expectedRepositories: Object.freeze(expectedRepositories),
    reason: raw.reason,
    summary: raw.summary,
    steps: Object.freeze(steps),
  });
}

export function sanitizeGitHubBotStatus(
  input: unknown,
  fallbackPlatform: string = process.platform,
): GitHubBotServiceStatus {
  const safeFallback: GitHubBotServiceStatus = Object.freeze({
    platform: fallbackPlatform,
    state: 'unavailable',
    reason: 'unreachable',
    bindings: Object.freeze([]),
  });

  if (!isPlainObject(input)) return safeFallback;

  const platform =
    typeof input.platform === 'string' && input.platform.length > 0 && input.platform.length <= 32
      ? input.platform
      : fallbackPlatform;
  const state =
    typeof input.state === 'string' && VALID_STATES.has(input.state as GitHubBotState)
      ? (input.state as GitHubBotState)
      : 'unavailable';
  const reason =
    typeof input.reason === 'string' && VALID_REASONS.has(input.reason as GitHubBotReason)
      ? (input.reason as GitHubBotReason)
      : 'unreachable';

  if (state !== 'ready' || reason !== 'ok') {
    const normalizedState = state === 'locked' ? 'locked' : 'unavailable';
    const normalizedReason = reason === 'ok' ? 'isolation_unverified' : reason;
    const canInteractive =
      normalizedState === 'locked'
      && normalizedReason === 'human_verification_required'
      && input.interactiveHumanVerificationAvailable === true;
    return Object.freeze({
      platform,
      state: normalizedState,
      reason: normalizedReason,
      bindings: Object.freeze([]),
      ...(canInteractive ? { interactiveHumanVerificationAvailable: true } : {}),
    });
  }

  const bindings: GitHubBotBindingRef[] = [];
  if (Array.isArray(input.bindings)) {
    for (const item of input.bindings) {
      const sanitized = sanitizeGitHubBotBindingRef(item);
      if (sanitized) {
        bindings.push(sanitized);
      }
    }
  }

  const pemHandoffMode: GitHubBotPemHandoffMode | undefined =
    input.pemHandoffMode === 'broker_staged_app_id' || input.pemHandoffMode === 'host_file_picker'
      ? input.pemHandoffMode
      : undefined;

  return Object.freeze({
    platform,
    state: 'ready',
    reason: 'ok',
    bindings: Object.freeze(bindings),
    ...(pemHandoffMode ? { pemHandoffMode } : {}),
  });
}

export function sanitizeGitHubBotOperationResult(input: unknown): GitHubBotOperationResult {
  if (!isPlainObject(input) || typeof input.status !== 'string') {
    return { status: 'failed', message: '凭据服务返回了无效结果' };
  }

  if (input.status === 'bound') {
    const binding = sanitizeGitHubBotBindingRef(input.binding);
    if (!binding) return { status: 'failed', message: '绑定结果校验失败' };
    return {
      status: 'bound',
      binding,
      ...(isSafeString(input.replacedBindingId, 128) ? { replacedBindingId: input.replacedBindingId } : {}),
      ...(isSafeString(input.previousPublicKeyFingerprint, 80) && FINGERPRINT_RE.test(input.previousPublicKeyFingerprint)
        ? { previousPublicKeyFingerprint: input.previousPublicKeyFingerprint }
        : {}),
    };
  }

  if (input.status === 'not_installed') {
    const guidance = sanitizeGitHubAppInstallGuidance(input.guidance);
    if (!guidance) return { status: 'failed', message: '安装引导数据校验失败' };
    return { status: 'not_installed', guidance };
  }

  if (input.status === 'rotated') {
    const binding = sanitizeGitHubBotBindingRef(input.binding);
    if (
      !binding
      || !isSafeString(input.previousPublicKeyFingerprint, 80)
      || !FINGERPRINT_RE.test(input.previousPublicKeyFingerprint)
      || !isSafeString(input.gitHubRevocationPrompt, 400)
    ) {
      return { status: 'failed', message: '密钥轮换结果校验失败' };
    }
    return {
      status: 'rotated',
      binding,
      previousPublicKeyFingerprint: input.previousPublicKeyFingerprint,
      gitHubRevocationPrompt: input.gitHubRevocationPrompt,
    };
  }

  if (input.status === 'unbound') {
    const binding = sanitizeGitHubBotBindingRef(input.binding);
    if (!binding || !isSafeString(input.gitHubRevocationPrompt, 400)) {
      return { status: 'failed', message: '解绑结果校验失败' };
    }
    return {
      status: 'unbound',
      binding,
      gitHubRevocationPrompt: input.gitHubRevocationPrompt,
    };
  }

  if (
    input.status === 'cancelled'
    || input.status === 'unavailable'
    || input.status === 'locked'
    || input.status === 'rejected'
    || input.status === 'failed'
  ) {
    return {
      status: input.status,
      ...(isSafeString(input.code, 64) ? { code: input.code } : {}),
      ...(isSafeString(input.message, 300) ? { message: input.message } : {}),
    };
  }

  return { status: 'failed', message: '未知操作结果' };
}

export function sanitizeGitHubBotHumanVerificationResult(
  input: unknown,
): GitHubBotHumanVerificationResult {
  if (!isPlainObject(input) || typeof input.status !== 'string') {
    return { status: 'failed', message: '凭据服务返回了无效核验结果' };
  }
  if (
    input.status === 'verified'
    || input.status === 'cancelled'
    || input.status === 'locked'
    || input.status === 'unavailable'
    || input.status === 'failed'
  ) {
    return {
      status: input.status,
      ...(isSafeString(input.code, 64) ? { code: input.code } : {}),
      ...(isSafeString(input.message, 300) ? { message: input.message } : {}),
    };
  }
  return { status: 'failed', message: '未知核验结果' };
}

export function parseBotBrokerIpcRequest(
  rawLine: string,
): { readonly ok: true; readonly request: BotBrokerIpcRequest }
  | { readonly ok: false; readonly code: 'invalid_request' | 'forbidden_method' } {
  if (typeof rawLine !== 'string' || rawLine.length === 0 || Buffer.byteLength(rawLine, 'utf8') > MAX_BOT_IPC_FRAME_BYTES) {
    return { ok: false, code: 'invalid_request' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return { ok: false, code: 'invalid_request' };
  }

  if (!isPlainObject(parsed) || parsed.version !== 1 || typeof parsed.method !== 'string') {
    return { ok: false, code: 'invalid_request' };
  }

  const topKeys = Object.keys(parsed);

  if (parsed.method === 'github_bot.get_status') {
    if (!topKeys.every((k) => k === 'version' || k === 'method')) {
      return { ok: false, code: 'invalid_request' };
    }
    return { ok: true, request: { version: 1, method: 'github_bot.get_status' } };
  }

  if (parsed.method === 'github_bot.verify_human') {
    if (!topKeys.every((k) => k === 'version' || k === 'method')) {
      return { ok: false, code: 'invalid_request' };
    }
    return { ok: true, request: { version: 1, method: 'github_bot.verify_human' } };
  }

  if (parsed.method === 'github_bot.import_bind') {
    if (!topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload') || !isPlainObject(parsed.payload)) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    const allowed = new Set([
      'profileId',
      'role',
      'appId',
      'clientId',
      'installationId',
      'repositories',
      'userConfirmedReplace',
      'expectedExistingBinding',
      'pemSourceMode',
      'hostSelectedPemPath',
    ]);
    if (!Object.keys(p).every((k) => allowed.has(k))) {
      return { ok: false, code: 'invalid_request' };
    }
    const pemSourceMode: GitHubBotPemSourceMode =
      p.pemSourceMode === undefined
        ? 'host_selected_path'
        : p.pemSourceMode === 'broker_staged' || p.pemSourceMode === 'host_selected_path'
          ? p.pemSourceMode
          : ('' as GitHubBotPemSourceMode);
    if (!pemSourceMode) {
      return { ok: false, code: 'invalid_request' };
    }
    let expectedExistingBinding: GitHubBotExpectedExistingBinding | null | undefined;
    if (p.expectedExistingBinding !== undefined) {
      if (p.expectedExistingBinding === null) {
        expectedExistingBinding = null;
      } else if (
        isPlainObject(p.expectedExistingBinding)
        && Object.keys(p.expectedExistingBinding).every((k) => k === 'bindingId' || k === 'version')
        && isSafeString(p.expectedExistingBinding.bindingId, 128)
        && SAFE_ID_RE.test(p.expectedExistingBinding.bindingId)
        && isPositiveInt(p.expectedExistingBinding.version)
      ) {
        expectedExistingBinding = {
          bindingId: p.expectedExistingBinding.bindingId,
          version: p.expectedExistingBinding.version,
        };
      } else {
        return { ok: false, code: 'invalid_request' };
      }
    }
    if (
      !isSafeString(p.profileId, 128)
      || !SAFE_ID_RE.test(p.profileId)
      || typeof p.role !== 'string'
      || !VALID_ROLES.has(p.role as GitHubAppRole)
      || !Array.isArray(p.repositories)
      || p.repositories.length === 0
      || p.repositories.length > 50
      || !p.repositories.every((r) => isValidGitHubRepoName(r))
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    if (pemSourceMode === 'broker_staged') {
      if (
        p.hostSelectedPemPath !== undefined
        || !isPositiveInt(p.appId)
        || expectedExistingBinding === undefined
      ) {
        return { ok: false, code: 'invalid_request' };
      }
    } else if (!isSafeHostPemPath(p.hostSelectedPemPath)) {
      return { ok: false, code: 'invalid_request' };
    }
    if (p.appId !== undefined && !isPositiveInt(p.appId)) {
      return { ok: false, code: 'invalid_request' };
    }
    if (p.clientId !== undefined && !isSafeString(p.clientId, 128)) {
      return { ok: false, code: 'invalid_request' };
    }
    if (p.appId === undefined && p.clientId === undefined) {
      return { ok: false, code: 'invalid_request' };
    }
    if (p.installationId !== undefined && !isPositiveInt(p.installationId)) {
      return { ok: false, code: 'invalid_request' };
    }
    if (p.userConfirmedReplace !== undefined && typeof p.userConfirmedReplace !== 'boolean') {
      return { ok: false, code: 'invalid_request' };
    }

    return {
      ok: true,
      request: {
        version: 1,
        method: 'github_bot.import_bind',
        payload: {
          profileId: p.profileId,
          role: p.role as GitHubAppRole,
          ...(p.appId !== undefined ? { appId: p.appId } : {}),
          ...(p.clientId !== undefined ? { clientId: p.clientId } : {}),
          ...(p.installationId !== undefined ? { installationId: p.installationId } : {}),
          repositories: [...p.repositories],
          ...(p.userConfirmedReplace !== undefined ? { userConfirmedReplace: p.userConfirmedReplace } : {}),
          ...(expectedExistingBinding !== undefined ? { expectedExistingBinding } : {}),
          ...(p.pemSourceMode !== undefined ? { pemSourceMode } : {}),
          ...(pemSourceMode === 'host_selected_path' ? { hostSelectedPemPath: p.hostSelectedPemPath as string } : {}),
        },
      },
    };
  }

  if (parsed.method === 'github_bot.rotate_key') {
    if (!topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload') || !isPlainObject(parsed.payload)) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    const allowed = new Set([
      'bindingId',
      'profileId',
      'installationId',
      'repositories',
      'userConfirmedReplace',
      'expectedBindingVersion',
      'pemSourceMode',
      'hostSelectedPemPath',
    ]);
    if (!Object.keys(p).every((k) => allowed.has(k))) {
      return { ok: false, code: 'invalid_request' };
    }
    const pemSourceMode: GitHubBotPemSourceMode =
      p.pemSourceMode === undefined
        ? 'host_selected_path'
        : p.pemSourceMode === 'broker_staged' || p.pemSourceMode === 'host_selected_path'
          ? p.pemSourceMode
          : ('' as GitHubBotPemSourceMode);
    if (!pemSourceMode) {
      return { ok: false, code: 'invalid_request' };
    }
    if (p.expectedBindingVersion !== undefined && !isPositiveInt(p.expectedBindingVersion)) {
      return { ok: false, code: 'invalid_request' };
    }
    if (
      !isSafeString(p.bindingId, 128)
      || !SAFE_ID_RE.test(p.bindingId)
      || !isSafeString(p.profileId, 128)
      || !SAFE_ID_RE.test(p.profileId)
      || typeof p.userConfirmedReplace !== 'boolean'
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    if (pemSourceMode === 'broker_staged') {
      if (p.hostSelectedPemPath !== undefined || p.expectedBindingVersion === undefined) {
        return { ok: false, code: 'invalid_request' };
      }
    } else if (!isSafeHostPemPath(p.hostSelectedPemPath)) {
      return { ok: false, code: 'invalid_request' };
    }
    if (p.installationId !== undefined && !isPositiveInt(p.installationId)) {
      return { ok: false, code: 'invalid_request' };
    }
    if (
      p.repositories !== undefined
      && (!Array.isArray(p.repositories) || p.repositories.length > 50 || !p.repositories.every((r) => isValidGitHubRepoName(r)))
    ) {
      return { ok: false, code: 'invalid_request' };
    }

    return {
      ok: true,
      request: {
        version: 1,
        method: 'github_bot.rotate_key',
        payload: {
          bindingId: p.bindingId,
          profileId: p.profileId,
          ...(p.installationId !== undefined ? { installationId: p.installationId } : {}),
          ...(p.repositories !== undefined ? { repositories: [...p.repositories] } : {}),
          userConfirmedReplace: p.userConfirmedReplace,
          ...(p.expectedBindingVersion !== undefined ? { expectedBindingVersion: p.expectedBindingVersion } : {}),
          ...(p.pemSourceMode !== undefined ? { pemSourceMode } : {}),
          ...(pemSourceMode === 'host_selected_path' ? { hostSelectedPemPath: p.hostSelectedPemPath as string } : {}),
        },
      },
    };
  }

  if (parsed.method === 'github_bot.unbind') {
    if (!topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload') || !isPlainObject(parsed.payload)) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    if (!Object.keys(p).every((k) => k === 'bindingId' || k === 'profileId')) {
      return { ok: false, code: 'invalid_request' };
    }
    if (
      !isSafeString(p.bindingId, 128)
      || !SAFE_ID_RE.test(p.bindingId)
      || !isSafeString(p.profileId, 128)
      || !SAFE_ID_RE.test(p.profileId)
    ) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: {
        version: 1,
        method: 'github_bot.unbind',
        payload: {
          bindingId: p.bindingId,
          profileId: p.profileId,
        },
      },
    };
  }

  if (parsed.method === 'github_bot.get_identity_projection') {
    if (!topKeys.every((k) => k === 'version' || k === 'method' || k === 'payload') || !isPlainObject(parsed.payload)) {
      return { ok: false, code: 'invalid_request' };
    }
    const p = parsed.payload;
    if (!Object.keys(p).every((k) => k === 'profileId')) {
      return { ok: false, code: 'invalid_request' };
    }
    if (!isSafeString(p.profileId, 128) || !SAFE_ID_RE.test(p.profileId)) {
      return { ok: false, code: 'invalid_request' };
    }
    return {
      ok: true,
      request: {
        version: 1,
        method: 'github_bot.get_identity_projection',
        payload: {
          profileId: p.profileId,
        },
      },
    };
  }

  return { ok: false, code: 'forbidden_method' };
}

export function parseBotBrokerIpcResponse(rawLine: string): BotBrokerIpcResponse | undefined {
  if (typeof rawLine !== 'string' || rawLine.length === 0 || Buffer.byteLength(rawLine, 'utf8') > MAX_BOT_IPC_FRAME_BYTES) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || typeof parsed.ok !== 'boolean') {
    return undefined;
  }

  if (parsed.ok === false) {
    const code = typeof parsed.code === 'string' ? parsed.code : 'failed';
    switch (code) {
      case 'invalid_request':
      case 'forbidden_method':
      case 'isolation_unverified':
      case 'peer_untrusted':
      case 'service_unavailable':
      case 'failed':
        return { version: 1, ok: false, code };
      case 'human_verification_required':
        return parsed.interactiveHumanVerificationAvailable === true
          ? {
            version: 1,
            ok: false,
            code: 'human_verification_required',
            interactiveHumanVerificationAvailable: true,
          }
          : { version: 1, ok: false, code: 'human_verification_required' };
      default:
        return { version: 1, ok: false, code: 'failed' };
    }
  }

  if (parsed.method === 'github_bot.get_status') {
    return {
      version: 1,
      ok: true,
      method: 'github_bot.get_status',
      status: sanitizeGitHubBotStatus(parsed.status),
    };
  }

  if (parsed.method === 'github_bot.verify_human') {
    return {
      version: 1,
      ok: true,
      method: 'github_bot.verify_human',
      result: sanitizeGitHubBotHumanVerificationResult(parsed.result),
    };
  }

  if (parsed.method === 'github_bot.get_identity_projection') {
    if (parsed.binding === null) {
      return {
        version: 1,
        ok: true,
        method: 'github_bot.get_identity_projection',
        binding: null,
      };
    }
    const sanitizedBinding = sanitizeGitHubBotBindingRef(parsed.binding);
    if (!sanitizedBinding) {
      return undefined;
    }
    return {
      version: 1,
      ok: true,
      method: 'github_bot.get_identity_projection',
      binding: sanitizedBinding,
    };
  }

  if (
    parsed.method === 'github_bot.import_bind'
    || parsed.method === 'github_bot.rotate_key'
    || parsed.method === 'github_bot.unbind'
  ) {
    return {
      version: 1,
      ok: true,
      method: parsed.method,
      result: sanitizeGitHubBotOperationResult(parsed.result),
    };
  }

  return undefined;
}

export function serializeBotBrokerIpcMessage(
  message: BotBrokerIpcRequest | BotBrokerIpcResponse,
): string {
  return JSON.stringify(message);
}
