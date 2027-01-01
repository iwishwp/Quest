# 隔离凭据服务部署与接口指南

适用范围：`apps/daemon/src/credential-broker/host/`（A 线独立服务宿主）。面向部署运维、B 线 Bot 持久化/HTTP 接线、C 线桌面/Daemon 客户端配置与 D 线变更 IPC 合流。

> **结论**：Linux 已有独立服务入口（带启动信任前置门禁、只读预检、部分启动回滚与停机清理），但**生产默认全部关闭**。目前只在临时非特权沙盒、独立编译入口子进程和合成平台夹具中验证过，未在真实服务账号、systemd、Polkit 或 GitHub 账号上实测。Windows 和 macOS 只定义了安全边界，始终返回 `unsupported` / `service_missing` / `isolation_unverified`。

更新触发：修改 host 模块的 CLI 参数、IPC 协议、核验策略或平台边界时同步更新本文。可从代码直接读取的事实以 [`platform-boundaries.ts`](../../apps/daemon/src/credential-broker/host/platform-boundaries.ts) 为准。

## 一、整体链路

```text
桌面主进程(固定路径) ──spawn──▶ 原生 helper(client)
        │                              │ Unix socket，双向 SO_PEERCRED
        │                              ▼
        │                     broker 宿主(独立服务账号)
        │                       ├─ 会话核验：/proc 父进程 + logind 会话
        │                       ├─ 真人核验：Polkit / PAM（主体＝桌面父进程）
        │                       ├─ 受保护提示：stdin → 预置提示程序
        │                       ├─ 加密存储：AES-256-GCM，0700 目录
        │                       └─ 受控传输：GitHub Device Flow 白名单
        ▼
渲染层只拿到脱敏状态（state / reason / account / repositories）
```

任何一层缺失或核验失败都拒绝请求，不降级、不回退。

## 二、Linux 部署（需人工授权，Quest 不自动执行）

以下步骤都会改动系统，只能由有权限的运维人员按需执行。开发与测试一律使用临时非特权目录。

### 1. 服务账号与目录

- 创建无登录 shell 的系统账号（例如 `quest-broker`）。它必须与桌面用户、Agent 用户都不同。
- 凭据目录（例如 `/var/lib/quest-broker/secrets`）归属该账号，权限 `0700`，不能是符号链接。
- socket 目录（例如 `/run/quest-broker`）归属该账号，不可被组或其他用户写入。桌面用户需要能连接 socket：推荐 socket 使用 `0660` 权限，组设为专用客户端组，只把桌面用户加入该组。**组权限只解决“能连上”，身份仍由 SO_PEERCRED 和会话核验决定。**
- 主密钥：优先用 systemd `LoadCredential=` 注入；或使用服务账号所有的 `0600` 文件（32 字节原始值、64 位十六进制或 base64）。
- 系统启用 `hidepid=2` 时，需让服务账号能读取对端 `/proc`，否则一律拒绝。

### 2. 预置可执行文件

| 文件 | 要求 |
|---|---|
| `linux-peercred-helper` | 由 [native/linux-peercred-helper.c](../../apps/daemon/src/credential-broker/host/native/linux-peercred-helper.c) 构建，root 所有，不可组写或他人写。生产环境禁止从 PATH 自动编译 |
| 受保护提示程序 | root 所有，不可组写，从 stdin 读取一行 JSON（`type: open/update`），在受信界面展示短码，成功时退出码为 0 |
| `pkcheck` 或 PAM 验证器 | 使用绝对路径，不能是符号链接。PAM 验证器成功时输出 `{"verified":true}` |

### 3. Polkit 策略

- 定义两个 action：日常 `com.quest.credential-broker.session` 和高风险 `com.quest.credential-broker.high-risk`。可以用 `--polkit-routine-action` / `--polkit-high-risk-action` 覆盖。
- 高风险 action 只用 `auth_self` 或 `auth_admin`，**不要用 `*_keep`**，确保每次都重新验证。
- broker 以服务账号身份检查桌面用户进程的授权，需要在实机确认 Polkit 是否允许该账号为其他用户的进程发起检查。必要时用 polkit rule 只授权 `quest-broker`。**这一项尚未验证。**

