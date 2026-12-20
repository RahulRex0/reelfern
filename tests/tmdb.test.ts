import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { fixtureMovie } from '../src/engine/fixtures'
import { details, directorPool, expandPool, find, pool, ProviderDelay } from '../src/providers/tmdb'

const token = 'synthetic-test-value'
const live = { ...env, DB: env.DB, TMDB_READ_TOKEN: token }
const movie = {
  id: 77,
  imdb_id: 'tt0040001',
  title: 'Waterline',
  original_language: 'ml',
  poster_path: '/demo.jpg',
  release_date: '2025-02-10',
  runtime: 124,
  vote_count: 21,
  popularity: 0.5,
  genres: [{ name: 'Drama' }],
  production_countries: [{ iso_3166_1: 'IN' }],
  belongs_to_collection: { name: 'Harbor' },
  credits: {
    crew: [
      { job: 'Director', name: 'Ember Tide', id: 78 },
      { job: 'Writer', name: 'Fin Quill', id: 80 },
    ],
    cast: Array.from({ length: 50 }, (_, i) => ({ name: `Actor ${i}` })),
  },
  keywords: { keywords: [{ name: 'shipwreck' }] },
}
afterEach(() => vi.unstubAllGlobals())

it('uses a bearer header with a verified movie lookup and bounded detail fields', async () => {
  const fetcher = vi.fn(async (path: string, options: RequestInit) => {
    expect(new Request(path, options).redirect).toBe('manual')
    expect(new Headers(options.headers).get('Authorization')).toBe(`Bearer ${token}`)
    expect(path).not.toContain(token)
    if (path === 'https://api.themoviedb.org/3/find/tt0040001?external_source=imdb_id')
      return Response.json({ movie_results: [{ id: 77 }], tv_results: [{ id: 95 }] })
    expect(path).toBe('https://api.themoviedb.org/3/movie/77?append_to_response=credits,keywords,release_dates')
    return Response.json(movie)
  })
  vi.stubGlobal('fetch', fetcher)
  const matched = await find(live, movie.imdb_id)
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(matched).toMatchObject({
    id: movie.imdb_id,
    tmdb: 77,
    name: movie.title,
    release: movie.release_date,
    genres: ['Drama'],
    keywords: ['shipwreck'],
    directors: ['Ember Tide'],
    directorIds: [78],
    runtime: 124,
    votes: 21,
    popularity: 0.5,
    language: 'ml',
    countries: ['IN'],
    collection: 'Harbor',
    poster: 'https://image.tmdb.org/t/p/w500/demo.jpg',
  })
  expect(matched?.cast).toHaveLength(6)
})

it('rejects malformed requests and keeps unresolved, ambiguous and mismatched lookups pending', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ movie_results: [], tv_results: [{ id: 1 }] }))
    .mockResolvedValueOnce(Response.json({ movie_results: [{ id: 1 }, { id: 2 }] }))
    .mockResolvedValueOnce(Response.json({ movie_results: [{ id: 77 }] }))
    .mockResolvedValueOnce(Response.json({ ...movie, imdb_id: 'tt0010000' }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ ...movie, imdb_id: null }))
    .mockResolvedValueOnce(
      Response.json({ ...movie, poster_path: '//untrusted.example/path', release_date: '2025-02-30' }),
    )
  vi.stubGlobal('fetch', fetcher)
  expect(await find(live, 'http://localhost')).toBeNull()
  expect(await details(live, -1)).toBeNull()
  await expect(pool(live, 'en&foo=evil', [])).rejects.toThrow()
  await expect(details({ ...live, TMDB_READ_TOKEN: undefined }, 77)).rejects.toThrow(/credentials/)
  expect(fetcher).not.toHaveBeenCalled()
  for (let i = 0; i < 3; i++) expect(await find(live, movie.imdb_id)).toBeNull()
  expect(await details(live, 77)).toBeNull()
  expect(await details(live, 77)).toBeNull()
  expect(await details(live, 77)).toMatchObject({ poster: '', release: '', id: movie.imdb_id })
})

