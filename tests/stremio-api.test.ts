import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resumeNuvio } from '../src/providers/nuvio'
import { connectStremio, resumeStremio, STREMIO_PAGE_SIZE, stremioEnabled } from '../src/providers/stremio'
import { historyStatus, stremioDiagnosticMessage } from '../src/server/history'
import { loginStremio, selectStremio, startStremioLink } from '../src/shared/stremio'
import diagnostics from '../src/shared/stremio-diagnostics.json'

const enabled: Env = { ...env, FIXTURES: undefined, HISTORY_ENCRYPTION_KEY: 'cd'.repeat(32) }
const authKey = 'fake-access'
const user = { _id: 'owner' }
const owner = 'local-profile'
const primary = { authKey, user }
const profiles = {
  ...user,
  premiumPrefs: {
    userProfiles: {
      owner: { name: 'Primary' },
      second: { name: 'Cinema', hasPin: true },
      third: { name: 'Family', locked: true },
    },
  },
}
const secondary = { _id: 'second', parent_id: user._id }
const item = {
  _id: 'tt0000001',
  type: 'movie',
  _mtime: '2026-07-20T12:00:00Z',
  state: { timesWatched: 1, lastWatched: '2026-07-19T09:00:00Z' },
}
const origin = 'https://api.strem.io/api/'
const link = () => connectStremio(enabled, owner, authKey, user._id)
const connected = async () => resumeStremio(enabled, owner, (await link()).sealed)

