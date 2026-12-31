import type {
  GitHubAuthAction,
  GitHubAuthReason,
  GitHubAuthRequestResult,
  GitHubAuthRequestStatus,
  GitHubAuthState,
  GitHubAuthStatus,
  QuestDesktopBridge,
} from './desktopBridge';

export type GitHubBridgeKind = 'web' | 'legacy_bridge' | 'desktop';
export type NormalizedPlatform = 'win32' | 'darwin' | 'linux' | 'unknown';
export type SupportedPlatform = 'win32' | 'darwin' | 'linux';

export interface GitHubAuthSnapshot {
  bridgeKind: GitHubBridgeKind;
  status: GitHubAuthStatus;
  readFailed: boolean;
  verifiedAccountProvenance?: boolean;
}

export interface GitHubAuthPresentation {
  badgeLabel: string;
  badgeTone: 'success' | 'info' | 'accent' | 'danger' | 'neutral';
  platformLabel: string;
  bound: boolean;
  canAuthorize: boolean;
  reasonTitle: string | null;
  reasonSummary: string;
  nextSteps: string[];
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
const VALID_REQUEST_STATUSES = new Set<GitHubAuthRequestStatus>([
  'opened',
  'cancelled',
  'unavailable',
  'failed',
]);
const SUPPORTED_PLATFORMS = new Set<SupportedPlatform>(['win32', 'darwin', 'linux']);

// GitHub usernames/owners: 1-39 chars, alphanumeric or single hyphens, no underscores, no leading/trailing hyphens.
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
// GitHub repository name: 1-100 chars of alphanumeric, dot, underscore, hyphen (excluding '.' / '..').
const GITHUB_REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
// Conservative client-side guard for 4-4 uppercase Device Flow user-code shape.
// Note: 4-4 shapes (e.g. DEMO-2026) can also be valid GitHub logins; untrusted client rendering
// stays fail-closed until verified by the trusted isolated service in integration.
const CONSERVATIVE_DEVICE_SHORT_CODE_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;

// Known credential/token formats matched by prefix, separator, and realistic length
// so ordinary hyphenated names like "sk-user" are not falsely rejected.
const KNOWN_TOKEN_PATTERNS: readonly RegExp[] = [
  /^(?:qhs|qboot|qag)_[A-Za-z0-9._-]{4,}$/i,
  /^(?:gho|ghp|ghu|ghs|ghr)_[A-Za-z0-9]{8,}$/i,
  /^github_pat_[A-Za-z0-9_]{12,}$/i,
  /^glpat-[A-Za-z0-9_-]{12,}$/i,
  /^sk-(?:proj|live|test|ant)-[A-Za-z0-9_-]{10,}$/i,
  /^sk-[A-Za-z0-9]{20,}$/,
  /^AKIA[0-9A-Z]{16}$/,
  /^AIza[0-9A-Za-z_-]{35}$/,
  /^xox[baprs]-[0-9A-Za-z-]{10,}$/,
];
const SENSITIVE_CONTENT_RE =
  /private[-_\s]*key|-----begin|bearer\s|token=|password=|secret=|:\/\/|[\\]|[\r\n\t\0]/i;
const SENSITIVE_FILE_EXT_RE = /\.(?:pem|key|p12|pfx|crt|cer|der|jks|env|sqlite|db)$/i;

export function normalizePlatform(platform?: unknown): NormalizedPlatform {
  if (typeof platform !== 'string') return 'unknown';
  const lowered = platform.trim().toLowerCase();
  if (lowered === 'win32' || lowered === 'windows') return 'win32';
  if (lowered === 'darwin' || lowered === 'macos' || lowered === 'osx') return 'darwin';
  if (lowered === 'linux') return 'linux';
  return 'unknown';
}

export function isSupportedPlatform(platform: NormalizedPlatform): platform is SupportedPlatform {
  return SUPPORTED_PLATFORMS.has(platform as SupportedPlatform);
}

export function getPlatformDisplayLabel(platform?: unknown): string {
  switch (normalizePlatform(platform)) {
    case 'win32':
      return 'Windows';
    case 'darwin':
      return 'macOS';
    case 'linux':
      return 'Linux';
    default:
      return '当前平台';
  }
}

export function hasSensitivePattern(value: string): boolean {
  return (
    KNOWN_TOKEN_PATTERNS.some((pattern) => pattern.test(value)) ||
    SENSITIVE_CONTENT_RE.test(value) ||
    SENSITIVE_FILE_EXT_RE.test(value)
  );
}

export function isValidGitHubAccount(
  raw: unknown,
  options?: { allowVerifiedShortCodeShape?: boolean },
): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return false;
  if (hasSensitivePattern(trimmed)) return false;
  if (!options?.allowVerifiedShortCodeShape && CONSERVATIVE_DEVICE_SHORT_CODE_RE.test(trimmed)) {
    return false;
  }
  return GITHUB_LOGIN_RE.test(trimmed);
}

