# Quest CLI 使用说明

Quest CLI（`@quest/cli`，命令名 `quest`）面向本机编码 Agent 提供结构化、可脚本化的命令行入口，复用 [ADR 0007](adr/0007-quest-operations.md) 的统一操作引擎（`listOperations` / `executeOperation`）与授权审批边界，同时保留既有 MCP 入口。设计约定见 [Quest CLI Spec](specs/quest-cli.md)，配套 Agent Skill 见 [.agents/skills/quest-cli/SKILL.md](../.agents/skills/quest-cli/SKILL.md)。

## 构建与调用方式

先在仓库根目录构建工作区产物：

```text
npm run build
```

可通过以下任意方式调用（均兼容 Windows、Linux 和 macOS）：

```text
# 1. 仓库根目录 npm 脚本
npm run quest -- --help

# 2. 直接用 Node 调用构建产物（支持从仓库外任意目录执行）
node /path/to/quest/packages/quest-cli/dist/bin.js --help

# 3. 通过 npm workspace / npx 链接后调用
npx quest --help
```

## 鉴权与安全约束

- **令牌来源**（仅接受可撤销的 Agent Grant 令牌 `qag_...`）：
  - 环境变量：`QUEST_AGENT_TOKEN`
  - 文件读取：`--token-file <path>`
  - 标准输入：`--token-stdin`
  - 三种来源均在发请求前拒绝人类会话（`qhs_...`）、一次性引导码（`qboot_...`）及配对凭据（退出码 `3`），且不回显原文。
- **禁止 `--token` 与参数内嵌凭据**：CLI 直接拒绝 `--token` 命令行参数及包含敏感字段名/敏感值（如 `Bearer ...`、令牌、含密码的 Git URL）的参数（退出码 `2`），防止凭据进入日志、回执或服务端；`--save-request` 会预检目标路径并拒绝覆盖已有非回执文件或符号链接。
- **目标地址保护**：
  - 默认连接 `QUEST_URL` 或 `http://127.0.0.1:4317`，也可通过 `--url <url>` 指定。
  - 默认仅允许本机回环地址（`127.0.0.1`、`localhost`、`[::1]`），拒绝 URL 内嵌账号密码，并禁止跟随 HTTP 重定向。
  - 如需连接受信远端地址，必须使用 `https://` 并将主机名加入 `QUEST_ALLOWED_HOSTS`（逗号分隔）。
- **离线帮助不泄密**：`quest --help`、`quest <cmd> --help`、`quest --version` 不连接 Daemon，不读取也不输出环境变量中的任何凭据。

## 常用命令

所有命令均支持 `--json` 输出统一结构化 JSON。

```text
# 发现当前 Daemon 开放的操作
quest ops --json
quest ops show task.create --json

# 项目操作
quest project list --json
quest project read <projectId> --json
quest project rename <projectId> --name "新名称" --json
quest project bind --path ./my-repo --name "我的项目" --idempotency-key bind-1 --save-request ./bind.req.json --json
quest project clone --remote https://example.com/repo.git --path ./repo --idempotency-key clone-1 --json
quest project remove <projectId> --idempotency-key remove-1 --json

# 任务与进度操作
quest task context <taskId> --json
quest task steps <taskId> --json
quest task status <taskId> --status in_progress --json
quest task update-steps <taskId> --steps '[{"title":"步骤一","status":"in_progress"}]' --json
quest task assign-project <taskId> --project <projectId> --json
quest task create --title "新任务" --description "说明" --project <projectId> --idempotency-key create-1 --save-request ./create.req.json --json

# 前向兼容入口（Daemon 尚未开放时如实提示未受支持，退出码 5）
quest task list --json
quest worktree read <taskId> --json
quest worktree create <taskId> --branch feat/demo --idempotency-key wt-1 --json
quest worktree archive <taskId> --idempotency-key wt-arch-1 --json

# 本机 BaseAgent 可用性
quest agent availability --json
quest agent recheck --json

# 通用操作执行与审批安全续办
quest exec <operationId> --target <id> --params '{"key":"value"}' --json
quest resume ./create.req.json --approval-id <approvalId> --json
```

## 退出码

