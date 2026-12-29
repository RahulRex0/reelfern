import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  activeRotationPenalty,
  advanceRowHistory,
  buildRowRotationContext,
  emptyAggregate,
  MAX_ROTATION_PENALTY,
  publishingOrder,
  recoveryFactor,
  ROTATION_GRACE_DAYS,
  ROTATION_MEMORY_DAYS,
  ROTATION_TOP5_GRACE_DAYS,
  scoreBatch,
  selectRows,
  selectSpecificRows,
  update,
  type PriorRows,
  type Rated,
  type RotationFilmEntry,
  type RowRotationHistory,
} from '../src/engine'
import { fixtureMovie } from '../src/engine/fixtures'
import { day, sql } from '../src/server/common'
import { advance, scheduled, type Payload } from '../src/server/jobs'
import { defaults, shelfKey, type Preferences, type Rating, type RowId } from '../src/shared/types'
import worker from '../src/worker'

const origin = 'http://localhost'
const baseNow = Date.UTC(2026, 11, 14)

afterEach(() => {
  vi.restoreAllMocks()
})

function applyUpdates(
  store: Map<string, RowRotationHistory>,
  rowKey: string,
  picks: readonly { id: string }[],
  today: number,
  eligibleIds?: ReadonlySet<string>,
) {
  const current = store.get(rowKey)
  const { films, row } = advanceRowHistory(rowKey, current, picks, today, eligibleIds)
  const nextFilms = new Map<string, RotationFilmEntry>(current?.films ?? [])
  for (const f of films) {
    nextFilms.set(f.id, {
      id: f.id,
      firstDay: f.firstDay,
      lastDay: f.lastDay,
      daysShown: f.daysShown,
      bestRank: f.bestRank,
      prevDaysShown: f.prevDaysShown,
      prevLastDay: f.prevLastDay,
      prevBestRank: f.prevBestRank,
    })
  }
  store.set(rowKey, { row: row ?? current?.row, films: nextFilms })
  return { films, row }
}

