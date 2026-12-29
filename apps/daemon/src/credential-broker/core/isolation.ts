export type SupportedPlatform = 'linux' | 'darwin' | 'win32';

export type IsolationMode =
  | 'os-isolated'
  | 'same-user-file-permissions'
  | 'safe-storage-only'
  | 'in-process-test-fixture'
  | 'unisolated';

export type HighRiskOperation =
  | 'import_key'
  | 'rotate_key'
  | 'revoke_binding'
  | 'expand_scope'
  | 'change_trust_root';

export interface OsIsolationDesign {
  readonly platform: SupportedPlatform;
  readonly ipcTransport: string;
  readonly peerAuthPrimitive: string;
  readonly secretStorageBoundary: string;
  readonly highRiskVerificationPrimitive: string;
  readonly rejectedWeakBoundaries: readonly string[];
  readonly feasibilityNotes: string;
  readonly realHardwareVerified: false;
}

export interface IsolationEvidence {
  readonly platform: string;
  readonly mode: IsolationMode;
  readonly isRealOsIsolation: boolean;
  readonly peerAuthVerified: boolean;
  readonly secretStorageIsolated: boolean;
  readonly sameUserShellCannotBypass: boolean;
  readonly osVerificationStatus: 'verified' | 'unverified';
  readonly highRiskOsAuthVerified?: boolean;
  readonly probeSummary?: string;
}

export type IsolationDenialCode =
  | 'unsupported_platform'
  | 'test_fixture_not_real_isolation'
  | 'weak_same_user_file_permissions'
  | 'weak_safe_storage_only'
  | 'missing_os_isolation'
  | 'unverified_platform_isolation'
  | 'peer_auth_unverified'
  | 'secret_storage_not_isolated'
  | 'same_user_shell_bypass_possible'
  | 'high_risk_os_auth_required';

export type IsolationCheckResult =
  | {
    readonly allowed: true;
    readonly platform: SupportedPlatform;
    readonly mode: 'os-isolated';
    readonly highRiskVerified: boolean;
  }
  | {
    readonly allowed: false;
    readonly code: IsolationDenialCode;
    readonly reason: string;
    readonly remediation: string;
  };

export interface IsolationGuard {
  verify(options?: { readonly highRiskOperation?: HighRiskOperation }): IsolationCheckResult;
}

const OS_ISOLATION_DESIGNS: Readonly<Record<SupportedPlatform, OsIsolationDesign>> = Object.freeze({
  linux: Object.freeze({
    platform: 'linux',
    ipcTransport: 'Unix domain socket owned by dedicated broker principal (outside Agent writable paths)',
    peerAuthPrimitive: 'Kernel SO_PEERCRED (UID/GID/PID) + trusted host session attestation',
    secretStorageBoundary: 'Separate unprivileged broker user/mount namespace or systemd-creds isolated store (inaccessible to same-user Agent shell)',
    highRiskVerificationPrimitive: 'Polkit / PAM user verification outside Agent process tree',
    rejectedWeakBoundaries: Object.freeze([
      'same-user-file-permissions (chmod 0600 under same OS user)',
      'safe-storage-only (same-user keyring/libsecret accessible to Agent shell)',
      'loopback-only or self-reported PID/env',
    ]),
    feasibilityNotes: 'Feasible via dedicated helper user / systemd socket activation or user-namespace sandbox; requires Linux real-host verification before enabling.',
    realHardwareVerified: false,
  }),
  darwin: Object.freeze({
    platform: 'darwin',
    ipcTransport: 'Dedicated XPC service or LaunchAgent Mach service with restricted entitlements',
    peerAuthPrimitive: 'Kernel audit_token_t + code signature / team-ID verification',
    secretStorageBoundary: 'Keychain access group restricted to signed broker binary (not shared with Agent or Electron renderer)',
    highRiskVerificationPrimitive: 'LocalAuthentication (Touch ID / system password) bound to broker prompt',
    rejectedWeakBoundaries: Object.freeze([
      'same-user-file-permissions',
      'safe-storage-only (Electron safeStorage shared across same-user processes)',
      'frontend-flag or self-reported process metadata',
    ]),
    feasibilityNotes: 'Feasible via signed XPC helper and Keychain access groups; requires macOS code-signing and real-host verification before enabling.',
    realHardwareVerified: false,
  }),
  win32: Object.freeze({
    platform: 'win32',
    ipcTransport: 'Named Pipe with explicit DACL restricting client SIDs',
    peerAuthPrimitive: 'GetNamedPipeClientProcessId + kernel client token SID / integrity-level verification',
    secretStorageBoundary: 'Dedicated broker Windows Service or AppContainer/restricted-token DPAPI scope isolated from same-user Agent shell',
    highRiskVerificationPrimitive: 'Windows Hello (UserConsentVerifier) / CredUI system verification',
    rejectedWeakBoundaries: Object.freeze([
      'same-user-file-permissions (NTFS ACL for same interactive user)',
      'safe-storage-only (same-user DPAPI accessible to any child shell)',
      'agent-text or self-reported client identity',
    ]),
    feasibilityNotes: 'Feasible via Windows Service or AppContainer Named Pipe broker; requires Windows real-host verification before enabling.',
    realHardwareVerified: false,
  }),
});