### 4. 启动参数与信任前置门禁

入口：`node apps/daemon/dist/credential-broker/host/broker-host-entry.js`，参数解析与门禁见 [linux-deploy-runtime.ts](../../apps/daemon/src/credential-broker/host/linux-deploy-runtime.ts)。

**启动门禁（fail-closed，与 `--preflight` 复用同一套安全规则）**：在读取 `masterKeyFile`、启动任何 helper/子进程或打开任何 Unix socket **之前**，入口强制核验：
- 实际运行进程为非 root（`uid !== 0`）且与 `--expected-broker-uid` 一致，并与桌面/Daemon UID 分离；
- 所有受信可执行文件（`helper`、`loginctl`、Polkit/PAM 验证器、可选提示程序、桌面主进程与已启用的独立 Daemon 可执行文件）均须为 root 所有、非符号链接、不可组写/他人写、可执行，且从 `/` 到目标文件的**完整祖先目录链**均须为 root 所有、真实目录且不可组写/他人写（禁止 `/tmp` 或普通用户可替换路径）；
- `secretStoreDir` 与 `botPemStagingDir` 须严格为 `0700`（属主可读写遍历、无组或他人权限，拒绝 `0000`），`masterKeyFile` 须为 `0400` 或 `0600`（兼容 systemd `LoadCredential` 只读 `0400` 与常规 `0600`，禁止 `0000`、执行位与组或他人权限），三者均须为非符号链接且归属 `expectedBrokerUid`，其祖先目录链与套接字父目录均不可被组或他人写入；
- 若任一条件不满足，入口直接输出脱敏 JSON 并以退出码 `2` 退出，**不读密钥、不 spawn 子进程、不绑定任何套接字**。Bot 宿主与变更 IPC 缺少真实依赖工厂时保持禁用（不写假成功）；多套接字启动中途失败时自动回滚并关闭已启动的套接字；收到 `SIGTERM` / `SIGINT` 时幂等停机并清理套接字与会话缓存。

| 参数 | 作用 | 未提供时 |
|---|---|---|
| `--auth-socket`（别名 `--socket`） / `--helper-bin` | 本人授权套接字路径、预置 helper | 必需，否则退出（退出码 2） |
| `--socket-mode` | 本人授权套接字权限（八进制） | `0600` |
| `--bot-socket` / `--bot-socket-mode` | Bot 宿主套接字路径与权限 | Bot 宿主不启用 |
| `--bot-pem-staging-dir` | broker 独占 `0700` 专用 PEM 暂存目录（严禁与 `--secret-dir`、主密钥或套接字目录重合/嵌套；仅允许直属合规 `0600` `.pem` 副本，校验内容且核对同 inode 后删除，绝不删除无关文件或回退任意本地路径） | Bot 宿主保持禁用 |
| `--enable-github-bot-transport` / `--github-bot-http-timeout-ms` | Bot 专用受控 GitHub API HTTP 显式开关与超时（独立于个人 `--enable-github-transport`） | 默认关闭（`false`） |
| `--change-socket` / `--change-socket-mode` | 变更 IPC 套接字路径与权限（可选） | 变更 IPC 不启用 |
| `--expected-broker-uid` | 服务账号 UID | 启动门禁拒绝 |
| `--trusted-client-uid`（可重复） | 允许的桌面用户 UID（不得与 broker 相同） | 启动门禁拒绝 |
| `--trusted-client-exe`（可重复） | helper 的绝对路径 | 启动门禁拒绝 |
| `--trusted-parent-exe`（可重复） | 桌面主进程固定路径（禁止 `node`/`sh` 等通用解释器） | 启动门禁拒绝 |
| `--trusted-daemon-uid`（可重复） | 独立 Daemon 服务账号 UID（不得与 broker 或桌面重叠） | Daemon 只读投影禁用 |
| `--trusted-daemon-exe`（可重复） | 独立 Daemon 专用非通用可执行文件路径 | Daemon 只读投影禁用 |
| `--daemon-separate-uid` | 声明独立 Daemon 已使用独立 UID | Daemon 只读投影禁用 |
| `--loginctl-bin` | `loginctl` 绝对路径 | 启动门禁拒绝 |
| `--secret-dir` / `--master-key-file` | 加密持久化目录（严格 `0700`）与主密钥文件（`0400` 或 `0600`） | 启动门禁拒绝 |
| `--human-verify-backend polkit\|pam` + `--human-verify-bin` | 系统级真人核验 | 启动门禁拒绝 |
| `--prompt-helper-bin` | 受保护短码提示 | connect 返回 `unavailable` |
| `--app-client-id` + `--enable-github-transport` | 真实 Device Flow | 传输关闭 |
| `--agents-separate-uid` | 声明 Agent 已使用独立 UID 或沙盒 | 视为同 UID 残余风险 |
| `--allow-elevated-with-os-human-verify` | 同 UID 残余风险下，在 Polkit/PAM 兜底时放行 | 与上一项同时缺失则拒绝启动 |
| `--client-config-path` | 客户端非秘密配置路径（如 `/etc/quest/broker-client.json`），供只读预检核对一致性 | 预检跳过客户端配置一致性项 |
| `--preflight` | 只读预检模式：检查平台、权限、UID 分离、通用 `node` 风险与客户端配置一致性后退出 | 正常启动服务 |

