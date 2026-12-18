# Quest Protocol

- Define shared wire types in `src/index.ts`. Check producers and consumers in the daemon, client and Web app together.
- Follow [ADR 0004](../../docs/adr/0004-remote-relay-ready-protocol.md) for event ordering, snapshot recovery and write idempotency. Consider existing stored events when changing payloads.
- Run the root build before checking consumers. Document coordinated rollout requirements in the PR or MR.
