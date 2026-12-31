# AgentProfile 凭据托管

M3.6.6 第一批已通过 [PR #16](https://github.com/iwishwp/Quest/pull/16)（`main` `799af4a`）合入 GitHub 隔离凭据服务三线核心组件（Broker Core、人类 Device Flow 用户凭据服务、公输/明鉴独立 GitHub App 服务）的本地整合与合成夹具验证，**生产环境默认关闭**。M3.6.6 第二批聚焦**真实 OS 隔离宿主与桌面本人授权交互**：隔离服务线提供独立 broker 宿主进程、最小受控本地 IPC（优先 Linux 独立进程 + Unix socket 双向内核 `SO_PEERCRED` 校验及专属服务身份/可信宿主核验，Windows 命名管道与 macOS XPC 先保留平台适配边界并保守禁用）与脱敏受限客户端；桌面主进程与前端经受限窄桥接（`window.questDesktop.getGitHubAuthStatus` / `requestGitHubAuthorization`）展示真实状态并触发本人授权引导（Bot 导入暂不做）。真实平台账号、系统服务部署与实机提权/账号配置、Windows/macOS 实机验证及系统级生物识别/锁屏核验仍为当前缺口，未验证隔离或缺少真人核验时一律保持禁用。首期优先覆盖 **GitHub**，**GitLab** 隔离凭据托管将在 Quest 具备可用流程后于 Quest 内开发。身份模型见 [ADR 0006](../adr/0006-agent-profile.md)，统一操作边界见 [ADR 0007](../adr/0007-quest-operations.md)，桌面端边界见 [ADR 0008](../adr/0008-desktop.md)。

## 身份分离与交互边界

下述本人授权仅用于批准的限制适用于首批实现。后续按[项目合入身份](change-approval.md)单独授权本人合入，已有批准权限不会自动升级。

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

- **三线整合范围（A 隔离服务 + B 桌面主进程 + C 前端设置界面）**：
  - **A 隔离服务线**（`apps/daemon/src/credential-broker/host/`）：提供独立 broker 宿主（`broker-host.ts` / `broker-host-entry.ts`）、Linux 原生双向内核 `SO_PEERCRED` helper（`native/linux-peercred-helper.c` + `linux-peercred.ts`，禁止无条件 `unlink` 与生产自动编译）、三平台适配边界（`platform-adapters.ts`）以及零宿主依赖的专用桌面客户端入口（`desktop-client.ts` / `dist/credential-broker/host/desktop-client.js`，导出 `createDesktopGitHubAuthServiceAdapter`）。最小受控本地 IPC 仅开放 `github_auth.get_status` 与 `github_auth.request_authorization`（`connect` / `reauthenticate` / `cancel`），支持按 `(sessionId, initiatorId, requestId)` 精确关联 `activeFlowRequestId` / `activeFlowState` 与一次性 `requestId` 防复用；`requestId` 仅作关联与精确取消，绝不作为可信身份来源。
  - **B 桌面主进程线**（`apps/desktop/src/isolated-github-auth-bridge.ts`、`github-auth-coordinator.ts`、`ipc-guard.ts`、`preload.cts`）：主进程动态加载 A 线 `desktop-client.js`（不引入 Daemon 宿主或私有依赖），默认保守关闭（`service_missing` / `isolation_unverified`）。通过 `window.questDesktop.getGitHubAuthStatus()` 与 `window.questDesktop.requestGitHubAuthorization(action)` 仅向顶层主窗口暴露脱敏状态；流程在途且服务确认 `pending` 时仅透传非秘密布尔字段 `authorizationPending: true`，绝不向渲染层传递 `requestId`、`flowId`、短码、令牌或原始错误。
  - **C 前端设置界面线**（`apps/web/src/components/SettingsModal.tsx`、`utils/githubAuth.ts`）：统一 GitHub 账号与仓库校验（仅在受保护来源经 `verified_binding` 核验后放行 4-4 形态真实账号）；支持提前手动刷新或关闭/重开设置弹窗时保留 `pending` 取消控件并阻止重复启动，待终态匹配释放；普通 Web 浏览器与三平台无服务均安全禁用（Bot 导入暂不做）。
- **验证步骤（临时非特权进程，不安装系统组件、不触碰真实凭据）**：
  1. 运行全量校验：`npm run build && npm run typecheck && npm run check:ui && npm test && npm run test:guards && npm run test:ci && npm run test:ui-check`。
  2. 在 Linux 临时 HOME/DB/动态端口与合成 GitHub 平台夹具下运行真实 Electron 主窗口 + `preload.cjs` + 真实协调器 + `desktop-client.js` + 真实 Unix socket 联合验收，验证生产默认禁用、首次 `connect`、提前刷新与重开设置保留取消控件、取消重试、4-4 真实账号（`DEMO-2026`）绑定、同账号重认证、会话撤销与跨会话隔离、普通 Web 禁用及明暗双主题无控制台错误与零秘密/短码/路径泄漏（脱敏截图存仓库外）。
- **部署条件与三系统缺口**：
  - **Linux**：已通过临时非特权真进程、Unix socket 双向内核 `SO_PEERCRED` 与真实 Electron 联合合成验收；真实启用仍需以独立系统服务账号（`serverUid !== clientUid`）部署 broker、配置 `0700` 凭据目录、预置受信任原生 helper、补齐 Electron 独立宿主证明（非单靠 helper `SO_PEERCRED`）并接入 Polkit/PAM 系统级真人核验。生产默认保持禁用。部署步骤、同 UID 冒充风险评估与 B/C 线接口见[隔离凭据服务部署与接口指南](../engineering/credential-broker-deployment.md)。
  - **Windows**：已定义独立 Windows Service 命名管道 + 显式 DACL / `GetNamedPipeClientProcessId` / 客户端令牌 SID 与 Windows Hello 适配边界，尚未在真实 Windows 实机部署与核验，保守禁用（`service_missing` / `isolation_unverified`）。
  - **macOS**：已定义签名 XPC Service / LaunchAgent Mach Service + 内核 `audit_token_t` / Team ID / 独立 Keychain Access Group 与 LocalAuthentication 适配边界，尚未在真实 macOS 签名与实机核验，保守禁用（`service_missing` / `isolation_unverified`）。

## 验收场景

1. 新建、导入与人类 Device Flow 路径均能完成绑定。模拟取消、回调过期、密钥不匹配和隔离缺失，确认不会错绑、重复创建、降级启用或泄露秘密。
2. 公输能在指定开发分支提交或合入，明鉴能为指定提交发布审查检查；可靠真人会话日常一次点击可完成审批授权，高风险密钥变更触发系统级验证。普通进程自认真人或执行者、互换凭据引用、伪造身份、访问未授权仓库或尝试直接读取任一 PEM，均被拒绝。
3. 更换基座后复验身份与授权。停用、轮换、撤销、会话结束或服务重启后，旧会话和旧一次性授权不能继续使用，不确定结果不重放。检查审计记录、错误与导出文件没有敏感原文。
