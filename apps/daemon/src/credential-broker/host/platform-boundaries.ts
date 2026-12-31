/**
 * Cross-platform isolation + OS human-verification boundary descriptors.
 *
 * Purpose: give Track B (Bot isolation), Track C (desktop/web merge) and reviewers a
 * single machine-readable source for what each platform currently enforces, what is
 * still a gap, which adapter seam must be wired next, and how to verify it on real
 * hardware. Every platform stays fail-closed (`enabled: false`) until real-host
 * verification evidence exists; nothing here can enable credential custody.
 */

export type PlatformBoundaryKey = 'linux' | 'win32' | 'darwin';

export type BoundaryComponentStatus =
  /** Implemented and exercised in unprivileged synthetic/sandbox tests only. */
  | 'implemented_synthetic_verified'
  /** Adapter seam/contract defined; native implementation pending. */
  | 'boundary_defined'
  /** Not started. */
  | 'not_started';

export interface BoundaryComponent {
  readonly id:
    | 'service_principal'
    | 'ipc_peer_auth'
    | 'trusted_desktop_host'
    | 'same_user_spoofing_defense'
    | 'human_verification_routine'
    | 'human_verification_high_risk'
    | 'protected_prompt'
    | 'secret_persistence'
    | 'controlled_upstream_transport';
  readonly primitive: string;
  readonly status: BoundaryComponentStatus;
  readonly module?: string;
}

export interface PlatformIsolationBoundary {
  readonly platform: PlatformBoundaryKey;
  /** Always false until real-host verification evidence is recorded. */
  readonly enabled: false;
  readonly realOsVerified: false;
  readonly components: readonly BoundaryComponent[];
  readonly nextWiring: readonly string[];
  readonly realHostVerification: readonly string[];
  readonly knownGaps: readonly string[];
}

const LINUX_BOUNDARY: PlatformIsolationBoundary = Object.freeze({
  platform: 'linux',
  enabled: false,
  realOsVerified: false,
  components: Object.freeze<BoundaryComponent[]>([
    { id: 'service_principal', primitive: '独立非特权系统服务账号（serverUid !== clientUid，客户端固定 expectServerUid）', status: 'implemented_synthetic_verified', module: 'linux-peercred.ts' },
    { id: 'ipc_peer_auth', primitive: 'Unix socket 双向内核 SO_PEERCRED（预置原生 helper）', status: 'implemented_synthetic_verified', module: 'native/linux-peercred-helper.c' },
    { id: 'trusted_desktop_host', primitive: '/proc 父进程固定路径 + pid/starttime 主体 + logind 本地图形活跃未锁屏会话', status: 'implemented_synthetic_verified', module: 'linux-session-attestation.ts' },
    { id: 'same_user_spoofing_defense', primitive: 'TracerPid、Shell 父进程、Agent/SSH cgroup 阻断；同 UID Agent 残余风险默认禁用', status: 'implemented_synthetic_verified', module: 'linux-session-attestation.ts' },
    { id: 'human_verification_routine', primitive: 'Polkit pkcheck --process pid,start,uid（被动不弹窗，短 TTL 缓存）或 PAM 验证器', status: 'implemented_synthetic_verified', module: 'linux-human-verification.ts' },
    { id: 'human_verification_high_risk', primitive: 'Polkit 高风险 action（auth_admin_keep 关闭），每次新鲜核验', status: 'implemented_synthetic_verified', module: 'linux-human-verification.ts' },
    { id: 'protected_prompt', primitive: '预置 root 所有、不可组写的提示程序，仅经 stdin 交付短码', status: 'implemented_synthetic_verified', module: 'protected-prompt.ts' },
    { id: 'secret_persistence', primitive: 'AES-256-GCM 加密存储，主密钥来自 systemd LoadCredential 或 0600 服务账号文件', status: 'implemented_synthetic_verified', module: 'protected-token-store.ts' },
    { id: 'controlled_upstream_transport', primitive: 'GitHub Device Flow 端点白名单，禁重定向/缓存，默认关闭', status: 'implemented_synthetic_verified', module: 'github-device-transport.ts' },
  ]),
  nextWiring: Object.freeze([
    '运维按部署指南创建 quest-broker 服务账号、0700 凭据目录、socket 目录与 systemd 单元（需人工授权，不由 Quest 自动执行）。',
    '安装 Polkit action 策略文件与可选 PAM 服务定义，预置受信提示程序与原生 helper。',
    '桌面主进程（B 线）以固定路径启动 helper，并在 C 线合入后经 desktop-client 读取状态。',
    'Agent 进程改为独立 UID 或沙盒后，才可开启 --agents-separate-uid；否则只能在 Polkit/PAM 兜底下显式 opt-in。',
  ]),
  realHostVerification: Object.freeze([
    '以服务账号运行 broker，确认桌面用户 Shell 无法读取凭据目录与主密钥。',
    '从同 UID 普通 Shell、ssh 会话、Agent cgroup 调用 helper，确认全部被拒绝。',
    '锁屏、切换用户、远程会话下确认状态变为 unavailable 且在途授权被丢弃。',
    '真实 Polkit agent 下确认 connect 弹出系统认证，被动查询不弹窗，高风险操作每次弹窗。',
    '使用真实 Quest App Client ID 走一次 Device Flow，确认短码只出现在受保护提示中，日志/错误无秘密。',
  ]),
  knownGaps: Object.freeze([
    '尚无真实系统服务账号/systemd/Polkit 实机验证；所有结论来自非特权临时沙盒与合成平台夹具。',
    '同 UID Agent 可 ptrace 或替换桌面进程的风险只能通过独立 Agent UID/沙盒根治；未隔离时默认禁用。',
    '/proc 读取与 loginctl 查询存在 TOCTOU 窗口，依赖 pid+starttime 与轮询前复核缓解，未完全消除。',
    'hidepid=2 挂载下 broker 无法读取对端 /proc，此时一律拒绝（需将服务账号加入 proc gid）。',
    '同 UID 进程可用桌面可执行文件本身（ELECTRON_RUN_AS_NODE / --inspect）通过父进程路径校验；必须关闭 Electron RunAsNode、NodeCliInspect、NodeOptions fuses，broker 无法读取他 UID 进程环境自行识别。',
    'broker 以服务账号对他用户进程调用 pkcheck 的 Polkit 授权要求未经实机确认。',
  ]),
});

