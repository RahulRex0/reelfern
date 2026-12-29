import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { emptyAggregate, scoreBatch, update } from '../src/engine'
import { fixtureMovie } from '../src/engine/fixtures'
import { changes, recentQuery, score } from '../src/server/aggregate'
import { digest, random, sql, storeMovie, type Job } from '../src/server/common'
import { importLetterboxd } from '../src/server/letterboxd'
import { edit, ingest, library } from '../src/server/library'
import { compareRatings } from '../src/shared/csv'
import { defaults, type Movie } from '../src/shared/types'
import worker from '../src/worker'

const base = 'http://localhost'
const path = '/api/letterboxd/import'
const date = '2026-03-05'
const profile = 'viewer'
const [film, diary, watched, candidate] = [1, 2, 3, 2002].map(fixtureMovie)
const rating = { id: film.id, date, score: 8 }

async function account(id = profile) {
  const sid = random()
  const csrf = await digest(`csrf:${sid}`)
  await env.DB.batch([
    sql(
      env,
      'INSERT INTO profiles(id,recovery,preferences,fixture,next_due) VALUES(?,?,?,1,0)',
      id,
      random(),
      JSON.stringify(defaults),
    ),
    sql(env, 'INSERT INTO sessions VALUES(?,?,?)', await digest(sid), id, Date.now() + 60_000),
  ])
  const queue: unknown[] = []
  const bindings = {
    ...env,
    DB: env.DB,
    REFRESH_WORKFLOW: { create: async (job: unknown) => queue.push(job) },
  } as unknown as Env
  const request = (route: string, body?: unknown, auth = csrf) =>
    worker.fetch(
      new Request(base + route, {
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
        headers: {
          cookie: `__Host-reelfern=${sid}`,
          Origin: base,
          'Content-Type': 'application/json',
          'X-CSRF': auth,
        },
      }),
      bindings,
    )
  return { request, queue }
}

async function refresh() {
  const delta = await changes(env, { profile, cursor: '' } as Job)
  if (delta.writes.length) await env.DB.batch(delta.writes)
}

async function lookup(filter = 'letterboxd') {
  return (await library(env, profile, new URL(`/api/library?filter=${filter}`, base))).items
}

it('validates the whole authenticated import before saving anything', async () => {
  const { request, queue } = await account()
  expect((await request(path, { films: [rating] }, 'bad')).status).toBe(403)
  for (const films of [
    [],
    [rating, rating],
    [rating, { id: 'broken' }],
    [rating, { id: diary.id, score: 0, date }],
    [{ ...rating, score: 4.5 }],
    [{ ...rating, date: '2026-02-29' }],
    [{ id: film.id, watchedDate: 'invalid' }],
    [{ id: film.id, score: 9 }],
    [{ id: film.id, date }],
    Array(4001).fill({ id: film.id }),
  ]) {
    expect((await request(path, { films })).status).toBe(400)
  }
  expect((await request(path, { remove: film.id, films: [rating] })).status).toBe(400)
  expect(await lookup()).toEqual([])
  expect(queue).toHaveLength(0)
})

it('imports 4,000 movies in one request, queues one refresh, and keeps the import isolated', async () => {
  const { request, queue } = await account()
  const other = await account('other')
  const films = Array.from({ length: 4000 }, (_, i) => ({
    id: `tt${String(10000 + i).padStart(7, '0')}`,
    score: (i % 10) + 1,
    date,
    watchedDate: date,
  }))
  const res = await request(path, { films })
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ changed: 4000 })
  expect(queue).toHaveLength(1)
  const page = await request('/api/library?filter=letterboxd&offset=3900')
  expect(await page.json()).toMatchObject({
    total: 4000,
    items: expect.arrayContaining([
      expect.objectContaining({ id: films[3999].id, score: 10, watchedAt: Date.parse(date) }),
    ]),
  })
  expect(await (await other.request('/api/library?filter=letterboxd')).json()).toMatchObject({
    items: [],
    total: 0,
  })
  expect(await (await request(path, { films })).json()).toMatchObject({ changed: 0 })
  expect(await sql(env, 'SELECT count(*) n FROM items WHERE profile=?', profile).first('n')).toBe(4000)
  expect(await sql(env, 'SELECT revision FROM profiles WHERE id=?', profile).first('revision')).toBe(1)
  expect(queue).toHaveLength(1)
})

it('keeps the latest rating and diary date independently, exports both, and removes them together', async () => {
  const { request } = await account()
  const save = async (films: unknown[]) => (await request(path, { films })).json()
  expect(await save([rating, { id: watched.id }])).toMatchObject({ changed: 2 })
  expect(await save([{ ...rating, score: 1, watchedDate: '2026-03-06' }])).toMatchObject({ changed: 1 })
  expect(await save([{ ...rating, date: '2025-03-05', score: 2 }])).toMatchObject({ changed: 0 })
  expect((await lookup())[0]).toMatchObject({
    ...rating,
    letterboxd: true,
    source: 'letterboxd',
    watched: true,
    watchedAt: Date.parse('2026-03-06'),
  })
  const newer = { ...rating, date: '2026-03-07', score: 10 }
  expect(await save([{ ...newer, watchedDate: '2025-01-01' }])).toMatchObject({ changed: 1 })
  expect(await lookup('unrated')).toMatchObject([
    { id: watched.id, score: null, watched: true, watchedAt: null },
  ])
  expect(await (await request('/api/export')).json()).toMatchObject({
    ratings: [{ ...newer, source: 'letterboxd', kind: 'movie' }],
    history: [
      { id: film.id, source: 'letterboxd', watched_at: Date.parse('2026-03-06') },
      { id: watched.id, source: 'letterboxd', watched_at: null },
    ],
    overrides: [],
  })
  expect((await request(path, { remove: film.id })).status).toBe(200)
  expect(await lookup('all')).toMatchObject([{ id: watched.id }])
  expect(await (await request('/api/export')).json()).toMatchObject({
    ratings: [],
    history: [{ id: watched.id }],
  })
})

