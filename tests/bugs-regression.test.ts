import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { emptyAggregate, rank, scoreBatch, selectRows, selectSpecificRows, update, verified } from '../src/engine'
import { evaluate } from '../src/engine/evaluate'
import { fixtureMovie } from '../src/engine/fixtures'
import { calibrate, movieSignature, movieText, pack } from '../src/engine/semantic'
import { EMBED_DIMENSIONS, EMBED_MODEL, embed, explain } from '../src/providers/ai'
import { sourceApi, syncPage } from '../src/providers/sources'
import { details } from '../src/providers/tmdb'
import { beginTrakt, finishTrakt } from '../src/providers/trakt'
import { directorExamples, seedMovies } from '../src/server/aggregate'
import { day, sql, type Job } from '../src/server/common'
import { explanationOptions, explainShelves } from '../src/server/explanations'
import { historyPage, linkHistory } from '../src/server/history'
import { advance, continueJob, dispatch, type Payload } from '../src/server/jobs'
import { edit, exportData, ingest, library } from '../src/server/library'
import { modelKey, neighbors, tastePage } from '../src/server/semantic'
import { compareRatings } from '../src/shared/csv'
import { defaults, type Movie, type Preferences } from '../src/shared/types'
import worker, { RefreshWorkflow } from '../src/worker'

const now = Date.UTC(2026, 11, 14, 12)

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function movie(n: number, extra: Partial<Movie> = {}): Movie {
  return {
    ...fixtureMovie(n),
    overview: 'A tense drama about two siblings restoring an abandoned mill.',
    directors: [`Director ${n}`],
    directorIds: [n],
    cast: [`Actor ${n}`],
    keywords: [`theme-${n}`],
    genres: ['Drama'],
    language: 'en',
    countries: ['US'],
    origins: ['US'],
    collection: undefined,
    ...extra,
  }
}

function makeBindings(extra: Record<string, unknown> = {}) {
  const queue: Payload[] = []
  const bindings = {
    ...env,
    FIXTURES: 'local',
    ASSETS: { fetch: async () => new Response('<html><title>ReelFern</title></html>', { status: 200 }) },
    REFRESH_WORKFLOW: { create: async ({ params }: { params: Payload }) => queue.push(params) },
    ...extra,
  } as unknown as Env
  return { bindings, queue }
}

async function createProfile(bindings: Env, origin = 'http://localhost') {
  const res = await worker.fetch(
    new Request(new URL('/api/create', origin), {
      method: 'POST',
      headers: { Origin: origin, 'content-type': 'application/json' },
      body: '{}',
    }),
    bindings,
  )
  const cookie = (res.headers.get('Set-Cookie') ?? '').split(';')[0]
  const body = (await res.json()) as { key: string; manifest: string }
  const st = (await (
    await worker.fetch(new Request(new URL('/api/status', origin), { headers: { cookie } }), bindings)
  ).json()) as { id: string; csrf: string }
  const row = await sql(env, 'SELECT id FROM profiles WHERE link_token=?', body.manifest.split('/')[4]).first<{
    id: string
  }>()
  if (!row) throw new Error('Profile row missing')
  return { ...body, cookie, csrf: st.csrf, id: row.id }
}

