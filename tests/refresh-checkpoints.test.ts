import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { fixtureMovie } from '../src/engine/fixtures'
import { expandPool } from '../src/providers/tmdb'
import { beginTrakt, finishTrakt } from '../src/providers/trakt'
import { day, mutationBudget, sql } from '../src/server/common'
import { advance, dispatch, type Payload } from '../src/server/jobs'
import { defaults } from '../src/shared/types'

const profile = 'checkpoint-test'
const payload = { job: 'job', owner: 'owner' }
const live = { ...env, FIXTURES: undefined, TMDB_READ_TOKEN: 'test-only' }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function seed(phase?: string, ids: number[] = []) {
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
    profile,
    profile,
    JSON.stringify({ ...defaults, rows: ['for-you'] }),
  ).run()
  if (phase)
    await sql(
      env,
      'INSERT INTO jobs(id,profile,revision,phase,candidates,owner,lease) VALUES(?,?,0,?,?,?,?)',
      payload.job,
      profile,
      phase,
      JSON.stringify(ids),
      payload.owner,
      Date.now() + day,
    ).run()
}

it('uses the first Trakt ratings on the same refresh even when the library was empty', async () => {
  await seed()
  const queue: Payload[] = []
  const bindings = {
    ...live,
    TRAKT_CLIENT_ID: 'test-client',
    TRAKT_ENCRYPTION_KEY: 'ab'.repeat(32),
    REFRESH_WORKFLOW: { create: async ({ params }: { params: Payload }) => queue.push(params) },
  } as unknown as Env
  const movie = fixtureMovie(1)
  await sql(
    env,
    'INSERT INTO movies VALUES(?,?,?,?)',
    movie.id,
    movie.tmdb,
    JSON.stringify(movie),
    Date.now() + day,
  ).run()
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        access_token: 'access',
        refresh_token: 'refresh',
        created_at: Math.floor(Date.now() / 1000),
        expires_in: 3600,
      }),
    )
    .mockResolvedValueOnce(
      Response.json(
        [{ type: 'movie', rated_at: '2025-02-14T20:31:00Z', rating: 8, movie: { ids: { imdb: movie.id } } }],
        {
          headers: {
            'X-Pagination-Page': '1',
            'X-Pagination-Page-Count': '1',
            'X-Pagination-Item-Count': '1',
            'X-Pagination-Limit': '100',
          },
        },
      ),
    )
  vi.stubGlobal('fetch', fetch)
  const origin = 'https://example.test'
  const state = new URL(await beginTrakt(bindings, profile, origin)).searchParams.get('state')
  expect(
    await finishTrakt(bindings, profile, new URL(`${origin}/api/trakt/callback?code=c&state=${state}`)),
  ).toBe(true)
  expect(await dispatch(bindings, profile, true)).toBe(true)
  expect(await advance(bindings, queue[0])).toBe(true)
  expect(await sql(env, 'SELECT score FROM ratings').first('score')).toBe(8)
  expect(await sql(env, 'SELECT phase FROM jobs').first('phase')).toBe('match')
  for (let i = 0; i < 2; i++) expect(await advance(bindings, queue[0])).toBe(true)
  expect(await sql(env, 'SELECT id,score FROM contributions').first()).toEqual({ id: movie.id, score: 8 })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('reserves the details writes before fetching movies after a cached expansion', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 15))
  const ids = [1, 2, 3, 4, 5, 6]
  await seed('expand', ids)
  const fetch = vi.fn(async () => Response.json({ results: [] }))
  vi.stubGlobal('fetch', fetch)
  await expandPool(live, [], [], ids)
  fetch.mockClear()
  const today = Math.floor(Date.now() / day)
  await sql(
    env,
    'INSERT INTO counters VALUES(?,?,?)',
    `mutations:${today}`,
    mutationBudget - 12,
    (today + 1) * day,
  ).run()
  expect(await advance(live, payload)).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
  expect(await sql(env, 'SELECT retry_at FROM profiles').first('retry_at')).toBe((today + 1) * day)
  expect(await sql(env, 'SELECT phase FROM jobs').first('phase')).toBe('expand')
})

it('finishes a details pass when multiple TMDB IDs refer to the same IMDb film', async () => {
  const ids = Array.from({ length: 12 }, (_, i) => i + 1)
  await seed('details', ids)
  const fetch = vi.fn(async (url: string) => {
    const id = Number(new URL(url).pathname.split('/').at(-1))
    const movie = fixtureMovie(1 + ((id - 1) % 6))
    return Response.json({ id, imdb_id: movie.id, title: movie.name })
  })
  vi.stubGlobal('fetch', fetch)
  for (let i = 0; i < 2; i++) expect(await advance(live, payload)).toBe(true)
  expect(await sql(env, 'SELECT phase FROM jobs').first('phase')).toBe('score')
  expect(fetch).toHaveBeenCalledTimes(ids.length)
})

it('finishes matching recent watches even if TMDB aliases replace earlier cache entries', async () => {
  await seed('recent')
  const ids = [1, 2, 3, 4, 5, 6]
  const now = Date.now()
  await env.DB.batch([
    sql(env, "INSERT INTO history_accounts(profile,source,name,sealed) VALUES(?,'nuvio','N','{}')", profile),
    ...ids.map((id) =>
      sql(
        env,
        'INSERT INTO history_watches(profile,content_id,tmdb,watched_at) VALUES(?,?,?,?)',
        profile,
        `tmdb:${id}`,
        id,
        now - id,
      ),
    ),
  ])
  const requested: number[] = []
  vi.stubGlobal('fetch', async (url: string) => {
    const id = Number(new URL(url).pathname.split('/').at(-1))
    if (!id) return Response.json({ results: [{ id: 101 }] })
    requested.push(id)
    const movie = fixtureMovie(1 + ((id - 1) % 3))
    return Response.json({ id, imdb_id: movie.id, title: movie.name })
  })
  for (let i = 0; i < 3; i++) expect(await advance(live, payload)).toBe(true)
  expect(await sql(env, 'SELECT phase FROM jobs').first('phase')).toBe('expand')
  expect(requested).toEqual(ids)
})
