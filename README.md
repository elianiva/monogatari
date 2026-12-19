# Monogatari

A strict full-stack starter for Cloudflare Workers, built with Alchemy and
Effect. Cloudflare runs the code and Alchemy owns the infrastructure. Effect 4
owns the server and the shared contract, and Effect UI (`effect/ui`, which
ships inside `effect`) renders the browser app. Panda CSS styles it.

The website and the API are separate apps. Alchemy composes them into one
deployment, with a service binding routing same-origin API requests to the
backend. Durable state lives in Alchemy Domain models, each in its own private
Worker that the API reaches through another service binding.

The starter also includes:

- An Effect RPC client that Effect UI components read through Effect UI Query.
- Sentry errors, traces, and profiles in the browser, and errors and traces in
  both Workers. Without a DSN the SDK stays off.
- A per-IP rate limit at the website Worker that fails open.
- An example Alchemy Domain model, a counter, hosted on Durable Objects and
  reached from the API through a port.
- A D1 store recipe, a platform adapter seam, and a manual deploy workflow.

## Apps and packages

- `apps/web` — Effect UI application, website Worker, and static assets.
- `apps/backend` — Effect RPC handlers, the API Worker entry, and the platform adapters.
- `packages/rpc` — the wire contract: RPC groups, schemas, declared errors, and the API path prefix.
- `packages/counter` — the example Domain model: aggregate, command, view, its `CountersApi`, and its stories.
- `apps/counter` — the Counter Worker, which hosts the model on Durable Objects.

## Get started

Requirements: Node.js 26 or newer and pnpm 12.

```sh
pnpm install
pnpm dev
```

The Alchemy stack creates the website, API, and Counter Workers.

## Make it yours

Run the rename script once, before the first feature:

```sh
pnpm rename my-app
pnpm install
```

It updates the package scope, the Alchemy stack name, page titles, the favicon
label, the test URL, and the README heading. It skips `pnpm-lock.yaml`; the
install refreshes it.

## Environment

Copy `.env.example` to `.env`. Sentry is optional: without a DSN the browser and
both Workers keep the SDK off. The source-map upload also needs
`SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, and `SENTRY_PROJECT`.

The rate limit is declared in `alchemy.run.ts`. Change its `namespaceId` to a
value that is unique in your Cloudflare account.

## Orbs

The repository ships two executable scripts for Amp orbs. `.agents/setup`
installs the pinned Node.js and pnpm versions if they are missing, copies
`.env.example` to `.env` without overwriting an existing file, installs the
workspace dependencies, and clones the Effect source into `.repos/effect` as a
read-only reference (`pnpm vendor:effect`). `.agents/resume` repairs the Git
hooks and a missing `.env` after an orb wakes. It does not reinstall
dependencies. `amp orb services ensure` starts `pnpm dev` and prints the website
portal URL.

## Verify a change

```sh
pnpm check
pnpm guard
pnpm typecheck
pnpm test
pnpm build
pnpm test:stack
```

`pnpm check` formats and lints through Vite+. `pnpm guard` runs the boundary rules and the workflow and dependency policy. `pnpm test:stack` deploys the stack to local workerd and needs no Cloudflare account. The other scripts run through Turbo. Pre-commit runs `pnpm check`, and pre-push runs the typecheck and the tests.

## Deploy

`pnpm deploy` deploys the default stack to Cloudflare with the `prod` stage. Read
[Deploy](docs/deploy.md) for the token, state store, custom domain, and the manual
CI workflow.

The API Worker has no `workers.dev` URL. The website reaches it through its service binding, so the RPC endpoint has one public origin. Remove `workersDev: false` in `alchemy.run.ts` when the API needs its own URL or custom domain.

## Design notes

- Read [Architecture](docs/architecture.md) for app, backend, and RPC boundaries.
- Read [Tooling](docs/tooling.md) for Vite+, Turbo, `tsrs`, and Oxfmt/Oxlint responsibilities.
- Read [Guardrails](docs/guardrails.md) for the rules and the checks that enforce them.
- Read [Adding a feature](docs/extending.md) for the path from contract to handler to UI.
- Read [Recipes](docs/recipes.md) for a D1-backed store and a new binding.
- Read [Production](docs/production.md) for headers, rate limits, error reporting, and launch checks.
- Read [Deploy](docs/deploy.md) for the first deploy and the manual CI workflow.
- Read [Removing a part](docs/removing.md) to drop Sentry, the rate limit, or the example model.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
