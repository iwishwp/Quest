# 任务列表与工作树共享操作

已确认（M3.5.4 B 后台能力落地）。人和获授权的 Agent 通过同一套统一操作引擎查询任务列表并管理单个 Task 的 Git Worktree，同等授权下返回一致结果，敏感变更保留人类决定权与安全隔离边界。

## 意图

人类用户可通过 Web / QuestClient / 统一操作接口查看任务列表与工作树状态，并创建或归档独立 Git Worktree；本地编码 Agent（含后续 CLI 入口）在明确授权范围内也可查询自己可见的任务与工作树，并在获得人类明确批准后安全地创建或归档工作树。

## 行为

所有操作共用 [ADR 0007](../adr/0007-quest-operations.md) 统一操作引擎、权限策略、任务级队列锁、运行目录解析、脱敏与审计：

- **`task.list`**（只读，`allow_if_granted`）
  - 入口：人类可用 `GET /api/tasks`、`GET /api/snapshot` 或 `POST /api/operations/execute`；Agent 用 `POST /api/operations/execute`（CLI 按操作定义动态调用）。
  - 作用域与筛选：支持按 `projectId`、`status`、`tag`、`query` 筛选。`quest` 作用域返回全部匹配任务；`project` 作用域仅返回所属项目任务；`task` 作用域仅返回该任务本身。跨项目或跨任务筛选一律 `403` 拒绝，绝不泄露越权范围任务。
- **`worktree.read`**（只读，`scopeKind: task`，`allow_if_granted`）
  - 目标：`targetId` 为 `taskId`。
  - 入口：人类可用 `GET /api/tasks/:taskId/worktree` 或 `POST /api/operations/execute`；Agent 用 `POST /api/operations/execute`。
  - 结果：返回 `TaskWorktreeInfo`（`baseCwd`、`effectiveCwd`、`isGitRepo`、`worktree`、`worktreeRequired`、`worktreeError`、`hasSetupScript` 以及活动 Worktree 的未提交改动摘要 `dirty` / `dirtyFiles`）。
- **`worktree.create`**（写操作，`scopeKind: task`，需 `idempotencyKey`，Agent `require_approval`）
  - 目标：`targetId` 为 `taskId`。
  - 入口：人类可用 `POST /api/tasks/:taskId/worktree` 或 `POST /api/operations/execute`；Agent 用 `POST /api/operations/execute` 发起申请，仅人类可通过审批接口放行。
  - 共享规则与安全拒绝：
    - 复用人类路径的 `pendingWorktreeOps` 任务锁、活动会话阻断（`409 worktree_change_blocked_by_active_run`）、非 Git 仓库拒绝（`400 not_a_git_repository`）、空闲句柄驱逐与队列恢复，以及既有 `worktreeRequired` 失败保护。
    - 已有未归档 Worktree 时拒绝重复覆盖（`409 worktree_already_exists`）。
    - Agent 不允许传入与任务绑定目录不同的 `repoPath`（`403 worktree_repo_override_denied`），须由人类在任务设置或人类入口指定。
    - 仓库或目标引用包含 `.quest/setup.sh` 时，Agent 入口拒绝执行未经审批的脚本且不创建半成品 Worktree（`403 worktree_setup_script_requires_human`），提示由人类核查脚本后通过人类入口创建。
- **`worktree.archive`**（写操作，`scopeKind: task`，需 `idempotencyKey`，Agent `require_approval`）
  - 目标：`targetId` 为 `taskId`。
  - 入口：人类可用 `DELETE /api/tasks/:taskId/worktree` 或 `POST /api/operations/execute`；Agent 用 `POST /api/operations/execute` 发起申请，仅人类可批准。
  - 共享规则与安全拒绝：
    - 复用人类路径的任务锁、活动会话阻断、空闲句柄回退驱逐与历史兼容。
    - Agent 归档禁止强制删除（传 `force: true` 返回 `403 worktree_force_archive_denied`）。归档前校验受管 Worktree 注册状态与 `git status --porcelain --untracked-files=all`；若存在未提交/未跟踪文件（`409 worktree_dirty_requires_human`）或无法核实目录状态（`409 worktree_archive_unverified_state`），拒绝删除并保留文件，提示先提交/清理或由人类确认处理；安全归档执行不带 `--force` 的 `git worktree remove`。
- **审批绑定、重启与并发重试**
  - 沿用现有 M3.5.0 审批票据机制（不并行重写 M3.5.5）：批准绑定申请者、操作、`taskId`、参数指纹与 `idempotencyKey`。等待审批或批准后重启 Daemon，原票据有效；若修改 `taskId`、分支参数或幂等键，原批准自动失效并拒绝。
  - 相同 `idempotencyKey` + 相同参数的并发或重启后重试返回去重结果，不重复创建/归档；相同 `taskId` 的并发不同请求由任务锁串行隔离并返回 `409 worktree_operation_in_progress`。
  - 人类已有 HTTP 入口保持向后兼容（未传 `clientMsgId` 时由服务端生成单次幂等键），且 Agent 令牌直接访问人类端点一律 `401` 并记录脱敏审计。

## 验收

1. **列表授权隔离**：在两个项目及未归属任务下，人类、`quest`、`project`、`task` 四类身份调用 `task.list`，确认结果严格落在各自授权范围，跨项目/跨任务筛选返回 `403`。
2. **人与 Agent 对照创建与归档**：对同一真实临时 Git 仓库任务，分别由人类入口与获批准的 Agent 执行 `worktree.read`、`worktree.create`、`worktree.archive`，核对返回结构、运行目录切换（含模拟 Runtime 下一轮在 Worktree 运行，归档后回退原目录）、WebSocket 同步与脱敏审计一致。
3. **安全拒绝路径**：
   - Agent 传入其他仓库 `repoPath` -> `403 worktree_repo_override_denied`，源目录与任务不变。
   - 仓库含 `.quest/setup.sh` -> Agent 获批执行仍 `403 worktree_setup_script_requires_human`，脚本未运行、无残留目录；人类入口可正常执行。
   - Worktree 含未提交或未跟踪文件 -> Agent 获批归档 `409 worktree_dirty_requires_human`，文件完整保留；清理/提交后可成功归档。
4. **重启、参数篡改、并发与活动会话**：审批后重启 Daemon，篡改 `branch` 或 `targetId` 被拒；并发重复请求去重；活动 Runtime 运行中拒绝创建/归档。
