import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { fixtureMovie } from '../src/engine/fixtures'
import { day, digest, sql } from '../src/server/common'
import type { Status } from '../src/shared/types'
import worker from '../src/worker'
import { meter } from './meter'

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

it('keeps exactly 30 activity bits and preserves the first observed day after long gaps', async () => {
  const h = await setup()
  await h.publish()
  await sql(env, 'UPDATE profiles SET registered_day=NULL WHERE id=?', h.id).run()
  for (const [offset, bits] of [
    [0, 1],
    [2, 5],
    [29, 2 ** 29 + 2 ** 27 + 1],
    [30, 2 ** 28 + 3],
    [60, 1],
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