function mock(...queue: unknown[]) {
  const requests: { url: string; body: Record<string, unknown>; options: RequestInit }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, options: RequestInit) => {
      requests.push({ url, body: options.body ? JSON.parse(String(options.body)) : {}, options })
      const response = queue.shift()
      if (response instanceof Error) throw response
      if (response instanceof Response) return response
      return Response.json({ result: response })
    }),
  )
  return requests
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Stremio account and profile selection', () => {
  it('signs into a free account directly and returns only session and profile labels', async () => {
    const requests = mock({
      authKey,
      user: { ...user, email: 'hidden@example.invalid', trakt: { access_token: 'unrelated' } },
    })
    const login = await loginStremio(' viewer@example.invalid ', 'password fixture')
    expect(login).toEqual({
      authKey,
      primary: 'owner',
      profiles: [{ id: 'owner', name: 'Main profile', hasPin: false, locked: false }],
    })
    expect(await selectStremio(login, 'owner')).toBe(authKey)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      url: `${origin}login`,
      body: { email: 'viewer@example.invalid', password: 'password fixture', facebook: false },
      options: { method: 'POST', credentials: 'omit', redirect: 'manual', referrerPolicy: 'no-referrer' },
    })
    expect(requests[0].options.signal).toBeInstanceOf(AbortSignal)
  })
  it('sends a PIN only to the profile authenticator and refuses missing, locked and mismatched profiles', async () => {
    const requests = mock({ authKey, user: profiles }, { authKey: 'second-key', user: secondary }, primary)
    const login = await loginStremio('test@example.invalid', 'password fixture')
    await expect(selectStremio(login, 'third')).rejects.toMatchObject({ reason: 'locked' })
    await expect(selectStremio(login, 'second')).rejects.toMatchObject({ reason: 'locked' })
    await expect(selectStremio(login, 'unknown')).rejects.toMatchObject({ reason: 'locked' })
    expect(requests).toHaveLength(1)
    expect(await selectStremio(login, 'second', '0123')).toBe('second-key')
    expect(requests[1].url).toBe(`${origin}premiumPrefs/authenticateProfile`)
    expect(requests[1].body).toEqual({ authKey, profileId: 'second', pin: '0123' })
    await expect(selectStremio(login, 'second', '0123')).rejects.toMatchObject({ reason: 'credentials' })
  })
  it('never requests a session when the key is missing, fixtures are active, or input is invalid', async () => {
    const requests = mock()
    expect(stremioEnabled({ ...enabled, FIXTURES: 'local' })).toBe(false)
    expect(stremioEnabled({ ...enabled, HISTORY_ENCRYPTION_KEY: 'bad' })).toBe(false)
    expect(stremioEnabled(enabled)).toBe(true)
    await expect(connectStremio(env, owner, authKey, 'owner')).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:session:disabled',
    })
    await expect(connectStremio(enabled, owner, '', 'owner')).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:session:invalid_key',
    })
    await expect(connectStremio(enabled, owner, authKey, 'https://example.invalid')).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:session:invalid_profile_id',
    })
    expect(requests).toHaveLength(0)
  })
  it('confirms the selected identity with the provider and binds an encrypted session to one owner and provider', async () => {
    const requests = mock(
      user,
      user,
      user,
      secondary,
      { ...user, parent_id: 'other' },
      { ...user, premiumPrefs: { userProfiles: { owner: { locked: true } } } },
    )
    await expect(connectStremio(enabled, owner, authKey, 'second')).rejects.toMatchObject({
      reason: 'credentials',
    })
    const { name, sealed } = await link()
    expect(name).toBe('Main profile')
    expect(sealed).not.toContain(authKey)
    expect((await link()).sealed).not.toBe(sealed)
    await expect(resumeStremio(enabled, 'other', sealed)).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:session:decrypt_failed',
    })
    await expect(resumeNuvio(enabled, owner, sealed, async () => {})).rejects.toMatchObject({
      reason: 'credentials',
    })
    expect(requests).toHaveLength(3)
    await expect(resumeStremio(enabled, owner, sealed)).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:user:profile_mismatch',
    })
    await expect(resumeStremio(enabled, owner, sealed)).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:user:parent_mismatch',
    })
    await expect(resumeStremio(enabled, owner, sealed)).rejects.toMatchObject({
      reason: 'locked',
      diagnostic: 'stremio:user:locked',
    })
    expect(requests.every((r) => r.url === `${origin}getUser`)).toBe(true)
    expect(requests[0].body).toEqual({ type: 'GetUser', authKey })
  })
  it('redacts provider bodies and network exceptions and respects retry delays', async () => {
    mock(
      Response.json({ error: { message: 'private detail', code: 1 } }),
      new Error('private detail'),
      new Response('private detail', { status: 429, headers: { 'Retry-After': '150' } }),
      new Response('x'.repeat(256 * 1024 + 1)),
    )
    await expect(loginStremio('person@example.invalid', 'password fixture')).rejects.toMatchObject({
      reason: 'credentials',
      message: expect.not.stringContaining('private detail'),
    })
    await expect(link()).rejects.toMatchObject({
      reason: 'temporary',
      diagnostic: 'stremio:user:transport',
      message: expect.not.stringContaining('private detail'),
    })
    await expect(link()).rejects.toMatchObject({
      reason: 'temporary',
      retryAfter: 150000,
      diagnostic: 'stremio:user:http_429',
    })
    await expect(link()).rejects.toMatchObject({ reason: 'incomplete' })
  })
})
describe('Stremio diagnostics', () => {
  it('keeps the allowlist within the stored code and description limits', () => {
    for (const [key, description] of Object.entries(diagnostics)) {
      expect(key).toMatch(/^stremio:(session|user|meta|get|queue|link):[a-z0-9_]+$/)
      expect(key.length).toBeLessThanOrEqual(48)
      expect(description.length).toBeLessThanOrEqual(140)
      expect(description).toMatch(/^[^\n]+\.$/)
      expect(stremioDiagnosticMessage(key)).toBe(description)
    }
  })
  it('allows only exact HTTP statuses and known request stages beyond the static dictionary', () => {
    for (const stage of ['user', 'meta', 'get', 'link']) {
      for (const status of [100, 199, 201, 302, 418, 520, 521, 522, 523, 524, 525, 526, 530, 599]) {
        expect(stremioDiagnosticMessage(`stremio:${stage}:http_${status}`)).toContain(`HTTP ${status}.`)
      }
    }
    const invalid = ['099', '200', '600', '0524', '5.24', '5e2', '５２４', '524\n', '524 private', '524:foo']
    for (const status of invalid) expect(stremioDiagnosticMessage(`stremio:user:http_${status}`)).toBeNull()
    const unknown = ['stremio:queue:http_520', 'stremio:user:api_524', 'toString', ['stremio:user:http_520']]
    for (const code of unknown) expect(stremioDiagnosticMessage(code)).toBeNull()
  })
  it('preserves unusual HTTP statuses without changing retry and sign-in behavior', async () => {
    mock(
      new Response(null, { status: 302 }),
      new Response(null, { status: 599, headers: { 'Retry-After': '7200' } }),
      user,
      user,
      new Response(null, { status: 204 }),
    )
    await expect(startStremioLink()).rejects.toMatchObject({
      reason: 'temporary',
      diagnostic: 'stremio:link:http_302',
    })
    await expect(link()).rejects.toMatchObject({
      reason: 'temporary',
      diagnostic: 'stremio:user:http_599',
      retryAfter: 7200000,
    })
    await expect((await connected()).meta()).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:meta:http_204',
    })
  })
  it('distinguishes transport, timeout, response format, profile and API failures without retaining payloads', async () => {
    const detail = 'private@example.invalid'
    const cases = [
      [Object.assign(new Error(detail), { name: 'TimeoutError' }), 'timeout', 'temporary'],
      [new Response(null), 'missing_body', 'incomplete'],
      [new Response(detail), 'invalid_json', 'incomplete'],
      [Response.json([detail]), 'invalid_envelope', 'incomplete'],
      [Response.json({ error: detail }), 'invalid_error', 'incomplete'],
      [Response.json({ error: { code: 503, message: detail } }), 'api_503', 'temporary'],
      [Response.json({ error: { code: detail, message: detail } }), 'api_error', 'temporary'],
      [Response.json({ other: detail }), 'missing_result', 'incomplete'],
      [[], 'invalid_user', 'incomplete'],
      [{}, 'missing_id', 'credentials'],
      [{ _id: detail }, 'invalid_id', 'credentials'],
      [{ ...user, parent_id: detail }, 'invalid_parent_id', 'credentials'],
      [{ ...user, premiumPrefs: detail }, 'invalid_preferences', 'incomplete'],
      [{ ...user, premiumPrefs: { userProfiles: [] } }, 'invalid_profiles', 'incomplete'],
      [{ ...user, premiumPrefs: { userProfiles: { [detail]: {} } } }, 'invalid_profile_id', 'incomplete'],
      [{ ...user, premiumPrefs: { userProfiles: { owner: detail } } }, 'invalid_profile', 'incomplete'],
    ] as const
    mock(...cases.map(([response]) => response))
    for (const [, check, reason] of cases) {
      await expect(link()).rejects.toMatchObject({
        reason,
        diagnostic: `stremio:user:${check}`,
        message: expect.not.stringContaining(detail),
      })
    }
  })
  it('labels failures by request stage and keeps HTTP and API codes separate', async () => {
    mock(
      user,
      user,
      new Response(null, { status: 403 }),
      new Response(null, { status: 504 }),
      new Response(null, { status: 418 }),
      Response.json({ error: { code: 429 } }),
      Response.json({ error: { code: 1234567 } }),
    )
    const session = await connected()
    await expect(session.meta()).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:meta:http_403',
    })
    await expect(session.get([item._id])).rejects.toMatchObject({
      reason: 'temporary',
      diagnostic: 'stremio:get:http_504',
    })
    await expect(session.get([item._id])).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:get:http_418',
    })
    await expect(session.meta()).rejects.toMatchObject({
      reason: 'temporary',
      diagnostic: 'stremio:meta:api_429',
    })
    await expect(session.get([item._id])).rejects.toMatchObject({
      reason: 'incomplete',
      diagnostic: 'stremio:get:api_error',
    })
  })
})
describe('Stremio read-only library sync', () => {
  it('reads a compact index and requests a bounded subset of supported IDs without writing to Stremio', async () => {
    const ids = ['tt0000001', 'tt0000002', 'tmdb:73', 'tt0000004']
    const modified = Date.parse(item._mtime)
    const requests = mock(
      user,
      user,
      [...ids.map((id) => [id, modified]), ['other:23', modified]],
      [
        { ...item, removed: true, temp: true },
        {
          ...item,
          _id: ids[1],
          state: { timesWatched: 0, timeOffset: 750, flaggedWatched: 1, lastWatched: item.state.lastWatched },
        },
        { ...item, _id: ids[2], state: { timesWatched: 4 } },
        { ...item, _id: ids[3], type: 'series' },
      ],
    )
    const session = await connected()
    expect(await session.meta()).toEqual(ids.map((id) => ({ id, modified })))
    expect(await session.get(ids)).toEqual([
      { id: ids[0], modified, movie: true, watched: true, watchedAt: Date.parse(item.state.lastWatched) },
      { id: ids[1], modified, movie: true, watched: false, watchedAt: 0 },
      { id: ids[2], modified, movie: true, watched: true, watchedAt: modified },
      { id: ids[3], modified, movie: false, watched: false, watchedAt: 0 },
    ])
    expect(requests.map((r) => r.url)).toEqual(
      ['getUser', 'getUser', 'datastoreMeta', 'datastoreGet'].map((m) => origin + m),
    )
    expect(requests[2].body).toEqual({ authKey, collection: 'libraryItem' })
    expect(requests[3].body).toEqual({ authKey, collection: 'libraryItem', ids, all: false })
  })
  it('keeps one entry per supported ID with the newest modification time in first-seen order', async () => {
    const newest = Date.parse(item._mtime)
    const rows = [
      [item._id, 0],
      ['tmdb:73', newest],
      [item._id, item._mtime],
      ['tt0000002', 0],
      ['tmdb:73', newest - 1],
      ['tt0000002', 0],
      [item._id, newest - 1],
    ]
    mock(user, user, rows, rows.slice().reverse())
    const session = await connected()
    const first = { id: item._id, modified: newest }
    const second = { id: 'tmdb:73', modified: newest }
    const third = { id: 'tt0000002', modified: 0 }
    expect(await session.meta()).toEqual([first, second, third])
    expect(await session.meta()).toEqual([first, third, second])
  })
  it('identifies each failing library index check', async () => {
    const cases = [
      [{}, 'invalid_list'],
      [Array(10001).fill([]), 'too_many_rows'],
      [[{}], 'invalid_pair'],
      [[[item._id]], 'invalid_pair_length'],
      [[[null, 1]], 'missing_id'],
      [[[0, 1]], 'invalid_id'],
      [[[item._id, null]], 'missing_mtime'],
      [[[item._id, -1]], 'invalid_mtime'],
      [
        [
          [item._id, 1],
          [item._id, 'not a time'],
        ],
        'invalid_mtime',
      ],
    ] as const
    mock(user, user, ...cases.map(([response]) => response))
    const session = await connected()
    for (const [, check] of cases)
      await expect(session.meta()).rejects.toMatchObject({
        reason: 'incomplete',
        diagnostic: `stremio:meta:${check}`,
      })
  })
  it('collapses extra library records only when all requested IDs have an unambiguous latest state', async () => {
    const modified = Date.parse(item._mtime)
    const older = { ...item, _mtime: modified - 1 }
    const cleared = { ...item, _mtime: modified, state: { timesWatched: 0 } }
    const other = { ...item, _id: 'tmdb:73' }
    const ids = [item._id, other._id]
    const response = [older, other, cleared, other]
    mock(
      user,
      user,
      response,
      response.slice().reverse(),
      [item, cleared, { ...item, _mtime: modified + 1 }],
      [item, other, { ...item, _id: 'tmdb:99' }],
    )
    const session = await connected()
    const expected = [
      { id: item._id, modified, movie: true, watched: false, watchedAt: 0 },
      { id: other._id, modified, movie: true, watched: true, watchedAt: Date.parse(item.state.lastWatched) },
    ]
    expect(await session.get(ids)).toEqual(expected)
    expect(await session.get(ids)).toEqual(expected)
    expect(await session.get([item._id])).toMatchObject([{ modified: modified + 1, watched: true }])
    await expect(session.get(ids)).rejects.toMatchObject({ diagnostic: 'stremio:get:unexpected_id' })
  })
  it('uses the latest explicit watch time when tied revisions agree on completion, in either order', async () => {
    const watchedAt = Date.parse(item.state.lastWatched)
    const earlier = { ...item, state: { timesWatched: 2, lastWatched: watchedAt - 1000 } }
    const missing = { ...item, state: { timesWatched: 1 } }
    const rows = [missing, earlier, item]
    const requests = mock(user, user, rows, rows.slice().reverse(), [missing, earlier])
    const session = await connected()
    for (const at of [watchedAt, watchedAt, watchedAt - 1000]) {
      expect(await session.get([item._id])).toEqual([
        { id: item._id, modified: Date.parse(item._mtime), movie: true, watched: true, watchedAt: at },
      ])
    }
    expect(requests).toHaveLength(5)
  })
  it('rechecks only omitted and conflicting IDs once and accepts a strictly newer unwatch', async () => {
    const cleared = { ...item, state: { timesWatched: 0 } }
    const other = { ...item, _id: 'tt0000002' }
    const missing = { ...item, _id: 'tmdb:73' }
    const ids = [other._id, item._id, missing._id]
    const modified = Date.parse(item._mtime) + 1
    const requests = mock(user, user, [item, other, cleared], [missing, { ...cleared, _mtime: modified }])
    const session = await connected()
    expect(await session.get(ids)).toMatchObject([
      { id: other._id, watched: true },
      { id: item._id, watched: false, modified, watchedAt: 0 },
      { id: missing._id, watched: true },
    ])
    expect(requests.slice(2).map((r) => r.body)).toEqual([
      { authKey, collection: 'libraryItem', ids, all: false },
      { authKey, collection: 'libraryItem', ids: [item._id, missing._id], all: false },
    ])
  })
  it('preserves the page when an equal-time conflict lacks a newer definitive revision', async () => {
    const cleared = { ...item, state: { timesWatched: 0 } }
    const series = { ...item, type: 'series' }
    const older = { ...item, _mtime: Date.parse(item._mtime) - 1 }
    const requests = mock(
      user,
      user,
      [item, cleared],
      [item],
      [cleared, item],
      [older],
      [series, item],
      [item, series],
    )
    const session = await connected()
    for (let n = 0; n < 3; n++) {
      await expect(session.get([item._id])).rejects.toMatchObject({
        reason: 'incomplete',
        diagnostic: 'stremio:get:conflicting_state',
      })
    }
    expect(requests).toHaveLength(8)
  })
  it('requires complete ID coverage on the recovery read and propagates provider rate limits', async () => {
    const ids = [item._id, 'tt0000002', 'tmdb:73']
    const repeated = [item, item, item]
    const other = { ...item, _id: ids[1] }
    const requests = mock(
      user,
      user,
      repeated,
      [other, other],
      repeated,
      [item, other],
      repeated,
      new Response(null, { status: 429, headers: { 'Retry-After': '150' } }),
    )
    const session = await connected()
    await expect(session.get(ids)).rejects.toMatchObject({ diagnostic: 'stremio:get:duplicate_id' })
    await expect(session.get(ids)).rejects.toMatchObject({ diagnostic: 'stremio:get:unexpected_id' })
    await expect(session.get(ids)).rejects.toMatchObject({
      diagnostic: 'stremio:get:http_429',
      retryAfter: 150000,
    })
    expect(requests).toHaveLength(8)
  })
  it('distinguishes incomplete pages, duplicate or unexpected IDs, missing fields and invalid watched data', async () => {
    const cases = [
      [{}, 'invalid_list'],
      [[], 'count_mismatch'],
      [[null], 'invalid_item'],
      [[{}], 'missing_id'],
      [[{ _id: 0 }], 'invalid_id'],
      [[{ ...item, _id: 'tt0000002' }], 'unexpected_id'],
      [[{ ...item, type: null }], 'missing_type'],
      [[{ ...item, type: '' }], 'invalid_type'],
      [[{ ...item, _mtime: undefined }], 'missing_mtime'],
      [[{ ...item, _mtime: -1 }], 'invalid_mtime'],
      [[{ ...item, state: null }], 'missing_state'],
      [[{ ...item, state: [] }], 'invalid_state'],
      [[{ ...item, state: { timeOffset: 123 } }], 'missing_watched_count'],
      [[{ ...item, state: { timesWatched: -1 } }], 'invalid_watched_count'],
      [[{ ...item, state: { timesWatched: 1, lastWatched: 'wrong' } }], 'invalid_last_watched'],
    ] as const
    mock(user, user, ...cases.map(([response]) => response), [item, item], [])
    const session = await connected()
    for (const [, check] of cases)
      await expect(session.get([item._id])).rejects.toMatchObject({
        reason: 'incomplete',
        diagnostic: `stremio:get:${check}`,
      })
    await expect(session.get([item._id, 'tt0000002'])).rejects.toMatchObject({
      reason: 'incomplete',
      diagnostic: 'stremio:get:count_mismatch',
    })
  })
  it('prevents unbounded fetches and unsupported identifiers before contacting the provider', async () => {
    const requests = mock(user, user)
    const session = await connected()
    for (const [ids, check] of [
      [[], 'empty_request'],
      [['arbitrary'], 'unsupported_request_id'],
      [[item._id, item._id], 'duplicate_request_id'],
      [Array.from({ length: STREMIO_PAGE_SIZE + 1 }, (_, i) => `tmdb:${i + 1}`), 'request_too_large'],
    ] as const)
      await expect(session.get([...ids])).rejects.toMatchObject({
        reason: 'incomplete',
        diagnostic: `stremio:get:${check}`,
      })
    expect(requests).toHaveLength(2)
  })
})

