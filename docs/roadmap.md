# Quest 产品路线图

Quest 是本地优先的工作台。用户定义目标、组织协作、处理关键决策，并根据证据验收成果。首个使用场景是用 Quest 开发 Quest。

[工程路线图](engineering/roadmap.md)中的 Git 守卫、UI 规范与 PR/CI 基建已合入 `main`。M3.1 至 M3.3 已合入，首个功能 PR 已通过三平台 CI、独立审查和人工批准。本文采用调整后的顺序，早期原型与代码注释中的 M3、M4 编号仅作历史参考。

## 产品里程碑

| 阶段 | 用户可以完成什么 | 进度 |
|---|---|---|
| M0–M2 | 管理任务、关联工作树、与 Agent 交互，使用基础互审和 GitLab 能力 | 已有基础实现 |
| M3 | 在同一任务里让不同 Agent 完成开发、互审、修复和复验 | M3.1 至 M3.3 已合入，下一步 M3.5 |
| M4 | 恢复工作现场、查看产物并审阅变更 | 规划 |
| M5 | 从 GitHub、GitLab 导入工作，管理 PR 和 MR | 规划 |
| M6 | 通过 MCP 扩展工具，复用与迭代 [ToolView](adr/0002-persistent-tool-views.md) | 规划 |
| M7 | 通过 [Relay](adr/0004-remote-relay-ready-protocol.md)、移动端或外部消息通道协作 | 规划 |

## 下一阶段先让 Quest 用起来

保留已有编号，按 **M3.5 → M3.6 → M3.4** 推进，具体交付状态以合入 `main` 的 PR 为准。先让外部 Agent 在授权下操作 Quest，再把协调工作移到个人助理。执行保护随相关能力交付。