export function isSupportedPlatform(platform: string): platform is SupportedPlatform {
  return platform === 'linux' || platform === 'darwin' || platform === 'win32';
}

export function getOsIsolationDesign(platform: SupportedPlatform): OsIsolationDesign {
  return OS_ISOLATION_DESIGNS[platform];
}

export function describePlatformIsolationDesigns(): readonly OsIsolationDesign[] {
  return [
    OS_ISOLATION_DESIGNS.linux,
    OS_ISOLATION_DESIGNS.darwin,
    OS_ISOLATION_DESIGNS.win32,
  ];
}

/**
 * Evaluates whether the runtime environment satisfies real OS-level credential isolation.
 * Strictly fail-closed: rejects same-user file permissions, safeStorage-only, unverified
 * platforms, and in-process test fixtures.
 */
export function verifyIsolationBoundary(
  evidence: IsolationEvidence | undefined,
  options?: { readonly highRiskOperation?: HighRiskOperation },
): IsolationCheckResult {
  if (!evidence) {
    return {
      allowed: false,
      code: 'missing_os_isolation',
      reason: '缺少隔离凭据服务边界，已默认禁用托管能力',
      remediation: '请先部署并核验对应操作系统的独立凭据隔离服务',
    };
  }

  if (!isSupportedPlatform(evidence.platform)) {
    return {
      allowed: false,
      code: 'unsupported_platform',
      reason: '当前操作系统不在已定义的隔离支持范围内，已禁用凭据托管',
      remediation: '仅支持经核验的 Windows、Linux 或 macOS 隔离凭据服务',
    };
  }

  if (evidence.mode === 'in-process-test-fixture' || !evidence.isRealOsIsolation) {
    return {
      allowed: false,
      code: 'test_fixture_not_real_isolation',
      reason: '同进程测试夹具不构成真实系统隔离，禁止用于启用凭据托管',
      remediation: '请接入真实独立进程与系统级隔离凭据服务后再启用',
    };
  }

  if (evidence.mode === 'same-user-file-permissions') {
    return {
      allowed: false,
      code: 'weak_same_user_file_permissions',
      reason: '同一系统用户下仅靠文件权限无法隔离 Agent 子进程，已拒绝启用',
      remediation: OS_ISOLATION_DESIGNS[evidence.platform].secretStorageBoundary,
    };
  }

  if (evidence.mode === 'safe-storage-only') {
    return {
      allowed: false,
      code: 'weak_safe_storage_only',
      reason: '单独依赖 safeStorage 无法阻止同用户进程绕过，已拒绝启用',
      remediation: OS_ISOLATION_DESIGNS[evidence.platform].secretStorageBoundary,
    };
  }

  if (evidence.mode !== 'os-isolated') {
    return {
      allowed: false,
      code: 'missing_os_isolation',
      reason: '未检测到有效的系统级凭据隔离边界，已禁用托管能力',
      remediation: OS_ISOLATION_DESIGNS[evidence.platform].ipcTransport,
    };
  }

  if (evidence.osVerificationStatus !== 'verified') {
    return {
      allowed: false,
      code: 'unverified_platform_isolation',
      reason: '当前平台的隔离边界尚未通过实机可行性核验，已默认禁用',
      remediation: OS_ISOLATION_DESIGNS[evidence.platform].feasibilityNotes,
    };
  }

  if (!evidence.peerAuthVerified) {
    return {
      allowed: false,
      code: 'peer_auth_unverified',
      reason: '缺少内核级对端进程身份核验，拒绝信任自报进程身份',
      remediation: OS_ISOLATION_DESIGNS[evidence.platform].peerAuthPrimitive,
    };
  }

  if (!evidence.secretStorageIsolated) {
    return {
      allowed: false,
      code: 'secret_storage_not_isolated',
      reason: '凭据存储未与 Daemon/Agent 运行环境隔离，已拒绝启用',
      remediation: OS_ISOLATION_DESIGNS[evidence.platform].secretStorageBoundary,
    };
  }

  if (!evidence.sameUserShellCannotBypass) {
    return {
      allowed: false,
      code: 'same_user_shell_bypass_possible',
      reason: '尚未验证同用户 Shell/子进程无法绕过凭据隔离服务，已拒绝启用',
      remediation: '请完成同用户子进程与 Shell 绕过拦截验证后再启用',
    };
  }

  if (options?.highRiskOperation && evidence.highRiskOsAuthVerified !== true) {
    return {
      allowed: false,
      code: 'high_risk_os_auth_required',
      reason: '高风险凭据操作需要系统级验证，当前未通过验证已拒绝',
      remediation: OS_ISOLATION_DESIGNS[evidence.platform].highRiskVerificationPrimitive,
    };
  }

  return {
    allowed: true,
    platform: evidence.platform,
    mode: 'os-isolated',
    highRiskVerified: evidence.highRiskOsAuthVerified === true,
  };
}

