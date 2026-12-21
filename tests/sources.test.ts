import { env } from 'cloudflare:workers'
import { day, mutationBudget } from '../src/server/common'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseImdbProfile } from '../src/providers/imdb'
import {
  confirmRemovals,
  reconcilePage,
  SourceUnavailable,
  SourceDelay,
  type RatingsProvider,
  type RatingsPage,
} from '../src/providers/reconcile'
import { sourceApi, sourceStatus, syncPage } from '../src/providers/sources'
import { readTraktHistory } from '../src/providers/trakt'
import type { Rating, TraktCheck } from '../src/shared/types'

const profile = 'person'
const db = env.DB
const disabled: Env = { ...env, TRAKT_CLIENT_ID: undefined, TRAKT_ENCRYPTION_KEY: undefined }
const enabled: Env = {
  ...env,
  FIXTURES: undefined,
  TRAKT_CLIENT_ID: 'test-client',
  TRAKT_ENCRYPTION_KEY: 'ab'.repeat(32),
}
const host = 'https://example.test'
const submit = (path: string, body: Record<string, unknown> = {}, bindings = disabled, owner = profile) =>
  sourceApi(path, new Request(host + path, { method: 'POST' }), bindings, owner, body)
const callback = (state: string, owner = profile) =>
  sourceApi(
    '/api/trakt/callback',
    new Request(`${host}/api/trakt/callback?code=test-code&state=${state}`),
    enabled,
    owner,
    {},
  )
const start = async () => {
  const response = await submit('/api/trakt/connect', {}, enabled)
  const result = (await response.json()) as { url: string }
  return new URL(result.url)
}
const sample = (i: number, score = 7): Rating => ({
  id: `tt${String(i).padStart(7, '0')}`,
  score,
  date: '2025-04-01',
  kind: 'movie',
})
const createJob = async (job = 'first') => {
  await db
    .prepare(`INSERT OR REPLACE INTO jobs(profile,id,revision,phase)
    SELECT id,?,revision,'sync' FROM profiles WHERE id=?`)
    .bind(job, profile)
    .run()
}
const history = async () =>
  (await db.prepare(`SELECT id,score FROM ratings WHERE profile=? ORDER BY id`).bind(profile).all()).results