| 退出码 | 含义 |
|---|---|
| `0` | 成功（含幂等去重 `deduplicated`） |
| `1` | 网络或服务端执行异常 |
| `2` | 参数校验或安全防线拒绝（如 `--token`、不受信 URL、续办缺少原幂等键） |
| `3` | 未认证或 Agent Grant 已失效/撤销（HTTP `401`） |
| `4` | 越权、跨作用域或人类独占操作（HTTP `403`） |
| `5` | 目标不存在或当前 Daemon 尚未支持该操作（HTTP `404` / `501`） |
| `6` | 幂等冲突、参数不匹配、审批已拒绝或已消费（HTTP `409`） |
| `10` | 等待人类审批（HTTP `202`，`pending_approval`） |

## 审批与安全续办流程

1. Agent 执行需审批操作（如 `task create`、`project bind`）并指定 `--idempotency-key`（可选 `--save-request <file>` 保存不含凭据的请求回执）。
2. CLI 返回退出码 `10`，输出 `approval.id`、`idempotencyKey` 与续办指引；操作尚未执行。
3. 人类操作者在 Quest 中审查并批准（或拒绝）该审批票据。
4. 批准后，Agent 使用原参数、原 `--idempotency-key` 与 `--approval-id`（或 `quest resume <file> --json`）续办。再次重复提交会安全去重，不会重复执行。

## 可复现的外部目录隔离验收步骤

以下命令使用独立临时 `HOME`、临时 SQLite 数据库和临时端口，不影响本机真实账号或现有工作树（自动化回归已内置于 `npm run test:cli`）：

```bash
# 1. 准备隔离环境与外部工作目录
TMP_ROOT="$(mktemp -d)"
mkdir -p "$TMP_ROOT/home" "$TMP_ROOT/workdir" "$TMP_ROOT/proj-a" "$TMP_ROOT/proj-b"
CLI_BIN="$(pwd)/packages/quest-cli/dist/bin.js"
DAEMON_BIN="$(pwd)/apps/daemon/dist/index.js"

# 2. 启动隔离临时 Daemon（读取控制台输出中的 baseUrl 与一次性引导码 qboot_...）
HOME="$TMP_ROOT/home" QUEST_HOST=127.0.0.1 QUEST_PORT=0 \
  QUEST_DB_PATH="$TMP_ROOT/quest.sqlite" \
  QUEST_CREDENTIALS_PATH="$TMP_ROOT/credentials.json" \
  node "$DAEMON_BIN" >"$TMP_ROOT/daemon.log" 2>&1 &
DAEMON_PID=$!

# 3. 人类端换取临时会话、创建示例项目/任务并签发可撤销 Agent Grant（见 packages/quest-cli/src/cli.test.ts）
# 4. 切换到外部目录运行真实 CLI：
cd "$TMP_ROOT/workdir"
QUEST_URL="$BASE_URL" QUEST_AGENT_TOKEN="$AGENT_TOKEN" node "$CLI_BIN" ops --json
QUEST_URL="$BASE_URL" QUEST_AGENT_TOKEN="$AGENT_TOKEN" node "$CLI_BIN" project list --json
QUEST_URL="$BASE_URL" QUEST_AGENT_TOKEN="$AGENT_TOKEN" node "$CLI_BIN" task status "$TASK_ID" --status in_progress --json
QUEST_URL="$BASE_URL" QUEST_AGENT_TOKEN="$AGENT_TOKEN" node "$CLI_BIN" task create \
  --title "CLI Task" --description "Approval flow" --idempotency-key cli-e2e-1 \
  --save-request "$TMP_ROOT/workdir/create.req.json" --json   # 预期退出码 10
# 人类批准后：
QUEST_URL="$BASE_URL" QUEST_AGENT_TOKEN="$AGENT_TOKEN" node "$CLI_BIN" resume "$TMP_ROOT/workdir/create.req.json" --json
# 越权、拒绝与撤销验证：
QUEST_URL="$BASE_URL" QUEST_AGENT_TOKEN="$AGENT_TOKEN" node "$CLI_BIN" exec auth.manage_grants --json  # 预期退出码 4
# 人类撤销 Grant 后：
QUEST_URL="$BASE_URL" QUEST_AGENT_TOKEN="$AGENT_TOKEN" node "$CLI_BIN" project list --json            # 预期退出码 3

# 5. 清理隔离进程与临时目录
kill "$DAEMON_PID" && rm -rf "$TMP_ROOT"
```

> 更新时机：变更 CLI 命令、退出码、鉴权/URL 安全策略或新增默认支持的操作时同步更新本文档与 [Quest CLI Spec](specs/quest-cli.md)。
