import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { sql } from '../src/server/common'
import { languagePool, pool, ProviderDelay } from '../src/providers/tmdb'
import { fixtureMovie } from '../src/engine/fixtures'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const live = { ...env, TMDB_READ_TOKEN: 'test-only' }
const empty = { genres: [], seeds: [] }
const taste = { genres: [53, 18], seeds: [101, 102] }

async function discover(language: string, interests: typeof taste = empty) {
  for (let i = 0; i < 5; i++) {
    const stats = { fetched: 0 }
    const ids = await languagePool(live, language, interests, stats)
    expect(stats.fetched).toBeLessThanOrEqual(6)
    if (ids) return ids
    expect(stats.fetched).toBe(6)
  }
  throw Error('Language discovery failed to stop')
}

it('requires 200 votes only for highly rated English films on both discovery pages', async () => {
  const rated: (string | null)[][] = []
  vi.stubGlobal('fetch', async (input: string) => {
    const params = new URL(input).searchParams
    if (params.get('sort_by') === 'vote_average.desc') {
      rated.push([params.get('with_original_language'), params.get('page') ?? '1', params.get('vote_count.gte')])
    } else {
      expect(params.has('vote_count.gte')).toBe(false)
    }
    return Response.json({ results: [] })
  })
  await discover('en')
  await discover('ml')
  expect(rated).toEqual([
    ['en', '1', '200'],
    ['en', '2', '200'],
    ['ml', '1', '20'],
    ['ml', '2', '20'],
  ])
})

it('shares query pages across different tastes and expires them at UTC midnight', async () => {
  let now = Date.UTC(2026, 11, 14, 23, 59, 59)
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const urls: URL[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    urls.push(new URL(input))
    return Response.json({
      results: Array.from({ length: 20 }, (_, i) => ({
        id: urls.length * 1000 + i,
        original_language: 'ko',
        title: 'Unneeded detail',
      })),
    })
  })
  const first = await discover('ko', taste)
  expect(new Set(first).size).toBe(200)
  expect(urls).toHaveLength(10)
  expect(urls.slice(0, 8).every((url) => url.searchParams.get('with_original_language') === 'ko')).toBe(true)
  expect(urls.slice(2, 4).every((url) => url.searchParams.get('sort_by') === 'vote_average.desc')).toBe(true)
  expect(urls[4].searchParams.get('primary_release_date.lte')).toBe('2026-12-14')
  expect(urls.slice(6, 8).map((url) => url.searchParams.get('with_genres'))).toEqual(['53', '18'])
  expect(urls.slice(8).map((url) => url.pathname)).toEqual([
    '/3/movie/101/recommendations',
    '/3/movie/102/recommendations',
  ])
  expect(await discover('ko', taste)).toEqual(first)
  expect(urls).toHaveLength(10)
  const other = await discover('ko', { genres: [53, 80], seeds: [101, 103] })
  expect(urls).toHaveLength(12)
  expect(other.filter((id) => first.includes(id))).toHaveLength(160)
  const rows = (
    await sql(env, 'SELECT key,ids,expires FROM pools').all<{ key: string; ids: string; expires: number }>()
  ).results
  expect(rows).toHaveLength(12)
  expect(rows.every(({ expires }) => expires === now + 1000)).toBe(true)
  expect(JSON.stringify(rows)).not.toMatch(/Unneeded detail|test-only|profile|score/)
  now += 1000
  expect(await discover('ko', taste)).not.toEqual(first)
  expect(urls).toHaveLength(22)
  expect(urls[16].searchParams.get('primary_release_date.lte')).toBe('2026-12-15')
})

it('reuses mixed-language recommendations without counting the wrong language and fills overlap', async () => {
  const urls: URL[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input)
    urls.push(url)
    const results = Array.from({ length: 20 }, (_, i) => ({
      id: urls.length * 100 + i,
      original_language: 'fr',
    }))
    if (url.pathname.endsWith('/recommendations')) {
      results[1].original_language = 'en'
      results[2].original_language = ''
      results[3].id = 1
    }
    if (url.searchParams.has('with_genres')) results[0].id = 1
    return Response.json({ results })
  })
  const global = await pool(live, 'fr', [{ ...fixtureMovie(1), tmdb: 101 }])
  expect(global).toContain(501)
  const ids = await discover('fr', { genres: [35], seeds: [101] })
  expect(new Set(ids).size).toBe(200)
  expect(ids).toContain(500)
  expect(ids).not.toContain(501)
  expect(ids).not.toContain(502)
  expect(urls.filter((url) => url.pathname.endsWith('/recommendations')).map((url) => url.search)).toEqual([
    '',
    '?page=2',
  ])
  expect(
    urls.filter((url) => url.searchParams.has('with_genres')).map((url) => url.searchParams.get('page')),
  ).toEqual([null, '2'])
  expect(urls.at(-1)?.searchParams.get('page')).toBe('3')
})

it('stops at a sparse catalogue and retries a rate-limited page without refetching earlier pages', async () => {
  const urls: URL[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input)
    urls.push(url)
    if (urls.length === 3) return new Response(null, { status: 429, headers: { 'Retry-After': '90' } })
    return Response.json({
      page: Number(url.searchParams.get('page') ?? 1),
      total_pages: 2,
      results: [
        { id: 3, original_language: 'cy' },
        { id: 4, original_language: 'en' },
        { id: 5, release_date: '2999-01-01' },
        { id: 6, adult: true },
        { id: 7, poster_path: null },
      ],
    })
  })
  await expect(discover('cy&foo=bad')).rejects.toThrow(/language/)
  expect(urls).toHaveLength(0)
  await expect(discover('cy')).rejects.toBeInstanceOf(ProviderDelay)
  expect(urls).toHaveLength(3)
  expect(await discover('cy')).toEqual([3])
  expect(urls).toHaveLength(7)
  expect(urls[2].href).toEqual(urls[3].href)
  expect(await discover('cy')).toEqual([3])
  expect(urls).toHaveLength(7)
})

it('bounds fallback work even when TMDB repeats a page indefinitely', async () => {
  const fetch = vi.fn(async () => Response.json({ results: [{ id: 99, original_language: 'ja' }] }))
  vi.stubGlobal('fetch', fetch)
  expect(await discover('ja')).toEqual([99])
  expect(fetch.mock.calls.length).toBeLessThanOrEqual(24)
})
