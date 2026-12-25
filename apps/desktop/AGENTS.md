# Quest Desktop

- Follow [ADR 0008](../../docs/adr/0008-desktop.md), [ADR 0007](../../docs/adr/0007-quest-operations.md), and [ADR 0004](../../docs/adr/0004-remote-relay-ready-protocol.md).
- Keep the renderer strictly sandboxed: `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, and expose only narrow, non-privileged APIs via `src/preload.cts`.
- Never weaken local bootstrap/pairing auth or log/persist plaintext `qboot_*` / `qhs_*` credentials.
- Keep `dev` instances isolated from the stable installation (`userData`, SQLite DB, single-instance lock, and ephemeral loopback port).
- Run `npm -w @quest/desktop run build`, `npm -w @quest/desktop run typecheck`, and `npm -w @quest/desktop run test` using temporary `HOME`, DB, and ports only.
