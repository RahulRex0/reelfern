import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import worker, { RefreshWorkflow } from '../src/worker'
import { DeferredNuvioSave, recoverNuvioSave } from '../src/server/nuvio-save'
import { advance, scheduled, type Payload } from '../src/server/jobs'
import { day, sql } from '../src/server/common'
import type { LibraryItem, Status } from '../src/shared/types'
import nuvioDiagnostics from '../src/shared/nuvio-diagnostics.json'
import diagnostics from '../src/shared/stremio-diagnostics.json'
import { STREMIO_PAGE_SIZE } from '../src/providers/stremio'
import { fixtureMovie } from '../src/engine/fixtures'
import { meter } from './meter'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const origin = 'https://example.test'
const cred = { index: 2, access: 'synthetic-nuvio-access', refresh: 'synthetic-nuvio-refresh' }
const watched = (content_id: string, watched_at = 1_760_000_000_001) => ({
  content_id,
  watched_at,
  content_type: 'movie',
  profile_id: 2,
})
const event = (event_id: number, content_id: string, operation = 'upsert') => ({
  ...watched(content_id),
  event_id,
  operation,
})

const nuvioSave = () =>
  sql(
    env,
    "SELECT nuvio_save_state AS state,nuvio_saved_at AS savedAt FROM history_accounts WHERE source='nuvio'",
  ).first()
const nuvioSealed = () =>
  sql(env, "SELECT sealed FROM history_accounts WHERE source='nuvio'").first<string>('sealed')

async function setup() {
  let now = Date.UTC(2026, 11, 14)
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { db, counts } = meter(env.DB)
  const queue: Payload[] = []
  const bindings = {
    ...env,
    DB: db,
    FIXTURES: undefined,
    TMDB_READ_TOKEN: 'test',
    HISTORY_ENCRYPTION_KEY: 'cf'.repeat(32),
    REFRESH_WORKFLOW: { create: async ({ params }: { params: Payload }) => queue.push(params) },
  } as unknown as Env
  let rotations = 0
  const provider = {
    snapshot: [
      watched('tt0000001'),
      watched('tmdb:8000002'),
      { ...watched('tt0000003'), content_type: 'series' },
    ],
    delta: [event(8, 'tt0000004')],
    calls: [] as string[],
    cursors: [] as number[],
    stremio: [
      { id: 'tt0000001', mtime: 5000, count: 1 },
      { id: 'tt0000003', mtime: 4000, count: 0 },
      { id: 'tt0000008', mtime: 2000, count: 1 },
    ],
    stremioMeta: undefined as [string, number][] | undefined,
    stremioFailure: null as Response | null,
    stremioCalls: [] as string[],
    fetched: [] as string[][],
    partial: false,
    locked: false as boolean | undefined,
    lockedUntil: null as string | null,
    nuvioId: 'slot',
    refreshFailure: null as Response | null,
    refreshes: [] as string[],
    afterIssue: async () => {},
    limited: false,
    during: async () => {},
  }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const u = new URL(url)
    if (u.host === 'api.themoviedb.org') {
      if (u.pathname.startsWith('/3/find/'))
        return Response.json({ movie_results: [{ id: 8_000_000 + Number(u.pathname.slice(10)) }] })
      const match = u.pathname.match(/^\/3\/movie\/(\d+)$/)
      if (match) {
        const m = fixtureMovie(Number(match[1]) - 8_000_000)
        return Response.json({
          id: m.tmdb,
          imdb_id: m.id,
          title: m.name,
          release_date: m.release,
          poster_path: '/film.jpg',
          original_language: 'ml',
          genres: [{ name: 'Drama' }],
        })
      }
      return Response.json({ results: Array.from({ length: 20 }, (_, i) => ({ id: 8000001 + i })) })
    }
    if (u.origin === 'https://api.strem.io') {
      provider.stremioCalls.push(u.pathname)
      const body = JSON.parse(String(init.body))
      if (body.authKey !== 'synthetic-stremio-session') throw Error('Wrong session')
      if (u.pathname === '/api/getUser')
        return provider.stremioFailure ?? Response.json({ result: { _id: 'sample-owner' } })
      if (body.collection !== 'libraryItem') throw Error('Wrong collection')
      if (u.pathname === '/api/datastoreMeta')
        return Response.json({ result: provider.stremioMeta ?? provider.stremio.map((r) => [r.id, r.mtime]) })
      if (u.pathname === '/api/datastoreGet') {
        provider.fetched.push(body.ids)
        const items = provider.stremio
          .filter((r) => body.ids.includes(r.id))
          .map((r) => ({ _id: r.id, _mtime: r.mtime, type: 'movie', state: { timesWatched: r.count } }))
        return Response.json({ result: provider.partial ? items.slice(1) : items })
      }
      throw Error('Unexpected Stremio write')
    }
    if (u.origin !== 'https://api.nuvio.tv') throw Error('Unexpected host')
    const name = u.pathname.split('/').pop() ?? ''
    provider.calls.push(name)
    const body = JSON.parse(String(init.body))
    if (name === 'token') {
      provider.refreshes.push(body.refresh_token)
      if (provider.refreshFailure) return provider.refreshFailure
      // Model a single-use grant. The old token stops working before the response arrives.
      if (body.refresh_token !== (rotations ? `rotated.refresh.${rotations}` : cred.refresh))
        return Response.json({ error_code: 'refresh_token_already_used' }, { status: 400 })
      const issued = ++rotations
      await provider.afterIssue()
      return Response.json({
        access_token: `rotated.access.${issued}`,
        refresh_token: `rotated.refresh.${issued}`,
        expires_in: 3600,
      })
    }
    if (name === 'sync_pull_profiles')
      return Response.json([
        {
          user_id: 'owner',
          id: provider.nuvioId,
          name: 'Cinema',
          profile_index: 2,
          pin_enabled: provider.locked,
          pin_locked_until: provider.lockedUntil,
        },
      ])
    if (body.p_profile_id !== 2) throw Error('Wrong profile')
    if (name === 'sync_get_watched_items_delta_cursor') return Response.json(7)
    if (name === 'sync_pull_watched_items') {
      await provider.during()
      return Response.json(provider.snapshot.slice((body.p_page - 1) * 100, body.p_page * 100))
    }
    if (name === 'sync_pull_watched_items_delta') {
      provider.cursors.push(body.p_since_event_id)
      if (provider.limited) return new Response(null, { status: 429, headers: { 'Retry-After': '7200' } })
      return Response.json(provider.delta.filter((e) => e.event_id > body.p_since_event_id).slice(0, 100))
    }
    throw Error('Unexpected write')
  })
  let cookie = '',
    csrf = ''
  const request = (path: string, body?: unknown) =>
    worker.fetch(
      new Request(new URL(path, origin), {
        headers: { cookie, origin, 'X-CSRF': csrf, 'Content-Type': 'application/json' },
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
      }),
      bindings,
    )
  const api = (path: string, body?: unknown) => request(`/api/${path}`, body)
  const status = async () => (await (await api('status')).json()) as Status
  const create = await api('create', {})
  const { manifest } = (await create.json()) as { manifest: string }
  cookie = create.headers.get('set-cookie')?.split(';')[0] ?? ''
  csrf = (await status()).csrf
  const catalog = async () =>
    (
      (await (await request(new URL('catalog/movie/for-you.json', manifest).href)).json()) as {
        metas: { id: string }[]
      }
    ).metas.map((m) => m.id)
  const library = async () => ((await (await api('library')).json()) as { items: LibraryItem[] }).items
  const finish = async () => {
    let steps = 0
    while (queue.length) {
      const payload = queue.shift()
      if (!payload) throw Error('Missing workflow payload')
      while (await advance(bindings, payload)) {
        if (++steps > 110) throw Error('Runaway job')
      }
    }
    const end = await status()
    if (end.error) throw Error(end.error)
    return end
  }
  const schedule = async (hours: number) => {
    now += (day * hours) / 24
    await scheduled(bindings)
  }
  const tick = async (hours: number) => {
    await schedule(hours)
    return finish()
  }
  return { api, status, provider, finish, tick, schedule, catalog, library, counts, queue, bindings }
}

