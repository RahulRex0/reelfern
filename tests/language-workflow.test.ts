import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { sql } from '../src/server/common'
import { advance } from '../src/server/jobs'
import { defaults, shelfKey, type Preferences, type SavedPick } from '../src/shared/types'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('ranks 200 candidates per enabled language and shares discovery without sharing exclusions', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 15))
  const live = { ...env, FIXTURES: undefined, TMDB_READ_TOKEN: 'test-only' }
  const prefs: Preferences = {
    ...defaults,
    regions: ['lang-ta', 'lang-fr', 'lang-ja', 'lang-ml'],
    rows: ['language', 'lang-fr', 'lang-ja', 'lang-ml'],
  }
  const pages = new Map<string, number>()
  const languages = new Map<number, string>()
  const fetch = vi.fn(async (input: string) => {
    const url = new URL(input)
    const key = /^\/3\/movie\/(\d+)$/.exec(url.pathname)
    if (key) {
      const id = Number(key[1])
      return Response.json({
        id,
        imdb_id: `tt${id}`,
        title: `Film ${id}`,
        release_date: '2020-01-01',
        poster_path: '/mock.jpg',
        original_language: languages.get(id),
        // Later discovery pages should win even if scored in a later batch.
        popularity: id - 1_000_000,
        vote_count: 100,
      })
    }
    const language = url.searchParams.get('with_original_language') ?? 'en'
    const first = pages.get(input) ?? 1_000_001 + pages.size * 20
    pages.set(input, first)
    const results = Array.from({ length: 20 }, (_, index) => {
      const id = first + index
      languages.set(id, language)
      return { id, original_language: language, release_date: '2020-01-01', poster_path: '/mock.jpg' }
    })
    return Response.json({ results })
  })
  vi.stubGlobal('fetch', fetch)

  async function refresh(profile: string, hidden?: string) {
    const payload = { job: `job-${profile}`, owner: profile }
    await env.DB.batch([
      sql(
        env,
        'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
        profile,
        profile,
        JSON.stringify(prefs),
      ),
      sql(
        env,
        "INSERT INTO jobs(id,profile,revision,phase,owner) VALUES(?,?,0,'pool',?)",
        payload.job,
        profile,
        profile,
      ),
      ...(hidden ? [sql(env, 'INSERT INTO items(profile,id,hidden) VALUES(?,?,1)', profile, hidden)] : []),
    ])
    let candidates: number[] = []
    for (let step = 0; step < 200; step++) {
      const before = fetch.mock.calls.length
      const more = await advance(live, payload)
      expect(fetch.mock.calls.length - before).toBeLessThanOrEqual(step ? 6 : 9)
      if (!more) break
      if (!candidates.length) {
        const state = await sql(env, 'SELECT phase,candidates FROM jobs WHERE id=?', payload.job).first<{
          phase: string
          candidates: string
        }>()
        if (state && ['details', 'score'].includes(state.phase)) candidates = JSON.parse(state.candidates)
      }
    }
    expect(await sql(env, 'SELECT active FROM profiles WHERE id=?', profile).first('active')).toBe(
      payload.job,
    )
    expect(new Set(candidates).size).toBe(candidates.length)
    const picks: string[] = []
    for (const [index, language] of ['ta', 'fr', 'ja', 'ml'].entries()) {
      const ids = candidates.filter((id) => languages.get(id) === language)
      expect(ids, language).toHaveLength(200)
      const row = shelfKey(prefs.rows[index], prefs)
      const raw = await sql(
        env,
        'SELECT picks FROM shelves WHERE profile=? AND row=?',
        profile,
        row,
      ).first<string>('picks')
      const films: SavedPick[] = JSON.parse(raw ?? '[]')
      expect(films.length).toBeGreaterThanOrEqual(20)
      expect(films.every((movie) => ids.includes(Number(movie.id.slice(2))))).toBe(true)
      picks.push(...films.map((movie) => movie.id))
    }
    expect(picks.some((id) => candidates.indexOf(Number(id.slice(2))) >= 340)).toBe(true)
    return picks
  }

  const first = await refresh('first')
  expect(fetch).toHaveBeenCalled()
  fetch.mockClear()
  const other = await refresh('other', first[0])
  expect(fetch).not.toHaveBeenCalled()
  expect(other).not.toContain(first[0])
})

it('keeps a country as the primary row and expands only the enabled secondary language', async () => {
  const prefs: Preferences = {
    ...defaults,
    regions: ['country-IN', 'lang-hi', 'lang-ta'],
    rows: ['language', 'lang-ta'],
  }
  const live = { ...env, FIXTURES: undefined, TMDB_READ_TOKEN: 'test-only' }
  const requests: URL[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input)
    requests.push(url)
    return Response.json({ page: 1, total_pages: 1, results: [{ id: 1, original_language: 'ta' }] })
  })
  await env.DB.batch([
    sql(
      env,
      "INSERT INTO profiles(id,recovery,preferences,next_due) VALUES('mix','mix',?,0)",
      JSON.stringify(prefs),
    ),
    sql(env, "INSERT INTO jobs(id,profile,revision,phase,owner) VALUES('mix','mix',0,'pool','mix')"),
  ])
  for (let i = 0; i < 4; i++) {
    expect(await advance(live, { job: 'mix', owner: 'mix' })).toBe(true)
    if ((await sql(env, "SELECT phase FROM jobs WHERE id='mix'").first('phase')) === 'details') break
  }
  expect(await sql(env, "SELECT phase FROM jobs WHERE id='mix'").first('phase')).toBe('details')
  const matches = (key: string, value: string) => requests.filter((u) => u.searchParams.get(key) === value)
  expect(matches('with_origin_country', 'IN')).toHaveLength(2)
  expect(matches('with_original_language', 'hi')).toHaveLength(0)
  expect(matches('with_original_language', 'ta')).toHaveLength(6)
})
