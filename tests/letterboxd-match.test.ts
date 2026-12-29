import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fixtureMovie } from '../src/engine/fixtures'
import { day, mutationBudget, pauseTmdb, spend, sql, tmdbPausedUntil } from '../src/server/common'
import { matchLetterboxd } from '../src/server/letterboxd-match'

const live = () => ({ ...env, DB: env.DB, TMDB_READ_TOKEN: 'synthetic-tmdb-token', FIXTURES: undefined })
const query = { name: 'ദൃശ്യം', year: 2013 }
const film = {
  title: 'Drishyam',
  original_title: query.name,
  release_date: '2013-12-19',
  id: 501,
  imdb_id: 'tt0000501',
  poster_path: '/drishyam.jpg',
}
const match = (films: unknown[], profile = 'p') => matchLetterboxd(live(), profile, { films })

afterEach(() => vi.unstubAllGlobals())

describe('Letterboxd matching', () => {
  it('sends short and long movie titles intact and never forwards private import fields', async () => {
    const titles = ['M', 'Ab'.repeat(100)]
    const fetcher = vi.fn(async (_url: string) => Response.json({ results: [] }))
    vi.stubGlobal('fetch', fetcher)
    await match(titles.map((name) => ({ name, year: 1931, score: 4, review: 'private' })))
    const queries = fetcher.mock.calls.map(([url]) => new URL(url).searchParams)
    expect(queries.map((params) => params.get('query')).sort()).toEqual([...titles].sort())
    for (const params of queries)
      expect([...params.keys()].sort()).toEqual(['include_adult', 'page', 'primary_release_year', 'query'])
  })

  it('resolves exact original titles only, stores public details, and reuses caches across imports', async () => {
    const fetcher = vi.fn(async (url: string) => {
      const { pathname, searchParams } = new URL(url)
      if (pathname === '/3/search/movie') {
        expect(searchParams.get('query')).toBe(query.name)
        expect(searchParams.get('primary_release_year')).toBe('2013')
        expect(searchParams.get('include_adult')).toBe('false')
        return Response.json({
          results: [
            { ...film, id: 502, release_date: '2015-07-31' },
            { ...film, id: 503, original_title: `${query.name} 2` },
            { ...film, id: 504, adult: true },
            { ...film, id: 505, video: true },
            film,
            film,
          ],
        })
      }
      expect(pathname).toBe('/3/movie/501')
      return Response.json(film)
    })
    vi.stubGlobal('fetch', fetcher)
    const { matches } = await match([query, { name: query.name, year: null }, query])
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(matches[0]).toEqual([
      {
        id: film.imdb_id,
        name: film.title,
        year: 2013,
        poster: 'https://image.tmdb.org/t/p/w500/drishyam.jpg',
      },
    ])
    expect(matches[1]).toEqual([])
    expect(matches[2]).toEqual(matches[0])
    const saved = await sql(env, 'SELECT data FROM movies WHERE id=?', film.imdb_id).first<string>('data')
    expect(JSON.parse(saved ?? '')).toMatchObject({ id: film.imdb_id, tmdb: film.id, name: film.title })
    expect(JSON.stringify((await sql(env, 'SELECT * FROM pools').all()).results)).not.toContain(query.name)
    expect(await sql(env, 'SELECT id FROM items').first()).toBeNull()
    await pauseTmdb(env, 60_000)
    expect(await match([query], 'another-profile')).toEqual({ matches: [matches[0]] })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('preserves ambiguity, including a search with unresolvable IMDb IDs or additional pages', async () => {
    const other = {
      ...film,
      id: 502,
      imdb_id: 'tt0000502',
      runtime: 95,
      credits: { crew: [{ job: 'Director', name: 'Mira Linden' }] },
    }
    const fetcher = vi.fn(async (url: string) => {
      const { pathname, searchParams } = new URL(url)
      if (pathname === '/3/search/movie') {
        const title = searchParams.get('query')
        if (title === 'Partial') return Response.json({ total_pages: 2, results: [{ ...film, title }] })
        if (title === 'Broken')
          return Response.json({
            results: [
              { ...film, title },
              { ...film, id: 503, title },
            ],
          })
        return Response.json({ results: [film, other] })
      }
      return Response.json(
        pathname.endsWith('/503')
          ? { ...film, id: 503, imdb_id: null }
          : pathname.endsWith('/502')
            ? other
            : film,
      )
    })
    vi.stubGlobal('fetch', fetcher)
    const { matches } = await match([query, { ...query, name: 'Partial' }, { ...query, name: 'Broken' }])
    expect(matches[0].map((m) => m.id)).toEqual([film.imdb_id, other.imdb_id])
    expect(matches[0][1]).toMatchObject({ director: 'Mira Linden', runtime: 95, release: film.release_date })
    expect(matches.slice(1)).toEqual([[], []])
    expect(fetcher).toHaveBeenCalledTimes(6)
  })

  it('keeps a 404 unmatched on retry even when old details remain for prior ratings', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ results: [film] }))
      .mockResolvedValueOnce(Response.json(film))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json(film))
    vi.stubGlobal('fetch', fetcher)
    const original = await match([query])
    expect(original.matches[0][0].id).toBe(film.imdb_id)
    const expire = () => sql(env, 'UPDATE movies SET expires=0 WHERE tmdb=?', film.id).run()
    for (const attempts of [3, 4]) {
      await expire()
      expect(await match([query])).toEqual({ matches: [[]] })
      expect(await match([query, { ...query, tmdb: film.id }])).toEqual({ matches: [[], []] })
      expect(fetcher).toHaveBeenCalledTimes(attempts)
    }
    await expire()
    expect(await match([query])).toEqual(original)
    expect(fetcher).toHaveBeenCalledTimes(5)
  })

  it('stores explicit selections without changing automatic title matches', async () => {
    const fetcher = vi.fn(async (url: string) =>
      new URL(url).pathname.endsWith('/501') ? Response.json(film) : Response.json({ results: [] }),
    )
    vi.stubGlobal('fetch', fetcher)
    const title = { name: 'Different title', year: 2020 }
    expect((await match([{ ...title, tmdb: 501 }])).matches[0][0].id).toBe(film.imdb_id)
    expect(await match([title])).toEqual({ matches: [[]] })
    expect(await match([title])).toEqual({ matches: [[]] })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('makes failed detail batches resumable without another search or lost retry delays', async () => {
    const fetcher = vi.fn(async (url: string) =>
      new URL(url).pathname.endsWith('/501')
        ? new Response(null, { status: 429, headers: { 'Retry-After': '90' } })
        : Response.json({ results: [film] }),
    )
    vi.stubGlobal('fetch', fetcher)
    await expect(match([query])).rejects.toMatchObject({ status: 429 })
    expect(await tmdbPausedUntil(env)).toBeGreaterThan(Date.now() + 80_000)
    await expect(match([query])).rejects.toMatchObject({ status: 429 })
    expect(fetcher).toHaveBeenCalledTimes(2)
    await sql(env, "DELETE FROM counters WHERE key='tmdb-pause'").run()
    fetcher.mockResolvedValue(Response.json(film))
    expect((await match([query])).matches[0][0].id).toBe(film.imdb_id)
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('rejects bad inputs and reserves capacity before provider work', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    for (const films of [
      [],
      Array(9).fill(query),
      [null],
      [{}],
      [{ ...query, year: '2013' }],
      [{ ...query, tmdb: -1 }],
      [{ ...query, name: ' ' }],
      [{ ...query, name: 'x'.repeat(201) }],
    ]) {
      await expect(match(films)).rejects.toMatchObject({ status: 400 })
    }
    await spend(env, 'lb-match:p', 600, 60_000, 600)
    await expect(match([query])).rejects.toMatchObject({ status: 429 })
    await spend(env, 'mutations', mutationBudget, day, mutationBudget)
    await expect(match([query], 'other')).rejects.toMatchObject({ status: 429 })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('uses offline fixtures and stores details for imported TV rows', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const local = { ...live(), FIXTURES: 'local' }
    const { matches } = await matchLetterboxd(local, 'p', {
      films: [
        { name: 'Valley of Glass · 1', year: 1990 },
        { name: 'Valley of Glass · 1', year: 2013 },
        { name: 'Unknown', year: null, tmdb: fixtureMovie(2).tmdb },
      ],
    })
    expect(matches.map((arr) => arr.map((m) => m.id))).toEqual([
      [fixtureMovie(1).id],
      [],
      [fixtureMovie(2).id],
    ])
    expect((await sql(env, 'SELECT id FROM movies WHERE data IS NOT NULL').all()).results).toHaveLength(2)
    expect(fetcher).not.toHaveBeenCalled()
  })
})
