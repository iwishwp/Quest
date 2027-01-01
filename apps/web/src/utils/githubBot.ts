import type {
  GitHubAppInstallGuidance,
  GitHubAuthReason,
  GitHubAuthState,
  GitHubBotBindingRef,
  GitHubBotCommitIdentity,
  GitHubBotHumanVerificationResult,
  GitHubBotImportRequest,
  GitHubBotOperationResult,
  GitHubBotRole,
  GitHubBotRotateRequest,
  GitHubBotStatus,
  GitHubBotUnbindRequest,
  QuestDesktopBridge,
} from './desktopBridge';
import {
  getPlatformDisplayLabel,
  getWindowDesktopBridge,
  hasSensitivePattern,
  isSupportedPlatform,
  isValidGitHubRepository,
  normalizePlatform,
  type GitHubBridgeKind,
} from './githubAuth';

export interface GitHubBotSnapshot {
  bridgeKind: GitHubBridgeKind;
  status: GitHubBotStatus;
  readFailed: boolean;
  supportsInteractiveVerification?: boolean;
}

export interface GitHubBotPresentation {
  badgeLabel: string;
  badgeTone: 'success' | 'info' | 'accent' | 'danger' | 'neutral';
  platformLabel: string;
  canManage: boolean;
  canVerifyHuman: boolean;
  reasonTitle: string | null;
  reasonSummary: string;
  nextSteps: string[];
}

export interface GitHubBotRegistrationGuide {
  role: GitHubBotRole;
  roleLabel: string;
  createUrl: string;
  permissions: Record<string, 'read' | 'write'>;
  forbiddenPermissions: string[];
  manifestJson: string;
  steps: string[];
  completionChecks: string[];
}

const VALID_STATES = new Set<GitHubAuthState>(['unavailable', 'locked', 'ready']);
const VALID_REASONS = new Set<GitHubAuthReason>([
  'unsupported',
  'service_missing',
  'isolation_unverified',
  'human_verification_required',
  'unreachable',
  'ok',
]);
const VALID_ROLES = new Set<GitHubBotRole>(['executor', 'reviewer']);
const FINGERPRINT_RE = /^sha256:[0-9a-f]{64}$/;
const SAFE_INSTALL_URL_RE = /^https:\/\/github\.com\/apps\/[A-Za-z0-9-]+\/installations\/new$/;

function isSafeDisplayText(raw: unknown, maxLen = 400): raw is string {
  return (
    typeof raw === 'string' &&
    raw.trim().length > 0 &&
    raw.length <= maxLen &&
    !hasSensitivePattern(raw)
  );
}

export function getGitHubBotBridgeKind(bridge?: QuestDesktopBridge | null): GitHubBridgeKind {
  if (!bridge || bridge.isDesktop !== true) return 'web';
  if (
    typeof bridge.getGitHubBotStatus !== 'function' ||
    typeof bridge.importGitHubBotBinding !== 'function' ||
    typeof bridge.rotateGitHubBotKey !== 'function' ||
    typeof bridge.unbindGitHubBotBinding !== 'function'
  ) {
    return 'legacy_bridge';
  }
  return 'desktop';
}

