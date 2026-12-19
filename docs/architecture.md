# Architecture

## Runtime boundaries

`apps/web`, `apps/backend`, and each Domain server app such as `apps/counter` are separate deployable applications. The browser sends requests to the website origin. The website Worker forwards `/api/*` requests to the API Worker through an Alchemy-managed service binding. The API Worker reaches each Domain model's Worker through another service binding. Alchemy deploys every Worker in one stack.

```text
Browser / Effect UI
       │ same-origin /api/rpc
       ▼
Website Worker ── API binding ──► API Worker (Effect RPC, packages/rpc)
                                       │ context port, platform adapter
                                       ▼ COUNTERS binding, CountersApi.clientHttp
                                  Counter Worker (Domain Api, packages/counter)
                                       │
                                       ▼
                                  Durable Objects, one per aggregate instance and view key
```

The service bindings are a deployment concern. Business handlers must not depend on Cloudflare types or bindings. The root `alchemy.run.ts` owns the stack. The website and API Workers expose a plain `src/worker.ts` runtime entry module that does not import Alchemy. A Domain server app is the exception: its `*Worker.ts` is an Alchemy `Cloudflare.Worker` class, because Domain declares its Durable Object classes while that Worker builds.

## Durable state

State that outlives a request and has rules about allowed changes lives in an `@alchemy.run/domain` model. A model is commands, events, rejections, aggregates, and views. An aggregate decides each command against its state and records events; a view folds events into what clients may read.

Each model has two packages:

- `packages/counter` holds the model, one block per kind-suffixed file (`Counter.aggregate.ts`, `Increment.command.ts`, `CounterTotal.view.ts`), its `CountersApi.api.ts`, and its stories. It imports only `effect` and `@alchemy.run/domain`, so the same model runs in memory in a story and on Durable Objects in production.
- `apps/counter` hosts it. `CounterWorker.ts` provides `DomainCloudflare.layerDurableObjects()` to the model's layer and serves `CountersApi`. It has no `workers.dev` URL.

`CountersApi` is the model's only contract. The API Worker does not expose it to the browser. The counter context in `apps/backend/src/contexts/counter` defines a `Counters` port in RPC terms, `apps/backend/src/platform/counters.ts` implements it with `CountersApi.clientHttp` over the `COUNTERS` binding, and the RPC handlers call the port. A rejection becomes an `ApiError` with a fixed message. An outage is reported to Sentry, then answered with an `ApiError`.

`alchemy.run.ts` adds `DomainCloudflare.providers()` and keeps the Counter Worker's Durable Objects when the `prod` stack is destroyed. Other stages delete theirs.

## Request routing

`packages/rpc/src/paths.ts` owns `API_PREFIX` and `RPC_PATH`. `alchemy.run.ts` derives the website's `runWorkerFirst` rule from `API_PREFIX`, so the path that the contract declares and the path that the deployment routes cannot drift apart.

The website Worker therefore receives only requests under that prefix, and forwards them to the API Worker through the service binding. Every other path is served from the static assets, including the client-side fallback for unmatched routes.

The API Worker sets `workersDev: false`. The website origin is its only public surface, so a caller cannot skip the website Worker by addressing the API directly.

## Backend composition

`apps/backend/src/handler.ts` owns the RPC composition. `handlerFor` takes one
handler layer per context and returns a web handler. The default input is the
real set. A test passes a fake layer and never starts the Worker.

A context defines the store interface it needs. `apps/backend/src/platform`
implements it with D1, R2, a Durable Object, or another binding. `handler.ts`
supplies the implementation. `apps/backend/src/worker.ts` stays a thin runtime
entry that builds the handler from its bindings and exports `fetch`.

Three semguard rules in `.semguard/rules` enforce three directions: contexts do
not import host adapters, the browser does not import backend code, and the wire
contract does not import either app. `pnpm guard` runs them.

## Shared Worker settings

`workers.ts` holds the compatibility date and the Workers Observability settings. `alchemy.run.ts` and every Domain Worker class read them, so the Workers cannot drift apart.

## Rate limits

The website Worker applies a per-IP limit before it reaches the service binding. `RATE_LIMIT_API` is declared in `alchemy.run.ts` and bound to the `Website` env. The worker keys the bucket on `CF-Connecting-IP`, fails open when the binding is missing or throws, and answers a refused request with `429` and `Retry-After`. Change `namespaceId` to a value that is unique in your Cloudflare account.

## Telemetry

Sentry records errors, traces, and profiles. The browser starts it in `apps/web/src/platform/sentry.ts`; both Workers wrap their entries with `Sentry.withSentry`. The Workers need `AsyncLocalStorage`, which the compatibility date in `alchemy.run.ts` turns on. `apps/backend/src/handler.ts` provides the Effect error reporter, tracer, and logger, so a span from a context becomes a Sentry span. `ApiError` is a declared answer and stays out of the issue stream.

Cloudflare Workers Observability keeps logs only, sampled at 0.1. Traces are off so a request is traced once. Set `VITE_SENTRY_DSN` and `VITE_SENTRY_RELEASE` to turn Sentry on; without a DSN the browser and both Workers run with the SDK off. `SENTRY_AUTH_TOKEN` uploads hidden source maps from the build.

The browser sends trace headers to `/api/` only. The website Worker passes them through the service binding, so one trace covers the browser, both Workers, and the API handler.

## Code ownership

- `apps/web/src/app` owns the Effect UI application. Remote data belongs in Effect UI queries, which components declare and the runtime caches. `apps/web/src/platform` owns the RPC client and the browser Sentry setup.
- `apps/backend/src/contexts` is the home for server-side bounded contexts as product vocabulary is discovered. Do not pre-invent product domains in the scaffold.
- `apps/backend/src/platform` owns host adapters: D1 queries, Durable Objects, R2 reads, and the structural types they expose.
- `apps/backend/src/handler.ts` owns RPC composition and the Sentry Effect layers. `apps/backend/src/worker.ts` is the runtime entry that wraps the handler with Sentry.
- `packages/rpc` owns the public wire contract only: Effect RPC groups, request/response schemas, declared errors, and the API path prefix.

## Dependency direction

```text
apps/web ──────────────────► packages/rpc
apps/backend ──────────────► packages/rpc
apps/backend/src/platform ─► packages/counter
apps/counter ──────────────► packages/counter
```

The web app must not import backend implementation modules or a model. The RPC package must not import either app or a model. A backend context must not import `apps/backend/src/platform` or a model; it depends on its own store interface. A model imports only `effect` and `@alchemy.run/domain`. Share the wire contract, the store interface, and the model's Api, not internal models.

## Cloudflare scope

The initial stack provisions the website Worker, the API Worker, and the Counter Worker with the Durable Objects Domain declares for it. Add D1, R2, Access, or other Cloudflare services only when a product feature requires them. The example API returns a small static status response, and the counter shows the Domain path; neither is a product domain. [Recipes](recipes.md) shows the D1 path end to end.
