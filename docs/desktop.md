# Quest 桌面端（M3.5.2 Electron 外壳）

Quest 桌面端采用 Electron 外壳复用现有 Web UI（`apps/web`）并托管独立的 Node.js Daemon（`apps/daemon`），遵守 [ADR 0008](adr/0008-desktop.md)、[ADR 0007](adr/0007-quest-operations.md) 与 [ADR 0004](adr/0004-remote-relay-ready-protocol.md)。Web 端与原有界面保持不变。

## 核心架构与安全边界

- **复用现有 Web UI**：主进程启动仅监听 `127.0.0.1` 的本地 UI 网关（`src/ui-bridge-server.ts`），直接提供 `apps/web/dist` 静态产物（或按需代理到 Vite 开发服务），并将 `/api/*` 与 `/ws` 透明反向代理到独立的 Quest Daemon。
- **独立 Node Daemon 启动与配对**：`src/daemon-manager.ts` 启动独立的 Node.js Daemon 进程，仅在内存中捕获一次性引导码 `qboot_*`，通过 `POST /api/local-bootstrap/exchange` 换取可撤销人类会话 `qhs_*`。不放宽配对鉴权，日志与错误输出自动脱敏。
- **渲染进程最小权限**：`BrowserWindow` 强制 `nodeIntegration: false`、`nodeIntegrationInSubFrames: false`、`contextIsolation: true`、`sandbox: true`、`webSecurity: true`；`src/preload.cts` 仅暴露 `window.questDesktop` 窄接口（运行时只读信息、受控目录选择 `selectDirectory` 与 GitHub 本人授权状态/动作桥接），不提供任意文件读写、命令执行或凭据访问；导航锁定到本地 UI 网关同源，外部链接仅允许 `http:`/`https:` 交由系统浏览器打开。
- **主窗口来源校验与 GitHub 凭据客户端接线**：`src/ipc-guard.ts` 校验所有桌面 IPC 必须来自当前存活主窗口的顶层 frame 且同源于本地 UI 网关，拒绝子框架（含同源 `<iframe>`）、外部或已销毁窗口、跨源导航与未知动作。`src/broker-client-config-bridge.ts`、`src/isolated-github-auth-bridge.ts` 与 `src/isolated-github-bot-bridge.ts` 在主进程动态加载零宿主依赖窄客户端（`apps/daemon/dist/credential-broker/host/client-config.js`、`desktop-client.js`、`bot-desktop-client.js`），不向桌面主进程或渲染层引入 Daemon 宿主、私钥或私有依赖；`src/github-auth-coordinator.ts` 与 `src/github-bot-coordinator.ts` 分别提供本人授权与 Bot 绑定窄接口：
  - **Linux 管理员预置非秘密配置（`/etc/quest/broker-client.json`）**：桌面主进程与 Daemon 入口（`apps/daemon/src/index.ts`）统一通过 `client-config.ts` 读取管理员预置的非秘密配置（字段 `version: 1`、`brokerUid`、`helperBinaryPath`、`authSocketPath`、`botSocketPath`、可选 `changeSocketPath` 与可选 `decisionSocketPath`，四类 socket 路径必须两两不同）。严格拒绝非 root 归属或组/其他可写配置与父目录、符号链接（含 `O_NOFOLLOW` 防 TOCTOU）、路径穿越与替换、通用 Node/Shell/脚本/开发态路径冒充、root 或同 UID broker 以及秘密内容；绝不从 `process.cwd()`、环境变量或渲染层加载信任配置。
  - **变更决定登记、追踪准备与原生确认（桌面主进程独占）**：Daemon 入口仅按 `changeSocketPath` 接入 `createIsolatedChangeAccess`，绝不引入 `createIsolatedChangeDecisionClient`；桌面主进程通过 `src/isolated-change-decision-bridge.ts` 独占 `createIsolatedChangeDecisionClient`（缺少 `decisionSocketPath` 或非 Linux 时禁用），并通过 `src/change-decision-coordinator.ts` 与 `src/change-track-coordinator.ts` 暴露窄 IPC（`getChangeDecisionStatus` / `confirmAndApproveChange` / `retryPendingChangeRevocation` / `prepareAndTrackChange`）。渲染层仅能传入目标 ID/地址/期望修订与动作，禁止透传 `record`/`revoke`、凭据、路径或自报真人/审查者；主进程从可信 Daemon 重读权威快照，原生确认弹窗（默认取消）展示准确目标、完整版本、审查与影响、身份与策略，绑定实际用户选择（含 `setTrackReviewer` 必填 6 字段 `expectedReviewerBinding`）经独立 OS 核验后再提交；支持跨版本精确撤销保护、同 Profile 换绑重确认、锁屏/关窗本地失效与断连重连核销；普通 Web、旧桌面端与 GitLab 保持原有安全边界。
  - **受保护会话轮换（私密 IPC 原地接续）**：托管 Daemon 锁屏解除后通过 `POST /api/auth/sessions/rotate` 撤销旧 `hsess-*` 并签发新会话，主进程仅向已验证本地同源主窗口通过私密 IPC（`window.questDesktop.onSessionRotated`）推送新令牌，绝不复用同文档 URL `#token=` 导航，也不信任外部任意 hash；渲染层原地切换 `QuestClient`、屏蔽旧连接迟到 `4001`/`401` 误退登并保留同人草稿，主动撤销（`session_revoked`）仍立即退登清屏。
  - **默认关闭与失联不回退（fail-closed）**：Windows / macOS（未具备实机核验的 OS 隔离）及 Linux 缺失 `/etc/quest/broker-client.json`（且 `/etc/quest` 不存在或为受信任空目录）时保持原行为并明确报告状态（桌面端返回 `state: 'unavailable'` / `reason: 'service_missing'`，Daemon 不启用 Bot 身份覆盖）；若专用目录 `/etc/quest` 权限或属主不可信、首次观察到配置后读取消失，或配置未通过信任校验，桌面端明确拒绝为 `reason: 'isolation_unverified'`，Daemon 启用阻断源（`blocked_no_fallback`）；配置有效启用后若隔离服务离线或失联，桌面端与 Daemon（`createCrossProcessBotIdentitySource`）均严格阻断，绝不回退个人 Git 身份或本地普通文件。
  - **Bot 显式例行系统核验与高风险独立校验**：在 Linux 启用隔离且例行核验缓存为空时，被动状态刷新（`github_bot.get_status`）保持非交互绝不弹窗，仅在受信隔离、会话存活且服务端明确返回 `interactiveHumanVerificationAvailable: true` 时在「智能体管理」Bot 设置区展示「系统核验解锁」按钮；用户显式点击触发 `window.questDesktop.verifyGitHubBotHuman()`（`github_bot.verify_human`）并在完成后重读实时状态（不把未缓存结果当成假成功，撤销/切换/迟到响应均不放行）；导入、轮换私钥与解绑仍每次独立执行高风险系统核验（`high_risk`），不得借普通例行验证放行。
  - **实时会话校验与隔离端持有秘密**：主进程通过 `DaemonManager.verifyHumanSession()` 实时向受信任 Daemon 校验人类会话（不信任启动缓存或渲染层，撤销或进程退出后锁定旧会话直至出现可信新会话）；主进程不接触任何令牌、短码、PEM 或路径；返回结果按与 A/C 线统一的账号/仓库白名单清洗，仅在受保护来源具备 `verified_binding` 证明时放行 4-4 形态真实账号，失败不透传原始错误文本；状态以服务实时重读为准，`opened` 仅表示隔离端受保护引导已启动；仅当服务明确确认当前会话流程为 `pending` 时向渲染层透传非秘密布尔字段 `authorizationPending: true`（绝不传 `requestId`、`flowId` 或短码），以便设置页在提前刷新或关闭重开时保留取消控件并防止重复启动。
  - **流程归属、并发与防迟到回写**：`opened` 后继续保留活跃流程归属直至隔离服务回报终态（通过 `activeRequestId` 严格要求 `activeFlowRequestId === 原请求ID` 且 `activeFlowState` 为明确终态才释放，`null`/缺失/错 ID/单独状态均不释放，避免旧结果误清同账号重认证或新流程）或被取消/超时，同时拒绝并发及顺序重复启动；在取消、窗口销毁、主文档重载、会话失效、流程超时、服务断连或非空服务替换时递增代际并按原 `sessionId + requestId` 精确取消旧流程，确保旧取消不作用新会话、旧服务迟到响应不回写。