export function isValidGitHubRepository(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || trimmed.includes(' ')) return false;
  if (hasSensitivePattern(trimmed)) return false;
  const parts = trimmed.split('/');
  if (parts.length !== 2) return false;
  const [owner, repo] = parts;
  if (!owner || !repo) return false;
  if (!GITHUB_LOGIN_RE.test(owner)) return false;
  if (repo === '.' || repo === '..') return false;
  if (!GITHUB_REPO_NAME_RE.test(repo)) return false;
  if (hasSensitivePattern(owner) || hasSensitivePattern(repo)) return false;
  return true;
}

export function getGitHubBridgeKind(bridge?: QuestDesktopBridge | null): GitHubBridgeKind {
  if (!bridge || bridge.isDesktop !== true) return 'web';
  if (
    typeof bridge.getGitHubAuthStatus !== 'function' ||
    typeof bridge.requestGitHubAuthorization !== 'function'
  ) {
    return 'legacy_bridge';
  }
  return 'desktop';
}

function failClosedStatus(
  platform: NormalizedPlatform,
  reason: GitHubAuthReason = 'unreachable',
): { status: GitHubAuthStatus; valid: false } {
  return {
    valid: false,
    status: {
      platform,
      state: 'unavailable',
      reason,
      repositories: [],
    },
  };
}

export function normalizeGitHubAuthStatus(
  raw: unknown,
  fallbackPlatform?: string,
  options?: { allowVerifiedShortCodeShape?: boolean },
): { status: GitHubAuthStatus; valid: boolean } {
  const defaultPlatform = normalizePlatform(fallbackPlatform);
  if (!raw || typeof raw !== 'object') {
    return failClosedStatus(defaultPlatform, 'unreachable');
  }

  const candidate = raw as Record<string, unknown>;
  const hasExplicitPlatform = typeof candidate.platform === 'string' && candidate.platform.trim().length > 0;
  const platform = hasExplicitPlatform ? normalizePlatform(candidate.platform) : 'unknown';

  if (
    typeof candidate.state !== 'string' ||
    !VALID_STATES.has(candidate.state as GitHubAuthState) ||
    typeof candidate.reason !== 'string' ||
    !VALID_REASONS.has(candidate.reason as GitHubAuthReason)
  ) {
    return failClosedStatus(isSupportedPlatform(platform) ? platform : defaultPlatform, 'unreachable');
  }

  const rawState = candidate.state as GitHubAuthState;
  const rawReason = candidate.reason as GitHubAuthReason;

  // Protocol requires repositories: string[] on every status payload.
  if (!Array.isArray(candidate.repositories)) {
    return failClosedStatus(isSupportedPlatform(platform) ? platform : defaultPlatform, 'unreachable');
  }

  // Fail closed: state === 'ready' requires reason === 'ok' and a supported platform.
  if (rawState === 'ready') {
    if (rawReason !== 'ok') {
      return failClosedStatus(isSupportedPlatform(platform) ? platform : defaultPlatform, rawReason);
    }
    if (!isSupportedPlatform(platform)) {
      return failClosedStatus('unknown', 'unsupported');
    }
  }

  // Never expose stale account/repository bindings unless ready + ok.
  if (rawState !== 'ready' || rawReason !== 'ok') {
    const canInteractiveHumanVerify =
      rawState === 'locked' &&
      rawReason === 'human_verification_required' &&
      isSupportedPlatform(platform) &&
      candidate.interactiveHumanVerificationAvailable === true;
    const authorizationPending =
      canInteractiveHumanVerify && candidate.authorizationPending === true ? true : undefined;
    return {
      valid: true,
      status: {
        platform,
        state: rawState,
        reason: rawReason,
        repositories: [],
        ...(canInteractiveHumanVerify ? { interactiveHumanVerificationAvailable: true } : {}),
        ...(authorizationPending ? { authorizationPending: true } : {}),
      },
    };
  }

  // Validate optional account strictly (omitted/undefined = legal unbound; any invalid value fails closed).
  let account: string | undefined;
  if ('account' in candidate && candidate.account !== undefined) {
    if (!isValidGitHubAccount(candidate.account, options)) {
      return failClosedStatus(platform, 'unreachable');
    }
    account = candidate.account.trim();
  }

  // Validate every repository strictly as owner/repo without sensitive patterns.
  const repositories: string[] = [];
  const seen = new Set<string>();
  for (const item of candidate.repositories) {
    if (!isValidGitHubRepository(item)) {
      return failClosedStatus(platform, 'unreachable');
    }
    const trimmed = item.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      repositories.push(trimmed);
    }
  }

  // Unbound state cannot claim authorized repositories.
  if (!account && repositories.length > 0) {
    return failClosedStatus(platform, 'unreachable');
  }

  const authorizationPending = candidate.authorizationPending === true ? true : undefined;

  return {
    valid: true,
    status: {
      platform,
      state: 'ready',
      reason: 'ok',
      ...(account ? { account } : {}),
      repositories,
      ...(authorizationPending ? { authorizationPending: true } : {}),
    },
  };
}