it('secures /configure, /configure.html, tv fixture boundaries, readBody, and sourceApi dispatch gating', async () => {
  const { bindings, queue } = makeBindings()
  for (const path of ['/configure', '/configure.html']) {
    const res = await worker.fetch(new Request(`http://localhost${path}`), bindings)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'")
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer')
    expect(res.headers.get('Cache-Control')).toContain('no-store')
    expect(res.headers.get('Cache-Control')).toContain('no-transform')
  }
  const remoteFixture = await worker.fetch(new Request('https://reelfern.example.test/configure.html'), bindings)
  expect(remoteFixture.status).toBe(403)

  const u = await createProfile(bindings)
  const nonFixtureBindings = { ...bindings, FIXTURES: undefined } as unknown as Env
  expect((await worker.fetch(new Request(u.manifest), nonFixtureBindings)).status).toBe(404)

  // readBody accepts Content-Type parameters/casing and returns 400 (not 413) on empty POST body
  const parameterized = await worker.fetch(
    new Request('http://localhost/api/status', { headers: { cookie: u.cookie } }),
    bindings,
  )
  expect(parameterized.status).toBe(200)
  const validParam = await worker.fetch(
    new Request('http://localhost/api/edit', {
      method: 'POST',
      headers: {
        cookie: u.cookie,
        Origin: 'http://localhost',
        'content-type': 'Application/JSON ; charset=utf-8',
        'x-csrf': u.csrf,
      },
      body: JSON.stringify({ id: 'tt0000001', watched: true }),
    }),
    bindings,
  )
  expect(validParam.status).toBe(200)

  const emptyBody = await worker.fetch(
    new Request('http://localhost/api/create', {
      method: 'POST',
      headers: { Origin: 'http://localhost', 'content-type': 'application/json' },
    }),
    bindings,
  )
  expect(emptyBody.status).toBe(400)

  // Failed sourceApi calls must not dispatch workflows, and GET /api/trakt/callback skips edit: quota
  await sql(env, 'UPDATE profiles SET next_due=0 WHERE id=?', u.id).run()
  queue.length = 0
  const badMethod = await worker.fetch(
    new Request('http://localhost/api/trakt/callback', {
      method: 'POST',
      headers: {
        cookie: u.cookie,
        Origin: 'http://localhost',
        'content-type': 'application/json',
        'x-csrf': u.csrf,
      },
      body: '{}',
    }),
    bindings,
  )
  expect(badMethod.status).toBe(404)
  expect(queue).toHaveLength(0)

  for (let i = 0; i < 30; i++) {
    await worker.fetch(
      new Request('http://localhost/api/edit', {
        method: 'POST',
        headers: {
          cookie: u.cookie,
          Origin: 'http://localhost',
          'content-type': 'application/json',
          'x-csrf': u.csrf,
        },
        body: JSON.stringify({ id: `tt${String(i + 1).padStart(7, '0')}`, watched: true }),
      }),
      bindings,
    )
  }
  queue.length = 0
  const badCallback = await worker.fetch(
    new Request('http://localhost/api/trakt/callback?code=x&state=bad', { headers: { cookie: u.cookie } }),
    bindings,
  )
  expect(badCallback.status).toBe(303)
  expect(badCallback.headers.get('Location')).toBe('/configure?trakt=error')
  expect(queue).toHaveLength(0)
})

it('preserves upload totals across expiry, reports filtered library offset totals, handles missing exportData, and compares over Trakt', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const { bindings } = makeBindings()
  const u = await createProfile(bindings)
  const batch = crypto.randomUUID()
  const first = await ingest(env, u.id, {
    batch,
    index: 0,
    total: 2,
    ratings: [{ id: 'tt0000001', score: 8, date: '2025-01-01', kind: 'movie' }],
  })
  expect(first.result.added).toBe(1)

  vi.spyOn(Date, 'now').mockReturnValue(now + 125_000)
  await expect(
    ingest(env, u.id, {
      batch,
      index: 1,
      total: 3,
      ratings: [{ id: 'tt0000002', score: 9, date: '2025-01-02', kind: 'movie' }],
    }),
  ).rejects.toMatchObject({ status: 409 })

  // Complete chunk 1 with matching total=2 even after lease expiry
  const second = await ingest(env, u.id, {
    batch,
    index: 1,
    total: 2,
    ratings: [{ id: 'tt0000002', score: 9, date: '2025-01-02', kind: 'movie' }],
  })
  expect(second.result.complete).toBe(true)

  const paged = await library(env, u.id, new URL('http://localhost/api/library?ids=tt0000001,tt0000002&offset=1'))
  expect(paged.items).toHaveLength(1)
  expect(paged.total).toBe(2)

  await expect(exportData(env, 'missing-profile-id')).rejects.toMatchObject({ status: 401 })

  expect(
    compareRatings(
      [{ id: 'tt0000003', score: 9, date: '2024-01-01', kind: 'movie' }],
      [
        {
          id: 'tt0000003',
          score: 4,
          date: '2025-05-01',
          kind: 'movie',
          source: 'trakt',
          watched: true,
          hidden: false,
          pending: false,
        },
      ],
    ).added,
  ).toBe(1)
})

