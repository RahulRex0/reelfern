import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectNuvio, NuvioError, nuvioEnabled, PAGE_SIZE, resumeNuvio } from '../src/providers/nuvio'
import { loginNuvio } from '../src/shared/nuvio'

const enabled: Env = { ...env, FIXTURES: undefined, HISTORY_ENCRYPTION_KEY: 'cd'.repeat(32) }
const profile = {
  name: 'Personal',
  profile_index: 2,
  user_id: 'test-user',
  id: 'test-profile',
  pin_enabled: false,
  pin_locked_until: null,
}
const access = 'test-access'
const refresh = 'test-refresh'
const login = {
  access_token: access,
  refresh_token: refresh,
  user: { id: profile.user_id },
  expires_in: 3600,
}
const owner = 'reelfern-profile'
const expired = `test.${btoa(JSON.stringify({ exp: 1 }))}.signature`
const link = (accessToken = access) =>
  connectNuvio(enabled, owner, accessToken, refresh, profile.profile_index)
const resume = (sealed: string, save: (value: string) => Promise<void> = async () => {}) =>
  resumeNuvio(enabled, owner, sealed, save)
const snapshot = {
  user_id: profile.user_id,
  profile_id: profile.profile_index,
  content_type: 'movie',
  content_id: 'tt0000001',
  watched_at: 1700000000000,
  season: null,
  episode: null,
  title: 'Ignore provider titles',
}
const event = { ...snapshot, operation: 'upsert', event_id: 12 }
const host = 'https://api.nuvio.tv'
const rpc = `${host}/rest/v1/rpc/`
const tokens = `${host}/auth/v1/token?grant_type=`

function network(...queue: unknown[]) {
  const calls: { url: string; headers: Headers; body: Record<string, unknown>; options: RequestInit }[] = []
  const fetch = vi.fn(async (url: string, options: RequestInit) => {
    calls.push({
      url,
      headers: new Headers(options.headers),
      body: JSON.parse(String(options.body)),
      options,
    })
    const value = queue.shift()
    if (value instanceof Error) throw value
    if (value instanceof Response) return value
    return Response.json(value)
  })
  vi.stubGlobal('fetch', fetch)
  return calls
}
afterEach(() => vi.unstubAllGlobals())