启动成功后，标准输出只打印一行脱敏的 `readiness` JSON，用来确认本人授权、Bot 宿主、Daemon 只读投影与变更 IPC 的启用状态。环境变量不会改变任何安全判断。

### 5. 只读预检与静态部署样例（参考模板，Quest 不自动安装）

启动前可先运行严格只读预检（不创建目录、不改权限、不写文件）：

```text
node apps/daemon/dist/credential-broker/host/broker-host-entry.js \
  --preflight \
  --auth-socket /run/quest-broker/auth.sock \
  --bot-socket /run/quest-broker/bot.sock \
  --helper-bin /usr/lib/quest/linux-peercred-helper \
  --expected-broker-uid 998 \
  --trusted-client-uid 1000 \
  --trusted-client-exe /usr/lib/quest/linux-peercred-helper \
  --trusted-parent-exe /usr/lib/quest/quest-desktop \
  --loginctl-bin /usr/bin/loginctl \
  --secret-dir /var/lib/quest-broker/secrets \
  --master-key-file /run/credentials/quest-credential-broker.service/master.key \
  --human-verify-backend polkit \
  --human-verify-bin /usr/bin/pkcheck \
  --agents-separate-uid \
  --client-config-path /etc/quest/broker-client.json
```

**跨线统一非秘密客户端配置 `/etc/quest/broker-client.json`**（由 root 所有、`0644`、非符号链接，不含任何秘密；C 线桌面与 Daemon 仅读取此配置定位服务，禁止放宽为普通用户可写以防重定向套接字或替换 helper）：

```json
{
  "version": 1,
  "brokerUid": 998,
  "helperBinaryPath": "/usr/lib/quest/linux-peercred-helper",
  "authSocketPath": "/run/quest-broker/auth.sock",
  "botSocketPath": "/run/quest-broker/bot.sock",
  "changeSocketPath": "/run/quest-broker/change.sock"
}
```

**systemd 单元样例 `/etc/systemd/system/quest-credential-broker.service`**：