export function normalizeGitHubAuthRequestResult(raw: unknown): GitHubAuthRequestResult {
  if (raw && typeof raw === 'object') {
    const status = (raw as Record<string, unknown>).status;
    if (typeof status === 'string' && VALID_REQUEST_STATUSES.has(status as GitHubAuthRequestStatus)) {
      return { status: status as GitHubAuthRequestStatus };
    }
  }
  return { status: 'failed' };
}

export function getWindowDesktopBridge(): QuestDesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.questDesktop;
}

export async function readGitHubAuthStatus(
  bridge: QuestDesktopBridge | undefined = getWindowDesktopBridge(),
): Promise<GitHubAuthSnapshot> {
  const bridgeKind = getGitHubBridgeKind(bridge);
  if (bridgeKind === 'web') {
    return {
      bridgeKind: 'web',
      readFailed: false,
      status: {
        platform: 'unknown',
        state: 'unavailable',
        reason: 'unsupported',
        repositories: [],
      },
    };
  }

  if (bridgeKind === 'legacy_bridge') {
    return {
      bridgeKind: 'legacy_bridge',
      readFailed: false,
      status: {
        platform: normalizePlatform(bridge?.platform),
        state: 'unavailable',
        reason: 'service_missing',
        repositories: [],
      },
    };
  }

  try {
    const raw = await bridge!.getGitHubAuthStatus!();
    // Desktop main process (Track B) already enforces verified_binding provenance for 4-4 accounts
    // before crossing preload, so desktop-bridge reads may accept verified 4-4 real GitHub logins.
    const { status, valid } = normalizeGitHubAuthStatus(raw, bridge?.platform, {
      allowVerifiedShortCodeShape: true,
    });
    return {
      bridgeKind: 'desktop',
      readFailed: !valid,
      verifiedAccountProvenance: true,
      status,
    };
  } catch {
    return {
      bridgeKind: 'desktop',
      readFailed: true,
      status: {
        platform: normalizePlatform(bridge?.platform),
        state: 'unavailable',
        reason: 'unreachable',
        repositories: [],
      },
    };
  }
}

export async function triggerGitHubAuthorization(
  action: GitHubAuthAction,
  bridge: QuestDesktopBridge | undefined = getWindowDesktopBridge(),
): Promise<GitHubAuthRequestResult> {
  if (getGitHubBridgeKind(bridge) !== 'desktop') {
    return { status: 'unavailable' };
  }
  try {
    const raw = await bridge!.requestGitHubAuthorization!(action);
    return normalizeGitHubAuthRequestResult(raw);
  } catch {
    return { status: 'failed' };
  }
}

export function isGitHubAuthBound(
  status: GitHubAuthStatus,
  options?: { allowVerifiedShortCodeShape?: boolean },
): boolean {
  const normalized = normalizeGitHubAuthStatus(status, undefined, options);
  return (
    normalized.valid &&
    normalized.status.state === 'ready' &&
    normalized.status.reason === 'ok' &&
    Boolean(normalized.status.account)
  );
}

export function isInteractiveHumanVerificationReady(status: GitHubAuthStatus): boolean {
  return (
    status.state === 'locked' &&
    status.reason === 'human_verification_required' &&
    isSupportedPlatform(normalizePlatform(status.platform)) &&
    status.interactiveHumanVerificationAvailable === true
  );
}

