# 本地 Git Hooks 与安全守卫指南

本地 Git Hooks 在提交和推送前自动检查敏感信息、文档影响声明和主分支保护，并将脱敏事件写入仓库外日志，不消耗模型调用。

## 检查范围

- **pre-commit**：扫描暂存区实际内容与文件路径（不含未暂存工作区修改），依次执行 Gitleaks 与仓库外私有词表匹配。
- **commit-msg**：对原始提交信息（含 `git commit -m` 保留的 `#` 开头行）执行密钥与私有词表扫描，并校验 `Doc-Impact:` 声明。
- **post-commit**：按工作树独立关联同一次变更的重试记录与最终提交 SHA。
- **pre-push**：禁止直接推送 `main`（`QUEST_GUARDS_PROTECTED_BRANCHES` 仅追加受保护分支，不可移除 `main`），扫描本次待推送范围内的全部提交（含中间提交、合并提交新增文件、路径、元数据）、附注标签及其注释；对无法可靠扫描的对象类型直接阻断。

## 前置准备

1. 安装 `gitleaks` 并确保在 `PATH` 中可用（或通过 `QUEST_GITLEAKS_BIN` 指定路径）。
2. 在**仓库外**创建私有词表 JSON（参考 [watchlist.example.json](../../scripts/guards/watchlist.example.json)，仅示例虚构域名，`terms` 至少包含一条有效规则）：
   - Linux：`${XDG_CONFIG_HOME:-~/.config}/quest-guards/watchlist.json`
   - macOS：`~/Library/Application Support/quest-guards/watchlist.json`
   - Windows：`%APPDATA%\quest-guards\watchlist.json`
   - 或设置环境变量 `QUEST_GUARDS_WATCHLIST=/path/to/watchlist.json`

Gitleaks 缺失/执行异常、私有词表缺失/为空/格式无效时，默认**阻断操作**（fail-closed）。日志写入失败时输出脱敏告警，不影响安全阻断。

## 显式启用与停用

Hooks 默认不自动修改 Git 配置，需在主仓库目录显式执行：

```text
npm run guards:status             # 查看当前 hooks 状态（只读）
npm run guards:enable             # 启用 .githooks（先可用 -- --dry-run 预览）
npm run guards:disable            # 停用 .githooks
```

在 linked worktree 中执行 `--enable` 默认会拒绝修改共享仓库的 `core.hooksPath`。如确需仅在单个 worktree 启用，先开启 `extensions.worktreeConfig` 后传入 `--worktree`。

## 提交信息中的文档影响声明

每次非合并提交需至少包含一条 `Doc-Impact:`（可写多条）：

```text
Doc-Impact: Updated docs/engineering/git-guards.md - 新增本地 Hook 指南
Doc-Impact: Unaffected - 仅修复内部边界，既有 Spec 仍成立
Doc-Impact: Superseded docs/old.md -> docs/new.md
```

`Unaffected` 必须附带理由，单独写 `Doc-Impact: Unaffected` 会被拒绝。

## 等级与仓库外脱敏日志

| 等级 | 发现问题时的行为 |
|---|---|
| Observe | 静默记录，允许继续 |
| Warn | 记录并提示，允许继续 |
| Block | 记录并阻止操作 |

- 密钥扫描（`sec.gitleaks`）、私有词表（`sec.watchlist`）和主分支保护（`git.no-direct-push-main`）固定为 `Block`，不可降级。
- `doc.impact-declaration` 默认 `Block`，可通过 `QUEST_GUARDS_DOC_IMPACT_LEVEL=observe|warn|block` 调整。
- 日志以 NDJSON 写入仓库外目录（可用 `QUEST_GUARDS_LOG_DIR` 覆盖），仅保存规则编号、状态、动作、耗时、哈希去重键与脱敏原因码，不保存代码、凭据、路径或原始命令输出。
- 运行 `npm run guards:summary`（或加 `-- --json`）即可用普通脚本汇总本地日志。

## 限制与平台说明

- 脚本采用跨平台 Node.js 与 POSIX `sh`（`.githooks/*` 固定 LF 换行），兼容 Linux、macOS 与 Windows（Git for Windows）。
- 本地 Hook 可被 `--no-verify` 绕过，完整兜底需配合远端仓库分支保护与 CI 复验。