```ini
[Unit]
Description=Quest Isolated Credential Broker
After=local-fs.target systemd-logind.service

[Service]
Type=simple
User=quest-broker
Group=quest-broker
RuntimeDirectory=quest-broker
RuntimeDirectoryMode=0750
StateDirectory=quest-broker
StateDirectoryMode=0700
LoadCredential=master.key:/etc/quest-broker/master.key
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ExecStart=/usr/bin/node /usr/lib/quest/daemon/dist/credential-broker/host/broker-host-entry.js \
  --auth-socket /run/quest-broker/auth.sock \
  --socket-mode 0660 \
  --bot-socket /run/quest-broker/bot.sock \
  --bot-socket-mode 0660 \
  --helper-bin /usr/lib/quest/linux-peercred-helper \
  --expected-broker-uid 998 \
  --trusted-client-uid 1000 \
  --trusted-client-exe /usr/lib/quest/linux-peercred-helper \
  --trusted-parent-exe /usr/lib/quest/quest-desktop \
  --loginctl-bin /usr/bin/loginctl \
  --secret-dir /var/lib/quest-broker/secrets \
  --master-key-file /run/credentials/quest-credential-broker.service/master.key \
  --human-verify-backend polkit \
  --human-verify-bin /usr/bin/pkcheck \
  --agents-separate-uid
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

**Polkit 策略样例 `/usr/share/polkit-1/actions/com.quest.credential-broker.policy`**：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE policyconfig PUBLIC
 "-//freedesktop//DTD PolicyKit Policy Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/PolicyKit/1/policyconfig.dtd">
<policyconfig>
  <action id="com.quest.credential-broker.session">
    <description>Verify Quest desktop session for GitHub authorization</description>
    <message>Authentication is required to verify your Quest credential session</message>
    <defaults>
      <allow_any>no</allow_any>
      <allow_inactive>no</allow_inactive>
      <allow_active>auth_self_keep</allow_active>
    </defaults>
  </action>
  <action id="com.quest.credential-broker.high-risk">
    <description>Verify high-risk Quest Bot credential operation</description>
    <message>Authentication is required to modify Quest Bot credentials</message>
    <defaults>
      <allow_any>no</allow_any>
      <allow_inactive>no</allow_inactive>
      <allow_active>auth_self</allow_active>
    </defaults>
  </action>
</policyconfig>
```

### 6. 请求时的行为

- `get_status` 属于被动查询：调用 Polkit 时不允许交互，绝不弹窗。没有有效授权时返回 `locked / human_verification_required`。仅当受信隔离与活跃桌面会话核验通过、可交互后端可用且仅欠交互认证（如 `pkcheck` 返回 2）、且受保护提示与上游传输等 `connect`/`reauthenticate` 必要配置齐全时，才会额外返回非秘密提示 `interactiveHumanVerificationAvailable: true`；后端禁用/错误、会话失效、隔离不可信或缺少必要配置时一律不返回。该标志绝不授予权限，主动点击仍实时执行系统级核验。
- `connect` / `reauthenticate` 属于交互操作：允许弹出 Polkit 认证。通过后检查当前主体已有的 `active` / `reauth_required` 绑定：若存在唯一旧绑定（包括 `locked` 隐藏账号后界面发送 `connect` 的场景），一律按原绑定走安全重认证（固定 `expectedHumanId` / `expectedLogin`，同人原子替换仅留一条绑定，换人拒绝并保留旧绑定）；若存在多条歧义绑定直接拒绝；仅无旧绑定时才发起首次连接。短码只交给受保护提示程序。
- 日常授权按 `会话 + UID + 桌面父进程 pid + starttime` 缓存（默认 60 秒，最长 5 分钟）。高风险操作不缓存。
- 在系统认证返回后、受保护提示交付短码前、轮询与令牌落盘前、仓库扩权前，以及 Bot gate 的系统认证返回后，都会复核稳定桌面主体（starttime 一致、未被 ptrace、路径固定）、logind 活跃未锁屏图形会话及撤销状态；复核失败即中止且不写入凭据或仓库授权。
- 撤销会话或关闭服务时，清理日常授权缓存，在途授权记为 cancelled。

## 三、同 UID 普通进程冒充风险评估

| 攻击方式 | 当前处置 |
|---|---|
| 同 UID Shell 直接调用 helper | 父进程是 Shell → `shell_parent_detected`，拒绝 |
| Agent / SSH / cron 进程树发起 | cgroup 命中 `quest-agent`、`sshd.service` 等 → 拒绝 |
| ptrace 附加 helper 或桌面进程 | `TracerPid ≠ 0` → 拒绝（复核时同样检查） |
| PID 复用冒充桌面进程 | 主体绑定 `pid + starttime` |
| 锁屏、远程、tty 会话 | logind 属性不满足 → 拒绝 |
| 与 broker 同 UID | 始终拒绝 |
| **同 UID 进程以桌面可执行文件本身启动**（如 `ELECTRON_RUN_AS_NODE=1`、`--inspect`） | 父进程路径能通过校验。**必须**在打包时关闭 Electron fuses：RunAsNode、EnableNodeCliInspectArguments、EnableNodeOptionsEnvironmentVariable。broker 读不到其他 UID 进程的环境变量，无法自行识别这种情况 |
| 同 UID 进程改写桌面进程内存或注入库 | 需要 ptrace 时会被发现；`/proc/<pid>/mem` 写入、`LD_PRELOAD` 启动等方式无法完全排除 |

