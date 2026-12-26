# 审批与凭据请求

已确认；M3.5.5 第一批（Web 审批交互、审批执行态契约修复与桌面端只读安全存储窄接口）与第二批（人类会话审批实时同步、已批未执行显式撤销与批准后 24 小时自动过期）均已落地；受保护系统凭据交互与任务归属显式字段待后续补齐。用户在对话里了解后果，明确批准后操作才生效。

- 卡片展示申请者、所属项目或任务、具体操作、目标和影响。普通回复可以继续讨论。只有有权的人明确确认才能放行。拒绝或撤销授权后不执行。
- 批准绑定申请身份、操作、目标和具体参数。执行前再次校验。参数变化须重新申请。多个入口处理同一事项时同步最终状态，重复确认只执行一次。
- 密码或令牌通过系统认证或独立的受保护输入窗口提交。优先使用已有 Git 凭据。Agent 只收到操作结果。明文不得进入对话、模型、普通日志或审计记录。系统凭据能力不可用时提示配置，不降级为聊天输入。详见[凭据托管](profile-credentials.md)。

## M3.5.5 已落地（第一批：Web、桌面端与最小后端契约修复）

- **统一审批卡片与防盲批**：在当前 Task 对话区与可持续对话的侧边待处理审批区呈现 `OperationApprovalTicket` 卡片（覆盖无关联 Task 的项目/全局申请，以及 `worktree.create` / `worktree.archive` 等任务级审批，不另建独立收件箱）。修复 `registry.ts` 脱敏规则对 `targetPath` / `rootPath` 的误伤并同步清理持久化摘要中的 `qboot_` / `qhs_` / `qag_` 令牌，所有卡片展示路径（目标行、参数摘要、申请者与备注）统一脱敏；关键目标或路径（含 `project.clone`、`project.bind`、`worktree.create`、`worktree.archive`）缺失、部分脱敏或被截断时均禁止盲批（仅允许拒绝）。
- **准确执行生命周期、崩溃恢复与多端同步**：后端核销票据时先置为 `executing`（执行中），仅在执行器确认完成后转 `succeeded`（执行成功），失败转 `failed`（批准后执行失败）；Daemon 重启恢复时将残留的 `executing` 票据转为 `interrupted`（执行中断 · 结果未知，需人工核对，禁止自动重放）；旧版 `consumed` 状态显示为“已核销 · 结果未知”，不无证据声明成功。聊天回复不放行；重复确认或冲突返回 `404` / `409` 时自动回拉服务端最新状态。
- **凭据最小边界**：不自建明文密码或令牌输入框；桌面端只读窄接口 `quest:system-auth-status` 仅反映 Electron `safeStorage` 系统安全存储可用性，不将其当作本机 Git 凭据已配置的证据；Web 与桌面端按 Windows / Linux / macOS 给出 Git 凭据助手或 SSH Agent 配置指引。

## M3.5.5 已落地（第二批：实时同步、显式撤销与批准后 24 小时过期）

- **人类会话下实时同步与权限隔离**：
  - `QuestEventPayload` 新增持久化事件 `operation_approval.updated`，覆盖票据创建（`pending`）、批准/拒绝（`approved` / `rejected`）、显式撤销（`revoked`）、过期（`expired`）、核销开始（`executing`）、完成/失败/中断（`succeeded` / `failed` / `interrupted`）。
  - `Snapshot` 包含 `operationApprovals` 列表；WebSocket 仅在通过人类会话令牌（`qhs_...`）鉴权后推送实时事件与按 `afterSeq` 回放（超窗或失步时下发完整 `snapshot`），绝不向未授权连接或 Agent 泄露审批数据与事件；人类会话被撤销后立即断连（`4001`）并清空前端审批状态。
  - 多窗口与断线重连直接通过 Daemon 持久事件与快照保持一致，不再依赖前端轮询。
- **已有卡片内人类显式撤销（已批未执行）**：
  - `OperationApprovalStatus` 新增 `revoked`，提供仅限人类会话调用的 `POST /api/operation-approvals/:approvalId/revoke` 接口（Agent 令牌调用固定拒绝并记录审计）。
  - 人类可在已有审批卡片内对 `approved`（已批准、尚未开始执行且未过期）票据点击“撤销批准”；Agent 与普通聊天消息均不能撤销。
  - 已进入 `executing` 或终态（`succeeded` / `failed` / `interrupted` / `consumed` / `rejected` / `revoked` / `expired`）以及尚未批准的 `pending` 票据不可撤销，并发撤销与执行通过 SQLite 原子条件更新互斥，二者最多一方成功。
- **待审批永久保留与批准后 24 小时自动过期**：
  - `pending` 审批一直保留，不自动过期。
  - `approved` 票据自批准时刻起满 24 小时（`expiresAt = resolvedAt + 86_400_000`，含边界 `now >= expiresAt`）若尚未开始执行则自动转为 `expired`（`expiredAt`），并写入持久化事件通知在线人类窗口。
  - Daemon 在核销执行（`consumeOperationApproval`）时通过单条条件更新原子校验状态与时间；离线重启恢复与读/列表/定时巡检均会落盘已到期的 `approved` 票据。
  - 旧库中缺少 `expires_at` 的历史 `approved` 票据按 `COALESCE(resolved_at, created_at) + 24h` 补齐有效期；历史 `pending`、`executing`、`consumed` 及各终态不受影响；已开始执行（`executing`）及终态票据不会因超时而失效。
  - 已撤销或已过期的票据绑定原 `idempotencyKey` 时，CLI / Agent 携带原票据或原幂等键续办均返回 `409`（`approval_revoked` / `approval_expired`）并记录审计；申请方可使用新请求（新 `idempotencyKey`）重新发起审批。

## 待补齐的后端契约（M3.5.5 未模拟）

- **任务归属显式字段**：`OperationApprovalTicket` 对 `quest`/`project` 作用域申请尚未显式携带可选 `taskId`，前端仅在 `paramsSummary` 或所属项目可匹配时关联至当前任务对话。
- **受保护系统凭据交互**：私有仓库克隆的交互式系统认证挑战、取消重试与本机 Git 凭据探测尚无 Daemon 契约，前端仅展示可信系统凭据说明与配置指引。

## 验收

申请克隆私有仓库，等待审批时重启 Quest。恢复后修改目标目录，旧卡片无法放行。批准新请求并完成认证，从另一端再次确认只得到原结果。取消认证后可以重试，没有半成品项目，历史和日志不含输入值。双窗口下审批创建、批准、撤销与过期实时同步；Agent 无法撤销或续办已撤销/已过期票据，重新发起新请求可正常进入待审批。
