import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { day, sql } from '../src/server/common'
import { dispatch, type Payload } from '../src/server/jobs'
import {
  defaults,
  regionOf,
  shelfKey,
  type Preferences,
  type RowId,
  type SavedPick,
} from '../src/shared/types'
import { RefreshWorkflow } from '../src/worker'
import { meter } from './meter'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('measures four independent country pools across cold, shared and next-day refreshes', async () => {
  let now = Date.UTC(2026, 11, 15)
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const countries = ['IN', 'JP', 'CA', 'BR']
  const allRows: RowId[] = ['for-you', 'language', 'country-JP', 'country-CA', 'country-BR']
  const base = (code: string) => (countries.indexOf(code) + 1) * 1_000_000
  const globalFilm = 9_000_001
  const wrongOrigin = base('JP') + 300

  async function refresh(profile: string, rows = allRows, hidden?: number) {
    const prefs: Preferences = {
      ...defaults,
      regions: countries.map((code) => `country-${code}` as const),
      rows,
    }
    await sql(
      env,
      'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
      profile,
      profile,
      JSON.stringify(prefs),
    ).run()
    if (hidden)
      await sql(env, 'INSERT INTO items(profile,id,hidden) VALUES(?,?,1)', profile, `tt${hidden}`).run()

    const pages: Record<string, number[]> = {}
    const details: number[] = []
    const calls = { upstream: 0, globalPages: 0, workflows: 0, steps: 0, maxDB: 0, maxUpstream: 0 }
    vi.stubGlobal('fetch', async (input: string) => {
      calls.upstream++
      const url = new URL(input)
      const detail = /^\/3\/movie\/(\d+)$/.exec(url.pathname)
      if (detail) {
        const id = Number(detail[1])
        details.push(id)
        // Both outsiders would outrank every Indian pick if country pools leaked.
        const inGlobalList = id >= globalFilm
        const outsider = id === globalFilm || id === wrongOrigin
        return Response.json({
          id,
          imdb_id: `tt${id}`,
          title: `Film ${id}`,
          original_language: 'hi',
          origin_country: [
            inGlobalList || id === wrongOrigin ? 'IN' : countries[Math.floor(id / 1_000_000) - 1],
          ],
          release_date: '2020-01-01',
          poster_path: '/mock.jpg',
          popularity: outsider ? 1_000_000 : inGlobalList ? 1 : id % 1_000_000,
          vote_count: 500,
        })
      }
      const code = url.searchParams.get('with_origin_country')
      if (!code) {
        const first = globalFilm + calls.globalPages * 20
        calls.globalPages++
        return Response.json({ results: Array.from({ length: 20 }, (_, i) => ({ id: first + i })) })
      }
      const page = Number(url.searchParams.get('page') ?? 1)
      pages[code] ??= []
      pages[code].push(page)
      const results = Array.from({ length: 20 }, (_, i) => ({ id: base(code) + (page - 1) * 20 + i + 1 }))
      return Response.json({ results, page, total_pages: 50 })
    })

    const { db, counts } = meter(env.DB)
    const queue: Payload[] = []
    const live = {
      ...env,
      DB: db,
      FIXTURES: undefined,
      TMDB_READ_TOKEN: 'test-only',
      REFRESH_WORKFLOW: { create: async ({ params }: { params: Payload }) => queue.push(params) },
    } as unknown as Env
    expect(await dispatch(live, profile)).toBe(true)
    while (queue.length) {
      calls.workflows++
      expect(calls.workflows).toBeLessThan(50)
      const start = calls.upstream
      const step = {
        do: async (_name: string, ...args: unknown[]) => {
          const run = args.at(-1) as () => Promise<unknown>
          const before = calls.upstream
          const dbStart = counts.calls
          const result = await run()
          calls.maxDB = Math.max(calls.maxDB, counts.calls - dbStart)
          expect(calls.maxDB).toBeLessThanOrEqual(50)
          expect(calls.upstream - before).toBeLessThanOrEqual(calls.steps ? 6 : 9)
          calls.steps++
          return result
        },
      }
      await Reflect.apply(RefreshWorkflow.prototype.run, { env: live }, [{ payload: queue.shift() }, step])
      calls.maxUpstream = Math.max(calls.maxUpstream, calls.upstream - start)
      expect(calls.maxUpstream).toBeLessThanOrEqual(50)
    }
    console.info(profile, JSON.stringify({ ...counts, ...calls, details: details.length }))

    const published = await sql(
      env,
      'SELECT row,picks FROM shelves s JOIN profiles p ON s.profile=p.id AND s.version=p.active WHERE p.id=?',
      profile,
    ).all<{ row: string; picks: string }>()
    expect(published.results).toHaveLength(rows.length)
    for (const row of rows) {
      const shelf = published.results.find((s) => s.row === shelfKey(row, prefs))
      const picks: SavedPick[] = JSON.parse(shelf?.picks ?? '[]')
      const ids = picks.map((pick) => Number(pick.id.slice(2)))
      expect(new Set(ids).size, row).toBe(24)
      if (row === 'for-you') {
        expect(ids).toContain(globalFilm)
        // Only the original two country pages can contribute to general discovery.
        expect(ids.some((id) => id < globalFilm)).toBe(true)
        expect(ids.every((id) => id >= globalFilm || id % 1_000_000 <= 40)).toBe(true)
        continue
      }
      const code = regionOf(row, prefs)?.slice('country-'.length)
      if (!code) throw new Error(`Expected a country row for ${row}`)
      expect(
        ids.every((id) => id > base(code) && id <= base(code) + 300),
        code,
      ).toBe(true)
      expect(ids).not.toContain(wrongOrigin)
      if (hidden) expect(ids).not.toContain(hidden)
      // Make sure the last discovery page participates in ranking, even across score batches.
      expect(
        ids.some((id) => id > base(code) + 280),
        code,
      ).toBe(true)
    }
    return { pages, details, ...counts, ...calls }
  }

  const fullPages = Array.from({ length: 15 }, (_, i) => i + 1)
  const fourPools = Object.fromEntries(countries.map((code) => [code, fullPages]))
  const cold = await refresh('cold')
  expect(cold.pages).toEqual(fourPools)
  expect(cold.globalPages).toBe(4)
  expect(cold.details).toHaveLength(4 * 300 + 4 * 20)
  expect(new Set(cold.details).size).toBe(cold.details.length)
  // Re-reading all remaining candidates for every six details used over 280k reads.
  expect(cold.reads).toBeLessThan(50_000)
  expect((await refresh('shared', allRows, base('IN') + 300)).upstream).toBe(0)
  // Exercise the details cursor with cache hits interleaved between misses.
  await sql(env, 'UPDATE movies SET expires=? WHERE tmdb % 4=0', now).run()
  const mixed = await refresh('mixed')
  expect(mixed.upstream).toBe(320)
  expect(mixed.details.sort()).toEqual(cold.details.filter((id) => id % 4 === 0).sort())
  expect(mixed.reads).toBeLessThan(50_000)
  now += day
  expect(await refresh('next-day')).toMatchObject({ pages: fourPools, globalPages: 4, details: [] })
  // Once details expire, disabled rows still cost nothing, including the primary country.
  now += 7 * day
  const single = await refresh('secondary-only', ['for-you', 'country-JP'])
  expect(single.pages).toEqual({ JP: fullPages })
  expect(single.globalPages).toBe(4)
  expect(single.details).toHaveLength(300 + 4 * 20)
})
