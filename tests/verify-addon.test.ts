import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { sql } from '../src/server/common'
import type { Status } from '../src/shared/types'
import worker from '../src/worker'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const origin = 'https://reelfern.me'
const legacy = 'https://reelfern.rahulrex551.workers.dev'
const now = Date.UTC(2026, 11, 18)
const profile = {
  id: 'synthetic-slot',
  profile_index: 2,
  user_id: 'synthetic-user',
  name: 'Cinema',
  uses_primary_addons: false,
  pin_enabled: false,
}
const lookup = () =>
  sql(env, 'SELECT verified_stremio,verified_nuvio,installed_day,first_row_day FROM profiles').first()
const unknown = { verified_stremio: null, verified_nuvio: null, installed_day: null, first_row_day: null }

async function setup(source: 'stremio' | 'nuvio' = 'stremio') {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const calls: { url: string; init: RequestInit }[] = []
  const responses: (Response | (() => Promise<Response>))[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const response = responses.shift()
    if (!response) throw new Error('Unplanned provider request')
    return typeof response === 'function' ? response() : response
  })
  const bindings = {
    DB: env.DB,
    REFRESH_WORKFLOW: { create: async () => {} },
    HISTORY_ENCRYPTION_KEY: 'c8'.repeat(32),
  } as unknown as Env
  let cookie = ''
  let csrf = ''
  function request(path: string, body?: unknown, key = csrf) {
    return worker.fetch(
      new Request(`${origin}/api/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { origin, cookie, 'content-type': 'application/json', 'x-csrf': key },
        body: JSON.stringify(body),
      }),
      bindings,
    )
  }
  const create = await request('create', {})
  expect(create.status).toBe(200)
  cookie = create.headers.get('set-cookie')?.split(';')[0] ?? ''
  const { manifest } = (await create.json()) as { manifest: string }
  const status = async () => (await request('status')).json() as Promise<Status>
  csrf = (await status()).csrf
  const user = () => Response.json({ result: { _id: 'synthetic-stremio' } })
  const slots = () => Response.json([profile])
  const collection = (...urls: string[]) =>
    Response.json({ result: { addons: urls.map((transportUrl) => ({ transportUrl })) } })
  const nuvioList = (url: string, overrides = {}, range = '0-0/1') =>
    Response.json([{ url, profile_id: profile.profile_index, user_id: profile.user_id, ...overrides }], {
      headers: { 'Content-Range': range },
    })
  async function connect() {
    responses.push(source === 'stremio' ? user() : slots())
    const result = await request(
      `${source}/connect`,
      source === 'stremio'
        ? {
            authKey: 'synthetic-key',
            profileId: 'synthetic-stremio',
          }
        : { access: 'synthetic-access', refresh: 'synthetic-refresh', index: 2 },
    )
    expect(result.status).toBe(200)
  }
  await connect()
  const { linkFingerprint, verifyRevision: revision } = await status()
  expect(calls).toHaveLength(1)
  calls.length = 0
  const body = { source, linkFingerprint, revision, consent: true }
  const check = (overrides: Record<string, unknown> = {}) =>
    request('verify-addon', { ...body, ...overrides })
  return {
    calls,
    responses,
    request,
    manifest,
    check,
    body,
    user,
    slots,
    collection,
    nuvioList,
    clock,
    connect,
  }
}

it('requires explicit one-time permission, current link, linked account and authenticated POST', async () => {
  const h = await setup()
  expect((await h.request('verify-addon')).status).toBe(404)
  expect((await h.request('verify-addon', h.body, 'bad')).status).toBe(403)
  for (const consent of [undefined, false, 1, 'true']) expect((await h.check({ consent })).status).toBe(403)
  expect((await h.check({ source: 'all' })).status).toBe(400)
  expect((await h.check({ source: 'nuvio' })).status).toBe(409)
  expect((await h.check({ linkFingerprint: 'bad' })).status).toBe(409)
  expect((await h.check({ revision: -1 })).status).toBe(409)
  await h.request('install', { linkFingerprint: h.body.linkFingerprint })
  expect(h.calls).toHaveLength(0)
  expect(await lookup()).toEqual(unknown)
})

it('matches only a private, current Stremio transport URL, including the old origin, without loading it', async () => {
  const h = await setup()
  const privateOther = 'https://example.invalid/addon/secret-session'
  h.responses.push(h.user(), h.collection(privateOther, h.manifest.replace(origin, legacy)))
  expect(await (await h.check()).json()).toEqual({ saved: true, checkedAt: now })
  expect(h.calls.map((c) => c.url)).toEqual([
    'https://api.strem.io/api/getUser',
    'https://api.strem.io/api/addonCollectionGet',
  ])
  expect(JSON.parse(String(h.calls[1].init.body))).toEqual({ authKey: 'synthetic-key', update: false })
  expect(h.calls[1].init.redirect).toBe('manual')
  expect(await lookup()).toEqual({ ...unknown, verified_stremio: now })
  const exported = await (await h.request('export')).text()
  expect(exported).not.toContain(privateOther)
  expect(exported).not.toContain('synthetic-key')
  expect(exported).toContain('"found":true')
  h.clock.mockReturnValue(now + 10)
  h.responses.push(
    h.user(),
    h.collection(
      `${origin}/manifest.json`,
      `${origin}/a/${'Q'.repeat(43)}/manifest.json`,
      h.manifest.replace(origin, `${origin}.invalid`),
      h.manifest.replace('https:', 'http:'),
      h.manifest.replace(origin, `${origin}@invalid.example`),
      h.manifest.replace('/manifest.json', ''),
      `${h.manifest}?query`,
    ),
  )
  expect(await (await h.check()).json()).toEqual({ saved: false, checkedAt: now + 10 })
  expect(await lookup()).toEqual({ ...unknown, verified_stremio: -(now + 10) })
  expect((await h.request('rotate', {})).status).toBe(200)
  expect(await lookup()).toEqual(unknown)
})

it('uses the scoped Nuvio URL list, including disabled saved links, and discards results on disconnect', async () => {
  const h = await setup('nuvio')
  h.responses.push(h.slots(), h.nuvioList(h.manifest.replace('manifest.json', ''), { enabled: false }))
  expect(await (await h.check()).json()).toEqual({ saved: true, checkedAt: now })
  expect(h.calls.map((c) => c.url)).toEqual([
    'https://api.nuvio.tv/rest/v1/rpc/sync_pull_profiles',
    'https://api.nuvio.tv/rest/v1/addons?select=user_id,profile_id,url&profile_id=eq.2',
  ])
  expect(h.calls[1].init).toMatchObject({ method: 'GET', redirect: 'manual', credentials: 'omit' })
  expect(new Headers(h.calls[1].init.headers).get('authorization')).toBe('Bearer synthetic-access')
  expect(await lookup()).toEqual({ ...unknown, verified_nuvio: now })
  expect((await h.request('nuvio/disconnect', {})).status).toBe(200)
  expect(await lookup()).toEqual(unknown)
  await h.connect()
  expect((await h.check()).status).toBe(409)
  expect(h.calls).toHaveLength(3)
})

it('keeps incomplete or mismatched Nuvio data unknown and never follows a shared slot or consumes the grant', async () => {
  const h = await setup('nuvio')
  for (const overrides of [{ pin_enabled: true }, { uses_primary_addons: true }, { id: 'other' }]) {
    h.responses.push(Response.json([{ ...profile, ...overrides }]))
    expect((await h.check()).ok).toBe(false)
  }
  expect(h.calls).toHaveLength(3)
  for (const response of [
    h.nuvioList(h.manifest, { user_id: 'other' }),
    h.nuvioList(h.manifest, {}, '0-0/10'),
    h.nuvioList(h.manifest, { profile_id: 1 }),
  ]) {
    h.responses.push(h.slots(), response)
    expect((await h.check()).ok).toBe(false)
  }
  h.clock.mockReturnValue(now + 3600_001)
  expect((await h.check()).status).toBe(422)
  expect(h.calls).toHaveLength(9)
  expect(h.calls.some((c) => c.url.includes('token'))).toBe(false)
  expect(await lookup()).toEqual(unknown)
})

it.each(['stremio/disconnect', 'rotate'])('rejects an in-flight response after %s', async (path) => {
  const h = await setup()
  h.responses.push(h.user(), async () => {
    await h.request(path, {})
    return h.collection(h.manifest)
  })
  expect((await h.check()).status).toBe(409)
  expect(await lookup()).toEqual(unknown)
})

it('does not replace an earlier success with an error or echo provider private data', async () => {
  const h = await setup()
  h.responses.push(h.user(), h.collection(h.manifest))
  expect((await h.check()).status).toBe(200)
  h.clock.mockReturnValue(now + 10)
  for (const response of [
    Response.json({ result: { addons: [{ url: h.manifest }] } }),
    h.collection('malformed URL'),
    Response.json({ error: { code: 500, message: h.manifest } }),
    Response.redirect(h.manifest),
  ]) {
    h.responses.push(h.user(), response)
    const r = await h.check()
    expect(r.status).toBe(503)
    expect(await r.text()).not.toContain(h.manifest)
  }
  expect(await lookup()).toEqual({ ...unknown, verified_stremio: now })
  expect((await h.request('revoke', {})).status).toBe(200)
  expect(await lookup()).toEqual(unknown)
})