| 顺序 | 交付目标 |
|---|---|
| M3.5.0 | 明确[统一操作与授权边界](adr/0007-quest-operations.md)，验证本机 Agent 无法取得人类权限（已通过 [PR #3](https://github.com/iwishwp/Quest/pull/3) 合入 `main` `4450d4c`；已通过三平台 CI、独立审查与 Linux Chrome+Vite 回归；Windows、macOS 桌面未实测，同 OS 用户级文件隔离待后续补齐） |
| M3.5.1 | [移除正式环境的 Mock 和演示数据生成，展示真实 BaseAgent 可用性](specs/base-agent-availability.md)（已通过 [PR #4](https://github.com/iwishwp/Quest/pull/4) 合入 `main` `c1b872f`；移除演示数据回退并展示本机 Agent 可用性，Windows、macOS 桌面仍待实测） |
| M3.5.2 | [Electron 桌面端](adr/0008-desktop.md)复用 Web，启动并管理本地 Daemon（已通过 [PR #5](https://github.com/iwishwp/Quest/pull/5) 合入 `main` `27df18a`；Linux 桌面复验已完成，Windows、macOS 实机与安装包待后续验证） |
| M3.5.3 | [项目](specs/projects.md)支持本地绑定、克隆与任务归属，验证 GUI 和 Agent 调用（已通过 [PR #6](https://github.com/iwishwp/Quest/pull/6) 合入 `main` `6204c09`；Linux Web/桌面与 Agent 联调已验证，Windows、macOS 桌面仍待实测） |
| M3.5.4 | 提供 [Quest CLI](specs/quest-cli.md) 与 Skill，逐步覆盖[任务、工作树](specs/task-worktree-operations.md)和进度管理，保留 MCP（M3.5.4 A 已通过 [PR #7](https://github.com/iwishwp/Quest/pull/7) 合入 `main` `5b8f4f8`；M3.5.4 B 任务与工作树后台操作已通过 [PR #8](https://github.com/iwishwp/Quest/pull/8) 合入 `main` `951a5b0`；Windows、macOS 实机仍待验证） |
| M3.5.5 | [审批与凭据请求](specs/operation-approval.md)统一呈现，验证重启和跨端处理（第一批已通过 [PR #9](https://github.com/iwishwp/Quest/pull/9) 合入 `main` `b0b3796`；第二批实时事件/快照推送、已批未执行显式撤销与批准后 24 小时自动过期已通过 [PR #11](https://github.com/iwishwp/Quest/pull/11) 合入 `main` `9ec0e82`；显式关联任务字段、受保护系统凭据交互及 Windows、macOS 实机验证仍待后续补齐） |
| M3.6 | M3.6.1 [智能体身份管理](specs/agent-profile.md)已通过 [PR #10](https://github.com/iwishwp/Quest/pull/10) 合入 `main` `e583f2b`（按 [ADR 0006](adr/0006-agent-profile.md) 管理身份并保留既有任务执行配置）；[个人助理](specs/personal-assistant.md)默认与专题对话（M3.6.2，[PR #12](https://github.com/iwishwp/Quest/pull/12) 已合入 `cc9648f`），M3.6.3 消息委派已通过 [PR #13](https://github.com/iwishwp/Quest/pull/13) 合入。M3.6.4 [后台回报与侧栏队列](specs/personal-assistant.md)已通过 [PR #14](https://github.com/iwishwp/Quest/pull/14) 合入 `main`（`d2fc2eb`）。M3.6.5 [站内批准与合入](specs/change-approval.md)第一批已通过 [PR #15](https://github.com/iwishwp/Quest/pull/15) 合入 `main`（`136f97f`，Linux Chrome 双窗验证追踪、本人授权、自动合入与回执，默认关闭）。M3.6.6 [凭据隔离与身份托管](specs/profile-credentials.md)第一批已通过 [PR #16](https://github.com/iwishwp/Quest/pull/16) 合入 `main`（`799af4a`，GitHub 三线核心组件与合成验证，生产默认关闭）；第二批已通过 [PR #17](https://github.com/iwishwp/Quest/pull/17) 合入 `main`（`b9d4423`，独立 broker 宿主与 Linux 双向 `SO_PEERCRED`、桌面主进程窄桥接与设置页本人授权交互、真实 Electron + Unix socket 明暗双主题合成验收，生产默认关闭）。M3.6.7 三项均已合入 `main`：[PR #18](https://github.com/iwishwp/Quest/pull/18)（`6368fc0`，修复 Linux Wayland 桌面启动黑屏）、[PR #19](https://github.com/iwishwp/Quest/pull/19)（`b5caf96`，个人助理委派 Git 任务时默认使用独立工作树）、[PR #20](https://github.com/iwishwp/Quest/pull/20)（`e169e1a`，[GitHub Bot 配置与绑定](github-bot-setup.md) + [项目级 GitHub 合入身份策略](specs/change-approval.md) + [隔离凭据服务部署与接口](engineering/credential-broker-deployment.md)，完成桌面/Web `locked` 显式核验交互、Bot 高危每操作 `createBotIsolationGate` 核验与落盘前 OS 存活复核、测试托管 Unix socket 跨进程非秘密身份投影与独审/策略分流合成验收及隔离 Electron 明暗自检，生产默认关闭）。当前真实缺口（M3.6.8 推进中）：独立 OS 凭据服务进程尚未完成信任前置门禁、Bot 宿主装配与 Daemon 只读投影接线；GitHub App 加密持久化、专用 HTTP、变更执行 IPC 及跨线非秘密配置（`/etc/quest/broker-client.json`）生产入口装配尚未就绪；真实服务账号/systemd/Polkit 实机部署、真实 GitHub 账号与 Windows/macOS 实机待后续验证；GitLab（个人 OAuth PKCE、自建实例 SSO 与组织策略、独立 Bot/项目令牌绑定 Profile、撤销轮换、禁止个人令牌兜底）后续在 Quest 内开发 |
| M3.4 | 根据实际使用完善执行管理、并行隔离和异常处理 |

在审批或隔离条件就绪前，拒绝需要这些保护的操作。M3.5.4 起先用 Herdr 中的 Agent 试用已开放的能力，保留人工接管路径。

## 项目上下文（已记录，待排期）

用户可以在一个项目中添加多个参考信息源，让相关任务复用同一组资料。支持的来源应包括文档、链接和关联代码库。例如做两个系统的接口对接时，可以同时参考飞书上的产品定义和另一个系统的源码。

**验收场景**。在项目 A 添加一份产品文档和一个关联仓库。在 A 的两个任务中都能找到这两项资料，无需重复添加。切换到项目 B 后，不会自动带入 A 的资料。

**待讨论**。链接或源码的读取授权、资料更新方式，以及 Agent 何时按需读取。登记来源本身不授予外部访问权限。

## 任务文档（已记录，待排期）

用户与智能体在澄清意图、讨论方案和开发验收时会产生多份文档。打开 Task 就能找到、阅读和维护本次工作的文档，无需从聊天历史中逐条查找。项目上下文提供可复用的参考资料，任务文档记录这次工作的意图、方案、决策与验收依据。

**建议的首版行为**。允许把已有文档和工作中新生成的文档关联到任务。展示来源、当前有效版本及最近变更，支持对有权限的文档编辑、比较修改和标记替代关系。沿用原文档的存储位置与权限，外部只读资料提供原文入口。意图或方案变更时提示核对相关文档，避免旧结论继续指导开发。

**验收场景**。用户与智能体先确定需求，随后用方案 B 替代方案 A。换一位审查者重新打开任务，可直接找到已确认的意图和当前方案 B，了解替换原因并回看 A。用户修订验收条件后，下一位接手者能看到更新。其他任务不会误用这份任务专属方案。

## M3 如何交付

[群聊 Spec](specs/task-channel.md) 和[频道工具决策](adr/0005-channel-tools.md)已记录目标行为。开发与审查之间的交接已在 Herdr 中试过，Quest 内仍需独立验收。

**M3.1 与 M3.2 已合入**。`main` 在 `8e23b51` 合入 M3.1（模型列表修复、协作组预设、成员独立会话与恢复决策），在 `4a1809e` 完成 M3.2 独立审查并合入。M3.2 已在 Linux Chrome 下通过模拟 Runtime 与假 stdio 验收（不点名备注、定向点名、引用、排队与恢复），真实 CLI 与 Windows、macOS 尚未验证。M3.3 自主交接已通过 [PR #1](https://github.com/iwishwp/Quest/pull/1) 合入。真实多智能体对话及 Windows、macOS 桌面验收仍待验证。

1. **M3.1 成员与会话**。添加成员或复制预设组。每种 BaseAgent 在 Task 内保留一个主要会话。优先使用个人 Git 身份，Bot 配置延后。验证[会话恢复](specs/codex-agent-session.md)与[模型选择](specs/agent-model-selection.md)。
2. **M3.2 群聊与消息**。点名才投递，支持引用和排队。用户可区分已记录、排队中和已投递的消息。未能保证只读隔离时维持串行执行，开放并发前须验证成员进度与停止操作互不影响。详见[群聊 Spec](specs/task-channel.md)。
3. **M3.3 自主交接**。用[统一频道工具](adr/0005-channel-tools.md)按需读取上下文、查询步骤负责人并发送审查请求。重复投递不重复执行。
4. **M3.4 执行管理**。交接次数受限，写入互斥。内部 Subagent 默认折叠，审批、阻塞和权限异常直接呈现。上述保护在开放相应自动执行能力前验证。

**后续独立迁移**。按 [ADR 0006](adr/0006-agent-profile.md) 从 AgentRole 逐步迁移到 AgentProfile。用户按身份点名公输或明鉴，更换基座后保留历史归属。外部账号跟随身份，分工由任务决定。M3.3 不依赖这次迁移。

**身份接入与凭据托管（M3.6.6 已启动）**。优先覆盖 GitHub（人类专用 Quest App Device Flow 与公输/明鉴独立 App），可靠验证真人来源时日常一次点击，高风险操作需系统级验证，三系统隔离缺失时禁用；GitLab（个人 OAuth PKCE、自建实例 SSO 与组织策略、独立 Bot/项目令牌绑定 Profile、撤销轮换、禁止个人令牌兜底）后续在 Quest 内开发。详见[凭据托管 Spec](specs/profile-credentials.md)。

**最终验收**。用户在一个 Task 指定 Antigravity 开发、Codex 审查，发送一次需求。双方在授权范围内交接明确的提交，独立复现问题、修复并复验。用户无需手动转述，遇到关键决策可以介入，最后能看到交付证据和未验证项。

里程碑范围、优先级或验收结果变化时更新本页，并核对相应 Spec。具体任务状态由工作项和 PR 跟踪。