it('rejects oversized, invalid or failing responses and omits sensitive error text', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response('truncated JSON'))
    .mockResolvedValueOnce(new Response('{}', { headers: { 'Content-Length': '80000000' } }))
    .mockResolvedValueOnce(Response.json({ ...movie, oversized: '0'.repeat(1024 * 1024) }))
    .mockRejectedValueOnce(new Error('fetch failure with sensitive content'))
  vi.stubGlobal('fetch', fetcher)
  for (let i = 0; i < 5; i++) await expect(details(live, 77)).rejects.toThrow(/^TMDB lookup failed\.$/)
  expect(fetcher).toHaveBeenCalledTimes(5)
})

it('stops on 429, honors both Retry-After forms and leaves good cached lists intact', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ results: [{ id: 100 }] }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '95' } }))
    .mockResolvedValueOnce(
      new Response(null, {
        status: 503,
        headers: { 'Retry-After': new Date(Date.now() + 30000).toUTCString() },
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
  vi.stubGlobal('fetch', fetcher)
  await expect(pool(live, 'ml', [])).rejects.toMatchObject({ retryAfter: 95000 })
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(await env.DB.prepare('SELECT count(*) AS n FROM pools').first('n')).toBe(1)
  const pause = await pool(live, 'ml', []).catch((error) => error)
  expect(pause).toBeInstanceOf(ProviderDelay)
  expect(pause.retryAfter).toBeGreaterThan(25000)
  expect(pause.retryAfter).toBeLessThanOrEqual(30000)
  expect(fetcher.mock.calls[2][0]).toBe(fetcher.mock.calls[1][0])
  await expect(details(live, 77)).rejects.toMatchObject({ retryAfter: 60000 })
})

it('interleaves six sources, deduplicates and reuses fresh D1 entries across profiles', async () => {
  const paths: URL[] = []
  const fetcher = vi.fn(async (url: string) => {
    const offset = paths.length * 100
    paths.push(new URL(url))
    return Response.json({
      results: [
        { id: 9999, adult: true },
        { id: 9000, video: true },
        { id: 7000 },
        ...Array.from({ length: 17 }, (_, i) => ({ id: offset + i + 1 })),
      ],
    })
  })
  vi.stubGlobal('fetch', fetcher)
  const favorites = [fixtureMovie(1), fixtureMovie(2), fixtureMovie(6)]
  const first = await pool(live, 'ml', favorites)
  expect(paths).toHaveLength(6)
  expect(paths[0].pathname).toBe('/3/movie/popular')
  expect(paths[1].searchParams.get('vote_count.gte')).toBe('150')
  expect(paths[2].searchParams.get('primary_release_date.lte')).toBe(new Date().toISOString().slice(0, 10))
  expect(paths[3].searchParams.get('with_original_language')).toBe('ml')
  expect(paths[4].pathname).toBe(`/3/movie/${favorites[0].tmdb}/recommendations`)
  expect(paths[5].searchParams.get('with_crew')).toBe('800|801')
  expect(first).toHaveLength(103)
  expect(new Set(first).size).toBe(103)
  expect(first.slice(0, 7)).toEqual([7000, 1, 101, 201, 301, 401, 501])
  expect(await pool(live, 'ml', favorites)).toEqual(first)
  expect(paths).toHaveLength(6)
  await pool(live, 'ta', favorites)
  expect(paths).toHaveLength(7)
  await env.DB.prepare("UPDATE pools SET expires=0 WHERE key='discovery:2:/movie/popular'").run()
  await pool(live, 'ml', [])
  expect(paths).toHaveLength(8)
  expect(paths[7].pathname).toBe('/3/movie/popular')
})

it('rejects redirects without forwarding application credentials in workerd', async () => {
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const request = new Request(url, init)
    expect(request.redirect).toBe('manual')
    return new Response(null, { status: 302, headers: { Location: 'https://invalid.example/' } })
  })
  vi.stubGlobal('fetch', fetcher)
  await expect(details(live, 77)).rejects.toThrow('TMDB lookup failed.')
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('skips regional discovery on both passes when no region is selected', async () => {
  const paths: string[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    paths.push(url)
    return Response.json({ results: [{ id: 77 }] })
  })
  const favorites = [fixtureMovie(1)]
  const ids = await pool(live, [], favorites)
  expect(await expandPool(live, [], favorites, ids)).toEqual([77])
  expect(paths.some((url) => url.includes('page=2'))).toBe(true)
  expect(paths.some((url) => /with_original_language|with_origin_country/.test(url))).toBe(false)
})

