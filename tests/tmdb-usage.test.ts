import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { fixtureMovie } from '../src/engine/fixtures'
import { defaults, ROWS, type RowId } from '../src/shared/types'
import { day, digest, sql, stepBudget } from '../src/server/common'
import { scheduled, type Payload } from '../src/server/jobs'
import worker, { RefreshWorkflow } from '../src/worker'
import { meter } from './meter'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function reply(url: URL) {
  const path = url.pathname.slice(2)
  if (path.startsWith('/find/')) {
    const n = Number(path.slice('/find/tt'.length))
    return Response.json({ movie_results: [{ id: fixtureMovie(n).tmdb }] })
  }
  const details = /^\/movie\/(\d+)$/.exec(path)
  if (details) {
    const m = fixtureMovie(Number(details[1]) - 8000000)
    const asNames = (names: string[]) => names.map((name) => ({ name }))
    return Response.json({
      id: m.tmdb,
      imdb_id: m.id,
      title: m.name,
      original_language: m.language,
      poster_path: '/mock.jpg',
      release_date: m.release,
      runtime: m.runtime,
      vote_count: m.votes,
      popularity: m.popularity,
      genres: asNames(m.genres),
      production_countries: m.countries.map((iso_3166_1) => ({ iso_3166_1 })),
      keywords: { keywords: asNames(m.keywords) },
      credits: {
        cast: asNames(m.cast),
        crew: m.directors.map((name, i) => ({ job: 'Director', name, id: m.directorIds?.[i] })),
      },
    })
  }
  if (path.startsWith('/person/')) return Response.json({ crew: [] })
  if (url.searchParams.has('with_original_language')) {
    // Two popular pages, two top-rated, two recent and heavily overlapping
    // genre results. Pull more popular pages to reach 200 distinct IDs.
    const offset = url.searchParams.has('vote_count.gte')
      ? 10
      : url.searchParams.has('primary_release_date.gte')
        ? 12
        : 0
    const page = Number(url.searchParams.get('page') ?? 1)
    const results = Array.from({ length: 20 }, (_, i) => {
      const movie = fixtureMovie(3001 + ((offset + page - 1) * 20 + i) * 5)
      return { id: movie.tmdb, original_language: movie.language }
    })
    return Response.json({ results, page, total_pages: 50 })
  }
  const list =
    path === '/movie/popular'
      ? 0
      : path.endsWith('recommendations')
        ? 1
        : url.searchParams.has('with_crew')
          ? 2
          : url.searchParams.has('primary_release_date.gte')
            ? 3
            : 4
  return Response.json({ results: Array.from({ length: 20 }, (_, i) => ({ id: 8002001 + list * 20 + i })) })
}