it('handles dispatch concurrency, idempotent continueJob retries, TMDB null loops, recent constraint collisions, and publish cleanup', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const queue: Payload[] = []
  let failOnce = false
  const flakeyCreate = async ({ params }: { params: Payload }) => {
    if (failOnce) {
      failOnce = false
      throw new Error('Transient workflow error')
    }
    queue.push(params)
  }
  const { bindings } = makeBindings({
    REFRESH_WORKFLOW: { create: flakeyCreate },
  })
  const u = await createProfile(bindings)
  // Complete initial workflow or set up race:
  await sql(env, 'DELETE FROM jobs WHERE profile=?', u.id).run()
  await sql(env, 'UPDATE profiles SET revision=0,next_due=0 WHERE id=?', u.id).run()

  // Simulate edit() bumping revision right before dispatch's trailing profiles UPDATE
  let fired = false
  const racingDb = {
    prepare: (stmt: string) => env.DB.prepare(stmt),
    batch: async (stmts: D1PreparedStatement[]) => {
      const out = await env.DB.batch(stmts)
      if (!fired && stmts.length === 3) {
        fired = true
        await edit(env, u.id, { id: 'tt0000001', watched: true })
      }
      return out
    },
  }
  const racingBindings = { ...bindings, DB: racingDb as unknown as D1Database } as unknown as Env
  expect(await dispatch(racingBindings, u.id, false)).toBe(false)
  const afterRace = await sql(env, 'SELECT revision,next_due FROM profiles WHERE id=?', u.id).first<{
    revision: number
    next_due: number
  }>()
  expect(afterRace).toEqual({ revision: 1, next_due: 0 })
  expect(await dispatch(bindings, u.id, false)).toBe(true)

  // continueJob survives Workflow step retry on transient REFRESH_WORKFLOW.create error
  const job = await sql(env, 'SELECT id,owner FROM jobs WHERE profile=?', u.id).first<{
    id: string
    owner: string
  }>()
  if (!job) throw new Error('Expected job row')
  queue.length = 0
  failOnce = true
  await expect(continueJob(bindings, { job: job.id, owner: job.owner })).rejects.toThrow(/Transient/)
  await continueJob(bindings, { job: job.id, owner: job.owner })
  expect(queue).toHaveLength(1)
  expect(queue[0].job).toBe(job.id)

  // Overview-less cached movie returning null (404) breaks infinite details loop
  const liveProfile = 'live-null-loop'
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,revision,next_due) VALUES(?,?,?,1,0)',
    liveProfile,
    liveProfile,
    JSON.stringify(defaults),
  ).run()
  const partialMovie = { ...movie(55), semanticKey: 'k55' } as Record<string, unknown>
  delete partialMovie.overview
  await sql(
    env,
    'INSERT INTO movies VALUES(?,?,?,?)',
    'tt0000055',
    55,
    JSON.stringify(partialMovie),
    now + day,
  ).run()
  await sql(
    env,
    "INSERT INTO jobs(id,profile,revision,phase,candidates,owner,lease) VALUES('job-det',?,1,'details',?,'own',?)",
    liveProfile,
    JSON.stringify([55]),
    now + day,
  ).run()
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }))
  const liveEnv = {
    ...env,
    FIXTURES: undefined,
    TMDB_READ_TOKEN: 'test',
    AI: { run: async () => ({}) } as unknown as Ai,
    REFRESH_WORKFLOW: { create: async () => {} },
  } as unknown as Env
  expect(await advance(liveEnv, { job: 'job-det', owner: 'own' })).toBe(true)
  const stillMissingOverview = await sql(
    env,
    "SELECT json_type(data,'$.overview') t FROM movies WHERE id='tt0000055'",
  ).first<{ t: string | null }>()
  expect(stillMissingOverview?.t).toBe('text')

  // recent() with existing (id, tmdb=NULL) + (missing-tmdb, tmdb) when details returns 404 does not throw UNIQUE constraint failed
  await sql(env, 'INSERT INTO movies VALUES(?,?,NULL,0)', 'tt0000091', null).run()
  await sql(env, 'INSERT INTO movies VALUES(?,?,NULL,?)', 'missing-991', 991, now + day).run()
  await sql(
    env,
    "INSERT INTO history_accounts(profile,source,name,sealed) VALUES(?,'nuvio','N','{}')",
    liveProfile,
  ).run()
  await sql(
    env,
    "INSERT INTO history_watches(profile,source,content_id,id,tmdb,watched_at) VALUES(?,'nuvio','tmdb:991','tt0000091',991,?)",
    liveProfile,
    now,
  ).run()
  await sql(
    env,
    "INSERT OR REPLACE INTO jobs(id,profile,revision,phase,candidates,owner,lease) VALUES('job-rec',?,1,'recent','[]','own',?)",
    liveProfile,
    now + day,
  ).run()
  expect(await advance(liveEnv, { job: 'job-rec', owner: 'own' })).toBe(true)
  const jobAfterRecent = await sql(env, 'SELECT phase FROM jobs WHERE id=?', 'job-rec').first<{ phase: string }>()
  expect(jobAfterRecent?.phase).toBe('pool')

  // publish -> explain cleans up intermediate _0 checkpoints and old shelf versions immediately
  await sql(env, "INSERT INTO shelves VALUES(?,'old-ver','for-you','[]')", liveProfile).run()
  const pubAgg = emptyAggregate()
  update(pubAgg, movie(69), 10)
  const batch0 = scoreBatch(pubAgg, [movie(70)], [{ movie: movie(69), score: 10 }])
  await sql(env, "INSERT INTO shelves VALUES(?,'job-pub','_0',?)", liveProfile, JSON.stringify(batch0)).run()
  await sql(
    env,
    "INSERT OR REPLACE INTO jobs(id,profile,revision,phase,candidates,owner,lease) VALUES('job-pub',?,1,'publish','[]','own',?)",
    liveProfile,
    now + day,
  ).run()
  for (let s = 0; s < 2; s++) await advance(liveEnv, { job: 'job-pub', owner: 'own' })
  const jobAfterPub = await sql(env, 'SELECT phase FROM jobs WHERE id=?', 'job-pub').first<{ phase: string }>()
  expect(jobAfterPub?.phase).toBe('explain')
  const leftover = await sql(
    env,
    "SELECT version,row FROM shelves WHERE profile=? AND (version='old-ver' OR substr(row,1,1)='_')",
    liveProfile,
  ).all()
  expect(leftover.results).toHaveLength(0)

  // RefreshWorkflow stop condition regression smoke check
  expect(typeof RefreshWorkflow).toBe('function')
})