export function normalizeGitHubBotBindingRef(raw: unknown): GitHubBotBindingRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    !isSafeDisplayText(obj.bindingId, 128) ||
    typeof obj.version !== 'number' ||
    !Number.isSafeInteger(obj.version) ||
    obj.version <= 0 ||
    !isSafeDisplayText(obj.profileId, 128) ||
    typeof obj.role !== 'string' ||
    !VALID_ROLES.has(obj.role as GitHubBotRole) ||
    (obj.status !== 'active' && obj.status !== 'disabled' && obj.status !== 'unbound') ||
    typeof obj.appId !== 'number' ||
    !Number.isSafeInteger(obj.appId) ||
    obj.appId <= 0 ||
    !isSafeDisplayText(obj.appNodeId, 128) ||
    !isSafeDisplayText(obj.clientId, 128) ||
    !isSafeDisplayText(obj.appSlug, 100) ||
    !isSafeDisplayText(obj.appName, 160) ||
    !isSafeDisplayText(obj.ownerLogin, 64) ||
    !isSafeDisplayText(obj.ownerNodeId, 128) ||
    typeof obj.installationId !== 'number' ||
    !Number.isSafeInteger(obj.installationId) ||
    obj.installationId <= 0 ||
    !isSafeDisplayText(obj.installationAccountLogin, 64) ||
    !isSafeDisplayText(obj.installationAccountNodeId, 128) ||
    (obj.repositorySelection !== 'selected' && obj.repositorySelection !== 'all') ||
    !isSafeDisplayText(obj.publicKeyFingerprint, 80) ||
    !FINGERPRINT_RE.test(obj.publicKeyFingerprint) ||
    !isSafeDisplayText(obj.createdAt, 64) ||
    !isSafeDisplayText(obj.updatedAt, 64) ||
    !isSafeDisplayText(obj.originalFileReminder, 400)
  ) {
    return null;
  }

  if (!Array.isArray(obj.repositories)) return null;
  const repositories = [];
  for (const item of obj.repositories) {
    if (!item || typeof item !== 'object') return null;
    const r = item as Record<string, unknown>;
    if (
      typeof r.id !== 'number' ||
      !Number.isSafeInteger(r.id) ||
      r.id <= 0 ||
      !isSafeDisplayText(r.nodeId, 128) ||
      !isValidGitHubRepository(r.fullName)
    ) {
      return null;
    }
    repositories.push({ id: r.id, nodeId: r.nodeId, fullName: r.fullName });
  }

  if (!obj.permissions || typeof obj.permissions !== 'object' || Array.isArray(obj.permissions)) {
    return null;
  }
  const permissions: Record<string, 'read' | 'write' | 'admin'> = {};
  for (const [k, v] of Object.entries(obj.permissions as Record<string, unknown>)) {
    if (!isSafeDisplayText(k, 64) || (v !== 'read' && v !== 'write' && v !== 'admin')) {
      return null;
    }
    permissions[k] = v;
  }

  if (!obj.commitIdentity || typeof obj.commitIdentity !== 'object') return null;
  const ci = obj.commitIdentity as Record<string, unknown>;
  if (
    !isSafeDisplayText(ci.name, 100) ||
    !isSafeDisplayText(ci.email, 200) ||
    !ci.email.endsWith('@users.noreply.github.com') ||
    typeof ci.botId !== 'number' ||
    !Number.isSafeInteger(ci.botId) ||
    ci.botId <= 0 ||
    !isSafeDisplayText(ci.botNodeId, 128) ||
    !isSafeDisplayText(ci.botLogin, 100)
  ) {
    return null;
  }

  return {
    bindingId: obj.bindingId,
    version: obj.version,
    profileId: obj.profileId,
    role: obj.role as GitHubBotRole,
    status: obj.status,
    appId: obj.appId,
    appNodeId: obj.appNodeId,
    clientId: obj.clientId,
    appSlug: obj.appSlug,
    appName: obj.appName,
    ownerLogin: obj.ownerLogin,
    ownerNodeId: obj.ownerNodeId,
    installationId: obj.installationId,
    installationAccountLogin: obj.installationAccountLogin,
    installationAccountNodeId: obj.installationAccountNodeId,
    repositorySelection: obj.repositorySelection,
    repositories,
    permissions,
    publicKeyFingerprint: obj.publicKeyFingerprint,
    commitIdentity: {
      name: ci.name,
      email: ci.email,
      botId: ci.botId,
      botNodeId: ci.botNodeId,
      botLogin: ci.botLogin,
    },
    createdAt: obj.createdAt,
    updatedAt: obj.updatedAt,
    ...(isSafeDisplayText(obj.rotatedAt, 64) ? { rotatedAt: obj.rotatedAt } : {}),
    originalFileReminder: obj.originalFileReminder,
  };
}