describe('Stremio Link for Facebook and other provider sign-ins', () => {
  const host = 'https://link.stremio.com'
  const created = { code: 'A3b9', link: `${host}/A3b9` }
  it('creates a private pairing and only checks an approved key with Stremio', async () => {
    const requests = mock(
      created,
      Response.json({ error: { code: 101, message: 'private error' } }),
      { authKey },
      { ...profiles, email: 'viewer@example.invalid' },
    )
    const link = await startStremioLink()
    expect(link.href).toBe(created.link)
    expect(requests).toHaveLength(1)
    expect(await link.check()).toBeNull()
    const login = await link.check()
    expect(login).toMatchObject({ authKey, primary: 'owner', accountHint: 'v•••@example.invalid' })
    expect(JSON.stringify(login)).not.toContain('viewer@')
    expect(login?.profiles.map((p) => p.id)).toEqual(['owner', 'second', 'third'])
    await expect(link.check()).rejects.toMatchObject({ reason: 'expired' })
    expect(requests.map((r) => r.url)).toEqual([
      `${host}/api/v2/create?type=Create`,
      `${host}/api/v2/read?type=Read&code=A3b9`,
      `${host}/api/v2/read?type=Read&code=A3b9`,
      `${origin}getUser`,
    ])
    for (const r of requests.slice(0, 3)) {
      expect(r.options).toMatchObject({
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      })
      expect(r.options.body).toBeUndefined()
    }
    expect(requests[3].body).toEqual({ authKey })
  })
  it('rejects redirects, untrusted sign-in links and malformed replies before exchanging any key', async () => {
    const requests = mock(
      { ...created, link: 'https://example.invalid/A3b9' },
      { ...created, link: `${host}/A3b9?code=abcd` },
      { code: '../x', link: `${host}/../x` },
      new Response(null, { status: 302 }),
      created,
      { authKey: 'wrong format' },
    )
    for (let i = 0; i < 4; i++) await expect(startStremioLink()).rejects.toThrow()
    await expect((await startStremioLink()).check()).rejects.toMatchObject({ reason: 'incomplete' })
    expect(requests.every((r) => r.url.startsWith(host))).toBe(true)
  })
  it('drops stale, cancelled or concurrent approval checks', async () => {
    const time = vi.spyOn(Date, 'now').mockReturnValue(100)
    const requests = mock(created, created, { authKey })
    const expired = await startStremioLink()
    time.mockReturnValue(expired.expires)
    await expect(expired.check()).rejects.toMatchObject({ reason: 'expired' })
    const cancelled = await startStremioLink()
    const inFlight = cancelled.check()
    const second = cancelled.check()
    cancelled.cancel()
    await expect(second).rejects.toMatchObject({ reason: 'temporary' })
    await expect(inFlight).rejects.toMatchObject({ reason: 'expired' })
    await expect(cancelled.check()).rejects.toMatchObject({ reason: 'expired' })
    expect(requests).toHaveLength(3)
  })
})

