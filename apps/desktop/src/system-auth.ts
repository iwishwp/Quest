export interface DesktopSystemAuthStatus {
  platform: NodeJS.Platform;
  encryptionAvailable: boolean;
  providerLabel: string;
  detail: string;
}

export function buildDesktopSystemAuthStatus(
  platform: NodeJS.Platform,
  encryptionAvailable: boolean,
): DesktopSystemAuthStatus {
  if (platform === 'darwin') {
    return {
      platform,
      encryptionAvailable,
      providerLabel: 'macOS Keychain（系统安全存储）',
      detail: encryptionAvailable
        ? '仅检测到操作系统安全存储（safeStorage）可用，不代表本机 Git 凭据或 SSH 密钥已配置；克隆私有仓库前请确认 osxkeychain 或 ssh-agent 已就绪。'
        : '当前会话无法访问 macOS Keychain 安全存储；请先在本机配置 Git 凭据助手或 SSH 密钥，Quest 不收集明文密码。',
    };
  }
  if (platform === 'win32') {
    return {
      platform,
      encryptionAvailable,
      providerLabel: 'Windows 凭据加密（DPAPI）',
      detail: encryptionAvailable
        ? '仅检测到 Windows 系统安全存储（safeStorage）可用，不代表本机 Git Credential Manager 或 SSH 密钥已配置；克隆私有仓库前请先确认 Git 凭据已就绪。'
        : '当前会话无法访问 Windows 系统安全存储；请确认已配置 Git Credential Manager 或 SSH Agent，Quest 不收集明文密码。',
    };
  }
  return {
    platform,
    encryptionAvailable,
    providerLabel: 'Linux Secret Service（libsecret / KWallet）',
    detail: encryptionAvailable
      ? '仅检测到 Linux 系统安全存储（safeStorage）可用，不代表本机 Git 凭据助手或 SSH 密钥已配置；克隆私有仓库前请先确认 git-credential-libsecret 或 ssh-agent 已就绪。'
      : '当前会话未检测到已解锁的系统安全存储（Secret Service）；请配置 git-credential-libsecret 或 SSH Agent，Quest 不提供明文密码输入。',
  };
}
