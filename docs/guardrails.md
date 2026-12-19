# Guardrails

These are the rules this template enforces, and how each one is checked. Change a
rule and its check in the same commit.

| Concern             | Rule                                                                                                                                                                                                                                             | Check                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Host isolation      | `apps/backend/src/contexts` must not import Alchemy, Cloudflare, Sentry, a Domain model, or `apps/backend/src/platform`, and must not name Cloudflare global types.                                                                              | `contexts-no-host-adapter` (semguard)                                                                                                 |
| Browser boundary    | Browser modules under `apps/web/src` must not import `apps/backend`, another app, a Domain model, or an Alchemy or Cloudflare adapter. The website Worker entry may import `@sentry/cloudflare`.                                                 | `browser-no-backend` (semguard)                                                                                                       |
| Wire contract       | Only `packages/rpc` declares RPC groups, schemas, declared errors, and path prefixes. It imports no app and no Domain model.                                                                                                                     | `rpc-no-app-imports` (semguard) and architecture                                                                                      |
| Unstable APIs       | Unstable Effect APIs are allowed only in the files named by a tsconfig override.                                                                                                                                                                 | `effect-tsgo tsrs --noEmit` during `pnpm typecheck`                                                                                   |
| Routing             | The API prefix has one definition.                                                                                                                                                                                                               | `packages/rpc/src/paths.ts`, imported by `alchemy.run.ts`                                                                             |
| API surface         | The API Worker has no public URL.                                                                                                                                                                                                                | `workersDev: false` in `alchemy.run.ts`                                                                                               |
| Telemetry           | Only the app edges import Sentry. A function that returns an Effect is `Effect.fn("Owner.operation")` or `Effect.fnUntraced`, so every operation can be a span. Cloudflare traces stay off, and `ApiError` stays out of the issue stream.        | `effectFnOpportunity` in `tsconfig.base.json`, `contexts-no-host-adapter` (semguard), and `apps/backend/src/handler.ts`               |
| Rate limits         | The website Worker limits each IP and fails open when the limiter is missing or down.                                                                                                                                                            | `apps/web/src/worker.test.ts`                                                                                                         |
| Dependencies        | Every version is exact. Effect has one version. `typescript` is not installed; `tsrs` and `effect-tsgo tsrs` are the only type checkers, and Vite+ is the only linter.                                                                           | `scripts/check-policy.ts` in `pnpm guard`                                                                                             |
| Effect code         | No `try/catch`, floating Effects, global `Error` in failures, `Effect.run*` inside an Effect, or global `fetch`, `console`, `Date`, and `Math.random` inside an Effect.                                                                          | `diagnosticSeverity` in the tsconfig plugin options, run by `pnpm typecheck`                                                          |
| Effect entry points | `Effect.run*` runs only in the browser entry, a Worker entry, `alchemy.run.ts`, or a script. Tests use `it.effect` or `it.layer` from `@effect/vitest`.                                                                                          | `effect-run-at-entry-points` (semguard)                                                                                               |
| Declared errors     | Contexts and `packages/rpc` fail with a declared error, never a bare `Error`.                                                                                                                                                                    | `contexts-no-bare-error` (semguard)                                                                                                   |
| Network access      | Contexts and components do not call global `fetch`.                                                                                                                                                                                              | `no-raw-fetch` (semguard)                                                                                                             |
| Effect UI           | `effect/ui` is imported only under `apps/web`. Components under `src/app` import no `effect/rpc` or `effect/http`; they read remote data through a Query.                                                                                        | `effect-ui-only-in-web` and `components-use-query` (semguard)                                                                         |
| Styling             | The web app imports no stylesheet except `styles.css`.                                                                                                                                                                                           | `web-css-only-panda` (semguard)                                                                                                       |
| Type escapes        | No `as` casts, `any`, non-null `!`, `console.*`, or hardcoded URLs in source. `.semguard/baseline.json` is empty; it accepts only a value no deployment can change.                                                                              | `typescript/*` rules (semguard)                                                                                                       |
| Deploy              | Deployment changes Cloudflare infrastructure. The deploy workflow is manual, `pnpm plan` previews it, and `pnpm deploy` is not part of routine verification.                                                                                     | Review of `.github/workflows/deploy.yml` and `AGENTS.md`                                                                              |
| CI workflows        | Top-level `permissions` is exactly `contents: read`. No secret sits in a workflow or job `env`; it goes on the step that uses it. Every `uses:` pins a commit SHA.                                                                               | `scripts/check-policy.ts` in `pnpm guard`                                                                                             |
| Configuration       | `alchemy.run.ts` reads settings through Effect `Config`, so a malformed value fails the deploy.                                                                                                                                                  | `processEnvInEffect` and review                                                                                                       |
| Real runtime        | The stack deploys to local workerd. The API answers through the website origin, and a counter call reaches the Counters model through the API Worker and the `COUNTERS` binding. Each Domain Worker also boots alone in its own runtime test.    | `test/stack.test.ts` in `pnpm test:stack`, `apps/counter/test/CounterWorker.runtime.test.ts` in `pnpm test`                           |
| Durable state       | A Domain model package imports only `effect`, `@alchemy.run/domain`, and other model packages, never a host adapter such as `@alchemy.run/domain/Cloudflare`. Its `Domain.Api` is its only contract.                                             | `model-imports-only-domain` (semguard)                                                                                                |
| Domain Workers      | Each model runs in its own Worker with no `workers.dev` URL. The API Worker reaches it through a service binding and a port, and a model outage is reported before it becomes an `ApiError`. Production Durable Objects survive a stack destroy. | `workersDev: false` in the Worker class, `apps/backend/src/platform/counters.test.ts`, and `RemovalPolicy.retain` in `alchemy.run.ts` |