it('previews first IMDb CSV ratings over Letterboxd scores exactly as the import applies them', async () => {
  await account()
  const ids = [film.id, diary.id, watched.id]
  await importLetterboxd(env, profile, { films: ids.map((id) => ({ ...rating, id })) })
  const ratings = ['2026-03-04', date, '2026-03-06'].map((date, index) => ({
    id: ids[index],
    date,
    score: 5,
    kind: 'movie' as const,
  }))
  const preview = compareRatings(ratings, await lookup())
  const { result } = await ingest(env, profile, { batch: crypto.randomUUID(), index: 0, total: 1, ratings })
  expect(result.added).toBe(3)
  expect(result).toMatchObject(preview)
  expect((await lookup()).map(({ source, score }) => [source, score])).toEqual(ids.map(() => ['csv', 5]))
})

it('preserves manual and external scores, manual marks, hidden flags and linked watches independently', async () => {
  await account()
  await edit(env, profile, { id: film.id, score: 3, origin: 'library', watched: true, hidden: true })
  const existing = ['csv', 'imdb', 'trakt']
  await env.DB.batch(
    existing.map((source, i) =>
      sql(env, "INSERT INTO ratings VALUES(?,?,?,?,?,'movie')", profile, film.id, source, 4 + i, date),
    ),
  )
  await sql(
    env,
    "INSERT INTO history_watches(profile,source,content_id,id,watched_at) VALUES(?,'stremio',?,?,?)",
    profile,
    diary.id,
    diary.id,
    Date.parse(date),
  ).run()
  await importLetterboxd(env, profile, { films: [rating, { id: diary.id, watchedDate: date }] })
  expect((await lookup())[0]).toMatchObject({
    id: film.id,
    source: 'manual',
    score: 3,
    hidden: true,
    manualWatched: true,
  })
  await edit(env, profile, { id: film.id, score: null })
  for (const [i, source] of existing.entries()) {
    expect((await lookup())[0]).toMatchObject({ source, score: 4 + i })
    await sql(env, 'DELETE FROM ratings WHERE profile=? AND source=?', profile, source).run()
  }
  expect((await lookup())[0]).toMatchObject({ source: 'letterboxd', ...rating })
  await sql(env, 'DELETE FROM history_watches WHERE profile=?', profile).run()
  expect((await lookup())[1]).toMatchObject({ id: diary.id, watched: true, stremio: false })
  await importLetterboxd(env, profile, { remove: film.id })
  expect((await lookup('all'))[0]).toMatchObject({ hidden: true, manualWatched: true, letterboxd: false })
})

it('excludes watched movies, uses actual diary dates once and applies ratings without a second inferred vote', async () => {
  await account()
  const titles = [film, diary, watched, candidate]
  await env.DB.batch(titles.map((m) => storeMovie(env, m, m.id, m.tmdb)))
  const ids = titles.map((m) => m.tmdb)
  await importLetterboxd(env, profile, { films: [{ id: watched.id }] })
  expect(await score(env, profile, ids)).toEqual(scoreBatch(emptyAggregate(), [film, diary, candidate], []))
  await importLetterboxd(env, profile, {
    films: [
      { ...rating, watchedDate: date },
      { id: diary.id, watchedDate: '2026-03-10' },
    ],
  })
  await refresh()
  const explicit = emptyAggregate()
  update(explicit, film, rating.score)
  const expected = scoreBatch(explicit, [candidate], [{ movie: film, score: rating.score }], undefined, [
    diary,
  ])
  expect(await score(env, profile, ids)).toEqual(expected)
  await sql(
    env,
    "INSERT INTO history_watches(profile,source,content_id,id,watched_at) VALUES(?,'nuvio',?,?,?)",
    profile,
    diary.id,
    diary.id,
    Date.parse(date),
  ).run()
  expect(await score(env, profile, ids)).toEqual(expected)
  const recent = await recentQuery(env, profile).all<{ data: string; watched_at: number }>()
  expect(recent.results.map((r) => [(JSON.parse(r.data) as Movie).id, r.watched_at])).toEqual([
    [diary.id, Date.parse('2026-03-10')],
    [film.id, Date.parse(date)],
  ])
  await importLetterboxd(env, profile, { remove: diary.id })
  expect(await lookup('nuvio')).toMatchObject([{ id: diary.id, watched: true, letterboxd: false }])
  await importLetterboxd(env, profile, { remove: film.id })
  await refresh()
  expect(await score(env, profile, ids)).toEqual(
    scoreBatch(emptyAggregate(), [film, candidate], [], undefined, [diary]),
  )
})