const WINDOWS_BOUNDARY: PlatformIsolationBoundary = Object.freeze({
  platform: 'win32',
  enabled: false,
  realOsVerified: false,
  components: Object.freeze<BoundaryComponent[]>([
    { id: 'service_principal', primitive: '独立 Windows Service 虚拟账号（NT SERVICE\\QuestCredentialBroker）', status: 'boundary_defined' },
    { id: 'ipc_peer_auth', primitive: '命名管道显式 DACL + PIPE_REJECT_REMOTE_CLIENTS + GetNamedPipeClientProcessId + ImpersonateNamedPipeClient 读取令牌 SID/完整性级别', status: 'boundary_defined', module: 'platform-adapters.ts' },
    { id: 'trusted_desktop_host', primitive: 'QueryFullProcessImageName 固定安装路径 + Authenticode 签名发布者校验 + WTS 会话 ID 为活动控制台会话', status: 'boundary_defined' },
    { id: 'same_user_spoofing_defense', primitive: '拒绝非签名/非安装路径进程、调试中进程（CheckRemoteDebuggerPresent）与非交互会话', status: 'boundary_defined' },
    { id: 'human_verification_routine', primitive: 'Windows Hello UserConsentVerifier（由桌面进程前台触发，结果需服务端验证签名挑战）', status: 'boundary_defined' },
    { id: 'human_verification_high_risk', primitive: 'Windows Hello / CredUIPromptForWindowsCredentials 每次新鲜核验', status: 'boundary_defined' },
    { id: 'protected_prompt', primitive: '服务端经安全桌面或签名提示进程展示短码', status: 'not_started' },
    { id: 'secret_persistence', primitive: '服务账号作用域 DPAPI（CryptProtectData 机器/服务上下文）', status: 'boundary_defined' },
    { id: 'controlled_upstream_transport', primitive: '复用 github-device-transport 白名单', status: 'implemented_synthetic_verified', module: 'github-device-transport.ts' },
  ]),
  nextWiring: Object.freeze([
    '实现 Windows 原生 helper（命名管道服务端/客户端），输出与 Linux helper 相同的 JSON 帧，以便复用 broker-host 协议。',
    '在 createWindowsNamedPipeHostAdapter 中接入 helper 传输，校验服务端 SID 固定为服务虚拟账号。',
    '提供 Windows 版 SessionAttestor 与 HumanVerificationProvider，实现与 Linux 相同的接口。',
  ]),
  realHostVerification: Object.freeze([
    '在 Windows 实机以服务账号运行 broker，确认交互用户进程无法读取 DPAPI 存储。',
    '同用户 PowerShell/Agent 进程连接管道应被 DACL 或签名校验拒绝。',
    'Windows Hello 取消/失败时状态保持 locked；锁屏后在途授权被丢弃。',
  ]),
  knownGaps: Object.freeze([
    '未实现原生 helper，无 Windows 实机或 CI 验证；当前始终返回 service_missing / isolation_unverified。',
    'UserConsentVerifier 结果在客户端进程内产生，需额外设计服务端可验证的挑战签名，避免同用户进程伪造。',
  ]),
});

