# Quest Web UI 设计规范

本规范定义 `apps/web` 的视觉语言、组件复用、明暗主题、可访问性与跨平台约定，供人与 Agent 在设计和修改 Quest Web 界面时直接遵守。

- **适用范围**：仅适用于 `apps/web` 前端界面与交互变更；纯后端（`apps/daemon`、`packages/*`、`scripts/*`）不适用。
- **更新触发**：调整色彩/圆角/字体变量、增删共享 UI 组件、落地持久化工具扩展页（ToolView）或更新 [docs/quest-v1.pen](../quest-v1.pen) 时同步更新。
- **自动检查**：运行 `npm run check:ui` 校验语义色令牌一致性（规则 `ui.semantic-color-tokens`，检查 JSX `className`、`*Class`/`cls` 字符串与行内 `style` 色值，忽略正文与注释，不追求覆盖任意动态表达式）。

## 视觉基调与布局结构

Quest 采用克制、低饱和的中性工作台风格，以 `1px` 分割线（`border-divider`）和柔和的层级底色区分区域，避免重阴影与装饰性渐变。

- **三层骨架**（实现见 [App.tsx](../../apps/web/src/App.tsx)）：
  - 左侧导航栏（`bg-surface-panel`）：展开 `280px` / 收起 Rail `56px`，底部固定用户状态、明暗主题切换与设置入口。
  - 主工作区（`bg-surface-bg`）：承载 [TaskBoard.tsx](../../apps/web/src/components/TaskBoard.tsx)（四列看板 / 列表视图），内容区 `max-w-6xl` 居中。
  - 居中悬浮任务面板（[TaskPanel.tsx](../../apps/web/src/components/TaskPanel.tsx)）：点击任务卡片打开，桌面端左区对话/文件预览（`bg-surface-inset`）、右区上描述下进度（`bg-surface-panel`）；`<lg` 自动切换为三页签。
- **层级与克制的强调色**：
  - 品牌红 `bg-brand` + `text-white` 仅用于最高优先级主动作（如侧栏“新任务”、对话发送按钮）。
  - 激活态导航/页签/当前任务面包屑使用 `bg-brand-subtle` + `text-content-primary`。
  - 弹窗与审批卡片的主确认按钮使用高对比反色 `bg-content-primary text-surface-bg`，次按钮使用 `border border-divider` 描边样式。

## 样式变量与明暗主题

所有颜色、圆角和字族以代码为唯一事实源，规范不抄写具体色值：

- **CSS 变量定义**：[apps/web/src/index.css](../../apps/web/src/index.css)（`:root, [data-theme='light']` 与 `[data-theme='dark']`）。
- **Tailwind 映射与圆角/字族**：[apps/web/tailwind.config.js](../../apps/web/tailwind.config.js)。

使用约定：

- **表面色（Surface）**：按层级选用 `surface-bg`（主画布）、`surface-panel`（侧栏/看板列/次级面板）、`surface-card`（卡片/弹窗/下拉菜单）、`surface-inset`（对话内嵌区）、`surface-well`（输入框容器）、`surface-subtle`（标签/悬浮底）、`surface-selected`（选中项/用户气泡）、`surface-chrome`（顶栏）、`surface-code`（代码块/Diff）。
- **文字与分割线**：按信息层级选用 `content-primary` / `content-secondary` / `content-tertiary` 与 `divider`。
- **语义色**：`brand` / `brand-subtle`（品牌与当前激活）、`info`（进行中/Diff 行头）、`accent`（待我确认/阻塞/修改标记）、`success`（已完成/已连接/新增）、`danger` / `danger-light`（错误/危险操作/删除）。
- **禁止硬编码颜色**：组件中不得使用 Tailwind 原生调色板类或黑白类（如 `bg-gray-100`、`border-t-red-500`、`bg-black`、`text-white`）以及原始十六进制/RGB/HSL 色值（例外：`bg-brand` 同表达式搭配的 `text-white`）。
- **圆角与字族**：卡片/弹窗/浮层用 `rounded-card`，消息气泡用 `rounded-bubble`，按钮/列表项用 `rounded-btn`，输入框/小标签用 `rounded-md`；界面控件用 `font-sans`，对话正文与 Markdown 阅读用 `font-serif`，编号/计数/路径/代码用 `font-mono`。
- **明暗主题**：通过根元素 `data-theme`（`light` / `dark`）切换，并同步设置 `color-scheme`。任何新组件或状态变更必须在 `light` 与 `dark` 下分别核对对比度、边框可见性与悬浮态。

## 复用组件与图标

新增交互前先检查 [apps/web/src/components/](../../apps/web/src/components/)，避免重复造轮子：

