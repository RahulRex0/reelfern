import { isRegionId, type RegionId, type Movie } from '../shared/types'
import { day, sql, tt } from '../server/common'

const API = 'https://api.themoviedb.org/3'
const MAX_BYTES = 1024 * 1024
type Data = Record<string, unknown>
const isRecord = (x: unknown): x is Data => typeof x === 'object' && x !== null && !Array.isArray(x)
const object = (x: unknown): Data => (isRecord(x) ? x : {})
const validId = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x > 0 && x <= 2147483647
const numeric = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0)
const text = (x: unknown, max = 100) => (typeof x === 'string' ? x.trim().slice(0, max) : '')
const records = (x: unknown): Data[] => (Array.isArray(x) ? x.filter(isRecord) : [])
const names = (x: unknown, limit: number) =>
  records(x)
    .slice(0, limit)
    .map((item) => text(item.name))
    .filter(Boolean)

export class ProviderDelay extends Error {
  retryAfter: number
  constructor(retryAfter: string | null) {
    super('TMDB has requested a pause.')
    const duration =
      retryAfter && /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1000
        : Date.parse(retryAfter ?? '') - Date.now()
    this.retryAfter = Number.isSafeInteger(duration) && duration > 0 ? duration : 60_000
  }
}

async function readJson(response: Response): Promise<Data> {
  if (!response.body || Number(response.headers.get('Content-Length')) > MAX_BYTES) {
    await response.body?.cancel()
    throw new Error('Invalid TMDB response.')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let body = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > MAX_BYTES) {
      await reader.cancel()
      throw new Error('Oversized TMDB response.')
    }
    body += decoder.decode(value, { stream: true })
  }
  const result: unknown = JSON.parse(body + decoder.decode())
  if (!isRecord(result) || result.success === false) throw new Error('Invalid TMDB data.')
  return result
}

