# PR 模板与 GitHub Actions CI 使用说明

Quest 通过精简中文 PR 模板与最小权限 `pull_request` 工作流，在合并前自动复验三平台构建测试、`Doc-Impact` 声明和通用密钥扫描，不依赖任何仓库 Secrets。

## PR 模板怎么用

新建 PR 时会自动带入 [.github/PULL_REQUEST_TEMPLATE.md](../../.github/PULL_REQUEST_TEMPLATE.md)，按实际内容填写：

- **结论与变化**：写明交付结论、用户可见变化和关联 Spec / ADR。
- **Doc-Impact**：必填，至少保留一条有效声明并替换 `<...>` 占位符：
  - `Doc-Impact: Updated <文档路径> - <变更内容>`
  - `Doc-Impact: Unaffected - <原文档仍成立的原因>`
  - `Doc-Impact: Superseded <旧文档> -> <新文档>`
- **验证与证据**：列出实跑命令、Linux / macOS / Windows 覆盖范围及验收证据（可见 UI 变更附截图）。
- **审查与限制**：记录独立审查信息、未验证项与已知风险。

## CI 自动检查什么

工作流定义在 [.github/workflows/pr-ci.yml](../../.github/workflows/pr-ci.yml)，仅监听 `pull_request`（含 `edited`，修改 PR 正文会自动重跑；不使用 `pull_request_target`），权限固定为 `contents: read` 且不引用任何 `secrets`，官方 Action 均固定为核实后的完整 Commit SHA。

| 检查项 | 覆盖范围 | 说明 |
|---|---|---|
| `Verify (ubuntu / macos / windows)` | Node 22 三平台矩阵 | 依次执行 `npm ci`、`build`、`typecheck`、`test`、`check:ui`、`test:ui-check`、`test:guards`、`test:ci` |
| `Doc-Impact` | PR 描述 + `base..head` 非合并提交 | 全量获取历史并校验 `base`/`head` 后切换到 `base.sha` 运行基线脚本；普通单父提交即使标题形如 `Merge branch ...` 也不得跳过，缺失、无理由 `Unaffected` 或模板占位符均阻断 |
| `Gitleaks (PR Range)` | `base..head` 全部提交、路径、分支名与 PR 标题/描述 | 切换到 `base.sha` 并显式传入基线 `.gitleaks.toml`，使用校验 SHA-256 的官方 Gitleaks v8.30.1 在隔离临时目录执行通用规则扫描（忽略 `gitleaks:allow`），输出使用 `targetHash` 脱敏且无私有词表；基线缺失时不回退 PR 代码 |
| `PR Gate` | 汇总门禁 | `if: always()` 汇总上述三项结果，作为 `main` 的必需 CI 检查 |

## 远端规则集与安全边界

- **`main` 规则集**：禁止删除与强推，要求通过 PR 合并、解决所有讨论、保持分支最新并取得一次有效批准。必须通过 GitHub Actions 的 `PR Gate` 和明鉴的 `Independent Review`，两项均绑定来源 App。新提交会使旧批准失效，需针对新版本重新审查。
- **可信基线与工作流复核**：`Doc-Impact` 与 `Gitleaks` 在运行期切到 `base.sha`，确保 PR 无法篡改自己的检查脚本或 `.gitleaks.toml`（首轮底座由本地审计引导）。但 GitHub Actions 在 `pull_request` 上按 PR 分支加载工作流定义，因此 **`.github/workflows/*` 自身变更仍必须经过独立复核**。

## 公输和明鉴的 GitHub 身份

公输使用 `gongshu-ai`，明鉴使用 `mingjian-ai`。两个私有 App 仅安装到 Quest。当前通过仓库外的临时工具调用，产品内的身份绑定见 [ADR 0006](../adr/0006-agent-profile.md)。

| 智能体 | 初期职责 | 所需仓库权限 |
|---|---|---|
| 公输 | 推送开发分支、创建 PR、提交修复 | Contents 读写、Pull requests 读写 |
| 明鉴 | 发布独立检查和 PR 讨论区摘要 | 检查用 Checks 读写、Pull requests 只读。同步评论另用 Pull requests 读写 |

两个 App 均保留默认的 Metadata 读取权限，不启用 Webhooks，不授予管理权限。临时开发时私钥留在仓库外，不放入 PR 工作流。后续由 [Quest 托管凭据](../specs/profile-credentials.md)，按智能体身份授权。明鉴的检查结果与人工批准分开记录。