export function normalizeGitHubAppInstallGuidance(raw: unknown): GitHubAppInstallGuidance | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.appId !== 'number' ||
    !Number.isSafeInteger(obj.appId) ||
    obj.appId <= 0 ||
    !isSafeDisplayText(obj.appNodeId, 128) ||
    !isSafeDisplayText(obj.clientId, 128) ||
    !isSafeDisplayText(obj.appSlug, 100) ||
    !isSafeDisplayText(obj.appName, 160) ||
    !isSafeDisplayText(obj.ownerLogin, 64) ||
    typeof obj.installUrl !== 'string' ||
    !SAFE_INSTALL_URL_RE.test(obj.installUrl) ||
    (obj.reason !== 'not_installed' &&
      obj.reason !== 'installation_not_found' &&
      obj.reason !== 'target_owner_not_installed') ||
    !isSafeDisplayText(obj.summary, 400) ||
    !Array.isArray(obj.expectedRepositories) ||
    !Array.isArray(obj.steps)
  ) {
    return null;
  }

  const expectedRepositories: string[] = [];
  for (const repo of obj.expectedRepositories) {
    if (!isValidGitHubRepository(repo)) return null;
    expectedRepositories.push(repo);
  }
  const steps: string[] = [];
  for (const step of obj.steps) {
    if (!isSafeDisplayText(step, 400)) return null;
    steps.push(step);
  }

  return {
    appId: obj.appId,
    appNodeId: obj.appNodeId,
    clientId: obj.clientId,
    appSlug: obj.appSlug,
    appName: obj.appName,
    ownerLogin: obj.ownerLogin,
    installUrl: obj.installUrl,
    expectedRepositories,
    reason: obj.reason,
    summary: obj.summary,
    steps,
  };
}

export function normalizeGitHubBotStatus(
  raw: unknown,
  fallbackPlatform?: string,
): { status: GitHubBotStatus; valid: boolean } {
  const defaultPlatform = normalizePlatform(fallbackPlatform);
  const fail = (reason: GitHubAuthReason = 'unreachable') => ({
    valid: false,
    status: {
      platform: defaultPlatform,
      state: 'unavailable' as const,
      reason,
      bindings: [],
    },
  });

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail();
  const obj = raw as Record<string, unknown>;
  const platform =
    typeof obj.platform === 'string' && obj.platform.trim()
      ? normalizePlatform(obj.platform)
      : defaultPlatform;
  if (
    typeof obj.state !== 'string' ||
    !VALID_STATES.has(obj.state as GitHubAuthState) ||
    typeof obj.reason !== 'string' ||
    !VALID_REASONS.has(obj.reason as GitHubAuthReason) ||
    !Array.isArray(obj.bindings)
  ) {
    return fail();
  }

  const state = obj.state as GitHubAuthState;
  const reason = obj.reason as GitHubAuthReason;
  if (state === 'ready' && (reason !== 'ok' || !isSupportedPlatform(platform))) {
    return fail(isSupportedPlatform(platform) ? reason : 'unsupported');
  }

  if (state !== 'ready' || reason !== 'ok') {
    const canInteractive =
      state === 'locked' &&
      reason === 'human_verification_required' &&
      obj.interactiveHumanVerificationAvailable === true;
    return {
      valid: true,
      status: {
        platform,
        state,
        reason,
        bindings: [],
        ...(canInteractive ? { interactiveHumanVerificationAvailable: true } : {}),
      },
    };
  }

  const bindings: GitHubBotBindingRef[] = [];
  for (const item of obj.bindings) {
    const normalized = normalizeGitHubBotBindingRef(item);
    if (!normalized) return fail();
    bindings.push(normalized);
  }
  const pemHandoffMode =
    obj.pemHandoffMode === 'broker_staged_app_id' || obj.pemHandoffMode === 'host_file_picker'
      ? obj.pemHandoffMode
      : undefined;
  return {
    valid: true,
    status: {
      platform,
      state: 'ready',
      reason: 'ok',
      bindings,
      ...(pemHandoffMode ? { pemHandoffMode } : {}),
    },
  };
}

