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

export interface GitHubAuthSnapshot {
  bridgeKind: GitHubBridgeKind;
  status: GitHubAuthStatus;
  readFailed: boolean;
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

export function normalizePlatform(platform?: unknown): NormalizedPlatform {
  if (typeof platform !== 'string') return 'unknown';
  const lowered = platform.trim().toLowerCase();
  if (lowered === 'win32' || lowered === 'windows') return 'win32';
  if (lowered === 'darwin' || lowered === 'macos' || lowered === 'osx') return 'darwin';
  if (lowered === 'linux') return 'linux';
  return 'unknown';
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

export function normalizeGitHubAuthStatus(
  raw: unknown,
  fallbackPlatform?: string,
): { status: GitHubAuthStatus; valid: boolean } {
  const defaultPlatform = normalizePlatform(fallbackPlatform);
  if (!raw || typeof raw !== 'object') {
    return {
      valid: false,
      status: {
        platform: defaultPlatform,
        state: 'unavailable',
        reason: 'unreachable',
        repositories: [],
      },
    };
  }

  const candidate = raw as Record<string, unknown>;
  const platform =
    typeof candidate.platform === 'string' && candidate.platform.trim()
      ? normalizePlatform(candidate.platform)
      : defaultPlatform;

  if (
    typeof candidate.state !== 'string' ||
    !VALID_STATES.has(candidate.state as GitHubAuthState) ||
    typeof candidate.reason !== 'string' ||
    !VALID_REASONS.has(candidate.reason as GitHubAuthReason)
  ) {
    return {
      valid: false,
      status: {
        platform,
        state: 'unavailable',
        reason: 'unreachable',
        repositories: [],
      },
    };
  }

  const rawState = candidate.state as GitHubAuthState;
  const rawReason = candidate.reason as GitHubAuthReason;

  // Fail closed: state === 'ready' is only valid when reason === 'ok'.
  if (rawState === 'ready' && rawReason !== 'ok') {
    return {
      valid: false,
      status: {
        platform,
        state: 'unavailable',
        reason: rawReason,
        repositories: [],
      },
    };
  }

  // Never expose stale account/repository bindings unless ready + ok.
  if (rawState !== 'ready' || rawReason !== 'ok') {
    return {
      valid: true,
      status: {
        platform,
        state: rawState,
        reason: rawReason,
        repositories: [],
      },
    };
  }

  const account =
    typeof candidate.account === 'string' && candidate.account.trim()
      ? candidate.account.trim()
      : undefined;

  const repositories: string[] = [];
  if (Array.isArray(candidate.repositories)) {
    const seen = new Set<string>();
    for (const item of candidate.repositories) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      repositories.push(trimmed);
    }
  }

  return {
    valid: true,
    status: {
      platform,
      state: 'ready',
      reason: 'ok',
      ...(account ? { account } : {}),
      repositories,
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
    const { status, valid } = normalizeGitHubAuthStatus(raw, bridge?.platform);
    return {
      bridgeKind: 'desktop',
      readFailed: !valid,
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

export function isGitHubAuthBound(status: GitHubAuthStatus): boolean {
  return status.state === 'ready' && status.reason === 'ok' && Boolean(status.account);
}

export function canStartGitHubAuthorization(snapshot: GitHubAuthSnapshot): boolean {
  return (
    snapshot.bridgeKind === 'desktop' &&
    !snapshot.readFailed &&
    snapshot.status.state === 'ready' &&
    snapshot.status.reason === 'ok'
  );
}

function getPlatformNextSteps(
  reason: GitHubAuthReason,
  platform: NormalizedPlatform,
): string[] {
  if (reason === 'service_missing') {
    if (platform === 'win32') {
      return [
        '安装并启动 Quest Windows OS 隔离凭据服务（运行于独立隔离服务身份）。',
        '确认服务启动后，返回此处点击「刷新状态」重新核验。',
      ];
    }
    if (platform === 'darwin') {
      return [
        '安装并启动 Quest macOS OS 隔离凭据辅助服务（独立系统隔离边界）。',
        '确认服务运行后，返回此处点击「刷新状态」重新核验。',
      ];
    }
    if (platform === 'linux') {
      return [
        '安装并启动 Quest Linux OS 隔离凭据守护服务（运行于独立系统用户隔离边界）。',
        '确认服务套接字就绪后，返回此处点击「刷新状态」重新核验。',
      ];
    }
    return [
      '请按对应平台（Windows / Linux / macOS）文档安装并启动 Quest OS 隔离凭据服务。',
      '服务运行后点击「刷新状态」重新读取隔离状态。',
    ];
  }

  if (reason === 'isolation_unverified') {
    if (platform === 'win32') {
      return [
        '核对 Quest Windows 隔离凭据服务的独立账户与访问控制策略，确保同用户普通进程与 Agent 无法读取凭据存储。',
        '完成修复后重启隔离服务，并点击「刷新状态」重新校验。',
      ];
    }
    if (platform === 'darwin') {
      return [
        '核对 Quest macOS 隔离凭据辅助服务的独立系统边界与签名校验，确保 Agent 与普通渲染进程无法访问凭据存储。',
        '完成修复后重启隔离服务，并点击「刷新状态」重新校验。',
      ];
    }
    if (platform === 'linux') {
      return [
        '核对 Quest Linux 隔离凭据服务是否运行在独立隔离用户/沙箱下（同用户文件权限或单一 safeStorage 不构成隔离）。',
        '完成修复后重启隔离服务，并点击「刷新状态」重新校验。',
      ];
    }
    return [
      '检查当前平台的 OS 隔离边界配置，确保 Agent 与普通进程无法通过文件或环境变量读取凭据。',
      '修复隔离边界后点击「刷新状态」重新核验。',
    ];
  }

  if (reason === 'human_verification_required') {
    if (platform === 'win32') {
      return [
        '在 Windows 系统中启用并完成 Windows Hello 或系统锁屏级真人核验。',
        '完成系统核验解锁后，点击「刷新状态」重新读取服务状态。',
      ];
    }
    if (platform === 'darwin') {
      return [
        '在 macOS 系统中启用并完成 Touch ID 或系统密码级真人核验。',
        '完成系统核验解锁后，点击「刷新状态」重新读取服务状态。',
      ];
    }
    if (platform === 'linux') {
      return [
        '确认当前 Linux 桌面会话处于已解锁真人会话，并完成系统级认证（如 Polkit 或锁屏认证）。',
        '完成系统核验后，点击「刷新状态」重新读取服务状态。',
      ];
    }
    return [
      '请先完成当前操作系统的系统级真人核验（Windows Hello / macOS Touch ID / Linux Polkit 或锁屏认证）。',
      '核验通过后点击「刷新状态」继续。',
    ];
  }

  if (reason === 'unreachable') {
    if (platform === 'win32') {
      return [
        '检查 Quest Windows 隔离凭据服务是否仍在运行且未被本机安全策略阻断。',
        '恢复连接后点击「刷新状态」重试读取。',
      ];
    }
    if (platform === 'darwin') {
      return [
        '检查 Quest macOS 隔离凭据辅助服务是否仍在运行且本机通道畅通。',
        '恢复连接后点击「刷新状态」重试读取。',
      ];
    }
    if (platform === 'linux') {
      return [
        '检查 Quest Linux 隔离凭据服务进程及本机通信通道是否正常运行。',
        '恢复连接后点击「刷新状态」重试读取。',
      ];
    }
    return [
      '确认本机隔离凭据服务正在运行且可响应状态查询。',
      '恢复后点击「刷新状态」重新读取。',
    ];
  }

  // unsupported
  if (platform === 'win32') {
    return [
      '请确认使用支持 OS 隔离凭据服务的 Quest Windows 桌面端版本。',
      '升级并完成隔离环境准备后点击「刷新状态」。',
    ];
  }
  if (platform === 'darwin') {
    return [
      '请确认使用支持 OS 隔离凭据服务的 Quest macOS 桌面端版本。',
      '升级并完成隔离环境准备后点击「刷新状态」。',
    ];
  }
  if (platform === 'linux') {
    return [
      '请确认使用支持 OS 隔离凭据服务的 Quest Linux 桌面端版本及受支持的桌面会话环境。',
      '完成环境准备后点击「刷新状态」。',
    ];
  }
  return [
    '请在受支持的 Windows、Linux 或 macOS Quest 桌面端中启用 OS 隔离凭据服务。',
    '环境就绪后点击「刷新状态」。',
  ];
}

export function describeGitHubAuthStatus(snapshot: GitHubAuthSnapshot): GitHubAuthPresentation {
  const platform = normalizePlatform(snapshot.status.platform);
  const platformLabel = getPlatformDisplayLabel(platform);

  if (snapshot.bridgeKind === 'web') {
    return {
      badgeLabel: '不可用',
      badgeTone: 'neutral',
      platformLabel: '普通浏览器',
      bound: false,
      canAuthorize: false,
      reasonTitle: '当前为普通 Web 浏览器，缺少桌面受保护桥接',
      reasonSummary:
        '普通网页会话不具备 OS 级凭据隔离边界，已禁用 GitHub 本人授权。请勿在网页中粘贴任何个人令牌或私钥。',
      nextSteps: [
        '改用 Quest 桌面端（Windows / Linux / macOS）打开当前工作台。',
        '在桌面端确认 OS 隔离凭据服务就绪后，再发起 GitHub 本人授权。',
      ],
    };
  }

  if (snapshot.bridgeKind === 'legacy_bridge') {
    return {
      badgeLabel: '不可用',
      badgeTone: 'neutral',
      platformLabel,
      bound: false,
      canAuthorize: false,
      reasonTitle: '当前桌面端桥接版本过旧',
      reasonSummary:
        '检测到旧版 Quest 桌面桥接，缺少受保护的 GitHub 本人授权接口，已禁用授权操作。',
      nextSteps: [
        `请升级 ${platformLabel} 上的 Quest 桌面端至包含隔离凭据桥接的版本并重启应用。`,
        '重启后重新打开设置并点击「刷新状态」确认。',
      ],
    };
  }

  if (snapshot.readFailed) {
    return {
      badgeLabel: '不可用',
      badgeTone: 'danger',
      platformLabel,
      bound: false,
      canAuthorize: false,
      reasonTitle: '无法从隔离服务读取 GitHub 授权状态',
      reasonSummary:
        '状态查询失败或返回异常，已按不可用处理并暂停授权操作，避免误报绑定状态。',
      nextSteps: getPlatformNextSteps('unreachable', platform),
    };
  }

  const { state, reason } = snapshot.status;

  if (state === 'ready' && reason === 'ok') {
    const bound = isGitHubAuthBound(snapshot.status);
    return {
      badgeLabel: bound ? '已绑定' : '未绑定',
      badgeTone: bound ? 'success' : 'info',
      platformLabel,
      bound,
      canAuthorize: true,
      reasonTitle: null,
      reasonSummary: bound
        ? '隔离凭据服务已验证当前真人会话与系统隔离边界，可用于本人 PR 审批与合入。'
        : '隔离凭据服务已就绪，尚未绑定 GitHub 本人账号。点击下方按钮将在受保护窗口启动授权。',
      nextSteps: [],
    };
  }

  if (state === 'locked') {
    const isHumanVerification = reason === 'human_verification_required';
    return {
      badgeLabel: isHumanVerification ? '需真人核验' : '已锁定',
      badgeTone: 'accent',
      platformLabel,
      bound: false,
      canAuthorize: false,
      reasonTitle: isHumanVerification
        ? '缺少系统级真人核验，当前已锁定'
        : '隔离凭据服务当前处于锁定状态',
      reasonSummary: isHumanVerification
        ? '隔离服务尚未确认当前为已解锁的系统真人会话，已禁用授权与重认证。'
        : '隔离凭据服务当前未解锁，暂不可发起 GitHub 本人授权。',
      nextSteps: getPlatformNextSteps(
        isHumanVerification ? 'human_verification_required' : reason,
        platform,
      ),
    };
  }

  // state === 'unavailable'
  const reasonTitles: Record<GitHubAuthReason, string> = {
    unsupported: '当前平台或运行方式暂不支持隔离授权',
    service_missing: '未检测到 OS 隔离凭据服务',
    isolation_unverified: 'OS 隔离边界未通过校验',
    human_verification_required: '缺少系统级真人核验',
    unreachable: '隔离凭据服务暂时无法连接',
    ok: '当前隔离授权服务不可用',
  };

  const reasonSummaries: Record<GitHubAuthReason, string> = {
    unsupported: '当前桌面运行环境未满足隔离凭据服务要求，已默认禁用 GitHub 本人授权。',
    service_missing: '未发现正在运行的 OS 隔离凭据服务，不会降级到普通本地文件或前端存储。',
    isolation_unverified:
      '未能确认独立的 OS 级隔离边界（同用户文件权限或单一 safeStorage 不构成隔离），已禁用授权。',
    human_verification_required:
      '系统级真人核验缺失或未启用，核验就绪前已禁用 GitHub 本人授权。',
    unreachable: '暂时无法与隔离凭据服务通信，当前状态无法确认，已暂停授权操作。',
    ok: '隔离凭据服务当前不可用，已暂停 GitHub 本人授权。',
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
        message: '已取消本次受保护授权引导，已重新向隔离服务确认当前绑定状态。',
        awaitingWindow: false,
      };
    }
    if (status === 'unavailable') {
      return {
        tone: 'danger',
        message: '隔离服务当前不可用，未能发送取消请求，已重新读取服务状态。',
        awaitingWindow: false,
      };
    }
    return {
      tone: 'danger',
      message: '未能确认取消结果，已重新读取隔离服务状态，请以最新状态为准。',
      awaitingWindow: false,
    };
  }

  const label = action === 'reauthenticate' ? '重新认证' : '本人授权';

  if (status === 'opened') {
    return {
      tone: 'info',
      message: `已启动受保护的 GitHub ${label}窗口（尚未完成绑定）。一次性验证地址与短码仅在受保护窗口中显示，完成后请点击「刷新状态」以隔离服务最新读取为准。`,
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
      message: `隔离授权服务当前不可用，未能启动受保护${label}窗口，已重新核对状态。`,
      awaitingWindow: false,
    };
  }

  return {
    tone: 'danger',
    message: `未能启动受保护的 GitHub ${label}窗口，请稍后重试或点击「刷新状态」恢复。`,
    awaitingWindow: false,
  };
}