**结论**：只要 Agent 与桌面用户共用 UID，就仍然**不可信**。默认 `riskLevel = elevated`、`trusted = false`，保持禁用。只有满足以下任一条件才能放行：

1. Agent 改用独立 UID 或沙盒，且无法访问桌面用户的 socket 组和进程，并配置 `--agents-separate-uid`。
2. 运维明确接受残余风险，同时开启 `--allow-elevated-with-os-human-verify`，并接入 Polkit/PAM，每次交互都有系统级认证兜底。

### 独立 Daemon 只读身份投影与通用 `node` 冒充风险

独立 Quest Daemon 仅可调用 `github_bot.get_identity_projection` 读取非秘密 `GitHubBotBindingRef` / `commitIdentity` 投影，**严格禁止**访问 `github_bot.get_status`、`import_bind`、`rotate_key`、`unbind` 及所有 `github_auth.*` 桌面接口。

- **同 UID 与通用 `node` 风险**：若 Daemon 与桌面用户或 Agent 共用 UID，或 Daemon 以通用解释器（`/usr/bin/node`、`nodejs`、`python`、`sh` 等）直接运行，同 UID 任意进程均可启动 `node` 冒充 Daemon。
- **当前强制策略**：Daemon 只读投影**默认禁用**。仅当同时满足 `--daemon-separate-uid`、独立 `--trusted-daemon-uid`（与 broker UID 及桌面 UID 均不重叠）、以及专用非通用可执行文件 `--trusted-daemon-exe`（`isGenericInterpreterPath` 拒绝 `node`/`sh`/`python` 等）时才启用；核验失败、被 ptrace 或命中 Agent/SSH cgroup 一律拒绝，且绝不赋予 `humanVerified: true`。

## 四、Windows 与 macOS 边界

两个平台目前都**保守禁用**。组件状态见 `describePlatformIsolationBoundaries()`。

| 项 | Windows | macOS |
|---|---|---|
| 服务主体 | 独立 Windows Service 虚拟账号 | 签名 LaunchDaemon / XPC 服务，独立用户 |
| IPC 对端认证 | 命名管道显式 DACL、拒绝远程连接、`GetNamedPipeClientProcessId`、模拟客户端读取令牌 SID 与完整性级别 | XPC `audit_token_t` + 代码签名要求（Team ID、bundle id） |
| 受信桌面 | 固定安装路径 + Authenticode 发布者 + 活动控制台会话 | 签名要求 + 运行时加固，拒绝 get-task-allow |
| 真人核验 | Windows Hello `UserConsentVerifier`；高风险每次重新验证 | LocalAuthentication（Touch ID / 系统密码） |
| 存储 | 服务作用域 DPAPI | broker 专用 Keychain Access Group |
| 状态 | 只定义边界 | 只定义边界 |

后续接线：实现原生 helper 或 XPC 桥，输出与 Linux helper 相同的 JSON 帧，以复用 `broker-host` 协议。然后分别实现同名的 `LinuxDesktopSessionAttestor` 和 `LinuxHumanVerificationProvider` 接口（`attestPeer` / `verifySubjectLive` / `verify`），最后在 `createWindowsNamedPipeHostAdapter` / `createMacOsXpcHostAdapter` 中接入传输。

Windows 待解决：`UserConsentVerifier` 的结果在客户端进程内产生，需要设计服务端可验证的挑战签名，否则同用户进程可以伪造结果。

## 五、A+B 线 Bot 宿主装配与 D 线工厂注入

独立服务宿主通过 `startStandaloneLinuxBrokerService`（从 `credential-broker/host/index.ts` 导出）已完成 A+B 线默认装配，并为 D 线保留最小工厂注入点，**缺依赖即禁用，不写假成功**：