export function canStartGitHubAuthorization(snapshot: GitHubAuthSnapshot): boolean {
  if (snapshot.bridgeKind !== 'desktop' || snapshot.readFailed) return false;
  const normalized = normalizeGitHubAuthStatus(snapshot.status, undefined, {
    allowVerifiedShortCodeShape: snapshot.verifiedAccountProvenance === true,
  });
  if (!normalized.valid) return false;
  return (
    (normalized.status.state === 'ready' && normalized.status.reason === 'ok') ||
    isInteractiveHumanVerificationReady(normalized.status)
  );
}

function getInteractiveHumanVerificationSteps(platform: NormalizedPlatform): string[] {
  if (platform === 'win32') {
    return [
      '点击下方「核验身份并发起授权」，按系统提示完成 Windows Hello 或系统认证。',
      '核验通过后，在受保护窗口中完成 GitHub 授权，返回此处点击「刷新状态」确认。',
    ];
  }
  if (platform === 'darwin') {
    return [
      '点击下方「核验身份并发起授权」，按系统提示完成 Touch ID 或系统密码认证。',
      '核验通过后，在受保护窗口中完成 GitHub 授权，返回此处点击「刷新状态」确认。',
    ];
  }
  if (platform === 'linux') {
    return [
      '点击下方「核验身份并发起授权」，按系统提示完成 Polkit 真人认证。',
      '核验通过后，在受保护窗口中完成 GitHub 授权，返回此处点击「刷新状态」确认。',
    ];
  }
  return [
    '点击下方「核验身份并发起授权」，按系统提示完成系统级真人核验。',
    '核验通过后，在受保护窗口中完成 GitHub 授权，返回此处点击「刷新状态」确认。',
  ];
}

function getPlatformNextSteps(
  reason: GitHubAuthReason,
  platform: NormalizedPlatform,
): string[] {
  const label = getPlatformDisplayLabel(platform);

  if (reason === 'service_missing') {
    if (isSupportedPlatform(platform)) {
      return [
        `当前 Quest ${label} 桌面版本未内置或未启用受保护凭据服务，无需手动安装额外组件。`,
        `请升级到支持受保护授权的 ${label} 桌面版本并重启后，点击「刷新状态」核对。`,
      ];
    }
    return [
      '当前桌面版本尚未提供受保护凭据服务，无需手动安装额外组件。',
      '请待支持该能力的桌面版本发布并升级后，点击「刷新状态」核对。',
    ];
  }

  if (reason === 'isolation_unverified') {
    if (isSupportedPlatform(platform)) {
      return [
        `请确认使用的是官方受保护版本的 Quest ${label} 桌面端（普通本地文件或单一加密存储不足以放行）。`,
        `若当前 ${label} 版本尚未开放受保护授权校验，请等待后续版本支持后再点击「刷新状态」。`,
      ];
    }
    return [
      '请确认当前桌面端已满足受保护凭据校验要求，未在非受控环境下运行。',
      '满足条件或升级版本后点击「刷新状态」重新核验。',
    ];
  }

  if (reason === 'human_verification_required') {
    if (platform === 'win32') {
      return [
        '请在 Windows 中启用并完成 Windows Hello 或系统锁屏验证。',
        '验证完成后返回此处点击「刷新状态」。',
      ];
    }
    if (platform === 'darwin') {
      return [
        '请在 macOS 中启用并完成 Touch ID 或系统密码锁屏验证。',
        '验证完成后返回此处点击「刷新状态」。',
      ];
    }
    if (platform === 'linux') {
      return [
        '请确认当前 Linux 桌面会话已解锁，并完成系统认证（如 Polkit 或锁屏验证）。',
        '验证完成后返回此处点击「刷新状态」。',
      ];
    }
    return [
      '请先完成系统级真人核验（Windows Hello / macOS Touch ID / Linux 锁屏或 Polkit 认证）。',
      '验证完成后返回此处点击「刷新状态」。',
    ];
  }

  if (reason === 'unreachable') {
    return [
      `请稍后点击「刷新状态」重试；若持续失败，请重启 Quest ${isSupportedPlatform(platform) ? label : ''}桌面端。`,
      '如当前版本尚未开放受保护授权，请等待后续支持版本后再试。',
    ];
  }

  // unsupported
  if (isSupportedPlatform(platform)) {
    return [
      `当前 Quest ${label} 桌面版本暂未开放受保护 GitHub 本人授权，无需手动安装额外组件。`,
      `请待支持 ${label} 受保护授权的版本发布并升级后，点击「刷新状态」确认。`,
    ];
  }
  return [
    '当前平台或版本暂未支持受保护 GitHub 本人授权（仅支持受保护的 Windows / macOS / Linux 桌面端）。',
    '请在受支持的桌面版本就绪后点击「刷新状态」。',
  ];
}

