import { isRegionId, type Movie, type RegionId, type SearchResult } from '../shared/types'
import { movieSignature } from '../engine/semantic'
import { isPerformanceRecording } from '../engine/performances'
import { ENGLISH_MIN_VOTES } from '../engine/votes'
import { day, markMovieMissing, sql, tt } from '../server/common'

const API = 'https://api.themoviedb.org/3'
const MAX_BYTES = 1024 * 1024
type Data = Record<string, unknown>
const isRecord = (x: unknown): x is Data => typeof x === 'object' && x !== null && !Array.isArray(x)
const object = (x: unknown): Data => (isRecord(x) ? x : {})
export const validTmdbId = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x > 0 && x <= 2147483647
const validId = validTmdbId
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

function parseReleaseDates(raw: unknown) {
  const groups = object(raw).results
  if (!Array.isArray(groups)) return null
  let home = ''
  let theatrical = ''
  let premiere = false
  for (const group of records(groups)) {
    for (const entry of records(group.release_dates)) {
      const type = typeof entry.type === 'number' ? entry.type : 0
      const date = text(entry.release_date, 25).slice(0, 10)
      if (!validRelease(date)) continue
      if (type === 1) premiere = true
      else if (type === 2 || type === 3) {
        if (!theatrical || date < theatrical) theatrical = date
      } else if (type === 4 || type === 5 || type === 6) {
        if (!home || date < home) home = date
      }
    }
  }
  return {
    homeRelease: home,
    theatricalRelease: theatrical || undefined,
    premiereOnly: premiere && !home && !theatrical ? true : undefined,
  }
}

export async function details(env: Env, tmdb: number, writes?: D1PreparedStatement[]): Promise<Movie | null> {
  if (!validId(tmdb)) return null
  const data = await get(env, `/movie/${tmdb}?append_to_response=credits,keywords,release_dates`)
  // Only a 404 from the movie endpoint confirms removal. Keep ambiguous
  // matches and incomplete responses separate. Refreshes commit atomically.
  if (data === null) {
    const missing = markMovieMissing(env, tmdb)
    if (writes) writes.push(missing)
    else await missing.run()
    return null
  }
  if (data.id !== tmdb || typeof data.imdb_id !== 'string' || !tt.test(data.imdb_id)) return null
  const credits = object(data.credits)
  const directors = records(credits.crew)
    .filter((x) => x.job === 'Director')
    .slice(0, 8)
  const poster = text(data.poster_path, 160)
  const release = text(data.release_date, 12)
  const status = text(data.status, 40)
  const releaseInfo = parseReleaseDates(data.release_dates)
  const language = text(data.original_language)
  const countries = records(data.production_countries)
    .map((c) => text(c.iso_3166_1))
    .filter((c) => /^[A-Z]{2}$/.test(c))
  const name = text(data.title, 200) || text(data.original_title, 200)
  if (!name) return null
  const keywords = names(object(data.keywords).keywords, 100)
  const movie: Movie = {
    overview: text(data.overview, 1450),
    id: data.imdb_id,
    tmdb,
    name,
    poster:
      !data.adult && /^\/[a-zA-Z0-9_-]+\.(?:jpe?g|png|webp)$/.test(poster)
        ? `https://image.tmdb.org/t/p/w500${poster}`
        : '',
    release: validRelease(release) ? release : '',
    genres: names(data.genres, 12),
    keywords: keywords.slice(0, 12),
    directors: names(directors, 8),
    directorIds: [...new Set(directors.map((d) => d.id).filter(validId))],
    cast: names(credits.cast, 6),
    language: /^[a-z]{2}$/.test(language) ? language : '',
    countries: countries.slice(0, 8),
    origins: Array.isArray(data.origin_country)
      ? data.origin_country.filter((c) => typeof c === 'string' && /^[A-Z]{2}$/.test(c)).slice(0, 8)
      : [],
    runtime: numeric(data.runtime),
    popularity: numeric(data.popularity),
    votes: numeric(data.vote_count),
    voteAverage: numeric(data.vote_average),
    collection: text(object(data.belongs_to_collection).name) || undefined,
    ...(status ? { status } : {}),
    ...(releaseInfo ? releaseInfo : {}),
  }
  // Capture recording evidence outside the twelve scoring keywords, without changing
  // the metadata used for taste matching or discarding a user's explicit rating.
  if (data.video === true || isPerformanceRecording({ ...movie, keywords })) movie.performanceRecording = true
  movie.semanticKey = await movieSignature(movie)
  return movie
}

