# BaseAgent 可用性检测与正式环境去演示化

## 意图

用户在正式环境启动 Quest 时，希望直接面对真实工作台与本机可用的编码 Agent（Codex、Antigravity `agy`、Pi），不再看到 Demo Bot 或自动生成的假演示任务，也绝不发生静默回退到 Mock 的情况。升级旧版数据库时，真实任务、预设与历史消息必须完整保留，仅对可明确识别的未修改旧演示数据提供安全清理入口。

## 已确认行为

### 正式环境去演示化与禁止回退 Mock
- 首次启动正式环境时，Daemon 仅注册真实 BaseAgent（`Antigravity`、`Codex`、`Pi`），不注册 `role-demo-bot`，不自动生成 `#101 / #102 / #118 / #131` 演示任务，且不默认挂载 `MockAgentRuntime`。
- 运行时缺失或目标角色为 `mock` 时，Daemon 明确拒绝并报错（`mock_runtime_disabled` / `runtime_not_available`），绝不静默回退到 Mock。`MockAgentRuntime` 仅允许在显式隔离测试中注入使用。

### 旧库兼容与安全清理
- 打开既有数据库时，不自动删除任何任务、会话、消息或协作组预设，不改派历史消息的 `authorId`（历史 `role-demo-bot` 消息与参与者名称保持原样可读）。
- 提供只读检查接口 `GET /api/maintenance/legacy-demo` 与显式确认清理入口 `POST /api/maintenance/legacy-demo/cleanup`（统一操作 `maintenance.cleanup_legacy_demo`，严格人类独占，禁止 Agent 调用）：
  - 仅当旧演示任务（`task-101 / 102 / 118 / 131`）的编号与标题未被修改、无 Worktree、无外部真实会话 ID、无非预设消息且未关联外部真实任务时，才标记为可安全清理。
  - 存在任何修改或真实活动迹象的任务一律保留，并在界面与接口结果中说明保留原因。
  - 仅当清理后不再有任何保留任务、会话或协作组预设引用 `role-demo-bot` 时，才移除该旧角色；否则保留数据库记录但禁止在正式环境中继续执行。

### 本机 BaseAgent 可用性检测与重检
- Daemon 自动检测本机 `Codex`、`Antigravity (agy)`、`Pi` 的可用性，采用跨平台路径解析（Windows `PATHEXT`/`;`/引号路径、Linux/macOS `:`/`X_OK`）与脱敏子进程环境（剥离所有 Quest 凭据与引导码），严禁触发计费模型调用或读取用户私人凭据。
- 严格区分四类状态，**绝不把可执行文件存在等同于已登录**：
  - `not_found`（未找到）：在 `PATH` 中未找到可执行文件。
  - `unavailable`（无法启动）：可执行文件存在，但权限不足、启动崩溃或无法以对应运行时模式启动（如 Linux 系统自带的数学工具 `pi` 无法以 `--mode rpc` 启动）。
  - `unverified`（状态待确认）：可执行文件可启动，但登录/认证或模型就绪状态未确认（如未登录、认证失效或无可用模型凭据）。
  - `available`（可用）：可执行文件可启动且非计费运行时/认证探测确认就绪。
- 支持随时重新检测（`POST /api/agents/availability/recheck`），刷新缓存、清除受影响角色的模型目录缓存，并通过 `agent_availability.updated` 事件实时同步到所有 Web 客户端。
- **人与授权 Agent 对等（ADR 0007）**：`agent.list_availability` 与 `agent.recheck_availability` 接入统一操作引擎，人类与获明确授权的 Agent 共享同一业务逻辑与审计记录；未授权 Agent 被拒绝。

### 界面入口与异常恢复
- **总览与设置**：展示各 BaseAgent 状态与原因提示，提供一键「重新检测」；全部不可用时显示明确提示并仍允许查看历史或创建纯记录任务。
- **新建 / 派生 / 预设组 / 已有任务**：默认优先选中可用或待确认的真实 BaseAgent；展示成员状态与重检入口；旧预设中包含 `role-demo-bot` 时标记为「已停用（旧 Mock）」，不删除预设并允许移除替换；CLI 安装或登录恢复后点击重检即可恢复模型发现与正常执行。

## 验收场景

### A1 · 首次正式启动
- **前提**：隔离空临时目录与新 SQLite 数据库启动 Daemon 与 Web。
- **预期**：任务列表为空（0 个演示任务），可选角色仅含 `Antigravity`、`Codex`、`Pi`（无 `Demo Bot`），无清理旧演示横幅；界面清晰展示三者本机检测状态。

### A2 · 旧库升级兼容与安全清理
- **前提**：旧版数据库含预设演示任务，其中一条已追加真实用户消息，且存在一条真实用户任务与一个引用 `role-demo-bot` 的自定义预设。
- **预期**：升级打开后全部历史任务、原始消息归属与预设完好；尝试向旧 `Demo Bot` 发消息返回 `mock_runtime_disabled` 且无 Mock 回复；执行安全清理仅移除未修改的演示任务，保留含真实记录的任务与预设并给出原因；Agent 调用清理被拒绝（`403`）。

### A3 · 四态区分、全部不可用与缺失恢复
- **前提**：隔离 PATH 环境下依次模拟全部缺失、启动失败/非 Pi 工具、存在但未登录、登录恢复。
- **预期**：准确呈现 `not_found` / `unavailable` / `unverified` / `available`；未登录绝不误报为 `available`；全部不可用时仍可创建纯记录任务；恢复后点击重检即通过 WebSocket 同步更新并恢复模型列表拉取。

### A4 · 人与授权 Agent 操作对等与环境脱敏
- **前提**：为外部 Agent 签发 `agent.list_availability` / `agent.recheck_availability` 作用域授权，并在父进程注入 `QUEST_*` 凭据变量。
- **预期**：授权 Agent 与人类 GUI 获得一致可用性结果；探针子进程环境不包含任何 `QUEST_*` 敏感变量；未授权 Agent 调用返回拒绝并记入脱敏审计。
