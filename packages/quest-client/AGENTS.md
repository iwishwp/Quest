# Quest Client

- Keep `src/index.ts` independent of React and the DOM. Preserve injectable fetch and WebSocket implementations.
- For transport changes read [ADR 0004](../../docs/adr/0004-remote-relay-ready-protocol.md). Check authentication, retry identity, reconnection and listener cleanup where affected.
- Rebuild from the repository root. Verify the daemon contract and exercise the affected Web flow, including replay after reconnect for event changes.
