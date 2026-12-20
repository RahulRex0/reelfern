import { env } from 'cloudflare:workers'
import { it, expect } from 'vitest'
import {
  scoreBatch,
  emptyAggregate,
  update,
  confidence,
  publishingOrder,
  selectSpecificRows,
  type PriorRows,
} from '../src/engine'
import { fixtureMovie } from '../src/engine/fixtures'
import {
  calibrate,
  centerTaste,
  emptyTaste,
  includeRating,
  pack,
  semanticAffinity,
} from '../src/engine/semantic'
import { EMBED_DIMENSIONS } from '../src/providers/ai'
import { pickPage } from '../src/server/catalog'
import { sql, type Job, type Profile } from '../src/server/common'
import { ingest } from '../src/server/library'
import { neighbors, modelKey } from '../src/server/semantic'
import { defaults, type Preferences, type RowId } from '../src/shared/types'

const now = Date.UTC(2026, 11, 14)
const vector = (axis: number) => Array.from({ length: EMBED_DIMENSIONS }, (_, i) => Number(i === axis))
const movie = (n: number, theme: string) => ({
  ...fixtureMovie(n),
  directors: [],
  cast: [],
  keywords: [theme],
  genres: [],
  language: '',
  countries: [],
  runtime: 0,
  collection: undefined,
})
it('never fills a personalized or all-negative page with strong negative matches', () => {
  for (const mixed of [true, false]) {
    const a = emptyAggregate()
    const examples = Array.from({ length: 5 }, (_, i) => ({
      movie: movie(i + 1, `theme${i}`),
      score: mixed && i === 4 ? 10 : 1,
    }))
    for (const r of examples) update(a, r.movie, r.score)
    const batch = scoreBatch(
      a,
      Array.from({ length: 20 }, (_, i) => movie(2001 + i, 'theme0')),
      examples,
    )
    for (const [i, item] of batch.items.entries()) item.semantic = i / 20
    calibrate(batch.items)
    expect(batch.items.every((item) => item.affinity < 0)).toBe(true)
    expect(selectSpecificRows(batch, defaults, now, ['for-you']).rows['for-you']).toEqual([])
  }
})

it('filters English For You matches and neutral fill before selection, without filtering other rows', () => {
  const films = [199, 200, 20, 20, 200].map((votes, i) => ({
    ...fixtureMovie(21 + i),
    language: i === 2 ? 'ml' : 'en',
    votes,
  }))
  const batch = scoreBatch(emptyAggregate(), films, [])
  expect(batch.items).toHaveLength(5)
  for (const [i, item] of batch.items.entries()) item.affinity = i < 3 ? 1 : 0
  const prefs: Preferences = { ...defaults, regions: ['lang-en'], rows: ['for-you', 'language'] }
  for (const mode of ['personalized', 'discovery', 'exploration'] as const) {
    const { rows } = selectSpecificRows({ ...batch, mode }, prefs, now, prefs.rows)
    expect(rows['for-you']?.map((m) => m.id).toSorted()).toEqual([films[1].id, films[2].id, films[4].id])
    expect(rows.language?.some((m) => m.id === films[0].id)).toBe(true)
  }
})

it('filters English cache additions and rechecks published For You picks before paging', async () => {
  const profile = 'english-votes'
  const viewer = { id: profile, active: 'saved' } as Profile
  const films = Array.from({ length: 23 }, (_, i) => ({
    ...fixtureMovie(101 + i),
    language: i === 2 ? 'ml' : 'en',
    votes: [20, 199, 20][i] ?? 200,
    semanticKey: `key${i}`,
  }))
  const x = vector(0)
  const saved = JSON.stringify(films.map(({ id, name }) => ({ id, name, genres: [] })))
  await env.DB.batch([
    sql(
      env,
      'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
      profile,
      profile,
      JSON.stringify(defaults),
    ),
    ...films.flatMap((m) => [
      sql(env, 'INSERT INTO movies VALUES(?,?,?,?)', m.id, m.tmdb, JSON.stringify(m), Date.now() + 86400000),
      sql(env, 'INSERT INTO movie_embeddings VALUES(?,?,?,?)', m.id, modelKey, m.semanticKey, pack(x)),
    ]),
    ...['for-you', 'hidden-gems'].map((row) =>
      sql(env, 'INSERT INTO shelves VALUES(?,?,?,?)', profile, viewer.active, row, saved),
    ),
  ])
  const read = async (row: RowId, skip = 0) => {
    const page = pickPage(env, viewer, defaults, row, skip)
    return page.read(await page.query.all()).map((m) => m.id)
  }
  expect(await read('for-you')).toEqual(films.slice(2, 22).map((m) => m.id))
  expect(await read('for-you', 20)).toEqual([films[22].id])
  expect(await read('hidden-gems')).toEqual(films.slice(0, 20).map((m) => m.id))
  const taste = { sum: x, mass: 1, total: 1, count: 1, centers: [{ vector: x, weight: 1 }] }
  const ids = await neighbors(env, { profile, candidates: '[]' } as Job, taste)
  expect(ids).toEqual(films.slice(2).map((m) => m.tmdb))
})