export async function find(env: Env, id: string, writes?: D1PreparedStatement[]): Promise<Movie | null> {
  if (!tt.test(id)) return null
  const data = await get(env, `/find/${id}?external_source=imdb_id`)
  if (!data) return null
  if (!Array.isArray(data.movie_results)) throw new Error('Missing movie search results.')
  const results = records(data.movie_results)
  if (results.length !== 1 || !validId(results[0].id)) return null
  const movie = await details(env, results[0].id, writes)
  return movie?.id === id ? movie : null
}

function validRelease(value: string) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  )
}

export function popularPaths(dayNumber: number) {
  const popular = (page: number) => `/movie/popular?page=${page}`
  const classics = (page: number) =>
    `/discover/movie?sort_by=vote_count.desc&include_adult=false&include_video=false&vote_count.gte=1000&page=${page}`
  // Keep the top charts available and rotate deeper pages within the same ten-page budget.
  const offset = dayNumber % 4
  return [
    '/trending/movie/day',
    '/trending/movie/week',
    popular(1),
    classics(1 + offset),
    popular(2),
    popular(4 + offset),
    classics(5 + offset),
    popular(3),
    popular(8 + offset),
    classics(9 + offset),
  ]
}

export async function popularPage(env: Env, path: string, today: string): Promise<SearchResult[]> {
  const data = await get(env, path)
  if (!data) return []
  if (!Array.isArray(data.results)) throw new Error('Missing TMDB popular results.')
  const minVotes = path.startsWith('/movie/popular') ? 150 : 0
  const seen = new Set<number>()
  const matches: SearchResult[] = []
  for (const item of records(data.results)) {
    if (item.adult || item.video || !validId(item.id) || seen.has(item.id)) continue
    if (minVotes && numeric(item.vote_count) < minVotes) continue
    const name = text(item.title, 200) || text(item.original_title, 200)
    if (!name) continue
    const poster = text(item.poster_path, 160)
    if (!/^\/[a-zA-Z0-9_-]+\.(?:jpe?g|png|webp)$/.test(poster)) continue
    const release = text(item.release_date, 12)
    if (!validRelease(release) || release > today) continue
    seen.add(item.id)
    const language = text(item.original_language)
    matches.push({
      tmdb: item.id,
      name,
      poster: `https://image.tmdb.org/t/p/w185${poster}`,
      release,
      language: /^[a-z]{2}$/.test(language) ? language : '',
      overview: text(item.overview, 220),
    })
  }
  return matches
}

// Keep the interactive search permissive, but never pick the highest-ranked
// fuzzy result for a bulk import. Original titles matter for non-English films.
export async function exactMovieIds(env: Env, title: string, year: number) {
  const params = new URLSearchParams({
    query: title,
    primary_release_year: String(year),
    include_adult: 'false',
    page: '1',
  })
  const data = await get(env, `/search/movie?${params}`)
  if (!data) return []
  if (!Array.isArray(data.results)) throw new Error('Missing TMDB search results.')
  // A partial page cannot establish uniqueness.
  if (Number(data.total_pages) > 1 || Number(data.total_results) > data.results.length) return []
  const normalize = (s: string) =>
    s.normalize('NFC').trim().toLowerCase().replaceAll('’', "'").replace(/\s+/g, ' ')
  const key = normalize(title)
  const ids = new Set<number>()
  for (const entry of records(data.results)) {
    if (entry.adult || entry.video || !validId(entry.id)) continue
    const release = text(entry.release_date, 12)
    if (!validRelease(release) || Number(release.slice(0, 4)) !== year) continue
    if ([entry.title, entry.original_title].some((s) => typeof s === 'string' && normalize(s) === key))
      ids.add(entry.id)
  }
  // Bound detail requests. Very common titles can still be selected by hand.
  return ids.size <= 3 ? [...ids] : []
}

