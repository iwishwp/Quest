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
      providerLabel: 'macOS Keychain（系统钥匙串）',
      detail: encryptionAvailable
        ? '系统钥匙串可用；私有仓库认证将交由本机 Git Credential Helper 或 SSH Agent 处理。'
        : '当前会话无法访问 macOS Keychain；请先在系统环境配置 Git 凭据助手或 SSH 密钥。',
    };
  }
  if (platform === 'win32') {
    return {
      platform,
      encryptionAvailable,
      providerLabel: 'Windows 凭据管理器（DPAPI / Git Credential Manager）',
      detail: encryptionAvailable
        ? 'Windows 系统凭据加密可用；私有仓库认证将复用本机 Git Credential Manager 或 SSH Agent。'
        : '当前会话无法访问 Windows 系统凭据加密；请确认 Git Credential Manager 或 SSH Agent 可用。',
    };
  }
  return {
    platform,
    encryptionAvailable,
    providerLabel: 'Linux Secret Service（libsecret / KWallet）',
    detail: encryptionAvailable
      ? 'Linux 系统凭据服务可用；私有仓库认证将复用本机 Git 凭据助手或 SSH Agent。'
      : '当前会话未检测到已解锁的系统凭据服务（Secret Service）；请配置 git-credential-libsecret 或 SSH Agent。',
  };
}
