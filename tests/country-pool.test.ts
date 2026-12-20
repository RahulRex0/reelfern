import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { countryPool, expandPool, pool, ProviderDelay } from '../src/providers/tmdb'

const live = { ...env, TMDB_READ_TOKEN: 'test-only' }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function discover(country: string) {
  const requests: number[] = []
  for (let step = 0; step < 4; step++) {
    const stats = { fetched: 0 }
    const ids = await countryPool(live, country, stats)
    requests.push(stats.fetched)
    if (ids) return { ids, requests }
    expect(stats.fetched).toBe(6)
  }
  throw Error('Country discovery exceeded its page budget')
}

it('keeps 300 distinct IDs per country, reusing base pages and the same UTC day’s cache', async () => {
  let now = Date.UTC(2026, 11, 14, 23, 59, 59)
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const pages: string[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    const params = new URL(input).searchParams
    const country = params.get('with_origin_country')
    if (!country) return Response.json({ results: [{ id: 9000 }] })
    const page = Number(params.get('page') ?? 1)
    pages.push(`${country}:${page}`)
    const offset = country === 'IN' ? 0 : 1000
    const results = Array.from({ length: 20 }, (_, i) => ({ id: offset + (page - 1) * 20 + i + 1 }))
    // One co-production can legitimately be discovered in both countries.
    if (page === 1) results[0].id = 1
    return Response.json({ results, page, total_pages: 100 })
  })
  const regions = ['country-IN', 'country-CA'] as const
  const base = await pool(live, [...regions], [])
  await expandPool(live, [...regions], [], base)
  expect(pages).toEqual(['IN:1', 'CA:1', 'IN:2', 'CA:2'])
  const india = await discover('IN')
  const canada = await discover('CA')
  expect(india.requests).toEqual([6, 6, 1])
  expect(canada.requests).toEqual([6, 6, 1])
  expect(india.ids).toEqual(Array.from({ length: 300 }, (_, i) => i + 1))
  expect(canada.ids).toEqual([1, ...Array.from({ length: 299 }, (_, i) => i + 1002)])
  expect(await discover('IN')).toEqual({ ids: india.ids, requests: [0] })
  expect(await discover('CA')).toEqual({ ids: canada.ids, requests: [0] })
  expect(new Set(pages).size).toBe(30)
  expect(pages).toHaveLength(30)
  now += 1000
  expect((await discover('CA')).requests).toEqual([6, 6, 3])
})

it('backfills duplicates and filtered entries up to 300 without adding a vote or language filter', async () => {
  const queries: URLSearchParams[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    const params = new URL(input).searchParams
    queries.push(params)
    const page = Number(params.get('page') ?? 1)
    const results = Array.from({ length: 20 }, (_, i) => ({ id: (page - 1) * 20 + i + 1, vote_count: 1 }))
    if (page === 2) results.splice(0, 2, { id: 1, vote_count: 1 }, { id: 0, vote_count: 1 })
    return Response.json({ results })
  })
  const { ids, requests } = await discover('JP')
  expect(requests).toEqual([6, 6, 4])
  expect(new Set(ids).size).toBe(300)
  expect(ids.at(-1)).toBe(302)
  for (const params of queries) {
    expect(params.get('with_origin_country')).toBe('JP')
    expect(params.get('sort_by')).toBe('popularity.desc')
    expect(params.has('with_original_language')).toBe(false)
    expect(params.has('vote_count.gte')).toBe(false)
  }
})

it('resumes after a rate limit and stops at the last page or an empty country', async () => {
  const pages: number[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    const params = new URL(input).searchParams
    const page = Number(params.get('page') ?? 1)
    pages.push(page)
    if (pages.length === 2) return new Response(null, { status: 429, headers: { 'Retry-After': '90' } })
    if (params.get('with_origin_country') === 'AQ') return Response.json({ results: [] })
    return Response.json({ page, total_pages: 2, results: [{ id: page }] })
  })
  await expect(discover('IN&foo=bad')).rejects.toThrow(/country/)
  await expect(discover('in')).rejects.toThrow(/country/)
  expect(pages).toEqual([])
  await expect(discover('BT')).rejects.toBeInstanceOf(ProviderDelay)
  expect(await discover('BT')).toEqual({ ids: [1, 2], requests: [1] })
  expect(await discover('AQ')).toEqual({ ids: [], requests: [1] })
  expect(pages).toEqual([1, 2, 2, 1])
})

it('stops after 20 pages even if TMDB keeps repeating the same film', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ results: [{ id: 42 }] }))
  expect(await discover('FR')).toEqual({ ids: [42], requests: [6, 6, 6, 2] })
})