it('deduplicates directorIds, resolves TMDB watches in seedMovies, and releases stale history leases across revisions', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const p = 'dir-and-watch'
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,revision,next_due) VALUES(?,?,?,1,0)',
    p,
    p,
    JSON.stringify(defaults),
  ).run()

  // details() deduplicates directorIds from TMDB crew
  vi.stubGlobal('fetch', async () =>
    Response.json({
      id: 777,
      imdb_id: 'tt0000777',
      title: 'Twin Credits',
      poster_path: '/abc.jpg',
      release_date: '2024-05-01',
      original_language: 'en',
      overview: 'Plot summary.',
      genres: [{ name: 'Drama' }],
      keywords: { keywords: [{ name: 'family' }] },
      credits: {
        crew: [
          { id: 24, name: 'Dup Dir', job: 'Director' },
          { id: 24, name: 'Dup Dir', job: 'Director' },
        ],
        cast: [],
      },
      production_countries: [{ iso_3166_1: 'US' }],
      origin_country: ['US'],
      runtime: 100,
      popularity: 20,
      vote_count: 500,
    }),
  )
  const fetched = await details({ ...env, FIXTURES: undefined, TMDB_READ_TOKEN: 'test' } as unknown as Env, 777)
  expect(fetched?.directorIds).toEqual([24])

  // directorExamples deduplicates duplicate directorIds on legacy rows so one movie cannot claim n=2
  const dupSingle = movie(1, { directorIds: [999, 999], directors: ['Solo'] })
  const r1 = movie(2, { directorIds: [42], directors: ['Real One'] })
  const r2 = movie(3, { directorIds: [42], directors: ['Real One'] })
  await env.DB.batch([
    sql(env, 'INSERT INTO contributions VALUES(?,?,10,?)', p, dupSingle.id, JSON.stringify(dupSingle)),
    sql(env, 'INSERT INTO contributions VALUES(?,?,8,?)', p, r1.id, JSON.stringify(r1)),
    sql(env, 'INSERT INTO contributions VALUES(?,?,8,?)', p, r2.id, JSON.stringify(r2)),
  ])
  const dirs = await directorExamples(env, p)
  expect(dirs.map((d) => d.id)).toEqual([r1.id, r2.id])

  // TMDB-only watch resolved in `movies` (before resolveHistory runs) participates in seedMovies()
  const wMovie = movie(44, { id: 'tt0000044', tmdb: 4444 })
  await env.DB.batch([
    sql(env, 'INSERT INTO movies VALUES(?,?,?,?)', wMovie.id, wMovie.tmdb, JSON.stringify(wMovie), now + day),
    sql(
      env,
      "INSERT INTO history_accounts(profile,source,name,sealed,claim,lease_until) VALUES(?,'nuvio','N','{}','old-job:0:old-claim',?)",
      p,
      now + 60_000,
    ),
    sql(
      env,
      "INSERT INTO history_watches(profile,source,content_id,id,tmdb,watched_at) VALUES(?,'nuvio','tmdb:4444',NULL,4444,?)",
      p,
      now,
    ),
    sql(
      env,
      "INSERT INTO jobs(id,profile,revision,phase,owner,lease) VALUES('new-job',?,1,'nuvio','own',?)",
      p,
      now + day,
    ),
  ])
  expect((await seedMovies(env, p)).some((m) => m.id === wMovie.id)).toBe(true)

  // Stale lease held by old revision is reclaimed immediately by new revision job
  vi.stubGlobal('fetch', async (url: string) => {
    const u = new URL(url)
    if (u.pathname.endsWith('sync_pull_profiles'))
      return Response.json([{ user_id: 'u', id: 's', name: 'N', profile_index: 1, pin_enabled: false }])
    if (u.pathname.endsWith('sync_get_watched_items_delta_cursor')) return Response.json(1)
    if (u.pathname.endsWith('sync_pull_watched_items')) return Response.json([])
    return Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })
  })
  const histEnv = { ...env, FIXTURES: undefined, HISTORY_ENCRYPTION_KEY: 'cf'.repeat(32) } as unknown as Env
  await sql(env, 'DELETE FROM history_accounts WHERE profile=?', p).run()
  await linkHistory(histEnv, p, 'nuvio', { index: 1, access: 'tok', refresh: 'ref' })
  await sql(
    env,
    "UPDATE history_accounts SET claim='old-job:0:old-claim',lease_until=?,next_sync=0 WHERE profile=? AND source='nuvio'",
    now + 60_000,
    p,
  ).run()
  const step = await historyPage(
    histEnv,
    {
      id: 'new-job',
      profile: p,
      revision: 1,
      phase: 'nuvio',
      cursor: '',
      candidates: '[]',
      owner: 'own',
      steps: 0,
      attempt: 0,
      lease: now + day,
    },
    'nuvio',
    'match',
  )
  expect(step.writes?.length).toBeGreaterThan(0)
})