it('measures a cold import, repeat import and one scheduled day, then preserves the snapshot on a provider delay', async () => {
  let now = Date.UTC(2026, 11, 14)
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const requests = { upstream: 0, api: 0, cron: 0, workflows: 0, steps: 0, maxDB: 0, maxUpstream: 0 }
  let rateLimited = false
  vi.stubGlobal('fetch', async (url: string) => {
    requests.upstream++
    return rateLimited
      ? new Response(null, { status: 429, headers: { 'Retry-After': '180' } })
      : reply(new URL(url))
  })
  const profile = 'synthetic-profile'
  const sid = 'a'.repeat(43)
  const tvToken = 'b'.repeat(43)
  const csrf = await digest(`csrf:${sid}`)
  // Seed a signed-in, empty profile. Exclude setup and assertions from measurements.
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,next_due,token) VALUES(?,?,?,0,?)',
    profile,
    'test',
    JSON.stringify({ ...defaults, regions: ['lang-ml'], rows: Object.keys(ROWS) as RowId[] }),
    await digest(tvToken),
  ).run()
  await sql(env, 'INSERT INTO sessions VALUES(?,?,?)', await digest(sid), profile, now + 30 * day).run()
  const { db, counts } = meter(env.DB)
  const queue: Payload[] = []
  const instance = {
    ...env,
    DB: db,
    FIXTURES: undefined,
    TMDB_READ_TOKEN: 'test-only',
    REFRESH_WORKFLOW: { create: async ({ params }: { params: Payload }) => queue.push(params) },
  } as unknown as Env
  async function drain() {
    while (queue.length) {
      requests.workflows++
      expect(requests.workflows).toBeLessThan(20)
      const start = requests.upstream
      const step = {
        do: async (_name: string, ...args: unknown[]) => {
          requests.steps++
          const run = args.at(-1) as () => Promise<unknown>
          const dbStart = counts.calls
          const value = await run()
          requests.maxDB = Math.max(requests.maxDB, counts.calls - dbStart)
          expect(requests.maxDB).toBeLessThanOrEqual(50)
          return value
        },
      }
      // Exercise the real Workflow loop with in-process step and create doubles.
      await Reflect.apply(RefreshWorkflow.prototype.run, { env: instance }, [
        { payload: queue.shift() },
        step,
      ])
      requests.maxUpstream = Math.max(requests.maxUpstream, requests.upstream - start)
      expect(requests.upstream - start).toBeLessThanOrEqual(50)
    }
  }
  function report(label: string) {
    const result = { ...counts, ...requests }
    console.info(label, JSON.stringify(result))
    Object.assign(counts, { reads: 0, writes: 0, statements: 0, calls: 0 })
    Object.assign(requests, {
      upstream: 0,
      api: 0,
      cron: 0,
      workflows: 0,
      steps: 0,
      maxDB: 0,
      maxUpstream: 0,
    })
    return result
  }
  const scores: number[] = [...Array(56).fill(10), 9, 7, 2, 1, 1, 1]
  const ratings = scores.map((score, i) => ({
    id: fixtureMovie(i + 1).id,
    kind: 'movie',
    score,
    date: '2025-11-22',
  }))
  async function upload() {
    const batch = crypto.randomUUID()
    for (const index of [0, 1]) {
      const request = new Request('https://example.test/api/import', {
        method: 'POST',
        headers: {
          Origin: 'https://example.test',
          Cookie: `__Host-reelfern=${sid}`,
          'X-CSRF': csrf,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ batch, index, total: 2, ratings: ratings.slice(index * 40, index * 40 + 40) }),
      })
      requests.api++
      const response = await worker.fetch(request, instance)
      expect(response.status).toBe(200)
    }
    await drain()
  }
  const current = () =>
    sql(env, 'SELECT active,last_update,retry_at,error FROM profiles WHERE id=?', profile).first<{
      active: string
      last_update: number
      retry_at: number
      error: string
    }>()
  await upload()
  const cold = report('cold')
  const discoveryRequests = 12 + 4 + 2 + 1 + 4 // base, top/recent, genres, uncached related, backfill
  expect(cold.upstream).toBe(62 * 2 + discoveryRequests + 100 + 200)
  expect(cold.writes).toBeGreaterThan(62)
  const first = await current()
  expect(first?.error).toBeNull()
  expect(first?.active).toBeTruthy()
  expect(
    await sql(
      env,
      'SELECT count(*) n FROM shelves WHERE profile=? AND version=?',
      profile,
      first?.active,
    ).first('n'),
  ).toBe(7)
  await upload()
  const warm = report('repeat')
  expect(warm.upstream).toBe(0)
  expect(warm.workflows).toBe(1)
  expect(warm.steps).toBeLessThanOrEqual(5)
  expect(warm.writes).toBeLessThan(cold.writes)
  const second = await current()
  expect(second?.active).not.toBe(first?.active)
  async function tick(hours: number) {
    now += hours * 3600000
    requests.cron++
    await scheduled(instance)
    await drain()
  }
  for (let i = 0; i < 24; i++) await tick(1)
  const normal = report('day')
  expect(normal.upstream).toBe(discoveryRequests)
  expect(normal.cron).toBe(24)
  expect(normal.workflows).toBe(2)
  expect(normal.steps).toBeLessThanOrEqual(12)
  const published = await current()
  expect(published?.active).not.toBe(second?.active)
  expect(published?.last_update).toBe(now)

  const catalog = await worker.fetch(
    new Request(`https://example.test/a/${tvToken}/catalog/movie/for-you.json`),
    instance,
  )
  requests.api++
  expect(catalog.status).toBe(200)
  expect(((await catalog.json()) as { metas: unknown[] }).metas).toHaveLength(20)
  expect(report('first tv row')).toMatchObject({ upstream: 0, writes: 1, workflows: 0, steps: 0 })
  await worker.fetch(new Request(`https://example.test/a/${tvToken}/catalog/movie/for-you.json`), instance)
  expect(report('repeat tv row')).toMatchObject({
    upstream: 0,
    writes: 0,
    statements: 2,
    workflows: 0,
    steps: 0,
  })

  rateLimited = true
  await tick(24)
  const paused = await current()
  expect(paused?.active).toBe(published?.active)
  expect(paused?.last_update).toBe(published?.last_update)
  expect(paused?.retry_at).toBeGreaterThanOrEqual(now + 180000)
  expect(paused?.error).toMatch(/rate limit/i)
  const calls = requests.upstream
  await tick(0)
  expect(requests.upstream).toBe(calls)
  rateLimited = false
  await tick(1)
  const resumed = await current()
  expect(resumed?.active).not.toBe(published?.active)
  expect(resumed?.error).toBeNull()

  const nextDay = Math.floor(now / day) + 1
  await sql(
    env,
    'INSERT OR REPLACE INTO counters VALUES(?,?,?)',
    `steps:${nextDay}`,
    stepBudget,
    (nextDay + 1) * day,
  ).run()
  const beforeQuota = requests.upstream
  await tick(24)
  const deferred = await current()
  expect(deferred?.active).toBe(resumed?.active)
  expect(deferred?.retry_at).toBe((nextDay + 1) * day)
  expect(requests.upstream).toBe(beforeQuota)
})
