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

## 4. 输出契约（供 C 线合入/审查消费）

隔离服务对外及下游消费者（C 线）仅输出**非秘密绑定引用**与 **GitHub Bot 提交身份**：

- `GitHubBotBindingRef`：`bindingId`、`version`、`profileId`、`role`、`status`、`appId`、`appNodeId`、`clientId`、`appSlug`、`installationId`、`repositories`（含稳定 `id` / `nodeId` / `fullName`）、`permissions`、`publicKeyFingerprint`。
- `GitHubBotCommitIdentity`：
  - `name`: `<appSlug>[bot]`
  - `email`: `<botId>+<appSlug>[bot]@users.noreply.github.com`
  - `botId` / `botNodeId` / `botLogin`

## 5. 三平台隔离边界与当前限制

| 平台 | 隔离机制 | 当前状态 |
|---|---|---|
| **Linux** | 独立服务进程 + Unix socket 双向内核 `SO_PEERCRED` + `0700` 凭据目录 + 系统级真人核验（Polkit/PAM） | 临时非特权合成验收通过；生产默认保守关闭，需独立服务账号部署后启用 |
| **Windows** | 独立 Windows Service 命名管道 + DACL + 客户端令牌 SID + Windows Hello | 边界已定义，实机未验证，默认保守禁用 (`service_missing`) |
| **macOS** | 签名 XPC / Mach Service + `audit_token_t` + 独立 Keychain + LocalAuthentication | 边界已定义，实机未验证，默认保守禁用 (`service_missing`) |