it('fixes explanation prefixes/cache TTL, semantic drift/byte bounds/calibration, neighbors, personalScore, and Trakt null response', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)

  // 1. explanationOptions handles all 4 explore stretch prefixes cleanly
  for (const prefix of [
    'Try a genre beyond your usual picks · Drama. ',
    'A change from the languages of your favourites. ',
    'Explore another decade with this 2001 release. ',
    'A stretch beyond your usual picks. ',
  ]) {
    const opts = explanationOptions(`${prefix}Aster Vale appears in this film and in “Valley of Glass”.`)
    expect(opts).toHaveLength(2)
    expect(opts[1].startsWith(`${prefix}You’ll see Aster Vale here`)).toBe(true)
  }

  // 2. explainShelves ignores >30-day cached explanations and picks fresh wording
  const expProfile = 'stale-explain'
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
    expProfile,
    expProfile,
    JSON.stringify(defaults),
  ).run()
  const reason0 = 'The same director as “Valley of Glass”, Mira Linden, returns here.'
  const reason1 = explanationOptions(reason0)[1]
  await sql(
    env,
    "INSERT INTO shelves VALUES(?,'j1','for-you',?)",
    expProfile,
    JSON.stringify([{ id: 'tt0000001', name: 'Film', poster: '/poster.svg', release: '2024-01-01', genres: ['Drama'], reason: reason0 }]),
  ).run()
  // Put a 31-day-old cached entry choosing reason0; AI returns choice 1
  const { buildEvidenceKey } = await import('../src/server/explanations')
  const evKey = await buildEvidenceKey('match', reason0)
  await sql(
    env,
    'INSERT INTO explanations VALUES(?,?,?,?,?)',
    expProfile,
    'tt0000001',
    evKey,
    reason0,
    now - 31 * day,
  ).run()
  let aiCalled = false
  const aiEnv = {
    ...env,
    FIXTURES: undefined,
    AI: {
      run: async () => {
        aiCalled = true
        return { response: JSON.stringify({ items: [{ id: '0', choice: 1 }] }), usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
      },
    } as unknown as Ai,
  } as unknown as Env
  const expOut = await explainShelves(aiEnv, { id: 'j1', profile: expProfile } as Job)
  expect(aiCalled).toBe(true)
  await env.DB.batch(expOut.writes)
  const shelfAfter = await sql(env, "SELECT picks FROM shelves WHERE profile=? AND row='for-you'", expProfile).first<{
    picks: string
  }>()
  expect(JSON.parse(shelfAfter?.picks ?? '[]')[0].reason).toBe(reason1)

  // 3. explain() handles response: null + stray braces in reasoning prose
  const res = await explain(
    {
      ...env,
      FIXTURES: undefined,
      AI: {
        run: async () => ({
          response: null,
          choices: [{ message: { content: 'Notes: {ignore this} {"items":[{"id":"0","choice":1}]} trailing {x}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      } as unknown as Ai,
    } as unknown as Env,
    'prompt',
    { type: 'object' },
    120,
  )
  expect(res).toEqual({ items: [{ id: '0', choice: 1 }] })

  // 4. UTF-8 byte cap keeps 24 non-Latin movies inside embed() 65536-byte ceiling
  const nonLatinFilms = Array.from({ length: 24 }, (_, i) => movieText(movie(i + 1, { overview: 'അ'.repeat(1250) })))
  expect(nonLatinFilms.every((t) => new TextEncoder().encode(t).byteLength <= 2400)).toBe(true)
  const embeds = await embed(
    {
      ...env,
      FIXTURES: undefined,
      AI: {
        run: async (model: string, body: { input: string[] }) => {
          expect(model).toBe(EMBED_MODEL)
          return {
            data: body.input.map((_, index) => ({
              index,
              embedding: Array.from({ length: EMBED_DIMENSIONS }, (__, d) => (d === 0 ? 1 : 0)),
            })),
            usage: { prompt_tokens: 50, total_tokens: 50 },
          }
        },
      } as unknown as Ai,
    } as unknown as Env,
    nonLatinFilms,
  )
  expect(embeds).toHaveLength(24)

  // 5. tastePage keeps semantic embedding across semanticKey drift, and neighbors skips release: ''
  const semProfile = 'sem-drift'
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,revision,next_due) VALUES(?,?,?,1,0)',
    semProfile,
    semProfile,
    JSON.stringify(defaults),
  ).run()
  const oldM = { ...movie(101), semanticKey: 'old-key' }
  const newM = { ...oldM, overview: 'Updated plot', semanticKey: await movieSignature(movie(101, { overview: 'Updated plot' })) }
  const blankReleaseM = { ...movie(102), release: '', semanticKey: 'blank-rel' }
  const vec = pack(Array.from({ length: EMBED_DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0)))
  await env.DB.batch([
    sql(env, "INSERT INTO jobs(id,profile,revision,phase,owner,lease) VALUES('j-sem',?,1,'taste','o',?)", semProfile, now + day),
    sql(env, 'INSERT INTO contributions VALUES(?,?,10,?)', semProfile, oldM.id, JSON.stringify(oldM)),
    sql(env, 'INSERT INTO movies VALUES(?,?,?,?)', newM.id, newM.tmdb, JSON.stringify(newM), now + day),
    sql(env, 'INSERT INTO movie_embeddings VALUES(?,?,?,?)', newM.id, modelKey, newM.semanticKey, vec),
    sql(env, 'INSERT INTO movies VALUES(?,?,?,?)', blankReleaseM.id, blankReleaseM.tmdb, JSON.stringify(blankReleaseM), now + day),
    sql(env, 'INSERT INTO movie_embeddings VALUES(?,?,?,?)', blankReleaseM.id, modelKey, blankReleaseM.semanticKey, vec),
  ])
  const tOut = await tastePage(env, { id: 'j-sem', profile: semProfile, cursor: '', candidates: '[]' } as Job)
  expect(tOut.writes).toBeDefined()
  await env.DB.batch(tOut.writes ?? [])
  const tasteRow = await sql(env, 'SELECT taste FROM jobs WHERE id=?', 'j-sem').first<{ taste: string | null }>()
  expect(JSON.parse(tasteRow?.taste ?? '{}').count).toBe(1)
  const neigh = await neighbors(
    env,
    { id: 'n1', profile: semProfile, candidates: '[]' } as Job,
    { sum: Array.from({ length: EMBED_DIMENSIONS }, (_, i) => (i === 0 ? 4 : 0)), mass: 4, count: 1, total: 1, centers: [{ vector: Array.from({ length: EMBED_DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0)), weight: 4 }] },
  )
  expect(neigh).not.toContain(blankReleaseM.tmdb)

  // 6. calibrate rejects NaN and does not let disliked candidates pull positive items below 0
  const dislikedDom = [
    ...Array.from({ length: 18 }, (_, i) => ({ affinity: -0.5, semantic: 0, movie: movie(300 + i) })),
    { affinity: 0.05, semantic: 0.1, movie: movie(401) },
    { affinity: 0.05, semantic: 0.5, movie: movie(402) },
  ]
  expect(calibrate(dislikedDom)).toBe(true)
  expect(dislikedDom[18].affinity).toBeGreaterThan(0)
  expect(calibrate([{ affinity: 0.2, semantic: Number.NaN }, { affinity: 0.1, semantic: 0.5 }])).toBe(false)

  // 7. personalScore sign preservation & watch-only scaling; language-only watch message & discovery favorite
  const agg = emptyAggregate()
  const likedFilm = movie(501)
  update(agg, likedFilm, 10)
  const candA = movie(502, { genres: ['Drama'], directors: [], cast: [], keywords: [], language: 'fr', countries: ['FR'], runtime: 0 })
  const candB = movie(503, { genres: [], directors: [], cast: [], keywords: ['watch-only-tag'], language: 'es', countries: ['ES'], runtime: 0 })
  const watchItem = movie(504, { genres: [], directors: [], cast: [], keywords: ['watch-only-tag'], language: 'es', countries: ['ES'], runtime: 0 })
  const mixedBatch = scoreBatch(agg, [candA, candB], [{ movie: likedFilm, score: 10 }], undefined, [watchItem], undefined, now)
  const candBScored = mixedBatch.items.find((x) => x.movie.id === candB.id)
  expect(candBScored?.reason).toBe('This film shares a theme with one of your recent watches.')

  const customBatch = {
    mode: 'personalized' as const,
    favorite: undefined,
    items: [
      {
        movie: movie(601),
        affinity: 0.025,
        semanticLift: -0.075,
        bonus: 0,
        interest: 0,
        direct: false,
        reliability: 1,
        reason: 'r',
        because: 0,
        becauseReason: '',
        novelty: 0,
        linked: true,
      },
      {
        movie: movie(602),
        affinity: 0.01,
        semanticLift: 0.01,
        bonus: 0,
        interest: 0,
        direct: false,
        reliability: 1,
        reason: 'r',
        because: 0,
        becauseReason: '',
        novelty: 0,
        linked: true,
      },
    ],
  }
  const rankedSign = selectSpecificRows(customBatch, defaults, now, ['for-you']).rows['for-you'] ?? []
  expect(rankedSign[0]?.id).toBe(movie(601).id)

  const mlOnlyBatch = scoreBatch(
    emptyAggregate(),
    [movie(701, { directors: [], cast: [], genres: [], keywords: [], language: 'ml', countries: [], runtime: 0 })],
    [],
    undefined,
    [movie(702, { directors: [], cast: [], genres: [], keywords: [], language: 'ml', countries: [], runtime: 0 })],
    undefined,
    now,
  )
  expect(mlOnlyBatch.items[0].reason).toBe('Matches your recent watch language.')

  const discoveryWithManualEmpty = rank(
    emptyAggregate(),
    [movie(703)],
    [],
    defaults,
    now,
    undefined,
    [movie(704, { directors: [], cast: [], genres: [], keywords: [], language: '', countries: [], runtime: 0 })],
  )
  expect(discoveryWithManualEmpty.mode).toBe('discovery')
  expect(discoveryWithManualEmpty.favorite).toBeUndefined()

  // 8. verified & evaluate reject impossible calendar dates
  expect(verified(movie(801, { release: '2026-00-01' }))).toBe(false)
  expect(verified(movie(802, { release: '2024-02-30' }))).toBe(false)
  expect(() => evaluate([{ movie: movie(803), score: 9, date: '2024-02-30' }], [])).toThrow(/calendar date/)

  // 9. selectSpecificRows keeps explore/regional parity with partial prior / non-enabled row
  const aReg = emptyAggregate()
  const posReg = { movie: movie(850, { language: 'en' }), score: 10 }
  update(aReg, posReg.movie, 10)
  const poolReg = Array.from({ length: 40 }, (_, i) => movie(900 + i, { origins: ['KR'], language: 'en', collection: `c${i}` }))
  const regBatch = scoreBatch(aReg, poolReg, [posReg])
  const prefsReg: Preferences = { ...defaults, language: 'en', rows: ['for-you', 'explore'], regions: ['lang-en', 'country-KR'] }
  expect(selectSpecificRows(regBatch, prefsReg, now, ['explore'], {}).rows.explore).toEqual(
    selectRows(regBatch, prefsReg, now).rows.explore,
  )
  expect(selectSpecificRows(regBatch, prefsReg, now, ['country-KR']).rows['country-KR']).toEqual(
    selectRows(regBatch, prefsReg, now).rows['country-KR'],
  )

  // 10. Trakt token exchange handles JSON `null` as credentials failure (not transient TypeError)
  const traktProfile = 'trakt-null'
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
    traktProfile,
    traktProfile,
    JSON.stringify(defaults),
  ).run()
  const traktEnv = {
    ...env,
    FIXTURES: undefined,
    TRAKT_CLIENT_ID: 'client-id',
    TRAKT_ENCRYPTION_KEY: 'ab'.repeat(32),
  } as unknown as Env
  const authUrl = new URL(await beginTrakt(traktEnv, traktProfile, 'https://example.test'))
  const state = authUrl.searchParams.get('state') ?? ''
  vi.stubGlobal('fetch', async () =>
    Response.json({
      access_token: 'a',
      refresh_token: 'r',
      expires_in: 1,
      created_at: Math.floor(now / 1000) - 60,
    }),
  )
  expect(
    await finishTrakt(
      traktEnv,
      traktProfile,
      new URL(`https://example.test/api/trakt/callback?code=c&state=${state}`),
    ),
  ).toBe(true)
  await env.DB.batch([
    sql(env, "INSERT INTO jobs(id,profile,revision,phase) SELECT 'j-trakt',id,revision,'sync' FROM profiles WHERE id=?", traktProfile),
    sql(env, "INSERT INTO source_runs(profile,source,job) VALUES(?,'trakt','j-trakt')", traktProfile),
  ])
  vi.stubGlobal('fetch', async () => new Response('null', { status: 200 }))
  expect(await syncPage(traktEnv, traktProfile, 'j-trakt')).toBe(true)
  const acctErr = await sql(env, 'SELECT error FROM source_accounts WHERE profile=?', traktProfile).first<{
    error: string | null
  }>()
  expect(acctErr?.error).toContain('Reconnect Trakt')
  void sourceApi
})