it('connects, reads the snapshot then deltas, excludes all identities, refreshes automatically and unlinks safely', async () => {
  const h = await setup()
  const { api, provider, finish, catalog, library, tick, status } = h
  await api('import', {
    batch: crypto.randomUUID(),
    index: 0,
    total: 1,
    ratings: [{ id: 'tt0000001', score: 10, date: '2026-02-01', kind: 'movie' }],
  })
  await api('edit', { id: 'tt0000002', watched: true })
  expect((await api('nuvio/connect', cred)).status).toBe(200)
  expect((await api('nuvio/connect', cred)).status).toBe(409)
  const first = await finish()
  expect(first.nuvio).toMatchObject({ name: 'Cinema', watched: 3, pending: 0, error: null, syncing: false })
  expect(first.counts.scored).toBe(1)
  expect(first.nextDue).toBe(Date.now() + day / 2)
  expect(provider.calls.indexOf('sync_get_watched_items_delta_cursor')).toBeLessThan(
    provider.calls.indexOf('sync_pull_watched_items'),
  )
  expect(provider.cursors).toEqual([7])
  const original = await catalog()
  expect(original.length).toBeGreaterThan(0)
  for (const id of ['tt0000001', 'tt0000002', 'tt0000004']) expect(original).not.toContain(id)
  const list = await library()
  expect(list.filter((m) => m.nuvio)).toHaveLength(3)
  expect(list.find((m) => m.id === 'tt0000001')).toMatchObject({ score: 10, source: 'csv' })
  expect(list.find((m) => m.id === 'tt0000002')).toMatchObject({ watched: true, nuvio: true, score: null })
  const dump = await (await api('export')).text()
  const sealed = await sql(env, 'SELECT sealed FROM history_accounts').first<string>('sealed')
  for (const secret of [cred.access, cred.refresh]) {
    expect(dump + JSON.stringify(await status()) + sealed).not.toContain(secret)
  }
  expect(JSON.parse(dump).history).toHaveLength(3)
  provider.delta = [event(9, 'tt0000004', 'delete'), event(10, original[0]), event(11, original[0])]
  await tick(11)
  expect(provider.cursors).toEqual([7])
  const again = await tick(1)
  expect(provider.cursors).toEqual([7, 8])
  expect(provider.calls.filter((c) => c === 'sync_pull_watched_items')).toHaveLength(1)
  expect(again.nuvio.watched).toBe(3)
  expect(again.nuvio.lastSync).toBe(Date.now())
  expect((await library()).find((m) => m.id === 'tt0000004')).toBeUndefined()
  expect(await catalog()).not.toContain(original[0])
  expect((await api('nuvio/disconnect', {})).ok).toBe(true)
  const off = await finish()
  expect(off.nuvio).toMatchObject({ name: null, watched: 0 })
  expect((await library()).map((m) => m.id)).toEqual(['tt0000001', 'tt0000002'])
  expect((await library())[1].watched).toBe(true)
  expect(off.counts.scored).toBe(1)
  expect(await sql(env, 'SELECT count(*) n FROM history_accounts').first('n')).toBe(0)
  const calls = provider.calls.length
  await tick(25)
  expect(provider.calls).toHaveLength(calls)
})

it('protects a saved feed during provider throttling and resumes at the prior event cursor', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  const a = await h.finish()
  expect(a.mode).toBe('personalized')
  h.provider.limited = true
  const b = await h.tick(12)
  expect(b.nuvio.error).toContain('paused')
  expect(b.nuvio.retryAt).toBe(Date.now() + 7200000)
  expect(b.retryAt).toBeNull()
  expect(b.nuvio.watched).toBe(a.nuvio.watched)
  expect(b.nuvio.lastSync).toBe(a.nuvio.lastSync)
  expect(b.nextDue).toBe(Date.now() + 7200000)
  const calls = h.provider.calls.length
  expect((await h.api('refresh', {})).status).toBe(200)
  expect((await h.finish()).nuvio.retryAt).toBe(b.nuvio.retryAt)
  await h.tick(1)
  expect(h.provider.calls.length).toBe(calls)
  h.provider.limited = false
  h.provider.delta = [event(9, 'tt0000002'), event(10, 'tt0000005')]
  const c = await h.tick(1)
  expect(c.nuvio.watched).toBe(4)
  expect(c.nuvio.error).toBeNull()
  expect(c.nuvio.retryAt).toBeNull()
  expect(h.provider.cursors).toEqual([7, 8, 8])
})

it('saves each rotation even when the subsequent profile check pauses sync for a PIN', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  await h.finish()
  expect(h.provider.refreshes).toEqual([])
  expect(await nuvioSave()).toEqual({ state: null, savedAt: null })
  for (let cycle = 1; cycle <= 3; cycle++) {
    h.provider.locked = cycle === 2
    const before = await nuvioSealed()
    const { nuvio } = await h.tick(13)
    if (h.provider.locked) expect(nuvio.error).toContain('PIN')
    else expect(nuvio).toMatchObject({ error: null, lastSync: Date.now() })
    expect(await nuvioSave()).toEqual({ state: 'saved', savedAt: Date.now() })
    expect(await nuvioSealed()).not.toBe(before)
  }
  expect(h.provider.refreshes).toEqual([cred.refresh, 'rotated.refresh.1', 'rotated.refresh.2'])
  const events = (await sql(env, "SELECT * FROM error_events WHERE phase='nuvio'").all()).results
  const dump = await (await h.api('export')).text()
  expect(dump + JSON.stringify([await h.status(), events]) + (await nuvioSealed())).not.toMatch(
    /rotated\.(access|refresh)|synthetic-nuvio|nuvio_save/,
  )
})

it('keeps a rotation exclusive when an edit starts a replacement job before the response arrives', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  await h.finish()
  const before = await nuvioSealed()
  let during: unknown
  h.provider.afterIssue = async () => {
    h.provider.afterIssue = async () => {}
    const edit = await h.api('edit', { id: 'tt0000001', watched: true })
    const replacement = h.queue.shift()
    if (!edit.ok || !replacement) throw Error('Expected the edit to dispatch a replacement job')
    if (await advance(h.bindings, replacement)) h.queue.push(replacement)
    during = await nuvioSave()
  }
  const result = await h.tick(13)
  expect(during).toEqual({ state: 'pending', savedAt: null })
  expect(h.provider.refreshes).toEqual([cred.refresh])
  expect(result.nuvio.error).toBeNull()
  expect(await nuvioSave()).toEqual({ state: 'saved', savedAt: Date.now() })
  expect(await nuvioSealed()).not.toBe(before)
  h.provider.delta = [event(9, 'tt0000005')]
  const later = await h.tick(13)
  expect(later.nuvio).toMatchObject({ error: null, watched: 4, lastSync: Date.now() })
  expect(h.provider.refreshes).toEqual([cred.refresh, 'rotated.refresh.1'])
  expect(await sql(env, "SELECT code FROM error_events WHERE phase='nuvio'").first()).toBeNull()
})

it('records only the safe refresh failure and resumes from the saved cursor after 12 hours', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  await h.finish()
  const { nuvio: first } = await h.tick(13)
  const savedAt = Date.now()
  const sealed = await nuvioSealed()
  expect(await nuvioSave()).toEqual({ state: 'saved', savedAt })
  const code = 'nuvio:refresh:refresh_token_not_found'
  h.provider.refreshFailure = Response.json(
    { error_code: 'refresh_token_not_found', msg: `private detail ${cred.refresh}` },
    { status: 400 },
  )
  const paused = (await h.tick(12)).nuvio
  expect(paused).toMatchObject({
    lastSync: first.lastSync,
    watched: first.watched,
    retryAt: Date.now() + day / 2,
  })
  expect(paused.error).toContain('Reconnect your Nuvio profile')
  expect(paused.error).not.toMatch(/private|synthetic|nuvio:|refresh_token/)
  expect(await nuvioSave()).toEqual({ state: 'rejected', savedAt })
  expect(await nuvioSealed()).toBe(sealed)
  expect(h.provider.refreshes).toEqual([cred.refresh, 'rotated.refresh.1'])
  const account = () => sql(env, "SELECT error,attempts FROM history_accounts WHERE source='nuvio'").first()
  expect(await account()).toEqual({ error: `${paused.error} [${code}]`, attempts: 1 })
  const log = () => sql(env, "SELECT code,reason,count FROM error_events WHERE phase='nuvio'").first()
  const record = { code, reason: nuvioDiagnostics[code], count: 1 }
  expect(await log()).toEqual(record)
  const calls = h.provider.calls.length
  h.provider.refreshFailure = null
  h.provider.delta = [event(9, 'tt0000005')]
  await h.tick(11)
  expect(h.provider.calls).toHaveLength(calls)
  expect((await h.tick(1)).nuvio).toMatchObject({ error: null, retryAt: null, watched: 4 })
  expect(h.provider.cursors).toEqual([7, 8, 8])
  expect(h.provider.refreshes).toEqual([cred.refresh, 'rotated.refresh.1', 'rotated.refresh.1'])
  expect(await nuvioSave()).toEqual({ state: 'saved', savedAt: Date.now() })
  expect(await nuvioSealed()).not.toBe(sealed)
  expect(await account()).toEqual({ error: null, attempts: 0 })
  expect(await log()).toEqual(record)
})