// Only module-owned paths reach this function. Never forward a credential on a redirect.
// The workflow owns retries, so one provider error cannot amplify into many calls.
async function get(env: Env, path: string): Promise<Data | null> {
  if (!env.TMDB_READ_TOKEN) throw new Error('TMDB credentials are not configured.')
  try {
    const response = await fetch(API + path, {
      headers: { Authorization: `Bearer ${env.TMDB_READ_TOKEN}`, Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(8_000),
    })
    if (response.ok) return await readJson(response)
    await response.body?.cancel()
    if (response.status === 404) return null
    const retry = response.headers.get('Retry-After')
    if (response.status === 429 || (response.status === 503 && retry)) throw new ProviderDelay(retry)
  } catch (error) {
    if (error instanceof ProviderDelay) throw error
  }
  // Body fragments and request URLs must not appear in workflow errors.
  throw new Error('TMDB lookup failed.')
}

export async function details(env: Env, tmdb: number): Promise<Movie | null> {
  if (!validId(tmdb)) return null
  const data = await get(env, `/movie/${tmdb}?append_to_response=credits,keywords`)
  if (!data || data.id !== tmdb || typeof data.imdb_id !== 'string' || !tt.test(data.imdb_id)) return null
  const credits = object(data.credits)
  const directors = records(credits.crew)
    .filter((x) => x.job === 'Director')
    .slice(0, 8)
  const poster = text(data.poster_path, 160)
  const release = text(data.release_date, 12)
  const language = text(data.original_language)
  const countries = records(data.production_countries)
    .map((c) => text(c.iso_3166_1))
    .filter((c) => /^[A-Z]{2}$/.test(c))
  const name = text(data.title, 200) || text(data.original_title, 200)
  if (!name) return null
  return {
    id: data.imdb_id,
    tmdb,
    name,
    poster:
      !data.adult && /^\/[a-zA-Z0-9_-]+\.(?:jpe?g|png|webp)$/.test(poster)
        ? `https://image.tmdb.org/t/p/w500${poster}`
        : '',
    release:
      /^\d{4}-\d{2}-\d{2}$/.test(release) &&
      Number.isFinite(Date.parse(release)) &&
      new Date(release).toISOString().slice(0, 10) === release
        ? release
        : '',
    genres: names(data.genres, 12),
    keywords: names(object(data.keywords).keywords, 12),
    directors: names(directors, 8),
    directorIds: directors.map((d) => d.id).filter(validId),
    cast: names(credits.cast, 6),
    language: /^[a-z]{2}$/.test(language) ? language : '',
    countries: countries.slice(0, 8),
    origins: Array.isArray(data.origin_country)
      ? data.origin_country.filter((c) => typeof c === 'string' && /^[A-Z]{2}$/.test(c)).slice(0, 8)
      : [],
    runtime: numeric(data.runtime),
    popularity: numeric(data.popularity),
    votes: numeric(data.vote_count),
    collection: text(object(data.belongs_to_collection).name) || undefined,
  }
}

export async function find(env: Env, id: string): Promise<Movie | null> {
  if (!tt.test(id)) return null
  const data = await get(env, `/find/${id}?external_source=imdb_id`)
  if (!data) return null
  if (!Array.isArray(data.movie_results)) throw new Error('Missing movie search results.')
  const results = records(data.movie_results)
  if (results.length !== 1 || !validId(results[0].id)) return null
  const movie = await details(env, results[0].id)
  return movie?.id === id ? movie : null
}

/** Up to nine public query results. No profile identifiers, ratings or credentials are cached. */
function queries(regions: RegionId[], favorites: Movie[], now: number) {
  const iso = (time: number) => new Date(time).toISOString().slice(0, 10)
  const list = [
    '/movie/popular',
    '/discover/movie?sort_by=vote_average.desc&vote_count.gte=150',
    `/discover/movie?sort_by=popularity.desc&primary_release_date.gte=${iso(now - 180 * day)}&primary_release_date.lte=${iso(now)}`,
    ...regions.map((area) => {
      const filter = area.startsWith('lang-') ? 'with_original_language' : 'with_origin_country'
      return `/discover/movie?${filter}=${area.split('-')[1]}&sort_by=popularity.desc`
    }),
  ]
  const favorite = favorites.find((m) => validId(m.tmdb))
  if (favorite) list.push(`/movie/${favorite.tmdb}/recommendations`)
  const counts = new Map<number, number>()
  for (const movie of favorites) {
    for (const id of new Set(movie.directorIds)) if (validId(id)) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const creators = [...counts]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, 3)
    .map(([id]) => id)
  if (creators.length) {
    const params = new URLSearchParams({ with_crew: creators.join('|'), sort_by: 'popularity.desc' })
    list.push(`/discover/movie?${params}`)
  }
  return list
}

export async function pool(env: Env, language: string | RegionId[], favorites: Movie[]): Promise<number[]> {
  const regions: RegionId[] = typeof language === 'string' ? [`lang-${language}`] : language
  if (regions.length > 4 || !regions.every(isRegionId)) throw new Error('Expected valid regional catalogs.')
  const now = Date.now()
  const paths = queries(regions, favorites, now)
  const cached = await sql(
    env,
    'SELECT key,ids FROM pools WHERE key IN (SELECT value FROM json_each(?)) AND expires > ?',
    JSON.stringify(paths),
    now,
  ).all<{ key: string; ids: string }>()
  const byPath = new Map(cached.results.map((row) => [row.key, JSON.parse(row.ids) as number[]]))
  // Serialize requests so a rate-limit response stops the rest of the batch.
  for (const path of paths) {
    if (byPath.has(path)) continue
    const response = await get(env, path)
    if (!response || !Array.isArray(response.results)) throw new Error('Missing TMDB discovery results.')
    const ids = records(response.results)
      .slice(0, 20)
      .filter((item) => !item.adult && !item.video)
      .map((item) => item.id)
      .filter(validId)
    byPath.set(path, ids)
    await sql(
      env,
      `INSERT INTO pools(key,ids,expires) VALUES(?,?,?) ON CONFLICT(key)
      DO UPDATE SET ids=excluded.ids,expires=excluded.expires`,
      path,
      JSON.stringify(ids),
      (Math.floor(now / day) + 1) * day,
    ).run()
  }
  // Round robin prevents the first few sources from monopolizing a small pool.
  const ids = new Set<number>()
  for (let i = 0; i < 20; i++) {
    for (const path of paths) {
      const id = byPath.get(path)?.[i]
      if (validId(id)) ids.add(id)
      if (ids.size === 60) return [...ids]
    }
  }
  if (!ids.size) throw new Error('No movie candidates returned.')
  return [...ids]
}