it('fetches each selected region separately and keeps country distinct from language and production', async () => {
  const paths: string[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    paths.push(url)
    return Response.json(
      url.includes('/movie/77?') ? { ...movie, origin_country: ['SG'] } : { results: [{ id: 77 }] },
    )
  })
  const ids = await pool(live, ['lang-ml', 'lang-ta', 'country-IN', 'country-KR'], [])
  expect(ids).toEqual([77])
  expect(paths).toContain(
    'https://api.themoviedb.org/3/discover/movie?with_origin_country=KR&sort_by=popularity.desc',
  )
  expect(paths).toContain(
    'https://api.themoviedb.org/3/discover/movie?with_original_language=ta&sort_by=popularity.desc',
  )
  expect(paths.length).toBe(7)
  await pool(live, ['country-IN'], [])
  expect(paths.length).toBe(7)
  expect(await details(live, 77)).toMatchObject({ language: 'ml', countries: ['IN'], origins: ['SG'] })
})

it('keeps all first pages and expands four regions, releases and related films within the request budget', async () => {
  const paths: URL[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    const start = 20 * paths.length
    paths.push(new URL(url))
    return Response.json({ results: Array.from({ length: 20 }, (_, i) => ({ id: start + i + 1 })) })
  })
  const favorites = [fixtureMovie(1)]
  const regions = ['lang-ta', 'lang-hi', 'country-IN', 'country-KR'] as const
  const first = await pool(live, [...regions], favorites)
  expect(paths).toHaveLength(9)
  expect(first).toHaveLength(180)
  const second = await expandPool(live, [...regions], favorites, first)
  expect(paths).toHaveLength(15)
  expect(second.slice(0, 180)).toEqual(first)
  expect(new Set(second).size).toBe(300)
  const pages = paths.slice(9)
  expect(pages.every((url) => url.searchParams.get('page') === '2')).toBe(true)
  expect(pages.filter((u) => u.searchParams.has('with_original_language'))).toHaveLength(2)
  expect(pages.filter((u) => u.searchParams.has('with_origin_country'))).toHaveLength(2)
  expect(pages[0].searchParams.has('primary_release_date.gte')).toBe(true)
  expect(pages.at(-1)?.pathname).toBe(`/3/movie/${favorites[0].tmdb}/recommendations`)
  expect(await expandPool(live, [...regions], favorites, first)).toEqual(second)
  await expect(expandPool(live, ['country-IN&x=1'], favorites, first)).rejects.toThrow()
  expect(paths).toHaveLength(15)
})

it('only adds released, non-adult film directing credits for recurring favorites and caches them', async () => {
  const paths: URL[] = []
  vi.stubGlobal('fetch', async (path: string) => {
    paths.push(new URL(path))
    const movie = { job: 'Director', release_date: '2020-01-01', poster_path: '/synthetic.jpg' }
    return Response.json({
      crew: [
        { ...movie, id: 1 },
        { ...movie, id: 2, job: 'Writer' },
        { ...movie, id: 3, adult: true },
        { ...movie, id: 4, video: true },
        { ...movie, id: 5, release_date: '2999-10-12' },
        { ...movie, id: 6, release_date: '' },
        { ...movie, id: 7, poster_path: null },
        { ...movie, id: 8 },
        { ...movie, id: 8 },
        { ...movie, id: -1 },
      ],
      cast: [{ ...movie, id: 9 }],
    })
  })
  const a = { ...fixtureMovie(1), directorIds: [24, 24, 30] }
  const b = { ...fixtureMovie(2), directorIds: [24, 40] }
  expect(await directorPool(live, [a, a], [1])).toEqual([1])
  expect(paths).toHaveLength(0)
  expect(await directorPool(live, [a, b], [1])).toEqual([1, 8])
  expect(await directorPool(live, [b, a], [1])).toEqual([1, 8])
  expect(paths.map((p) => p.pathname)).toEqual(['/3/person/24/movie_credits'])
})

