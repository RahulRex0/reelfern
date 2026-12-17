import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { fixtureMovie } from '../src/engine/fixtures'
import { day, digest, sql } from '../src/server/common'
import type { InstallStatus, Status } from '../src/shared/types'
import worker from '../src/worker'
import { meter } from './meter'
import { startCheck } from '../src/server/install'
import { unlinkHistory } from '../src/server/history'
import type { Profile } from '../src/server/common'

const origin = 'http://localhost'
const start = Date.UTC(2026, 11, 15)
const first = start / day
const empty = { installed_day: null, first_row_day: null, last_row_day: null, row_days: 0 }
afterEach(() => {
  vi.restoreAllMocks()
})

// Exercise the deployed code paths against the local test D1. No real refresh or provider calls.
async function setup(fixture = false) {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const { db, counts } = meter(env.DB)
  const bindings = {
    DB: db,
    FIXTURES: fixture ? 'local' : undefined,
    REFRESH_WORKFLOW: { create: async () => {} },
  } as unknown as Env
  const pending: Promise<unknown>[] = []
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise)
    },
  }
  const flush = () => Promise.all(pending.splice(0))
  function request(path: string, cookie = '', data?: unknown, csrf = '') {
    const req = new Request(new URL(path, origin), {
      method: data === undefined ? 'GET' : 'POST',
      headers: { origin, cookie, 'content-type': 'application/json', 'x-csrf': csrf },
      body: JSON.stringify(data),
    })
    return worker.fetch(req, bindings, ctx)
  }
  const created = await request('/api/create', '', {})
  expect(created.status).toBe(200)
  const { key, manifest } = (await created.json()) as { key: string; manifest: string }
  const cookie = created.headers.get('Set-Cookie')?.split(';')[0] ?? ''
  const current = () => request('/api/status', cookie).then((r) => r.json() as Promise<Status>)
  const { csrf } = await current()
  const post = (path: string, data: unknown = {}) => request(`/api/${path}`, cookie, data, csrf)
  const id = await sql(env, 'SELECT id FROM profiles WHERE recovery=?', await digest(key)).first<string>('id')
  expect(id).toBeTruthy()
  const activity = () =>
    sql(
      env,
      'SELECT registered_day,installed_day,first_row_day,last_row_day,row_days FROM profiles WHERE id=?',
      id,
    ).first()
  const catalog = (row = 'for-you') => request(new URL(`catalog/movie/${row}.json`, manifest).href)
  async function publish() {
    await env.DB.batch([
      sql(env, "UPDATE profiles SET active='v' WHERE id=?", id),
      sql(
        env,
        "INSERT INTO shelves(profile,version,row,picks) VALUES(?,'v','for-you',?)",
        id,
        JSON.stringify([fixtureMovie(1)]),
      ),
    ])
  }
  return {
    clock,
    key,
    manifest,
    cookie,
    current,
    id,
    counts,
    request,
    post,
    catalog,
    activity,
    journey: async () =>
      ((await (await request('/api/export', cookie)).json()) as { installJourney: Record<string, unknown> })
        .installJourney,
    install: async () => (await (await request('/api/install', cookie)).json()) as InstallStatus,
    outcomes: () =>
      sql(env, 'SELECT catalog_tracked,catalog_first,catalog_flags FROM profiles WHERE id=?', id).first(),
    publish,
    pending,
    flush,
  }
}

it('records registration once and never invents signup dates for legacy profiles', async () => {
  const h = await setup()
  expect(await h.activity()).toEqual({ registered_day: first, ...empty })
  h.clock.mockReturnValue(start + day)
  expect((await h.request('/api/recover', '', { key: h.key })).status).toBe(200)
  expect((await h.post('rotate')).status).toBe(200)
  expect(await h.activity()).toEqual({ registered_day: first, ...empty })
  await sql(env, 'UPDATE profiles SET registered_day=NULL WHERE id=?', h.id).run()
  expect((await h.request('/api/recover', '', { key: h.key })).status).toBe(200)
  expect(await h.activity()).toEqual({ registered_day: null, ...empty })
  expect(await sql(env, 'SELECT count(*) n FROM profiles').first('n')).toBe(1)
})

