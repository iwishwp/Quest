---
name: quest-ui
description: 设计、修改或审查 Quest Web 前端界面（apps/web 组件、样式、明暗主题、可访问性与交互）时使用。确保遵守既有视觉语言、复用共享组件与语义样式变量，并兼顾 Windows/Linux/macOS 差异。仅适用于 apps/web 界面工作；纯 daemon、protocol、client、scripts 或非 UI 文档改动不触发。
---

# Quest Web UI 开发指引

修改或设计 `apps/web` 界面时，先读 [Quest Web UI 设计规范](../../../docs/engineering/ui-design.md)，再动手改代码。保持现有极简中性工作台风格，避免无理由重设计或引入额外视觉体系。

## 触发边界

- **适用**：`apps/web/src/**`、`apps/web/index.html`、`apps/web/tailwind.config.js` 的新增页面、组件改造、样式调整、交互优化或 UI 审查。
- **不适用**：纯 `apps/daemon`、`packages/quest-protocol`、`packages/quest-client`、`scripts/` 变更及非 UI 文档编辑。

## 动手前核对

1. **查令牌来源**：颜色变量看 [apps/web/src/index.css](../../../apps/web/src/index.css)，Tailwind 语义类、圆角与字族看 [apps/web/tailwind.config.js](../../../apps/web/tailwind.config.js)，不要凭记忆抄色值。
2. **查复用组件**：先看 [apps/web/src/components/](../../../apps/web/src/components/)，下拉优先复用 `CompactSelect`（`pill` / `field`），标签用 `TagPicker`，Agent 图标用 `AgentIcon`，名称与徽章解析用 `utils/agentDisplay.ts`，通用图标用 `lucide-react`。
3. **查设计与现状**：需要参考目标布局时查 [docs/quest-v1.pen](../../../docs/quest-v1.pen)，并对照 [ui-design.md](../../../docs/engineering/ui-design.md) 中的“设计稿与现状差异及取舍”，不回退已有的响应式与折叠能力。涉及 ToolView 生命周期时同步读 [ADR 0002](../../../docs/adr/0002-persistent-tool-views.md)。

## 实现硬约束

- **只用语义令牌**：使用 `surface-*`、`content-*`、`divider`、`brand`、`brand-subtle`、`info`、`accent`、`success`、`danger`、`danger-light`。禁止新增 Tailwind 原生调色板类（如 `bg-gray-100`、`text-red-600`）或硬编码 `#hex`/`rgb()`/`hsl()`（`bg-brand` 上的 `text-white` 除外）。
- **明暗主题对等**：所有新增界面元素必须在 `data-theme="light"` 与 `data-theme="dark"` 下均清晰可读，重点核对边框、悬浮态、禁用态和状态色对比度。
- **可访问性与键盘**：可点击元素用 `<button type="button">`；仅图标按钮补齐 `aria-label`；弹层/浮层支持 `Esc` 关闭并尊重 `e.defaultPrevented`；错误提示加 `role="alert"`。
- **三端兼容（Windows / Linux / macOS）**：
  - 文本容器配合 `min-w-0` / `truncate`，容忍三端字体回退带来的字宽差异。
  - 快捷键监听 `Enter` / `Esc` 时检查 `e.isComposing` 或 `e.nativeEvent.isComposing`，避免中文 IME 误触发。
  - 避免因 Windows/Linux 经典滚动条占位导致布局截断或抖动；快捷键不假设仅 macOS 的 `⌘`。

## 验证与交付

1. 运行 `npm run check:ui`，确认语义样式一致性检查通过且无新增违规。
2. 运行 `npm run typecheck` 与 `npm run build`（从仓库根目录执行）。
3. 在隔离环境的浏览器中检查受影响页面：切换 `light` / `dark` 主题、核对核心交互与控制台无报错；涉及 Task 作用域状态时切换两个 Task 验证数据不串台。保留仓库外脱敏截图或观察记录，如实注明未验证平台或限制。
