# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repo layout

This is a Bun + Turborepo monorepo (`bun@1.3.11`). Workspaces live under `packages/*`, `packages/console/*`, `packages/sdk/js`, and `packages/slack`. The default branch is `dev` — there is no local `main`; diff against `dev` or `origin/dev`.

The interesting packages:

- `packages/opencode` — the CLI, Effect-based core services, headless API server, and built-in TUI (SolidJS via opentui in `src/cli/cmd/tui/`). This is where most work happens.
- `packages/app` — shared SolidJS web UI used by the desktop wrappers.
- `packages/desktop` — Tauri desktop app wrapping `packages/app`.
- `packages/desktop-electron` — Electron desktop app (alternative wrapper).
- `packages/sdk/js` — generated TypeScript SDK from the server's OpenAPI spec.
- `packages/plugin` — source for `@opencode-ai/plugin`.
- `packages/shared`, `packages/ui`, `packages/console`, `packages/web`, `packages/storybook`, etc.

Per-package guidance lives in `AGENTS.md` files (root, `packages/opencode`, `packages/opencode/test`, `packages/app`, `packages/desktop`, `packages/desktop-electron`) — read the one for the package you're touching.

## Common commands

Run from the repo root unless noted. Tests **cannot** run from the repo root (`test` script intentionally errors with `do-not-run-tests-from-root`).

```bash
bun install                          # install deps; runs fix-node-pty postinstall
bun dev                              # run opencode TUI against packages/opencode
bun dev <directory>                  # run TUI against another directory
bun dev .                            # run TUI against this repo
bun dev serve [--port 4096]          # headless API server
bun dev web                          # server + web UI
bun dev generate                     # dump OpenAPI spec to stdout

bun lint                             # oxlint over the repo
bun typecheck                        # turbo typecheck across packages (uses tsgo, not tsc)
```

Per-package dev:

```bash
bun run --cwd packages/opencode test                 # bun test, 30s timeout
bun run --cwd packages/opencode test -- path/to.test.ts  # single test file
bun run --cwd packages/opencode typecheck            # tsgo --noEmit
bun run --cwd packages/opencode build                # standalone exe via script/build.ts
bun run --cwd packages/opencode db generate --name <slug>   # new Drizzle migration

bun --cwd packages/app dev -- --port 4444            # web UI (needs `bun dev serve` running on 4096)
bun --cwd packages/desktop tauri dev                 # Tauri desktop
bun --cwd packages/desktop-electron dev              # Electron desktop
```

After changing the server API or SDK surface (e.g. `packages/opencode/src/server/server.ts`), regenerate:

```bash
./script/generate.ts                 # rebuilds JS SDK + dumps openapi.json + formats
./packages/sdk/js/script/build.ts    # JS SDK only
```

Build a standalone binary: `./packages/opencode/script/build.ts --single`, then run `./packages/opencode/dist/opencode-<platform>/bin/opencode`.

## Architecture

### CLI entry and commands

`packages/opencode/src/index.ts` is the yargs CLI. Commands live in `src/cli/cmd/*.ts` (and `src/cli/cmd/tui/` for the TUI). Each command file exports a yargs command module. The `bin/opencode` binary and all `bun dev` invocations route through this entry.

The TUI is SolidJS rendered to the terminal via `@opentui/solid`. It runs in a worker thread by default; for breakpoint debugging use `bun dev spawn` so the server runs in the main process.

### Server / SDK / clients

`src/server/server.ts` defines a Hono app with hono-openapi route definitions. `src/server/adapter.bun.ts` and `adapter.node.ts` are the two runtime adapters (selected via the `#hono` package import alias). `bun dev generate` walks the routes and writes `packages/sdk/openapi.json`; the JS SDK in `packages/sdk/js` is generated from that spec. The web app, desktop wrappers, and external integrations all consume the SDK — they don't call into core directly.

### Runtime ports (Bun vs Node)

`packages/opencode/package.json` declares three subpath imports that swap based on runtime: `#db` (`storage/db.bun.ts` / `db.node.ts`), `#pty` (`pty/pty.bun.ts` / `pty.node.ts`), and `#hono` (server adapters). Always import via these aliases instead of picking a concrete file.

### Effect services

Core business logic is built on Effect (v4 beta). Two service flavors:

- **Global services** via `makeRuntime` from `src/effect/run-service.ts` — shared across the process, deduped by a global `memoMap`. Examples: Account, Auth, AppFileSystem, Installation, Worktree.
- **Instance-scoped services** via `InstanceState` from `src/effect/instance-state.ts` — one copy per open directory, backed by `ScopedCache`, automatically cleaned up on disposal. Examples: Agent, Bus, Command, Config, File, LSP, MCP, Permission, Plugin, Session\*, Snapshot, ToolRegistry. If two open directories must not share state, use `InstanceState`.

Module shape: **never** use `export namespace Foo`. Use flat top-level exports and a self-reexport at the bottom of the file: `export * as Foo from "./foo"` (or `from "."` when the file is `index.ts`). Multi-sibling directories (`src/session/`, `src/config/`) deliberately have no barrel — import the specific sibling. Full Effect patterns: `packages/opencode/specs/effect/migration.md` and `packages/opencode/AGENTS.md`.

`Effect.fork` / `Effect.forkDaemon` do not exist in the v4 beta — use `Effect.forkIn(scope)`. Use `Instance.bind(fn)` to capture instance ALS context for native-addon callbacks (parcel watcher, node-pty, native `fs.watch`); not needed for `setTimeout`, promises, or Effect fibers.

### Database (Drizzle)

Schema files are colocated as `src/**/*.sql.ts` (table-per-feature). Migrations go to `packages/opencode/migration/<timestamp>_<slug>/` via `bun run --cwd packages/opencode db generate --name <slug>`. Use snake*case for table and column names so column-name strings don't have to be repeated. Join columns are `<entity>_id`; indexes are `<table>*<column>\_idx`.

## Style guide (root `AGENTS.md` is authoritative)

- Keep logic in one function unless reuse/composition warrants splitting.
- Avoid `try`/`catch` (prefer `.catch(...)`). Avoid `else` (early return). Avoid `let` (use `const` + ternaries). Avoid `any`.
- Prefer Bun APIs (`Bun.file()`) over Node equivalents.
- Inline values used once; prefer dot notation over destructuring; rely on type inference.
- Prefer functional array methods (with type-guard filters) over for-loops.
- In `src/config`, follow the existing `export * as ConfigAgent from "./agent"` self-export pattern when adding modules.
- Tests: avoid mocks; test the real implementation. See `packages/opencode/test/AGENTS.md` for the `tmpdir` / `testEffect` / `provideTmpdirInstance` fixtures.

## Workflow notes

- Pre-push hook runs `bun typecheck` — keep typechecks green before pushing.
- Always typecheck via `bun typecheck` (or per-package `bun run typecheck`); never invoke `tsc` directly — the project uses `@typescript/native-preview` (`tsgo`).
- PR titles follow conventional commits with optional package scope (`feat(app): ...`, `fix(desktop): ...`).
- All PRs must reference an issue (`Fixes #123`).