export function normalizeGitHubBotOperationResult(raw: unknown): GitHubBotOperationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'failed', message: '凭据服务返回了无效结果' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.status === 'bound') {
    const binding = normalizeGitHubBotBindingRef(obj.binding);
    if (!binding) return { status: 'failed', message: '绑定结果校验失败' };
    return { status: 'bound', binding };
  }
  if (obj.status === 'not_installed') {
    const guidance = normalizeGitHubAppInstallGuidance(obj.guidance);
    if (!guidance) return { status: 'failed', message: '安装引导校验失败' };
    return { status: 'not_installed', guidance };
  }
  if (obj.status === 'rotated') {
    const binding = normalizeGitHubBotBindingRef(obj.binding);
    if (
      !binding ||
      !isSafeDisplayText(obj.previousPublicKeyFingerprint, 80) ||
      !isSafeDisplayText(obj.gitHubRevocationPrompt, 400)
    ) {
      return { status: 'failed', message: '密钥轮换结果校验失败' };
    }
    return {
      status: 'rotated',
      binding,
      previousPublicKeyFingerprint: obj.previousPublicKeyFingerprint,
      gitHubRevocationPrompt: obj.gitHubRevocationPrompt,
    };
  }
  if (obj.status === 'unbound') {
    const binding = normalizeGitHubBotBindingRef(obj.binding);
    if (!binding || !isSafeDisplayText(obj.gitHubRevocationPrompt, 400)) {
      return { status: 'failed', message: '解绑结果校验失败' };
    }
    return {
      status: 'unbound',
      binding,
      gitHubRevocationPrompt: obj.gitHubRevocationPrompt,
    };
  }
  if (
    obj.status === 'cancelled' ||
    obj.status === 'unavailable' ||
    obj.status === 'locked' ||
    obj.status === 'rejected' ||
    obj.status === 'failed'
  ) {
    return {
      status: obj.status,
      ...(isSafeDisplayText(obj.code, 64) ? { code: obj.code } : {}),
      ...(isSafeDisplayText(obj.message, 300) ? { message: obj.message } : {}),
    };
  }
  return { status: 'failed', message: '未知操作结果' };
}

export function normalizeGitHubBotHumanVerificationResult(
  raw: unknown,
): GitHubBotHumanVerificationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'failed', message: '系统核验返回了无效结果' };
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.status === 'verified' ||
    obj.status === 'cancelled' ||
    obj.status === 'locked' ||
    obj.status === 'unavailable' ||
    obj.status === 'failed'
  ) {
    return {
      status: obj.status,
      ...(isSafeDisplayText(obj.code, 64) ? { code: obj.code } : {}),
      ...(isSafeDisplayText(obj.message, 300) ? { message: obj.message } : {}),
    };
  }
  return { status: 'failed', message: '系统核验失败' };
}

export async function readGitHubBotStatus(
  bridge: QuestDesktopBridge | undefined = getWindowDesktopBridge(),
): Promise<GitHubBotSnapshot> {
  const bridgeKind = getGitHubBotBridgeKind(bridge);
  if (bridgeKind === 'web') {
    return {
      bridgeKind: 'web',
      readFailed: false,
      supportsInteractiveVerification: false,
      status: { platform: 'unknown', state: 'unavailable', reason: 'unsupported', bindings: [] },
    };
  }
  if (bridgeKind === 'legacy_bridge') {
    return {
      bridgeKind: 'legacy_bridge',
      readFailed: false,
      supportsInteractiveVerification: false,
      status: {
        platform: normalizePlatform(bridge?.platform),
        state: 'unavailable',
        reason: 'service_missing',
        bindings: [],
      },
    };
  }
  const supportsInteractiveVerification = typeof bridge?.verifyGitHubBotHuman === 'function';
  try {
    const raw = await bridge!.getGitHubBotStatus!();
    const { status, valid } = normalizeGitHubBotStatus(raw, bridge?.platform);
    return {
      bridgeKind: 'desktop',
      readFailed: !valid,
      supportsInteractiveVerification,
      status,
    };
  } catch {
    return {
      bridgeKind: 'desktop',
      readFailed: true,
      supportsInteractiveVerification,
      status: {
        platform: normalizePlatform(bridge?.platform),
        state: 'unavailable',
        reason: 'unreachable',
        bindings: [],
      },
    };
  }
}