const seed = async (source = 'imdb') => {
  await db
    .prepare(`INSERT INTO ratings(profile,id,source,score,date,kind) VALUES(?,?,?,3,'2022-01-01','movie')`)
    .bind(profile, sample(1).id, source)
    .run()
}
beforeEach(async () => {
  await db
    .prepare(
      `INSERT INTO profiles(id,recovery,preferences,next_due) VALUES ('person','one','{}',9),('other','two','{}',9)`,
    )
    .run()
  await createJob()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('IMDb profile validation', () => {
  it('normalizes both identifier formats, mobile and desktop links without sharing data', async () => {
    const net = vi.fn()
    vi.stubGlobal('fetch', net)
    for (const id of ['ur0000012', 'p.demoabc0123456789abcdef00ab']) {
      for (const value of [
        id,
        `https://www.imdb.com/user/${id}?share=private`,
        `https://m.imdb.com/user/${id}/ratings/?ref_=share#more`,
        `imdb.com/user/${id}/`,
      ]) {
        expect(parseImdbProfile(value)).toEqual({ id, url: `https://www.imdb.com/user/${id}/ratings/` })
      }
      expect(await (await submit('/api/imdb', { id })).json()).toMatchObject({
        imdb: id,
        automatic: false,
        message: 'Automatic IMDb sync unavailable',
      })
      expect((await sourceStatus(disabled, profile)).imdb).toBe(id)
      expect((await sourceStatus(disabled, 'other')).imdb).toBeNull()
    }
    expect(await syncPage(disabled, profile, 'first')).toBe(true)
    expect((await submit('/api/trakt/connect')).status).toBe(503)
    expect(net).not.toHaveBeenCalled()
    expect(await history()).toEqual([])
  })
  it('rejects host tricks, non-profile routes and malformed IDs', async () => {
    for (const id of [
      'ur',
      'p.',
      'urA12345',
      'p.abc/other',
      'javascript:ur0000001',
      'https://imdb.com@evil.test/user/ur0000001',
      'https://imdb.com.evil.test/user/ur0000001/',
      'https://evil.test@imdb.com/user/ur0000001',
      'https://imdb.com/user/ur0000001/watchlist',
      'https://imdb.com/user/../ur0000001/',
      'x'.repeat(2049),
    ]) {
      expect(parseImdbProfile(id)).toBeNull()
      expect((await submit('/api/imdb', { id })).status).toBe(400)
    }
  })
})

const imdb = (read: RatingsProvider['read'], job = 'first') =>
  reconcilePage(db, profile, job, { source: 'imdb', read })
const page = (items: Rating[], total = items.length, next: string | null = null): RatingsPage => ({
  items,
  total,
  next,
})

describe('authorized snapshot reconciliation on D1', () => {
  it('stages pages, upserts edits once, fences stale jobs and requires removal confirmation', async () => {
    await seed()
    await db.prepare("INSERT INTO ratings VALUES('person','tt0000002','imdb',2,'2024-12-01','movie')").run()
    const read = vi.fn(async (cursor: string | null) =>
      cursor === null ? page([sample(2, 9)], 2, 'c') : page([sample(3)], 2),
    )
    expect(await imdb(read)).toBe(false)
    expect(await history()).toEqual([
      { id: 'tt0000001', score: 3 },
      { id: 'tt0000002', score: 2 },
    ])
    expect(await imdb(read)).toBe(true)
    expect(await imdb(read)).toBe(true)
    expect(read.mock.calls).toEqual([[null], ['c']])
    expect(await history()).toEqual([
      { id: 'tt0000001', score: 3 },
      { id: 'tt0000002', score: 9 },
      { id: 'tt0000003', score: 7 },
    ])
    expect(await db.prepare("SELECT id FROM source_removals WHERE profile='person'").first('id')).toBe(
      sample(1).id,
    )
    await confirmRemovals(db, profile, 'imdb', [sample(1).id, sample(2).id])
    expect(await history()).toHaveLength(2)
    await createJob('next')
    expect(await imdb(read)).toBe(true)
    expect(read).toHaveBeenCalledTimes(2)
    await imdb(async () => {
      await db.prepare("UPDATE profiles SET revision=revision+1 WHERE id='person'").run()
      return page([sample(9)])
    }, 'next')
    expect(await history()).toHaveLength(2)
    expect(await db.prepare('SELECT 1 FROM source_removals').first()).toBeNull()
  })

  it.each([
    'empty',
    'private',
    'truncated',
    'changed total',
    'repeated cursor',
    'duplicate ID',
    'bad score',
    'bad date',
    'too large',
  ])('keeps ratings when a page is %s', async (kind) => {
    await seed()
    await submit('/api/imdb', { id: 'ur0000001' })
    const read = async (cursor: string | null) => {
      if (kind === 'private') throw new SourceUnavailable('access')
      if (kind === 'empty') return page([])
      if (kind === 'too large') return page([sample(3)], 5001, 'next')
      if (kind === 'bad score') return page([sample(2, 11)])
      if (kind === 'bad date') return page([{ ...sample(2), date: '2026-02-29' }])
      if (kind === 'truncated') return page([sample(2)], 2)
      if (kind === 'repeated cursor') return page([sample(2)], 4, cursor === 'first' ? 'second' : 'first')
      if (cursor === null) return page([sample(2)], 2, 'next')
      if (kind === 'changed total') return page([sample(3), sample(4)], 3)
      return page([sample(2)])
    }
    for (let n = 0; n < 4; n++) if (await imdb(read)) break
    expect(await history()).toEqual([{ id: sample(1).id, score: 3 }])
    expect(await db.prepare('SELECT 1 FROM source_removals').first()).toBeNull()
    expect((await sourceStatus(disabled, profile)).sourceError).toBeTruthy()
  })
  it('checks a 1,000-title snapshot across 10 pages and retains manual overrides', async () => {
    await db.prepare("INSERT INTO items(profile,id,manual) VALUES('person','tt0000999',1)").run()
    const read = async (cursor: string | null) => {
      const start = Number(cursor)
      const items = Array.from({ length: 100 }, (_, i) => sample(start + i))
      return page(items, 1000, start === 900 ? null : String(start + 100))
    }
    for (let i = 0; i < 10; i++) expect(await imdb(read)).toBe(i === 9)
    expect(await db.prepare('SELECT count(*) AS n FROM library').first('n')).toBe(1000)
    expect(await db.prepare("SELECT score FROM library WHERE id='tt0000999'").first('score')).toBe(1)
    expect(await db.prepare('SELECT 1 FROM source_pages').first()).toBeNull()
  })

  it('resumes after a timeout at the last persisted cursor and caps retries', async () => {
    await seed()
    await imdb(async () => page([sample(2)], 2, 'continue'))
    for (let attempts = 0; attempts < 4; attempts++) {
      await db.prepare("UPDATE source_runs SET lease_until=0 WHERE profile='person'").run()
      const call = imdb(async (cursor) => {
        expect(cursor).toBe('continue')
        throw new DOMException('private URL', 'TimeoutError')
      })
      if (attempts < 3) await expect(call).rejects.toBeInstanceOf(SourceDelay)
      else expect(await call).toBe(true)
    }
    expect(await history()).toEqual([{ id: sample(1).id, score: 3 }])
  })
})

const token = (n: number, seconds = 3600) =>
  Response.json({
    access_token: `access-private-${n}`,
    refresh_token: `refresh-private-${n}`,
    expires_in: seconds,
    created_at: Math.floor(Date.now() / 1000),
  })
const list = (n: number, pages = 1) =>
  Response.json(
    [
      {
        type: 'movie',
        rated_at: '2025-02-14T20:31:00Z',
        rating: 8,
        movie: { ids: { imdb: sample(n + 1).id } },
      },
    ],
    {
      headers: {
        'X-Pagination-Page': String(n),
        'X-Pagination-Page-Count': String(pages),
        'X-Pagination-Item-Count': String(pages),
        'X-Pagination-Limit': '1',
      },
    },
  )
const connect = async () => {
  const url = await start()
  const state = url.searchParams.get('state') ?? ''
  const response = await callback(state)
  expect(response.headers.get('Location')).toBe('/configure?trakt=connected')
  await createJob('after')
  return { url, state }
}

describe('Trakt connection test', () => {
  const check = () => submit('/api/trakt/test', {}, enabled)
  const setup = async (watchHistory = false) => {
    const net = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockResolvedValueOnce(token(1))
    vi.stubGlobal('fetch', net)
    await connect()
    if (watchHistory) expect((await submit('/api/trakt/history', { enabled: true }, enabled)).ok).toBe(true)
    return net.mockClear()
  }
  const result = async () => {
    const response = await check()
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).not.toMatch(/private|test-client|tt\d{7}/)
    return JSON.parse(body) as TraktCheck
  }
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('rejects disabled, disconnected and paused checks before contacting Trakt', async () => {
    const net = vi.fn().mockResolvedValueOnce(token(1))
    vi.stubGlobal('fetch', net)
    expect((await submit('/api/trakt/test')).status).toBe(503)
    expect((await check()).status).toBe(409)
    expect(net).not.toHaveBeenCalled()
    await connect()
    await db
      .prepare('UPDATE source_accounts SET resume_at=? WHERE profile=?')
      .bind(Date.now() + day, profile)
      .run()
    expect((await check()).status).toBe(429)
    expect(net).toHaveBeenCalledTimes(1)
  })

  it('checks only the first ratings page without importing or reading watches, once per minute', async () => {
    const net = await setup()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const before = await sourceStatus(enabled, profile)
    net.mockResolvedValueOnce(list(1, 2)).mockResolvedValueOnce(list(1))
    expect(await result()).toMatchObject({
      signIn: 'ok',
      ratings: 'ok',
      history: 'off',
      checkedAt: now,
      retryAt: now + 60_000,
    })
    expect(net).toHaveBeenCalledTimes(1)
    const [url, init] = net.mock.calls[0]
    expect(url).toBe('https://api.trakt.tv/users/me/ratings/movies?page=1&limit=100')
    expect(init.method).toBe('GET')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer access-private-1')
    expect(await history()).toEqual([])
    expect(await db.prepare('SELECT 1 FROM source_runs').first()).toBeNull()
    expect((await sourceStatus(enabled, profile)).traktRatings).toEqual(before.traktRatings)
    clock.mockReturnValue(now + 59_999)
    expect((await check()).status).toBe(429)
    expect(net).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(now + 60_000)
    expect((await result()).ratings).toBe('ok')
    expect(net).toHaveBeenCalledTimes(2)
  })

  it('distinguishes missing pagination headers from an empty library after successful sign-in', async () => {
    const net = await setup(true)
    net.mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json([]))
    expect(await result()).toMatchObject({ signIn: 'ok', ratings: 'incomplete', history: 'empty' })
    expect(net.mock.calls.map(([url]) => url)).toEqual([
      'https://api.trakt.tv/users/me/ratings/movies?page=1&limit=100',
      'https://api.trakt.tv/users/me/watched/movies',
    ])
    expect((await sourceStatus(enabled, profile)).traktHistory.lastSync).toBeNull()
  })

  it('rejects ambiguous empty histories and accepts a complete empty response', async () => {
    const net = await setup(true)
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now')
    const cases: [Record<string, string>, 'empty' | 'incomplete'][] = [
      [{ 'X-Pagination-Item-Count': '' }, 'incomplete'],
      [{ 'X-Pagination-Page-Count': 'invalid' }, 'incomplete'],
      [{ 'X-Pagination-Page': '2' }, 'incomplete'],
      [{ 'X-Pagination-Page-Count': '0', 'X-Pagination-Item-Count': '0' }, 'empty'],
    ]
    for (const [index, [headers, expected]] of cases.entries()) {
      clock.mockReturnValue(now + index * 60_000)
      net.mockResolvedValueOnce(list(1)).mockResolvedValueOnce(Response.json([], { headers }))
      expect((await result()).history).toBe(expected)
    }
  })

  it('recognizes confirmed zero ratings and checks opted-in watches without saving them', async () => {
    const net = await setup(true)
    const headers = {
      'X-Pagination-Page': '1',
      'X-Pagination-Page-Count': '0',
      'X-Pagination-Item-Count': '0',
      'X-Pagination-Limit': '100',
    }
    const watch = {
      plays: 1,
      last_watched_at: '2026-01-01T10:00:00Z',
      movie: { ids: { imdb: sample(1).id } },
    }
    net.mockResolvedValueOnce(Response.json([], { headers })).mockResolvedValueOnce(Response.json([watch]))
    expect(await result()).toMatchObject({ signIn: 'ok', ratings: 'empty', history: 'ok' })
    expect((await sourceStatus(enabled, profile)).traktHistory).toMatchObject({ watched: 0, lastSync: null })
    expect(await db.prepare('SELECT 1 FROM history_watches').first()).toBeNull()
  })

  it('preserves a longer provider delay for both tests and syncs, skipping the watched request', async () => {
    const net = await setup(true)
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    net.mockResolvedValueOnce(new Response('private', { status: 429, headers: { 'Retry-After': '155' } }))
    expect(await result()).toMatchObject({
      signIn: 'unknown',
      ratings: 'busy',
      history: 'skipped',
      retryAt: now + 155_000,
    })
    clock.mockReturnValue(now + 61_000)
    expect((await check()).status).toBe(429)
    await expect(syncPage(enabled, profile, 'after')).rejects.toMatchObject({ retryAfter: 94_000 })
    expect(net).toHaveBeenCalledTimes(1)
  })

  it('reports revoked access without exposing the provider response or reading watches', async () => {
    const net = await setup(true)
    net.mockResolvedValueOnce(new Response('private access-private-1', { status: 401 }))
    expect(await result()).toMatchObject({ signIn: 'reconnect', ratings: 'reconnect', history: 'skipped' })
    expect(net).toHaveBeenCalledTimes(1)
  })
})

