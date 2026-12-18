# Quest Daemon

- Keep transport and event routing in `src/server.ts`, persistence in `src/store.ts`, and runtime-specific protocols under `src/runtime/`.
- For Runtime work, read [ADR 0003](../../docs/adr/0003-structured-bot-runtime-over-terminal-pty.md) and `src/runtime/types.ts`. Map runtime output through AgentCallbacks. Distinguish stopping a turn from stopping a session.
- Verify the affected lifecycle, including startup failure, interruption, pending approvals and cleanup where relevant. Use isolated server tests and verify user-visible outcomes through Quest.