it('does not recommend disconnecting a profile for an ambiguous legacy Nuvio pause', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  const { nuvio } = await h.finish()
  const retryAt = Date.now() + day / 2
  await sql(
    env,
    "UPDATE history_accounts SET error=?,retry_at=? WHERE source='nuvio'",
    'Reconnect your profile to resume sync. Saved watches are preserved.',
    retryAt,
  ).run()
  const paused = (await h.status()).nuvio
  expect(paused.error).toContain('automatically')
  expect(paused.error).not.toMatch(/Reconnect|PIN|nuvio:/)
  expect(paused).toMatchObject({ watched: nuvio.watched, lastSync: nuvio.lastSync, retryAt })
  expect((await h.api('refresh', {})).status).toBe(200)
  expect((await h.finish()).nuvio.retryAt).toBe(retryAt)
})

it('rechecks a PIN only on accepted Refresh and resumes from the saved cursor once unlocked', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  const { nuvio: original } = await h.finish()
  h.provider.locked = true
  h.provider.delta = [event(9, 'tt0000005')]
  const paused = (await h.tick(12)).nuvio
  expect(paused).toMatchObject({
    watched: original.watched,
    lastSync: original.lastSync,
    retryAt: Date.now() + day / 2,
  })
  expect(paused.error).toContain('PIN')
  expect(paused.error).toContain('Refresh')
  expect(paused.error).not.toMatch(/Reconnect|nuvio:/)
  const code = 'nuvio:profile:pin_enabled'
  expect(await sql(env, "SELECT error FROM history_accounts WHERE source='nuvio'").first('error')).toBe(
    `${paused.error} [${code}]`,
  )
  expect(await sql(env, "SELECT code FROM error_events WHERE phase='nuvio'").first('code')).toBe(code)
  expect(h.provider.cursors).toEqual([7])
  const checks = () => h.provider.calls.filter((name) => name === 'sync_pull_profiles').length
  const before = checks()
  expect((await h.api('refresh', {})).status).toBe(200)
  expect((await h.finish()).nuvio.error).toBe(paused.error)
  expect(checks()).toBe(before + 1)
  expect(h.provider.cursors).toEqual([7])
  h.provider.locked = false
  expect((await h.api('refresh', {})).status).toBe(429)
  expect((await h.status()).nuvio.retryAt).toBe(paused.retryAt)
  await h.tick(0.1)
  expect(checks()).toBe(before + 1)
  expect((await h.api('refresh', {})).status).toBe(200)
  expect((await h.finish()).nuvio).toMatchObject({ watched: 4, error: null, retryAt: null })
  expect(h.provider.cursors).toEqual([7, 8])
})

it('honors a temporary Nuvio lock, keeps watches and resumes automatically after it expires', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  const first = await h.finish()
  const until = Date.now() + (day * 14) / 24
  h.provider.lockedUntil = new Date(until).toISOString()
  const paused = (await h.tick(12)).nuvio
  expect(paused).toMatchObject({
    watched: first.nuvio.watched,
    lastSync: first.nuvio.lastSync,
    retryAt: until,
  })
  expect(paused.error).toContain('temporarily locked')
  expect(paused.error).not.toMatch(/Reconnect|nuvio:/)
  expect(await sql(env, "SELECT code FROM error_events WHERE phase='nuvio'").first('code')).toBe(
    'nuvio:profile:temporary_lock',
  )
  const calls = h.provider.calls.length
  expect((await h.api('refresh', {})).status).toBe(200)
  expect((await h.finish()).nuvio.retryAt).toBe(until)
  await h.tick(1)
  expect(h.provider.calls.length).toBe(calls)
  expect((await h.tick(1)).nuvio).toMatchObject({ watched: 3, error: null, retryAt: null })
  expect(h.provider.cursors).toEqual([7, 8])
})

it('backs off unknown lock metadata, keeps the cursor, and refuses a replaced slot before reporting locks', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  await h.finish()
  h.provider.locked = undefined
  const paused = (await h.tick(12)).nuvio
  expect(paused.error).toContain('could not confirm')
  expect(paused.error).not.toMatch(/Reconnect|nuvio:/)
  expect(paused.retryAt).toBe(Date.now() + day / 24)
  expect(await sql(env, "SELECT code FROM error_events WHERE phase='nuvio'").first('code')).toBe(
    'nuvio:profile:unknown_lock',
  )
  const calls = h.provider.calls.length
  expect((await h.api('refresh', {})).status).toBe(200)
  await h.finish()
  expect(h.provider.calls.length).toBe(calls)
  h.provider.locked = false
  h.provider.lockedUntil = 'private provider data'
  expect((await h.tick(1)).nuvio.retryAt).toBe(Date.now() + day / 12)
  h.provider.nuvioId = 'different-private-id'
  h.provider.locked = true
  const wrong = (await h.tick(2)).nuvio
  expect(wrong.error).toContain('Reconnect your Nuvio profile')
  expect(wrong.retryAt).toBe(Date.now() + day / 2)
  expect(wrong.watched).toBe(3)
  expect(wrong.error).not.toContain('nuvio:')
  const events = await sql(env, "SELECT code,reason FROM error_events WHERE phase='nuvio'").all()
  expect(events.results.map((x) => x.code).sort()).toEqual([
    'nuvio:profile:unknown_lock',
    'nuvio:profiles:profile_mismatch',
  ])
  expect(JSON.stringify(events)).not.toMatch(/private|Cinema|synthetic|tt000/)
  const stopped = h.provider.calls.length
  expect((await h.api('refresh', {})).status).toBe(200)
  await h.finish()
  expect(h.provider.calls.length).toBe(stopped)
  expect(h.provider.cursors).toEqual([7])
})

it('handles paged history and paged deltas, keeps older exclusions and forgets history on deletion', async () => {
  const h = await setup()
  h.provider.snapshot = Array.from({ length: 200 }, (_, i) => ({
    ...watched('show:1'),
    season: 1,
    episode: i + 1,
    content_type: 'series',
  }))
  h.provider.snapshot.push(watched('tmdb:8000009', 1))
  h.provider.delta = Array.from({ length: 101 }, (_, i) =>
    event(8 + i, `tt${String(100 + i).padStart(7, '0')}`),
  )
  await h.api('nuvio/connect', cred)
  const s = await h.finish()
  expect(h.provider.cursors).toEqual([7, 107])
  expect(s.nuvio.watched).toBe(102)
  expect(s.nuvio.pending).toBe(61)
  expect(await sql(env, "SELECT id FROM history_watches WHERE content_id='tmdb:8000009'").first('id')).toBe(
    'tt0000009',
  )
  expect(await h.catalog()).not.toContain('tt0000009')
  expect((await h.api('delete', { confirm: true })).ok).toBe(true)
  for (const table of ['history_watches', 'history_accounts', 'items'])
    expect(await sql(env, `SELECT count(*) n FROM ${table}`).first('n')).toBe(0)
})

it('refuses a locked profile and discards a page that arrived after disconnect', async () => {
  const h = await setup()
  h.provider.locked = true
  expect((await h.api('nuvio/connect', cred)).status).toBe(422)
  h.provider.locked = false
  await h.api('nuvio/connect', cred)
  h.provider.during = async () => {
    await h.api('nuvio/disconnect', {})
  }
  const end = await h.finish()
  expect(end.nuvio).toMatchObject({ name: null, watched: 0 })
  expect(await h.library()).toEqual([])
  expect(h.provider.cursors).toEqual([])
})

const stremioSession = { authKey: 'synthetic-stremio-session', profileId: 'sample-owner' }

it('keeps distinct HTTP statuses in Stremio pauses and daily logs while preserving watches and retrying', async () => {
  const h = await setup()
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  await h.api('stremio/connect', stremioSession)
  const { lastSync } = (await h.finish()).stremio
  const current = () => sql(env, "SELECT error,attempts FROM history_accounts WHERE source='stremio'").first()
  for (const [status, hours, attempts] of [
    [520, 12, 1],
    [524, 1, 2],
  ]) {
    h.provider.stremioFailure = new Response('private body', {
      status,
      statusText: 'private status',
      headers: { 'X-Detail': 'private header' },
    })
    const { stremio } = await h.tick(hours)
    const code = `stremio:user:http_${status}`
    const retryAt = Date.now() + 2 ** (attempts - 1) * 3600000
    expect(stremio).toMatchObject({ watched: 2, lastSync, retryAt })
    expect(stremio.error).toContain('paused')
    expect(stremio.error).not.toContain('stremio:')
    expect(await current()).toEqual({ error: `${stremio.error} [${code}]`, attempts })
  }
  h.provider.stremioFailure = null
  const recovered = await h.tick(2)
  expect(recovered.stremio).toMatchObject({ watched: 2, lastSync: Date.now(), retryAt: null, error: null })
  expect(await current()).toEqual({ error: null, attempts: 0 })
  const events = await sql(
    env,
    "SELECT code,reason,count FROM error_events WHERE phase='stremio' ORDER BY code",
  ).all()
  expect(events.results).toEqual(
    [520, 524].map((status) => ({
      code: `stremio:user:http_${status}`,
      reason: `The Stremio profile check returned HTTP ${status}.`,
      count: 1,
    })),
  )
  const logs = JSON.stringify(log.mock.calls)
  expect(logs).toContain('stremio:user:http_524')
  expect(logs).not.toContain('private')
  expect(logs).not.toContain(stremioSession.authKey)
})

