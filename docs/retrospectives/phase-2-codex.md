# Phase 2 实验报告 · Codex Runtime 与 AgentSession 交互

## 结论摘要

```text
结论    待验证（工程检查与隔离 Web 验收已通过，待完成跨厂商独立审查）
变化    补全 Codex Runtime 与 AgentSession 轻量 Spec，修复 6 项生命周期/状态一致性缺陷，新增 3 项自动化测试
验收    模拟 Codex（Firefox Web UI）S1-S5 PASS；真实 Codex（codex app-server + Firefox Web UI）S1-S3 PASS
审查    开发模型：Gemini 4 Neon（Google DeepMind）；独立审查未执行，已准备跨厂商同档 Reviewer 交接材料
检查    npm run build PASS；npm run typecheck PASS；npm test 7/7 PASS
限制    未完成跨厂商独立审查；真实 Codex 的审批卡片交互、执行中 Steer 与 Daemon 重启恢复尚未在浏览器实测；D1-D4 待产品决策
```

- 轻量 Spec：[docs/specs/codex-agent-session.md](../specs/codex-agent-session.md)
- 独立审查交接材料：见本次会话 scratch 目录 `review-handoff-phase-2-codex.md`（未外传代码）
- 脱敏截图证据：见本次会话 scratch 目录 `evidence/`（模拟 6 张 + 真实 4 张，仅含隔离临时任务，无令牌与私有路径）

---

## 1. 首次验收与基线核查

接手 `dev/agy`（基线 `041b9a9`）未提交实现后，先补齐依赖（`npm ci --offline`）并对照 `GLOSSARY.md`、ADR 0003/0004 与产品意图开展基线核查：

1. **基线工程检查**：`npm run build`、`npm run typecheck` 通过；`npm test` 发现并运行 **4** 个用例全部通过（`codex.test.ts` 1 个、`server.test.ts` 3 个）。
2. **Spec 对照审计**：现有实现已跑通 Codex JSON-RPC 握手、流式增量、`Steer`、`Esc` 中断与基础会话持久化，但在异常退出恢复、断线重连对账、多角色 Task 切换与错误态展示上存在边界缺口。
3. **浏览器与环境基线**：本机无 Chrome/Playwright，但已安装 `codex-cli 0.177.3` 与 `Mozilla Firefox 158.0.1`（支持 WebDriver BiDi；沙箱内因 user namespace 限制受阻，放开单步沙箱后可无头驱动真实页面并截图）。

---

## 2. 发现与修复

| 问题 | 影响范围 | 修复内容 |
| --- | --- | --- |
| 空闲 Codex 进程异常退出后 `liveHandles` 仍保留死句柄，下次发消息会先失败一次 | `apps/daemon/src/runtime/types.ts`<br>`apps/daemon/src/runtime/codex.ts`<br>`apps/daemon/src/server.ts` | 新增 `LiveAgentHandle.isAlive()`；`ensureAgentHandle` 检测失效句柄并自动重建、复用 `externalSessionId` 恢复线程。 |
| `CodexHandle` 丢弃 `stderr` 且空行会触发 `JSON.parse` 崩溃；`fail`/`stop` 可重入 | `apps/daemon/src/runtime/codex.ts` | 缓存 `stderr` 尾部（最多 1024 字符）附带到退出错误；跳过空白 stdout 行；增加 `closed` 防重入保护。 |
| 启动期中断竞态中 `handle.interrupt(active)` 未捕获异常，可能返回 `500` | `apps/daemon/src/server.ts` | 用 `try/catch` 统一转为 `409`，与普通回合中断语义一致。 |
| `getEventsAfter` 在 `afterSeq > currentSeq`（如 DB 重置/回退）时返回空数组而非快照 | `apps/daemon/src/store.ts` | 将 `afterSeq > currentSeq` 改为返回 `needsSnapshot: true`，保证重连对账一致。 |
| 收到 `snapshot` 或会话离开 `working` 态时未清理 `streamingByTask`，且未按 `messageId` 隔离 | `apps/web/src/App.tsx` | 改为 `{ messageId, text }` 结构；收到 `snapshot` 或会话非 `working` 时清理残留流式占位。 |
| 切换回多角色 Task 未聚焦运行中会话；`starting-*` 转真实 `turnId` 时中断按钮闪烁；会话 `error`/`statusDetail` 不可见且错误提示为原始 JSON | `apps/web/src/components/TaskPanel.tsx` | 优先聚焦活动/最近更新的会话；用布尔 `stopping` 随 `!turnId` 重置；补充错误态与状态摘要显示，并格式化接口错误信息。 |

补充观察（Minor，未阻塞）：`server.ts` 在异常捕获路径中将 `statusDetail` 写为 `String(err)`，界面错误条会带有 `Error: ` 前缀，后续可统一改为 `err instanceof Error ? err.message : String(err)`。

---

## 3. 复验结果

