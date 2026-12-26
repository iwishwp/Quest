# AgentProfile 稳定身份与任务固定配置（M3.6.1 第一批）

草案（M3.6.1 第一批落地范围）。对应 [ADR 0006](../adr/0006-agent-profile.md) 与 [ADR 0007](../adr/0007-quest-operations.md)。

## 意图

用户希望把“公输”等智能体作为跨任务的稳定身份管理：可以创建身份、修改显示名、切换默认 BaseAgent（`codex` / `acp` / `pi-rpc`）。更换默认基座后，新建任务使用新基座；已有任务继续保留创建时固定的成员配置、分工、原生会话与历史署名，不会因为全局切换而漂移或误复用不兼容的原生线程。

## 行为与契约

- **稳定身份与最小字段**：`AgentProfile` 包含 `{ id, name, runtimeKind, revision }`，其中 `runtimeKind` 仅允许 `'codex' | 'acp' | 'pi-rpc'`，不含命令原文、凭据、令牌或敏感信息。显示名可重复、可修改，所有关联、路由与历史署名均以稳定 `id` 为准。
- **统一操作入口**（`POST /api/operations/execute` / `QuestClient.executeOperation`）：
  - `profile.list`：返回 `AgentProfile[]`。人类可执行；Agent 仅在拥有明确 `quest` 作用域且包含 `profile.list` 的授权时可只读查询。
  - `profile.create`：`params = { name, runtimeKind }`，必须携带 `idempotencyKey`，返回新建 `AgentProfile`（`revision = 1`）。**仅人类可执行**，禁止授予 Agent。
  - `profile.update`：`targetId = id`，`params = { name, runtimeKind, expectedRevision }`，必须携带 `idempotencyKey`，版本不匹配返回 `409`（`profile_revision_conflict`），成功返回递增 `revision` 后的 `AgentProfile`。**仅人类可执行**，禁止授予 Agent。
  - 服务端始终使用受信 BaseAgent 配置（`codex` / `agy` / `pi` 的受控启动参数），拒绝客户端传入自定义 `command`、`args`、环境变量或权限字段。
- **新旧任务隔离与固定配置**：
  - 新建任务、派生任务和向既有任务新增成员时，读取当前全局 `AgentProfile`；同一 Task 内每种 BaseAgent 仍最多加入一位成员。若某协作组预设因成员换基座出现重复 BaseAgent，创建任务或更新协作组时明确拒绝（`400 duplicate_base_agent`），不静默删除冲突成员。
  - 当 `profile.update` 切换默认 `runtimeKind` 时，服务端在同一事务内清理关联协作组预设（`AgentGroup`）中该成员的旧 `model` 与 `reasoningEffort` 并广播 `agent_group.upserted`，避免旧基座模型与档位泄漏到新建或派生任务；保留该成员的 `roleId`、分工（`responsibility`）、其他成员与既有任务会话配置。纯改名（`runtimeKind` 未变）保留原有 `model` 与 `reasoningEffort`。
  - `Task` 新增可选 `memberProfiles?: AgentProfile[]`，记录成员加入该任务时的配置快照。打开或运行既有任务时优先读取 `Task.memberProfiles`，确保运行、恢复、模型发现与缓存、成员增补、频道工具、步骤分工、执行记录和历史作者不随全局改名或换基座漂移。
  - 恢复原生会话前核对 `session.runtimeKind` 与任务固定基座一致；遇到不兼容运行时拒绝复用原生线程，不静默降级或覆盖历史。
- **旧库与旧接口兼容**：
  - 旧 `roles` 表中的真实 BaseAgent（`codex` / `acp` / `pi-rpc`）按原 `role.id` 稳定迁移为同 ID 的 `AgentProfile`（`revision = 1`），`Snapshot.roles` 作为新建任务的兼容视图，`role.id === profile.id`。
  - 首次从旧版（`user_version < 2`）升级至 v2 时，一次性为可确定的既有旧任务补齐 `Task.memberProfiles`（`revision = 1`）：优先按已有 `AgentSession` 的 `roleName` 与 `runtimeKind` 固定，其次对尚无会话的 `agent_role` 参与者按迁移当时存在且合法的真实 BaseAgent 角色固定；已运行过 v2 或重复重启时不再重写已有快照。
  - 若旧任务因历史原因在变更全局身份或增补成员时仍缺少 `memberProfiles`，仅保留原成员历史名称、基座与 `revision = 1`，不得用当前已改名/已递增的全局 `AgentProfile` 覆盖原成员身份或冒充历史版本；对既无快照与会话、全局也不存在对应 `roleId` 的失联参与者，明确拒绝执行，不猜测基座或静默回退到其他角色。

## 权限与非目标

- **身份不等同权限**：修改 `AgentProfile` 的名称或默认 BaseAgent 不会授予、扩大或绕过任何授权或审批策略；Agent 不可借此自批、冒充他人或提权。
- **本批不实现**：删除 `AgentProfile`、凭据托管与外部账号绑定、自动授权、修改已有任务的成员 BaseAgent、以及个人助理对话与收件箱。
- **三平台说明**：协议、存储、迁移与服务端校验均采用跨平台 Node.js API，不依赖特定 OS Shell；本批在 Linux 临时 HOME/DB 与合成运行时环境中完成自动化验证，Windows 与 macOS 实机待后续验证。

## 验收场景

1. **旧库升级与重启**：打开含旧 `roles`、任务、会话与消息的旧库并重启，原 `roleId` 稳定映射为同 ID 的 `AgentProfile`，重复迁移幂等，旧任务与历史作者不变。
2. **同名不同 ID**：创建两个显示名相同的 `AgentProfile`（不同 ID），路由、分工与历史归属互不混淆。
3. **换基座前后两任务**：公输初始为 `acp`，创建任务 A 并执行产生原生会话与历史消息；随后将公输改名并切换为 `codex`（版本递增），创建任务 B。确认任务 B 使用 `codex` 与新配置；任务 A 继续使用 `acp`、原名称、原分工与原原生会话，模型发现与缓存互不串扰，历史署名不漂移；若尝试不兼容原生线程恢复则明确拒绝。
4. **组冲突与成员增补**：协作组内两成员因切换默认基座产生同 BaseAgent 冲突时明确拒绝；向任务 A 增补成员按任务 A 固定基座校验互斥。
5. **版本冲突与安全边界**：使用过期 `expectedRevision` 更新返回 `409`；传入自定义 `command` / `args` / 权限字段被拒绝；Agent 无授权查 `profile.list`、跨作用域查询或尝试调用 `profile.create` / `profile.update` 均被拒绝并写入脱敏审计。
