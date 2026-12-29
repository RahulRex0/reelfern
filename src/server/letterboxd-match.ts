import { fixtureIdFromTmdb, fixtureMovie, searchFixtureMovies } from '../engine/fixtures'
import { details, exactMovieIds, ProviderDelay, validTmdbId } from '../providers/tmdb'
import type { Movie } from '../shared/types'
import {
  ApiError,
  check,
  day,
  digest,
  fixture,
  mutationBudget,
  pauseTmdb,
  spend,
  sql,
  storeMovie,
  tmdbPausedUntil,
  tt,
} from './common'

type Film = { name: string; year: number | null; tmdb?: number }
function validFilm(f: Film) {
  return (
    f &&
    typeof f.name === 'string' &&
    f.name.trim().length > 0 &&
    f.name.length <= 200 &&
    (f.year === null || (Number.isInteger(f.year) && f.year >= 1000 && f.year <= 9999)) &&
    (f.tmdb === undefined || validTmdbId(f.tmdb))
  )
}

// Use the shared provider pause, and charge only cache misses to the lookup
// budget. Space requests in pairs so a large import doesn't flood the provider.
async function lookups<T, R>(env: Env, pending: T[], read: (value: T) => Promise<R>): Promise<R[]> {
  if (!pending.length) return []
  const local = fixture(env)
  if (!local) {
    check(env.TMDB_READ_TOKEN, 'Movie matching is unavailable until TMDB is configured.', 503)
    check(!(await tmdbPausedUntil(env)), 'TMDB is busy. Resume matching shortly.', 429)
    check(
      await spend(env, 'letterboxd-lookups', 80_000, day, pending.length),
      'Daily matching capacity reached. Resume after midnight UTC.',
      429,
    )
  }
  // Allow for movie/index writes, replacing obsolete mappings, and cache cleanup.
  check(
    await spend(env, 'mutations', mutationBudget, day, 4 + 8 * pending.length),
    'Daily write capacity reached. Resume after midnight UTC.',
    429,
  )
  const results: R[] = []
  try {
    for (let i = 0; i < pending.length; i += 2) {
      const start = Date.now()
      results.push(...(await Promise.all(pending.slice(i, i + 2).map(read))))
      const wait = 100 - (Date.now() - start)
      if (!local && i + 2 < pending.length && wait > 0)
        await new Promise((resolve) => setTimeout(resolve, wait))
    }
  } catch (error) {
    if (!(error instanceof ProviderDelay)) throw error
    await pauseTmdb(env, error.retryAfter)
    throw new ApiError('TMDB is busy. Resume matching shortly.', 429)
  }
  return results
}

// Cache only hashed lookup keys and public movie IDs. An explicit TMDB choice
// bypasses title search and must never teach another profile an override.
async function candidates(env: Env, films: Film[]) {
  const local = fixture(env)
  const pending = new Map<string, { name: string; year: number }>()
  const keys = await Promise.all(
    films.map(async ({ name, year, tmdb }) => {
      if (tmdb || !year) return ''
      const title = name.trim()
      const key = `lb:${local ? 'test:' : ''}${await digest(JSON.stringify([title, year]))}`
      pending.set(key, { name: title, year })
      return key
    }),
  )
  const found = new Map<string, number[]>()
  if (pending.size) {
    const rows = await sql(
      env,
      'SELECT key,ids FROM pools WHERE key IN (SELECT value FROM json_each(?)) AND expires>?',
      JSON.stringify([...pending.keys()]),
      Date.now(),
    ).all<{ key: string; ids: string }>()
    for (const { key, ids } of rows.results) {
      found.set(key, JSON.parse(ids) as number[])
      pending.delete(key)
    }
  }
  const writes = await lookups(env, [...pending], async ([key, { name, year }]) => {
    const ids = local
      ? searchFixtureMovies(name)
          .filter((m) => m.name === name && Number(m.release.slice(0, 4)) === year)
          .map((m) => m.tmdb)
      : await exactMovieIds(env, name, year)
    found.set(key, ids)
    return sql(
      env,
      `INSERT INTO pools(key,ids,expires) VALUES(?,?,?) ON CONFLICT(key)
       DO UPDATE SET ids=excluded.ids,expires=excluded.expires`,
      key,
      JSON.stringify(ids),
      Date.now() + (ids.length ? 7 : 1) * day,
    )
  })
  // Large imports can create more cache entries than the hourly sweep handles.
  if (writes.length) {
    writes.push(
      sql(
        env,
        'DELETE FROM pools WHERE rowid IN (SELECT rowid FROM pools WHERE expires<? LIMIT ?)',
        Date.now(),
        writes.length,
      ),
    )
    await env.DB.batch(writes)
  }
  return films.map(({ tmdb }, i) => (tmdb ? [tmdb] : (found.get(keys[i]) ?? [])))
}

async function moviesById(env: Env, ids: number[]) {
  const movies = new Map<number, Movie | null>()
  if (!ids.length) return movies
  const rows = await sql(
    env,
    `SELECT id,tmdb,data FROM movies WHERE tmdb IN (SELECT value FROM json_each(?))
     AND data IS NOT NULL AND expires>?`,
    JSON.stringify(ids),
    Date.now(),
  ).all<{ id: string; tmdb: number; data: string }>()
  for (const { id, tmdb, data } of rows.results) {
    const movie = JSON.parse(data) as Movie & { tmdbMissing?: number }
    // A cached 404 retains metadata for existing ratings. Wait for expiry before retrying it.
    if (movie.tmdbMissing === 1) movies.set(tmdb, null)
    else if (tt.test(id) && movie.id === id && movie.tmdb === tmdb) movies.set(tmdb, movie)
  }
  const fresh = await lookups(
    env,
    ids.filter((id) => !movies.has(id)),
    async (tmdb) => {
      if (fixture(env)) return fixtureIdFromTmdb(tmdb) ? fixtureMovie(tmdb - 8_000_000) : null
      return details(env, tmdb)
    },
  )
  const writes: D1PreparedStatement[] = []
  for (const movie of fresh) {
    if (!movie) continue
    movies.set(movie.tmdb, movie)
    writes.push(
      sql(env, 'DELETE FROM movies WHERE tmdb=? AND id<>?', movie.tmdb, movie.id),
      storeMovie(env, movie, movie.id, movie.tmdb),
    )
  }
  if (writes.length) await env.DB.batch(writes)
  return movies
}

export async function matchLetterboxd(env: Env, p: string, b: Record<string, unknown>) {
  const { films } = b
  check(
    Array.isArray(films) && films.length > 0 && films.length <= 8 && films.every(validFilm),
    'Expected 1–8 valid movie titles and years.',
  )
  check(await spend(env, `lb-match:${p}`, 600, 60000), 'Too many lookups. Resume in a minute.', 429)
  const choices = await candidates(env, films)
  const movies = await moviesById(env, [...new Set(choices.flat())])
  const matches = choices.map((ids, i) => {
    const options = ids.flatMap((id) => {
      const movie = movies.get(id)
      if (!movie) return []
      const year = Number(movie.release.slice(0, 4)) || null
      if (!films[i].tmdb && year !== films[i].year) return []
      return [
        {
          id: movie.id,
          name: movie.name,
          year,
          poster: movie.poster,
          ...(ids.length > 1
            ? { director: movie.directors[0], runtime: movie.runtime, release: movie.release }
            : {}),
        },
      ]
    })
    // A missing IMDb ID must never turn an ambiguous search into an automatic match.
    if (ids.length > 1 && options.length === 1) return []
    return options
  })
  return { matches }
}
