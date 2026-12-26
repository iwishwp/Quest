---
name: quest-cli
description: 使用 Quest CLI 在受控授权下查询和操作 Quest（发现操作、查看项目与任务、更新状态与步骤、提交需审批写入并安全续办）。当本地编码 Agent 需要通过命令行与 Quest Daemon 交互时触发。
---

# Quest CLI 使用指引

当你需要从本地终端访问或更新 Quest 中的项目、任务、进度或工作树时，优先使用当前安装版本的 `quest` CLI（并保留既有 MCP 频道工具）。

## 第一步：按需读取本机帮助与当前操作清单

不要凭记忆猜测参数或假设 Daemon 已开放某项操作。先按需检查：

```text
quest --version
quest --help
quest <command> --help
quest ops --json
```

- `--help` 和 `--version` 完全离线执行，不读取也不输出任何令牌。
- `quest ops --json` 实时返回当前连接的 Daemon 已开放的全部操作、作用域、变更属性、幂等要求和 Agent 策略。
- 若调用前向兼容命令（如 `quest task list`、`quest worktree read/create/archive` 或 `quest exec <opId>`）返回退出码 `5`（`unknown_operation` / `operation_not_wired`），说明当前 Daemon 尚未开放该操作，如实告知用户，不要绕道读数据库或猜接口。

## 鉴权与安全边界（ADR 0007）

- **仅使用可撤销的 Agent Grant 令牌**（`qag_...`），通过环境变量 `QUEST_AGENT_TOKEN`、`--token-file <path>` 或 `--token-stdin` 传入；CLI 会在发包前拒绝人类会话（`qhs_...`）、引导码（`qboot_...`）或配对令牌（退出码 `3`）。
- **严禁使用 `--token` 命令行参数或在操作参数中携带凭据**（CLI 会在发包前以退出码 `2` 拒绝含敏感字段名/值或带密码 Git URL 的参数），避免凭据进入进程列表、Shell 历史、回执或日志。
- **严禁将令牌发送到不受信 URL**：默认仅允许本机回环地址（`127.0.0.1` / `localhost` / `[::1]`）；非回环地址必须使用 `https://` 且显式配置 `QUEST_ALLOWED_HOSTS`。CLI 永不跟随重定向。
- **严禁模拟人类、自批或直接读 SQLite 数据库**：遇到人类独占操作或越权拒绝（退出码 `4`），向人类说明缺失的授权范围并等待人工授权。

## 机器输出与退出码

自动化调用一律附加 `--json`，按退出码分支处理：

| 退出码 | 含义 | 推荐动作 |
|---|---|---|
| `0` | 成功（含幂等去重） | 读取 `data` 并继续 |
| `1` | 网络或执行异常 | 检查 Daemon 状态与日志，**不要盲目重放有副作用写入** |
| `2` | 参数错误或安全校验拦截 | 修正参数/URL/鉴权方式 |
| `3` | 未认证或令牌已失效/被撤销 | 停止调用，请人类重新签发 Agent Grant |
| `4` | 越权或人类独占操作 | 停止调用，向人类说明所需权限或交由人类操作 |
| `5` | 目标不存在或 Daemon 暂不支持该操作 | 核对 ID 或运行 `quest ops --json` 确认支持范围 |
| `6` | 幂等冲突、参数篡改、审批被拒或已消费 | 核实当前状态，切勿沿用冲突参数或强行重试 |
| `10` | 等待人类审批（`pending_approval`） | 向人类汇报 `approval.id` 与操作摘要，批准后再安全续办 |

## 写入幂等与审批安全续办

1. **有副作用的写入务必使用稳定的 `--idempotency-key <key>`**（若首次未传，CLI 会生成并在 JSON 中返回 `idempotencyKey`，请保存）。
2. **返回退出码 `10`（`pending_approval`）时**：
   - 操作尚未执行。记录返回中的 `approval.id`、`idempotencyKey` 与原始参数（或使用 `--save-request <path>` 保存不含凭据的请求回执）。
   - 向人类清晰说明申请的操作、目标与影响，等待人类批准。
3. **人类批准后安全续办**：
   - 复用**完全相同的原参数**、**原 `--idempotency-key`** 和 **`--approval-id <id>`** 重试，或直接执行 `quest resume <receiptFile> --approval-id <id> --json`。
   - 修改任意参数都会触发 `approval_params_mismatch`（退出码 `6`）；人类拒绝后会返回 `approval_rejected`（退出码 `6`）。
   - 若网络中断导致结果不明，先用只读命令核实目标状态，禁止换新幂等键盲目重放。
