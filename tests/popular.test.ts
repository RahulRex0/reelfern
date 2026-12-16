import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fixtureMovie, popularFixtureMovies } from '../src/engine/fixtures'
import { POPULAR_PATHS, popularPage, ProviderDelay } from '../src/providers/tmdb'
import { day, digest, random, sql } from '../src/server/common'
import type { Payload } from '../src/server/jobs'
import { compareRatings } from '../src/shared/csv'
import { defaults, type LibraryItem, type PopularResponse } from '../src/shared/types'
import worker from '../src/worker'

const origin = 'https://example.test'
const token = 'synthetic-tmdb-token'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function createSession(liveMode: boolean) {
  const queue: Payload[] = []
  const bindings = {
    ...env,
    DB: env.DB,
    FIXTURES: liveMode ? undefined : 'local',
    TMDB_READ_TOKEN: liveMode ? token : undefined,
    REFRESH_WORKFLOW: { create: async (options: { params: Payload }) => queue.push(options.params) },
  } as unknown as Env
  const profile = crypto.randomUUID()
  const sid = random()
  const csrf = await digest(`csrf:${sid}`)
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,fixture,next_due) VALUES(?,?,?,?,0)',
    profile,
    profile,
    JSON.stringify(defaults),
    Number(!liveMode),
  ).run()
  await sql(env, 'INSERT INTO sessions VALUES(?,?,?)', await digest(sid), profile, Date.now() + 30 * day).run()
  const base = liveMode ? origin : 'http://localhost'
  const cookie = `__Host-reelfern=${sid}`
  const request = (path: string, body?: unknown) =>
    worker.fetch(
      new Request(new URL(path, base), {
        method: body === undefined ? 'GET' : 'POST',
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: {
          Cookie: cookie,
          Origin: base,
          'Content-Type': 'application/json',
          ...(body === undefined ? {} : { 'X-CSRF': csrf }),
        },
      }),
      bindings,
    )
  return { profile, bindings, request, queue }
}

