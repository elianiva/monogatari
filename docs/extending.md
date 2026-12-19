# Adding a feature

The starter ships one endpoint so the wiring is visible, not as a product
domain. Use that endpoint as the shape for your own.

## Where each change goes

| Concern                  | Location                              |
| ------------------------ | ------------------------------------- |
| Wire contract and errors | `packages/rpc/src`                    |
| Server-side behavior     | `apps/backend/src/contexts/<context>` |
| Store and host adapters  | `apps/backend/src/platform`           |
| Handler composition      | `apps/backend/src/handler.ts`         |
| Browser state and UI     | `apps/web/src/app`                    |
| Browser details          | `apps/web/src/entry.ts`               |
| Durable state            | `packages/<model>` and `apps/<model>` |
| Deployment and bindings  | `alchemy.run.ts`                      |

## Add an endpoint to the existing contract

1. Declare the request, response, and declared error in
   `packages/rpc/src/system.ts`. Every endpoint returns the shared `ApiError`:

   ```ts
   import { ApiError } from './errors.ts'

   export const SystemVersion = Schema.Struct({ version: Schema.String })

   export class SystemRpc extends RpcGroup.make(
     Rpc.make('systemStatusGet', { success: SystemStatus, error: ApiError }),
     Rpc.make('systemVersionGet', { success: SystemVersion, error: ApiError }),
   ) {}
   ```

2. Export the schema from `packages/rpc/src/index.ts` when the browser needs it.

3. Implement the handler in `apps/backend/src/contexts/system/handlers.ts`.
   `SystemRpc.of` is typed from the group, so a missing method fails typecheck:

   ```ts
   SystemRpc.of({
     systemStatusGet: () => Effect.succeed({ message: 'The API Worker is connected.' }),
     systemVersionGet: () => Effect.fail(new ApiError({ message: 'No version is configured.' })),
   })
   ```

4. Call it from the browser through `ApiRpc` in
   `apps/web/src/platform/rpc.ts`. `apps/web/src/entry.ts` already provides the
   client's layer:

   ```ts
   Layer.mergeAll(App, ApiRpc.layer, tracerLayer)
   ```

5. Keep remote data in an Effect UI query. A component declares it, the runtime
   fetches and caches it, and the view reads it as an `AsyncResult`. Read
   `node_modules/effect/ai-docs/src/90_ui/04_data/LLMS.md` for the pattern.

## Errors

`packages/rpc/src/errors.ts` owns `ApiError`, the only declared failure on the
wire. A handler returns it with `Effect.fail(new ApiError({ message }))`. Do not
throw, and do not invent a new error shape at the edge: a client cannot type what
the contract does not declare.

The client sees two sources of failure: the declared `ApiError` and the
transport-level `RpcClientError` from `effect/rpc`. Map the
transport error into `ApiError` in the client call, which leaves the view with one type:

```ts
Effect.mapError((error) =>
  error._tag === 'RpcClientError' ? new ApiError({ message: error.message }) : error,
)
```

Match on `_tag`, not `instanceof`. `_tag` survives serialization; the prototype
does not.

Sentry receives failures reported by the Effect runtime and the Worker edges.
`apps/backend/src/handler.ts` filters `ApiError` before it reaches the issue
stream, so a declared answer stays out. A context traces each operation with
`Effect.fn("Owner.operation")`, or `Effect.fnUntraced` where a span adds nothing.
A plain function that returns `Effect.gen` fails typecheck. A context does not
import Sentry.

## Add a bounded context

Give the context its own folder, its own RPC group, a store interface, and a
handler layer. Then compose them at the edge.

```ts
// packages/rpc/src/index.ts
export class Api extends SystemRpc.merge(NotesRpc) {}
```

