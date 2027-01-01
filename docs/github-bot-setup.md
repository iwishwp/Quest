# GitHub Bot（独立 GitHub App）配置与 AgentProfile 绑定指南

本指南说明如何在 Quest 中为 **公输（执行者）** 与 **明鉴（独立审查者）** 各自配置独立的 GitHub App，并将其安全绑定到对应的 `AgentProfile`。

> **安全边界先决条件**
> - 私钥 `.pem` 仅通过受信任的桌面端原生文件选择器交由 **OS 隔离凭据服务** 读取和保管，绝不进入浏览器渲染层、普通进程、数据库或日志。
> - 普通 Web 浏览器、缺少隔离凭据服务或未完成系统级真人核验时，绑定、轮换与解绑一律**明确禁用**，绝不降级为普通文件存储或返回伪成功。
> - 公输与明鉴必须使用**互不共用的独立 GitHub App**，且严禁与人类审批账号混用。

## 1. 首次创建：最小权限 GitHub App 注册向导

尚未创建 GitHub App 时，可在「智能体管理 -> GitHub Bot 身份绑定」展开最小权限注册向导，或按以下最小权限在 [GitHub App 创建页](https://github.com/settings/apps/new) 新建私有 App：

| 角色 | 适用 Profile | Repository permissions（最小权限） | 严禁授予 |
|---|---|---|---|
| **执行者 (`executor`)** | 公输 | `contents: write`、`pull_requests: write`、`metadata: read` | `checks: write`、`administration`、`workflows`、All repositories |
| **独立审查者 (`reviewer`)** | 明鉴 | `checks: write`、`pull_requests: read`、`contents: read`、`metadata: read` | `contents: write`、`pull_requests: write`、`administration`、`workflows`、All repositories |

创建步骤：
1. 新建私有 App（取消 Public、关闭非必需 Webhook、关闭 OAuth on install）。
2. 按上表勾选最小 Repository permissions。
3. 在 **Private keys** 区域点击 **Generate a private key** 下载未加密 RSA `.pem` 文件，并记录 **App ID** 或 **Client ID**。
4. 进入 **Install App** 页面，选择目标账号/组织并勾选 **Only select repositories**，仅授权需要协作的目标仓库。

## 2. 接入已有 GitHub App 并绑定到 AgentProfile

1. 在 Quest 桌面端打开 **智能体管理 (AgentProfile)**，选中目标智能体（如公输或明鉴）。
2. 选择角色边界（`executor` / `reviewer`），填入 **App ID**（或 **Client ID**）和目标仓库（`owner/repo`，可逗号分隔）；**Installation ID** 可留空自动核验。
3. 点击 **选择 PEM 文件并核验绑定**，在系统原生文件选择器中选中本地 `.pem` 文件。
4. 隔离服务将自动核验：
   - 私钥格式（拒绝符号链接、加密口令 PEM、弱密钥）；
   - App ID / Client ID / 所有者与 Bot 稳定 `node_id`；
   - 最小权限边界（越权或缺失必需权限均拒绝）；
   - 目标仓库安装范围（默认拒绝 `All repositories`）。
5. **未安装引导**：若私钥与 App 身份核验通过但尚未安装到目标仓库，界面会显示明确的安装引导（含 `https://github.com/apps/<slug>/installations/new` 与勾选步骤），不会写入伪绑定；完成安装后点击 **完成安装后重试核验** 即可。

## 3. 轮换私钥、解绑与更换基座

- **轮换私钥**：先在 GitHub App 设置（`Credentials -> Key pairs -> New key`）生成新 `.pem`；在 Quest 勾选确认并点击 **选择新 PEM 并轮换**。新密钥核验生效后版本号递增、旧安装令牌立即失效，随后请前往 GitHub 手动撤销旧密钥。
- **本地解绑**：点击 **本地解绑** 会从隔离服务清除本地私钥并失效绑定引用；不会自动删除磁盘原 `.pem` 文件，也不会自动撤销 GitHub 端密钥或卸载 App，请按需在 GitHub 端完成撤销。
- **更换默认 BaseAgent 保留绑定**：GitHub Bot 绑定按稳定的 `AgentProfile.id` 关联。更换公输或明鉴的默认 BaseAgent（如 `codex` <-> `acp` <-> `pi-rpc`）时，已有 GitHub Bot 绑定引用与提交身份会自动保留，且不会扩大或转移权限。

## 4. 独立服务账号安全导入 PEM 与受保护持久化

### 4.1 独立服务账号如何导入 `.pem`（严禁扩大原文件可读权限）

生产模式下隔离凭据服务以独立系统账号（例如 `quest-broker`）运行，通常无法直接读取用户家目录下 `0600` 权限的 `.pem` 文件。**严禁**为迁就读取而对原 `.pem` 执行 `chmod o+r`、`chmod 644` 或将其复制到 `/tmp` 等共享目录；受保护导入校验（`createTrustedPemImportFromProtectedFile`）在 POSIX 上会直接拒绝任何 group/other 可读写的导入源与符号链接。

以下明确区分**当前已实现**与**后续待办（未落地）**的导入及清理方式：

- **已实现（当前生产模式可用）：按 App ID 固定命名的受控一次性 Staging 交接**
  - 独立服务账号（如 `quest-broker`）独占 `0700` 专用暂存目录（`--bot-pem-staging-dir`，严禁与 `--secret-dir`、主密钥或套接字目录重合/嵌套）；桌面账号无需浏览该目录。
  - 管理员或受控部署脚本将下载的 `.pem` 复制为按 **GitHub App ID** 固定命名的 `0600` 一次性副本 `github-app-<AppID>.pem`（例如 App ID 为 `7001` 时命名为 `github-app-7001.pem`）：
    ```text
    install -m 0600 -o quest-broker -g quest-broker \
      /path/to/downloaded-app.pem \
      /var/lib/quest-broker/staging/github-app-7001.pem
    ```
  - 桌面端在 `pemHandoffMode: 'broker_staged_app_id'` 下**不打开文件选择器浏览 `0700` 目录**，而是由桌面主进程弹出**受保护确认对话框**，明确展示目标 Profile、操作（导入绑定 / 轮换私钥）、目标 App ID 及所需预置文件名 `github-app-<AppID>.pem`：
    - 禁止无提示导入；用户取消时不调用 Broker、不接触也不删除暂存文件；
    - 确认后仍须在 Broker 侧完成独立的系统级高风险真人核验（Polkit/PAM）；
    - 导入时 Broker 仅根据已确认目标 `App ID` 在专用目录内解析 `github-app-<AppID>.pem`；轮换时仅根据**服务端既有活跃绑定**的 `appId` 解析，绝不接收渲染层或客户端传入的任意路径、私钥文本或自定义文件名；
    - 读取校验为有效未加密 `>=2048` 位 RSA PEM 并核对同一 `(dev, ino)` 非符号链接后，仅删除该一次性 staging 副本并报告清理失败，用户原下载文件绝不修改；旧版/开发夹具仍保持兼容，但生产宿主绝不降级到任意路径导入。
- **已实现（当前代码可用）：受保护主密钥加载**
  - 支持直接传入 32 字节 `masterKey`（如由 `systemd` `LoadCredential` 读取后注入）或 `0400`/`0600` 属主 `quest-broker` 的 `masterKeyFile`。
- **后续待办（尚未在桌面端/IPC 落地）：原生文件句柄传递（Unix Socket `SCM_RIGHTS` / OS Handle）**
  - 后续计划由桌面主进程在当前用户上下文打开只读文件描述符并经 `SCM_RIGHTS`（Linux/macOS）或等价原生句柄（Windows）直接传给独立服务，使原 `.pem` 无需管理员预置一次性副本即可被安全读取；在该原生句柄方案落地前，生产独立账号部署统一采用上述 `0700` 专用 staging 目录 + `github-app-<AppID>.pem` 交接方案。

### 4.2 受保护持久化存储、跨进程锁、受限传输与重启行为

- **加密落盘**：绑定元数据与活跃私钥沿用项目 AES-256-GCM + AAD 方案加密写入 `0700` 凭据目录中的 `0600` 文件（原子临时文件 + `fsync` + `rename`），磁盘不留明文私钥或 PEM。
- **跨进程原子互斥与保守崩溃恢复**：写入全程持有 `O_CREAT | O_EXCL | O_NOFOLLOW` 锁文件（`.<store>.lock`，`0600`），覆盖读修订号校验到原子替换完成。并发锁冲突或残留未清理锁一律 fail-closed 返回 `VERSION_CONFLICT`，**绝不按超时偷锁**；正常失败/版本冲突在 `finally` 自动释放自身锁，进程异常崩溃残留锁需人工核查确认后再清理恢复。
- **不持久化短期票据**：GitHub App JWT 与短期安装令牌（`ghs_*`）仅驻留内存并在轮换、停用、解绑或重启时失效，绝不写入磁盘。
- **故障隔离与回滚**：目录/文件权限漂移、符号链接替换、密文损坏、主密钥不匹配或并发版本冲突均 fail-closed 拒绝；绑定/轮换写入失败时自动回滚内存状态，不留半状态。
- **真实受限传输**：`createRestrictedGitHubHttpClient` 默认关闭，仅在显式启用后访问固定官方 `https://api.github.com`，禁用重定向与缓存，严格按公输/明鉴最小权限组合、固定独立审查检查名与摘要格式校验方法/路径/查询参数/JSON 请求体及唯一请求头，支持流式响应字节上限中止并对超时和网络异常脱敏。

## 5. 输出契约（供 C 线合入/审查消费）

隔离服务对外及下游消费者（C 线）仅输出**非秘密绑定引用**与 **GitHub Bot 提交身份**：

- `GitHubBotBindingRef`：`bindingId`、`version`、`profileId`、`role`、`status`、`appId`、`appNodeId`、`clientId`、`appSlug`、`installationId`、`repositories`（含稳定 `id` / `nodeId` / `fullName`）、`permissions`、`publicKeyFingerprint`。
- `GitHubBotCommitIdentity`：
  - `name`: `<appSlug>[bot]`
  - `email`: `<botId>+<appSlug>[bot]@users.noreply.github.com`
  - `botId` / `botNodeId` / `botLogin`

## 6. 三平台隔离边界与当前限制

| 平台 | 隔离机制 | 当前状态 |
|---|---|---|
| **Linux** | 独立服务进程 + Unix socket 双向内核 `SO_PEERCRED` + `0700` 加密凭据目录 + 系统级真人核验（Polkit/PAM） | 加密持久化存储、受限传输工厂与合成验收已通过；生产默认保守关闭，需独立服务账号部署并完成真实 GitHub App 验收后启用 |
| **Windows** | 独立 Windows Service 命名管道 + DACL + 客户端令牌 SID + Windows Hello | 边界已定义，实机未验证，默认保守禁用 (`service_missing`) |
| **macOS** | 签名 XPC / Mach Service + `audit_token_t` + 独立 Keychain + LocalAuthentication | 边界已定义，实机未验证，默认保守禁用 (`service_missing`) |