describe('Stremio getUser HTTP 403 response diagnostics', () => {
  it('shows an automatic retry for a legacy 403 without hiding a confirmed session rejection', () => {
    const message = 'Reconnect your profile to resume sync. Saved watches are preserved.'
    const status = (code: string) =>
      historyStatus(enabled, 'stremio', { error: `${message} [stremio:user:${code}]` }, false)
    expect(status('http_403').error).toContain('retry automatically')
    expect(status('http_403_session').error).toBe(message)
  })
  it('keeps only fixed categories and treats a generic refusal as retryable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const examples: [string | null, string, Record<string, string>?][] = [
      ['<html>private</html>', 'challenge', { 'cf-mitigated': 'challenge' }],
      ['error code: 1020', 'cf_1020'],
      ['error code: 1006', 'cf_ip'],
      [null, 'cf_1020', { 'cf-error-type': '1020' }],
      ['<html><title>Cloudflare</title><span class="cf-error-code">1010</span></html>', 'cf_browser'],
      [JSON.stringify({ error: { code: 429, message: 'limited' } }), 'limited'],
      ['error code: 1009', 'cf_region'],
      ['error code: 1010', 'cf_browser'],
      ['Too many requests', 'limited'],
      [
        '<html><h1>403 ERROR</h1>The request could not be satisfied. Request blocked. Generated by cloudfront (CloudFront)</html>',
        'cloudfront',
      ],
      [
        '<html><title>Attention Required! | Cloudflare</title><div id="cf-error-details">Sorry, you have been blocked</div></html>',
        'blocked',
      ],
      ['<html>Access denied</html>', 'html', { 'cf-ray': 'private-id', server: 'cloudflare' }],
      ['private@example.invalid: invalid session', 'text'],
      [JSON.stringify({ error: { message: authKey, code: 1234567890 } }), 'json'],
      [null, 'empty'],
      ['private'.repeat(3000), 'unreadable'],
    ]
    for (const [body, kind, headers] of examples) {
      const calls = mock(
        new Response(body, {
          status: 403,
          statusText: 'private reason',
          headers: { ...headers, 'Retry-After': '125', 'X-Detail': authKey },
        }),
      )
      const diagnostic = `stremio:user:http_403_${kind}`
      await expect(link()).rejects.toMatchObject({
        diagnostic,
        reason: 'temporary',
        retryAfter: 125000,
        message: expect.not.stringContaining('private'),
      })
      expect(stremioDiagnosticMessage(diagnostic)).toContain('403')
      expect(calls.map((c) => c.url)).toEqual([`${origin}getUser`])
    }
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(
      /private|@|fake-access|1234567890|<html>|invalid session/,
    )
  })
  it('requires an explicit Stremio session rejection before asking for a new sign-in', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = { code: 1, message: 'Session does not exist' }
    for (const body of [
      { error, result: user },
      { error: { code: 1 } },
      { error: { ...error, code: '1' } },
      error,
    ]) {
      mock(Response.json(body, { status: 403 }))
      await expect(link()).rejects.toMatchObject({
        reason: 'temporary',
        diagnostic: 'stremio:user:http_403_json',
      })
    }
    mock(Response.json({ error }, { status: 403 }))
    await expect(link()).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:user:http_403_session',
    })
  })
})

