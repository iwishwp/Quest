# Use structured Bot protocols (ACP / RPC) instead of terminal PTY multiplexing

Quest runs coding agents in structured Bot/GUI mode over Agent Client Protocol (`agy acp`) and native RPC (`pi --mode rpc` / `pi-acp`) rather than hosting interactive TUI terminals via `herdr-core` or `node-pty`. This eliminates external Rust runtime and terminal-emulation dependencies, gives Quest native access to structured turns, tool calls, progress telemetry, and approval gates required by the Task Panel and `ToolView` architecture, and aligns directly with the future `pi-durable` custom agent.

## Considered Options

- **Reuse `herdr-core` Framed Socket (previous ADR 0001, dropped)**: Provided strong PTY persistence and multi-machine terminals, but TUI output cannot natively drive structured tool cards, progress checklists, or `ToolView` triggers; dropped once Quest committed to a pure Bot/GUI interaction model.
- **Embed `node-pty` directly**: Same lack of structured event streams while adding native build and session-recovery maintenance.

## Consequences

- Agent session survival across daemon restarts relies on each agent's native `--resume` / session ID rather than a persistent PTY holder.
- Interactive TUI-only commands inside an agent turn are unsupported unless an optional terminal escape hatch is added later.
