import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fixtureMovie } from '../src/engine/fixtures'
import { ProviderDelay, searchMovies } from '../src/providers/tmdb'
import { day, digest, random, sql } from '../src/server/common'
import type { Payload } from '../src/server/jobs'
import { defaults, type LibraryItem, type SearchResult } from '../src/shared/types'
import worker from '../src/worker'

const origin = 'https://example.test'
const token = 'synthetic-tmdb-token'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const tmdbDetail = {
  id: 550,
  imdb_id: 'tt0137523',
  title: 'Fight Club',
  original_language: 'en',
  poster_path: '/pB8BM7pdSp6B6Ih7QZ4DrQ3PmJK.jpg',
  release_date: '1999-10-15',
  runtime: 139,
  vote_count: 28000,
  vote_average: 8.4,
  popularity: 75,
  overview: 'An insomniac office worker and a soapmaker form an underground club.',
  genres: [{ name: 'Drama' }, { name: 'Thriller' }],
  production_countries: [{ iso_3166_1: 'US' }],
  origin_country: ['US'],
  credits: {
    crew: [{ job: 'Director', name: 'David Fincher', id: 7467 }],
    cast: [{ name: 'Brad Pitt' }, { name: 'Edward Norton' }],
  },
  keywords: { keywords: [{ name: 'dual identity' }] },
}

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