it('records private manifest install once without counting rows, and ignores public manifest/previews/empty pages', async () => {
  const h = await setup()
  expect((await h.request('/manifest.json')).status).toBe(200)
  expect(h.pending).toHaveLength(0)
  expect(await h.activity()).toEqual({ registered_day: first, ...empty })
  const writesBefore = h.counts.writes
  expect((await h.request(h.manifest)).status).toBe(200)
  await h.flush()
  expect(h.counts.writes - writesBefore).toBe(1)
  expect(await h.activity()).toEqual({
    registered_day: first,
    installed_day: first,
    first_row_day: null,
    last_row_day: null,
    row_days: 0,
  })
  // Subsequent private manifest fetches write nothing.
  h.clock.mockReturnValue(start + day)
  expect((await h.request(h.manifest)).status).toBe(200)
  expect(h.pending).toHaveLength(0)
  expect(h.counts.writes - writesBefore).toBe(1)
  expect(await (await h.catalog()).json()).toEqual({ metas: [] })
  await h.publish()
  expect((await h.current()).preview['for-you']).toHaveLength(1)
  expect(await (await h.catalog('because')).json()).toEqual({ metas: [] })
  expect(await (await h.catalog('for-you/skip=1')).json()).toEqual({ metas: [] })
  expect(await (await h.catalog('for-you/skip=24')).json()).toEqual({ metas: [] })
  expect((await h.catalog('for-you/skip=-1')).status).toBe(400)
  expect((await h.catalog('unknown')).status).toBe(404)
  await h.flush()
  expect(await h.outcomes()).toEqual({ catalog_tracked: 1, catalog_first: 'preparing', catalog_flags: 39 })
  expect((await h.post('revoke')).status).toBe(200)
  expect((await h.catalog()).status).toBe(404)
  expect(h.pending).toHaveLength(0)
  expect(await h.activity()).toEqual({
    registered_day: first,
    installed_day: first,
    first_row_day: null,
    last_row_day: null,
    row_days: 0,
  })
})

it('records a nonempty response through waitUntil once per UTC day, even with concurrent reads', async () => {
  const h = await setup()
  await h.publish()
  h.clock.mockReturnValue(start + day - 1)
  const writes = h.counts.writes
  const responses = await Promise.all([h.catalog(), h.catalog(), h.catalog()])
  for (const r of responses) {
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ metas: [{ id: fixtureMovie(1).id }] })
  }
  expect(h.pending.length).toBeGreaterThan(0)
  await h.flush()
  expect(h.counts.writes - writes).toBe(1)
  expect(await h.activity()).toEqual({
    registered_day: first,
    installed_day: first,
    first_row_day: first,
    last_row_day: first,
    row_days: 1,
  })
  const statements = h.counts.statements
  expect((await h.catalog()).status).toBe(200)
  expect(h.pending).toHaveLength(0)
  expect(h.counts.writes - writes).toBe(1)
  expect(h.counts.statements - statements).toBe(2)
  h.clock.mockReturnValue(start + day)
  await h.catalog()
  await h.flush()
  expect(h.counts.writes - writes).toBe(2)
  expect(await h.activity()).toMatchObject({ first_row_day: first, last_row_day: first + 1, row_days: 3 })
})