export async function searchMovies(env: Env, query: string): Promise<SearchResult[]> {
  const trimmed = query.trim().slice(0, 100)
  if (trimmed.length < 2) return []
  const params = new URLSearchParams({ query: trimmed, include_adult: 'false', page: '1' })
  const data = await get(env, `/search/movie?${params}`)
  if (!data) return []
  if (!Array.isArray(data.results)) throw new Error('Missing TMDB search results.')
  const seen = new Set<number>()
  const matches: SearchResult[] = []
  for (const item of records(data.results)) {
    if (item.adult || item.video || !validId(item.id) || seen.has(item.id)) continue
    const name = text(item.title, 200) || text(item.original_title, 200)
    if (!name) continue
    seen.add(item.id)
    const poster = text(item.poster_path, 160)
    const release = text(item.release_date, 12)
    const language = text(item.original_language)
    matches.push({
      tmdb: item.id,
      name,
      poster: /^\/[a-zA-Z0-9_-]+\.(?:jpe?g|png|webp)$/.test(poster)
        ? `https://image.tmdb.org/t/p/w185${poster}`
        : '',
      release: validRelease(release) ? release : '',
      language: /^[a-z]{2}$/.test(language) ? language : '',
      overview: text(item.overview, 220),
    })
    if (matches.length >= 10) break
  }
  return matches
}

const iso = (time: number) => new Date(time).toISOString().slice(0, 10)
const baseLimit = 340
const languageLimit = 200
export const COUNTRY_LIMIT = 300

// Count separate films rather than credit entries. Duplicate credits and
// repeated exemplars cannot turn a one-off director into a recurring favorite.
function creators(favorites: Movie[], minimum: number) {
  const films = new Map<number, Set<number>>()
  for (const movie of favorites) {
    if (!validId(movie.tmdb)) continue
    for (const id of movie.directorIds ?? []) {
      if (!validId(id)) continue
      const directed = films.get(id) ?? new Set<number>()
      directed.add(movie.tmdb)
      films.set(id, directed)
    }
  }
  return [...films]
    .filter(([, movies]) => movies.size >= minimum)
    .sort((a, b) => b[1].size - a[1].size || a[0] - b[0])
    .slice(0, 3)
    .map(([id]) => id)
}

function popularRegion(area: RegionId) {
  const filter = area.startsWith('lang-') ? 'with_original_language' : 'with_origin_country'
  return `/discover/movie?${filter}=${area.split('-')[1]}&sort_by=popularity.desc`
}

// Up to four regions plus recent releases and one related-title query.
function pagedQueries(regions: RegionId[], favorites: Movie[], now: number, expand = false) {
  if (regions.length > 4 || !regions.every(isRegionId)) throw new Error('Expected valid regional catalogs.')
  const paths = [
    `/discover/movie?sort_by=popularity.desc&primary_release_date.gte=${iso(now - 180 * day)}&primary_release_date.lte=${iso(now)}`,
    ...regions.map(popularRegion),
  ]
  if (expand) {
    for (const [i, path] of paths.entries()) paths[i] = `${path}&page=2`
  }
  // Spend the two related-title requests on distinct tastes when possible.
  // Stable within a UTC cache day, including across retries.
  const [first, ...alternatives] = [...new Set(favorites.map((m) => m.tmdb).filter(validId))]
  if (first) {
    const second = alternatives.length ? alternatives[Math.floor(now / day) % alternatives.length] : undefined
    const id = expand && second ? second : first
    paths.push(`/movie/${id}/recommendations${expand && !second ? '?page=2' : ''}`)
  }
  return paths
}

type DiscoveryPage = { ids: number[]; last?: boolean; languages?: Record<number, string> }

