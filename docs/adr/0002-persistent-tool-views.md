# Persist and version generated UIs globally per external tool

When an external MCP tool does not ship its own `ui://` MCP App resource, Quest generates a `ToolView` on the first real tool result and persists it globally in a local View Registry keyed by `(serverId, toolName | '*', schemaHash)`. Subsequent invocations of that tool reuse the saved view (with user-driven iterative versioning and rollback) rather than regenerating an ephemeral UI per conversation turn.

## Considered Options

- **Ephemeral per-turn generative UI**: High latency, inconsistent layout across runs, and loses user customizations; poorly suited for repeatable preview workflows like CAD inspection.
- **Hand-coded plugins per external tool**: Does not scale to arbitrary MCP servers and cannot adapt to individual user preferences ("one tool, personalized UI").

## Consequences

- `ToolView` definitions and `Artifact` payloads are strictly decoupled: views are global and versioned, while artifacts belong to individual tasks or runs.
- Complex visualizations (e.g., 3D CAD) render in sandboxed iframes with pre-bundled local libraries and require an automated render-and-error-feedback loop during generation.