```ts
// apps/backend/src/handler.ts
export type HandlerInput = Readonly<{
  system: typeof SystemHandlers
  notes: typeof NotesHandlers
}>

const defaults: HandlerInput = {
  system: SystemHandlers,
  notes: NotesHandlers,
}

export const handlerFor = (input: HandlerInput = defaults) =>
  HttpRouter.toWebHandler(
    RpcServer.layerHttp({ group: Api, path: RPC_PATH, protocol: 'http' }).pipe(
      Layer.provide(Layer.mergeAll(input.system, input.notes)),
      Layer.provideMerge(RpcSerialization.layerJson),
    ),
  )
```

`worker.ts` stays a thin entry that imports `handler`. A test calls
`handlerFor` with a fake layer or a fake store, so it never needs the Worker
runtime.

Do not add a context until a product feature needs it. Empty domains are harder
to remove than to add.

## Add a store

A context owns the interface it needs, never the D1 or Durable Object type. The
implementation lives in `apps/backend/src/platform`, and `handler.ts` wires it
into `handlerFor`. The [D1 recipe](recipes.md#add-a-d1-backed-store) walks
through the migration, the binding, the adapter, and the test.

## Add a Domain model

Use a Domain model when state outlives a request and has rules about which
changes are allowed: an account balance, an order, a membership. The counter in
`packages/counter` and `apps/counter` is the shape to copy. The
`alchemy-domain` skill in `node_modules/@alchemy.run/domain/skills` covers each
building block in depth.

1. Create `packages/<model>` with dependencies on `@alchemy.run/domain` and
   `effect` only. Put one block in each file, named for its kind:
   `Order.aggregate.ts`, `PlaceOrder.command.ts` with its events and the
   rejections only it returns, `OrderSummary.view.ts`, `Orders.model.ts`, and
   `OrdersApi.api.ts`. Group files in a folder per subdomain.
2. Keep `decide` pure: it returns events or a declared rejection. Keep `evolve`
   and `reply` total. An event carries the outcome, such as `total`, so `evolve`
   copies it instead of repeating a rule.
3. List in `Domain.Api` only the commands and views the API Worker calls.
4. Write a story for each rule in `test/<Model>.story.test.ts` with
   `Story.make(Model, {})` and `it.effect`. A story runs the real model in memory.
5. Create `apps/<model>` with a `<Model>Worker.ts` that provides
   `DomainCloudflare.layerDurableObjects()` to `Model.layer(Handlers)`, serves the
   Api, and sets `workersDev: false`. Copy its `vitest.config.ts` and the runtime
   test, which deploys the Worker alone to local workerd and calls it through
   `Api.clientHttp(url)`.
6. In `alchemy.run.ts`, yield the Worker with
   `Alchemy.RemovalPolicy.retain(stage === 'prod')` and add it to the API
   Worker's `env` as a service binding.
7. In `apps/backend`, define a port in the context in RPC terms, implement it in
   `src/platform` with `Api.clientHttp` over the binding, and pass it to
   `handlerFor` from `worker.ts`. Map each rejection to an `ApiError`, and
   report an outage with `ErrorReporter.report` before you map it.
8. Add the RPCs to `packages/rpc` and a call through the website origin to
   `test/stack.test.ts`.

The browser never imports the model. It keeps calling RPC, and the
`browser-no-backend` rule rejects a model import under `apps/web/src`.

## Verify the change

```sh
pnpm check
pnpm guard
pnpm typecheck
pnpm test
pnpm build
pnpm test:stack
```

`apps/backend/src/worker.test.ts` calls the API Worker through a real RPC client,
so it fails when the contract, the path, or the handlers stop agreeing. It also
drives a declared `ApiError` across the transport. `pnpm guard` runs the semguard
rules in `.semguard/rules`. They keep host imports out of contexts, keep backend
code out of the browser, and keep both apps out of the wire contract.

`pnpm typecheck` also rejects unstable Effect APIs outside their tsconfig
allowlist. If a new file needs one, add the narrowest matching entry to that
package's tsconfig, as [Guardrails](guardrails.md) describes.