function discoveryPage(path: string, response: Data | null, today: string): DiscoveryPage {
  // A deleted title or missing second page must not discard the other lists.
  if (!response) return { ids: [], last: true }
  const credits = path.startsWith('/person/')
  const data = credits ? response.crew : response.results
  if (!Array.isArray(data)) throw new Error('Missing TMDB discovery results.')
  const language = new URLSearchParams(path.split('?')[1]).get('with_original_language')
  const entries = records(credits ? data : data.slice(0, 20)).filter((movie) => {
    if (movie.adult || movie.video || movie.poster_path === null || !validId(movie.id)) return false
    if (credits && movie.job !== 'Director') return false
    if (language && movie.original_language !== undefined && movie.original_language !== language)
      return false
    // Some endpoints omit dates. Full details remain mandatory before ranking.
    return (
      movie.release_date === undefined ||
      (typeof movie.release_date === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(movie.release_date) &&
        movie.release_date <= today)
    )
  })
  // Credits can contain a long, unordered filmography and unrelated crew jobs.
  if (credits)
    entries.sort((a, b) => numeric(b.vote_count) - numeric(a.vote_count) || numeric(a.id) - numeric(b.id))
  const ids = [...new Set(entries.map((movie) => movie.id).filter(validId))].slice(0, credits ? 80 : 20)
  const last =
    !data.length ||
    (typeof response.total_pages === 'number' && numeric(response.page) >= response.total_pages)
  // A related page can be reused globally and in different languages.
  // Keep just the public language code needed to filter its movie IDs.
  const languages = path.includes('/recommendations')
    ? Object.fromEntries(entries.map((movie) => [movie.id, text(movie.original_language, 2)]))
    : undefined
  return { ids, last, languages }
}

// Public query pages survive retries and are shared across profiles. A new
// namespace keeps the language metadata separate from older ID-only lists.
async function pageReader(
  env: Env,
  paths: string[],
  now: number,
  stats: { fetched: number },
  max = Infinity,
) {
  const key = (path: string) => `discovery:2:${path}`
  const cached = await sql(
    env,
    'SELECT key,ids FROM pools WHERE key IN (SELECT value FROM json_each(?)) AND expires > ?',
    JSON.stringify(paths.map(key)),
    now,
  ).all<{ key: string; ids: string }>()
  const pages = new Map(cached.results.map((row) => [row.key, JSON.parse(row.ids) as DiscoveryPage]))
  return async (path: string) => {
    const hit = pages.get(key(path))
    if (hit) return hit
    if (stats.fetched >= max) return null
    stats.fetched++
    const page = discoveryPage(path, await get(env, path), iso(now))
    await sql(
      env,
      `INSERT INTO pools(key,ids,expires) VALUES(?,?,?) ON CONFLICT(key)
      DO UPDATE SET ids=excluded.ids,expires=excluded.expires WHERE pools.expires<=excluded.expires`,
      key(path),
      JSON.stringify(page),
      (Math.floor(now / day) + 1) * day,
    ).run()
    pages.set(key(path), page)
    return page
  }
}

async function collect(
  env: Env,
  paths: string[],
  existing: number[],
  limit: number,
  now: number,
  stats = { fetched: 0 },
) {
  const ids = new Set(existing.filter(validId).slice(0, limit))
  if (!paths.length || ids.size >= limit) return [...ids]
  const read = await pageReader(env, paths, now, stats)
  // Serialize calls so a 429 stops the batch. Round robin gives each
  // source room when the combined pool approaches the cap.
  const lists: number[][] = []
  for (const path of paths) lists.push((await read(path))?.ids ?? [])
  const depth = Math.max(...lists.map((list) => list.length))
  for (let i = 0; i < depth; i++) {
    for (const list of lists) {
      const id = list[i]
      if (validId(id)) ids.add(id)
      if (ids.size === limit) return [...ids]
    }
  }
  return [...ids]
}

export async function pool(
  env: Env,
  language: string | RegionId[],
  favorites: Movie[],
  stats?: { fetched: number },
): Promise<number[]> {
  const regions: RegionId[] = typeof language === 'string' ? [`lang-${language}`] : language
  const now = Date.now()
  const paths = [
    '/movie/popular',
    '/discover/movie?sort_by=vote_average.desc&vote_count.gte=150',
    ...pagedQueries(regions, favorites, now),
  ]
  const directors = creators(favorites, 1)
  if (directors.length) {
    const params = new URLSearchParams({ with_crew: directors.join('|'), sort_by: 'popularity.desc' })
    paths.push(`/discover/movie?${params}`)
  }
  const ids = await collect(env, paths, [], 180, now, stats)
  if (!ids.length) throw new Error('No movie candidates returned.')
  return ids
}