export function describeGitHubAuthStatus(snapshot: GitHubAuthSnapshot): GitHubAuthPresentation {
  if (snapshot.bridgeKind === 'web') {
    return {
      badgeLabel: '不可用',
      badgeTone: 'neutral',
      platformLabel: '普通浏览器',
      bound: false,
      canAuthorize: false,
      reasonTitle: '当前为普通 Web 浏览器，无法发起本人授权',
      reasonSummary:
        '普通网页会话不具备桌面受保护授权能力，已禁用 GitHub 本人授权。请勿在网页中粘贴任何个人令牌或私钥。',
      nextSteps: [
        '请改用受支持的 Quest 桌面端（Windows / macOS / Linux）打开工作台。',
        '在桌面端确认受保护授权已启用后，再发起 GitHub 本人授权。',
      ],
    };
  }

  if (snapshot.bridgeKind === 'legacy_bridge') {
    const platformLabel = getPlatformDisplayLabel(snapshot.status.platform);
    return {
      badgeLabel: '不可用',
      badgeTone: 'neutral',
      platformLabel,
      bound: false,
      canAuthorize: false,
      reasonTitle: '当前桌面端版本过旧，缺少受保护授权接口',
      reasonSummary:
        '检测到旧版桌面桥接，无法确认受保护授权状态，已禁用授权操作。',
      nextSteps: [
        `请升级 ${platformLabel} 上的 Quest 桌面端至支持受保护授权的版本并重启应用。`,
        '重启后重新打开设置并点击「刷新状态」确认。',
      ],
    };
  }

  // Re-validate defensively so direct callers cannot bypass fail-closed checks.
  const normalized = normalizeGitHubAuthStatus(snapshot.status, undefined, {
    allowVerifiedShortCodeShape: snapshot.verifiedAccountProvenance === true,
  });
  const effectiveStatus = normalized.status;
  const effectiveReadFailed = snapshot.readFailed || !normalized.valid;
  const platform = normalizePlatform(effectiveStatus.platform);
  const platformLabel = getPlatformDisplayLabel(platform);

  if (effectiveReadFailed) {
    const reason = effectiveStatus.reason === 'unsupported' ? 'unsupported' : 'unreachable';
    return {
      badgeLabel: '不可用',
      badgeTone: reason === 'unsupported' ? 'neutral' : 'danger',
      platformLabel,
      bound: false,
      canAuthorize: false,
      reasonTitle:
        reason === 'unsupported'
          ? '当前平台不受支持，已禁用授权'
          : '无法确认受保护授权状态',
      reasonSummary:
        reason === 'unsupported'
          ? '返回状态缺少受支持平台标识，已按不可用处理并禁用授权。'
          : '状态读取失败或返回内容不符合协议预期，已按不可用处理并禁止发起授权。',
      nextSteps: getPlatformNextSteps(reason, platform),
    };
  }

  const { state, reason } = effectiveStatus;

  if (state === 'ready' && reason === 'ok') {
    const bound = Boolean(effectiveStatus.account);
    return {
      badgeLabel: bound ? '已绑定' : '未绑定',
      badgeTone: bound ? 'success' : 'info',
      platformLabel,
      bound,
      canAuthorize: true,
      reasonTitle: null,
      reasonSummary: bound
        ? '已关联本人 GitHub 账号，可用于发起本人 PR 批准；绑定不代表对特定仓库拥有批准权限，也不代表审批功能已启用。'
        : '受保护授权已就绪，尚未绑定本人 GitHub 账号。点击下方按钮将在受保护窗口启动授权。',
      nextSteps: [],
    };
  }

  if (state === 'locked') {
    const isHumanVerification = reason === 'human_verification_required';
    if (isInteractiveHumanVerificationReady(effectiveStatus)) {
      return {
        badgeLabel: '需真人核验',
        badgeTone: 'accent',
        platformLabel,
        bound: false,
        canAuthorize: true,
        reasonTitle: '需要系统级真人核验，可点击下方按钮发起',
        reasonSummary:
          '被动状态刷新不会主动弹出系统认证窗口。点击下方按钮将先触发本机系统级真人核验，核验通过后在受保护窗口中完成 GitHub 授权。',
        nextSteps: getInteractiveHumanVerificationSteps(platform),
      };
    }
    return {
      badgeLabel: isHumanVerification ? '需真人核验' : '已锁定',
      badgeTone: 'accent',
      platformLabel,
      bound: false,
      canAuthorize: false,
      reasonTitle: isHumanVerification
        ? '需要系统级真人核验，当前已锁定'
        : '受保护授权当前处于锁定状态',
      reasonSummary: isHumanVerification
        ? '尚未完成本机系统的真人身份核验，核验通过前已禁用授权与重认证。'
        : '受保护凭据服务当前未解锁，暂不可发起 GitHub 本人授权。',
      nextSteps: getPlatformNextSteps(
        isHumanVerification ? 'human_verification_required' : reason,
        platform,
      ),
    };
  }

  // state === 'unavailable'
  const reasonTitles: Record<GitHubAuthReason, string> = {
    unsupported: '当前版本暂未支持此平台的受保护授权',
    service_missing: '当前版本未检测到受保护凭据服务',
    isolation_unverified: '安全边界未通过校验，已禁用授权',
    human_verification_required: '缺少系统级真人核验，已禁用授权',
    unreachable: '暂时无法连接受保护凭据服务',
    ok: '当前受保护授权不可用',
  };

  const reasonSummaries: Record<GitHubAuthReason, string> = {
    unsupported: '当前桌面版本暂未在此平台开放受保护 GitHub 本人授权，已默认禁用。',
    service_missing: '受保护凭据服务未就绪或当前版本尚未提供，不会降级到普通本地文件存储。',
    isolation_unverified:
      '未能确认凭据处于受保护边界内（同用户本地文件或单一加密存储不足以放行），已禁用授权。',
    human_verification_required:
      '尚未完成系统级真人核验，核验就绪前已禁用 GitHub 本人授权。',
    unreachable: '暂时无法与受保护凭据服务通信，当前状态无法确认，已暂停授权操作。',
    ok: '受保护授权当前不可用，已暂停 GitHub 本人授权。',
  };

  return {
    badgeLabel: '不可用',
    badgeTone: reason === 'unreachable' ? 'danger' : 'neutral',
    platformLabel,
    bound: false,
    canAuthorize: false,
    reasonTitle: reasonTitles[reason],
    reasonSummary: reasonSummaries[reason],
    nextSteps: getPlatformNextSteps(reason, platform),
  };
}