it('counts Stremio link failures without storing the submitted profile or session in telemetry', async () => {
  const h = await setup()
  const input = { ...stremioSession, profileId: 'different-owner' }
  const response = await h.api('stremio/connect', input)
  expect(response.status).toBe(422)
  expect(await response.text()).not.toContain('stremio:')
  const code = 'stremio:user:profile_mismatch'
  const event = await sql(
    env,
    "SELECT code,reason,count FROM error_events WHERE phase='stremio:link'",
  ).first()
  expect(event).toEqual({ code, reason: diagnostics[code], count: 1 })
  expect((await h.status()).stremio.error).toBeNull()
})

it('rebuilds a corrupt local index and only emits a fixed check label', async () => {
  const h = await setup()
  await h.api('stremio/connect', stremioSession)
  await h.finish()
  await sql(
    env,
    "UPDATE history_accounts SET meta_index=? WHERE source='stremio'",
    JSON.stringify(['invalid private text']),
  ).run()
  const status = await h.tick(12)
  expect(status.stremio.watched).toBe(2)
  expect(status.stremio.error).toContain('paused')
  const code = 'stremio:queue:invalid_index_shape'
  expect(await sql(env, "SELECT code,reason FROM error_events WHERE phase='stremio'").first()).toEqual({
    code,
    reason: diagnostics[code],
  })
  expect((await h.tick(1)).stremio).toMatchObject({ watched: 2, error: null, retryAt: null })
})
it('automatically checks Stremio for changes including backdated watches and retains a film watched in either app', async () => {
  const h = await setup()
  expect((await h.api('nuvio/connect', cred)).status).toBe(200)
  expect((await h.api('stremio/connect', stremioSession)).status).toBe(200)
  const linked = await h.finish()
  expect(linked.stremio).toMatchObject({ name: 'Main profile', watched: 2, error: null })
  expect(linked.nuvio.watched).toBe(3)
  expect(h.provider.fetched).toHaveLength(1)
  const first = await h.library()
  expect(first).toHaveLength(4)
  expect(first.find((r) => r.id === 'tt0000001')).toMatchObject({ nuvio: true, stremio: true, score: null })
  expect(first.some((r) => r.id === 'tt0000003')).toBe(false)
  expect(await h.catalog()).not.toContain('tt0000008')
  expect(await (await h.api('export')).text()).not.toContain(stremioSession.authKey)
  await h.tick(12)
  expect(h.provider.fetched).toHaveLength(1)
  h.provider.stremio[0].count = 0
  h.provider.stremio[0].mtime = 5200
  h.provider.stremio.push({ id: 'tt0000015', mtime: 3000, count: 2 })
  await h.tick(12)
  expect(h.provider.fetched[1]).toEqual(['tt0000001', 'tt0000015'])
  expect((await h.library()).find((r) => r.id === 'tt0000001')).toMatchObject({ nuvio: true, stremio: false })
  expect(await h.catalog()).not.toContain('tt0000015')
  await h.api('nuvio/disconnect', {})
  const left = await h.finish()
  expect(left.stremio.watched).toBe(2)
  expect(left.nuvio.watched).toBe(0)
  expect((await h.library()).map((m) => m.id)).toEqual(['tt0000008', 'tt0000015'])
  await h.api('stremio/disconnect', {})
  await h.finish()
  expect(await h.library()).toHaveLength(0)
})

it('fetches repeated Stremio index IDs once across pages and tracks the newest change in either order', async () => {
  const h = await setup()
  const { provider } = h
  provider.stremio = Array.from({ length: STREMIO_PAGE_SIZE + 1 }, (_, i) => ({
    id: `tt${String(i + 1).padStart(7, '0')}`,
    mtime: Date.now() - day - i * 60_000,
    count: i === 0 ? 1 : 0,
  }))
  const movie = provider.stremio[0]
  // The index can repeat an older revision even when the item API has one current record.
  provider.stremioMeta = provider.stremio.map(({ id, mtime }) => [id, mtime])
  provider.stremioMeta.push([movie.id, movie.mtime - day])
  const cachedTime = () =>
    sql(
      env,
      "SELECT json_extract(meta_index, ?) AS mtime FROM history_accounts WHERE source='stremio'",
      `$.${movie.id}`,
    ).first<number>('mtime')

  expect((await h.api('stremio/connect', stremioSession)).status).toBe(200)
  expect((await h.finish()).stremio).toMatchObject({ watched: 1, error: null })
  expect(provider.fetched.map((ids) => ids.length)).toEqual([STREMIO_PAGE_SIZE, 1])
  expect(provider.fetched.flat().sort()).toEqual(provider.stremio.map(({ id }) => id).sort())
  expect((await h.library()).map(({ id }) => id)).toEqual([movie.id])
  expect(await cachedTime()).toBe(movie.mtime)

  provider.stremioMeta.reverse()
  const unchanged = await h.tick(12)
  expect(unchanged.stremio).toMatchObject({ watched: 1, error: null, lastSync: Date.now() })
  expect(provider.fetched).toHaveLength(2)
  expect(await cachedTime()).toBe(movie.mtime)

  movie.count = 0
  movie.mtime = Date.now()
  provider.stremioMeta[0] = [movie.id, movie.mtime]
  expect((await h.tick(12)).stremio).toMatchObject({ watched: 0, error: null })
  expect(provider.fetched.slice(2)).toEqual([[movie.id]])
  expect(await h.library()).toEqual([])
  expect(await cachedTime()).toBe(movie.mtime)
})

it('uses the newest watch state when the second Stremio page returns extra revisions of one movie', async () => {
  const h = await setup()
  const { provider } = h
  provider.stremio = Array.from({ length: STREMIO_PAGE_SIZE }, (_, i) => ({
    id: `tt${String(i + 1).padStart(7, '0')}`,
    mtime: Date.now() - day - i * 60_000,
    count: i === 0 ? 1 : 0,
  }))
  const first = provider.stremio[0].id
  const movie = { id: 'tt0000101', mtime: Date.now() - 2 * day, count: 1 }
  provider.stremio.push(movie)
  provider.stremioMeta = provider.stremio.map(({ id, mtime }) => [id, mtime])
  // Only the full item response repeats the ID. The last record here is stale.
  provider.stremio.push({ ...movie, mtime: movie.mtime - day, count: 0 })

  expect((await h.api('stremio/connect', stremioSession)).status).toBe(200)
  expect((await h.finish()).stremio).toMatchObject({ watched: 2, error: null, retryAt: null })
  expect(provider.fetched.map((ids) => ids.length)).toEqual([STREMIO_PAGE_SIZE, 1])
  expect(provider.fetched[1]).toEqual([movie.id])
  expect((await h.library()).map(({ id }) => id).sort()).toEqual([first, movie.id])

  // The new unwatch now comes last, after the previously watched revision.
  provider.stremio.push({ ...movie, mtime: Date.now(), count: 0 })
  provider.stremioMeta[STREMIO_PAGE_SIZE] = [movie.id, Date.now()]
  expect((await h.tick(12)).stremio).toMatchObject({ watched: 1, error: null, retryAt: null })
  expect(provider.fetched.slice(2)).toEqual([[movie.id]])
  expect((await h.library()).map(({ id }) => id)).toEqual([first])
})

it.each([0, STREMIO_PAGE_SIZE])(
  'retries a Stremio record older than the index without losing a watch (offset %i)',
  async (offset) => {
    const h = await setup()
    const { provider } = h
    const movie = { id: 'tt0000001', mtime: 100, count: 1 }
    provider.stremio = [movie]
    await h.api('stremio/connect', stremioSession)
    const first = await h.finish()
    expect(first.stremio.watched).toBe(1)

    // The item endpoint still serves an old unwatch for the last ID on this sync.
    const others = Array.from({ length: offset }, (_, i) => ({
      id: `tt${String(i + 2).padStart(7, '0')}`,
      mtime: 100,
      count: 0,
    }))
    provider.stremio = [...others, { ...movie, mtime: 200, count: 0 }]
    provider.stremioMeta = others.map(({ id, mtime }) => [id, mtime])
    provider.stremioMeta.push([movie.id, 300])
    const paused = await h.tick(12)
    expect(paused.stremio.watched).toBe(1)
    expect(paused.stremio.lastSync).toBe(first.stremio.lastSync)
    expect(paused.stremio.error).toContain('paused')
    expect(provider.fetched.at(-1)).toEqual([movie.id])

    // Even with an unchanged index, retry the item and accept a newer revision.
    provider.stremio[offset] = { ...movie, mtime: 301 }
    const requests = provider.fetched.length
    const recovered = await h.tick(1)
    expect(recovered.stremio).toMatchObject({ watched: 1, error: null, lastSync: Date.now() })
    expect(provider.fetched.slice(requests).flat()).toContain(movie.id)
    expect(await sql(env, 'SELECT watched_at FROM history_watches').first('watched_at')).toBe(301)
  },
)

