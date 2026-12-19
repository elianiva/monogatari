# Repository guide

This repository is a pnpm monorepo for an Effect + Effect UI application deployed to Cloudflare with Alchemy.

## Package boundaries

- `apps/web` is the Effect UI website and its website Worker. Its RPC client lives in `apps/web/src/platform/rpc.ts`.
- `apps/backend` is the API Worker and owns server-side behavior. `src/handler.ts` composes the RPC surface, `src/platform` owns host adapters, and `src/worker.ts` is the runtime entry.
- `packages/rpc` contains only the typed wire contract shared by the browser, the API Worker, and the Room Worker: RPC groups, the Room WebSocket messages, schemas, declared errors, and paths.
- `packages/store` holds the D1 schema (`migrations/`) and the store queries, written against its `Sql` service. The API Worker and the Room Worker each implement `Sql` over their D1 binding.
- `packages/table` holds the rules of the Room table as pure functions: seats, the story game, grammar games, and readings. It does no I/O; its host runs the work it asks for and feeds the results back.
- `packages/ai` holds the language-model and speech clients and their prompts: story writing, reading annotation, grammar exercises, pronunciation checks, drill prompts and grading, and text to speech.
- `apps/room` is the Room Worker: an Alchemy `Cloudflare.Worker` class that hosts the `Table` Durable Object. Every open Room page holds a WebSocket to the one `Table` instance, which runs `packages/table` and `packages/ai`. It has no public URL; the API Worker checks the session and forwards `ROOM_PATH` upgrades through the `ROOM` binding.
- Durable data lives in D1: students, settings, notes, and sign-in failures. The table's live state lives in the `Table` Durable Object.
- Keep Alchemy resources and deployment composition in the root `alchemy.run.ts`. `apps/web/src/worker.ts` and `apps/backend/src/worker.ts` are plain Cloudflare Worker entry modules and must not import Alchemy or declare infrastructure. `apps/room/src/RoomWorker.ts` and `apps/room/src/Table.ts` are the exception: they are Alchemy classes, and `alchemy.run.ts` yields the Worker.
- The Go server on `main` is the reference for behavior. Read it with `git show origin/main:<path>`; do not copy its structure.

## Working agreements

- Keep the browser from importing `apps/backend`, `apps/room`, a package other than `packages/rpc`, or platform-specific modules.
- A shared package under `packages/` imports no app, Alchemy, Cloudflare, or Sentry module (`packages-no-host`).
- `.semguard/baseline.json` holds violations the repo accepts, keyed by rule and text. It is empty. Add to it only for a value that no deployment can change, and say why in the commit.
- Keep RPC schemas and errors in `packages/rpc`; keep handlers and internal models in `apps/backend`.
- A context depends on the store interface it defines. Implement it in `apps/backend/src/platform`; compose it in `apps/backend/src/handler.ts`.
- Keep unstable Effect APIs inside the tsconfig allowlist for their file. See `docs/guardrails.md` before you widen one.
- Use Effect UI Query (`effect/ui`) for retained remote data. Loading and revalidation decisions belong in Effect UI components. Every `effect/ui` module is unstable; `apps/web/tsconfig.json` allows it under `src/`.
- Style the web app with Panda CSS: `css()` from `#styled-system/css`, with tokens in `apps/web/panda.config.ts`. Do not add global CSS rules to `src/styles.css`; it only declares Panda's layers.
- Add a workspace package only for a real reusable or independently owned boundary.
- Keep Cloudflare services out of the starter unless a concrete feature needs them.
- Sentry lives at the app edges: the browser platform module, the website and API Worker entries, and the Effect layers in `handler.ts`. The Room Worker has no Sentry. A platform adapter that maps an outage to `ApiError` reports the original failure with `ErrorReporter.report` first. Contexts trace with `Effect.fn("Owner.operation")` and never import Sentry; `effectFnOpportunity` fails typecheck on a plain function that returns `Effect.gen`. `ApiError` stays out of the issue stream.
- The website Worker rate limit fails open when its binding is missing or throws.
- Use only `tsrs` and `effect-tsgo tsrs` (the Effect-patched `tsrs` from `@effect/tsgo`) for diagnostics. Never run `tsc` or `tsgo`; do not add `typescript` or turn on `typeCheck` in `vite.config.ts`.
- Effect diagnostics run in `pnpm typecheck`. `vp lint` stays on Vite+'s tsrs backend, so do not patch Oxlint.
- Read `.repos/effect/LLMS.md` before writing Effect code, and copy patterns from `.repos/effect` instead of guessing. It is a read-only clone at the installed version from `pnpm vendor:effect`. Never import from it or edit it.
- Effect code rules, enforced by `effect-tsgo` in `pnpm typecheck` and by semguard in `pnpm guard`: no `try/catch` or `throw` in `Effect.gen`, no `new Error` in contexts (fail with a declared error), no global `fetch`, `console`, `Date`, or `Math.random` inside Effects, and `Effect.run*` only at entry points. Tests run Effects with `it.effect` or `it.layer` from `@effect/vitest`, never `Effect.run*`. A violation is an error, so fix the code instead of suppressing the rule.
- `effect/ui` stays in `apps/web`. Components under `src/app` read remote data through a Query and import no `effect/rpc` or `effect/http`. Import no stylesheet except `styles.css`.
- Run `pnpm rename <name>` once, before the first feature, to replace the template's package scope and stack name.

## Commands

- `pnpm dev` runs the default Alchemy stack.
- `pnpm check` runs Vite+ formatting, lint, and configured checks.
- `pnpm guard` runs the semguard boundary rules in `.semguard/rules`, then `scripts/check-policy.ts` for workflow and dependency rules. Change a rule and its entry in `docs/guardrails.md` together. A rule message reads `<what>. <why>. Fix: <step>`.
- `pnpm vendor:effect` clones the Effect source into `.repos/effect`. `.agents/setup` runs it.
- `pnpm typecheck`, `pnpm test`, and `pnpm build` run through Turbo.
- `pnpm test:stack` deploys `alchemy.run.ts` to local workerd and calls the API through the website origin. It needs no Cloudflare credentials.
- `pnpm plan` previews the `prod` stack diff without applying it.
- `pnpm rename <name>` replaces the template's package scope and stack name.
- `.agents/setup` prepares a fresh orb: Node 26, pnpm 12, `.env`, and dependencies.
- `.agents/resume` repairs the hooks and `.env` after an orb wakes. It does not install dependencies.
- `pnpm deploy` changes Cloudflare infrastructure. Do not run it without explicit approval. The manual `Deploy` workflow does the same thing.
- Read configuration in `alchemy.run.ts` through Effect `Config`, not `process.env`.
- `docs/removing.md` lists every place Sentry and the rate limit touch. Update it when either one moves.

See `docs/architecture.md` and `docs/tooling.md` before changing workspace boundaries or tool ownership. `docs/guardrails.md` lists the rules this repository enforces and the check behind each one. `docs/recipes.md` shows the D1 and binding path, `docs/deploy.md` covers deployment, and `docs/production.md` covers the launch baseline.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