export async function triggerGitHubBotHumanVerification(
  bridge: QuestDesktopBridge | undefined = getWindowDesktopBridge(),
): Promise<GitHubBotHumanVerificationResult> {
  if (getGitHubBotBridgeKind(bridge) !== 'desktop' || typeof bridge?.verifyGitHubBotHuman !== 'function') {
    return { status: 'unavailable', message: '当前环境不支持受保护 GitHub Bot 交互式系统核验' };
  }
  try {
    const raw = await bridge.verifyGitHubBotHuman();
    return normalizeGitHubBotHumanVerificationResult(raw);
  } catch {
    return { status: 'failed', message: '调用受保护系统核验失败，请刷新状态后重试' };
  }
}

export async function triggerGitHubBotImport(
  request: GitHubBotImportRequest,
  bridge: QuestDesktopBridge | undefined = getWindowDesktopBridge(),
): Promise<GitHubBotOperationResult> {
  if (getGitHubBotBridgeKind(bridge) !== 'desktop') {
    return { status: 'unavailable', message: '请在受支持的 Quest 桌面端执行 GitHub Bot 导入绑定' };
  }
  try {
    const raw = await bridge!.importGitHubBotBinding!(request);
    return normalizeGitHubBotOperationResult(raw);
  } catch {
    return { status: 'failed', message: '调用受保护导入服务失败，请刷新状态后重试' };
  }
}

export async function triggerGitHubBotRotate(
  request: GitHubBotRotateRequest,
  bridge: QuestDesktopBridge | undefined = getWindowDesktopBridge(),
): Promise<GitHubBotOperationResult> {
  if (getGitHubBotBridgeKind(bridge) !== 'desktop') {
    return { status: 'unavailable', message: '请在受支持的 Quest 桌面端执行密钥轮换' };
  }
  try {
    const raw = await bridge!.rotateGitHubBotKey!(request);
    return normalizeGitHubBotOperationResult(raw);
  } catch {
    return { status: 'failed', message: '调用受保护轮换服务失败，请刷新状态后重试' };
  }
}

export async function triggerGitHubBotUnbind(
  request: GitHubBotUnbindRequest,
  bridge: QuestDesktopBridge | undefined = getWindowDesktopBridge(),
): Promise<GitHubBotOperationResult> {
  if (getGitHubBotBridgeKind(bridge) !== 'desktop') {
    return { status: 'unavailable', message: '请在受支持的 Quest 桌面端执行解绑' };
  }
  try {
    const raw = await bridge!.unbindGitHubBotBinding!(request);
    return normalizeGitHubBotOperationResult(raw);
  } catch {
    return { status: 'failed', message: '调用受保护解绑服务失败，请刷新状态后重试' };
  }
}

export function suggestBotRoleForProfile(profile: { id: string; name: string }): GitHubBotRole {
  const combined = `${profile.id} ${profile.name}`.toLowerCase();
  if (combined.includes('明鉴') || combined.includes('mingjian') || combined.includes('review')) {
    return 'reviewer';
  }
  return 'executor';
}

export function parseRepositoryListInput(raw: string): {
  repositories: string[];
  invalidEntries: string[];
} {
  const tokens = raw
    .split(/[\s,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const repositories: string[] = [];
  const invalidEntries: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!isValidGitHubRepository(token)) {
      invalidEntries.push(token);
      continue;
    }
    if (!seen.has(token)) {
      seen.add(token);
      repositories.push(token);
    }
  }
  return { repositories, invalidEntries };
}

export function formatGitHubBotCommitIdentity(identity: GitHubBotCommitIdentity): string {
  return `${identity.name} <${identity.email}>`;
}