describe('TMDB search provider', () => {
  it('fetches movie search results with validated posters and filters adult, video, and malformed entries', async () => {
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      expect(new Request(url, init).redirect).toBe('manual')
      expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${token}`)
      const parsed = new URL(url)
      expect(parsed.pathname).toBe('/3/search/movie')
      expect(parsed.searchParams.get('query')).toBe('Fight Club')
      expect(parsed.searchParams.get('include_adult')).toBe('false')
      return Response.json({
        results: [
          {
            id: 550,
            title: 'Fight Club',
            poster_path: '/pB8BM7pdSp6B6Ih7QZ4DrQ3PmJK.jpg',
            release_date: '1999-10-15',
            original_language: 'en',
            overview: 'Underground club.',
          },
          { id: 550, title: 'Fight Club duplicate', poster_path: '/dup.jpg' },
          { id: 901, title: 'Adult Film', adult: true, poster_path: '/a.jpg' },
          { id: 902, title: 'Video Only', video: true, poster_path: '/v.jpg' },
          {
            id: 551,
            title: 'Bad Poster & Date',
            poster_path: '//evil.example/x.jpg',
            release_date: '1999-02-30',
            original_language: 'EN-US',
            overview: '',
          },
        ],
      })
    })
    vi.stubGlobal('fetch', fetcher)
    const results = await searchMovies({ ...env, TMDB_READ_TOKEN: token }, '  Fight Club  ')
    expect(results).toEqual([
      {
        tmdb: 550,
        name: 'Fight Club',
        poster: 'https://image.tmdb.org/t/p/w185/pB8BM7pdSp6B6Ih7QZ4DrQ3PmJK.jpg',
        release: '1999-10-15',
        language: 'en',
        overview: 'Underground club.',
      },
      {
        tmdb: 551,
        name: 'Bad Poster & Date',
        poster: '',
        release: '',
        language: '',
        overview: '',
      },
    ])
    expect(await searchMovies({ ...env, TMDB_READ_TOKEN: token }, 'a')).toEqual([])
  })

  it('throws ProviderDelay when TMDB rate-limits search', async () => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 429, headers: { 'Retry-After': '45' } }))
    await expect(searchMovies({ ...env, TMDB_READ_TOKEN: token }, 'Inception')).rejects.toBeInstanceOf(
      ProviderDelay,
    )
  })
})

describe('Movie search API and TMDB edit resolution', () => {
  it('requires authentication, validates queries, and searches fixture movies with posters', async () => {
    const { bindings, request } = await createSession(false)
    expect((await worker.fetch(new Request('http://localhost/api/search?q=Copper'), bindings)).status).toBe(401)
    expect((await request('/api/search?q=a')).status).toBe(400)
    expect((await request(`/api/search?q=${'x'.repeat(101)}`)).status).toBe(400)

    const res = await request('/api/search?q=Copper%20Tides')
    expect(res.status).toBe(200)
    const { results } = (await res.json()) as { results: SearchResult[] }
    expect(results.length).toBeGreaterThan(0)
    expect(results[0]).toMatchObject({
      name: expect.stringContaining('The Copper Tides'),
      poster: '/poster.svg',
      id: expect.stringMatching(/^tt\d{7,10}$/),
    })

    // Fixture edit by TMDB ID resolves and persists the movie.
    const editRes = await request('/api/edit', { tmdb: fixtureMovie(7).tmdb, score: 9 })
    expect(editRes.status).toBe(200)
    expect(await editRes.json()).toEqual({ ok: true, id: fixtureMovie(7).id, name: fixtureMovie(7).name })
    const lib = (await (await request('/api/library')).json()) as { items: LibraryItem[] }
    expect(lib.items[0]).toMatchObject({ id: fixtureMovie(7).id, name: fixtureMovie(7).name, score: 9 })
  })

  it('searches TMDB live, enriches cached IMDb IDs, and resolves & caches details on TMDB edit', async () => {
    const { request } = await createSession(true)
    const cachedMovie = fixtureMovie(2)
    await sql(
      env,
      'INSERT INTO movies VALUES(?,?,?,?)',
      cachedMovie.id,
      cachedMovie.tmdb,
      JSON.stringify(cachedMovie),
      Date.now() + day,
    ).run()

    const fetcher = vi.fn(async (url: string) => {
      const path = new URL(url).pathname
      if (path === '/3/search/movie') {
        return Response.json({
          results: [
            {
              id: 550,
              title: 'Fight Club',
              poster_path: '/pB8BM7pdSp6B6Ih7QZ4DrQ3PmJK.jpg',
              release_date: '1999-10-15',
              original_language: 'en',
              overview: 'An insomniac office worker.',
            },
            {
              id: cachedMovie.tmdb,
              title: cachedMovie.name,
              poster_path: '/cached.jpg',
              release_date: cachedMovie.release,
              original_language: cachedMovie.language,
              overview: 'Cached entry.',
            },
          ],
        })
      }
      if (path === '/3/movie/550') return Response.json(tmdbDetail)
      if (path === '/3/movie/99999') return Response.json({ ...tmdbDetail, id: 99999, imdb_id: null })
      if (path === '/3/find/tt0137523') return Response.json({ movie_results: [{ id: 550 }] })
      return new Response(null, { status: 404 })
    })
    vi.stubGlobal('fetch', fetcher)

    const searchRes = await request('/api/search?q=Fight')
    expect(searchRes.status).toBe(200)
    const { results } = (await searchRes.json()) as { results: SearchResult[] }
    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({
      tmdb: 550,
      name: 'Fight Club',
      poster: 'https://image.tmdb.org/t/p/w185/pB8BM7pdSp6B6Ih7QZ4DrQ3PmJK.jpg',
    })
    expect(results[0].id).toBeUndefined()
    // Already-cached movie carries its IMDb ID immediately.
    expect(results[1].id).toBe(cachedMovie.id)

    // Saving by TMDB ID fetches /movie/550, caches it in D1, and makes its title appear immediately in library.
    const editRes = await request('/api/edit', { tmdb: 550, score: 10 })
    expect(editRes.status).toBe(200)
    expect(await editRes.json()).toEqual({ ok: true, id: 'tt0137523', name: 'Fight Club' })
    expect(fetcher).toHaveBeenCalledTimes(2)

    const lib = (await (await request('/api/library')).json()) as { items: LibraryItem[] }
    expect(lib.items[0]).toMatchObject({ id: 'tt0137523', name: 'Fight Club', score: 10, pending: false })

    // Subsequent edit for same TMDB ID reuses D1 cache without calling TMDB again.
    const repeatEdit = await request('/api/edit', { tmdb: 550, score: 8 })
    expect(repeatEdit.status).toBe(200)
    expect(fetcher).toHaveBeenCalledTimes(2)

    // Searching by IMDb ID hits D1 cache directly without another TMDB call.
    const byImdb = await request('/api/search?q=tt0137523')
    expect(byImdb.status).toBe(200)
    expect(((await byImdb.json()) as { results: SearchResult[] }).results[0]).toMatchObject({
      tmdb: 550,
      id: 'tt0137523',
      name: 'Fight Club',
    })
    expect(fetcher).toHaveBeenCalledTimes(2)

    // Movie without IMDb ID returns 422 cleanly.
    const noImdb = await request('/api/edit', { tmdb: 99999, watched: true })
    expect(noImdb.status).toBe(422)
    expect((await request('/api/edit', { tmdb: -5, watched: true })).status).toBe(400)
  })

  it('honors TMDB rate-limit pauses and enforces per-profile search throttling', async () => {
    const { request } = await createSession(true)
    const fetcher = vi.fn(
      async () => new Response(null, { status: 429, headers: { 'Retry-After': '120' } }),
    )
    vi.stubGlobal('fetch', fetcher)

    expect((await request('/api/search?q=Inception')).status).toBe(429)
    expect(fetcher).toHaveBeenCalledTimes(1)
    // Next search sees recorded tmdb-pause without calling TMDB again.
    expect((await request('/api/search?q=Interstellar')).status).toBe(429)
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Per-profile 30/min rate limit still guards fixture search.
    const local = await createSession(false)
    for (let i = 0; i < 30; i++) expect((await local.request('/api/search?q=Valley')).status).toBe(200)
    expect((await local.request('/api/search?q=Valley')).status).toBe(429)
  })
})
