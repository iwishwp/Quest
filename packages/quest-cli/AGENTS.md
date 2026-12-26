# Quest CLI

- Follow [ADR 0007](../../docs/adr/0007-quest-operations.md) and [the Quest CLI Spec](../../docs/specs/quest-cli.md).
- Reuse `@quest/client` (`listOperations` and `executeOperation`) for all online operations. Never read SQLite directly, call human-only or bootstrap endpoints, or simulate human approval.
- Keep `--help` and `--version` offline and secret-free. Reject `--token` CLI arguments, block redirects, restrict non-loopback URLs unless explicitly allowlisted over HTTPS, and scrub secrets from all outputs.
- Keep all path, I/O, and process logic portable across Windows, Linux, and macOS. Rebuild from the repository root and run `npm run test:cli` after changes.