it('pages Stremio watches, preserves the prior state on incomplete responses and retries', async () => {
  const h = await setup()
  h.provider.stremio = Array.from({ length: 175 }, (_, i) => ({
    id: `tt${String(i + 1).padStart(7, '0')}`,
    mtime: i + 1,
    count: i === 0 ? 1 : 0,
  }))
  await h.api('stremio/connect', stremioSession)
  const ready = await h.finish()
  expect(ready.stremio.watched).toBe(1)
  expect(h.provider.fetched.map((r) => r.length)).toEqual([80, 80, 15])
  h.provider.stremio[0] = { id: 'tt0000001', mtime: 200, count: 0 }
  h.provider.partial = true
  const paused = await h.tick(12)
  expect(paused.stremio.error).toContain('paused')
  expect(paused.stremio.retryAt).toBe(Date.now() + 3600000)
  expect(paused.stremio.watched).toBe(1)
  const code = 'stremio:get:count_mismatch'
  expect(paused.stremio.error).not.toContain('stremio:')
  const current = () => sql(env, "SELECT error FROM history_accounts WHERE source='stremio'").first('error')
  expect(await current()).toBe(`${paused.stremio.error} [${code}]`)
  expect(await sql(env, "SELECT code,reason,count FROM error_events WHERE phase='stremio'").first()).toEqual({
    code,
    reason: diagnostics[code],
    count: 1,
  })
  expect(await h.catalog()).not.toContain('tt0000001')
  h.provider.partial = false
  const ok = await h.tick(1)
  expect(ok.stremio.watched).toBe(0)
  expect(ok.stremio.error).toBeNull()
  expect(ok.stremio.retryAt).toBeNull()
  expect(await current()).toBeNull()
  expect(await sql(env, "SELECT code FROM error_events WHERE phase='stremio'").first('code')).toBe(code)
  expect(h.provider.fetched.slice(-2)).toEqual([['tt0000001'], ['tt0000001']])
})

it('rebuilds the Stremio index after a queued film disappears between pages', async () => {
  const h = await setup()
  h.provider.stremio = Array.from({ length: 81 }, (_, i) => ({
    id: `tt${String(i + 1).padStart(7, '0')}`,
    mtime: i + 1,
    count: i === 0 ? 1 : 0,
  }))
  await h.api('stremio/connect', stremioSession)
  for (const job of h.queue) {
    if (await advance(h.bindings, job)) break
  }
  expect(h.provider.fetched[0]).toHaveLength(80)
  h.provider.stremio.pop()
  const interrupted = await h.finish()
  expect(interrupted.stremio.error).toContain('paused')
  expect(interrupted.stremio.watched).toBe(1)
  const recovered = await h.tick(1)
  expect(recovered.stremio.error).toBeNull()
  expect(recovered.stremio.watched).toBe(1)
  expect(h.provider.fetched.map((ids) => ids.length)).toEqual([80, 1, 80])
})

async function blockSaves(alsoStaging = false) {
  await sql(
    env,
    `CREATE TRIGGER synthetic_write_failure BEFORE UPDATE OF sealed${alsoStaging ? ',nuvio_pending_sealed' : ''}
     ON history_accounts BEGIN SELECT RAISE(ABORT,'synthetic write failure'); END`,
  ).run()
}
const allowSaves = () => sql(env, 'DROP TRIGGER synthetic_write_failure').run()

it('keeps a failed save encrypted and restores it before another refresh even if promotion also fails', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  await h.finish()
  const first = await h.tick(13)
  const savedAt = Date.now()
  const original = await nuvioSealed()
  await blockSaves()
  const paused = (await h.tick(13)).nuvio
  expect(paused.error).toContain('retry automatically')
  expect(paused.error).not.toContain('Reconnect')
  expect(paused.lastSync).toBe(first.nuvio.lastSync)
  expect(await nuvioSave()).toEqual({ state: 'failed', savedAt })
  expect(await nuvioSealed()).toBe(original)
  const staged = () =>
    sql(env, 'SELECT nuvio_pending_sealed AS value FROM history_accounts').first<string>('value')
  const pending = await staged()
  expect(pending).toBeTruthy()
  expect(pending).not.toBe(original)
  const log = (await sql(env, "SELECT code,reason FROM error_events WHERE phase='nuvio'").all()).results
  expect(log).toEqual([
    { code: 'nuvio:refresh:save_failed', reason: nuvioDiagnostics['nuvio:refresh:save_failed'] },
  ])
  const dump = await (await h.api('export')).text()
  expect(dump + JSON.stringify([paused, log])).not.toContain(pending)
  expect(pending + JSON.stringify(log)).not.toMatch(/rotated\.|synthetic/)
  await h.tick(1)
  expect(await staged()).toBe(pending)
  expect(h.provider.refreshes).toEqual([cred.refresh, 'rotated.refresh.1'])
  await allowSaves()
  const resumed = (await h.tick(2)).nuvio
  expect(resumed).toMatchObject({ error: null, lastSync: Date.now() })
  expect(await staged()).toBeNull()
  expect(await nuvioSave()).toEqual({ state: 'saved', savedAt: Date.now() })
  expect(h.provider.refreshes).toEqual([cred.refresh, 'rotated.refresh.1', 'rotated.refresh.2'])
})

it('checkpoints only ciphertext and retries the save step independently when both D1 writes fail', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  await h.finish()
  await blockSaves(true)
  await h.schedule(13)
  const payload = h.queue.shift()
  let retries = 0
  const step = {
    async do(name: string, options: unknown, callback?: () => Promise<unknown>) {
      if (!callback) return (options as () => Promise<unknown>)()
      if (name.startsWith('save renewed session')) {
        expect(options).toMatchObject({ retries: { limit: 12, backoff: 'exponential' } })
        expect(await nuvioSave()).toEqual({ state: 'pending', savedAt: null })
        await expect(callback()).rejects.toThrow('awaiting database recovery')
        await allowSaves()
        retries++
        await callback()
        await callback() // Lost acknowledgement of a successful recovery.
        return
      }
      const value = await callback()
      if (typeof value === 'object') {
        expect(Object.keys(value as object).sort()).toEqual(['rotation', 'sealed'])
        expect(JSON.stringify(value)).not.toMatch(/synthetic-nuvio|rotated\.|"owner"|"profile"|"slot"/)
      }
      return JSON.parse(JSON.stringify(value))
    },
  }
  await Reflect.apply(RefreshWorkflow.prototype.run, { env: h.bindings }, [{ payload }, step])
  expect(retries).toBe(1)
  expect((await h.finish()).nuvio).toMatchObject({ error: null, lastSync: Date.now() })
  expect(h.provider.refreshes).toEqual([cred.refresh])
  expect(await nuvioSave()).toEqual({ state: 'saved', savedAt: Date.now() })
  await h.tick(13)
  expect(h.provider.refreshes).toEqual([cred.refresh, 'rotated.refresh.1'])
})

it('does not replay an unresolved renewal after expiry or restore a disconnected session', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  await h.finish()
  await blockSaves(true)
  const error = await h.tick(13).catch((e) => e)
  expect(error).toBeInstanceOf(DeferredNuvioSave)
  await allowSaves()
  await h.tick(1)
  expect(await nuvioSave()).toEqual({ state: 'pending', savedAt: null })
  const expired = (await h.tick(3)).nuvio
  expect(expired.error).toContain('Reconnect')
  expect(await nuvioSave()).toEqual({ state: 'failed', savedAt: null })
  expect(h.provider.refreshes).toEqual([cred.refresh])
  expect((await h.api('nuvio/disconnect', {})).ok).toBe(true)
  expect((await h.api('nuvio/connect', { ...cred, refresh: 'replacement' })).ok).toBe(true)
  const fresh = await nuvioSealed()
  await recoverNuvioSave(h.bindings, error.recovery)
  expect(await nuvioSealed()).toBe(fresh)
  expect(await nuvioSave()).toEqual({ state: null, savedAt: null })
})

