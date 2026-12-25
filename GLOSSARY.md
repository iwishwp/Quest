# Quest

A local-first workbench where a human directs AI agents to complete work across code repositories and external tools.

一个本地优先的工作台，用于由人类指挥 AI Agent 跨代码仓库与外部工具完成任务。

## Language (English)

**Quest**:
The workbench product itself, not an individual unit of work.
_Avoid_: Using "Quest" to refer to a single task or session

**Project**:
A named local directory that can group tasks. Git is optional.

**Personal Assistant**:
The user's cross-project coordinator. One identity serves a default conversation and optional topics.

**Task**:
A single unit of work directed by a human—acting as a collaboration group of humans and **AgentSessions**—optionally backed by a **WorkItem** and at most one **Worktree**, and optionally connected to other **Tasks** via **TaskLinks**.
_Avoid_: Quest, job, mission, workspace

**TaskLink**:
A directional relationship between two **Tasks** (such as `spawns`, `blocks`, or `relates`), allowing downstream work to inherit upstream specifications and **Artifacts**.
_Avoid_: Subtask, dependency edge

**BaseAgent**:
An AI coding tool available to a **Task**, such as Codex, Antigravity or Pi. Each **BaseAgent** can participate at most once in a given **Task** for now.
_Avoid_: Model, task assignment

**AgentProfile**:
The stable identity of an agent across tasks. A profile can switch **BaseAgent** and model, and can reference Git and **Provider** identities. Assign responsibilities in each **Task**. See [ADR 0006](docs/adr/0006-agent-profile.md).
_Avoid_: Runtime, task assignment, GitHub App

**AgentRole** (current implementation):
A reusable profile for a **BaseAgent** that can reference a Git identity and a **Provider** bot. Responsibilities such as implementation or review are assigned within the **Task**.
_Avoid_: Job title, step owner

**AgentGroup**:
A reusable selection of agent profiles for a context such as personal or company work. It can supply default assignments when creating a **Task**.
_Avoid_: Channel, running team

**TaskStep**:
A unit of work within a **Task** with one primary owner once assigned and optional collaborators.
_Avoid_: AgentRole, separate Task

**AgentSession**:
A continuing session for one member in one **Task** or for the assistant in one conversation, with its own context, settings and execution state.
_Avoid_: Terminal, pane, worker

**Provider**:
An optional external integration (such as self-hosted GitLab or GitHub) that supplies **WorkItems**, receives repository actions, and can be rendered through a **ToolView**.
_Avoid_: Plugin, connector, integration

**WorkItem**:
An external issue, merge request, or pull request imported from a **Provider**.
_Avoid_: Ticket, card

**Worktree**:
An isolated Git working directory optionally created for a single coding or bug-fix **Task** to enable parallel development.
_Avoid_: Workspace, sandbox, branch

**Channel**:
A persistent communication room where **AgentSessions** and the human exchange messages, status updates, and approval requests.
_Avoid_: Chat, bus, inbox

**ChannelBridge**:
A pluggable transport adapter connecting a **Channel** to an agent runtime (such as ACP or RPC) or an external IM platform (such as Feishu or Slack).
_Avoid_: Webhook, notifier, forwarder

**Relay**:
A future stateless public server that forwards encrypted traffic between a remote client (such as a phone) and the user's local Quest Daemon, without executing tasks or storing workspace data.
_Avoid_: Cloud backend, proxy server

**ToolView**:
A persistent, user-customizable interface bound to an external tool and versioned over time, reused across every invocation of that tool.
_Avoid_: Widget, generative UI, extension page

**Artifact**:
A concrete output produced by an external tool invocation and rendered inside its bound **ToolView**.
_Avoid_: Output, result, file

---

## 术语表（中文）

**Quest（产品名）**：
工作台产品本身，不用于指代单个工作任务。
_避免使用_：用“Quest”指代单个任务或会话