describe('Stremio getUser HTTP 540 response diagnostics', () => {
  it('distinguishes API errors, plain text, HTML and missing bodies without retaining provider data', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const examples: [string | null, Record<string, unknown>][] = [
      [
        JSON.stringify({ error: { code: 1, message: 'Session does not exist' } }),
        { format: 'api_error', apiCode: 1, messageKind: 'missing_session' },
      ],
      [
        JSON.stringify({ error: { code: 907, message: 'private@example.com', other: authKey } }),
        { format: 'api_error', apiCode: 907, messageKind: 'unrecognized' },
      ],
      [
        JSON.stringify({ result: { authKey }, code: 'private' }),
        { format: 'json_object', apiCode: null, hasResult: true },
      ],
      ['<html>Access denied for private@example.com</html>', { format: 'html', messageKind: 'denied' }],
      ['Too many requests', { format: 'text', messageKind: 'too_many_requests' }],
      ['private'.repeat(3000), { format: 'unreadable_or_large' }],
      [null, { format: 'empty' }],
    ]
    for (const [body, expected] of examples) {
      const calls = mock(new Response(body, { status: 540, headers: { 'retry-after': '125' } }))
      await expect(link()).rejects.toMatchObject({
        diagnostic: expected.apiCode === 1 ? 'stremio:user:http_540_session' : 'stremio:user:http_540',
        reason: expected.apiCode === 1 ? 'credentials' : 'temporary',
        retryAfter: 125000,
      })
      expect(calls).toHaveLength(1)
      expect(JSON.parse(warning.mock.calls.at(-1)?.[0])).toMatchObject({ status: 540, ...expected })
    }
    expect(warning).toHaveBeenCalledTimes(examples.length)
    expect(JSON.stringify(warning.mock.calls)).not.toMatch(/private|@|fake-access|Session does not exist/)
  })
})