it('reconnects after an expired Nuvio renewal without losing the cursor or accepting a late save', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  const first = (await h.finish()).nuvio
  await blockSaves(true)
  const error = await h.tick(13).catch((e) => e)
  expect(error).toBeInstanceOf(DeferredNuvioSave)
  await allowSaves()
  const reconnect = () => h.api('nuvio/connect', { ...cred, refresh: 'replacement', reconnect: true })
  await h.tick(1)
  expect((await reconnect()).status).toBe(409)
  const expired = (await h.tick(3)).nuvio
  expect(expired).toMatchObject({ canReconnect: true, lastSync: first.lastSync, watched: first.watched })
  h.provider.nuvioId = 'reused-slot'
  expect((await reconnect()).status).toBe(422)
  h.provider.nuvioId = 'slot'
  expect((await reconnect()).ok).toBe(true)
  const fresh = await nuvioSealed()
  await recoverNuvioSave(h.bindings, error.recovery)
  expect(await nuvioSealed()).toBe(fresh)
  expect(await nuvioSave()).toEqual({ state: null, savedAt: null })
  h.provider.delta = [event(9, 'tt0000005')]
  expect((await h.finish()).nuvio).toMatchObject({
    canReconnect: false,
    error: null,
    watched: first.watched + 1,
    lastSync: Date.now(),
  })
  expect(h.provider.cursors).toEqual([7, 8])
  expect(h.provider.refreshes).toEqual([cred.refresh])
})

it('verifies a committed lock and token write when D1 loses each first acknowledgement', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  await h.finish()
  const db = h.bindings.DB
  const lost = new Set(['nuvio_rotation', 'sealed'])
  h.bindings.DB = new Proxy(db, {
    get(target, key) {
      if (key !== 'prepare') return Reflect.get(target, key)
      return (query: string) => {
        const column = query.match(/^UPDATE history_accounts SET (nuvio_rotation|sealed)=\?/)?.[1]
        const statement = target.prepare(query)
        if (!column || !lost.has(column)) return statement
        return {
          bind: (...values: unknown[]) => ({
            run: async () => {
              await statement.bind(...values).run()
              lost.delete(column)
              throw new Error('Simulated lost acknowledgement')
            },
          }),
        }
      }
    },
  })
  expect((await h.tick(13)).nuvio).toMatchObject({ error: null, lastSync: Date.now() })
  expect(lost.size).toBe(0)
  expect(await nuvioSave()).toEqual({ state: 'saved', savedAt: Date.now() })
  await h.tick(13)
  expect(h.provider.refreshes).toEqual([cred.refresh, 'rotated.refresh.1'])
})

it('pauses on a Stremio 403 challenge before reading the library and respects the provider delay', async () => {
  const h = await setup()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  await h.api('stremio/connect', stremioSession)
  const { lastSync } = (await h.finish()).stremio
  h.provider.stremioCalls.length = 0
  h.provider.stremioFailure = new Response('<html>private challenge</html>', {
    status: 403,
    headers: { 'cf-mitigated': 'challenge', 'cf-ray': 'private-id', 'Retry-After': '86400' },
  })
  const { stremio } = await h.tick(12)
  const code = 'stremio:user:http_403_challenge'
  expect(stremio).toMatchObject({ watched: 2, lastSync, retryAt: Date.now() + day })
  expect(stremio.error).toContain('retry automatically')
  expect(stremio.error).not.toContain('stremio:')
  const current = await sql(
    env,
    "SELECT error,attempts,claim FROM history_accounts WHERE source='stremio'",
  ).first()
  expect(current).toEqual({ error: `${stremio.error} [${code}]`, attempts: 1, claim: null })
  const event = await sql(env, "SELECT code,reason,count FROM error_events WHERE phase='stremio'").first()
  expect(event).toEqual({ code, reason: diagnostics[code], count: 1 })
  expect(JSON.stringify([warn.mock.calls, log.mock.calls, current, event])).not.toMatch(
    /private|synthetic-stremio-session/,
  )
  h.provider.stremioFailure = new Response(null, { status: 403 })
  expect((await h.tick(12)).stremio.lastSync).toBe(lastSync)
  expect(h.provider.stremioCalls).toEqual(['/api/getUser'])
  const second = await h.tick(12)
  expect(second.stremio).toMatchObject({ watched: 2, lastSync, retryAt: Date.now() + day / 2 })
  expect(h.provider.stremioCalls).toEqual(['/api/getUser', '/api/getUser'])
  h.provider.stremioFailure = null
  const recovered = await h.tick(12)
  expect(recovered.stremio).toMatchObject({ watched: 2, lastSync: Date.now(), error: null, retryAt: null })
})

it('keeps a Stremio database failure separate from a rejected session and recovers only after verification', async () => {
  const h = await setup()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  await h.api('stremio/connect', stremioSession)
  const { lastSync } = (await h.finish()).stremio
  const served = h.provider.fetched.length
  h.provider.stremioFailure = Response.json({ error: { message: 'Database error' } }, { status: 540 })
  const { stremio } = await h.tick(12)
  expect(stremio).toMatchObject({ watched: 2, lastSync, retryAt: Date.now() + 3600000 })
  expect(stremio.error).toContain('retry automatically')
  expect(h.provider.fetched).toHaveLength(served)
  const current = () =>
    sql(env, "SELECT error FROM history_accounts WHERE source='stremio'").first<string>('error')
  expect(await current()).toContain('[stremio:user:http_540_database]')
  expect(JSON.stringify(warn.mock.calls)).toContain('database_error')
  expect(JSON.stringify(log.mock.calls)).toContain('stremio:user:http_540_database')
  h.provider.stremioFailure = null
  const recovered = await h.tick(1)
  expect(recovered.stremio).toMatchObject({ watched: 2, lastSync: Date.now(), error: null, retryAt: null })
  expect(await current()).toBeNull()
})

const traktWatch = (imdb: string | null, date = '2026-03-10', tmdb?: number) => ({
  plays: 2,
  last_watched_at: `${date}T15:00:00.000Z`,
  movie: { ids: { imdb, tmdb } },
})

async function setupTrakt(history = false, withRating = true) {
  const h = await setup()
  h.bindings.TRAKT_CLIENT_ID = 'test-client'
  h.bindings.TRAKT_ENCRYPTION_KEY = 'ab'.repeat(32)
  const other = fetch
  const watchedMovies = vi.fn(async () => Response.json([traktWatch('tt0000001')]))
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === 'https://auth.trakt.tv/oauth/token')
      return Response.json({
        access_token: 'access-private',
        refresh_token: 'refresh-private',
        created_at: Math.floor(Date.now() / 1000),
        expires_in: 86400 * 7,
      })
    if (url === 'https://auth.trakt.tv/oauth/revoke') return new Response(null, { status: 204 })
    if (new URL(url).origin !== 'https://api.trakt.tv') return other(url, init)
    const headers = new Headers(init.headers)
    if (
      init.method !== 'GET' ||
      headers.get('authorization') !== 'Bearer access-private' ||
      headers.get('trakt-api-key') !== 'test-client' ||
      headers.get('trakt-api-version') !== '2'
    )
      throw new Error('Unexpected Trakt request')
    if (url === 'https://api.trakt.tv/users/me/watched/movies') return watchedMovies()
    if (url !== 'https://api.trakt.tv/users/me/ratings/movies?page=1&limit=100') throw Error('Unknown URL')
    const ratings = withRating
      ? [
          {
            type: 'movie',
            rated_at: '2025-02-14T20:31:00Z',
            rating: 8,
            movie: { ids: { imdb: 'tt0000001' } },
          },
        ]
      : []
    return Response.json(ratings, {
      headers: {
        'X-Pagination-Page': '1',
        'X-Pagination-Page-Count': String(ratings.length),
        'X-Pagination-Item-Count': String(ratings.length),
        'X-Pagination-Limit': '100',
      },
    })
  })
  const { url } = (await (await h.api('trakt/connect', history ? { history } : {})).json()) as { url: string }
  const state = new URL(url).searchParams.get('state')
  expect((await h.status()).traktHistory.enabled).toBe(false)
  const callback = await h.api(`trakt/callback?code=c&state=${state}`)
  expect(callback.headers.get('Location')).toBe('/configure?trakt=connected')
  return { ...h, watchedMovies }
}