it('reserves leading cards across checkpoints even when Explore comes first on TV', () => {
  const a = emptyAggregate()
  const positive = { movie: movie(20, 'forest'), score: 10 }
  update(a, positive.movie, 10)
  const pool = Array.from({ length: 100 }, (_, i) => ({
    ...movie(2001 + i, 'forest'),
    language: 'en',
    genres: ['Action'],
    collection: `series${i % 40}`,
    votes: 200,
  }))
  const rows: RowId[] = ['explore', 'language', 'for-you', 'new-releases']
  const prefs = { ...defaults, regions: ['lang-en'] as ['lang-en'], rows }
  const batch = scoreBatch(a, pool, [positive])
  const all = selectSpecificRows(batch, prefs, now, rows)
  const prior: PriorRows = {}
  for (const row of publishingOrder(rows)) {
    const next = selectSpecificRows(batch, prefs, now, [row], prior)
    expect(next.rows[row]).toEqual(all.rows[row])
    prior[row] = next.rows[row]?.map(({ id }) => ({ id }))
  }
  const first = all.rows['for-you'] ?? []
  const lang = all.rows.language ?? []
  expect(first).toHaveLength(24)
  expect(lang).toHaveLength(24)
  expect(new Set([...first.slice(0, 20), ...lang.slice(0, 20)].map((m) => m.id)).size).toBe(40)
  expect(all.rows.explore?.length).toBeGreaterThanOrEqual(20)
  expect(all.rows.explore?.some((x) => first.some((f) => x.collection === f.collection))).toBe(false)
})

it('shrinks unreliable community votes, decays watches, and keeps partial embeddings useful', () => {
  const f = fixtureMovie(15)
  expect(confidence(f)).toBe(0.5)
  expect(confidence({ ...f, voteAverage: 10, votes: 1 })).toBeLessThan(
    confidence({ ...f, voteAverage: 8, votes: 1000 }),
  )
  const score = (days: number) =>
    scoreBatch(
      emptyAggregate(),
      [movie(2001, 'forest')],
      [],
      undefined,
      [{ ...movie(10, 'forest'), watchedAt: now - days * 86400000 }],
      undefined,
      now,
    ).items[0].affinity
  expect(score(1)).toBeGreaterThan(score(180))
  const taste = emptyTaste()
  for (const v of [vector(0), vector(1), []]) includeRating(taste, v, 9, 6)
  centerTaste(taste, [
    { score: 9, embedding: vector(0) },
    { score: 10, embedding: vector(1) },
  ])
  expect(taste.centers).toHaveLength(2)
  expect(semanticAffinity(taste, vector(0))).toBeGreaterThan(0)
  const lift = (coverage: number, reliability: number) => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      affinity: 0.1,
      semantic: i / 20,
      coverage,
      reliability,
    }))
    calibrate(items)
    return items[19].affinity - 0.1
  }
  expect(lift(1, 1)).toBeGreaterThan(lift(0.7, 1))
  expect(lift(1, 0.2)).toBeLessThan(lift(1, 1))
})
it('retrieves new cached neighbors for distinct interests and rejects hidden, stale and watched films', async () => {
  const profile = 'neighbors'
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
    profile,
    profile,
    JSON.stringify(defaults),
  ).run()
  const films = Array.from({ length: 9 }, (_, i) => ({ ...fixtureMovie(i + 11), semanticKey: `key${i}` }))
  const statements = films.flatMap((m, i) => [
    sql(
      env,
      'INSERT INTO movies VALUES(?,?,?,?)',
      m.id,
      m.tmdb,
      JSON.stringify(m),
      i === 2 ? 1 : Date.now() + 86400000,
    ),
    sql(
      env,
      'INSERT INTO movie_embeddings VALUES(?,?,?,?)',
      m.id,
      modelKey,
      i === 3 ? 'obsolete' : m.semanticKey,
      pack(vector(i % 2)),
    ),
  ])
  await env.DB.batch([
    ...statements,
    sql(env, 'INSERT INTO items(profile,id,hidden) VALUES(?,?,1)', profile, films[0].id),
    sql(
      env,
      'INSERT INTO history_watches(profile,source,content_id,tmdb,watched_at) VALUES(?,?,?,?,?)',
      profile,
      'nuvio',
      'example',
      films[1].tmdb,
      now,
    ),
    sql(env, "INSERT INTO ratings VALUES(?,?,'csv',7,'2023-01-01','movie')", profile, films[4].id),
  ])
  const taste = emptyTaste()
  for (const axis of [0, 1]) includeRating(taste, vector(axis), 10, 6)
  centerTaste(
    taste,
    [0, 1].map((axis) => ({ score: 10, embedding: vector(axis) })),
  )
  const ids = await neighbors(env, { profile, candidates: JSON.stringify([films[5].tmdb]) } as Job, taste)
  const expanded = Array.from({ length: 800 }, (_, i) => 9000000 + i)
  const extended = await neighbors(env, { profile, candidates: JSON.stringify(expanded) } as Job, taste)
  expect(extended.slice(0, expanded.length)).toEqual(expanded)
  expect(extended.slice(expanded.length).toSorted()).toEqual(ids.toSorted())
  expect(ids[0]).toBe(films[5].tmdb)
  expect(ids.toSorted()).toEqual(
    films
      .slice(5)
      .map((m) => m.tmdb)
      .toSorted(),
  )
})
it('counts same-day import kind conflicts and only persists the newest duplicate', async () => {
  const p = 'kind'
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
    p,
    p,
    JSON.stringify(defaults),
  ).run()
  const row = { id: 'tt1234567', score: 10, date: '2025-12-01', kind: 'movie' }
  const chunk = (ratings: unknown[]) =>
    ingest(env, p, { ratings, index: 0, total: 1, batch: crypto.randomUUID() })
  expect((await chunk([{ ...row, date: '2025-01-01' }, row])).result).toMatchObject({
    duplicate: 1,
    added: 1,
  })
  expect((await chunk([{ ...row, kind: 'series' }])).result).toMatchObject({ conflict: 1, duplicate: 0 })
})