describe('TMDB popularPage provider', () => {
  it('filters unreleased, adult, video, missing-poster, duplicate, and low-vote /movie/popular entries', async () => {
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      expect(new Request(url, init).redirect).toBe('manual')
      expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${token}`)
      const parsed = new URL(url)
      if (parsed.pathname === '/3/discover/movie') {
        return Response.json({
          results: [
            {
              id: 27205,
              title: 'Inception',
              poster_path: '/inception.jpg',
              release_date: '2010-07-15',
              original_language: 'en',
              overview: 'Dreams within dreams.',
              vote_count: 35000,
            },
            {
              id: 27205,
              title: 'Inception duplicate',
              poster_path: '/inception.jpg',
              release_date: '2010-07-15',
            },
            {
              id: 9001,
              title: 'Future Release',
              poster_path: '/future.jpg',
              release_date: '2099-01-01',
            },
            {
              id: 9002,
              title: 'No Poster',
              poster_path: null,
              release_date: '2020-01-01',
            },
            {
              id: 9003,
              title: 'Adult Film',
              adult: true,
              poster_path: '/a.jpg',
              release_date: '2020-01-01',
            },
          ],
        })
      }
      return Response.json({
        results: [
          {
            id: 550,
            title: 'Fight Club',
            poster_path: '/fc.jpg',
            release_date: '1999-10-15',
            original_language: 'en',
            overview: 'Soapmaker.',
            vote_count: 28000,
          },
          {
            id: 9999,
            title: 'Low Vote Noise',
            poster_path: '/noise.jpg',
            release_date: '2026-10-01',
            vote_count: 42,
          },
        ],
      })
    })
    vi.stubGlobal('fetch', fetcher)

    const batch0 = await popularPage({ ...env, TMDB_READ_TOKEN: token }, 0, '2026-12-15')
    expect(batch0).toEqual([
      {
        tmdb: 27205,
        name: 'Inception',
        poster: 'https://image.tmdb.org/t/p/w185/inception.jpg',
        release: '2010-07-15',
        language: 'en',
        overview: 'Dreams within dreams.',
      },
    ])

    const batch1 = await popularPage({ ...env, TMDB_READ_TOKEN: token }, 1, '2026-12-15')
    expect(batch1.map((m) => m.tmdb)).toEqual([550])
  })

  it('throws ProviderDelay on 429', async () => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 429, headers: { 'Retry-After': '30' } }))
    await expect(popularPage({ ...env, TMDB_READ_TOKEN: token }, 0, '2026-12-15')).rejects.toBeInstanceOf(
      ProviderDelay,
    )
  })
})

describe('in-app rating origin', () => {
  it('exports the latest rating screen and preserves it across watch and hide edits', async () => {
    const { request } = await createSession(false)
    const { id, tmdb } = fixtureMovie(3)
    const exported = async () => {
      const response = await request('/api/export')
      expect(response.status).toBe(200)
      const data = (await response.json()) as { overrides: Record<string, unknown>[] }
      return data.overrides[0]
    }

    expect((await request('/api/edit', { tmdb, score: 9, origin: 'popular' })).status).toBe(200)
    expect((await request('/api/edit', { id, watched: true })).status).toBe(200)
    expect((await request('/api/edit', { id, hidden: true })).status).toBe(200)
    expect(await exported()).toMatchObject({ id, manual: 9, manual_origin: 'popular', watched: 1, hidden: 1 })

    for (const [origin, score] of [['rows', 7], ['manual', 4], ['library', 10]] as const) {
      expect((await request('/api/edit', { id, score, origin })).status).toBe(200)
      expect(await exported()).toMatchObject({ id, manual: score, manual_origin: origin })
    }
    expect((await request('/api/edit', { id, score: null })).status).toBe(200)
    expect(await exported()).toMatchObject({ id, manual: null, manual_date: null, manual_origin: null })
  })

  it('keeps legacy scores and edits from older clients unattributed', async () => {
    const { profile, request } = await createSession(false)
    const id = fixtureMovie(4).id
    const current = () =>
      sql(env, 'SELECT manual,manual_origin FROM items WHERE profile=? AND id=?', profile, id).first()
    await sql(env, 'INSERT INTO items(profile,id,manual) VALUES(?,?,7)', profile, id).run()
    expect(await current()).toEqual({ manual: 7, manual_origin: null })
    expect((await request('/api/edit', { id, score: 8, origin: 'rows' })).status).toBe(200)
    expect(await current()).toEqual({ manual: 8, manual_origin: 'rows' })
    expect((await request('/api/edit', { id, score: 6 })).status).toBe(200)
    expect(await current()).toEqual({ manual: 6, manual_origin: null })
  })

  it('rejects unsupported screen labels and labels without a rating before writing', async () => {
    const { profile, request } = await createSession(false)
    const id = fixtureMovie(5).id
    for (const body of [
      { score: 8, origin: 'csv' },
      { score: 8, origin: ['rows'] },
      { score: 8, origin: null },
      { score: null, origin: 'manual' },
      { watched: true, origin: 'popular' },
      { hidden: true, origin: 'library' },
    ]) {
      expect((await request('/api/edit', { id, ...body })).status).toBe(400)
    }
    expect(await sql(env, 'SELECT 1 FROM items WHERE profile=?', profile).first()).toBeNull()
    await expect(
      sql(env, "INSERT INTO items(profile,id,manual,manual_origin) VALUES(?,?,8,'csv')", profile, id).run(),
    ).rejects.toThrow(/CHECK constraint failed/)
  })
})

describe('/api/popular and upload non-overlap', () => {
  it('serves starter popular movies in fixture mode, excludes rated/uploaded/watched titles, and paginates', async () => {
    const { bindings, request } = await createSession(false)
    expect((await worker.fetch(new Request('http://localhost/api/popular'), bindings)).status).toBe(401)
    expect((await request('/api/popular?cursor=-1')).status).toBe(400)
    expect((await request('/api/popular?cursor=99')).status).toBe(400)
    expect((await request('/api/popular?check=bad')).status).toBe(400)

    const firstRes = await request('/api/popular?cursor=0')
    expect(firstRes.status).toBe(200)
    const first = (await firstRes.json()) as PopularResponse
    expect(first.movies.length).toBe(20)
    expect(first.hasMore).toBe(true)
    expect(first.nextCursor).toBe(1)

    const topMovie = first.movies[0]
    const secondMovie = first.movies[1]
    expect(topMovie.id).toBeTruthy()
    expect(secondMovie.id).toBeTruthy()

    // Rate topMovie via /api/edit (as done from the Popular Movies box)
    const rateRes = await request('/api/edit', { tmdb: topMovie.tmdb, score: 9, origin: 'popular' })
    expect(rateRes.status).toBe(200)

    // Upload a CSV containing BOTH topMovie (different score 3/10!) AND secondMovie (7/10)
    const importRes = await request('/api/import', {
      batch: crypto.randomUUID(),
      index: 0,
      total: 1,
      ratings: [
        { id: topMovie.id, score: 3, date: '2026-12-14', kind: 'movie' },
        { id: secondMovie.id, score: 7, date: '2026-12-14', kind: 'movie' },
      ],
    })
    expect(importRes.status).toBe(200)
    const importBody = (await importRes.json()) as {
      added: number
      changed: number
      duplicate: number
      conflict: number
      manual: number
      complete: boolean
    }
    expect(importBody).toEqual({
      added: 1,
      changed: 0,
      duplicate: 0,
      conflict: 0,
      manual: 1,
      complete: true,
    })

    // Confirm library kept topMovie at 9/10 (manual) and added secondMovie at 7/10 (csv)
    const lib = (await (await request('/api/library')).json()) as { items: LibraryItem[] }
    const byId = new Map(lib.items.map((item) => [item.id, item]))
    expect(byId.get(topMovie.id as string)).toMatchObject({ score: 9, source: 'manual' })
    expect(byId.get(secondMovie.id as string)).toMatchObject({ score: 7, source: 'csv' })

    // Confirm NO overlapping CSV row was stored underneath topMovie's manual rating
    const csvRows = await sql(
      env,
      "SELECT id FROM ratings WHERE source='csv' AND id=?",
      topMovie.id,
    ).all<{ id: string }>()
    expect(csvRows.results).toHaveLength(0)
    const exported = await (await request('/api/export')).json()
    expect(exported).toMatchObject({
      overrides: [{ id: topMovie.id, manual: 9, manual_origin: 'popular' }],
    })

    // Undoing the manual rating removes the rating cleanly rather than revealing an uploaded score
    expect((await request('/api/edit', { id: topMovie.id, score: null })).status).toBe(200)
    const libAfterUndo = (await (await request('/api/library')).json()) as { items: LibraryItem[] }
    expect(libAfterUndo.items.find((item) => item.id === topMovie.id)).toBeUndefined()

    // Check /api/popular excludes secondMovie and reports it via check=...
    const refreshed = (await (
      await request(`/api/popular?cursor=0&check=${secondMovie.tmdb},${first.movies[2].tmdb}`)
    ).json()) as PopularResponse
    expect(refreshed.movies.map((m) => m.tmdb)).not.toContain(secondMovie.tmdb)
    expect(refreshed.excluded).toEqual([secondMovie.tmdb])

    // Walk all pages to confirm clean termination without duplicates
    const seen = new Set<number>()
    let cursor = 0
    let hasMore = true
    while (hasMore) {
      const page = (await (await request(`/api/popular?cursor=${cursor}`)).json()) as PopularResponse
      for (const m of page.movies) {
        expect(seen.has(m.tmdb)).toBe(false)
        seen.add(m.tmdb)
      }
      cursor = page.nextCursor
      hasMore = page.hasMore
    }
    expect(seen.size).toBe(popularFixtureMovies().length - 1)
  })

  it('treats manual ratings with null date as manual in compareRatings', () => {
    const result = compareRatings(
      [{ id: 'tt0000001', score: 5, date: '2025-01-01', kind: 'movie' }],
      [
        {
          id: 'tt0000001',
          score: 9,
          date: null,
          kind: 'movie',
          source: 'manual',
          watched: true,
          hidden: false,
          pending: false,
        },
      ],
    )
    expect(result).toEqual({ added: 0, changed: 0, duplicate: 0, conflict: 0, manual: 1 })
  })

  it('caches popular pages in D1 pools in live mode, excludes library & history watches, and respects TMDB pause', async () => {
    const userA = await createSession(true)
    const userB = await createSession(true)
    const cachedMovie = fixtureMovie(2)

    await sql(
      env,
      'INSERT INTO movies VALUES(?,?,?,?)',
      cachedMovie.id,
      cachedMovie.tmdb,
      JSON.stringify(cachedMovie),
      Date.now() + day,
    ).run()
    // User A already rated cachedMovie via CSV and watched tmdb 600 on Nuvio
    await sql(
      env,
      "INSERT INTO ratings VALUES(?,?,'csv',8,'2025-05-01','movie')",
      userA.profile,
      cachedMovie.id,
    ).run()
    await sql(
      env,
      "INSERT INTO history_watches(profile,source,content_id,id,tmdb,watched_at) VALUES(?,'nuvio','tmdb:600',NULL,600,?)",
      userA.profile,
      Date.now(),
    ).run()

    const fetcher = vi.fn(async (url: string) => {
      const parsed = new URL(url)
      if (parsed.pathname === '/3/discover/movie' && parsed.searchParams.get('page') === '1') {
        return Response.json({
          results: [
            {
              id: cachedMovie.tmdb,
              title: cachedMovie.name,
              poster_path: '/cached.jpg',
              release_date: '2020-01-01',
              original_language: 'en',
              overview: 'Already rated by user A.',
              vote_count: 5000,
            },
            {
              id: 600,
              title: 'Watched On Nuvio',
              poster_path: '/nuvio.jpg',
              release_date: '2021-01-01',
              original_language: 'en',
              overview: 'Watched on Nuvio.',
              vote_count: 4000,
            },
            ...Array.from({ length: 12 }, (_, i) => ({
              id: 700 + i,
              title: `Popular Hit ${i + 1}`,
              poster_path: `/hit${i + 1}.jpg`,
              release_date: '2022-05-01',
              original_language: 'en',
              overview: `Hit ${i + 1}.`,
              vote_count: 3000 - i * 10,
            })),
          ],
        })
      }
      return new Response(null, { status: 429, headers: { 'Retry-After': '120' } })
    })
    vi.stubGlobal('fetch', fetcher)

    // First call by User A fetches batch 0 from TMDB once and excludes cachedMovie + Nuvio watch 600.
    const resA = await userA.request(`/api/popular?cursor=0&check=${cachedMovie.tmdb},600,700`)
    expect(resA.status).toBe(200)
    const bodyA = (await resA.json()) as PopularResponse
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(bodyA.movies.map((m) => m.tmdb)).not.toContain(cachedMovie.tmdb)
    expect(bodyA.movies.map((m) => m.tmdb)).not.toContain(600)
    expect(bodyA.movies).toHaveLength(12)
    expect(bodyA.excluded).toEqual([cachedMovie.tmdb, 600])

    // Second call by User B reuses D1 pools cache with ZERO TMDB calls and gets cachedMovie enriched with IMDb ID!
    const resB = await userB.request('/api/popular?cursor=0')
    expect(resB.status).toBe(200)
    const bodyB = (await resB.json()) as PopularResponse
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(bodyB.movies[0]).toMatchObject({ tmdb: cachedMovie.tmdb, id: cachedMovie.id })
    expect(bodyB.movies).toHaveLength(14)

    // Cold batch 1 hits 429 and pauses TMDB; repeated cold batch 1 honors pause without extra fetch.
    expect((await userA.request('/api/popular?cursor=1')).status).toBe(429)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect((await userA.request('/api/popular?cursor=1')).status).toBe(429)
    expect(fetcher).toHaveBeenCalledTimes(2)

    // Cached batch 0 STILL works even while TMDB is paused!
    expect((await userB.request('/api/popular?cursor=0')).status).toBe(200)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(POPULAR_PATHS.length).toBeGreaterThanOrEqual(10)
  })
})