export function getRoleRegistrationGuide(
  role: GitHubBotRole,
  profileName?: string,
): GitHubBotRegistrationGuide {
  const isExecutor = role === 'executor';
  const permissions: Record<string, 'read' | 'write'> = isExecutor
    ? { contents: 'write', pull_requests: 'write', metadata: 'read' }
    : { checks: 'write', pull_requests: 'read', contents: 'read', metadata: 'read' };

  const slugHint = isExecutor ? 'quest-gongshu-bot' : 'quest-mingjian-bot';
  const manifest = {
    name: slugHint,
    url: 'https://github.com/iwishwp/Quest',
    public: false,
    default_permissions: permissions,
    default_events: [],
    request_oauth_on_install: false,
  };

  return {
    role,
    roleLabel: isExecutor ? '公输 · 执行者 (executor)' : '明鉴 · 独立审查者 (reviewer)',
    createUrl: 'https://github.com/settings/apps/new',
    permissions,
    forbiddenPermissions: isExecutor
      ? [
        '禁止授予 checks:write（审查检查归明鉴独立拥有）',
        '禁止授予 administration、workflows 或组织级写权限',
        '安装时禁止选择 All repositories（仅勾选目标仓库）',
      ]
      : [
        '禁止授予 contents:write 或 pull_requests:write（合入与代码写入归公输拥有）',
        '禁止授予 administration、workflows 或组织级写权限',
        '安装时禁止选择 All repositories（仅勾选目标仓库）',
      ],
    manifestJson: JSON.stringify(manifest, null, 2),
    steps: [
      `打开 GitHub App 创建页（https://github.com/settings/apps/new），为「${profileName || (isExecutor ? '公输' : '明鉴')}」新建独立私有 App。`,
      isExecutor
        ? '在 Repository permissions 仅勾选 Contents: Read and write、Pull requests: Read and write、Metadata: Read-only；取消 Webhook。'
        : '在 Repository permissions 仅勾选 Checks: Read and write、Pull requests: Read-only、Contents: Read-only、Metadata: Read-only；取消 Webhook。',
      '创建后进入 Private keys 点击 Generate a private key 下载 .pem 私钥，并记录 App ID 或 Client ID。',
      '进入 Install App 页面，仅选择「Only select repositories」并勾选目标仓库完成安装。',
      '返回此处切换至「接入已有 App」，填写 App ID / Client ID 与目标仓库，经系统文件选择器导入 .pem 完成核验绑定。',
    ],
    completionChecks: [
      '已记录 App ID 或 Client ID',
      '已下载未加密 RSA .pem 私钥文件（切勿粘贴到聊天或网页）',
      '已安装至目标仓库（Only select repositories）',
    ],
  };
}

