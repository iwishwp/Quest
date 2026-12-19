# Agent 模型与思考档位选择

## 意图

用户在 Quest 中选择 `Codex` 或 `Antigravity (agy)` 等支持多模型的 `AgentRole` 执行 Task 时，希望在**新建任务时**以及**Task 面板内随时**选择该 Agent 自带的模型和思考档位（两者独立选择），并在切换 Task、刷新页面或重连后保持一致。

## 已确认行为

### 模型与思考档位发现
- Daemon 通过只读接口 `GET /api/roles/:roleId/models` 向对应 Runtime 动态查询自带模型列表（带短期内存缓存与并发去重，支持 `?refresh=1` 强制刷新）：
  - **Codex (`codex app-server`)**：调用 `model/list`，过滤隐藏项，返回各模型的 `id`、`displayName`、`isDefault`、`defaultReasoningEffort` 及 `supportedReasoningEfforts`。
  - **Antigravity (`agy acp --stdio`)**：从 `session/new` 的 `configOptions`（`model` 与 `thought_level`）及 `models.availableModels` 提取主模型列表与各模型支持的思考档位。
  - 不提供模型目录的 Runtime（如 `mock`）返回空列表，界面不展示模型选择器。

### 新建时选择与面板内随时切换
- **新建任务（及派生下游任务）**：选定 `AgentRole` 后可独立选择「模型」与「思考档位」；留空则使用 Agent 自身默认值。创建后写入该 Task 对应的 `AgentSession.model` 与 `AgentSession.reasoningEffort`。
- **Task 面板内随时切换**：在输入框工具栏中展示当前选中角色的「模型」与「思考档位」下拉框。切换后通过 `PATCH /api/tasks/:taskId/session-config` 持久化到 `AgentSession` 并广播 `session.upserted`。
- **联动校验**：切换模型时，若原选中的思考档位不被新模型支持，自动回退为新模型的默认档位；若所选模型无可选思考档位，则隐藏或禁用思考档位选择器。
- **生效时机**：
  - **Codex**：启动/恢复线程时传入 `model`，每轮 `turn/start` 传入当前 `model` 与 `effort`；回合执行中切换配置时不影响当前回合，从下一回合生效。
  - **Antigravity (`agy`)**：启动会话后及空闲切换时通过 `session/set_config_option` 分别设置 `model` 与 `thought_level`；若回合进行中切换，则缓存并在下一回合前应用。

### 状态一致性
- `AgentSession.model` 与 `AgentSession.reasoningEffort` 持久化在 SQLite 并包含在 `Snapshot` 中；切换 Task、刷新页面或断线重连后，选择器准确回显各 Task 各自的配置，互不串扰。
- 模型列表拉取失败时在界面给出轻量提示，不阻塞用户使用 Agent 默认模型发送消息。

## 验收场景

### M1 · 新建任务时指定模型与思考档位
- **前提**：Daemon 与 Web 就绪，存在提供模型目录的 `AgentRole`（模拟与真实环境分别验证）。
- **动作**：点击「新任务」，选择 `Codex` 或 `Quest Coder (agy)`，分别选择非默认模型与思考档位并创建任务。
- **预期**：进入 Task 面板后，底部选择器正确显示已选模型与思考档位；发送消息时 Runtime 收到对应的 `model` 与 `reasoningEffort`。

### M2 · 面板内随时切换模型与思考档位并保持 Task 隔离
- **前提**：存在 Task A 与 Task B，均绑定支持多模型的角色。
- **动作**：在 Task A 面板切换模型与思考档位，再切换到 Task B 检查配置，随后返回 Task A 并刷新页面。
- **预期**：Task B 保持自身配置不受 Task A 影响；返回 Task A 与刷新后，Task A 的模型与思考档位保持一致；后续发消息使用切换后的配置。

### M3 · 切换模型自动校正不支持的思考档位
- **前提**：当前模型支持 `xhigh` 且已选中 `xhigh`。
- **动作**：切换到仅支持 `low / medium / high` 的模型。
- **预期**：思考档位下拉项更新为新模型支持的列表，且当前值自动重置为默认档位，不会发送非法档位。