const MACOS_BOUNDARY: PlatformIsolationBoundary = Object.freeze({
  platform: 'darwin',
  enabled: false,
  realOsVerified: false,
  components: Object.freeze<BoundaryComponent[]>([
    { id: 'service_principal', primitive: '签名 LaunchDaemon（独立 _questbroker 用户）或 SMAppService 注册的特权外 XPC 服务', status: 'boundary_defined' },
    { id: 'ipc_peer_auth', primitive: 'XPC 连接 audit_token_t + SecCodeCopyGuestWithAttributes 校验 Team ID / 签名要求', status: 'boundary_defined', module: 'platform-adapters.ts' },
    { id: 'trusted_desktop_host', primitive: '代码签名要求（anchor apple generic + Team ID + bundle id）+ 运行时加固', status: 'boundary_defined' },
    { id: 'same_user_spoofing_defense', primitive: '拒绝未签名、get-task-allow、被调试或签名不匹配进程', status: 'boundary_defined' },
    { id: 'human_verification_routine', primitive: 'LocalAuthentication LAContext（deviceOwnerAuthentication）由服务端发起', status: 'boundary_defined' },
    { id: 'human_verification_high_risk', primitive: 'LAContext biometryCurrentSet / 系统密码，每次新鲜核验', status: 'boundary_defined' },
    { id: 'protected_prompt', primitive: '服务端签名 UI 进程展示短码', status: 'not_started' },
    { id: 'secret_persistence', primitive: '服务专用 Keychain Access Group（仅 broker 签名可访问）', status: 'boundary_defined' },
    { id: 'controlled_upstream_transport', primitive: '复用 github-device-transport 白名单', status: 'implemented_synthetic_verified', module: 'github-device-transport.ts' },
  ]),
  nextWiring: Object.freeze([
    '实现签名 XPC 服务与客户端桥接（Swift/ObjC），输出与 Linux helper 相同的 JSON 帧。',
    '在 createMacOsXpcHostAdapter 中接入 XPC 传输，并实现 macOS 版 SessionAttestor 与 HumanVerificationProvider。',
  ]),
  realHostVerification: Object.freeze([
    '在签名构建下确认未签名/重签名客户端被拒绝。',
    '同用户终端进程无法读取 broker Keychain 条目。',
    'Touch ID 取消/失败时保持 locked；锁屏后在途授权被丢弃。',
  ]),
  knownGaps: Object.freeze([
    '缺少 Apple 开发者签名与公证环境，无 macOS 实机或 CI 验证；当前始终返回 service_missing / isolation_unverified。',
  ]),
});

export function describePlatformIsolationBoundaries(): readonly PlatformIsolationBoundary[] {
  return Object.freeze([LINUX_BOUNDARY, WINDOWS_BOUNDARY, MACOS_BOUNDARY]);
}

export function getPlatformIsolationBoundary(platform: string): PlatformIsolationBoundary | undefined {
  return describePlatformIsolationBoundaries().find((b) => b.platform === platform);
}