export function describeGitHubBotStatus(
  snapshot: GitHubBotSnapshot,
  activeBinding: GitHubBotBindingRef | null,
): GitHubBotPresentation {
  if (snapshot.bridgeKind === 'web') {
    return {
      badgeLabel: '不可用',
      badgeTone: 'neutral',
      platformLabel: '普通浏览器',
      canManage: false,
      canVerifyHuman: false,
      reasonTitle: '当前为普通 Web 浏览器，已禁用 GitHub Bot 凭据绑定',
      reasonSummary:
        '私钥 PEM 严禁进入浏览器渲染层或普通网页进程。请改用受支持的 Quest 桌面端（Windows / macOS / Linux）进行受保护绑定。',
      nextSteps: [
        '在 Quest 桌面端打开「智能体管理」，通过原生文件选择器导入 PEM 交由隔离凭据服务核验。',
        '可先展开下方最小权限注册向导准备独立 GitHub App。',
      ],
    };
  }

  if (snapshot.bridgeKind === 'legacy_bridge') {
    const platformLabel = getPlatformDisplayLabel(snapshot.status.platform);
    return {
      badgeLabel: '不可用',
      badgeTone: 'neutral',
      platformLabel,
      canManage: false,
      canVerifyHuman: false,
      reasonTitle: '当前桌面端版本缺少 GitHub Bot 受保护桥接',
      reasonSummary: '请升级 Quest 桌面端至包含受保护 GitHub Bot 桥接的版本后再执行导入或轮换。',
      nextSteps: [`升级 ${platformLabel} 上的 Quest 桌面端并重启，然后点击「刷新状态」。`],
    };
  }

  const platform = normalizePlatform(snapshot.status.platform);
  const platformLabel = getPlatformDisplayLabel(platform);

  if (snapshot.readFailed) {
    return {
      badgeLabel: '不可用',
      badgeTone: 'danger',
      platformLabel,
      canManage: false,
      canVerifyHuman: false,
      reasonTitle: '无法确认受保护 Bot 凭据服务状态',
      reasonSummary: '状态读取失败或返回不符合安全协议，已按不可用处理并禁用绑定与轮换。',
      nextSteps: ['点击「刷新状态」重试；若持续失败，请确认受保护凭据服务运行状态。'],
    };
  }

  const { state, reason } = snapshot.status;
  if (state === 'ready' && reason === 'ok') {
    return {
      badgeLabel: activeBinding ? '已绑定' : '未绑定',
      badgeTone: activeBinding ? 'success' : 'info',
      platformLabel,
      canManage: true,
      canVerifyHuman: false,
      reasonTitle: null,
      reasonSummary: activeBinding
        ? '已通过受保护隔离服务绑定独立 GitHub App，仅保存非秘密绑定引用与 Bot 提交身份；切换默认 BaseAgent 不会丢失绑定。'
        : '受保护隔离服务已就绪。可接入已有 GitHub App 核验安装与权限后绑定，或按最小权限向导新建 App。',
      nextSteps: [],
    };
  }

  if (state === 'locked') {
    const canVerifyHuman =
      reason === 'human_verification_required' &&
      snapshot.status.interactiveHumanVerificationAvailable === true &&
      snapshot.supportsInteractiveVerification === true;
    return {
      badgeLabel: '需系统核验',
      badgeTone: 'accent',
      platformLabel,
      canManage: false,
      canVerifyHuman,
      reasonTitle: '需要系统级真人核验，当前已锁定',
      reasonSummary: canVerifyHuman
        ? '当前会话尚未完成受保护 Bot 服务的例行系统核验。点击下方「系统核验解锁」可触发系统认证并重读绑定状态；导入、轮换与解绑仍会每次独立要求高风险核验。'
        : '导入/轮换私钥与解绑属于高风险操作，完成系统级真人核验后方可继续。',
      nextSteps: canVerifyHuman
        ? ['点击下方「系统核验解锁」完成系统级真人核验（刷新状态绝不会自动弹窗）。']
        : ['完成本机系统解锁或系统认证（Polkit / Touch ID / Windows Hello）后点击「刷新状态」。'],
    };
  }

  const reasonTitles: Record<GitHubAuthReason, string> = {
    unsupported: '当前平台暂不支持受保护 Bot 凭据托管',
    service_missing: '未检测到受保护 GitHub Bot 凭据服务',
    isolation_unverified: '隔离边界未通过校验，已禁用 Bot 凭据托管',
    human_verification_required: '缺少系统级真人核验，已禁用操作',
    unreachable: '暂时无法连接受保护 GitHub Bot 凭据服务',
    ok: '受保护 Bot 凭据服务不可用',
  };

  const reasonSummaries: Record<GitHubAuthReason, string> = {
    unsupported: '当前平台未在受支持隔离范围内，已默认禁用，不会降级到普通本地文件。',
    service_missing: '受保护隔离凭据服务未部署或未启动，已默认禁用，绝不使用伪成功或普通文件降级。',
    isolation_unverified: '未能确认跨进程/系统级隔离边界（单靠同用户文件权限或 safeStorage 不可放行），已禁用。',
    human_verification_required: '高风险密钥操作必须经过系统级真人核验，未核验前保持禁用。',
    unreachable: '暂时无法与隔离凭据服务通信，已暂停导入、轮换与解绑操作。',
    ok: '受保护 Bot 凭据服务当前不可用。',
  };

  return {
    badgeLabel: '不可用',
    badgeTone: reason === 'unreachable' ? 'danger' : 'neutral',
    platformLabel,
    canManage: false,
    canVerifyHuman: false,
    reasonTitle: reasonTitles[reason],
    reasonSummary: reasonSummaries[reason],
    nextSteps: [
      '请先确认受保护隔离凭据服务已在当前平台正确部署与启用（见 docs/github-bot-setup.md）。',
      '就绪后点击「刷新状态」重新核验；在此之前可先参考下方最小权限注册向导准备 GitHub App。',
    ],
  };
}