it('keeps the latest day and 30 prior activity bits, including across long gaps', async () => {
  const h = await setup()
  await h.publish()
  await sql(env, 'UPDATE profiles SET registered_day=NULL WHERE id=?', h.id).run()
  for (const [offset, bits] of [
    [0, 1],
    [2, 5],
    [29, 2 ** 29 + 2 ** 27 + 1],
    [30, 2 ** 30 + 2 ** 28 + 3],
    [60, 2 ** 30 + 1],
    [129, 1],
  ]) {
    h.clock.mockReturnValue(start + day * offset)
    expect((await h.catalog()).status).toBe(200)
    await h.flush()
    expect(await h.activity()).toEqual({
      registered_day: null,
      installed_day: first,
      first_row_day: first,
      last_row_day: first + offset,
      row_days: bits,
    })
  }
})

it('reactivates after fourteen complete missed UTC dates and only updates the latest return', async () => {
  const h = await setup()
  await h.publish()
  for (const [offset, expected] of [
    [0, null],
    [14, null],
    [29, 29],
    [30, 29],
    [50, 50],
  ] as const) {
    h.clock.mockReturnValue(start + day * offset)
    await h.catalog()
    await h.flush()
    expect(
      await sql(env, 'SELECT reactivated_day FROM profiles WHERE id=?', h.id).first('reactivated_day'),
    ).toBe(expected === null ? null : first + expected)
  }
  // The original web session has expired, but the TV link stays usable.
  const recovered = await h.request('/api/recover', '', { key: h.key })
  const cookie = recovered.headers.get('Set-Cookie')?.split(';')[0] ?? ''
  expect(await (await h.request('/api/export', cookie)).json()).toMatchObject({
    activityUTC: { lastReactivated: '2027-02-03' },
    installJourney: { registeredAt: start, firstRowAt: start, firstRecordedManifestAt: null },
  })
})

it('records signed-in Install events once, remembers the first exit and keeps them out of delivery counts', async () => {
  const h = await setup()
  const { linkFingerprint } = await h.current()
  const opened = { event: 'open' }
  expect((await h.request('/api/journey', '', opened)).status).toBe(401)
  expect((await h.request('/api/journey', h.cookie, opened)).status).toBe(403)
  expect((await h.post('journey', { event: 'served' })).status).toBe(400)
  expect((await h.post('install', { linkFingerprint, action: 'other' })).status).toBe(400)
  expect((await h.post('install', { linkFingerprint: 'old', action: 'copy' })).status).toBe(409)
  h.clock.mockReturnValue(start + 200)
  expect((await h.post('journey', opened)).status).toBe(200)
  const writes = h.counts.writes
  h.clock.mockReturnValue(start + 500)
  await h.post('journey', opened)
  expect(h.counts.writes).toBe(writes)
  await h.post('journey', { event: 'leftPreparing' })
  const exitWrites = h.counts.writes
  h.clock.mockReturnValue(start + 600)
  await h.post('journey', { event: 'leftPreparing' })
  expect(h.counts.writes).toBe(exitWrites)
  expect(await h.install()).toMatchObject({ startedAt: null, manifestAt: null, rowAt: null })
  for (const action of ['recheck', undefined]) {
    expect((await h.post('install', { linkFingerprint, action })).status).toBe(200)
  }
  expect(await h.journey()).toMatchObject({
    registeredAt: start,
    firstInstallTabAt: start + 200,
    firstLeftWhilePreparingAt: start + 500,
    firstLinkCopyAt: null,
    firstOpenInStremioAt: null,
    firstOpenInNuvioAt: null,
  })
  for (const [i, action] of ['copy', 'stremio', 'nuvio', 'copy', 'recheck'].entries()) {
    h.clock.mockReturnValue(start + 1000 + i)
    expect((await h.post('install', { linkFingerprint, action })).status).toBe(200)
  }
  expect(await h.activity()).toEqual({ registered_day: first, ...empty })
  expect(await h.journey()).toMatchObject({
    firstLinkCopyAt: start + 1000,
    firstOpenInStremioAt: start + 1001,
    firstOpenInNuvioAt: start + 1002,
    firstRecordedManifestAt: null,
    firstRowAt: null,
  })
  h.clock.mockReturnValue(start + 2000)
  await h.request(h.manifest)
  await h.flush()
  expect(await h.journey()).toMatchObject({ firstRecordedManifestAt: start + 2000, firstRowAt: null })
  await h.publish()
  h.clock.mockReturnValue(start + 3000)
  await h.catalog()
  await h.flush()
  const previous = await h.journey()
  expect(previous.firstRowAt).toBe(start + 3000)
  const renewed = (await (await h.post('rotate')).json()) as { manifest: string }
  h.clock.mockReturnValue(start + 4000)
  await h.request(renewed.manifest)
  await h.flush()
  expect(await h.journey()).toEqual(previous)
})

