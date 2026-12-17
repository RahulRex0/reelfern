import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import worker from '../src/worker'
import { sql } from '../src/server/common'
import { fixtureMovie } from '../src/engine/fixtures'
import type { Status } from '../src/shared/types'

async function setup(fixture = false) {
  const bindings = {
    DB: env.DB,
    FIXTURES: fixture ? 'local' : undefined,
    REFRESH_WORKFLOW: { create: async () => {} },
  } as unknown as Env
  const origin = 'http://localhost'
  let cookie = ''
  let csrf = ''
  const request = (path: string, data?: unknown) =>
    worker.fetch(
      new Request(`${origin}/api/${path}`, {
        method: data === undefined ? 'GET' : 'POST',
        body: JSON.stringify(data),
        headers: { origin, cookie, 'content-type': 'application/json', 'x-csrf': csrf },
      }),
      bindings,
    )
  const create = await request('create', {})
  cookie = create.headers.get('Set-Cookie')?.split(';')[0] ?? ''
  const status = async () => (await (await request('status')).json()) as Status
  csrf = (await status()).csrf
  const activity = async () =>
    ((await (await request('export')).json()) as { recommendationActivity: Record<string, unknown> })
      .recommendationActivity
  return { request, status, activity }
}

it('keeps previously published discovery cards while rating, stops building at publication and ignores retries', async () => {
  const h = await setup()
  const card = { ...fixtureMovie(2002), reason: 'Discovery pick' }
  await sql(env, "UPDATE profiles SET active='old', last_update=1").run()
  await sql(
    env,
    "INSERT INTO shelves SELECT id,active,'for-you',? FROM profiles",
    JSON.stringify([card]),
  ).run()
  expect((await h.status()).buildingRecommendations).toBe(false)
  for (const n of [6, 12])
    expect((await h.request('edit', { id: fixtureMovie(n).id, score: 9 })).ok).toBe(true)
  expect(await h.status()).toMatchObject({
    mode: 'discovery',
    buildingRecommendations: true,
    counts: { movies: 2 },
    preview: { 'for-you': [{ id: card.id, reason: card.reason }] },
  })
  await sql(env, "UPDATE profiles SET retry_at=1500,error='Deferred'").run()
  expect((await h.status()).buildingRecommendations).toBe(false)
  await sql(env, "UPDATE profiles SET retry_at=NULL,error=NULL,mode='personalized'").run()
  await sql(env, "UPDATE jobs SET phase='explain'").run()
  expect((await h.status()).buildingRecommendations).toBe(false)
})

it('counts distinct rated movies across sources, preserving the first and fifth milestones on edits and undo', async () => {
  const h = await setup()
  const a = fixtureMovie(1).id
  expect((await h.request('edit', { id: a, watched: true })).ok).toBe(true)
  expect((await h.activity()).firstRatingAt).toBeNull()
  expect((await h.request('edit', { id: a, score: 7 })).ok).toBe(true)
  const first = (await h.activity()).firstRatingAt
  expect(first).toBeGreaterThan(0)
  const films = [1, 2, 3, 4].map((n) => ({ id: fixtureMovie(n).id, score: 7, date: '2020-01-01' }))
  expect((await h.request('letterboxd/import', { films })).ok).toBe(true)
  expect((await h.activity()).fiveRatingsAt).toBeNull()
  const ratings = [{ ...films[0], id: fixtureMovie(5).id, kind: 'movie' }]
  expect((await h.request('import', { batch: crypto.randomUUID(), total: 1, index: 0, ratings })).ok).toBe(
    true,
  )
  const five = (await h.activity()).fiveRatingsAt
  expect(five).toBeGreaterThan(0)
  await h.request('edit', { id: a, score: null })
  expect(await h.activity()).toMatchObject({ firstRatingAt: first, fiveRatingsAt: five })
})

it('limits counters and records milestones only for a current personalized preview with no refresh side effects', async () => {
  const h = await setup()
  const note = (event: string, body = {}) => h.request('feedback', { event, ...body })
  const initial = await h.status()
  await note('preview', { published: 1 })
  expect((await h.activity()).firstPersonalizedPreviewAt).toBeNull()
  await note('left')
  const left = await h.activity()
  expect(left.firstBuildShownAt).toBeGreaterThan(0)
  expect(left.leftWhileBuildingAt).toBeGreaterThan(0)
  await note('building')
  await note('left')
  expect(await h.activity()).toEqual(left)
  await sql(env, "UPDATE profiles SET mode='personalized',active='first',last_update=10").run()
  await note('preview', { published: 9 })
  expect((await h.activity()).firstPersonalizedPreviewAt).toBeNull()
  await note('preview', { published: 10 })
  const first = (await h.activity()).firstPersonalizedPreviewAt
  expect(first).toBeGreaterThan(0)
  await sql(env, 'UPDATE profiles SET installed_day=1').run()
  await note('preview', { published: 10 })
  for (const counts of [{ foo: 1 }, { skip: -1 }, { skip: 1.1 }, { rate: 101 }, { show_other: 'title' }, {}])
    expect((await note('counts', { counts })).status).toBe(400)
  await note('counts', { counts: { skip: 2, rate: 1, show_director: 3 } })
  await note('counts', { counts: { skip: 4, hide_director: 1 } })
  expect(await h.activity()).toMatchObject({
    firstPersonalizedPreviewAt: first,
    previewBeforeInstallSignal: 1,
    counts: { skip: 6, rate: 1, show_director: 3, hide_director: 1 },
  })
  expect((await h.status()).verifyRevision).toBe(initial.verifyRevision)
  expect((await h.request('delete', { confirm: true })).ok).toBe(true)
  expect(await sql(env, 'SELECT count(*) n FROM profiles').first('n')).toBe(0)
})

it('does not backdate earlier profiles or count fixtures', async () => {
  const h = await setup(true)
  await h.request('feedback', { event: 'building' })
  await h.request('feedback', { event: 'counts', counts: { skip: 1 } })
  await h.request('edit', { id: fixtureMovie(3).id, score: 10 })
  expect(await h.activity()).toMatchObject({ firstRatingAt: null, firstBuildShownAt: null, counts: {} })
  const real = await setup()
  await sql(env, 'UPDATE profiles SET picks_tracked=0').run()
  await real.request('edit', { id: fixtureMovie(3).id, score: 10 })
  expect((await real.activity()).firstRatingAt).toBeNull()
})
