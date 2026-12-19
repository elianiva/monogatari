import * as Cloudflare from '@alchemy.run/cloudflare'

/** `to` relative to the directory `from`, both absolute POSIX paths. */
const relativeTo = (from: string, to: string): string => {
  const a = from.split('/').filter((p) => p !== '')
  const b = to.split('/').filter((p) => p !== '')
  let same = 0
  while (same < a.length && same < b.length && a[same] === b[same]) same++
  return ['.', ...a.slice(same).map(() => '..'), ...b.slice(same)].join('/')
}

/**
 * The migrations folder, relative to the directory the deploy runs in, so the
 * stack at the root and the Room test in `apps/room` both find it. Inside the
 * deployed Worker the path is never read.
 */
const migrations =
  typeof import.meta.url === 'string' && import.meta.url.startsWith('file:')
    ? relativeTo(
        process.cwd(),
        decodeURIComponent(new URL('../../../packages/store/migrations', import.meta.url).pathname),
      )
    : './packages/store/migrations'

/**
 * Students, settings, and notes. The API Worker binds it as `DB`; the Room
 * Worker's Table queries it for the admin's keys and the profile writes.
 * `alchemy.run.ts` declares it first and sets its removal policy.
 */
export const Database = Cloudflare.D1.Database('Database', { migrations })
