import { fixtureIdFromTmdb, popularFixtureMovies } from '../engine/fixtures'
import { POPULAR_PATHS, popularPage, ProviderDelay, validTmdbId } from '../providers/tmdb'
import type { PopularResponse, SearchResult } from '../shared/types'
import {
  ApiError,
  check,
  day,
  fixture,
  pauseTmdb,
  spend,
  sql,
  tmdbPausedUntil,
  tt,
  visible,
} from './common'

const cachePrefix = 'popular:v1:'
const pageTarget = 12
const fixtureBatchSize = 20
const maxFreshFetches = 3
const maxCheckIds = 30

function parseCached(raw: string): SearchResult[] | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed as SearchResult[]
  } catch {
    return null
  }
}

async function filterAndEnrich(
  env: Env,
  profileId: string,
  candidates: SearchResult[],
  checkIds: number[],
  isFixture: boolean,
): Promise<{ items: SearchResult[]; excluded: number[] }> {
  const allTmdbs = [...new Set([...candidates.map((c) => c.tmdb), ...checkIds])]
  if (!allTmdbs.length) return { items: [], excluded: [] }

  const knownImdbIds = [
    ...new Set([
      ...candidates.map((c) => c.id).filter((id): id is string => typeof id === 'string' && tt.test(id)),
      ...(isFixture
        ? checkIds.map(fixtureIdFromTmdb).filter((id): id is string => id !== null)
        : []),
    ]),
  ]

  const allTmdbsJson = JSON.stringify(allTmdbs)
  const queries: D1PreparedStatement[] = [
    sql(
      env,
      'SELECT tmdb,id FROM movies WHERE tmdb IN (SELECT value FROM json_each(?)) AND data IS NOT NULL',
      allTmdbsJson,
    ),
    sql(
      env,
      `SELECT DISTINCT m.tmdb AS tmdb
       FROM movies m
       JOIN library l ON l.profile=? AND l.id=m.id
       WHERE m.tmdb IN (SELECT value FROM json_each(?)) AND ${visible}
       UNION
       SELECT DISTINCT w.tmdb AS tmdb
       FROM history_watches w
       WHERE w.profile=? AND w.tmdb IN (SELECT value FROM json_each(?))`,
      profileId,
      allTmdbsJson,
      profileId,
      allTmdbsJson,
    ),
  ]
  if (knownImdbIds.length) {
    queries.push(
      sql(
        env,
        `SELECT l.id AS id FROM library l
         WHERE l.profile=? AND l.id IN (SELECT value FROM json_each(?)) AND ${visible}`,
        profileId,
        JSON.stringify(knownImdbIds),
      ),
    )
  }

  const res = await env.DB.batch<Record<string, unknown>>(queries)
  const imdbByTmdb = new Map<number, string>()
  for (const row of res[0].results) {
    const id = typeof row.id === 'string' ? row.id : ''
    if (tt.test(id)) imdbByTmdb.set(Number(row.tmdb), id)
  }
  const excludedTmdbs = new Set<number>(res[1].results.map((row) => Number(row.tmdb)))
  const excludedImdbs = new Set<string>((res[2]?.results ?? []).map((row) => String(row.id)))

  const items: SearchResult[] = []
  for (const candidate of candidates) {
    const imdb = candidate.id ?? imdbByTmdb.get(candidate.tmdb)
    if (excludedTmdbs.has(candidate.tmdb) || (imdb && excludedImdbs.has(imdb))) continue
    items.push(imdb ? { ...candidate, id: imdb } : { ...candidate })
  }

  const excluded: number[] = []
  for (const tmdb of checkIds) {
    const fixtureImdb = isFixture ? fixtureIdFromTmdb(tmdb) : null
    if (excludedTmdbs.has(tmdb) || (fixtureImdb && excludedImdbs.has(fixtureImdb))) excluded.push(tmdb)
  }

  return { items, excluded }
}