/**
 * Default fail-closed probe for the current host. Until a real OS-level isolated
 * broker daemon is provisioned and verified on Windows/Linux/macOS, this probe
 * intentionally reports unverified isolation so the broker stays disabled.
 */
export function createDefaultFailClosedIsolationGuard(
  platform: string = process.platform,
): IsolationGuard {
  const evidence: IsolationEvidence = Object.freeze({
    platform,
    mode: 'unisolated',
    isRealOsIsolation: false,
    peerAuthVerified: false,
    secretStorageIsolated: false,
    sameUserShellCannotBypass: false,
    osVerificationStatus: 'unverified',
    probeSummary: 'No verified OS-level credential isolation service provisioned',
  });
  return {
    verify(options) {
      return verifyIsolationBoundary(evidence, options);
    },
  };
}

/**
 * Explicitly marks an in-process test fixture as NOT real OS isolation.
 * Passing this evidence to verifyIsolationBoundary() will always be rejected.
 */
export function createInProcessFixtureEvidence(
  platform: SupportedPlatform = 'linux',
): IsolationEvidence {
  return Object.freeze({
    platform,
    mode: 'in-process-test-fixture',
    isRealOsIsolation: false,
    peerAuthVerified: false,
    secretStorageIsolated: false,
    sameUserShellCannotBypass: false,
    osVerificationStatus: 'unverified',
    probeSummary: 'In-process test fixture only; never real OS isolation',
  });
}
