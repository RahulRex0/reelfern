import { fixtureIdFromTmdb, popularFixtureMovies } from '../engine/fixtures'
import { popularPage, popularPaths, ProviderDelay, validTmdbId } from '../providers/tmdb'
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

const pageTarget = 12
const fixtureBatchSize = 20
const maxFreshFetches = 3
const maxCheckIds = 30

// MurmurHash3's 32-bit finalizer gives neighboring movie IDs unrelated sort keys.
function mix(value: number) {
  const a = Math.imul(value ^ (value >>> 16), 0x85ebca6b)
  const b = Math.imul(a ^ (a >>> 13), 0xc2b2ae35)
  return (b ^ (b >>> 16)) >>> 0
}

function dailyShuffle(
  items: SearchResult[],
  profileId: string,
  dayNumber: number,
  trending = new Set<number>(),
) {
  // Alternate which half of the pool leads so yesterday's opening titles
  // move to the back even when the charts are unchanged. Keep both halves
  // available for people who rate many movies or have a small pool left.
  const seed = Number.parseInt(profileId.slice(0, 8), 16)
  return items
    .map((movie) => {
      const stable = mix(movie.tmdb ^ seed)
      return {
        movie,
        half: (stable ^ dayNumber) & 1,
        trend: Number(trending.has(movie.tmdb)),
        order: mix(stable ^ dayNumber),
      }
    })
    .sort((a, b) => a.half - b.half || b.trend - a.trend || a.order - b.order)
    .map(({ movie }) => movie)
}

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

  const now = Date.now()
  const dayNumber = Math.floor(now / day)
  const refreshAt = (dayNumber + 1) * day
  if (fixture(env)) {
    const all = dailyShuffle(popularFixtureMovies(), profileId, dayNumber)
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
      refreshAt,
      nextCursor,
      hasMore: nextCursor < totalBatches,
      excluded,
    } satisfies PopularResponse)
  }

  check(env.TMDB_READ_TOKEN, 'Popular movies are unavailable until TMDB is configured.', 503)
  const paths = popularPaths(dayNumber)
  const totalBatches = paths.length
  check(cursor <= totalBatches, 'Invalid cursor.')

  const today = new Date(now).toISOString().slice(0, 10)
  // Share raw charts across profiles. Keep old releases and late writes
  // from the previous day out of today's shuffle.
  const keys = paths.map((path) => `popular:v2:${dayNumber}:${path}`)
  const cachedByKey = new Map<string, SearchResult[]>()
  if (cursor < totalBatches) {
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
  // Charts overlap. Exclude IDs from earlier pages even on a new request.
  const seen = new Set<number>()
  for (const key of keys.slice(0, cursor)) {
    for (const movie of cachedByKey.get(key) ?? []) seen.add(movie.tmdb)
  }
  const trending = new Set<number>()
  const candidates: SearchResult[] = []
  let excluded: number[] | undefined
  let nextCursor = cursor
  let freshFetches = 0

  async function addCandidates() {
    const filtered = await filterAndEnrich(env, profileId, candidates, excluded ? [] : checkIds, false)
    excluded ??= filtered.excluded
    movies.push(...dailyShuffle(filtered.items, profileId, dayNumber, trending))
    candidates.length = 0
  }

  for (let batch = cursor; batch < totalBatches; batch++) {
    const key = keys[batch]
    let batchItems = cachedByKey.get(key)
    if (!batchItems) {
      if (freshFetches >= maxFreshFetches) break
      if (await tmdbPausedUntil(env)) {
        if (movies.length || candidates.length) break
        throw new ApiError('TMDB is busy. Try again shortly.', 429)
      }
      try {
        batchItems = await popularPage(env, paths[batch], today)
      } catch (error) {
        if (error instanceof ProviderDelay) await pauseTmdb(env, error.retryAfter)
        // Keep partial results and retry this same page when the queue refills.
        if (movies.length || candidates.length) break
        if (error instanceof ProviderDelay) throw new ApiError('TMDB is busy. Try again shortly.', 429)
        throw error
      }
      freshFetches++
      await sql(
        env,
        `INSERT INTO pools(key,ids,expires) VALUES(?,?,?) ON CONFLICT(key)
         DO UPDATE SET ids=excluded.ids,expires=excluded.expires`,
        key,
        JSON.stringify(batchItems),
        refreshAt,
      ).run()
    }

    for (const movie of batchItems) {
      if (seen.has(movie.tmdb)) continue
      seen.add(movie.tmdb)
      if (paths[batch].startsWith('/trending/')) trending.add(movie.tmdb)
      candidates.push(movie)
    }
    nextCursor = batch + 1
    // Combine both trend charts and the popular chart before ordering.
    if (nextCursor < 3) continue
    await addCandidates()
    if (movies.length >= pageTarget) break
  }

  // A provider pause may have interrupted the opening group.
  if (candidates.length || (!excluded && checkIds.length)) await addCandidates()

  return Response.json({
    movies,
    refreshAt,
    nextCursor,
    hasMore: nextCursor < totalBatches,
    excluded: excluded ?? [],
  } satisfies PopularResponse)
}