it('trusts only a single structured getUser error, never a result or a database message as proof of identity', async () => {
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const duplicate = { message: 'MongoServerError: E11000 duplicate key private@example.com', code: 11000 }
  const rows = [
    [{ error: { message: 'Database error' } }, 'database', 'database_error'],
    [{ error: { message: 'Database error #1' } }, 'database', 'database_error_1'],
    [{ error: { message: 'Database error #2345678' } }, 'database', 'other_database'],
    [{ error: duplicate }, 'duplicate', 'duplicate_key'],
    [{ error: { message: 'database connection lost' } }, 'database', 'database_connection'],
    [{ error: { message: 'lost' }, result: user }, '', null],
    [{ error: { message: 'expired', code: 1 }, result: user }, '', null],
    [{ error: { message: 'expired', code: '1' } }, '', null],
    [{ error: { code: 1 } }, '', null],
    [{ error: { message: 'expired', code: 1 } }, 'session', null],
  ] as const
  for (const [body, category, detail] of rows) {
    const calls = mock(Response.json(body, { status: 540 }))
    await expect(link()).rejects.toMatchObject({
      diagnostic: category ? `stremio:user:http_540_${category}` : 'stremio:user:http_540',
      reason: category === 'session' ? 'credentials' : 'temporary',
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toEqual({ type: 'GetUser', authKey })
    expect(JSON.parse(log.mock.calls.at(-1)?.[0]).databaseFailure).toBe(detail)
  }
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/@|fake-access|private|MongoServerError/)
})