- **A+B 线默认 Bot 宿主装配**：当同时配置 `--bot-socket`、`--bot-pem-staging-dir`（broker 独占 `0700`、严禁与 `--secret-dir`/主密钥/套接字目录重合或嵌套）与 `--master-key-file` 时，自动装配 B 线的 `createProtectedGitHubAppsCredentialService`（加密持久化至 `secretStoreDir/github-apps-bindings.enc.json`，与个人令牌文件 `github-user-tokens.enc.json` 隔离）、`createRestrictedGitHubHttpClient`（受独立开关 `--enable-github-bot-transport` 控制，默认关闭）及受控暂存解析器 `stagedPemImporter`（`get_status` 宣告 `pemHandoffMode: 'broker_staged_app_id'`；导入按已确认目标 `appId`、轮换按服务端既有绑定的 `appId` 在暂存目录内固定解析 `github-app-<AppID>.pem`，校验 `0600` 与有效 RSA PEM 且核对同 inode 后删除一次性副本，绝不接受渲染层/客户端任意路径或降级；缺失副本时返回明确预置指引，详见 [github-bot-setup.md](../github-bot-setup.md) 及其中原生文件句柄 `SCM_RIGHTS` 后续待办）。仍保留 `botHostDependenciesFactory(ctx)` 供测试或定制覆盖。
- **PR 变更受控传输与独立开关**：`buildLinuxBrokerHostRuntime` 组合 `createControlledGitHubChangeTransport`，复用原设备授权通道（`--enable-github-transport`），并将 PR 变更通道（固定 `QuestPull` 查询、本人 `approve` 与本人 `merge`）置于独立开关 `--enable-github-change-transport`（可选 `--github-change-http-timeout-ms`）下，**默认关闭**，与设备授权及 Bot 开关完全独立。
- **D 线变更 IPC 与独立决策 Socket 工厂注入**：
  - 新增可选 `--decision-socket` / `--decision-socket-mode`（与 auth/bot/change socket 及 `botPemStagingDir` 严禁重叠，同步纳入 `runLinuxBrokerPreflightCheck` 与启动前置路径链校验）。
  - `changeHostFactory(ctx)` 接收 `decisionSocketPath`、`decisionSocketModeOctal`、真实 `daemonPeerEvaluator`（仅在 `--daemon-separate-uid` + `--trusted-daemon-uid` + `--trusted-daemon-exe` 齐全时传入，前置缺失时为 `undefined` 绝不伪造）、实时 fail-closed `isolationGuard`（实时校验服务未关闭、`0700` 属主凭据目录与存在未撤销活跃人类会话，高风险操作/目录漂移/撤销/关闭均立即拒绝，绝不默认 `allowed: true`）、受保护项目固定审查者存储 `protectedReviewerStore`（仅在 Bot 宿主、已验证 Linux 隔离、`0700` `secretStoreDir` 与主密钥全部就绪时由可信宿主工厂装配，落盘于 `secretStoreDir/project-reviewers.enc.json`，仅暴露最小 `enabled` / `getProjectReviewer` / `setProjectReviewer` / `resolveVerifiedProjectReviewer` 接口，缺前置为 `undefined`，服务关闭后立即抛 `STORE_DISABLED`，绝不向 Daemon/渲染层传递宿主服务、主密钥或内部字段），以及 `authHost.githubUserService` / `authHost.sessionVerifier` / `authHost.resolveVerifiedHumanSession` / `authHost.resolveVerifiedHumanBinding`。
  - `authHost.resolveVerifiedHumanSession({ osSessionId, desktopSessionId, uid, subjectPid, subjectStartTimeTicks })` 同步只读（零网络请求）匹配已核验活跃 OS 桌面主体与唯一活跃绑定，返回 `{ osSessionId, initiatorId, humanId, humanLogin, bindingId, authorizedRepositories }`（无仓库时可关联但不授予权限，调用端 D 负责主动 OS 复核）；`authHost.resolveVerifiedHumanBinding({ ..., repository })` 异步复核 OS 桌面主体并经受控 `GET /repos/<owner>/<name>` 返回含 GitHub 不可变 `repositoryId` 与 `canApprove` 的非秘密绑定结果；`authHost.githubUserService` 为仅限同进程受信 `changeHost` 使用的最小适配：禁止设备注册与解绑，精确绑定 `(sessionId, initiatorId)`（不按首条或 UID 猜测），并在每次受限读/批准/合入发包前异步复核 OS 桌面主体、未锁屏与未撤销状态，绝不向 Daemon 传递密钥或令牌。
  - **当前未接项**：默认生产入口尚未注入 D 线真实 `changeHostFactory`（未注入或返回 `undefined` 时变更 IPC 保持 `{ enabled: false, reason: 'missing_change_host_factory' }`，不绑定 `--change-socket`），亦未执行真实 GitHub 平台或独立服务账号实机验收。

