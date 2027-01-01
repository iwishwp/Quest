# Quest 工程路线图

目标是验证 AI 主导开发能否持续交付可维护的软件。人类保留意图、关键决策和验收权。日常操作见[开发流程](workflow.md)，产品优先级见[产品路线图](../roadmap.md)。

## 实验进度

- **Phase 0 已完成**。建立[工程原则](principles.md)、[完成标准](definition-of-done.md)、分层指令与轻量 Spec。
- **Phase 1 已交付第一版**。需求澄清、审查与产品验收三个 Skill 已进入仓库。
- **Phase 2 已完成首轮实验**。跨厂商审查发现了自测遗漏的缺陷。证据和未验证项见[最终复盘](../retrospectives/phase-2-codex.md)。
- **Phase 3 进行中**。本地 Git 守卫、UI 规范与 PR/CI 基建已交付。M3.1 至 M3.3 已合入，首个功能 PR 完成人工批准、Agent 合并。

## Phase 3 进度

已交付项核对至 `main` 的 `e169e1a`。

| 工作 | 状态 | 证据与剩余工作 |
|---|---|---|
| 首次发布审计 | 已完成 | `main 397bb13` 首发审计覆盖 63 个提交、265 个 blob、116 条路径及提交元数据：公司私有词表零命中，通用扫描一条已确认历史 UI 测试误报（已配极窄 `.gitleaks.toml`），精确基线实测通过 |
| [Git 守卫与自动日志](git-guards.md) | 已合入，已启用 | `eb33a78` 已通过临时仓库拦截、脱敏和日志关联验证；共享 `.githooks` 已启用，仓库外私有词表已配置，待持续核对真实开发记录 |
| GitHub 与 PR 流程 | 首次验证通过 | [PR #1](https://github.com/iwishwp/Quest/pull/1) 已通过三平台 PR Gate、明鉴独立审查和一次人工批准，公输执行合并。详见[合并规则](pr-ci.md#人工批准与合并) |
| [UI 规范](ui-design.md)与 [Quest UI Skill](../../.agents/skills/quest-ui/SKILL.md) | 已合入 | `bbcaec0` 已通过语义颜色检查和回归测试。Linux 浏览器中用临时界面验证组件复用与明暗主题，实验改动已撤销 |
| M3.1 成员与会话 | 已合入 | `8e23b51` 通过独立复审。Linux Chrome 与模拟 Runtime 验证预设复制、成员切换、刷新和会话恢复。接口验证同任务互斥、拒绝过期确认及冲突成员。真实 CLI 模型发现已单独验证 |
| M3.2 群聊与消息 | 已合入（部分验证） | `4a1809e` 已通过独立审查并本地合入。Linux Chrome 模拟 Runtime 与假 stdio 已通过验收；真实 CLI 与 Windows、macOS 尚未验证 |
| M3.3 自主交接 | 已合入，部分验证 | `ca0adfd`。Linux 浏览器模拟交接、真实 Codex 启动 MCP、原生 Pi 降级已验证。未完成真实多智能体对话和 Windows、macOS 桌面验收。 |
| M3.5.0 统一操作与授权边界 | 已合入，部分验证 | [PR #3](https://github.com/iwishwp/Quest/pull/3)（`4450d4c`）已通过三平台 CI、跨厂商独立审查与 Linux Chrome+Vite 回归；Windows、macOS 桌面未实测，同 OS 用户文件系统隔离仍待后续补齐（见 [ADR 0007](../adr/0007-quest-operations.md)）。 |
| M3.5.1 移除演示回退与 Agent 可用性 | 已合入，部分验证 | [PR #4](https://github.com/iwishwp/Quest/pull/4)（`c1b872f`）已合入 `main`，移除正式环境 Mock/演示数据回退并展示本机 BaseAgent 可用性；Windows、macOS 桌面仍待实测。 |
| M3.5.2 Electron 桌面端 | 已合入，部分验证 | [PR #5](https://github.com/iwishwp/Quest/pull/5)（`27df18a`）已合入 `main`，复用 Web 启动并管理本地 Daemon 与 `selectDirectory` 窄接口；Linux 桌面复验已完成，Windows、macOS 实机与安装包待后续验证。 |
| M3.5.3 项目管理 | 已合入，部分验证 | [PR #6](https://github.com/iwishwp/Quest/pull/6)（`6204c09`）已合入 `main`，支持本地目录绑定、Git 克隆、重命名、移除及任务归属，人与 Agent 共用统一操作引擎与脱敏审计；Linux 回归与桌面联调已完成，Windows、macOS 实机仍待验证。 |
| M3.5.4 A Quest CLI 与 Skill | 已合入，部分验证 | [PR #7](https://github.com/iwishwp/Quest/pull/7)（`5b8f4f8`）已合入 `main`，提供结构化 Quest CLI 与 Agent 操作指南；Windows、macOS 实机仍待验证。 |
| M3.5.4 B 任务与工作树后台操作 | 已合入，部分验证 | [PR #8](https://github.com/iwishwp/Quest/pull/8)（`951a5b0`）已合入 `main`，补齐任务与工作树统一操作、目标绑定、建票/续办去重与错票审计；Windows、macOS 实机仍待验证。 |
| M3.5.5 审批与凭据请求（第一批） | 已合入，部分验证 | [PR #9](https://github.com/iwishwp/Quest/pull/9)（`b0b3796`）已合入 `main`，落地 Web/桌面端统一审批卡片、防盲批、执行态（`executing` / `succeeded` / `interrupted` / `failed`）与崩溃恢复及桌面端只读系统安全存储状态窄接口；Windows、macOS 实机仍待验证。 |
| M3.5.5 审批与凭据请求（第二批） | 已合入，部分验证 | 人类会话审批实时同步（持久事件、WS、快照与重连）、卡片内显式撤销已批未执行票、批准后 24 小时过期与原子校验已通过 [PR #11](https://github.com/iwishwp/Quest/pull/11) 合入 `main` `9ec0e82`；显式关联任务字段、受保护系统凭据交互及 Windows、macOS 实机验证仍待后续补齐。 |
| M3.6.1 智能体身份管理 | 已合入，部分验证 | [PR #10](https://github.com/iwishwp/Quest/pull/10)（`e583f2b`）已合入 `main`，按 [ADR 0006](../adr/0006-agent-profile.md) 与 [agent-profile.md](../specs/agent-profile.md) 支持管理智能体身份并保留既有任务的执行配置；Windows、macOS 实机仍待验证。 |
| M3.6.2 个人助理对话 | 已合入 | [PR #12](https://github.com/iwishwp/Quest/pull/12) 已合入 `main`（`cc9648f`）。 |
| M3.6.3 消息委派 | 已合入 | [PR #13](https://github.com/iwishwp/Quest/pull/13) 已合入 main（`60e6a0b`）。 |
| M3.6.4 后台回报与侧栏队列 | 已合入 | [PR #14](https://github.com/iwishwp/Quest/pull/14)（`d2fc2eb`）已合入 `main`。[回报与待办](../specs/personal-assistant.md)已接入共享协议。Linux Chrome 双窗口使用真实 Daemon 与模拟 Runtime 验证原处续办、重连和任务完成后的验收。Windows、macOS 待实测。 |
| M3.6.5 PR/MR 站内批准与合入 | 已合入，默认关闭 | [PR #15](https://github.com/iwishwp/Quest/pull/15)（`136f97f`）已合入 `main`。[本人批准，Agent 合入](../specs/change-approval.md)已接通 Web、Client、Daemon、SQLite 和两种适配器。Linux Chrome 明暗双窗验证审批与合入、撤销和重启防重。平台传输与受信服务使用夹具。真实授权、平台与 Windows、macOS 未验证。 |
| M3.6.6 凭据隔离与身份托管 | 第一批、第二批均已合入，默认关闭 | 第一批已通过 [PR #16](https://github.com/iwishwp/Quest/pull/16)（`799af4a`）合入 `main`，落地 GitHub 三线核心组件与合成整合验证。第二批已通过 [PR #17](https://github.com/iwishwp/Quest/pull/17)（`b9d4423`）合入 `main`，完成独立 broker 宿主（Linux 原生双向 `SO_PEERCRED`、三平台保守适配边界与零宿主依赖 `desktop-client`）、Electron 主进程窄桥接与设置页本人授权交互，并通过全量工作区构建/测试及 Linux 真实 Electron 主窗口 + Unix socket 合成验收。生产保持默认禁用；Windows/macOS 实机及真实 GitHub/GitLab 账号均待后续验证。 |
| M3.6.7 Linux Wayland 桌面启动修复 | 已合入，部分验证 | [PR #18](https://github.com/iwishwp/Quest/pull/18)（`6368fc0`）已合入 `main`，修复 Linux Wayland 下桌面启动黑屏与 GPU 回退策略并同步 [desktop.md](../desktop.md)；Windows、macOS 实机待验证。 |
| M3.6.7 个人助理 Git 任务默认独立工作树 | 已合入，部分验证 | [PR #19](https://github.com/iwishwp/Quest/pull/19)（`b5caf96`）已合入 `main`，个人助理委派 Git 任务时默认使用独立工作树并同步 [personal-assistant.md](../specs/personal-assistant.md)；Windows、macOS 实机待验证。 |
| M3.6.7 GitHub Bot 身份设置、合入策略与隔离校验 | 已合入，默认关闭 | [PR #20](https://github.com/iwishwp/Quest/pull/20)（`e169e1a`）已合入 `main`，完成 [GitHub Bot 独立 App 配置与绑定](../github-bot-setup.md)、[项目级 GitHub 合入身份策略](../specs/change-approval.md)与 [Linux 隔离凭据服务部署路径](credential-broker-deployment.md)整合：桌面端与 Web 端按 `interactiveHumanVerificationAvailable` 精确放行首次/过期 `locked` 交互核验（被动刷新不弹窗、无能力/非隔离仍禁用、已有绑定 `connect` 同人替换/错人拒绝）；Bot 宿主接入 `createBotIsolationGate` 执行核验前锁目标/版本快照、每操作高危核验及 PEM 读取前/落盘前无交互 OS 存活与隔离复核；Daemon 通过 `createCrossProcessBotIdentitySource`（`github_bot.get_identity_projection`）经 `linux-peercred-helper` Unix socket 只读非秘密 Bot 身份投影（均为测试进程托管 Unix socket 合成验证），并完成隔离 Electron 明暗自检。**真实缺口（M3.6.8 推进中）**：独立 OS 服务进程尚未完成信任前置门禁、Bot 宿主装配、Daemon 只读投影（含同 UID/通用 `node` 冒充防护）及 B/D 线加密持久化/专用 HTTP/变更执行 IPC 接线；生产 Daemon 与桌面入口尚未默认加载跨线非秘密配置（`/etc/quest/broker-client.json`）；真实服务账号、systemd/Polkit 实机、真实 GitHub 账号与 Windows/macOS 实机待后续验证。 |

密钥与公司信息保护必须阻断。规则按 Observe、Warn、Block 分级，回测区分历史实测与事后重放。

**维护时机**。合入改变里程碑进度的工作时，审查者核对本页和[产品路线图](../roadmap.md)的状态及证据。区分代码已合入、本地已启用和产品已验收。

## 下一轮实验（待实施）

随[产品路线图](../roadmap.md)验证两个问题。人和 Agent 能否在同等授权下完成相同操作？用户能否只与助理对话就完成一次跨厂商交付？

- 从 Project 开始，对照界面与工具的结果、拒绝原因和审计记录。计划让 CI 核对操作声明、授权范围、审批策略、审计与豁免理由。登记完整性与实际验收结果分开统计。
- 用稳定版 Quest 操作独立开发工作树，记录派发、审查、修复、验收与人工介入。沿用自动日志，不要求 Agent 逐次写日志。分别记录三平台实测与未验证项。

## 如何判断规则有效

每轮功能交付后，对照适用变更、确认修复、误报、漏检、复发和执行耗时。缺少数据时保留未知。阶段验收时用可复核证据更新进度，不手写持续变化的测试数量。

## Herdr 过渡期

主会话与用户对接，维护决策、分配任务、组织审查和验收。每项新开发通过 Herdr 从明确基线创建独立 Worktree，启动 Codex 或 agy。修复意见交回原开发会话，先核实再修改。自测后小步本地提交，审查通过后走 PR 或 MR。优先由另一家模型厂商独立审查。
