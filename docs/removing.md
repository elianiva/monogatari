# Removing a part

Sentry, the rate limit, and the example Domain model are optional. Each section lists every place the part
touches. After you remove one, `pnpm check`, `pnpm guard`, `pnpm typecheck`,
`pnpm test`, and `pnpm test:stack` must still pass.

## Sentry

1. In `apps/web/src/entry.ts`, remove the `./platform/sentry.ts` import and the
   `startSentry()` call. Launch only the app and the RPC client:

   ```ts
   Layer.mergeAll(App, ApiRpc.layer).pipe(Layer.launch, Effect.runFork)
   ```

2. Delete `apps/web/src/platform/sentry.ts`.
3. In `apps/web/src/worker.ts`, remove the `@sentry/cloudflare` import, the
   `SENTRY_DSN` and `SENTRY_RELEASE` fields, and the `Sentry.withSentry` wrapper.
   Export the handler object itself:

   ```ts
   export default {
     async fetch(request: Request, env: Environment): Promise<Response> {
       // The body stays the same.
     },
   }
   ```

4. In `apps/backend/src/worker.ts`, replace the `Sentry.withSentry` export:

   ```ts
   export default { fetch: (request: Request) => handler.handler(request) }
   ```

5. In `apps/backend/src/handler.ts`, remove the Sentry imports, `declaredAnswer`,
   `SentryErrors`, `SentryLive`, the two `Env` fields, and
   `Layer.provide(SentryLive)`. Keep `Env` as an empty type, or delete it and its
   export from `worker.ts`.
6. In `alchemy.run.ts`, remove `SentryConfig`, `sentryEnv`, `apiPlugins`, the
   `@sentry/rollup-plugin` import, and the `env` and `build` entries that use them.
7. In `apps/web/vite.config.ts`, remove the Sentry plugin and the `sourcemap` setting.
8. In `apps/web/public/_headers`, remove the Sentry ingest host from `connect-src`.
9. Remove the packages:

   ```sh
   pnpm --filter @monogatari/web remove @sentry/browser @sentry/cloudflare @sentry/effect @sentry/vite-plugin
   pnpm --filter @monogatari/backend remove @sentry/cloudflare @sentry/effect
   pnpm remove -w @sentry/rollup-plugin
   ```

10. Remove the Sentry variables from `.env.example` and from the deploy step in
    `.github/workflows/deploy.yml`.
11. Remove the Sentry rows and sections from `AGENTS.md`,
    `docs/architecture.md`, `docs/guardrails.md`, and `docs/production.md`.

## Rate limit

1. In `alchemy.run.ts`, remove `rateLimits` and `...rateLimits` from the website
   `env`.
2. In `apps/web/src/worker.ts`, remove `RateLimitBinding`, the `RATE_LIMIT_API`
   field, `allowed`, `tooMany`, and the two lines in `fetch` that read the IP and
   check the limit.
3. In `apps/web/src/worker.test.ts`, remove the two rate-limit tests.
4. Remove the rate-limit rows and sections from `AGENTS.md`,
   `docs/architecture.md`, `docs/guardrails.md`, and `docs/production.md`.

## Example Domain model

Remove the counter once your first model replaces it, or to run without Domain.

1. Delete `packages/counter`, `apps/counter`, and
   `apps/backend/src/contexts/counter`, `apps/backend/src/platform/counters.ts`,
   and `apps/backend/src/platform/counters.test.ts`.
2. In `apps/backend/src/handler.ts`, remove `CounterHandlers`, the `Counters`
   and `ServiceBinding` imports, the `COUNTERS` field of `Env`, and the
   `counters` field of `HandlerInput`. Provide `system` alone.
3. In `apps/backend/src/worker.ts`, remove the `cloudflare:workers` import, the
   `declare global` block, and `countersOver`, and call `handlerFor({})`.
4. In `apps/backend/src/worker.test.ts`, remove `memoryCounters` and the counter
   test, and drop the `counters` field from each `handlerFor` call.
5. Delete `packages/rpc/src/counter.ts`, remove its exports from
   `packages/rpc/src/index.ts`, and serve `SystemRpc` alone:
   `export class Api extends SystemRpc {}`.
6. In `alchemy.run.ts`, remove `CounterWorker`, `counters`, `stage`, and
   `COUNTERS` from the API Worker's `env`. Remove `DomainCloudflare.providers()`
   when no model is left.
7. In `test/stack.test.ts`, remove the counter test, and remove
   `DomainCloudflare.providers()` when no model is left.
8. Remove the dependencies: `@monogatari/counter` from `apps/backend`, and
   `@monogatari/counter-server` and, with no model left, `@alchemy.run/domain` from
   the root. Run `pnpm install`.
9. Run `pnpm exec semguard baseline` to drop the accepted
   `https://counters.internal/` origin from `.semguard/baseline.json`.
10. Remove the counter rows and sections from `AGENTS.md`, `README.md`,
    `docs/architecture.md`, `docs/guardrails.md`, and `docs/production.md`.