it('separates the Trakt connection check from completed syncs, retained watches and incomplete data', async () => {
  const h = await setupTrakt(true, false)
  const first = await h.finish()
  expect(first.traktRatings).toEqual({ total: 0, lastSync: Date.now(), syncing: false })
  expect(first.traktHistory).toMatchObject({ total: 1, watched: 1, lastSync: Date.now() })
  await h.tick(1)
  h.watchedMovies.mockResolvedValueOnce(Response.json([], { headers: { 'X-Pagination-Item-Count': '2' } }))
  const test = await h.api('trakt/test', {})
  expect(test.status).toBe(200)
  expect(test.headers.get('Cache-Control')).toContain('no-store')
  expect(await test.json()).toMatchObject({ signIn: 'ok', ratings: 'empty', history: 'incomplete' })
  expect(h.queue).toHaveLength(0)
  expect(await h.status()).toMatchObject({ traktRatings: first.traktRatings, traktHistory: first.traktHistory })

  h.watchedMovies.mockResolvedValueOnce(Response.json([]))
  const empty = await h.tick(11)
  expect(empty.traktHistory).toMatchObject({ total: 0, watched: 1, lastSync: Date.now(), error: null })
  h.watchedMovies.mockResolvedValueOnce(Response.json([], { headers: { 'X-Pagination-Page-Count': '2' } }))
  const incomplete = await h.tick(12)
  expect(incomplete.traktRatings.lastSync).toBe(Date.now())
  expect(incomplete.traktHistory).toMatchObject({
    total: 0,
    watched: 1,
    lastSync: empty.traktHistory.lastSync,
    error: expect.stringContaining('incomplete'),
  })
})

it('drops test results if the user turns off Trakt history during a check', async () => {
  const h = await setupTrakt(true)
  await h.finish()
  h.watchedMovies.mockImplementationOnce(async () => {
    await h.api('trakt/history', { enabled: false })
    return Response.json([traktWatch('tt0000002')])
  })
  expect((await h.api('trakt/test', {})).status).toBe(409)
  expect((await h.status()).traktHistory).toMatchObject({ total: null, watched: 0, lastSync: null })
})

it('personalizes from Trakt watches without ratings, deduplicates rewatches and matches TMDB-only movies', async () => {
  const h = await setupTrakt(true, false)
  h.watchedMovies.mockResolvedValueOnce(
    Response.json([
      traktWatch('tt0000001'),
      traktWatch('tt0000001', '2024-01-10'),
      traktWatch(null, '2026-03-03', 8000002),
    ]),
  )
  const first = await h.finish()
  expect(first.traktHistory).toMatchObject({
    enabled: true,
    watched: 2,
    pending: 0,
    lastSync: Date.now(),
    error: null,
  })
  expect(first.counts.movies).toBe(0)
  expect(first.sourceError).toBeUndefined()
  expect(first.nextDue).toBe(Date.now() + day / 2)
  const filtered = await (await h.api('library?filter=trakt&sort=recent')).json()
  expect(filtered).toMatchObject({
    total: 2,
    items: [
      {
        id: 'tt0000001',
        trakt: true,
        watched: true,
        score: null,
        watchedAt: Date.parse('2026-03-10T15:00:00Z'),
      },
      { id: 'tt0000002', trakt: true, watched: true, score: null },
    ],
  })
  const dump = await (await h.api('export')).text()
  expect(dump + JSON.stringify(first)).not.toMatch(/access-private|refresh-private/)
  expect(JSON.parse(dump).history).toHaveLength(2)
  const picks = await h.catalog()
  expect(picks.length).toBeGreaterThan(0)
  h.watchedMovies.mockResolvedValueOnce(Response.json([traktWatch(picks[0])]))
  await h.tick(11)
  expect(h.watchedMovies).toHaveBeenCalledTimes(1)
  expect((await h.tick(1)).traktHistory.watched).toBe(3)
  expect(await h.catalog()).not.toContain(picks[0])
})

it('keeps ratings-only connections private until opt-in and removes only Trakt watches on opt-out', async () => {
  const h = await setupTrakt()
  expect((await h.finish()).counts.scored).toBe(1)
  expect(h.watchedMovies).not.toHaveBeenCalled()
  expect((await h.api('trakt/history', { enabled: 'false' })).status).toBe(400)
  expect((await h.api('trakt/history', { enabled: true })).ok).toBe(true)
  expect((await h.status()).traktHistory.syncing).toBe(true)
  h.watchedMovies.mockResolvedValueOnce(
    Response.json([traktWatch('tt0000001'), traktWatch('tt0000002'), traktWatch('tt0000003')]),
  )
  expect((await h.finish()).traktHistory.watched).toBe(3)
  expect((await h.library()).find((item) => item.id === 'tt0000001')).toMatchObject({
    score: 8,
    source: 'trakt',
    trakt: true,
  })
  await h.api('edit', { id: 'tt0000002', watched: true })
  expect((await h.api('trakt/history', { enabled: false })).ok).toBe(true)
  expect(await h.finish()).toMatchObject({
    traktConnected: true,
    traktHistory: { enabled: false, watched: 0, lastSync: null },
  })
  expect(await h.library()).toMatchObject([
    { id: 'tt0000001', score: 8, trakt: false },
    { id: 'tt0000002', manualWatched: true, trakt: false },
  ])
  await h.tick(12)
  expect(h.watchedMovies).toHaveBeenCalledTimes(1)
})

it('keeps prior Trakt history on incomplete data, recovers, and fences a disconnect during a read', async () => {
  const h = await setupTrakt(true)
  const saved = (await h.finish()).traktHistory
  expect(saved.watched).toBe(1)
  h.watchedMovies.mockResolvedValueOnce(
    Response.json([traktWatch('tt0000003'), traktWatch('tt0000009', '2026-02-30')]),
  )
  const paused = await h.tick(12)
  expect(paused.traktHistory).toMatchObject({
    watched: 1,
    lastSync: saved.lastSync,
    error: expect.any(String),
  })
  expect(paused.sourceError).toBeUndefined()
  expect((await h.tick(12)).traktHistory.error).toBeNull()
  h.watchedMovies.mockImplementationOnce(async () => {
    await h.api('trakt/disconnect', {})
    return Response.json([traktWatch('tt0000005')])
  })
  const off = await h.tick(12)
  expect(off.traktConnected).toBe(false)
  expect(off.traktHistory).toMatchObject({ enabled: false, watched: 0, lastSync: null })
  expect(await h.library()).toMatchObject([{ id: 'tt0000001', score: 8, trakt: false }])
})

it('keeps the initial ratings import when watch history is enabled before the first refresh runs', async () => {
  const h = await setupTrakt()
  expect((await h.api('trakt/history', { enabled: true })).ok).toBe(true)
  const first = await h.finish()
  expect(first.counts.scored).toBe(1)
  expect(first.traktHistory.watched).toBe(1)
})

it.each([false, true])('keeps initial Trakt ratings across profile edits (history %s)', async (history) => {
  const h = await setupTrakt(history)
  expect((await h.api('edit', { id: 'tt0000002', watched: true })).ok).toBe(true)
  const first = await h.finish()
  expect(first.traktRatings).toMatchObject({ total: 1, lastSync: Date.now() })
  expect(first.counts.scored).toBe(1)
  expect(h.watchedMovies).toHaveBeenCalledTimes(Number(history))
  await h.tick(11)
  await h.api('edit', { id: 'tt0000003', watched: true })
  expect((await h.finish()).traktRatings).toEqual(first.traktRatings)
  expect(h.watchedMovies).toHaveBeenCalledTimes(Number(history))
  const due = await h.tick(1)
  expect(due.traktRatings.lastSync).toBe(Date.now())
  expect(h.watchedMovies).toHaveBeenCalledTimes(2 * Number(history))
})

it('keeps edits from starting the first Trakt import while paused or after disconnect', async () => {
  const h = await setupTrakt(true)
  const other = fetch
  const ratings = vi.fn(() => new Response(null, { status: 429, headers: { 'Retry-After': '7200' } }))
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    url.includes('/users/me/ratings/') ? ratings() : other(url, init),
  )
  expect(await (await h.api('trakt/test', {})).json()).toMatchObject({ ratings: 'busy' })
  await h.api('edit', { id: 'tt0000002', watched: true })
  expect((await h.finish()).nextDue).toBe(Date.now() + 7_200_000)
  expect((await h.api('trakt/disconnect', {})).ok).toBe(true)
  await h.api('edit', { id: 'tt0000003', watched: true })
  expect((await h.finish()).traktConnected).toBe(false)
  await h.tick(2)
  expect(ratings).toHaveBeenCalledTimes(1)
  expect(h.watchedMovies).not.toHaveBeenCalled()
})

it('continues other services while Trakt ratings are throttled and resumes both Trakt reads when due', async () => {
  const h = await setupTrakt(true)
  await h.finish()
  await h.api('stremio/connect', stremioSession)
  await h.api('nuvio/connect', cred)
  await h.finish()
  const other = fetch
  const ratings = vi
    .fn()
    .mockReturnValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '7200' } }))
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url.includes('/users/me/ratings/')) return ratings() ?? other(url, init)
    return other(url, init)
  })
  const paused = await h.tick(12)
  expect(paused.stremio.lastSync).toBe(Date.now())
  expect(paused.nuvio.lastSync).toBe(Date.now())
  expect(paused.sourceError).toContain('busy')
  expect(paused.nextDue).toBe(Date.now() + 7200000)
  await h.tick(1)
  expect(ratings).toHaveBeenCalledTimes(1)
  expect(h.watchedMovies).toHaveBeenCalledTimes(1)
  const resumed = await h.tick(1)
  expect(resumed.sourceError).toBeUndefined()
  expect(resumed.traktHistory.lastSync).toBe(Date.now())
  expect(ratings).toHaveBeenCalledTimes(2)
  expect(h.watchedMovies).toHaveBeenCalledTimes(2)
})