## Unstable API allowances

`effect-tsgo tsrs` fails typecheck when code calls an Effect API marked
`@stability unstable`. A tsconfig override grants the exception per file. The
backend allows `effect/rpc`, `effect/http`, and `effect/ErrorReporter` in the
composition root, Worker entry, and Worker test:

```json
{
  "include": ["src/handler.ts", "src/worker.ts", "src/worker.test.ts"],
  "options": {
    "allowedUnstableApis": ["effect/rpc", "effect/http", "effect/ErrorReporter", "@effect/vitest"]
  }
}
```

Every test file allows `@effect/vitest`, which the language service marks
unstable. An override replaces the allowance list of an earlier one, so a later
override repeats `@effect/vitest`.

`effect-tsgo tsrs` also fails on an API marked `@stability experimental`, which
`allowedExperimentalApis` grants in the same way.

`apps/web` allows `effect/ui` in all of `src/` through both lists, because every
`effect/ui` module is unstable and some of its exports are experimental. It
allows `effect/reactivity/AsyncResult` in `src/app/**/*.ts` only, where
components match and read query results with it; tests, `src/platform`, and the
entries do not get it. It allows `effect/rpc` and `effect/http` in
`src/platform/**/*.ts` only, where its RPC client lives.

Add an allowance only when the unstable call is the point of the file, and keep
the pattern narrow. Backend contexts have no allowance, so unstable Effect
APIs cannot reach them by accident.

`pnpm install` runs `prepare`, which installs the Git hooks. Effect diagnostics run in `pnpm typecheck`, after `tsrs`; they are not patched into Oxlint, so `vp lint` and `vp check` stay on Vite+'s tsrs backend.

## Review checklist

Before you call a change done:

- Does the change extend the wire contract instead of starting a second one?
- Does every handler stay free of bindings and platform types?
- Does new durable state live in a Domain model, reached through a port instead of a second hand-written contract?
- Does each new Domain rule have a story, and each new Domain Worker a runtime test?
- Does a context depend on its own store interface instead of importing a platform adapter?
- Does a context stay free of Sentry, D1, and Worker types?
- Does the browser import only `packages/rpc`, never `apps/backend`?
- Does the rate limiter fail open when its binding is missing or throws?
- Does each new endpoint have a test that crosses the RPC path?
- Did you edit an allowlist, and is the new entry as narrow as the code needs?
- Do failures use `ApiError` with `Effect.fail` instead of a thrown value?
- Does each new function that returns an Effect use `Effect.fn` or `Effect.fnUntraced`?
- Does each new Effect test use `it.effect` or `it.layer`?
- Do `pnpm check`, `pnpm guard`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `pnpm test:stack` pass?
