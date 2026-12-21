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

工作流定义在 [.github/workflows/pr-ci.yml](../../.github/workflows/pr-ci.yml)，仅监听 `pull_request`（不使用 `pull_request_target`），权限固定为 `contents: read` 且不引用任何 `secrets`，官方 Action 均固定为核实后的完整 Commit SHA。

| 检查项 | 覆盖范围 | 说明 |
|---|---|---|
| `Verify (ubuntu / macos / windows)` | Node 22 三平台矩阵 | 依次执行 `npm ci`、`build`、`typecheck`、`test`、`check:ui`、`test:ui-check`、`test:guards`、`test:ci` |
| `Doc-Impact` | PR 描述 + `base..head` 非合并提交 | 复用 `scripts/guards/doc-impact.mjs`，阻断缺失、无理由 `Unaffected` 或未替换的模板占位符 |
| `Gitleaks (PR Range)` | `base..head` 全部提交与 PR 标题/描述 | 下载固定版本并校验 SHA-256 的官方 Gitleaks，仅用通用内置规则在隔离临时目录扫描（忽略 `.gitleaks.toml` / `.gitleaksignore` / `gitleaks:allow`），输出脱敏、无私有词表 |
| `PR Gate` | 汇总门禁 | `if: always()` 汇总上述三项结果，作为分支保护唯一稳定的必需检查名 |

## 分支保护建议（配置远端后）

配置 GitHub 远端后，建议对默认分支开启规则：

1. 要求通过 PR 合并，禁止直接推送默认分支。
2. 将必需状态检查设置为单个稳定的 **`PR Gate`**（无需逐个绑定矩阵子任务名）。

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

node scripts/ci/check-pr-gitleaks.mjs --base <base> --head <head>
```

## 边界与限制

- **无私有词表**：CI 仅做通用 Gitleaks 密钥扫描；仓库外私有词表仍由[本地 Git 守卫](git-guards.md)负责。
- **不替代产品验收**：CI 不包含真实 CLI Runtime 调用或浏览器实机验收，相关结果仍须按[交付检查](definition-of-done.md)如实记录。
- **平台覆盖**：工作流包含 Ubuntu / macOS / Windows 矩阵，推送到 GitHub 前需在远端首次实跑确认三平台表现。