export async function expandPool(
  env: Env,
  regions: RegionId[],
  favorites: Movie[],
  existing: number[],
  stats?: { fetched: number },
) {
  const now = Date.now()
  const paths = pagedQueries(regions, favorites, now, true)
  return collect(env, paths, existing, baseLimit, now, stats)
}

export async function directorPool(
  env: Env,
  favorites: Movie[],
  existing: number[],
  stats?: { fetched: number },
) {
  const paths = creators(favorites, 2).map((id) => `/person/${id}/movie_credits`)
  // Leave room to filter out rated films, overlaps, and missing IMDb references.
  return collect(env, paths, existing, Math.min(baseLimit, existing.length + 60), Date.now(), stats)
}

function pair(first: string, second?: string) {
  return [first, second ?? `${first}${first.includes('?') ? '&' : '?'}page=2`]
}

// Reuse the base pool's first two popular pages, but keep membership specific
// to this country. Allow five extra pages for duplicate or filtered results.
export async function countryPool(env: Env, country: string, stats = { fetched: 0 }): Promise<number[] | null> {
  const area = `country-${country}` as const
  if (!isRegionId(area)) throw new Error('Expected a valid country.')
  const popular = popularRegion(area)
  const paths = [popular, ...Array.from({ length: 19 }, (_, i) => `${popular}&page=${i + 2}`)]
  const read = await pageReader(env, paths, Date.now(), stats, 6)
  const ids = new Set<number>()
  for (const path of paths) {
    const page = await read(path)
    if (!page) return null // Resume this country from cached pages on the next checkpoint.
    for (const id of page.ids) {
      ids.add(id)
      if (ids.size === COUNTRY_LIMIT) return [...ids]
    }
    if (page.last) break
  }
  return [...ids]
}

// Aim for two 20-title pages from each source. The first two are already
// cached by pool and expandPool. Missing interests and overlap are filled
// with deeper popular pages, bounded even on a repeating TMDB response.
export async function languagePool(
  env: Env,
  language: string,
  taste: { genres: number[]; seeds: number[] },
  stats = { fetched: 0 },
) {
  const area = `lang-${language}` as const
  if (!isRegionId(area)) throw new Error('Expected a valid language.')
  const now = Date.now()
  const popular = popularRegion(area)
  const minVotes = language === 'en' ? ENGLISH_MIN_VOTES : 20
  const rated = `/discover/movie?with_original_language=${language}&sort_by=vote_average.desc&vote_count.gte=${minVotes}`
  const recent = `${popular}&primary_release_date.gte=${iso(now - 180 * day)}&primary_release_date.lte=${iso(now)}`
  const genres = taste.genres.filter(validId).map((id) => `${popular}&with_genres=${id}`)
  const related = taste.seeds.filter(validId).map((id) => `/movie/${id}/recommendations`)
  const sources = [
    ...pair(popular),
    ...pair(rated),
    ...pair(recent),
    ...(genres.length ? pair(genres[0], genres[1]) : []),
    ...(related.length ? pair(related[0], related[1]) : []),
  ]
  const extra = Array.from({ length: 18 }, (_, i) => `${popular}&page=${i + 3}`)
  const read = await pageReader(env, [...sources, ...extra], now, stats, 6)
  const ids = new Set<number>()
  let exhausted = false
  for (const path of [...sources, ...extra]) {
    if (exhausted && extra.includes(path)) break
    const page = await read(path)
    // Checkpoint the same language and resume from the shared cache.
    if (!page) return null
    if (page.last && (path === popular || path.startsWith(`${popular}&page=`))) exhausted = true
    for (const id of page.ids) {
      if (page.languages && page.languages[id] !== language) continue
      ids.add(id)
      if (ids.size === languageLimit) return [...ids]
    }
  }
  return [...ids]
}