[首次功能 PR #1](https://github.com/iwishwp/Quest/pull/1) 由公输创建。提交 `a8c50cb` 通过了[三平台 CI](https://github.com/iwishwp/Quest/actions/runs/51242265168) 和明鉴上报的独立审查检查。两项通过后，GitHub 仍返回 `REVIEW_REQUIRED`，验证了批准要求。

## 人工批准与合并

维护者决定是否批准。获明确授权后，公输可执行 Squash and merge。执行前核对维护者对最新提交的有效批准、两项检查的来源及结果、所有审查讨论已解决、目标分支与基线未变化、GitHub 判定可合并。提交合并请求时指定已批准的完整 head SHA。任何条件不满足都应停止，禁止绕过保护。合并后核对合并者、主分支版本及文件树。

[PR #1](https://github.com/iwishwp/Quest/pull/1) 已完成首次验证。维护者批准 `a8c50cb`，公输将 12 个提交合为 `ca0adfd`，文件树一致。临时工具只放行本次授权的 PR 和提交，并未开启全仓自动合并。GitHub 的一次批准要求没有限定具体批准人，工具另外核对维护者身份。同一系统用户下的两个 App 尚未实现进程隔离。

**合并回执**。合并成功后回读 GitHub 的实际执行账号、合并提交和时间。由公输在 PR 的 Conversation 留下[独立回执](https://github.com/iwishwp/Quest/pull/1#issuecomment-7987651717)，列明人工批准者、独立审查者、执行者、获批版本及合并结果链接。以合并提交识别重复回执，发布失败只补发回执，不重复合并。当前使用独立的本地工具，尚未自动触发。

## 明鉴报告模板

优先在 PR 的 Conversation 阅读明鉴评论，技术详情见 Checks → Independent Review。首行结论也是检查标题。报告用用户能理解的语言，全文不超过 350 个字符，首行不超过 65 个字符。各栏目用独立三级标题，前后各空一行。功能变化逐条列出，其余栏目各写一段。文件、行号、复现过程和检查链接放在技术详情。

```markdown
建议合并。用一句话说明决定性的理由。

### 原始意图

用户想解决什么问题，依据是哪项已确认的需求。

### 功能变化

- 每行写一项用户能感知的新增、改变或移除的行为。

### 实现与评价

用一句话说明怎么做，再说明方案是否合适、理由和代价。

### 影响与风险

说明对其他功能、已有数据、权限或升级的影响。无已知影响时说明核对范围。

### 验证与缺口

哪些用户路径已实测，哪些仅模拟或未验，是否需要人做决定。
```

| 首行开头 | 何时使用 | GitHub 检查结论 |
|---|---|---|
| 建议合并。 | 意图满足，无未解决的交付阻断，剩余风险可接受，当前提交的 PR Gate 通过 | success |
| 暂缓合并。 | 缺关键验收证据、检查未完成或风险需人决定。首行写明放行条件 | action_required |
| 不建议合并。 | 已确认有阻断缺陷或偏离核心意图。首行写明要修复的问题 | failure |

当前由独立审查者撰写，明鉴工具校验格式，先发布绑定提交的检查，再单独同步评论。首评创建一条带审查版本、时间和检查链接的评论。复审只更新明鉴自己的摘要，内容相同时不重复发帖。提交变化后重新审查，旧评论不代表新版本。工具不代替人工批准。

若检查成功但评论失败，检查 App 的注册权限和安装授权。新增权限须由安装账号批准，确认仅授权目标仓库后再重试。无需重新生成私钥。

## 本地复现命令

```text
npm run build
npm run typecheck
npm test
npm run check:ui
npm run test:ui-check
npm run test:guards
npm run test:ci
```

复现 PR 范围检查（替换 `<base>`、`<head>` 与 PR 描述）：

```text
PR_BODY="Doc-Impact: Unaffected - 本地复验" \
  node scripts/ci/check-pr-doc-impact.mjs --base <base> --head <head>

node scripts/ci/check-pr-gitleaks.mjs \
  --base <base> --head <head> --config .gitleaks.toml
```

## 边界与限制

- **无私有词表**：CI 仅做通用 Gitleaks 密钥扫描；仓库外私有词表仍由[本地 Git 守卫](git-guards.md)负责。
- **不替代产品验收**：CI 不包含真实 CLI Runtime 调用或浏览器实机验收，相关结果仍须按[交付检查](definition-of-done.md)如实记录。
- **平台覆盖**：工作流包含 Ubuntu / macOS / Windows 矩阵，每次提交以该版本的 CI 结果为准，桌面实机验收另行记录。
