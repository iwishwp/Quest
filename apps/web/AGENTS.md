# Quest Web

- Before designing or changing UI components, styles, themes, or interactions, read [Quest UI skill](../../.agents/skills/quest-ui/SKILL.md) and [UI design guide](../../docs/engineering/ui-design.md). Run `npm run check:ui` from the repository root after edits.
- Start with `src/App.tsx` for shared state and event handling, then follow the affected view in `src/components/`. Use QuestClient for daemon operations and protocol types for shared data.
- For ToolView lifecycle changes read [ADR 0002](../../docs/adr/0002-persistent-tool-views.md). Check relevant designs in `docs/quest-v1.pen`.
- Verify the affected user journey in a browser in both light and dark themes. For task-scoped state, switch between two Tasks and check that messages, available actions and status belong to the selected Task.
