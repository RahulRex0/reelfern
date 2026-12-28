import { env } from 'cloudflare:workers'
import { expect, it, vi } from 'vitest'
import worker from '../src/worker'
import { advance, dispatch, scheduled, type Payload } from '../src/server/jobs'
import { day, mutationBudget, sql, stepBudget } from '../src/server/common'
import { defaults, ROWS, type Rating, type RowId, type Status } from '../src/shared/types'
import { fixtureMovie } from '../src/engine/fixtures'
import { qrMatrix } from '../src/ui/qr'
import { meter } from './meter'

const origin = 'http://localhost'
const profileScores = (good: number): Rating[] =>
  Array.from({ length: 36 }, (_, i) => ({
    id: fixtureMovie(i + 1).id,
    score: i % 6 === good ? 10 : 1,
    date: '2020-12-24',
    kind: 'movie',
  }))
function harness() {
  const queue: Payload[] = []
  const bindings = {
    DB: env.DB,
    FIXTURES: 'local',
    REFRESH_WORKFLOW: { create: async (options: { params: Payload }) => queue.push(options.params) },
  } as unknown as Env
  async function finish() {
    let count = 0
    for (const payload of queue.splice(0)) {
      while (await advance(bindings, payload)) if (count++ > 100) throw new Error('Infinite job')
    }
  }
  const request = (
    path: string,
    cookie = '',
    body?: unknown,
    csrf = '',
    headers: Record<string, string> = {},
  ) =>
    worker.fetch(
      new Request(new URL(path, origin), {
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
        headers: { cookie, Origin: origin, 'content-type': 'application/json', 'x-csrf': csrf, ...headers },
      }),
      bindings,
    )
  async function user(key?: string) {
    const r = await request(key ? '/api/recover' : '/api/create', '', key ? { key } : {})
    const header = r.headers.get('Set-Cookie') ?? ''
    expect(header).toMatch(/Secure; HttpOnly; SameSite=Lax/)
    const cookie = header.split(';')[0]
    const first = (await r.json()) as { manifest: string; key: string }
    const status = async () => (await (await request('/api/status', cookie)).json()) as Status
    const csrf = (await status()).csrf
    const post = (path: string, data: unknown = {}) => request(`/api/${path}`, cookie, data, csrf)
    const load = (ratings: Rating[]) =>
      post('import', { batch: crypto.randomUUID(), total: 1, index: 0, ratings })
    return { ...first, cookie, status, post, load, csrf }
  }
  const page = async (manifest: string, row = 'for-you', extras = '') => {
    const response = await request(new URL(`catalog/movie/${row}${extras}.json`, manifest).href)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*')
    expect(response.headers.get('Cache-Control')).toContain('no-store')
    expect(response.status).toBe(200)
    return (
      (await response.json()) as {
        metas: { id: string; poster: string; releaseInfo: string; name: string; description?: string }[]
      }
    ).metas
  }
  return { queue, bindings, finish, request, user, page }
}
it('serves a public configurable root manifest with CORS for Stremio directories and builds valid TV QR matrices', async () => {
  const { request } = harness()
  const preflight = await request('/manifest.json', '', undefined, '', { Origin: 'https://web.stremio.com' })
  expect(preflight.status).toBe(200)
  expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*')
  const manifest = (await preflight.json()) as {
    id: string
    name: string
    description: string
    catalogs: unknown[]
    behaviorHints: { configurable: boolean; configurationRequired: boolean }
  }
  expect(manifest.id).toBe('io.github.rahulrex0.reelfern')
  expect(manifest.name).toBe('ReelFern • Movie Recommendation Rows')
  expect(manifest.description).toMatch(/movies only/i)
  expect(manifest.catalogs).toEqual([])
  expect(manifest.behaviorHints).toEqual({ configurable: true, configurationRequired: true })

  const optionsRes = await worker.fetch(
    new Request(new URL('/manifest.json', origin), { method: 'OPTIONS' }),
    { DB: env.DB, FIXTURES: 'local' } as unknown as Env,
  )
  expect(optionsRes.status).toBe(204)
  expect(optionsRes.headers.get('Access-Control-Allow-Origin')).toBe('*')

  const sampleUrl = `https://reelfern.rahulrex551.workers.dev/a/${'a'.repeat(43)}/manifest.json`
  const grid = qrMatrix(sampleUrl)
  expect(grid).not.toBeNull()
  expect(grid?.length).toBe(37)
  // Top-left finder core + dark module at (n - 8, 8)
  expect(grid?.[0].slice(0, 7)).toEqual([true, true, true, true, true, true, true])
  expect(grid?.[3][3]).toBe(true)
  expect(grid?.[37 - 8][8]).toBe(true)
  // Both format information copies must match around top-left and split edges
  expect(grid?.[8][36]).toBe(grid?.[0][8])
  expect(grid?.[36][8]).toBe(grid?.[8][0])
  // Version 7 draws alignment patterns centered at (6, 22) and (22, 6) over timing lines
  const v7 = qrMatrix(`https://reelfern.rahulrex551.workers.dev/a/${'y'.repeat(90)}/manifest.json`)
  expect(v7?.length).toBe(45)
  expect(v7?.[6][22]).toBe(true)
  expect(v7?.[5][22]).toBe(false)
  expect(v7?.[4][22]).toBe(true)
  expect(v7?.[22][6]).toBe(true)
  expect(v7?.[22][5]).toBe(false)
  expect(qrMatrix('x'.repeat(300))).toBeNull()
})