**Project（项目）**：
用户命名并绑定一个本地目录的任务集合。目录可以不使用 Git，任务也可以独立存在。

**Personal Assistant（个人助理）**：
跨项目协调工作的智能体。默认对话和各专题共用一个身份，分别维护会话。

**Task（任务）**：
由人类发起的单个工作单元，本身即一个由多个人与多个 **AgentSession** 组成的协作组，可选择关联一个 **WorkItem**、至多一个 **Worktree**，并通过 **TaskLink** 与上下游 **Task** 互联。
_避免使用_：Quest、作业、工作区

**TaskLink（任务链表关联）**：
两个 **Task** 之间的有向关联（如派生 `spawns`、阻塞 `blocks`、关联 `relates`），用于让下游任务自动继承上游锁定的方案与 **Artifact**。
_避免使用_：子任务、依赖边

**BaseAgent（Agent 基座）**：
**Task** 可选用的 AI 编码工具，如 Codex、Antigravity 或 Pi。现阶段，同一 **BaseAgent** 在一个 **Task** 中最多加入一次。
_避免使用_：模型、任务分工

**AgentProfile（智能体身份）**：
跨任务保持稳定的智能体身份。可更换 **BaseAgent** 与模型，关联 Git 身份和 **Provider** 账号。具体职责由 **Task** 分配。见 [ADR 0006](docs/adr/0006-agent-profile.md)。
_避免使用_：运行时、任务分工、GitHub App

**AgentRole（现有实现中的基座配置）**：
可复用的 **BaseAgent** 配置，可关联 Git 身份和 **Provider** Bot。开发、审查等职责由具体 **Task** 分配。
_避免使用_：职位、步骤负责人

**AgentGroup（协作组预设）**：
为个人或公司等场景保存的一组智能体配置，可在创建 **Task** 时提供默认分工。
_避免使用_：频道、运行中的团队

**TaskStep（任务步骤）**：
**Task** 内的一项工作，分配后有一位主要负责人，可以有多位协作者。
_避免使用_：AgentRole、独立任务

**AgentSession（Agent 会话）**：
任务成员在单个 **Task** 中或个人助理在单个对话中的逻辑会话，拥有独立的上下文、配置与执行状态。
_避免使用_：终端、窗格、Worker

**Provider（外部平台源）**：
可选的外部平台集成（如自建 GitLab 或 GitHub），用于拉取 **WorkItem**、承接仓库写操作，并可通过 **ToolView** 渲染其界面。
_避免使用_：插件、连接器

**WorkItem（外部工作项）**：
从 **Provider** 导入的外部 Issue、Merge Request 或 Pull Request。
_避免使用_：工单、卡片

**Worktree（工作树）**：
为单个编码或修复类 **Task** 可选创建的独立 Git 工作目录，仅用于支持并行开发。
_避免使用_：工作区、沙箱、分支

**Channel（频道）**：
持久化的协作通信空间，供多个 **AgentSession** 与人类交换消息、进度状态及人工审批请求。
_避免使用_：聊天框、总线、收件箱

**ChannelBridge（通道桥接）**：
可插拔的传输适配层，将 **Channel** 连接到 Agent 运行时（如 ACP / RPC）或外部 IM 平台（如飞书、Slack）。
_避免使用_：Webhook、通知器、转发器

**Relay（中继服务）**：
未来用于公网远程控制的无状态转发服务器，仅在远程客户端（如手机）与用户本地 Quest Daemon 之间转发加密流量，不执行任务、不存储工作区数据。
_避免使用_：云端后端、代理服务器

**ToolView（工具视图）**：
绑定到特定外部工具、持久保存且可按个人习惯迭代版本的专属界面，在每次调用该工具时自动复用。
_避免使用_：小组件、一次性生成式 UI、扩展页

**Artifact（产物）**：
单次外部工具调用产生的具体输出数据，并在其绑定的 **ToolView** 中渲染展示。
_避免使用_：输出、结果、文件