it('never converts earlier deliveries to precise signup durations or records fixture journeys', async () => {
  const h = await setup()
  await sql(env, 'UPDATE profiles SET registered_at=NULL,first_row_day=? WHERE id=?', first - 1, h.id).run()
  await h.publish()
  await h.catalog()
  await h.flush()
  expect(await h.journey()).toMatchObject({ registeredAt: null, firstRowAt: null })
  const demo = await setup(true)
  const { linkFingerprint } = await demo.current()
  await demo.post('journey', { event: 'open' })
  await demo.post('journey', { event: 'leftPreparing' })
  await demo.post('install', { action: 'copy', linkFingerprint })
  expect(await demo.journey()).toMatchObject({
    registeredAt: null,
    firstInstallTabAt: null,
    firstLinkCopyAt: null,
    firstLeftWhilePreparingAt: null,
  })
})

it('removes saved-list check results on disconnect and TV link replacement or revocation', async () => {
  const h = await setup()
  const save = () =>
    sql(env, 'UPDATE profiles SET verified_stremio=?,verified_nuvio=? WHERE id=?', start, -start, h.id).run()
  await save()
  expect((await h.journey()).currentLinkVerification).toEqual({
    stremio: { found: true, checkedAt: start },
    nuvio: { found: false, checkedAt: start },
  })
  await unlinkHistory(env, String(h.id), 'nuvio')
  expect((await h.journey()).currentLinkVerification).toEqual({
    stremio: { found: true, checkedAt: start },
    nuvio: null,
  })
  await unlinkHistory(env, String(h.id), 'stremio')
  expect((await h.journey()).currentLinkVerification).toEqual({ stremio: null, nuvio: null })
  for (const endpoint of ['rotate', 'revoke']) {
    await save()
    expect((await h.post(endpoint)).status).toBe(200)
    expect((await h.journey()).currentLinkVerification).toEqual({ stremio: null, nuvio: null })
  }
})

it('still serves rows when the background write fails and can retry later', async () => {
  const h = await setup()
  await h.publish()
  await sql(
    env,
    "CREATE TRIGGER busy BEFORE UPDATE OF row_days ON profiles BEGIN SELECT RAISE(ABORT, 'busy'); END",
  ).run()
  expect(await (await h.catalog()).json()).toMatchObject({ metas: [{ id: fixtureMovie(1).id }] })
  await h.flush()
  expect(await h.activity()).toEqual({ registered_day: first, ...empty })
  await sql(env, 'DROP TRIGGER busy').run()
  expect((await h.catalog()).status).toBe(200)
  await h.flush()
  expect(await h.activity()).toMatchObject({
    installed_day: first,
    first_row_day: first,
    last_row_day: first,
    row_days: 1,
  })
})

it('excludes fixture registrations and demo rows', async () => {
  const h = await setup(true)
  await h.publish()
  expect((await h.request(h.manifest)).status).toBe(200)
  expect(await (await h.catalog()).json()).toMatchObject({ metas: [{ id: fixtureMovie(1).id }] })
  expect(h.pending).toHaveLength(0)
  expect(await h.activity()).toEqual({ registered_day: null, ...empty })
})