it('uses the same support email and a same-origin PNG in both Stremio manifests', async () => {
  const { request, user } = harness()
  const directory = await request('https://localhost:8787/manifest.json')
  const { contactEmail, logo } = (await directory.json()) as { contactEmail: string; logo: string }
  expect(contactEmail).toMatch(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
  expect(logo).toBe('https://localhost:8787/stremio.png')

  const profile = await user()
  const personal = await request(profile.manifest)
  expect(await personal.json()).toMatchObject({ contactEmail, logo: `${origin}/stremio.png` })
})

it('keeps a digest-only TV credential separate from settings, rejects CSRF and deletes pending data', async () => {
  const { request, user, finish } = harness()
  const a = await user()
  expect((await request('/api/status')).status).toBe(401)
  expect((await request('/api/delete', a.cookie, { confirm: true })).status).toBe(403)
  expect((await request('/api/edit', a.cookie, {}, a.csrf, { Origin: 'https://example.org' })).status).toBe(
    403,
  )
  expect((await request(a.manifest.replace('manifest.json', 'configure'))).headers.get('Location')).toBe(
    '/configure',
  )
  expect((await request('/api/recover', '', { key: a.manifest.split('/')[4] })).status).toBe(401)
  const profile = await sql(env, 'SELECT recovery,token FROM profiles').first()
  expect(JSON.stringify(profile)).not.toContain(a.key)
  expect(JSON.stringify(profile)).not.toContain(a.manifest.split('/')[4])
  await a.load(profileScores(4))
  const recover = await user(a.key)
  const recoveredStatus = await recover.status()
  expect(recoveredStatus.counts.movies).toBe(36)
  expect(recoveredStatus.manifest).toBe(a.manifest)
  const rotated = (await (await recover.post('rotate')).json()) as { manifest: string }
  expect(rotated.manifest).not.toBe(a.manifest)
  expect((await recover.status()).manifest).toBe(rotated.manifest)
  expect((await request(a.manifest)).status).toBe(404)
  await recover.post('revoke')
  expect((await recover.status()).manifest).toBeUndefined()
  const output = (await (await request('/api/export', recover.cookie)).json()) as { ratings: Rating[] }
  expect(output.ratings).toHaveLength(36)
  expect(JSON.stringify(output)).not.toContain(a.key)
  expect((await recover.post('delete', { confirm: true })).ok).toBe(true)
  await finish()
  for (const table of [
    'ratings',
    'sessions',
    'jobs',
    'items',
    'chunks',
    'shelves',
    'vectors',
    'contributions',
    'recommendation_history',
    'recommendation_rows',
  ]) {
    expect(await sql(env, `SELECT count(*) n FROM ${table}`).first('n')).toBe(0)
  }
  expect((await request(a.manifest)).status).toBe(404)
})
it('supports opposing tastes and stable private catalog pages with indexed exclusion reads', async () => {
  const { user, request, bindings, page, finish } = harness()
  const a = await user(),
    b = await user()
  await a.load(profileScores(0))
  await b.load(profileScores(2))
  await finish()
  const first = await page(a.manifest),
    second = await page(b.manifest)
  expect(first).toHaveLength(20)
  expect(first[0].id).not.toBe(second[0].id)
  expect(first[0].description).toBeUndefined()
  expect(first[0].poster).toBe(`${origin}/poster.svg`)
  const manifest = (await (await request(a.manifest)).json()) as {
    name: string
    description: string
    catalogs: { name: string; id: string; extra: unknown[] }[]
  }
  expect(manifest.name).toBe('ReelFern • Movie Recommendation Rows')
  expect(manifest.description).toMatch(/movies only/i)
  expect(manifest.catalogs.map((r) => r.id)).toEqual(defaults.rows)
  expect(manifest.catalogs[1].name).toBe(`Because You Watched ${(await a.status()).favorite}`)
  for (const { id } of manifest.catalogs) {
    const first = await page(a.manifest, id)
    expect((await page(a.manifest, id, '/skip%3D1'))[0]?.id).toBe(first[1]?.id)
    expect(await page(a.manifest, id, '/skip=9999')).toEqual([])
  }
  const bad = (x: string) => request(new URL(`catalog/movie/for-you/${x}.json`, a.manifest).href)
  for (const value of ['skip=-1', 'skip=3.5', 'skip=2&skip=3', 'skip=%ZZ', 'skip=1e3'])
    expect((await bad(value)).status).toBe(400)
  const usage = meter(env.DB)
  bindings.DB = usage.db
  const spy = vi.spyOn(globalThis, 'fetch')
  try {
    expect(await page(a.manifest)).toEqual(first)
    expect(spy).not.toHaveBeenCalled()
  } finally {
    spy.mockRestore()
  }
  expect(usage.counts.writes).toBe(0)
  expect(usage.counts.statements).toBe(2)
  console.log('Catalog read (20 movies)', usage.counts)
  bindings.DB = env.DB
  for (const [i, change] of [{ score: 1 }, { watched: true }, { hidden: true }].entries()) {
    await a.post('edit', { id: first[i].id, ...change })
    expect((await page(a.manifest)).map((m) => m.id)).not.toContain(first[i].id)
  }
  await finish()
  expect(await page(b.manifest)).toEqual(second)
  const rotated = (await (await a.post('rotate')).json()) as { manifest: string }
  expect((await request(a.manifest)).status).toBe(404)
  expect((await request(rotated.manifest)).status).toBe(200)
  await a.post('revoke')
  expect((await request(rotated.manifest)).status).toBe(404)
  expect((await request(b.manifest)).status).toBe(200)
})
it('keeps a published version during quota pressure and coalesces scheduled and manual work', async () => {
  const h = harness(),
    a = await h.user()
  await h.finish()
  expect((await a.status()).mode).toBe('discovery')
  const original = await h.page(a.manifest)
  const p = (await sql(env, 'SELECT id FROM profiles').first<string>('id')) as string
  await sql(env, 'UPDATE profiles SET next_due=0').run()
  await scheduled(h.bindings)
  expect(h.queue.length).toBe(1)
  expect(await dispatch(h.bindings, p)).toBe(false)
  expect((await a.post('refresh')).status).toBe(429)
  await sql(env, "UPDATE counters SET amount=? WHERE key LIKE 'steps:%'", stepBudget).run()
  await h.finish()
  expect((await a.status()).retryAt).toBe((Math.floor(Date.now() / day) + 1) * day)
  expect(await h.page(a.manifest)).toEqual(original)
  await sql(env, 'UPDATE profiles SET next_due=0').run()
  expect(await dispatch(h.bindings, p)).toBe(false)
  expect(h.queue.length).toBe(0)
  expect((await a.status()).retryAt).toBe((Math.floor(Date.now() / day) + 1) * day)
  await sql(env, 'DELETE FROM counters').run()
  await sql(env, 'UPDATE profiles SET next_due=0').run()
  await scheduled(h.bindings)
  await h.finish()
  expect((await a.status()).error).toBeNull()
  expect((await a.post('refresh')).ok).toBe(true)
  await h.finish()
  expect((await a.post('refresh')).status).toBe(429)
})
it('rejects invalid and conflicting retries, honors edits and row order', async () => {
  const h = harness(),
    a = await h.user()
  const [row] = profileScores(3)
  const payload = { batch: crypto.randomUUID(), index: 0, total: 1, ratings: [row] }
  expect((await a.post('import', payload)).ok).toBe(true)
  expect((await a.post('import', payload)).ok).toBe(true)
  expect((await a.post('import', { ...payload, ratings: [{ ...row, score: 5 }] })).status).toBe(409)
  for (const data of [
    { date: '2026-02-30' },
    { score: 0 },
    { score: 1.5 },
    { kind: 'raw' },
    { id: 'javascript:alert(1)' },
  ]) {
    expect((await a.load([{ ...row, ...data } as Rating])).status).toBe(400)
  }
  // Older profiles only have the single language field.
  const prefs = { ...defaults, rows: ['language', 'for-you'], language: 'fr', regions: undefined }
  await a.post('preferences', prefs)
  await h.finish()
  const manifest = (await (await h.request(a.manifest)).json()) as {
    catalogs: { id: string; name: string }[]
  }
  expect(manifest.catalogs.map((r) => r.id)).toEqual(prefs.rows)
  expect(manifest.catalogs[0].name).toContain('French')
  expect((await h.request(new URL('catalog/movie/explore.json', a.manifest).href)).status).toBe(404)
  expect((await a.post('preferences', { ...prefs, rows: ['unknown'] })).status).toBe(400)
})

it('serializes identical simultaneous chunks and refuses new import writes at the daily reserve', async () => {
  const h = harness(),
    a = await h.user()
  const batch = crypto.randomUUID()
  const request = { batch, index: 0, total: 1, ratings: profileScores(0) }
  const attempts = await Promise.all([a.post('import', request), a.post('import', request)])
  expect(attempts.map((x) => x.status)).toEqual([200, 200])
  expect(await attempts[0].json()).toEqual(await attempts[1].json())
  expect(await sql(env, 'SELECT count(*) n FROM ratings').first('n')).toBe(36)
  expect(await sql(env, 'SELECT count(*) n FROM uploads').first('n')).toBe(0)
  await sql(env, "UPDATE counters SET amount=? WHERE key LIKE 'mutations:%'", mutationBudget).run()
  const extra = { ...request.ratings[0], id: 'tt0700000' }
  expect((await a.load([extra])).status).toBe(429)
  expect(await sql(env, 'SELECT count(*) n FROM ratings').first('n')).toBe(36)
})

it('discards an obsolete checkpoint without changing the active catalog', async () => {
  const h = harness(),
    a = await h.user()
  await h.finish()
  const original = await h.page(a.manifest)
  await a.load(profileScores(1))
  const old = h.queue.shift()
  if (!old) throw new Error('Expected a queued refresh.')
  expect(await advance(h.bindings, old)).toBe(true)
  await a.post('edit', { id: 'tt0000001', score: 10 })
  expect(await advance(h.bindings, old)).toBe(false)
  expect(await h.page(a.manifest)).toEqual(original)
  await h.finish()
  expect(await h.page(a.manifest)).not.toEqual(original)
})

it('keeps regional catalogs opt-in through rating, removal, refresh and profile recovery', async () => {
  const h = harness()
  const a = await h.user()
  const catalogIds = async () =>
    ((await (await h.request(a.manifest)).json()) as { catalogs: { id: string }[] }).catalogs.map((c) => c.id)
  const initial = (await a.status()).preferences
  expect(initial.regions).toEqual([])
  expect(initial.language).toBeUndefined()
  expect(await catalogIds()).toEqual(['for-you', 'because', 'hidden-gems', 'new-releases', 'explore'])
  await a.post('edit', { id: fixtureMovie(1).id, score: 10 })
  await h.finish()
  expect((await a.status()).preview).not.toHaveProperty('language')
  expect(await catalogIds()).toEqual(initial.rows)
  const rows = ['language', ...initial.rows]
  expect((await a.post('preferences', { ...initial, rows, regions: ['lang-ml'] })).status).toBe(200)
  await h.finish()
  expect((await a.status()).preview.language?.length).toBeGreaterThan(0)
  expect(await catalogIds()).toEqual(rows)
  // Clearing the list takes precedence over a legacy language value, including on reload.
  const cleared = { ...initial, language: 'ml', regions: [] }
  expect((await a.post('preferences', { ...cleared, rows })).status).toBe(400)
  expect((await a.post('preferences', { ...cleared, rows: [] })).status).toBe(400)
  expect((await a.post('preferences', cleared)).status).toBe(200)
  expect(await catalogIds()).toEqual(initial.rows)
  expect((await h.request(new URL('catalog/movie/language.json', a.manifest).href)).status).toBe(404)
  await h.finish()
  const recovered = await h.user(a.key)
  const saved = await recovered.status()
  expect(saved.preferences.regions).toEqual([])
  expect(saved.preview).not.toHaveProperty('language')
  expect(await catalogIds()).toEqual(initial.rows)
})

it('retains private regional choices and never shows a prior language under a different label', async () => {
  const h = harness(),
    a = await h.user(),
    b = await h.user()
  await h.finish()
  const config = {
    ...defaults,
    regions: ['lang-ta', 'country-KR', 'country-JP', 'lang-hi'],
    language: 'ta',
    rows: ['country-JP', 'language', 'lang-hi', 'country-KR', 'for-you'],
  }
  expect((await a.post('preferences', config)).status).toBe(200)
  expect(await h.page(a.manifest, 'language')).toEqual([])
  const getManifest = async (link: string) =>
    ((await (await h.request(link)).json()) as { catalogs: { id: string; name: string }[] }).catalogs
  const manifest = await getManifest(a.manifest)
  expect(manifest.map((x) => x.id)).toEqual(config.rows)
  expect(manifest.map((x) => x.name)).toEqual([
    'Movies from Japan',
    'Tamil Movies for You',
    'Hindi Movies for You',
    'Movies from South Korea',
    'Discover Movies',
  ])
  expect((await getManifest(b.manifest)).map((x) => x.id)).toEqual(defaults.rows)
  await h.finish()
  for (const row of config.rows.slice(0, 4)) {
    const page = await h.page(a.manifest, row)
    expect(page.length).toBeGreaterThan(0)
    for (const { id } of page) {
      const movie = fixtureMovie(Number(id.slice(2)))
      if (row === 'language') expect(movie.language).toBe('ta')
      else if (row === 'lang-hi') expect(movie.language).toBe('hi')
      else expect(movie.origins).toContain(row.slice(8))
    }
  }
  for (const regions of [
    ['country-XA'],
    ['lang-en', 'lang-en'],
    ['lang-hi', 'lang-en', 'lang-ko', 'lang-ta', 'lang-es'],
    ['lang-en&foo=1'],
  ]) {
    expect((await a.post('preferences', { ...defaults, regions })).status).toBe(400)
  }
  expect((await a.post('preferences', { ...defaults, rows: ['country-JP'] })).status).toBe(400)
})

it('filters saved country rows before paging the preview and TV catalogs', async () => {
  const h = harness()
  const a = await h.user()
  const config = {
    ...defaults,
    regions: ['country-IN', 'country-FR', 'lang-en'],
    rows: ['language', 'country-FR', 'lang-en', 'for-you'],
  }
  expect((await a.post('preferences', config)).status).toBe(200)
  await h.finish()
  const { preview: before } = await a.status()
  const film = before['lang-en']?.[0]
  if (!film) throw new Error('Missing English fixture')
  const ids = async (row: string, skip = 0) =>
    (await h.page(a.manifest, row, `/skip=${skip}`)).map((m) => m.id)
  const countries = ['language', 'country-FR'] as const
  const reserves = await Promise.all(countries.map((row) => ids(row, 20)))

  // Simulate a pre-fix snapshot with one English film leading both country rows.
  await env.DB.batch([
    sql(
      env,
      'UPDATE movies SET data=json_patch(data,?) WHERE id=?',
      JSON.stringify({ origins: ['US', 'IN', 'FR'], countries: ['US', 'IN', 'FR'] }),
      film.id,
    ),
    sql(
      env,
      `UPDATE shelves SET picks=json_set(picks,'$[0]',json(?))
       WHERE row IN ('language.country-IN','country-FR')`,
      JSON.stringify(film),
    ),
  ])
  const { preview } = await a.status()
  for (const [i, row] of countries.entries()) {
    const expected = [...(before[row] ?? []).slice(1).map((m) => m.id), ...reserves[i]]
    expect(expected.length).toBeGreaterThan(20)
    expect(preview[row]?.map((m) => m.id)).toEqual(expected.slice(0, 20))
    expect(await ids(row)).toEqual(expected.slice(0, 20))
    expect(await ids(row, 20)).toEqual(expected.slice(20))
  }
  for (const row of ['lang-en', 'for-you'] as const) {
    expect(preview[row]).toEqual(before[row])
    expect(await ids(row)).toEqual(before[row]?.map((m) => m.id))
  }
})

it('removes recordings from saved previews and TV pages before applying offsets, without a refresh', async () => {
  const h = harness()
  const a = await h.user()
  await h.finish()
  const first = (await a.status()).preview['for-you'] ?? []
  const ids = async (skip: number) =>
    (await h.page(a.manifest, 'for-you', `/skip=${skip}`)).map((m) => m.id)
  const all = [...first.map((m) => m.id), ...(await ids(20))]
  expect(all).toHaveLength(24)

  // Include two legacy recordings and a flagged alternate on the second page.
  const patches = [
    { genres: ['Music'], keywords: ['concert'] },
    { overview: 'Recorded live at the theatre.' },
    { performanceRecording: true },
  ]
  const removed = [all[0], all[2], all[21]]
  await env.DB.batch(
    patches.map((patch, i) =>
      sql(env, 'UPDATE movies SET data=json_patch(data,?) WHERE id=?', JSON.stringify(patch), removed[i]),
    ),
  )
  const expected = all.filter((id) => !removed.includes(id))
  const preview = (await a.status()).preview['for-you'] ?? []
  expect(preview.map((m) => m.id)).toEqual(expected.slice(0, 20))
  expect(preview[0]).toEqual(first[1])
  for (const skip of [0, 1, 20]) expect(await ids(skip)).toEqual(expected.slice(skip, skip + 20))
})

it('loads ten preview rows in three D1 calls and matches TV exclusions before a refresh', async () => {
  const h = harness()
  const a = await h.user()
  const rows = [...(Object.keys(ROWS) as RowId[]), 'lang-ta', 'country-KR', 'country-JP'] as const
  const config = { ...defaults, regions: ['lang-ml', 'lang-ta', 'country-KR', 'country-JP'], rows }
  expect((await a.post('preferences', config)).status).toBe(200)
  await h.finish()
  const { db, counts } = meter(env.DB)
  h.bindings.DB = db
  const { preview } = await a.status()
  expect(counts.calls).toBe(3)
  expect(counts.writes).toBe(0)
  expect(Object.keys(preview)).toEqual(rows)
  for (const id of rows) {
    const page = await h.page(a.manifest, id)
    expect(preview[id]?.map((movie) => movie.id)).toEqual(page.slice(0, 20).map((movie) => movie.id))
  }
  const seen = preview['country-KR']?.[0]
  expect(seen).toBeDefined()
  expect((await a.post('edit', { id: seen?.id, watched: true })).status).toBe(200)
  const pending = await a.status()
  expect(Object.values(pending.preview).flat().some((movie) => movie?.id === seen?.id)).toBe(false)
  expect((await h.page(a.manifest, 'country-KR')).some((movie) => movie.id === seen?.id)).toBe(false)
})