describe('Trakt read-only PKCE', () => {
  it('binds the one-time challenge to the owner, encrypts tokens, rotates before expiry and follows every page', async () => {
    await seed('trakt')
    await db.prepare("INSERT INTO ratings VALUES('person','tt0000002','csv',10,'2024-01-02','movie')").run()
    const net = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(token(1, 5))
      .mockResolvedValueOnce(token(2))
      .mockResolvedValueOnce(list(1, 2))
      .mockResolvedValueOnce(list(2, 2))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', net)
    const url = await start()
    expect(url.origin + url.pathname).toBe('https://auth.trakt.tv/oauth/authorize')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('redirect_uri')).toBe(`${host}/api/trakt/callback`)
    const state = url.searchParams.get('state') ?? ''
    expect((await callback(state, 'other')).headers.get('Location')).toContain('error')
    expect((await callback('wrong')).headers.get('Location')).toContain('error')
    expect(net).not.toHaveBeenCalled()
    expect((await callback(state)).headers.get('Location')).toContain('connected')
    expect((await callback(state)).headers.get('Location')).toContain('error')
    const body = JSON.parse(String(net.mock.calls[0][1].body))
    expect(net.mock.calls[0][0]).toBe('https://auth.trakt.tv/oauth/token')
    expect(body).not.toHaveProperty('client_secret')
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.code_verifier))
    const expected = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    expect(url.searchParams.get('code_challenge')).toBe(expected)
    expect(await db.prepare("SELECT next_due FROM profiles WHERE id='person'").first('next_due')).toBe(0)
    const encrypted = async () =>
      db.prepare("SELECT tokens FROM source_accounts WHERE profile='person'").first<string>('tokens')
    const initial = await encrypted()
    expect(initial).toBeTruthy()
    expect(initial).not.toContain('private')
    await createJob('fresh')
    const before = (await sourceStatus(enabled, profile)).traktRatings
    expect(before).toMatchObject({ lastSync: null, total: null })
    expect(await syncPage(enabled, profile, 'fresh')).toBe(false)
    expect((await sourceStatus(enabled, profile)).traktRatings).toEqual(before)
    expect(JSON.parse(String(net.mock.calls[1][1].body))).toMatchObject({
      refresh_token: 'refresh-private-1',
      grant_type: 'refresh_token',
    })
    expect(await encrypted()).not.toBe(initial)
    expect(await syncPage(enabled, profile, 'fresh')).toBe(true)
    expect((await sourceStatus(enabled, profile)).traktRatings).toMatchObject({
      lastSync: expect.any(Number),
      total: 2,
    })
    expect(await syncPage(enabled, profile, 'fresh')).toBe(true)
    expect(net).toHaveBeenCalledTimes(4)
    for (let i = 1; i <= 2; i++) {
      const [address, method] = net.mock.calls[i + 1]
      expect(address).toBe(`https://api.trakt.tv/users/me/ratings/movies?page=${i}&limit=100`)
      expect(method.method).toBe('GET')
      expect(new Headers(method.headers).get('authorization')).toBe('Bearer access-private-2')
    }
    expect(
      (await db.prepare("SELECT id,source,score FROM library WHERE profile='person' ORDER BY id").all())
        .results,
    ).toEqual([
      { id: sample(1).id, source: 'trakt', score: 3 },
      { id: sample(2).id, source: 'csv', score: 10 },
      { id: sample(3).id, source: 'trakt', score: 8 },
    ])
    expect((await sourceStatus(enabled, profile)).removals).toEqual([sample(1).id])
    expect((await sourceStatus(enabled, 'other')).removals).toEqual([])
    await submit('/api/removals', { ids: [sample(1).id, sample(2).id] }, enabled)
    expect(await history()).toHaveLength(3)
    expect((await sourceStatus(enabled, profile)).removals).toEqual([])
    expect(await (await submit('/api/trakt/disconnect', {}, enabled)).json()).toEqual({
      ok: true,
      revoked: true,
    })
    expect(await encrypted()).toBeNull()
    expect(net.mock.calls[4][0]).toBe('https://auth.trakt.tv/oauth/revoke')
    expect(await syncPage(enabled, profile, 'fresh')).toBe(true)
    expect(net).toHaveBeenCalledTimes(5)
    expect(await history()).toHaveLength(3)
  })

  it('keeps a renewed ratings grant but skips the watched request when consent changes during renewal', async () => {
    const net = vi
      .fn()
      .mockResolvedValueOnce(token(1, 5))
      .mockImplementationOnce(async () => {
        await submit('/api/trakt/history', { enabled: false }, enabled)
        return token(2)
      })
      .mockResolvedValueOnce(list(1))
    vi.stubGlobal('fetch', net)
    await connect()
    await submit('/api/trakt/history', { enabled: true }, enabled)
    expect(await readTraktHistory(enabled, profile)).toBeNull()
    expect(net).toHaveBeenCalledTimes(2)
    await createJob('renewed')
    expect(await syncPage(enabled, profile, 'renewed')).toBe(true)
    expect(new Headers(net.mock.calls[2][1].headers).get('authorization')).toBe('Bearer access-private-2')
    expect(await history()).toHaveLength(1)
  })

  it('honors provider throttling without allowing another job to bypass Retry-After', async () => {
    const net = vi
      .fn()
      .mockResolvedValueOnce(token(1))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '155' } }))
      .mockResolvedValueOnce(list(1))
    vi.stubGlobal('fetch', net)
    await seed('trakt')
    await connect()
    await expect(syncPage(enabled, profile, 'after')).rejects.toMatchObject({ retryAfter: 155000 })
    await expect(syncPage(enabled, profile, 'after')).rejects.toBeInstanceOf(SourceDelay)
    expect(net).toHaveBeenCalledTimes(2)
    expect(await history()).toEqual([{ id: sample(1).id, score: 3 }])
    expect((await sourceStatus(enabled, profile)).sourceError).toContain('busy')
    await db.batch([
      db.prepare('UPDATE source_accounts SET resume_at=0'),
      db.prepare('UPDATE source_runs SET lease_until=0'),
    ])
    expect(await syncPage(enabled, profile, 'after')).toBe(true)
    expect(await history()).toHaveLength(2)
    expect((await sourceStatus(enabled, profile)).sourceError).toBeUndefined()
  })

  it('defers a snapshot under D1 write pressure, preserving staged pages and existing ratings', async () => {
    const net = vi
      .fn()
      .mockResolvedValueOnce(token(1))
      .mockResolvedValueOnce(list(1, 2))
      .mockResolvedValueOnce(list(2, 2))
      .mockResolvedValueOnce(list(2, 2))
    vi.stubGlobal('fetch', net)
    await seed('trakt')
    await connect()
    const key = `mutations:${Math.floor(Date.now() / day)}`
    await db
      .prepare('INSERT INTO counters VALUES(?,?,?)')
      .bind(key, mutationBudget, Date.now() + day)
      .run()
    expect(await syncPage(enabled, profile, 'after')).toBe(false)
    await expect(syncPage(enabled, profile, 'after')).rejects.toBeInstanceOf(SourceDelay)
    expect(await history()).toHaveLength(1)
    expect((await sourceStatus(enabled, profile)).traktRatings).toMatchObject({ lastSync: null, total: null })
    expect((await sourceStatus(enabled, profile)).sourceError).toContain('budget')
    expect(await db.prepare('SELECT count(*) AS n FROM source_pages').first('n')).toBe(1)
    expect(await db.prepare('SELECT 1 FROM source_removals').first()).toBeNull()
    await db.batch([
      db.prepare('UPDATE source_accounts SET resume_at=0'),
      db.prepare('UPDATE source_runs SET lease_until=0'),
      db.prepare('UPDATE counters SET amount=0'),
    ])
    expect(await syncPage(enabled, profile, 'after')).toBe(true)
    expect(await history()).toHaveLength(3)
    expect(await db.prepare('SELECT amount FROM counters WHERE key=?').bind(key).first('amount')).toBe(12)
  })

  it('stops on revoked access and never sends credentials in fixture mode', async () => {
    const net = vi
      .fn()
      .mockResolvedValueOnce(token(1))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
    vi.stubGlobal('fetch', net)
    await seed('trakt')
    await connect()
    expect(await syncPage({ ...enabled, FIXTURES: 'local' }, profile, 'after')).toBe(true)
    expect(net).toHaveBeenCalledTimes(1)
    expect(await syncPage(enabled, profile, 'after')).toBe(true)
    expect(await sourceStatus(enabled, profile)).toMatchObject({
      traktConnected: false,
      sourceError: expect.stringContaining('Reconnect'),
    })
    expect(await syncPage(enabled, profile, 'after')).toBe(true)
    expect(net).toHaveBeenCalledTimes(2)
    expect(await history()).toHaveLength(1)
  })

  it('rejects oversized provider bodies before parsing them', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(token(1))
        .mockResolvedValueOnce(new Response('x'.repeat(262145))),
    )
    await seed('trakt')
    await connect()
    expect(await syncPage(enabled, profile, 'after')).toBe(true)
    expect((await sourceStatus(enabled, profile)).sourceError).toContain('incomplete')
    expect(await history()).toHaveLength(1)
  })

  it('rejects incomplete pagination headers and keeps previous ratings', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(token(1))
        .mockResolvedValueOnce(list(1))
        .mockResolvedValueOnce(Response.json([])),
    )
    await connect()
    expect(await syncPage(enabled, profile, 'after')).toBe(true)
    const previous = (await sourceStatus(enabled, profile)).traktRatings
    expect(previous).toMatchObject({ lastSync: expect.any(Number), total: 1 })
    await createJob('incomplete')
    expect(await syncPage(enabled, profile, 'incomplete')).toBe(true)
    expect((await sourceStatus(enabled, profile)).sourceError).toContain('incomplete')
    expect((await sourceStatus(enabled, profile)).traktRatings).toEqual(previous)
    expect(await history()).toEqual([{ id: sample(2).id, score: 8 }])
  })

  it('cannot reconnect from a stale callback or publish a page after disconnect', async () => {
    const net = vi
      .fn()
      .mockResolvedValueOnce(token(1))
      .mockImplementationOnce(async () => {
        await submit('/api/trakt/disconnect', {}, enabled)
        return list(1)
      })
      .mockRejectedValueOnce(new Error('unreachable'))
    vi.stubGlobal('fetch', net)
    await connect()
    const another = await start()
    await syncPage(enabled, profile, 'after')
    expect((await callback(another.searchParams.get('state') ?? '')).headers.get('Location')).toContain(
      'error',
    )
    expect((await sourceStatus(enabled, profile)).traktConnected).toBe(false)
    expect(await history()).toEqual([])
    expect(net).toHaveBeenCalledTimes(3)
  })

  it('cascades credentials, in-flight pages and previews on profile deletion', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(token(1)).mockResolvedValueOnce(list(1, 2)))
    await seed('trakt')
    await connect()
    expect(await syncPage(enabled, profile, 'after')).toBe(false)
    expect(await db.prepare('SELECT 1 FROM source_pages').first()).toBeTruthy()
    await db.prepare('DELETE FROM profiles WHERE id=?').bind(profile).run()
    for (const table of ['source_accounts', 'source_runs', 'source_pages', 'source_removals']) {
      expect(await db.prepare(`SELECT 1 FROM ${table}`).first()).toBeNull()
    }
  })
})