it('exports only the current profile’s UTC dates and removes them on deletion', async () => {
  const h = await setup()
  await h.publish()
  expect((await h.request(h.manifest)).status).toBe(200)
  await h.flush()
  for (const offset of [1, 4]) {
    h.clock.mockReturnValue(start + offset * day)
    await h.catalog()
    await h.flush()
  }
  const other = await h.request('/api/create', '', {})
  const otherCookie = other.headers.get('Set-Cookie')?.split(';')[0] ?? ''
  expect(await (await h.request('/api/export', otherCookie)).json()).toMatchObject({
    activityUTC: {
      registered: '2026-12-19',
      installed: null,
      firstRowServed: null,
      lastRowServed: null,
      recentDays: [],
    },
  })
  const data = await (await h.request('/api/export', h.cookie)).json()
  expect(data).toMatchObject({
    activityUTC: {
      registered: '2026-12-15',
      installed: '2026-12-15',
      firstRowServed: '2026-12-16',
      lastRowServed: '2026-12-19',
      recentDays: ['2026-12-19', '2026-12-16'],
    },
  })
  for (const secret of [h.key, h.manifest, 'row_days', 'registered_day', 'installed_day'])
    expect(JSON.stringify(data)).not.toContain(secret)
  expect((await h.request('/api/delete', h.cookie, { confirm: true })).status).toBe(403)
  expect((await h.post('delete', { confirm: true })).status).toBe(200)
  expect(await h.activity()).toBeNull()
  expect((await h.request('/api/export', h.cookie)).status).toBe(401)
  expect((await h.catalog()).status).toBe(404)
})

it('exposes no admin report to anonymous requests, invalid sessions or signed-in profiles', async () => {
  const h = await setup()
  expect((await h.request('/api/recover', '', { key: 'x'.repeat(43) })).status).toBe(401)
  expect((await h.request('/api/export')).status).toBe(401)
  for (const path of ['/api/admin', '/api/admin/analytics']) {
    for (const cookie of ['', `__Host-reelfern=${'x'.repeat(43)}`, h.cookie]) {
      const response = await h.request(path, cookie)
      expect(response.status).toBe(cookie === h.cookie ? 404 : 401)
      expect(response.headers.get('Cache-Control')).toContain('no-store')
      expect(response.headers.has('Access-Control-Allow-Origin')).toBe(false)
      expect(await response.json()).toEqual({ error: expect.any(String) })
    }
  }
})