### 3.1 工程检查（修复后）
- `npm run build`：**PASS**（4 个 workspace 顺序构建通过）
- `npm run typecheck`：**PASS**（4 个 workspace 零错误）
- `npm test`：**PASS**，发现并执行 **7 / 7** 个用例（新增 3 项：无效 `cwd` 与 stderr 诊断、空行容错与 `isAlive` 检测、服务端 Codex 生命周期/空闲崩溃恢复/启动失败与 `afterSeq` 回退快照）。

### 3.2 隔离数据 Web 界面验收（Firefox 158.0.1 WebDriver BiDi）
所有验收均使用 `/tmp/quest-accept-*` 独立 SQLite 与独立空工作目录，未触碰用户本地 `~/.quest`。验收者与实现者为同一上下文，此限制已记录。

| 环境 | 场景 | 预期 | 实测结果 | 状态 |
| --- | --- | --- | --- | --- |
| 模拟 Codex Runtime | S4 启动失败反馈 | 显示清晰失败信息与红字异常提示，不卡死 | 系统消息与状态栏均展示 `simulated auth error`，随后可正常恢复 | **PASS** |
| 模拟 Codex Runtime | S1 启动、发送与流式回复 | 恢复后首轮流式输出并落库完整回复 | 正常输出 `SIM_CODEX_REPLY[sim-thread-web-1]` 并清除流式占位 | **PASS** |
| 模拟 Codex Runtime | S2+S3+S5a 切换隔离、Steer、`Esc` 中断与继续 | 切到 Task B 不串消息；返回 Task A 保持运行态；Steer 生效；`Esc` 中断带 `[已中断]`；可继续下一轮 | 全部符合预期，Task B 零泄漏，中断后跟进消息正常回复 | **PASS** |
| 模拟 Codex Runtime | S5b 页面刷新一致性 | 刷新重开 Task 后历史完整、无重复、无残留“正在回复…” | 历史消息与状态完整恢复，无幽灵流式占位 | **PASS** |
| **真实 Codex Runtime** (`codex app-server`) | S1 启动、发送与最终回复 | 真实 Codex 启动并回复 `QUEST_REAL_CODEX_OK`，持久化 `externalSessionId` | 23s 内跑完全流程，首轮准确回复且 `externalSessionId` 已落库 | **PASS** |
| **真实 Codex Runtime** (`codex app-server`) | S2 多轮上下文延续 | 追问上一轮 token，在同一线程下准确复述 | 准确复述 `QUEST_REAL_CODEX_OK` | **PASS** |
| **真实 Codex Runtime** (`codex app-server`) | S3 长回合 `Esc` 中断与继续 | 按 `Esc` 终止生成并标记 `[已中断]`，随后可继续新一轮 | 准确中断并显示 `[已中断]`，下一轮正常回复 `QUEST_AFTER_ESC_OK` | **PASS** |

---

## 4. 未验证项与待定产品决策

### 未验证项
1. **跨厂商独立审查**：当前仅完成交接材料准备，**独立审查未执行**。
2. **真实 Codex 扩展场景**：真实 `codex app-server` 触发的命令/文件审批卡片交互、真实长生成过程中的 `Steer`、以及 Daemon 进程重启后通过 `thread/resume` 恢复的浏览器端到端验收尚未执行（目前由模拟 Runtime 与单元测试覆盖）。
3. **跨机器/Relay 断线重连**：本次仅在服务端单测验证 `afterSeq` 回退快照，未在浏览器内模拟网络抖动后中间态恢复。

### 待定产品决策（详见 Spec）
- **D1**：页面刷新后是否保留当前打开的 Task 面板（如写入 URL hash）。
- **D2**：`thread/resume` 因外部线程丢失失败时，是否自动降级为新建线程或由用户确认重置。
- **D3**：单个 Task 内多角色并发流式输出是否需要按 `sessionId` 分开展示。
- **D4**：是否需要在界面提供显式“重启/销毁 AgentSession 进程”入口。

---

## 5. 流程改进建议

1. **沉淀仓库内可复用 Web 验收脚本**：本机无 Playwright 时，用 Node + `ws` 直连 Firefox WebDriver BiDi 即可零新增依赖完成真实浏览器验收；建议后续把隔离启动与基础验收步骤沉淀为 `scripts/` 下的可复跑脚本，降低每次 Phase 验收成本。
2. **区分“首次探索验收”与“修复后复验”的上下文**：本次实现与验收在同一会话完成，易受实现细节先入为主影响；建议在工具允许时，将“按 Spec 首次验收”交给独立只读/验收上下文执行，保留首次失败现场后再转回开发修复。
3. **在 `AGENTS.md` 补充 Git Worktree 与沙箱边界提示**：`git` 在 worktree 环境下需读取主仓 `.git/worktrees/*`，提前说明可减少工具误判。
4. **把高价值状态一致性断言固化进单测**：如 `afterSeq > currentSeq` 快照恢复、空闲句柄失效自愈、`stderr` 失败透出已纳入 `npm test`，后续每次协议或 Runtime 改动应同步补充对应回归用例。