it('balances three recurring directors and caps the combined candidate list at 340', async () => {
  const paths: string[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    paths.push(new URL(url).pathname)
    const start = 1000 * paths.length
    return Response.json({
      crew: Array.from({ length: 110 }, (_, i) => ({
        id: start + i,
        job: 'Director',
        release_date: '2010-12-01',
        vote_count: i,
      })),
    })
  })
  const favorites = [
    { ...fixtureMovie(1), directorIds: [9, 8, 7, 6] },
    { ...fixtureMovie(2), directorIds: [7, 8, 6, 9] },
    { ...fixtureMovie(3), directorIds: [9] },
  ]
  const base = Array.from({ length: 300 }, (_, i) => i + 1)
  const ids = await directorPool(live, favorites, base)
  expect(paths).toEqual([
    '/3/person/9/movie_credits',
    '/3/person/6/movie_credits',
    '/3/person/7/movie_credits',
  ])
  expect(ids).toHaveLength(340)
  expect(ids.slice(300, 303)).toEqual([1109, 2109, 3109])
  expect(await directorPool(live, favorites, [])).toHaveLength(60)
  expect(paths).toHaveLength(3)
})

it('keeps earlier candidates when optional pages or credits are missing and stops promptly on a provider pause', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '12' } }))
    .mockResolvedValueOnce(Response.json({ results: [{ id: 9 }, { id: 1 }] }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
  vi.stubGlobal('fetch', fetcher)
  const favorites = [fixtureMovie(1), fixtureMovie(6)]
  await expect(expandPool(live, ['lang-ml'], favorites, [1])).rejects.toMatchObject({ retryAfter: 12000 })
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(await expandPool(live, ['lang-ml'], favorites, [1])).toEqual([1, 9])
  expect(await directorPool(live, favorites, [1, 9])).toEqual([1, 9])
  expect(fetcher).toHaveBeenCalledTimes(5)
})

it('parses TMDB status and release_dates into homeRelease, theatricalRelease, and premiereOnly', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        ...movie,
        status: 'Released',
        release_date: '2026-12-15',
        release_dates: {
          results: [
            {
              iso_3166_1: 'US',
              release_dates: [
                { type: 1, release_date: '2026-12-02T00:00:00.000Z' },
                { type: 3, release_date: '2026-12-18T00:00:00.000Z' },
              ],
            },
          ],
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ...movie,
        status: 'Released',
        release_date: '2026-12-15',
        release_dates: {
          results: [
            {
              iso_3166_1: 'US',
              release_dates: [{ type: 4, release_date: '2026-12-15T00:00:00.000Z' }],
            },
          ],
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ...movie,
        status: 'Post Production',
        release_date: '2026-12-02',
        release_dates: {
          results: [
            {
              iso_3166_1: 'FR',
              release_dates: [{ type: 1, release_date: '2026-12-02T00:00:00.000Z' }],
            },
          ],
        },
      }),
    )
  vi.stubGlobal('fetch', fetcher)

  expect(await details(live, 77)).toMatchObject({
    status: 'Released',
    homeRelease: '',
    theatricalRelease: '2026-12-18',
    premiereOnly: undefined,
  })
  expect(await details(live, 77)).toMatchObject({
    status: 'Released',
    homeRelease: '2026-12-15',
    premiereOnly: undefined,
  })
  expect(await details(live, 77)).toMatchObject({
    status: 'Post Production',
    homeRelease: '',
    premiereOnly: true,
  })
})
