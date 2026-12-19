import * as Cloudflare from '@alchemy.run/cloudflare'
import { sentryRollupPlugin } from '@sentry/rollup-plugin'
import * as Alchemy from 'alchemy'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { Database } from '@monogatari/room-server/Database'
import RoomWorker from '@monogatari/room-server/RoomWorker'
import { API_PREFIX } from '@monogatari/rpc'
import { compatibility, observability } from './workers.ts'

/**
 * Sentry settings, read through Effect `Config` from the shell or `.env`. Every
 * one is optional, and an empty value counts as unset, so a stage without a DSN
 * ships with Sentry off. A DSN that is not a URL fails the deploy.
 *
 * The browser inlines `VITE_SENTRY_DSN` at build time; the Workers get it as a
 * plain-text binding. `VITE_SENTRY_RELEASE` (the commit) is the release all three
 * report. The upload credentials only upload source maps from the build; they
 * are not Worker bindings.
 */
const SentryConfig = Config.all({
  dsn: Config.option(Config.URL('VITE_SENTRY_DSN')),
  release: Config.option(Config.NonEmptyString('VITE_SENTRY_RELEASE')),
  upload: Config.option(
    Config.all({
      authToken: Config.Redacted('SENTRY_AUTH_TOKEN'),
      org: Config.NonEmptyString('SENTRY_ORG'),
      project: Config.NonEmptyString('SENTRY_PROJECT'),
    }),
  ),
})

/** A non-empty secret, read as a redacted `Config` value so it never prints. */
const secret = (name: string) => Config.schema(Schema.Redacted(Schema.NonEmptyString), name)

/**
 * The API Worker's sign-in secrets: the admin password and the HMAC key that
 * signs the session cookie. On the `prod` stage a missing or empty value fails
 * the deploy. Every other stage, such as local dev and `pnpm test:stack`, falls
 * back to a development default.
 */
const accountsConfig = (stage: string) => {
  const required = stage === 'prod'
  const read = (name: string, fallback: string) =>
    required ? secret(name) : secret(name).pipe(Config.withDefault(Redacted.make(fallback)))
  return Config.all({
    adminPassword: read('ADMIN_PASSWORD', 'admin-pass'),
    sessionSecret: read('SESSION_SECRET', 'dev-session-secret'),
  })
}

/**
 * Per-IP limits at the website Worker, before a request reaches the API. A
 * single app rarely makes more than a handful of API calls a minute. Change the
 * namespace IDs to values that are unique in your Cloudflare account.
 */
const rateLimits = {
  RATE_LIMIT_API: Cloudflare.RateLimit('RateLimitApi', {
    namespaceId: 7401,
    simple: { limit: 60, period: 60 },
  }),
}

const state = Layer.unwrap(
  Effect.gen(function* () {
    const dev = yield* Alchemy.ALCHEMY_DEV.pipe(Effect.orDie)
    return dev ? Alchemy.localState() : Cloudflare.state()
  }),
)

export default Alchemy.Stack(
  'monogatari',
  { providers: Cloudflare.providers(), state },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage
    const sentry = yield* SentryConfig
    const accounts = yield* accountsConfig(stage)
    const sentryEnv = {
      ...Option.match(sentry.dsn, {
        onNone: () => ({}),
        onSome: (dsn) => ({ SENTRY_DSN: dsn.href }),
      }),
      ...Option.match(sentry.release, {
        onNone: () => ({}),
        onSome: (release) => ({ SENTRY_RELEASE: release }),
      }),
    }
    // Source maps for the API Worker. The website build uploads its own through
    // the Sentry plugin in `apps/web/vite.config.ts`.
    const apiPlugins = Option.match(sentry.upload, {
      onNone: () => [],
      onSome: (upload) => [
        sentryRollupPlugin({
          authToken: Redacted.value(upload.authToken),
          org: upload.org,
          project: upload.project,
          ...Option.match(sentry.release, {
            onNone: () => ({}),
            onSome: (name) => ({ release: { name } }),
          }),
        }),
      ],
    })

    // Students, settings, and notes. Destroying the prod stack keeps them; other
    // stages delete theirs.
    // The Room Worker binds the same database, so it is declared in apps/room;
    // this first declaration sets its removal policy.
    const database = yield* Database.pipe(Alchemy.RemovalPolicy.retain(stage === 'prod'))
    const room = yield* RoomWorker

    const ApiWorker = Cloudflare.Worker('Api', {
      main: './apps/backend/src/worker.ts',
      // A stable local URL for the service binding. The website takes 5173.
      dev: { port: 1337 },
      env: {
        DB: database,
        ROOM: room,
        ADMIN_PASSWORD: Redacted.value(accounts.adminPassword),
        SESSION_SECRET: Redacted.value(accounts.sessionSecret),
        ...sentryEnv,
      },
      build: { input: { plugins: apiPlugins } },
      compatibility,
      observability,
      // The website reaches the API through its service binding only. Remove
      // this when the API needs its own public URL or custom domain.
      workersDev: false,
    })
    const Website = Cloudflare.Website.Vite('Website', {
      rootDir: 'apps/web',
      main: 'src/worker.ts',
      dev: { port: 5173 },
      env: { API: ApiWorker, ...sentryEnv, ...rateLimits },
      assets: {
        notFoundHandling: 'single-page-application',
        runWorkerFirst: [`${API_PREFIX}/*`, '/assets/*'],
      },
      compatibility,
      observability,
    })

    yield* ApiWorker
    const website = yield* Website
    return { url: website.url }
  }),
)