it('checks a link without creating a signal and requires fresh delivery for another check', async () => {
  const h = await setup()
  const { linkFingerprint, install } = await h.current()
  const initial = {
    linkFingerprint,
    startedAt: null,
    manifestAt: null,
    rowAt: null,
    outcome: null,
    attemptAt: null,
    now: start,
  }
  expect(install).toEqual(initial)
  expect(await h.install()).toEqual(initial)
  expect((await h.request('/api/install')).status).toBe(401)
  expect((await h.request('/api/install', h.cookie, { linkFingerprint })).status).toBe(403)
  expect((await h.post('install', { linkFingerprint: 'old' })).status).toBe(409)
  expect(await (await h.post('install', { linkFingerprint })).json()).toEqual({
    ...initial,
    startedAt: start,
  })
  const before = { ...h.counts }
  expect(await h.install()).toEqual({ ...initial, startedAt: start })
  expect(h.counts.statements - before.statements).toBe(1)
  expect(h.counts.writes - before.writes).toBe(0)
  expect(await h.activity()).toEqual({ registered_day: first, ...empty })
  expect(await h.outcomes()).toEqual({ catalog_tracked: 1, catalog_flags: 0, catalog_first: null })
  h.clock.mockReturnValue(start + 1000)
  await h.request(h.manifest)
  await h.flush()
  expect(await h.install()).toMatchObject({ manifestAt: start + 1000, rowAt: null, outcome: null })
  await h.catalog()
  await h.flush()
  expect(await h.install()).toMatchObject({ outcome: 'preparing', attemptAt: start + 1000, rowAt: null })
  await h.publish()
  h.clock.mockReturnValue(start + 2000)
  await h.catalog('because')
  await h.flush()
  expect(await h.install()).toMatchObject({ outcome: 'empty', rowAt: null })
  await h.catalog('for-you/skip=0')
  await h.flush()
  await h.catalog('unknown')
  await h.flush()
  expect(await h.install()).toMatchObject({ outcome: 'served', rowAt: start + 2000 })
  expect(await h.outcomes()).toEqual({ catalog_tracked: 1, catalog_first: 'preparing', catalog_flags: 47 })
  h.clock.mockReturnValue(start + 3000)
  expect((await h.post('install', { linkFingerprint })).status).toBe(200)
  expect(await h.install()).toMatchObject({
    startedAt: start + 3000,
    manifestAt: null,
    rowAt: null,
    outcome: null,
  })
  expect(await h.activity()).toMatchObject({ first_row_day: first, row_days: 1 })
  await h.catalog('because')
  await h.flush()
  expect(await h.install()).toMatchObject({ outcome: 'empty', rowAt: null })
  h.clock.mockReturnValue(start + 4000)
  await h.catalog()
  await h.flush()
  expect(await h.install()).toMatchObject({ outcome: 'served', rowAt: start + 4000, manifestAt: null })
  expect(await h.activity()).toMatchObject({ first_row_day: first, row_days: 1 })
  const report = (await (await h.request('/api/export', h.cookie)).json()) as { catalogActivity: unknown }
  expect(report.catalogActivity).toMatchObject({
    firstRecordedOutcome: 'preparing',
    recordedOutcomes: ['preparing', 'empty', 'failed', 'served'],
    emptyRowTypes: ['optional'],
    currentLinkCheck: { rowAt: start + 4000 },
  })
  expect(JSON.stringify(report)).not.toContain(linkFingerprint)
  const rotated = (await (await h.post('rotate')).json()) as { manifest: string }
  expect(await h.install()).toMatchObject({
    startedAt: null,
    manifestAt: null,
    rowAt: null,
    attemptAt: null,
    outcome: null,
  })
  expect((await h.post('install', { linkFingerprint })).status).toBe(409)
  expect((await h.request(h.manifest)).status).toBe(404)
  expect((await h.request(rotated.manifest)).status).toBe(200)
  await h.flush()
  expect(await h.install()).toMatchObject({ manifestAt: start + 4000, rowAt: null })
  await h.post('revoke')
  expect(await h.install()).toMatchObject({ manifestAt: null, rowAt: null, linkFingerprint: null })
  expect(await h.outcomes()).toMatchObject({ catalog_flags: 47 })
})

it('separates pagination, first-page failures, empty replies and retries without inflating signups', async () => {
  const h = await setup()
  await h.publish()
  await h.catalog('for-you/skip=24')
  await h.catalog('because/skip=20')
  await h.catalog('unknown/skip=20')
  expect(h.pending).toHaveLength(0)
  expect(await h.outcomes()).toMatchObject({ catalog_first: null, catalog_flags: 0 })
  expect((await h.catalog('unknown')).status).toBe(404)
  await h.flush()
  expect(await h.install()).toMatchObject({ outcome: 'failed', rowAt: null })
  expect(await h.outcomes()).toMatchObject({ catalog_first: 'failed', catalog_flags: 4 })
  await h.catalog('unknown')
  expect(h.pending).toHaveLength(0)
  await h.catalog('because')
  await h.flush()
  expect(await h.outcomes()).toMatchObject({ catalog_first: 'failed', catalog_flags: 38 })
  expect(await h.activity()).toEqual({ registered_day: first, ...empty })
  await Promise.all([h.catalog(), h.catalog(), h.catalog('because')])
  await h.flush()
  expect(await h.install()).toMatchObject({ outcome: 'served', rowAt: start })
  expect(await h.outcomes()).toMatchObject({ catalog_first: 'failed', catalog_flags: 46 })
  expect(await h.activity()).toMatchObject({ first_row_day: first, row_days: 1 })
})