export async function popular(env: Env, profileId: string, url: URL): Promise<Response> {
  check(
    await spend(env, `popular:${profileId}`, 60, 60000),
    'Too many requests. Try again in a minute.',
    429,
  )
  const rawCursor = url.searchParams.get('cursor') ?? '0'
  check(/^\d+$/.test(rawCursor), 'Invalid cursor.')
  const cursor = Number(rawCursor)

  const rawCheck = url.searchParams.get('check')
  const checkIds: number[] = []
  if (rawCheck) {
    const parts = rawCheck.split(',')
    check(parts.length <= maxCheckIds, 'Too many check IDs.')
    for (const part of parts) {
      check(/^\d+$/.test(part), 'Invalid check ID.')
      const id = Number(part)
      check(validTmdbId(id), 'Invalid check ID.')
      checkIds.push(id)
    }
  }

  if (fixture(env)) {
    const all = popularFixtureMovies()
    const totalBatches = Math.ceil(all.length / fixtureBatchSize)
    check(cursor <= totalBatches, 'Invalid cursor.')

    const movies: SearchResult[] = []
    const seen = new Set<number>()
    let excluded: number[] = []
    let checked = false
    let nextCursor = cursor

    for (let batch = cursor; batch < totalBatches; batch++) {
      const slice = all.slice(batch * fixtureBatchSize, (batch + 1) * fixtureBatchSize)
      const filtered = await filterAndEnrich(
        env,
        profileId,
        slice,
        checked ? [] : checkIds,
        true,
      )
      if (!checked) {
        excluded = filtered.excluded
        checked = true
      }
      for (const item of filtered.items) {
        if (seen.has(item.tmdb)) continue
        seen.add(item.tmdb)
        movies.push(item)
      }
      nextCursor = batch + 1
      if (movies.length >= pageTarget) break
    }

    if (!checked && checkIds.length) {
      excluded = (await filterAndEnrich(env, profileId, [], checkIds, true)).excluded
    }

    return Response.json({
      movies,
      nextCursor,
      hasMore: nextCursor < totalBatches,
      excluded,
    } satisfies PopularResponse)
  }

  check(env.TMDB_READ_TOKEN, 'Popular movies are unavailable until TMDB is configured.', 503)
  const totalBatches = POPULAR_PATHS.length
  check(cursor <= totalBatches, 'Invalid cursor.')

  const now = Date.now()
  const today = new Date(now).toISOString().slice(0, 10)
  const keys = Array.from({ length: totalBatches - cursor }, (_, i) => `${cachePrefix}${cursor + i}`)
  const cachedByKey = new Map<string, SearchResult[]>()
  if (keys.length) {
    const rows = await sql(
      env,
      'SELECT key,ids FROM pools WHERE key IN (SELECT value FROM json_each(?)) AND expires > ?',
      JSON.stringify(keys),
      now,
    ).all<{ key: string; ids: string }>()
    for (const row of rows.results) {
      const parsed = parseCached(row.ids)
      if (parsed) cachedByKey.set(row.key, parsed)
    }
  }

  const movies: SearchResult[] = []
  const seen = new Set<number>()
  let excluded: number[] = []
  let checked = false
  let nextCursor = cursor
  let freshFetches = 0

  for (let batch = cursor; batch < totalBatches; batch++) {
    const key = `${cachePrefix}${batch}`
    let batchItems = cachedByKey.get(key)
    if (!batchItems) {
      if (freshFetches >= maxFreshFetches) break
      if (await tmdbPausedUntil(env)) {
        if (movies.length > 0) break
        throw new ApiError('TMDB is busy. Try again shortly.', 429)
      }
      try {
        batchItems = await popularPage(env, batch, today)
      } catch (error) {
        if (error instanceof ProviderDelay) {
          await pauseTmdb(env, error.retryAfter)
          if (movies.length > 0) break
          throw new ApiError('TMDB is busy. Try again shortly.', 429)
        }
        throw error
      }
      freshFetches++
      await sql(
        env,
        `INSERT INTO pools(key,ids,expires) VALUES(?,?,?) ON CONFLICT(key)
         DO UPDATE SET ids=excluded.ids,expires=excluded.expires`,
        key,
        JSON.stringify(batchItems),
        (Math.floor(now / day) + 1) * day,
      ).run()
    }

    const filtered = await filterAndEnrich(
      env,
      profileId,
      batchItems,
      checked ? [] : checkIds,
      false,
    )
    if (!checked) {
      excluded = filtered.excluded
      checked = true
    }
    for (const item of filtered.items) {
      if (seen.has(item.tmdb)) continue
      seen.add(item.tmdb)
      movies.push(item)
    }
    nextCursor = batch + 1
    if (movies.length >= pageTarget) break
  }

  if (!checked && checkIds.length) {
    excluded = (await filterAndEnrich(env, profileId, [], checkIds, false)).excluded
  }

  return Response.json({
    movies,
    nextCursor,
    hasMore: nextCursor < totalBatches,
    excluded,
  } satisfies PopularResponse)
}