export function getGitHubAuthActionFeedback(
  action: GitHubAuthAction,
  status: GitHubAuthRequestStatus,
): { tone: 'info' | 'neutral' | 'danger'; message: string; awaitingWindow: boolean } {
  if (action === 'cancel') {
    if (status === 'cancelled') {
      return {
        tone: 'neutral',
        message: '已取消本次受保护授权引导，已重新读取当前绑定状态。',
        awaitingWindow: false,
      };
    }
    if (status === 'unavailable') {
      return {
        tone: 'danger',
        message: '受保护授权服务当前不可用，未能发送取消请求，已重新读取状态。',
        awaitingWindow: false,
      };
    }
    return {
      tone: 'danger',
      message: '未能确认取消结果，已重新读取状态，请以最新状态为准。',
      awaitingWindow: false,
    };
  }

  const label = action === 'reauthenticate' ? '重新认证' : '本人授权';

  if (status === 'opened') {
    return {
      tone: 'info',
      message: `已启动受保护的 GitHub ${label}窗口（尚未完成绑定）。一次性验证地址与短码仅在受保护窗口中显示，完成后请点击「刷新状态」核对最新结果。`,
      awaitingWindow: true,
    };
  }

  if (status === 'cancelled') {
    return {
      tone: 'neutral',
      message: `本次 GitHub ${label}引导已取消，可随时重新发起。`,
      awaitingWindow: false,
    };
  }

  if (status === 'unavailable') {
    return {
      tone: 'danger',
      message: `受保护授权服务当前不可用，未能启动${label}窗口，已重新核对状态。`,
      awaitingWindow: false,
    };
  }

  return {
    tone: 'danger',
    message: `未能启动受保护的 GitHub ${label}窗口，请稍后重试或点击「刷新状态」恢复。`,
    awaitingWindow: false,
  };
}