## 生命周期与实例隔离

- **单实例**：在调用 `app.requestSingleInstanceLock()` 前先按运行模式设置独立的 `userData` 目录。重复启动同一实例时自动聚焦已有窗口，避免并发操作同一 SQLite 数据库。
- **关闭窗口后台继续**：关闭主窗口默认隐藏到后台，Daemon 与会话继续运行；可通过托盘、应用菜单、macOS Dock 或再次启动恢复窗口。
- **退出提醒与取消**：明确退出时主进程查询托管 Daemon 中的活跃会话与排队投递；存在运行中任务（或状态无法确认）时弹窗提醒，默认选项为「取消（保持后台运行）」。确认退出后按平台回收 Daemon 进程树。
- **开发实例隔离**：开发模式（`npm run dev:desktop` 或 `QUEST_DESKTOP_MODE=dev`）通过跨平台启动器 `apps/desktop/scripts/dev.mjs` 启动，按工作树路径哈希生成独立 `profile`，使用独立的 `userData`、单实例锁、SQLite 数据库、独立凭据文件（经 `QUEST_CREDENTIALS_PATH` 传入 Daemon）和动态空闲端口（`0`），并拒绝指向稳定版默认数据库或凭据路径；重启开发实例不会打断稳定版任务。
- **Linux Wayland 显示兼容与可回退启动**：`apps/desktop/scripts/dev.mjs` 与 `apps/desktop/scripts/start.mjs` 共用 `apps/desktop/scripts/launch-utils.mjs`。在 Linux Wayland 会话（检测到 `WAYLAND_DISPLAY` 或 `XDG_SESSION_TYPE=wayland`，且非 `XDG_SESSION_TYPE=x11`）下默认追加 `--ozone-platform-hint=auto`，避免 Electron 在 XWayland GLX 路径触发 `GetVSyncParametersIfAvailable` 与黑屏，同时保留硬件 GPU 加速与渲染沙箱；纯 X11 会话、Windows 与 macOS 不注入该参数。若用户显式传入 `--ozone-platform` / `--ozone-platform-hint` 或设置 `ELECTRON_OZONE_PLATFORM_HINT`，启动器完全尊重用户配置；需要软件渲染回退时可显式传入 `--disable-gpu` 或设置 `QUEST_DESKTOP_DISABLE_GPU=1`（绝不默认全平台关闭 GPU，绝不关闭沙箱）。

