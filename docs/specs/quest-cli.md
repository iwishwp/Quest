# Quest CLI

已确认（M3.5.4 开发分支实现，尚未合入 `main`）。本地编码 Agent 通过 `quest` CLI 在受控授权下查询和操作 Quest，复用 [ADR 0007](../adr/0007-quest-operations.md) 的统一操作引擎与授权边界，同时保留现有 MCP 入口。

## 意图

本地 Agent（如 Codex、Antigravity、Claude Code 等）在工作目录中执行任务时，需要以稳定、结构化、可脚本化的方式发现已开放操作、查询项目与任务上下文、更新任务进度，并在需要人工审批时安全提交申请与续办，而无需模拟人类、读取本地数据库或暴露高权限凭据。

## 行为

- **复用统一授权入口**：所有在线操作仅通过 `@quest/client` 调用 Daemon 的 `GET /api/operations`（`listOperations`）和 `POST /api/operations/execute`（`executeOperation`）。不直接读取 SQLite 数据库，不调用人类独占或本地引导接口，不支持自批或提权。
- **离线自描述与在线发现**：
  - `quest --help`、`quest <command> --help`、`quest --version` 完全离线执行，不读取环境变量中的令牌，输出不含任何凭据。
  - `quest ops`（及 `quest ops show <operationId>`）实时向 Daemon 查询当前版本支持的操作清单、作用域、变更属性、幂等要求与 Agent 策略。
- **机器可读输出与明确退出码**：
  - 所有命令支持 `--json` 输出统一结构化 JSON；默认输出简洁可读文本。
  - 退出码区分成功与各类结果：`0` 成功（含幂等去重）、`1` 执行/网络异常、`2` 参数或安全校验错误、`3` 未认证/令牌失效或已撤销、`4` 越权/仅限人类操作、`5` 目标不存在或操作未受支持、`6` 幂等冲突/参数不匹配/审批已拒绝或已消费、`10` 等待人类批准（`pending_approval`）。
- **命令覆盖与前向兼容**：
  - 提供面向已开放能力的子命令：`project`（`list` / `read` / `bind` / `clone` / `rename` / `remove`）、`task`（`context` / `steps` / `status` / `update-steps` / `assign-project` / `create`）、`agent`（`availability` / `recheck`）。
  - 提供前向兼容入口 `task list`、`worktree`（`read` / `create` / `archive`）及通用执行 `quest exec <operationId>`；当当前 Daemon 尚未开放对应操作时，如实提示未受支持并返回退出码 `5`，引导使用 `quest ops` 核对当前可用操作。
- **凭据与传输安全**：
  - Agent 仅使用可撤销的 Agent Grant 令牌（`qag_...`），支持通过环境变量 `QUEST_AGENT_TOKEN`、`--token-file <path>` 或 `--token-stdin` 提供；三种来源均在发包前拒绝人类会话（`qhs_...`）、一次性引导码（`qboot_...`）或配对令牌等非 Agent Grant 凭据，且不回显原文。
  - 明确拒绝 `--token` 命令行参数，避免令牌进入进程列表、Shell 历史或日志；发送前校验操作参数中的敏感字段名与敏感值（含嵌套字段、Bearer/令牌原文与含凭据的 Git URL）并直接拒绝（退出码 `2`），所有错误输出自动脱敏。
  - 默认仅允许连接本机回环地址（`127.0.0.1`、`localhost`、`[::1]`），拒绝 URL 内嵌凭据并禁止跟随 HTTP 重定向；连接非回环地址必须使用 `https://` 且命中 `QUEST_ALLOWED_HOSTS` 白名单。
- **写入幂等与审批安全续办**：
  - 写入操作支持 `--idempotency-key <key>`；首次提交需幂等操作未传键时自动生成稳定键并在返回中回显。
  - 当操作需要人类审批时返回退出码 `10`，输出审批票据 ID、操作与参数摘要、幂等键及续办指引；可选 `--save-request <path>` 在发包前预检目标路径（拒绝覆盖非回执文件或符号链接），保存不含凭据的请求回执；若服务端已建票据但本地写回执失败，仍返回退出码 `10` 并保留票据 ID、幂等键与告警。
  - 人类批准后，Agent 使用原参数、原 `--idempotency-key` 与 `--approval-id`（或 `quest resume <path> --approval-id <id>`）安全续办；参数漂移、缺失原幂等键或审批被拒绝时明确报错（退出码 `2` 或 `6`），不盲目重放。
- **三平台兼容**：使用跨平台 Node.js API 处理路径、标准流与文件读写，兼容 Windows、Linux 和 macOS。

## 验收

1. **离线帮助与安全防线**：从仓库外任意目录运行 `quest --help` 与 `quest --version`，确认不依赖 Daemon 且不泄露环境变量中的令牌；传入 `--token` 或非回环未白名单 URL 时在发包前被拒绝（退出码 `2`）。
2. **发现、查询与改进度**：使用隔离临时 Daemon 与受控 Agent Grant，从外部目录执行 `quest ops --json`、`quest project list --json`、`quest task context <taskId> --json`、`quest task status <taskId> --status in_progress --json`、`quest task update-steps <taskId> --steps ... --json`，确认返回结构化结果且状态同步生效；调用当前未开放的 `quest task list` 或 `quest worktree read <taskId>` 时如实提示未受支持（退出码 `5`）。
3. **审批申请、防篡改与安全续办**：执行需审批的 `quest task create ... --idempotency-key <key> --json`，确认返回退出码 `10` 与审批票据；篡改参数带票据重试被拒（退出码 `6`）；人类批准后复用原参数、原幂等键和票据重试成功（退出码 `0`），再次重复提交返回去重结果且不重复创建任务。
4. **拒绝、越权与撤销**：申请 `quest project bind ...` 被人类拒绝后重试返回退出码 `6`；尝试调用 `auth.manage_grants`、`task.resolve_approval` 或跨 Task 读取/修改返回退出码 `4`；撤销 Agent Grant 后再次查询返回退出码 `3`。
