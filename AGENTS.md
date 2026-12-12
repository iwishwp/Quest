# Repository Guidelines

## Project Structure

Quest uses npm workspaces. Define shared message and event types in `packages/quest-protocol/src/index.ts` and client behavior in `packages/quest-client/src/index.ts`. When changing a message format, check both the daemon and web client for affected consumers.

- `apps/daemon/src/` contains the server, store, runtime adapters, and GitLab integration.
- `apps/web/src/` contains the React app, reusable views in `components/`, and shared styles in `index.css`.
- Consult `GLOSSARY.md` for domain terms, `docs/adr/` for architecture decisions, and `docs/quest-v1.pen` for design references.

## Build and Development

Run commands from the repository root.

- `npm ci` installs the dependencies pinned in the lockfile.
- `npm run build` builds the protocol, client, daemon, and web app in order. Run it before first use and after shared package changes because both packages export files from `dist/`.
- Run `npm run dev:daemon` and `npm run dev:web` in separate terminals to start the daemon in watch mode and the Vite development server.
- `npm run typecheck` checks all four workspaces without emitting files.

## Coding Style

Use strict TypeScript, ES modules, two-space indentation, single quotes, and semicolons. Use type-only imports for types and retain `.js` extensions on relative daemon imports. Use PascalCase for React component files such as `TaskPanel.tsx` and camelCase for functions and variables. Follow nearby formatting. The root package defines no lint or format script.

## Testing

Run `npm test` for the daemon suite. Confirm the runner discovers tests. To run the server tests directly, use `node --test --import tsx apps/daemon/src/server.test.ts`.

Place `*.test.ts` files alongside daemon code. Use `node:test` and `node:assert/strict`, name tests after observable behavior, and isolate server tests with an in-memory store and port zero. No coverage threshold is configured.

## Commits and Pull Requests

Use short, imperative commit subjects such as `Fix event replay after reconnect`. In pull requests, describe the behavior change, link related issues, and list checks run. Include screenshots for visible UI changes and flag protocol changes that require coordinated updates.
