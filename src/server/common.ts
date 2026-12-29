import type { Movie, Preferences } from '../shared/types'
import { rowOptions, isRegionId, languageCodes } from '../shared/types'
declare global {
  interface Env {
    TMDB_READ_TOKEN?: string
    FIXTURES?: string
  }
}
// Aligned to Cloudflare Workers Paid ($5/mo) included monthly allowances spread across 30 days
// (500k Workflows steps/mo ≈ 16.6k/day, 50M D1 rows written/mo ≈ 1.67M/day) to avoid overage charges.
export const mutationBudget = 1_500_000
export const stepBudget = 14_500
export const signupBudget = 2_500
export const importBudget = 10_000
export const day = 86400000
export const tt = /^tt\d{7,10}$/
export const local = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
export const fixture = (env: Env) => env.FIXTURES === 'local'
export type Profile = {
  semantic?: number
  nuvio?: number
  stremio?: number
  trakt_history?: number
  has_contrib?: number
  has_library?: number
  id: string
  token: string | null
  link_token?: string | null
  preferences: string
  active: string | null
  revision: number
  mode: string
  favorite: string | null
  next_due: number
  last_update: number | null
  installed_day?: number | null
  last_row_day?: number | null
  error: string | null
  retry_at: number | null
  fixture: number
  feature_version: number
}
export type Job = {
  id: string
  profile: string
  revision: number
  phase: string
  cursor: string
  taste?: string|null
  candidates: string
  owner: string
  steps: number
  attempt: number
  lease: number
}
export function sql(env: Env, statement: string, ...params: unknown[]) {
  return env.DB.prepare(statement).bind(...params)
}
export function random() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}
export async function digest(value: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(hash), (x) => x.toString(16).padStart(2, '0')).join('')
}
export class ApiError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message)
  }
}
export function check(ok: unknown, msg = 'Invalid input.', status = 400): asserts ok {
  if (!ok) throw new ApiError(msg, status)
}
export function preferences(v: Record<string, unknown>): Preferences {
  const { rows, language, exploration, exposeFavorite, regions } = v
  check(
    language === undefined || (typeof language === 'string' && languageCodes.includes(language)),
    'Select a valid language.',
  )
  check(
    regions === undefined ||
      (Array.isArray(regions) &&
        regions.length <= 4 &&
        new Set(regions).size === regions.length &&
        regions.every(isRegionId)),
    'Choose up to four unique language or country catalogs.',
  )
  const options = rowOptions({ language, regions, exploration: 0, exposeFavorite: false, rows: [] })
  check(
    Array.isArray(rows) &&
      rows.length > 0 &&
      rows.length <= options.length &&
      new Set(rows).size === rows.length &&
      rows.every((x) => options.includes(x)),
    'Select a valid catalog order.',
  )
  check(
    typeof exploration === 'number' &&
      Number.isInteger(exploration) &&
      exploration >= 0 &&
      exploration <= 100 &&
      typeof exposeFavorite === 'boolean',
  )
  return { rows, language, exploration, exposeFavorite, regions }
}
export async function spend(env: Env, key: string, limit: number, period: number, cost = 1) {
  if (cost > limit) return false
  const bucket = Math.floor(Date.now() / period)
  const res = await sql(
    env,
    `INSERT INTO counters VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET amount=amount+excluded.amount
 WHERE amount+excluded.amount<=? RETURNING amount`,
    `${key}:${bucket}`,
    cost,
    (bucket + 1) * period,
    limit,
  ).first()
  return !!res
}
export const synced = 'EXISTS(SELECT 1 FROM history_watches w WHERE w.profile=l.profile AND w.id=l.id)'
export const visible = `(l.score IS NOT NULL OR l.watched=1 OR l.hidden=1 OR ${synced})`
export const excluded = (id: string) =>
  `NOT EXISTS(SELECT 1 FROM library l WHERE l.profile=? AND l.id=${id} AND ${visible})`

// Keep historical metadata for ratings and watch history. A successful
// storeMovie replaces the entire JSON document, clearing the missing flag.
export function markMovieMissing(env: Env, tmdb: number) {
  const now = Date.now()
  return sql(
    env,
    `UPDATE movies SET data=json_set(data,'$.tmdbMissing',1),expires=?
     WHERE tmdb=? AND data IS NOT NULL AND ((data->>'tmdbMissing') IS NOT 1 OR expires<=?)`,
    now + day,
    tmdb,
    now,
  )
}

export function storeMovie(env: Env, m: Movie | null, id: string, tmdb: number | null) {
  return sql(
    env,
    `INSERT INTO movies VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET
 tmdb=coalesce(excluded.tmdb,movies.tmdb),
 data=coalesce(excluded.data,CASE WHEN movies.data IS NOT NULL AND json_type(movies.data,'$.overview') IS NULL THEN json_set(movies.data,'$.overview','') ELSE movies.data END),
 expires=excluded.expires
 ON CONFLICT(tmdb) DO UPDATE SET
 data=CASE WHEN movies.data IS NOT NULL AND json_type(movies.data,'$.overview') IS NULL THEN json_set(movies.data,'$.overview','') ELSE movies.data END,
 expires=excluded.expires`,
    id,
    tmdb,
    m ? JSON.stringify(m) : null,
    Date.now() + (m ? 7 : 1) * day,
  )
}

export async function tmdbPausedUntil(env: Env) {
  const until = await sql(env, "SELECT expires FROM counters WHERE key='tmdb-pause'").first<number>('expires')
  return until && until > Date.now() ? until : 0
}

export function pauseTmdb(env: Env, retryAfter: number) {
  return sql(
    env,
    `INSERT INTO counters VALUES('tmdb-pause',0,?) ON CONFLICT(key)
     DO UPDATE SET expires=max(expires,excluded.expires)`,
    Date.now() + retryAfter,
  ).run()
}
