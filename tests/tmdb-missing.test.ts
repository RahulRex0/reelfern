import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { fixtureMovie } from '../src/engine/fixtures'
import { pack } from '../src/engine/semantic'
import { EMBED_DIMENSIONS } from '../src/providers/ai'
import { details, find } from '../src/providers/tmdb'
import { changes, score } from '../src/server/aggregate'
import { pickPage } from '../src/server/catalog'
import { day, sql, storeMovie, type Job, type Profile } from '../src/server/common'
import { advance } from '../src/server/jobs'
import { modelKey, neighbors } from '../src/server/semantic'
import { defaults } from '../src/shared/types'

const live = { ...env, DB: env.DB, FIXTURES: undefined, TMDB_READ_TOKEN: 'test-only' }
const movie = { ...fixtureMovie(1), overview: 'A test film.', semanticKey: 'test' }
const payload = { job: 'cache-refresh', owner: 'owner' }
const viewer = { id: 'viewer', active: 'published' } as Profile

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('retires confirmed missing films from scores, semantic neighbors and published shelves until a successful refresh', async () => {
  const now = Date.UTC(2026, 11, 15)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(
      Response.json({
        id: movie.tmdb,
        imdb_id: movie.id,
        title: movie.name,
        release_date: movie.release,
        poster_path: '/test.jpg',
      }),
    )
  vi.stubGlobal('fetch', fetcher)
  const vector = Array.from({ length: EMBED_DIMENSIONS }, (_, i) => Number(i === 0))
  await env.DB.batch([
    ...[viewer.id, 'rater'].map((id) =>
      sql(
        env,
        'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
        id,
        id,
        JSON.stringify(defaults),
      ),
    ),
    sql(env, 'INSERT INTO movies VALUES(?,?,?,?)', movie.id, movie.tmdb, JSON.stringify(movie), now + day),
    sql(
      env,
      'INSERT INTO movie_embeddings VALUES(?,?,?,?)',
      movie.id,
      modelKey,
      movie.semanticKey,
      pack(vector),
    ),
    sql(
      env,
      "INSERT INTO shelves VALUES(?,?,'for-you',?)",
      viewer.id,
      viewer.active,
      JSON.stringify([movie]),
    ),
    sql(env, "INSERT INTO items(profile,id,manual) VALUES('rater',?,9)", movie.id),
  ])
  async function refresh() {
    await sql(
      env,
      "INSERT OR REPLACE INTO jobs(id,profile,revision,phase,candidates,owner,lease) VALUES(?,?,0,'details',?,?,?)",
      payload.job,
      viewer.id,
      JSON.stringify([movie.tmdb]),
      payload.owner,
      Date.now() + day,
    ).run()
    expect(await advance(live, payload)).toBe(true)
  }
  async function visible() {
    const page = pickPage(env, viewer, defaults, 'for-you')
    return page.read(await page.query.all()).map((m) => m.id)
  }
  const related = () =>
    neighbors(env, { profile: viewer.id, candidates: '[]' } as Job, {
      sum: vector,
      mass: 1,
      total: 1,
      count: 1,
      centers: [{ vector, weight: 1 }],
    })
  const scores = async () => (await score(env, viewer.id, [movie.tmdb])).items.map((i) => i.movie.id)
  expect(await related()).toEqual([movie.tmdb])
  expect(await visible()).toEqual([movie.id])
  expect(await scores()).toEqual([movie.id])
  for (const elapsed of [1, 2]) {
    clock.mockReturnValue(now + elapsed * day)
    await refresh()
    expect(await scores()).toEqual([])
    expect(await related()).toEqual([])
    expect(await visible()).toEqual([])
    await refresh()
    expect(fetcher).toHaveBeenCalledTimes(elapsed)
  }
  const delta = await changes(env, { profile: 'rater', cursor: '' } as Job)
  await env.DB.batch(delta.writes)
  expect(
    await sql(env, "SELECT score, movie->>'name' name FROM contributions WHERE profile='rater'").first(),
  ).toEqual({ score: 9, name: movie.name })
  clock.mockReturnValue(now + 3 * day)
  await refresh()
  expect(await scores()).toEqual([movie.id])
  expect(await visible()).toEqual([movie.id])
})

it('only treats a movie detail 404 as removal, including when matching by IMDb ID', async () => {
  await storeMovie(env, movie, movie.id, movie.tmdb).run()
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ id: movie.tmdb, imdb_id: null }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ movie_results: [{ id: movie.tmdb }] }))
      .mockResolvedValueOnce(new Response(null, { status: 404 })),
  )
  await expect(details(live, movie.tmdb)).rejects.toThrow(/lookup failed/)
  expect(await details(live, movie.tmdb)).toBeNull()
  expect(await find(live, movie.id)).toBeNull()
  const cached = () => sql(env, 'SELECT data FROM movies WHERE id=?', movie.id).first<string>('data')
  expect(await cached()).toBe(JSON.stringify(movie))
  expect(await find(live, movie.id)).toBeNull()
  expect(JSON.parse((await cached()) ?? 'null')).toMatchObject({ ...movie, tmdbMissing: 1 })
})