B 线独立使用 `createBotIsolationGate`（从 `credential-broker/host/index.ts` 导出）给 Bot 凭据操作把关，无需修改宿主核心模块。

```ts
const gate = createBotIsolationGate({
  expectedBrokerUid, trustedClientUids, trustedClientExePaths, secretStoreDir,
  sessionAttestor,              // createLinuxDesktopSessionAttestor(...)
  humanVerificationProvider,    // createLinuxHumanVerificationProvider(...)
});

const d = await gate.verifyPeerForBotOperation({
  selfCred, peerCred,           // 来自 SO_PEERCRED，禁止使用请求体中的字段
  tier: 'routine',
  action: 'bot.import_pem',     // 匹配 [A-Za-z0-9._:-]{1,128}
  highRiskOperation: 'import_key', // 导入、轮换、撤销、扩权、改信任根时必填
});
if (!d.allowed) { /* 拒绝；只把 d.decision.reason 返回给调用方 */ }
```

- 填写 `highRiskOperation` 后会强制每次重新做系统级核验，不复用日常缓存。返回的 `coreCheck.highRiskVerified` 可以交给 Broker Core 做审计。
- `d.attestation.session.sessionId / initiatorId` 是唯一可信的人类会话标识。客户端传入的 Profile ID 不能作为授权依据。
- 会话结束或解绑时调用 `gate.invalidateSession(sessionId)`。`startIsolatedGitHubBotHost` 在注入 `isolationGate` 后，会在等待系统核验前先锁定目标 Profile 并快照绑定版本，且在读取 PEM 前、读完后及最后一次异步等待后落盘前执行无交互复核（`reverifyLiveSubjectForBotWrite`，核验桌面进程存活/未锁屏/隔离边界/会话代次，正常操作仍只弹一次系统认证）并同步复查撤销/关闭/版本。
- 跨进程只读身份投影：Daemon 侧使用 `createCrossProcessBotIdentitySource` 通过 Unix socket `SO_PEERCRED` 调用 `github_bot.get_identity_projection` 仅读取非秘密 `GitHubBotBindingRef` / `commitIdentity` 投影，不接触私钥/令牌或同进程宿主对象；未部署或核验失败默认阻断（`blocked_no_fallback`），绝不回退个人 Git 身份。**当前生产入口 `apps/daemon/src/index.ts` 尚未默认装配 Bot 宿主与跨进程投影客户端（保持默认禁用，待独立 OS 服务部署前置就绪后再接入）。**
- 返回结构中不含秘密，但不要把 `assessment.findings` 原样展示给渲染层，以免泄露进程路径。

## 六、C 线桌面与前端合入

- 对外契约不变：桌面主进程仍通过 `dist/credential-broker/host/desktop-client.js` 的 `createDesktopGitHubAuthServiceAdapter({ linux: { socketPath, expectServerUid, helperBinaryPath } })` 接入。生产环境固定 `forbidSameUid: true`。
- 新的状态语义：
  - `locked / human_verification_required`：系统级认证尚未完成或已过期。被动刷新绝不弹窗；仅在所有隔离与交互前置条件就绪时透传可选 `interactiveHumanVerificationAvailable: true` 供桌面/前端决定是否展示可点击引导（该标志不授权）。用户点击连接（此时前端发送 `connect`）会实时触发 Polkit 弹窗，并在核验后对已有唯一绑定自动走同人安全重认证（绝不重复建绑定或隐式换人）。
  - `unavailable / isolation_unverified`：锁屏、远程会话、父进程不受信或冒充被拦截。界面只提示需要在本机受信桌面中操作，不显示原因细节，且绝不带 `interactiveHumanVerificationAvailable`。
