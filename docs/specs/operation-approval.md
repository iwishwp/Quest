# 审批与凭据请求

已确认；M3.5.5 Web 审批交互、审批执行态契约修复（`executing` / `succeeded` / `failed`）与桌面端只读系统安全存储状态窄接口已落地，实时事件推送与受保护凭据交互契约待后续补齐（见下方现状与待补齐契约）。用户在对话里了解后果，明确批准后操作才生效。

- 卡片展示申请者、所属项目或任务、具体操作、目标和影响。普通回复可以继续讨论。只有有权的人明确确认才能放行。拒绝或撤销授权后不执行。
- 批准绑定申请身份、操作、目标和具体参数。执行前再次校验。参数变化须重新申请。多个入口处理同一事项时同步最终状态，重复确认只执行一次。
- 密码或令牌通过系统认证或独立的受保护输入窗口提交。优先使用已有 Git 凭据。Agent 只收到操作结果。明文不得进入对话、模型、普通日志或审计记录。系统凭据能力不可用时提示配置，不降级为聊天输入。详见[凭据托管](profile-credentials.md)。

## M3.5.5 已落地（Web、桌面端与最小后端契约修复）

- **统一审批卡片与防盲批**：在当前 Task 对话区与可持续对话的侧边待处理审批区呈现 `OperationApprovalTicket` 卡片（覆盖无关联 Task 的项目/全局申请，以及 `worktree.create` / `worktree.archive` 等任务级审批，不另建独立收件箱）。修复 `registry.ts` 脱敏规则对 `targetPath` / `rootPath` 的误伤并同步清理持久化摘要中的 `qboot_` / `qhs_` / `qag_` 令牌，所有卡片展示路径（目标行、参数摘要、申请者与备注）统一脱敏；关键目标或路径（含 `project.clone`、`project.bind`、`worktree.create`、`worktree.archive`）缺失、部分脱敏或被截断时均禁止盲批（仅允许拒绝）。
- **准确执行生命周期、崩溃恢复与多端同步**：后端核销票据时先置为 `executing`（执行中），仅在执行器确认完成后转 `succeeded`（执行成功），失败转 `failed`（批准后执行失败）；Daemon 重启恢复时将残留的 `executing` 票据转为 `interrupted`（执行中断 · 结果未知，需人工核对，禁止自动重放）；旧版 `consumed` 状态显示为“已核销 · 结果未知”，不无证据声明成功。聊天回复不放行；重复确认或冲突返回 `404` 时自动回拉服务端最新状态；支持同源多窗口同步与刷新/重启恢复。
- **凭据最小边界**：不自建明文密码或令牌输入框；桌面端只读窄接口 `quest:system-auth-status` 仅反映 Electron `safeStorage` 系统安全存储可用性，不将其当作本机 Git 凭据已配置的证据；Web 与桌面端按 Windows / Linux / macOS 给出 Git 凭据助手或 SSH Agent 配置指引。

## 待补齐的后端契约（M3.5.5 未模拟）

- **实时推送与快照**：`QuestEventPayload` 与 `Snapshot` 尚未包含 `OperationApprovalTicket` 变更事件（如 `operation_approval.updated`），当前前端通过焦点/可见性、同源 `BroadcastChannel` 与轻量轮询补齐同步。
- **撤销已批准票据与过期态**：`OperationApprovalStatus` 尚无 `expired` / `revoked` 状态及撤销未执行票据的后端接口。
- **任务归属显式字段**：`OperationApprovalTicket` 对 `quest`/`project` 作用域申请尚未显式携带可选 `taskId`，前端仅在 `paramsSummary` 或所属项目可匹配时关联至当前任务对话。
- **受保护系统凭据交互**：私有仓库克隆的交互式系统认证挑战、取消重试与本机 Git 凭据探测尚无 Daemon 契约，前端仅展示可信系统凭据说明与配置指引。

## 验收

申请克隆私有仓库，等待审批时重启 Quest。恢复后修改目标目录，旧卡片无法放行。批准新请求并完成认证，从另一端再次确认只得到原结果。取消认证后可以重试，没有半成品项目，历史和日志不含输入值。
