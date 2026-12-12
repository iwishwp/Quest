# Design a relay-ready, multi-client protocol from Day 1

Although V1 runs locally without deploying a relay server or native mobile app, Quest's Daemon API is designed from Day 1 for remote mobile control through a future stateless Relay Server (outbound WebSocket from local Daemon, paired mobile client connecting to the same Relay). Every RPC/event contract therefore enforces: (1) zero local filesystem or `localhost` assumptions in the UI, (2) monotonic event `seq` with snapshot reconciliation, (3) `clientMsgId` idempotency keys on all write and approval actions, (4) Bearer pairing-token authentication middleware on every endpoint, and (5) a DOM-free `packages/quest-client` SDK shared by Web/PWA and future mobile apps.

## Considered Options

- **Retrofit remote access later via Tailscale/Tunnel only**: Simpler Day 1, but requires rewriting auth, event replay, and artifact URLs later and cannot serve users via a company domain without VPN setup.
- **Build the Relay Server and native mobile app in V1**: Delays the core workbench loop unnecessarily.

## Consequences

- Local V1 browsers receive an automatic local session token while still exercising the exact same auth and transport pipeline a remote client will use.
- Keeping `packages/quest-client` and QRI design tokens pure data ensures a future mobile app (via Capacitor/Tauri Mobile WebView for 100% UI + `ToolView` parity, or React Native sharing the client SDK) stays consistent with the Web UI.