it('keeps legacy gaps unknown and detects an empty-only first page even for a previously seen manifest', async () => {
  const h = await setup()
  await sql(env, 'UPDATE profiles SET catalog_tracked=0,installed_day=? WHERE id=?', first, h.id).run()
  await h.request(h.manifest)
  await h.flush()
  expect(await h.outcomes()).toEqual({ catalog_tracked: 0, catalog_first: null, catalog_flags: 0 })
  await h.publish()
  await h.catalog('because')
  await h.flush()
  expect(await h.outcomes()).toEqual({ catalog_tracked: 0, catalog_first: 'empty', catalog_flags: 34 })
  expect(await h.install()).toMatchObject({ outcome: 'empty', rowAt: null })
})

it('keeps a delivery received while a verification POST is still starting', async () => {
  const h = await setup()
  const p = await sql(env, 'SELECT * FROM profiles WHERE id=?', h.id).first<Profile>()
  if (!p) throw new Error('Missing test profile')
  const { linkFingerprint } = await h.current()
  h.clock.mockReturnValue(start + 250)
  await h.publish()
  await h.request(h.manifest)
  await h.catalog()
  await h.flush()
  const reply = await startCheck(env, p, linkFingerprint, start)
  expect(await reply.json()).toMatchObject({
    startedAt: start,
    manifestAt: start + 250,
    rowAt: start + 250,
    outcome: 'served',
  })
  expect(await h.install()).toMatchObject({ rowAt: start + 250 })
})

it('records an internal catalog failure without exposing details or counting a delivery', async () => {
  const h = await setup()
  await h.publish()
  await sql(env, "UPDATE shelves SET picks='invalid' WHERE profile=?", h.id).run()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const response = await h.catalog()
  expect(response.status).toBe(503)
  await h.flush()
  expect(await h.install()).toMatchObject({ outcome: 'failed', rowAt: null })
  expect(await h.outcomes()).toMatchObject({ catalog_first: 'failed', catalog_flags: 4 })
  expect(await h.activity()).toEqual({ registered_day: first, ...empty })
})

it('separates core and optional empty rows without extra writes on repeated empty hits', async () => {
  const h = await setup()
  const { preferences } = await h.current()
  const rows = [...preferences.rows, 'language']
  expect((await h.post('preferences', { ...preferences, rows, regions: ['lang-ml'] })).status).toBe(200)
  await h.publish()
  // Optional row (because) sets empty (2) + emptyOptional (32) = 34.
  await h.catalog('because')
  await h.flush()
  expect(await h.outcomes()).toEqual({ catalog_tracked: 1, catalog_first: 'empty', catalog_flags: 34 })
  // A second optional empty row (hidden-gems) needs no extra write once optional empty is recorded.
  const writes = h.counts.writes
  await h.catalog('hidden-gems')
  await h.flush()
  expect(h.counts.writes).toBe(writes)
  // Serving for-you sets served (8) -> 42.
  await h.catalog('for-you')
  await h.flush()
  expect(await h.outcomes()).toEqual({ catalog_tracked: 1, catalog_first: 'empty', catalog_flags: 42 })
  // Core regional row (language) returning empty adds emptyCore (16) -> 58.
  await h.catalog('language')
  await h.flush()
  expect(await h.outcomes()).toEqual({ catalog_tracked: 1, catalog_first: 'empty', catalog_flags: 58 })
  const exported = (await (await h.request('/api/export', h.cookie)).json()) as {
    catalogActivity: { emptyRowTypes: string[] }
  }
  expect(exported.catalogActivity.emptyRowTypes).toEqual(['core', 'optional'])
})