- helper 必须由桌面主进程**直接** spawn，父进程路径要与 `--trusted-parent-exe` 一致。不要经 Shell、npm 脚本或 Daemon 中转。
- 打包时必须关闭第三节列出的 Electron fuses，否则同 UID 冒充风险无法收敛。
- 渲染层仍然只能拿到 `state / reason / account / repositories / authorizationPending`。短码只出现在受保护提示程序中。

## 七、验证方法与当前结果

开发环境只运行临时非特权测试，不安装服务：

```text
node --test --import tsx apps/daemon/src/credential-broker/host/*.test.ts
```

| 场景 | 方式 | 结果 |
|---|---|---|
| 真实 Unix socket + SO_PEERCRED + 会话核验 + Polkit + 受保护提示 + 加密持久化 + 受控 Device Flow 端到端 | 临时目录、合成 `/proc` 与 `loginctl` / `pkcheck`、离线 fetch | 通过（模拟） |
| 被动查询不弹窗、锁屏拒绝、Shell 父进程拒绝、重启后读回加密绑定、锁屏时丢弃在途授权 | 同上 | 通过（模拟） |
| Bot 高风险每次重新核验、写前锁屏/进程失活/隔离失效/核验期间目标变更/显式撤销零写 | 测试进程托管 Unix socket + `createBotIsolationGate` 合成夹具 | 通过（模拟） |
| B+C+D 跨进程非秘密 Bot 身份投影 → 临时 Git 提交作者 → 解绑阻断回退及会话撤销拒绝投影 | 测试进程托管 Unix socket + 真实 `linux-peercred-helper` + `createCrossProcessBotIdentitySource` | 通过（模拟，非独立 OS 服务进程） |
| ChangeFlow 策略模拟测试（无独审阻断、仅批准、本人与指定 Bot 策略分流、撤销零写） | 独立模拟 `ChangeAccess`/`ChangeProvider`（非实际 `changeBroker`，真实 B+C 模块联调见 `bc-end-to-end.test.ts`） | 通过（模拟） |
| Linux 隔离 Electron 明暗自检与设置页交互核验（`locked` 显式能力/禁用/取消/重认证） | 临时 `HOME`/DB、隔离端口、合成桥接 | 通过（模拟） |
| 独立编译入口子进程验收（无配置与不可信前置拒绝、只读预检与 `broker-client.json` 一致性、缺 B/D 工厂禁用、部分启动回滚、Daemon 与桌面身份分离及通用 `node` 拒绝、合成依赖成功启动与 `SIGTERM` 清理） | 实际启动 `dist/credential-broker/host/broker-host-entry.js` 子进程 + 临时目录 + 真实 `linux-peercred-helper` + 合成依赖 | 通过（模拟） |
| 宿主 PR 变更受控传输与 `decisionSocketPath` / `ChangeHostFactoryContext` 接线（独立 `--enable-github-change-transport` 默认禁用、无前置不伪造 `daemonPeerEvaluator`、跨请求精确会话读/批准、锁屏与撤销零发包） | `runBrokerHostEntry` / `startStandaloneLinuxBrokerService` + 真实 Unix socket + 合成 `/proc`/`loginctl`/`pkcheck`/fetch（`host-change-wiring.test.ts`） | 通过（模拟，未接入真实 D 线 `changeHostFactory` 或真实 GitHub） |
| 真实服务账号、systemd、Polkit agent、GitHub 账号 | — | 未运行（默认禁用） |
| Windows / macOS 实机 | — | 未运行 |

实机验收步骤见 `describePlatformIsolationBoundaries()[n].realHostVerification`。在完成验收并留存证据前，不得把 `enabled` 或 `realOsVerified` 改为 `true`。