describe('Conservative day-to-day recommendation rotation', () => {
  it('keeps only the last page active across same-day refreshes without losing earlier exposure', () => {
    const history = new Map<string, RowRotationHistory>()
    const row = 'language'
    const first = Array.from({ length: 20 }, (_, i) => fixtureMovie(i + 1))
    const last = [first[0], ...Array.from({ length: 23 }, (_, i) => fixtureMovie(i + 21))]
    const page = (day: number) => buildRowRotationContext(history.get(row), day).previousPage
    applyUpdates(history, row, first, 1)
    applyUpdates(history, row, last, 1)
    const visible = new Set(last.slice(0, 20).map((m) => m.id))
    expect(page(2)).toEqual(visible)
    expect(history.get(row)?.films.size).toBe(39)
    expect(history.get(row)?.films.get(first[0].id)?.daysShown).toBe(1)
    expect(applyUpdates(history, row, last, 1)).toEqual({ films: [], row: null })

    // Repeated publishes must still rank against yesterday, even as today's page shrinks.
    applyUpdates(history, row, first, 2)
    applyUpdates(history, row, first.slice(0, 4), 2)
    expect(page(2)).toEqual(visible)
    expect(page(3)).toEqual(new Set(first.slice(0, 4).map((m) => m.id)))
    applyUpdates(history, row, [], 2)
    expect(page(2)).toEqual(visible)
    expect(page(3).size).toBe(0)
    expect(applyUpdates(history, row, [], 2)).toEqual({ films: [], row: null })
  })

  it('reloads page membership from D1 and recovers legacy rows from the active shelf', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(baseNow)
    const bindings = { ...env, FIXTURES: 'local' }
    await sql(
      env,
      "INSERT INTO profiles(id,recovery,preferences,next_due,fixture) VALUES('pages','pages',?,0,1)",
      JSON.stringify({ ...defaults, rows: ['for-you'] }),
    ).run()
    async function publish(offset: number) {
      const job = crypto.randomUUID()
      const movies = Array.from({ length: 24 }, (_, i) => fixtureMovie(offset + i))
      const batch = scoreBatch(emptyAggregate(), movies, [])
      await env.DB.batch([
        sql(env, "INSERT INTO jobs(id,profile,revision,phase,owner) VALUES(?,'pages',0,'publish','test')", job),
        sql(env, "INSERT INTO shelves VALUES('pages',?,'_0',?)", job, JSON.stringify(batch)),
      ])
      expect(await advance(bindings, { job, owner: 'test' })).toBe(false)
      const picks = await sql(env, "SELECT picks FROM shelves WHERE version=? AND row='for-you'", job)
        .first<string>('picks')
      const ids = (JSON.parse(picks ?? '[]') as { id: string }[]).slice(0, 20).map((m) => m.id)
      expect(ids).toHaveLength(20)
      const pages = await sql(env, "SELECT latest_page,prev_page FROM recommendation_rows WHERE row='for-you'")
        .first<{ latest_page: string; prev_page: string | null }>()
      expect(JSON.parse(pages?.latest_page ?? '[]')).toEqual(ids)
      return { ids, prior: JSON.parse(pages?.prev_page ?? 'null') }
    }
    await publish(1)
    const last = await publish(101)
    expect(last.prior).toBeNull()
    clock.mockReturnValue(baseNow + day)
    expect((await publish(201)).prior).toEqual(last.ids)
    const next = await publish(301)
    expect(next.prior).toEqual(last.ids)
    await sql(env, 'UPDATE recommendation_rows SET latest_page=NULL,prev_page=NULL').run()
    clock.mockReturnValue(baseNow + 2 * day)
    expect((await publish(401)).prior).toEqual(next.ids)
  })

  it('enforces 7-day grace, 14-day Top-5 protection, bounded penalty, and 30-day recovery', () => {
    // Positions 6-20: zero penalty during first 7 days, ramps gently after, capped at MAX_ROTATION_PENALTY.
    for (let d = 0; d < ROTATION_GRACE_DAYS; d++) expect(activeRotationPenalty(d, 10)).toBe(0)
    expect(activeRotationPenalty(ROTATION_GRACE_DAYS, 10)).toBeGreaterThan(0)
    expect(activeRotationPenalty(30, 10)).toBe(MAX_ROTATION_PENALTY)

    // Top 5 recommendations: extra protection for 14 days.
    for (let d = 0; d < ROTATION_TOP5_GRACE_DAYS; d++) expect(activeRotationPenalty(d, 0)).toBe(0)
    expect(activeRotationPenalty(ROTATION_TOP5_GRACE_DAYS, 4)).toBeGreaterThan(0)
    expect(activeRotationPenalty(100, 0)).toBe(MAX_ROTATION_PENALTY)

    // Previously rotated movies gradually regain priority over 30 days.
    expect(recoveryFactor(0)).toBe(1)
    expect(recoveryFactor(15)).toBeCloseTo(0.5, 4)
    expect(recoveryFactor(ROTATION_MEMORY_DAYS)).toBe(0)
  })

  it('matches the 7-day grace, 14-day Top-5 protection, and max 1 movie/row every 3 days schedule through Day 31', () => {
    const agg = emptyAggregate()
    const rated: Rated[] = Array.from({ length: 18 }, (_, i) => ({
      movie: fixtureMovie(i + 1),
      score: i % 3 === 0 ? 10 : 8,
    }))
    for (const r of rated) update(agg, r.movie, r.score)
    // Fixed unchanged pool of 160 synthetic candidates.
    const candidates = Array.from({ length: 160 }, (_, i) => fixtureMovie(2001 + i))
    const batch = scoreBatch(agg, candidates, rated)
    const eligibleIds = new Set(batch.items.map((item) => item.movie.id))
    const settings: Preferences = { ...defaults, rows: ['for-you'] }

    const history = new Map<string, RowRotationHistory>()
    const startDay = Math.floor(baseNow / day)
    const byDay = new Map<number, string[]>()

    for (let dayNum = 1; dayNum <= 31; dayNum++) {
      const today = startDay + (dayNum - 1)
      const ranked = selectRows(batch, settings, baseNow, history, today)
      const top20 = ranked.rows['for-you'].slice(0, 20).map((m) => m.id)
      byDay.set(dayNum, top20)
      applyUpdates(history, 'for-you', ranked.rows['for-you'], today, eligibleIds)

      // Repeated refresh on the same UTC day causes zero additional rotation and zero redundant writes.
      const repeat = selectRows(batch, settings, baseNow, history, today)
      expect(repeat.rows['for-you'].slice(0, 20).map((m) => m.id)).toEqual(top20)
      const repeatUpdates = applyUpdates(history, 'for-you', repeat.rows['for-you'], today, eligibleIds)
      expect(repeatUpdates.films).toEqual([])
      expect(repeatUpdates.row).toBeNull()
    }

    const original = byDay.get(1) ?? []
    const originalSet = new Set(original)
    const originalTop5 = original.slice(0, 5)
    const countOriginal = (dayNum: number) =>
      (byDay.get(dayNum) ?? []).filter((id) => originalSet.has(id)).length

    // Initial 7-day period without rotation (through Day 7, and waiting 3 days until Day 10).
    for (let d = 1; d <= 9; d++) expect(byDay.get(d)).toEqual(original)

    // Maximum 1 movie per row every 3 days: Day 10 (19), Day 13 (18), Day 16 (17), Day 22 (15), Day 31 (12).
    expect(countOriginal(1)).toBe(20)
    expect(countOriginal(7)).toBe(20)
    expect(countOriginal(10)).toBe(19)
    expect(countOriginal(11)).toBe(19)
    expect(countOriginal(12)).toBe(19)
    expect(countOriginal(13)).toBe(18)
    expect(countOriginal(16)).toBe(17)
    expect(countOriginal(22)).toBe(15)
    expect(countOriginal(31)).toBe(12)

    // Top 5 recommendations keep extra protection through Day 14.
    for (let d = 1; d <= 14; d++) {
      const page = new Set(byDay.get(d))
      for (const id of originalTop5) expect(page.has(id)).toBe(true)
    }

    // Previously rotated movie gradually regains priority once off-screen.
    const rotatedOutId = original.find((id) => !(byDay.get(10) ?? []).includes(id))
    expect(rotatedOutId).toBeDefined()
    const ctxDay11 = buildRowRotationContext(history.get('for-you'), startDay + 10)
    const ctxDay25 = buildRowRotationContext(history.get('for-you'), startDay + 24)
    const ctxDay41 = buildRowRotationContext(history.get('for-you'), startDay + 40)
    const p11 = ctxDay11.restingPenalties.get(rotatedOutId as string) ?? 0
    const p25 = ctxDay25.restingPenalties.get(rotatedOutId as string) ?? 0
    const p41 = ctxDay41.restingPenalties.get(rotatedOutId as string) ?? 0
    expect(p11).toBeGreaterThan(0)
    expect(p25).toBeLessThan(p11)
    expect(p41).toBe(0)
  })

  // With 60 candidates the diversity rerank can displace two films on day 10.
  // With 25, a recovering film can undo the day 16 swap on day 18.
  it.each([
    { favorites: [6, 7, 8], size: 60 },
    { favorites: [1, 2], size: 25 },
    // A diversity change can introduce an entirely new film during cooldown.
    { favorites: [2, 3], size: 24 },
    // A returning film can displace a recently introduced, still protected pick.
    { favorites: [4], size: 24, expected: 22 },
    // A resting penalty can also reorder the page and admit two fresh films.
    { favorites: [6], size: 40 },
    // The last resting penalty expires on day 43. Its expiry must not reset the whole page.
    { favorites: [2, 3, 4, 5, 6], size: 120 },
  ])('limits rotation with $size candidates and favorites $favorites', ({ favorites, size, expected }) => {
    const agg = emptyAggregate()
    const rated = favorites.map((n) => ({ movie: fixtureMovie(n), score: 10 }))
    for (const r of rated) update(agg, r.movie, r.score)
    const candidates = Array.from({ length: size }, (_, i) => fixtureMovie(2001 + i))
    const batch = scoreBatch(agg, candidates, rated)
    const prefs: Preferences = { ...defaults, rows: ['for-you'] }
    const history = new Map<string, RowRotationHistory>()
    const start = Math.floor(baseNow / day)
    const rank = (today: number) => selectRows(batch, prefs, baseNow, history, today).rows['for-you']
    let previous: string[] = []
    const seen = new Set<string>()
    const changes: number[] = []
    let returns = 0
    for (let today = start; today < start + 60; today++) {
      const picks = rank(today)
      const page = picks.slice(0, 20).map((m) => m.id)
      expect(new Set(picks.map((m) => m.id)).size).toBe(expected ?? 24)
      const added = page.filter((id) => !previous.includes(id))
      if (previous.length && added.length) {
        expect(added).toHaveLength(1)
        expect(today - (changes.at(-1) ?? start)).toBeGreaterThanOrEqual(3)
        const context = buildRowRotationContext(history.get('for-you'), today)
        const dropped = previous.filter((id) => !page.includes(id))
        expect(dropped.every((id) => context.activePenalties.has(id))).toBe(true)
        if (seen.has(added[0])) returns++
        changes.push(today)
      }
      for (const id of page) seen.add(id)
      previous = page
      applyUpdates(history, 'for-you', picks, today)
      if (changes.at(-1) === today) expect(rank(today)).toEqual(picks)
    }
    expect(changes[0]).toBe(start + 9)
    expect(returns).toBeGreaterThan(0)
  })

  it('keeps exclusions and stronger new matches effective during the cooldown', () => {
    const agg = emptyAggregate()
    const rated = [2, 3].map((n) => ({ movie: fixtureMovie(n), score: 10 }))
    for (const r of rated) update(agg, r.movie, r.score)
    const batch = scoreBatch(agg, Array.from({ length: 24 }, (_, i) => fixtureMovie(2001 + i)), rated)
    const prefs: Preferences = { ...defaults, rows: ['for-you'] }
    const history = new Map<string, RowRotationHistory>()
    const rank = (today: number) =>
      selectSpecificRows(batch, prefs, baseNow, ['for-you'], undefined, history, today).rows['for-you'] ?? []
    for (let day = 1; day <= 10; day++) applyUpdates(history, 'for-you', rank(day), day)
    const row = history.get('for-you')?.row
    expect(row?.lastRotatedDay).toBe(10)
    const previous = row?.latestPage ?? []
    const promoted = batch.items.filter((item) => !previous.includes(item.movie.id)).slice(0, 2)
    expect(promoted).toHaveLength(2)
    for (const item of promoted) item.affinity = 0.9
    const top = rank(11).slice(0, 20).map((movie) => movie.id)
    for (const item of promoted) expect(top).toContain(item.movie.id)
    batch.items = batch.items.filter((item) => !previous.slice(0, 2).includes(item.movie.id))
    const updated = rank(11).slice(0, 20).map((movie) => movie.id)
    expect(updated).toHaveLength(20)
    for (const id of previous.slice(0, 2)) expect(updated).not.toContain(id)
  })

  it('never forces poor-quality replacements and keeps limited regional catalogs intact', () => {
    const agg = emptyAggregate()
    const fav = fixtureMovie(1)
    for (let i = 0; i < 6; i++) update(agg, { ...fav, id: `tt000000${i + 1}`, tmdb: 8_000_001 + i }, 10)
    // 20 strong matches + 10 weak/unmatched neutral movies (should never displace strong positive matches).
    const strong = Array.from({ length: 20 }, (_, i) => ({
      ...fav,
      id: `tt0002${String(i + 1).padStart(3, '0')}`,
      tmdb: 8_002_001 + i,
      name: `Strong Match ${i + 1}`,
      collection: undefined,
    }))
    const weak = Array.from({ length: 10 }, (_, i) => ({
      ...fixtureMovie(2002 + i),
      id: `tt0003${String(i + 1).padStart(3, '0')}`,
      tmdb: 8_003_001 + i,
      directors: [`Other Director ${i}`],
      cast: [`Other Actor ${i}`],
      keywords: [`unrelated-${i}`],
      genres: ['Documentary'],
      language: 'de',
      countries: ['DE'],
      origins: ['DE'],
      collection: undefined,
    }))
    const batch = scoreBatch(agg, [...strong, ...weak], [{ movie: fav, score: 10 }])
    const eligibleIds = new Set(batch.items.map((item) => item.movie.id))
    const settings: Preferences = { ...defaults, rows: ['for-you', 'language'], regions: ['lang-ml'] }
    const history = new Map<string, RowRotationHistory>()
    const startDay = Math.floor(baseNow / day)

    const day1 = selectRows(batch, settings, baseNow, history, startDay)
    const day1ForYou = day1.rows['for-you'].slice(0, 20).map((m) => m.id)
    const day1Regional = day1.rows.language.slice(0, 20).map((m) => m.id)
    expect(day1ForYou).toHaveLength(20)
    expect(day1.rows['for-you'].length).toBeGreaterThan(20)
    expect(day1Regional).toHaveLength(20)

    for (let d = 0; d < 25; d++) {
      const today = startDay + d
      const ranked = selectRows(batch, settings, baseNow, history, today)
      applyUpdates(history, 'for-you', ranked.rows['for-you'], today, eligibleIds)
      applyUpdates(history, 'language', ranked.rows.language, today, eligibleIds)
    }

    const day26 = selectRows(batch, settings, baseNow, history, startDay + 25)
    // Weak replacements never forced into For You's first page, and 20-movie regional catalog keeps all 20 films.
    expect(new Set(day26.rows['for-you'].slice(0, 20).map((m) => m.id))).toEqual(new Set(day1ForYou))
    expect(new Set(day26.rows.language.slice(0, 20).map((m) => m.id))).toEqual(new Set(day1Regional))
  })

  it('produces identical results across multi-checkpoint publish slices when rotation history is active', () => {
    const agg = emptyAggregate()
    const rated = Array.from({ length: 12 }, (_, i) => ({ movie: fixtureMovie(i + 1), score: 10 }))
    for (const r of rated) update(agg, r.movie, r.score)
    const candidates = Array.from({ length: 160 }, (_, i) => fixtureMovie(2001 + i))
    const batch = scoreBatch(agg, candidates, rated)
    const rows: RowId[] = ['explore', 'language', 'for-you', 'hidden-gems', 'new-releases']
    const prefs: Preferences = { ...defaults, rows, regions: ['lang-ml'] }
    const startDay = Math.floor(baseNow / day)
    const history = new Map<string, RowRotationHistory>()

    // Seed 12 days of history so Day 13 is a rotation day.
    for (let d = 0; d < 12; d++) {
      const today = startDay + d
      const ranked = selectSpecificRows(batch, prefs, baseNow, rows, undefined, history, today)
      for (const row of publishingOrder(rows)) {
        const key = shelfKey(row, prefs)
        applyUpdates(history, key, ranked.rows[row] ?? [], today)
      }
    }

    const checkDay = startDay + 12
    const all = selectSpecificRows(batch, prefs, baseNow, rows, undefined, history, checkDay)
    const prior: PriorRows = {}
    for (const row of publishingOrder(rows)) {
      const next = selectSpecificRows(batch, prefs, baseNow, [row], prior, history, checkDay)
      expect(next.rows[row]).toEqual(all.rows[row])
      prior[row] = next.rows[row]?.map(({ id }) => ({ id }))
    }
  })

  it('persists rotation history in D1, holds 7 days, rotates 1 film on Day 10, prunes after 30 days, and cascades on delete', async () => {
    let now = baseNow
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const queue: Payload[] = []
    const bindings = {
      DB: env.DB,
      FIXTURES: 'local',
      REFRESH_WORKFLOW: { create: async (options: { params: Payload }) => queue.push(options.params) },
    } as unknown as Env
    const finish = async () => {
      let steps = 0
      for (const payload of queue.splice(0)) {
        while (await advance(bindings, payload)) if (steps++ > 120) throw new Error('Infinite job')
      }
    }
    const req = (path: string, cookie = '', body?: unknown, csrf = '') =>
      worker.fetch(
        new Request(new URL(path, origin), {
          method: body ? 'POST' : 'GET',
          body: body ? JSON.stringify(body) : undefined,
          headers: { cookie, Origin: origin, 'content-type': 'application/json', 'x-csrf': csrf },
        }),
        bindings,
      )
    const created = await req('/api/create', '', {})
    const cookie = (created.headers.get('Set-Cookie') ?? '').split(';')[0]
    const { manifest } = (await created.json()) as { manifest: string }
    const status = (await (await req('/api/status', cookie)).json()) as { csrf: string }
    const ratings: Rating[] = Array.from({ length: 24 }, (_, i) => ({
      id: fixtureMovie(i + 1).id,
      score: i % 3 === 0 ? 10 : 8,
      date: '2025-12-01',
      kind: 'movie',
    }))
    await req('/api/import', cookie, { batch: crypto.randomUUID(), total: 1, index: 0, ratings }, status.csrf)
    await finish()

    const page = async () => {
      const res = await req(new URL('catalog/movie/for-you.json', manifest).href)
      return ((await res.json()) as { metas: { id: string }[] }).metas.map((m) => m.id)
    }
    const day1Picks = await page()
    expect(day1Picks).toHaveLength(20)

    // Same-day refresh keeps Day 1 picks identical.
    now += 10 * 60_000
    await req('/api/refresh', cookie, {}, status.csrf)
    await finish()
    expect(await page()).toEqual(day1Picks)

    // Days 2..7: zero rotation.
    for (let d = 1; d <= 6; d++) {
      now = baseNow + d * day
      await sql(env, 'UPDATE profiles SET next_due=0').run()
      await scheduled(bindings)
      await finish()
    }
    expect(await page()).toEqual(day1Picks)

    // Advance to Day 10: at most 1 film rotates out of For You.
    for (let d = 7; d <= 9; d++) {
      now = baseNow + d * day
      await sql(env, 'UPDATE profiles SET next_due=0').run()
      await scheduled(bindings)
      await finish()
    }
    const day10Picks = await page()
    const day1Set = new Set(day1Picks)
    expect(day10Picks.filter((id) => day1Set.has(id))).toHaveLength(19)

    // Seed a stale history row older than 30-day memory and verify scheduled() prunes it.
    const profileId = (await sql(env, 'SELECT id FROM profiles').first<string>('id')) as string
    const staleDay = Math.floor(now / day) - ROTATION_MEMORY_DAYS - 2
    await sql(
      env,
      `INSERT INTO recommendation_history(profile,row,id,first_day,last_day,days_shown,best_rank,prev_days_shown,prev_last_day,prev_best_rank)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      profileId,
      'for-you',
      'tt9999999',
      staleDay,
      staleDay,
      5,
      10,
      4,
      staleDay - 1,
      10,
    ).run()
    await scheduled(bindings)
    expect(
      await sql(env, "SELECT count(*) n FROM recommendation_history WHERE id='tt9999999'").first('n'),
    ).toBe(0)
    expect(Number(await sql(env, 'SELECT count(*) n FROM recommendation_history').first('n'))).toBeGreaterThan(0)
    expect(Number(await sql(env, 'SELECT count(*) n FROM recommendation_rows').first('n'))).toBeGreaterThan(0)

    // Profile deletion cascades both tables.
    expect((await req('/api/delete', cookie, { confirm: true }, status.csrf)).ok).toBe(true)
    expect(await sql(env, 'SELECT count(*) n FROM recommendation_history').first('n')).toBe(0)
    expect(await sql(env, 'SELECT count(*) n FROM recommendation_rows').first('n')).toBe(0)
  })
})
