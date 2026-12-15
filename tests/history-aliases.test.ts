import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fixtureMovie } from '../src/engine/fixtures'
import { score } from '../src/server/aggregate'
import { type Job, sql } from '../src/server/common'
import { historyPage, linkHistory, resolveHistory } from '../src/server/history'
import { library } from '../src/server/library'

const profile = 'history-aliases'
const bindings = { ...env, FIXTURES: undefined, HISTORY_ENCRYPTION_KEY: 'cf'.repeat(32) }
beforeEach(async () => {
  await sql(
    env,
    "INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,'{}',0)",
    profile,
    profile,
  ).run()
})
afterEach(() => vi.unstubAllGlobals())

it('keeps the latest normalized movie across Nuvio snapshot pages and honors backdated deltas', async () => {
  const watch = (content_id: string, watched_at: number) => ({
    content_id,
    watched_at,
    content_type: 'movie',
  })
  const user = [{ user_id: 'u', id: 'slot', name: 'N', profile_index: 1, pin_enabled: false }]
  const first = [
    watch('tt0000001', 300),
    watch('tmdb:8000002', 250),
    ...Array.from({ length: 98 }, (_, i) => ({
      ...watch('show', 200),
      content_type: 'series',
      episode: i + 1,
    })),
  ]
  const responses = [
    user,
    user,
    1,
    first,
    user,
    [watch('imdb:tt0000001', 100)],
    user,
    [
      { ...watch('tt0000001', 50), operation: 'upsert', event_id: 2 },
      { ...watch('tmdb:8000002', 150), operation: 'upsert', event_id: 3 },
    ],
  ]
  vi.stubGlobal('fetch', async () => Response.json(responses.shift()))
  await linkHistory(bindings, profile, 'nuvio', { index: 1, access: 'sample', refresh: 'sample' })
  const job = await sql(
    env,
    `INSERT INTO jobs(id,profile,revision,phase,owner)
      SELECT 'job',id,revision,'nuvio','owner' FROM profiles WHERE id=? RETURNING *`,
    profile,
  ).first<Job>()
  if (!job) throw Error('Missing test job')
  const page = async () => {
    const result = await historyPage(bindings, job, 'nuvio', 'recent')
    await env.DB.batch(result.writes ?? [])
    return result.phase
  }
  const time = () =>
    sql(env, "SELECT watched_at FROM history_watches WHERE profile=? AND id='tt0000001'", profile).first(
      'watched_at',
    )
  expect(await page()).toBe('nuvio')
  expect(await page()).toBe('nuvio')
  expect(await time()).toBe(300)
  await env.DB.batch([
    sql(env, "INSERT INTO movies VALUES('tt0000002',8000002,'{}',1)"),
    sql(env, "INSERT INTO ratings VALUES(?,'tt0000002','csv',7,'2026-01-01','movie')", profile),
  ])
  expect(await page()).toBe('recent')
  expect(await sql(env, 'SELECT id FROM history_watches WHERE tmdb=8000002').first('id')).toBe('tt0000002')
  expect(await time()).toBe(50)
})

it('updates a corrected TMDB watch mapping, preserves independent ratings and excludes the correct movie', async () => {
  const watched = fixtureMovie(1)
  const old = fixtureMovie(2)
  await env.DB.batch([
    sql(
      env,
      'INSERT INTO movies VALUES(?,?,?,?)',
      watched.id,
      watched.tmdb,
      JSON.stringify(watched),
      Date.now() + 100000,
    ),
    sql(
      env,
      "INSERT INTO history_watches(profile,source,content_id,id,watched_at,tmdb) VALUES(?,'nuvio',?,?,100,?)",
      profile,
      `tmdb:${watched.tmdb}`,
      old.id,
      watched.tmdb,
    ),
    sql(env, "INSERT INTO ratings VALUES(?,?,'csv',8,'2026-01-01','movie')", profile, old.id),
  ])
  const step = await resolveHistory(env, profile, 'score')
  if (step.writes) await env.DB.batch(step.writes)
  const batch = await score(env, profile, [watched.tmdb])
  expect(batch.items.map((i) => i.movie.id)).not.toContain(watched.id)
  const { items } = await library(env, profile, new URL('https://example.test'))
  expect(items).toMatchObject([
    { id: watched.id, nuvio: true, watchedAt: 100 },
    { id: old.id, nuvio: false, score: 8 },
  ])
  expect((await resolveHistory(env, profile, 'score')).writes).toBeUndefined()
})