- [CompactSelect.tsx](../../apps/web/src/components/CompactSelect.tsx)：统一下拉选择器，提供 `pill`（工具栏/输入区）和 `field`（表单字段）两种变体，内置方向键、`Home`/`End`、`Enter`/`Space`、`Esc` 与外部点击收起。
- [TagPicker.tsx](../../apps/web/src/components/TagPicker.tsx)：多选预设标签 + 回车自定义标签输入。
- [AgentIcon.tsx](../../apps/web/src/components/AgentIcon.tsx)：按 `roleId` / `runtimeKind` 渲染 Agent 品牌图标，默认回退为 `Bot`。
- [ConsensusCard.tsx](../../apps/web/src/components/ConsensusCard.tsx)：跨模型互审摘要与可展开轮次记录。
- [FilePreviewPane.tsx](../../apps/web/src/components/FilePreviewPane.tsx)：文件树、Markdown 渲染预览、源码与 Git Diff 查看器。
- [SettingsModal.tsx](../../apps/web/src/components/SettingsModal.tsx)：带遮罩居中弹窗与分段表单参考形态。
- **图标来源**：通用图标统一使用 `lucide-react`（常见尺寸 `w-3.5 h-3.5` 或 `w-4 h-4`），仅 Agent 品牌标识使用 `apps/web/src/assets/agents/` 下的 SVG。
- **展示名称**：Agent 名称与徽章过滤统一通过 [agentDisplay.ts](../../apps/web/src/utils/agentDisplay.ts) 解析，不直接写死旧角色名。

## 可访问性约定

- **语义元素与按钮类型**：可点击元素优先使用 `<button type="button">`，避免用 `<div>` 承担交互。
- **可访问名称**：仅图标按钮必须提供 `aria-label`（不能只依赖 `title`）；下拉触发器参考 `CompactSelect` 维护 `aria-haspopup`、`aria-expanded` 与 `role="listbox"` / `role="option"`。
- **键盘与焦点**：弹层与悬浮面板支持 `Esc` 关闭，且注意与内部下拉框/中断操作协同（尊重 `e.defaultPrevented`）；交互控件保留可见焦点态（如 `focus-visible:ring-1 focus-visible:ring-content-primary/25`）。
- **状态与错误提示**：错误横幅或校验失败提示使用 `role="alert"`；不要只靠颜色表达状态，需配文字、图标或圆点语义标签。

## Windows、Linux 与 macOS 差异

Quest 平等支持三端桌面浏览器，设计与实现需注意：

- **字体与字宽**：`tailwind.config.js` 的 `sans`/`serif`/`mono` 链在三端会回退到不同系统字体（macOS PingFang/SF Mono、Windows 微软雅黑/Consolas、Linux Noto/DejaVu）。按钮和标签预留弹性宽度，长文本使用 `truncate` 与 `min-w-0`，不依赖单像素精准折行。
- **滚动条占位**：[index.css](../../apps/web/src/index.css) 使用标准 `scrollbar-width: thin` 与 `scrollbar-color`。Windows/Linux 经典滚动条可能占布局宽度，横向布局避免因滚动条出现导致抖动或截断。
- **中文输入法（IME）**：监听 `Enter` / `Esc` 等快捷键时必须检查 `e.isComposing` 或 `e.nativeEvent.isComposing`（参考 `TaskPanel.tsx`），防止 Windows/macOS/Linux 中文选词回车误触发提交或关闭。
- **快捷键与路径展示**：不硬编码仅 macOS 的 `⌘` 独占操作，涉及修饰键时兼容 `Ctrl` 与 `Cmd`；文件树、Diff 和产物路径需容忍长路径、空格和不同平台分隔符展示，避免强制按固定宽度截断关键文件名。

## 设计稿与现状差异及取舍

对照 [docs/quest-v1.pen](../quest-v1.pen) 与当前 `apps/web` 实现，关键差异与当前取舍如下：

| 主题 | 设计稿（`docs/quest-v1.pen`） | 当前实现（`apps/web`） | 取舍结论 |
|---|---|---|---|
| 悬浮任务面板尺寸 | 固定 `1340×820`、`#00000038` 遮罩、右侧 `440px` | 响应式 `95vw`（`max-w-[1360px]`）× `91vh`、`bg-content-primary/25`、右侧 `400/430px`，`<lg` 切三页签 | 保留响应式实现，避免中小屏溢出 |
| 侧栏折叠与任务列表 | 仅展示 `280px` 展开态与分组列表 | 支持 `280px` / `56px` Rail 收起，任务区为单一“最近任务”列表 | 保留 Rail 折叠与单列表，保持轻量 |
| GitLab 工作台 / 工具扩展 | 帧 03 给出 GitLab 工作台目标布局 | 侧栏为历史占位项（未开放交互） | 保持占位，待后续落地 Declarative ToolView 时对照帧 03 补全（见 [ADR 0002](../adr/0002-persistent-tool-views.md)） |
| 主题切换与持久化 | 定义完整明暗变量，画板为浅色预览 | 默认浅色，侧栏底部按钮切换 `data-theme`，暂不持久化 | 新改动必须双主题可用；持久化/跟随系统另立需求 |
| 历史遗留不一致 | — | `TaskPanel.tsx` 有 2 处遗留 `text-red-600` 错误提示；部分旧仅图标按钮缺 `aria-label` | 静态检查仅对这 2 处告警上下文登记窄基线避免误报；新增违规直接报错，触及对应区域时逐步替换为 `text-danger` 并补齐 `aria-label` |