it('honors Trakt throttling across refreshes without blocking Stremio, and keeps watches on revoked access', async () => {
  const h = await setupTrakt(true)
  await h.finish()
  expect((await h.api('stremio/connect', stremioSession)).ok).toBe(true)
  await h.finish()
  h.watchedMovies.mockResolvedValueOnce(
    new Response('private', { status: 429, headers: { 'Retry-After': '86400' } }),
  )
  const limited = await h.tick(12)
  expect(limited.traktHistory.error).toContain('paused')
  expect(limited.traktHistory.error).not.toContain('private')
  expect(limited.traktHistory.watched).toBe(1)
  const next = await h.tick(12)
  expect(next.stremio.lastSync).toBe(Date.now())
  expect(h.watchedMovies).toHaveBeenCalledTimes(2)
  h.watchedMovies.mockResolvedValueOnce(new Response(null, { status: 401 }))
  const expired = await h.tick(12)
  expect(expired.traktConnected).toBe(false)
  expect(expired.traktHistory.error).toContain('Reconnect')
  expect((await h.library()).find((m) => m.id === 'tt0000001')).toMatchObject({ trakt: true, stremio: true })
  const { url } = (await (await h.api('trakt/connect', { history: true })).json()) as { url: string }
  expect((await h.api('trakt/history', { enabled: false })).ok).toBe(true)
  const callback = await h.api(`trakt/callback?code=c&state=${new URL(url).searchParams.get('state')}`)
  expect(callback.headers.get('Location')).toBe('/configure?trakt=error')
  expect((await h.library()).find((m) => m.id === 'tt0000001')).toMatchObject({
    trakt: false,
    stremio: true,
    score: 8,
  })
})

it('commits 10,000 Trakt watches together and preserves them when a later import exceeds either limit', async () => {
  const h = await setupTrakt(true)
  const rows = Array.from({ length: 10_000 }, (_, i) => traktWatch(`tt${1000001 + i}`))
  h.watchedMovies.mockResolvedValueOnce(Response.json(rows))
  const job = h.queue.at(-1) as Payload
  expect(await advance(h.bindings, job)).toBe(true)
  expect((await h.status()).traktHistory.syncing).toBe(true)
  expect(await advance(h.bindings, job)).toBe(true)
  const saved = (await h.status()).traktHistory
  expect(saved).toMatchObject({ watched: 10_000, pending: 10_000, error: null, lastSync: Date.now() })
  for (const oversized of [
    Response.json([...rows, traktWatch('tt0000002')]),
    new Response('x'.repeat(4194305)),
  ]) {
    h.watchedMovies.mockResolvedValueOnce(oversized)
    await sql(env, "UPDATE jobs SET phase='trakt' WHERE id=?", job.job).run()
    expect(await advance(h.bindings, job)).toBe(true)
    expect((await h.status()).traktHistory).toMatchObject({
      watched: 10_000,
      error: expect.stringContaining('exceeds'),
    })
  }
})

it('resumes a rejected Nuvio session at the saved cursor without removing watches or switching profiles', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  const first = (await h.finish()).nuvio
  h.provider.refreshFailure = Response.json({ error_code: 'refresh_token_not_found' }, { status: 400 })
  const paused = (await h.tick(13)).nuvio
  expect(paused).toMatchObject({ canReconnect: true, watched: first.watched, lastSync: first.lastSync })
  const saved = await nuvioSealed()
  const reconnect = () =>
    h.api('nuvio/connect', { ...cred, reconnect: true, refresh: 'new.synthetic.refresh' })
  h.provider.nuvioId = 'reused-slot'
  expect((await reconnect()).status).toBe(422)
  h.provider.nuvioId = 'slot'
  await sql(env, "UPDATE history_accounts SET claim='in-flight' WHERE source='nuvio'").run()
  expect((await reconnect()).status).toBe(409)
  await sql(env, "UPDATE history_accounts SET claim=NULL,nuvio_rotation='saving' WHERE source='nuvio'").run()
  expect((await reconnect()).status).toBe(409)
  await sql(env, "UPDATE history_accounts SET nuvio_rotation=NULL WHERE source='nuvio'").run()
  expect(await nuvioSealed()).toBe(saved)
  expect((await h.status()).nuvio).toMatchObject({ watched: first.watched, error: paused.error })
  h.provider.refreshFailure = null
  h.provider.delta = [event(9, 'tt0000005')]
  expect((await reconnect()).ok).toBe(true)
  expect(await nuvioSealed()).not.toBe(saved)
  expect((await h.status()).nuvio).toMatchObject({ watched: first.watched, lastSync: first.lastSync })
  expect((await h.finish()).nuvio).toMatchObject({
    canReconnect: false,
    watched: first.watched + 1,
    error: null,
    lastSync: Date.now(),
  })
  expect(h.provider.cursors).toEqual([7, 8])
  expect(h.provider.calls.filter((call) => call === 'sync_pull_watched_items')).toHaveLength(1)
})

it('rejects stale or unrelated Stremio sign-ins and preserves the existing library index on reconnect', async () => {
  const h = await setup()
  await h.api('stremio/connect', stremioSession)
  const first = (await h.finish()).stremio
  const reconnect = () => h.api('stremio/connect', { ...stremioSession, reconnect: true })
  expect((await reconnect()).status).toBe(409)
  h.provider.stremioFailure = Response.json({ error: { code: 1, message: 'private' } })
  const paused = (await h.tick(13)).stremio
  expect(paused).toMatchObject({ watched: 2, lastSync: first.lastSync, canReconnect: true })
  expect(paused.error).not.toContain('private')
  h.provider.stremioFailure = Response.json({ result: { _id: stremioSession.profileId, parent_id: 'other' } })
  expect((await reconnect()).status).toBe(422)
  h.provider.stremioFailure = null
  const before = h.provider.fetched.length
  expect((await reconnect()).ok).toBe(true)
  expect((await h.status()).stremio).toMatchObject({ watched: 2, lastSync: first.lastSync })
  expect((await h.finish()).stremio).toMatchObject({
    watched: 2,
    lastSync: Date.now(),
    canReconnect: false,
    error: null,
  })
  expect(h.provider.fetched).toHaveLength(before)
})

it('keeps unclassified GetUser errors on automatic retry, including legacy reconnect advice', async () => {
  const h = await setup()
  await h.api('stremio/connect', stremioSession)
  const first = (await h.finish()).stremio
  const legacy =
    'Reconnect your profile to resume sync. Saved watches are preserved. [stremio:user:api_error]'
  await sql(env, "UPDATE history_accounts SET error=? WHERE source='stremio'", legacy).run()
  const old = (await h.status()).stremio
  expect(old.canReconnect).toBe(false)
  expect(old.error).not.toMatch(/reconnect/i)
  h.provider.stremioFailure = Response.json({ error: { code: 777, message: 'private' } })
  h.provider.stremioCalls.length = 0
  const paused = (await h.tick(12)).stremio
  expect(paused).toMatchObject({
    error: old.error,
    canReconnect: false,
    watched: 2,
    lastSync: first.lastSync,
    retryAt: Date.now() + day / 2,
  })
  expect(h.provider.stremioCalls).toEqual(['/api/getUser'])
  h.provider.stremioFailure = null
  expect((await h.tick(12)).stremio).toMatchObject({ watched: 2, error: null, lastSync: Date.now() })
})

it('does not overwrite a connection claimed during a provider check', async () => {
  const h = await setup()
  await h.api('nuvio/connect', cred)
  const first = (await h.finish()).nuvio
  h.provider.refreshFailure = Response.json({ error_code: 'refresh_token_not_found' }, { status: 400 })
  const paused = (await h.tick(13)).nuvio
  const sealed = await nuvioSealed()
  const network = fetch
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await network(url, init)
    if (url.endsWith('/sync_pull_profiles'))
      await sql(env, "UPDATE history_accounts SET claim='other-reader' WHERE source='nuvio'").run()
    return response
  })
  const r = await h.api('nuvio/connect', { ...cred, reconnect: true })
  expect(r.status).toBe(409)
  expect(await nuvioSealed()).toBe(sealed)
  expect((await h.status()).nuvio).toMatchObject({ watched: first.watched, error: paused.error })
  expect(h.queue).toHaveLength(0)
})
