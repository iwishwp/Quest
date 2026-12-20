# Repository Guidelines

## Working agreement

- Follow [the risk-based workflow](docs/engineering/workflow.md). Read the applicable workspace AGENTS.md before changing files, including affected consumers across workspaces.
- For code changes, follow [engineering principles](docs/engineering/principles.md). For behavior changes, identify the user outcome and acceptance scenario before implementing. Follow [the lightweight Spec guide](docs/specs/README.md).
- Use [delivery checks](docs/engineering/definition-of-done.md) for the relevant risk level. Prefer an authorized independent reviewer from another model vendor of comparable capability. Report missing review or verification explicitly.
- Write human-facing project guides in clear, concise Chinese. Lead with the decision or user impact. Prefer short lists or narrow plain text flows that work in a terminal.

## Project skills

Read the relevant SKILL.md when the workflow calls for it, including when automatic discovery is unavailable. Use only the steps appropriate to the task.

- [Clarify intent](.agents/skills/clarify-intent/SKILL.md) for ambiguous behavior or a lightweight Spec.
- [Review](.agents/skills/review/SKILL.md) for change review and independent reviewer handoff.
- [Acceptance test](.agents/skills/acceptance-test/SKILL.md) for user-facing verification and evidence.

## Platform support

Quest targets Windows, Linux and macOS equally. Consider all three during product design, implementation and review. Use portable path, process and test APIs. Isolate OS-specific behavior behind adapters. Report actual platform coverage and unverified cases separately.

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

On development branches, commit each coherent change locally once its self-checks pass. Stage only related files. After the full feature passes testing, organize local commits by subfeature and recheck the result. Preserve shared history and respect explicit instructions about commits. Local commits do not authorize pushing.

Check [documentation impact](docs/engineering/workflow.md) against the staged change before committing. Integrate changes through a PR or MR. Never push directly to the default branch.

Use short, imperative commit subjects such as `Fix event replay after reconnect`. In pull requests, describe the behavior change, link related issues, and list checks run. Include screenshots for visible UI changes and flag protocol changes that require coordinated updates.