## 常用命令

需先在仓库根目录构建依赖与前端/Daemon 产物：

```text
npm run build
npm run dev:desktop     # 启动隔离的开发实例
npm run start:desktop   # 启动桌面端
npm run test:desktop    # 运行桌面端单元与集成测试（仅用临时 HOME/DB/端口）
```

常用环境变量：

- `QUEST_DESKTOP_MODE=dev|stable`：指定开发或稳定模式（未打包默认 `dev`）。
- `QUEST_DESKTOP_PROFILE=<name>`：自定义开发实例标识。
- `QUEST_DESKTOP_USER_DATA_DIR` / `QUEST_DESKTOP_DATA_DIR` / `QUEST_DB_PATH` / `QUEST_CREDENTIALS_PATH`：覆盖数据、数据库与凭据路径（开发模式拒绝指向稳定版默认路径）。
- `QUEST_PORT`：覆盖 Daemon 端口（稳定版默认 `4317`，开发实例默认 `0` 动态分配）。
- `QUEST_DESKTOP_DAEMON_URL`：连接外部已有 Daemon（不托管子进程，也不绕过 UI 配对流程）。
- `QUEST_DESKTOP_WEB_URL`：开发时将前端静态请求代理到指定 Vite 地址。
- `QUEST_NODE_BIN`：指定独立 Node.js 可执行文件路径。
- `ELECTRON_OZONE_PLATFORM_HINT`：覆盖 Linux Electron Ozone 后端提示（如 `x11`、`wayland`、`auto`）；命令行显式传入 `--ozone-platform=...` 或 `--ozone-platform-hint=...` 同样优先生效。
- `QUEST_DESKTOP_DISABLE_GPU=1`：显式回退为软件渲染（等效于追加 `--disable-gpu` 并调用 `app.disableHardwareAcceleration()`）；默认不关闭 GPU 加速。

## 三平台支持与当前验证状态

- **路径策略**：Linux 使用 `${XDG_CONFIG_HOME:-~/.config}`，macOS 使用 `~/Library/Application Support`，Windows 使用 `%APPDATA%`；全程使用跨平台 `node:path`，支持含空格与中文路径。
- **进程回收**：Linux/macOS 通过独立进程组 `SIGTERM` 优雅退出并持续检查整个进程组（含父进程先退出后的后代），超时升级 `SIGKILL`；Windows 通过 `taskkill /pid <pid> /T` 优雅终止整棵树并在超时后升级 `taskkill /pid <pid> /T /F`；仅回收自身托管的进程树，保留外部非托管 Daemon。
- **验证覆盖**：已在 Linux 完成桌面端 77 项（含真实 `decision.sock` + `linux-peercred-helper` + 真实 Daemon 双 PR #42/#43 与锁屏轮换 E2E）、Web 端 58 项及 Daemon 相关回归，并在 Linux niri Wayland 会话（隔离临时 `HOME`/DB/凭据/动态端口、headless 模式）完成限时 Electron 真实入口与已开窗口会话轮换验收；Linux 纯 X11 会话、独立系统服务账号部署与 Polkit/PAM、Windows 实机与 Windows Hello、macOS 签名 XPC 与 Touch ID 及真实 GitHub 账号尚未验证。

## 依赖与后续缺口（待后续里程碑与跨工作区协调）

1. **Web UI 窄接口接入**：桌面端已通过 `window.questDesktop.selectDirectory()` 提供目录选择能力，`apps/web` 本次未修改，待后续项目管理界面（M3.5.3）按需接入。
2. **真实 Agent 与打包后 MCP 联调**：M3.5.1 已通过 PR #4 合入 `main`，后续需在打包产物中联调本机 Git、真实 Agent CLI 发现与打包后的 MCP 启动。
3. **安装包构建与三平台 CI**：本次交付可运行的 Electron 外壳与最小闭环，未引入安装包打包工具（如 `electron-builder` / `electron-forge`）及 CI 流水线变更。

> 更新时机：变更桌面端启动方式、安全边界、隔离策略或补齐上述缺口时同步更新本文档。