describe('Nuvio private connection', () => {
  it('sends passwords only to the provider and returns only the session and safe profile labels', async () => {
    const calls = network(login, [
      profile,
      { ...profile, id: 'other', profile_index: 1, name: 'Second', pin_enabled: true },
    ])
    const result = await loginNuvio(' person@example.test ', 'password fixture')
    expect(result).toEqual({
      access,
      refresh,
      profiles: [
        { name: profile.name, index: 2, locked: false },
        { name: 'Second', index: 1, locked: true },
      ],
    })
    expect(calls.map((c) => c.url)).toEqual([`${tokens}password`, `${rpc}sync_pull_profiles`])
    expect(calls[0].body).toEqual({ email: 'person@example.test', password: 'password fixture' })
    expect(calls[0].headers.has('Authorization')).toBe(false)
    expect(calls[1].headers.get('Authorization')).toBe('Bearer test-access')
    expect(calls[1].body).toEqual({})
    for (const call of calls) {
      expect(call.options).toMatchObject({
        method: 'POST',
        redirect: 'manual',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      })
      expect(call.headers.get('apikey')).toMatch(/^sb_publishable_/)
      expect(call.options.signal).toBeInstanceOf(AbortSignal)
    }
  })
  it('requires server encryption, nonfixture mode, safe tokens and valid slots before network work', async () => {
    const calls = network()
    expect(nuvioEnabled(env)).toBe(false)
    expect(nuvioEnabled({ ...enabled, FIXTURES: 'local' })).toBe(false)
    expect(nuvioEnabled({ ...enabled, HISTORY_ENCRYPTION_KEY: 'bad' })).toBe(false)
    expect(nuvioEnabled(enabled)).toBe(true)
    await expect(connectNuvio(env, owner, access, refresh, 2)).rejects.toBeInstanceOf(NuvioError)
    await expect(resumeNuvio(env, owner, 'unused', async () => {})).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'nuvio:session:key_unavailable',
    })
    await expect(connectNuvio(enabled, owner, access, refresh, 7)).rejects.toBeInstanceOf(NuvioError)
    await expect(link('contains spaces')).rejects.toBeInstanceOf(NuvioError)
    expect(calls).toHaveLength(0)
  })
  it('encrypts opaque sessions separately for every owner and rejects tampering before any read', async () => {
    const calls = network([profile], [profile])
    const { sealed, name } = await link()
    expect(name).toBe(profile.name)
    expect(sealed).not.toContain(access)
    expect(sealed).not.toContain(refresh)
    expect((await link()).sealed).not.toEqual(sealed)
    await expect(resumeNuvio(enabled, 'someone else', sealed, async () => {})).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'nuvio:session:decrypt_failed',
    })
    await expect(resume(sealed.slice(0, -4))).rejects.toMatchObject({ reason: 'credentials' })
    await expect(resume('!invalid!')).rejects.toMatchObject({ diagnostic: 'nuvio:session:invalid_encoding' })
    expect(calls).toHaveLength(2)
  })
  it('requires a verified unlocked profile on every session, even if a slot is reused', async () => {
    const calls = network(
      [{ ...profile, pin_enabled: true }],
      [{ ...profile, pin_enabled: undefined }],
      [profile],
      [{ ...profile, pin_locked_until: '2999-01-01T00:00:00Z' }],
      [{ ...profile, id: 'reused-slot', pin_enabled: true }],
      [{ ...profile, user_id: 'reassigned-owner', pin_enabled: true }],
    )
    await expect(link()).rejects.toMatchObject({ reason: 'locked', diagnostic: 'nuvio:profile:pin_enabled' })
    await expect(link()).rejects.toMatchObject({ reason: 'locked', diagnostic: 'nuvio:profile:unknown_lock' })
    const { sealed } = await link()
    await expect(resume(sealed)).rejects.toMatchObject({
      reason: 'locked',
      diagnostic: 'nuvio:profile:temporary_lock',
    })
    await expect(resume(sealed)).rejects.toMatchObject({ diagnostic: 'nuvio:profiles:profile_mismatch' })
    await expect(resume(sealed)).rejects.toMatchObject({ diagnostic: 'nuvio:profiles:account_mismatch' })
    expect(calls.every((c) => c.url === `${rpc}sync_pull_profiles`)).toBe(true)
  })
  it('accepts new credentials only for the original unlocked account, profile and slot when reconnecting', async () => {
    const calls = network(
      [profile],
      [{ ...profile, name: 'Renamed' }],
      [{ ...profile, user_id: 'different-account' }],
      [{ ...profile, id: 'replacement' }],
      [{ ...profile, profile_index: 1 }],
      [{ ...profile, pin_enabled: true }],
      [profile],
    )
    const { sealed } = await link(expired)
    const reconnect = (index = 2, previous = sealed) =>
      connectNuvio(enabled, owner, 'new-access', 'new-refresh', index, previous)
    const updated = await reconnect()
    expect(updated.name).toBe('Renamed')
    expect(updated.sealed).not.toBe(sealed)
    for (const index of [2, 2, 1]) {
      await expect(reconnect(index)).rejects.toMatchObject({
        reason: 'differentProfile',
        message: 'Choose the same Nuvio account and profile. Your saved watches are unchanged.',
      })
    }
    await expect(reconnect()).rejects.toMatchObject({ reason: 'locked' })
    await expect(reconnect(2, '')).rejects.toMatchObject({ reason: 'credentials' })
    expect(calls.every((c) => c.url === `${rpc}sync_pull_profiles`)).toBe(true)
  })
  it('keeps unverified lock metadata closed and accepts an elapsed provider lock', async () => {
    const malformed = [false, 1, '', '0', '2020-02-30T11:00:00Z', '2020-01-01T11:00:00', 'not a date']
    network(
      ...malformed.map((pin_locked_until) => [{ ...profile, pin_locked_until }]),
      [{ ...profile, pin_enabled: 'false' }],
      [{ ...profile, pin_enabled: true, pin_locked_until: 'invalid' }],
      [{ ...profile, pin_enabled: true, pin_locked_until: '2999-01-01T00:00:00Z' }],
      [{ ...profile, pin_locked_until: '2020-02-29T05:44:12.555555+00:00' }],
    )
    for (let i = 0; i < malformed.length + 2; i++) {
      await expect(link()).rejects.toMatchObject({ diagnostic: 'nuvio:profile:unknown_lock' })
    }
    await expect(link()).rejects.toMatchObject({ diagnostic: 'nuvio:profile:temporary_lock' })
    await expect(link()).resolves.toMatchObject({ name: profile.name })
  })
  it('saves a rotated session before the next read and uses the new tokens on resume', async () => {
    const calls = network(
      [profile],
      { ...login, access_token: 'next-access', refresh_token: 'next-refresh' },
      [profile],
      0,
      [profile],
    )
    const { sealed } = await link(expired)
    let replacement = ''
    let callsAtSave = 0
    const session = await resume(sealed, async (next) => {
      replacement = next
      callsAtSave = calls.length
    })
    expect(callsAtSave).toBe(2)
    expect(calls[1].url).toBe(`${tokens}refresh_token`)
    expect(calls[1].body).toEqual({ refresh_token: refresh })
    expect(replacement).not.toContain('next-refresh')
    expect(await session.cursor()).toBe(0)
    await resume(replacement)
    expect(calls.slice(2).map((c) => c.headers.get('Authorization'))).toEqual(
      Array(3).fill('Bearer next-access'),
    )
  })
  it('stops after a lost refresh lease and rejects sessions refreshed for another account', async () => {
    const calls = network(
      [profile],
      new Response(null, { status: 401 }),
      login,
      new Response(null, { status: 401 }),
      { ...login, user: { id: 'other' } },
    )
    const { sealed } = await link()
    await expect(
      resume(sealed, async () => {
        throw new Error('lost lease')
      }),
    ).rejects.toThrow('lost lease')
    const save = vi.fn(async () => {})
    await expect(resume(sealed, save)).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'nuvio:refresh:account_mismatch',
    })
    expect(save).not.toHaveBeenCalled()
    expect(calls).toHaveLength(5)
  })
  it('retries a rejected profile read once and only reports the final failed check', async () => {
    const denied = (status = 401) => new Response(null, { status })
    const retry = (result: unknown) => [denied(), login, result]
    const calls = network(
      [profile],
      ...retry([profile]),
      ...retry([]),
      ...retry(denied()),
      ...retry(denied(403)),
    )
    const { sealed } = await link()
    const save = vi.fn(async () => {})
    await expect(resume(sealed, save)).resolves.toBeDefined()
    await expect(resume(sealed, save)).rejects.toMatchObject({ diagnostic: 'nuvio:profiles:missing' })
    await expect(resume(sealed, save)).rejects.toMatchObject({ diagnostic: 'nuvio:profiles:http_401' })
    await expect(resume(sealed, save)).rejects.toMatchObject({ diagnostic: 'nuvio:profiles:http_403' })
    expect(save).toHaveBeenCalledTimes(4)
    expect(calls).toHaveLength(13)
  })
  it('does not rotate a valid token for a missing slot and still renews on expiry or HTTP 403', async () => {
    const calls = network(
      [profile],
      [],
      new Response(null, { status: 403 }),
      login,
      [profile],
      [profile],
      login,
      [],
    )
    const { sealed } = await link()
    const save = vi.fn(async () => {})
    await expect(resume(sealed, save)).rejects.toMatchObject({ diagnostic: 'nuvio:profiles:missing' })
    expect(save).not.toHaveBeenCalled()
    expect(calls).toHaveLength(2)
    await expect(resume(sealed, save)).resolves.toBeDefined()
    expect(save).toHaveBeenCalledTimes(1)
    await expect(resume((await link(expired)).sealed, save)).rejects.toMatchObject({
      diagnostic: 'nuvio:profiles:missing',
    })
    expect(save).toHaveBeenCalledTimes(2)
    expect(calls.filter((c) => c.url === `${tokens}refresh_token`)).toHaveLength(2)
  })
  it.each([
    ['error_code', 'refresh_token_not_found'],
    ['error_code', 'refresh_token_already_used'],
    ['code', 'session_expired'],
    ['code', 'session_not_found'],
    ['code', 'user_not_found'],
    ['code', 'user_banned'],
    ['code', 'invalid_credentials'],
    ['code', 'conflict'],
  ])('recognizes refresh %s=%s without exposing provider text', async (field, code) => {
    network([profile], Response.json({ [field]: code, message: 'private provider detail' }, { status: 400 }))
    const { sealed } = await link(expired)
    await expect(resume(sealed)).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: `nuvio:refresh:${code}`,
      message: expect.not.stringContaining('private'),
    })
  })
  it('accepts only known refresh codes in the auth error header', async () => {
    const header = (code: string) =>
      new Response('private', { status: 400, headers: { 'x-sb-error-code': code } })
    network([profile], header('validation_failed'), header('claim_lost'))
    const { sealed } = await link(expired)
    await expect(resume(sealed)).rejects.toMatchObject({ diagnostic: 'nuvio:refresh:validation_failed' })
    await expect(resume(sealed)).rejects.toMatchObject({ diagnostic: 'nuvio:refresh:http_400' })
  })
  it('falls back to the refresh HTTP status for unsafe, unknown or unreadable codes', async () => {
    const bad = (code: unknown) => Response.json({ code }, { status: 400 })
    const errors = [
      bad('private-provider-code'),
      bad('account_mismatch'),
      bad(['session_expired']),
      bad('__proto__'),
      new Response('session_expired', { status: 401 }),
      new Response(null, { status: 403 }),
      Response.json({ error_code: 'session_expired', msg: 'x'.repeat(65537) }, { status: 422 }),
    ]
    network([profile], ...errors, new Response(null, { status: 302 }))
    const { sealed } = await link(expired)
    for (const { status } of errors) {
      await expect(resume(sealed)).rejects.toMatchObject({
        reason: 'credentials',
        diagnostic: `nuvio:refresh:http_${status}`,
      })
    }
    await expect(resume(sealed)).rejects.toMatchObject({ diagnostic: 'nuvio:refresh:redirect' })
  })
  it('distinguishes unusable refreshed tokens from temporary provider errors', async () => {
    const busy = [429, 503].map((status) =>
      Response.json({ code: 'session_expired' }, { status, headers: { 'Retry-After': '60' } }),
    )
    network([profile], { ...login, access_token: '' }, { ...login, refresh_token: null }, ...busy)
    const { sealed } = await link(expired)
    const save = vi.fn(async () => {})
    for (const token of ['access', 'refresh']) {
      await expect(resume(sealed, save)).rejects.toMatchObject({
        reason: 'credentials',
        diagnostic: `nuvio:refresh:invalid_${token}_token`,
      })
    }
    for (const _ of busy) {
      await expect(resume(sealed, save)).rejects.toMatchObject({ reason: 'temporary', retryAfter: 60000 })
    }
    expect(save).not.toHaveBeenCalled()
  })
  it('honors provider retry delays and removes private failure details from errors', async () => {
    network(
      new Response('sensitive data', { status: 429, headers: { 'Retry-After': '90' } }),
      new Response('sensitive data', { status: 400 }),
      new Error('sensitive data'),
      new Response('x'.repeat(65537)),
      new Response('malformed'),
    )
    await expect(link()).rejects.toMatchObject({ reason: 'temporary', retryAfter: 90000 })
    await expect(loginNuvio('person@example.test', 'sample')).rejects.toMatchObject({
      reason: 'credentials',
      message: expect.not.stringContaining('sensitive data'),
    })
    await expect(link()).rejects.toMatchObject({
      reason: 'temporary',
      message: expect.not.stringContaining('sensitive data'),
    })
    await expect(link()).rejects.toMatchObject({ reason: 'incomplete' })
    await expect(link()).rejects.toMatchObject({ reason: 'incomplete' })
  })
})
describe('Nuvio watch-history reads', () => {
  it('retains opaque movie keys across snapshots and deletions without exposing unfamiliar IDs', async () => {
    const raw = 'catalog:private series/映画 #2'
    const other = { ...profile, id: 'different-profile' }
    network(
      [profile],
      [profile],
      [raw, 'tmdb:00042', 'tt0000001', 'trakt:22', '7', 'x'.repeat(129)].map((content_id) => ({
        ...snapshot,
        content_id,
      })),
      [{ ...event, content_id: raw, operation: 'delete', watched_at: null }],
      [other],
      [other],
      [{ ...snapshot, content_id: raw }],
    )
    const session = await resume((await link()).sealed)
    const rows = await session.snapshot(4)
    const key = rows[0].contentId
    expect(key).toMatch(/^~[0-9a-f]{64}$/)
    expect(rows.slice(1, 5).map((r) => r.contentId)).toEqual(['tmdb:42', 'tt0000001', 'trakt:22', '7'])
    expect(rows[5].contentId).toMatch(/^~[0-9a-f]{64}$/)
    expect(rows[5].contentId).not.toBe(key)
    expect(JSON.stringify(rows)).not.toContain('private')
    expect(await session.delta(11)).toEqual([{ ...rows[0], eventId: 12, watchedAt: 0, deleted: true }])
    const another = await resume((await link()).sealed)
    expect((await another.snapshot(4))[0].contentId).not.toBe(key)
  })
  it('counts series rows for paging even without movie metadata and still guards identity and cursor order', async () => {
    const episode = { ...snapshot, content_type: 'series', content_id: null, watched_at: null }
    const change = { ...episode, event_id: 14, operation: 'delete' }
    const full = (prefix: string) =>
      Array.from({ length: PAGE_SIZE }, (_, i) => ({ ...episode, id: prefix + i }))
    network(
      [profile],
      [profile],
      full('private-a'),
      full('private-b'),
      [episode, snapshot],
      [event, change],
      [{ ...episode, profile_id: 1 }],
      [change, change],
    )
    const session = await resume((await link()).sealed)
    const first = await session.snapshot(3)
    expect(first).toHaveLength(PAGE_SIZE)
    expect(first.every((e) => !e.movie)).toBe(true)
    expect(JSON.stringify(first)).not.toContain('private')
    expect(await session.snapshot(4)).not.toEqual(first)
    expect((await session.snapshot(5)).map((e) => e.movie)).toEqual([false, true])
    expect((await session.delta(11))[1]).toMatchObject({ eventId: 14, movie: false, deleted: true })
    await expect(session.snapshot(4)).rejects.toMatchObject({ diagnostic: 'nuvio:snapshot:profile_mismatch' })
    await expect(session.delta(11)).rejects.toMatchObject({ diagnostic: 'nuvio:delta:invalid_event_id' })
  })
  it('rejects the entire page for unusable movie data with only a fixed stage and reason', async () => {
    const badIds = [null, undefined, ' ', 42, false, [], {}]
    network(
      [profile],
      [profile],
      ...badIds.map((content_id) => [snapshot, { ...snapshot, content_id }]),
      [{ ...snapshot, watched_at: null }],
      [{ ...event, watched_at: Number.MAX_SAFE_INTEGER }],
      [{ ...event, content_type: null }],
      [{ ...event, operation: 'private' }],
      new Response('private'),
      new Response('private', { status: 400 }),
    )
    const session = await resume((await link()).sealed)
    for (const value of badIds) {
      await expect(session.snapshot(4)).rejects.toMatchObject({
        diagnostic:
          value == null || value === ' ' ? 'nuvio:snapshot:missing_id' : 'nuvio:snapshot:invalid_id',
        reason: 'incomplete',
        message: expect.not.stringContaining('private'),
      })
    }
    await expect(session.snapshot(4)).rejects.toMatchObject({
      diagnostic: 'nuvio:snapshot:invalid_watched_at',
    })
    for (const code of [
      'invalid_watched_at',
      'invalid_row',
      'invalid_operation',
      'invalid_response',
      'unexpected_status',
    ])
      await expect(session.delta(11)).rejects.toMatchObject({ diagnostic: `nuvio:delta:${code}` })
  })
  it.each([401, 403])('identifies which history read returned HTTP %i', async (status) => {
    const denied = () => new Response('private detail', { status })
    network([profile], [profile], denied(), denied(), denied())
    const session = await resume((await link()).sealed)
    for (const method of ['cursor', 'snapshot', 'delta'] as const) {
      await expect(session[method](1)).rejects.toMatchObject({
        reason: 'credentials',
        diagnostic: `nuvio:${method}:http_${status}`,
      })
    }
  })
  it('requests the exact cursor, snapshot and delta for the same profile, retaining non-movie events for paging', async () => {
    const calls = network(
      [profile],
      [profile],
      11,
      [
        snapshot,
        { ...snapshot, content_id: 'tmdb:42' },
        { ...snapshot, content_type: 'series', season: 1, episode: 2 },
        { ...snapshot, content_id: 'trakt:22' },
      ],
      [
        event,
        { ...event, event_id: 14, operation: 'delete', watched_at: null, content_id: 'imdb:tt0000001' },
      ],
    )
    const session = await resume((await link()).sealed)
    expect(await session.cursor()).toBe(11)
    const rows = await session.snapshot(3)
    expect(rows.map((r) => r.contentId)).toEqual(['tt0000001', 'tmdb:42', 'tt0000001', 'trakt:22'])
    expect(rows.map((r) => r.movie)).toEqual([true, true, false, true])
    expect(rows[0]).toEqual({
      movie: true,
      contentId: 'tt0000001',
      watchedAt: snapshot.watched_at,
      deleted: false,
    })
    expect(await session.delta(11)).toEqual([
      { ...rows[0], eventId: 12 },
      { ...rows[0], eventId: 14, deleted: true, watchedAt: 0 },
    ])
    expect(calls.slice(2).map(({ url, body }) => [url, body])).toEqual([
      [`${rpc}sync_get_watched_items_delta_cursor`, { p_profile_id: 2 }],
      [`${rpc}sync_pull_watched_items`, { p_profile_id: 2, p_page: 3, p_page_size: 100 }],
      [`${rpc}sync_pull_watched_items_delta`, { p_profile_id: 2, p_since_event_id: 11, p_limit: 100 }],
    ])
  })
  it('refuses cross-profile records, invalid identifiers, oversized pages and non-increasing event IDs', async () => {
    network(
      [profile],
      [profile],
      -1,
      [{ ...snapshot, user_id: 'other' }],
      [{ ...snapshot, profile_id: 3 }],
      [{ ...event, user_id: 'other' }],
      [{ ...event, profile_id: 3 }],
      [{ ...snapshot, content_id: {} }],
      Array(PAGE_SIZE + 1).fill(snapshot),
      [event, event],
      [event],
      [{ ...event, operation: 'other' }],
    )
    const session = await resume((await link()).sealed)
    await expect(session.cursor()).rejects.toMatchObject({ reason: 'incomplete' })
    await expect(session.snapshot(0)).rejects.toMatchObject({ reason: 'incomplete' })
    await expect(session.delta(-1)).rejects.toMatchObject({ reason: 'incomplete' })
    for (const method of ['snapshot', 'delta'] as const) {
      for (const field of ['account', 'profile']) {
        await expect(session[method](1)).rejects.toMatchObject({
          reason: 'credentials',
          diagnostic: `nuvio:${method}:${field}_mismatch`,
        })
      }
    }
    await expect(session.snapshot(1)).rejects.toMatchObject({ reason: 'incomplete' })
    await expect(session.snapshot(1)).rejects.toMatchObject({ reason: 'incomplete' })
    await expect(session.delta(11)).rejects.toMatchObject({ reason: 'incomplete' })
    await expect(session.delta(12)).rejects.toMatchObject({ reason: 'incomplete' })
    await expect(session.delta(11)).rejects.toMatchObject({ reason: 'incomplete' })
  })
})

it('treats URI-shaped and long Nuvio IDs as opaque references and never follows or saves a link', async () => {
  const ids = [
    'https://other.example/private?key=an-example',
    `stream://${'x'.repeat(4096)}`,
    'private\ntext',
  ]
  const calls = network(
    [profile],
    [profile],
    ids.map((content_id) => ({ ...snapshot, content_id })),
    ids.map((content_id, i) => ({ ...event, event_id: 12 + i, content_id, operation: 'delete' })),
  )
  const session = await resume((await link()).sealed)
  const added = await session.snapshot(4)
  const removed = await session.delta(11)
  const keys = added.map((row) => row.contentId)
  expect(new Set(keys).size).toBe(3)
  expect(keys.every((key) => /^~[0-9a-f]{64}$/.test(key))).toBe(true)
  expect(removed.map((row) => row.contentId)).toEqual(keys)
  expect(removed.every((row) => row.deleted)).toBe(true)
  expect(calls).toHaveLength(4)
  expect(JSON.stringify([calls, added, removed])).not.toMatch(/other\.example|an-example|stream:\/\/|private/)
})
