# AgentProfile 凭据托管

M3.6.6 第一批已通过 [PR #16](https://github.com/iwishwp/Quest/pull/16)（`main` `799af4a`）合入 GitHub 隔离凭据服务三线核心组件（Broker Core、人类 Device Flow 用户凭据服务、公输/明鉴独立 GitHub App 服务）的本地整合与合成夹具验证，**生产环境默认关闭**。M3.6.6 第二批聚焦**真实 OS 隔离宿主与桌面本人授权交互**：隔离服务线提供独立 broker 宿主进程、最小受控本地 IPC（优先 Linux 独立进程 + Unix socket 双向内核 `SO_PEERCRED` 校验及专属服务身份/可信宿主核验，Windows 命名管道与 macOS XPC 先保留平台适配边界并保守禁用）与脱敏受限客户端；桌面主进程与前端经受限窄桥接（`window.questDesktop.getGitHubAuthStatus` / `requestGitHubAuthorization`）展示真实状态并触发本人授权引导（Bot 导入暂不做）。真实平台账号、系统服务部署与实机提权/账号配置、Windows/macOS 实机验证及系统级生物识别/锁屏核验仍为当前缺口，未验证隔离或缺少真人核验时一律保持禁用。首期优先覆盖 **GitHub**，**GitLab** 隔离凭据托管将在 Quest 具备可用流程后于 Quest 内开发。身份模型见 [ADR 0006](../adr/0006-agent-profile.md)，统一操作边界见 [ADR 0007](../adr/0007-quest-operations.md)，桌面端边界见 [ADR 0008](../adr/0008-desktop.md)。

## 身份分离与交互边界

- **人类与智能体严格分离**。GitHub 首期采用独立应用边界：使用**专门的 Quest App** 通过 **Device Flow** 为人类账号授权（仅用于人工批准等必须代表真人的操作）；**公输、明鉴等 AgentProfile 各自绑定独立 GitHub App**，按角色授予最小仓库与权限范围，互不共用。
- **真人来源核验与操作分级**。当隔离服务能够可靠验证请求来自真实人类会话与可信入口（不信任 Agent 文本、进程自报或前端标志）时，日常审批与授权支持**一次点击**完成。**高风险操作**（导入/轮换私钥、解绑或撤销外部授权、扩大仓库或权限范围、变更信任根与安全策略）必须经过**系统级验证**（如系统生物识别或锁屏认证）。
- **无法隔离即禁用**。主进程、Daemon、Agent 与模型只能看到非秘密绑定引用与脱敏结果，绝不接触 PEM、安装令牌或用户访问令牌。同一 OS 用户下单靠文件权限或单独依赖 `safeStorage` 不能构成隔离；Windows、Linux、macOS 任一平台在隔离边界未验证或缺失时必须默认禁用该能力，并提示配置方式。

## GitHub 接入（首期优先）

在设置中选择人类账号或智能体身份，界面列出将要授权的账号、仓库和权限。优先自动完成可由平台接口处理的步骤；必须手动操作时，显示具体入口、选项、完成标志与重试方式。中途退出可继续，避免重复注册。

- **人类账号（Quest 专用 App · Device Flow）**。由隔离服务发起 GitHub Device Flow，向用户展示一次性验证地址与短码；授权完成后仅在隔离服务内保存令牌，向 Daemon 返回非秘密绑定标识与已核验的账号信息，不回退到 Agent 凭据。
- **新建智能体 App**。Quest 按用途准备最小权限的 [GitHub App Manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)，由用户在 GitHub 确认创建。校验回调与发起人、目标 Profile 和一次性状态的绑定，换取应用配置后直接把首次返回的私钥交给隔离存储，引导选择安装范围并核验实际授权。
- **接入已有智能体 App**。支持经高风险系统级验证后导入本机 PEM 文件。无法自动获取应用标识时，提示从应用设置复制 App ID 或 Client ID，不要求粘贴私钥。丢失原文件时，按 [GitHub 密钥管理说明](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps)指引进入 Credentials → Key pairs → New key 生成新密钥后导入（GitHub 不提供原私钥再次下载）。
- **确认与维护**。验证密钥对应的 App、所有者、安装目标和权限。身份不符、权限越界或未安装时明确提示并拒绝启用。支持轮换、停用和解绑：新密钥验证成功后再提示撤销旧密钥，区分本地解绑和 GitHub 端撤销；导入后提醒用户处理下载副本，未经确认不删除原件。

## GitLab 路线（后续在 Quest 内开发）

- **个人身份采用 OAuth 2.0 PKCE**。人类审批通过 OAuth PKCE 获取受限会话，不再索要或持久化个人 PAT；适配 `gitlab.com` 与自建实例的 **SSO（如 SAML/OIDC）及组织策略**（会话时效、审批重置、分支保护与来源限制），不绕过平台门禁。
- **智能体采用独立 Bot / 项目令牌绑定 Profile**。公输、明鉴等分别绑定独立 Bot 账号或最小权限的项目/群组访问令牌（按仓库与角色区分写入与审查权限），绑定到稳定 AgentProfile，支持**撤销与轮换**。
- **严禁个人令牌兜底**。缺少有效独立 Bot/项目令牌、权限不足或授权失效时必须直接拒绝，绝不回退到个人 OAuth 会话或历史个人令牌代为执行或合入。
- **待核实项**（需在后续接入与真实实例验证）：
  1. 自建 GitLab 实例启用 SSO/SAML 强制策略时，OAuth PKCE 刷新令牌有效期、重认证触发条件及非交互失效码。
  2. GitLab 项目/群组访问令牌在自建与 SaaS 版本下的细粒度 Scope 最小集合、令牌自动轮换 API 权限边界及 Bot 身份稳定标识。
  3. Windows、Linux、macOS 三平台的系统级验证入口（Windows Hello / Touch ID / Polkit 等）与进程级隔离实测边界。

## 谁可以使用凭据

Quest 负责安全保存和使用私钥与令牌。AgentProfile 只保存绑定引用。目录路径、同名文件、Agent 文本、进程自报与客户端传入的 Profile ID 均不能作为授权依据。

- 由隔离的凭据服务从受信会话确定主体，实时核对任务、目标仓库、Profile、提交版本、审查内容及平台安装/账号授权。仅对外暴露最小权限操作，禁止向普通客户端提供通用签名、任意 URL 或任意请求转发。
- 写入授权必须与具体版本、操作类型和已审内容绑定并一次性原子消费；遇失效、撤销、重启或不确定网络结果时不得自动重放，须先回读核实或重新授权。
- 每个 Profile 只能使用明确绑定给自己的凭据。首期公输、明鉴使用独立凭据。切换 BaseAgent 不扩大权限。Agent、子进程和普通工具不能通过 Shell、文件路径或继承环境绕过服务。Linux、macOS、Windows 均须验证这一点；无法提供隔离时禁用该托管能力并指导配置。
- 私钥、令牌、授权码及其他秘密不得进入仓库、普通数据库字段、提示词、聊天、日志、错误信息或导出文件。工具自动记录脱敏身份、目标、动作与结果，供审计。会话结束或解绑时拒绝后续请求并清理相关授权缓存。

## 独立隔离宿主与受限桌面桥接（M3.6.6 第二批）

- **实现范围（A 隔离服务线）**：
  - `apps/daemon/src/credential-broker/host/` 提供独立可运行 broker 宿主（`broker-host.ts` / `broker-host-entry.ts`）、Linux 原生双向内核 `SO_PEERCRED` helper（`native/linux-peercred-helper.c` + `linux-peercred.ts`）、三平台适配边界（`platform-adapters.ts`）以及供桌面主进程导入的受限客户端工厂（`createRestrictedGitHubAuthClient`）。
  - 最小受控本地 IPC 仅暴露 `github_auth.get_status` 与 `github_auth.request_authorization`（`connect` / `reauthenticate` / `cancel`），严格禁止通用命令、私钥/令牌导出、短码或路径透传；状态一律以服务实时重读为准，`opened` 仅表示受保护引导已启动，失败不返回原始错误文本。
  - 对应桌面端窄接口契约：`window.questDesktop.getGitHubAuthStatus()` 与 `window.questDesktop.requestGitHubAuthorization(action)`（仅处理本人授权，Bot 导入暂不做，缺桥接按不可用处理）。
- **验证步骤（临时非特权进程，不安装系统组件、不触碰真实凭据）**：
  1. 运行 `node --test --import tsx 'apps/daemon/src/credential-broker/**/*.test.ts'` 验证 Linux 原生 `SO_PEERCRED` 双向对端凭证读取、独立子进程宿主启动、同 UID 普通客户端拦截、伪造身份与环境变量绕过拦截、通用命令/密钥 IPC 拦截、合成 Device Flow 状态重读与零秘密/短码/路径泄漏，以及 Windows/macOS 适配边界保守禁用。
  2. 运行 `npm -w @quest/daemon run typecheck && npm -w @quest/daemon run build` 验证类型检查与产物构建。
- **部署条件与三系统缺口**：
  - **Linux**：已通过临时非特权真进程与 Unix socket 双向内核 `SO_PEERCRED` 验证；真实启用仍需以独立系统服务账号（`serverUid !== clientUid`）部署 broker、将凭据目录设为该账号独占 `0700`、核验桌面可信宿主进程并接入 Polkit/PAM 系统级真人核验。当前未安装系统服务，默认同 UID 环境下保持 `unavailable` / `isolation_unverified`。
  - **Windows**：已定义独立 Windows Service 命名管道 + 显式 DACL / `GetNamedPipeClientProcessId` / 客户端令牌 SID 与 Windows Hello 适配边界，未完成真实 Windows 实机与服务部署核验，保守禁用（`service_missing` / `isolation_unverified`）。
  - **macOS**：已定义签名 XPC Service / LaunchAgent Mach Service + 内核 `audit_token_t` / Team ID / 独立 Keychain Access Group 与 LocalAuthentication 适配边界，未完成真实 macOS 签名与实机核验，保守禁用（`service_missing` / `isolation_unverified`）。

## 验收场景

1. 新建、导入与人类 Device Flow 路径均能完成绑定。模拟取消、回调过期、密钥不匹配和隔离缺失，确认不会错绑、重复创建、降级启用或泄露秘密。
2. 公输能在指定开发分支提交或合入，明鉴能为指定提交发布审查检查；可靠真人会话日常一次点击可完成审批授权，高风险密钥变更触发系统级验证。普通进程自认真人或执行者、互换凭据引用、伪造身份、访问未授权仓库或尝试直接读取任一 PEM，均被拒绝。
3. 更换基座后复验身份与授权。停用、轮换、撤销、会话结束或服务重启后，旧会话和旧一次性授权不能继续使用，不确定结果不重放。检查审计记录、错误与导出文件没有敏感原文。
