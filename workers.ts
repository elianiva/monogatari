/**
 * Settings every Worker in the stack shares. `alchemy.run.ts` and each Domain
 * server app's Worker class read them, so the Workers cannot drift apart.
 */

// The Sentry SDK in the API and website Workers needs AsyncLocalStorage. Since
// 2026-08-04, `nodejs_compat` is on by default, and workerd refuses the flag.
export const compatibility = { date: '2026-10-08' }

/**
 * Cloudflare Workers Observability, configured on the host resources only.
 * Sampling at 0.1 keeps one request in ten, enough for a starter and a launch
 * spike. Sentry owns traces, so Cloudflare's are off: they would record every
 * request a second time. Raise the log rate while you debug a specific request.
 */
export const observability = {
  enabled: true,
  headSamplingRate: 0.1,
  logs: { enabled: true, invocationLogs: true, headSamplingRate: 0.1, persist: true },
  traces: { enabled: false },
}
