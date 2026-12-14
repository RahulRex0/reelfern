import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resumeNuvio } from '../src/providers/nuvio'
import { connectStremio, resumeStremio, STREMIO_PAGE_SIZE, stremioEnabled } from '../src/providers/stremio'
import { loginStremio, selectStremio, startStremioLink } from '../src/shared/stremio'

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
    })
    await expect(connectStremio(enabled, owner, '', 'owner')).rejects.toMatchObject({ reason: 'credentials' })
    await expect(connectStremio(enabled, owner, authKey, 'https://example.invalid')).rejects.toMatchObject({
      reason: 'credentials',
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
    await expect(resumeStremio(enabled, 'other', sealed)).rejects.toMatchObject({ reason: 'credentials' })
    await expect(resumeNuvio(enabled, owner, sealed, async () => {})).rejects.toMatchObject({
      reason: 'credentials',
    })
    expect(requests).toHaveLength(3)
    await expect(resumeStremio(enabled, owner, sealed)).rejects.toMatchObject({ reason: 'credentials' })
    await expect(resumeStremio(enabled, owner, sealed)).rejects.toMatchObject({ reason: 'credentials' })
    await expect(resumeStremio(enabled, owner, sealed)).rejects.toMatchObject({ reason: 'locked' })
    expect(requests.every((r) => r.url === `${origin}getUser`)).toBe(true)
    expect(requests[0].body).toEqual({ authKey })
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
      message: expect.not.stringContaining('private detail'),
    })
    await expect(link()).rejects.toMatchObject({ reason: 'temporary', retryAfter: 150000 })
    await expect(link()).rejects.toMatchObject({ reason: 'incomplete' })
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
  it('rejects bad timestamps, duplicate IDs, incomplete batches and unrecognised watched state', async () => {
    mock(
      user,
      user,
      [[item._id, -1]],
      [
        [item._id, 1],
        [item._id, 2],
      ],
      [],
      [item, item],
      [{ ...item, _id: 'tt0000002' }],
      [{ ...item, state: { timeOffset: 123 } }],
    )
    const session = await connected()
    await expect(session.meta()).rejects.toMatchObject({ reason: 'incomplete' })
    await expect(session.meta()).rejects.toMatchObject({ reason: 'incomplete' })
    await expect(session.get([item._id])).rejects.toMatchObject({ reason: 'incomplete' })
    await expect(session.get([item._id, 'tt0000002'])).rejects.toMatchObject({ reason: 'incomplete' })
    await expect(session.get([item._id])).rejects.toMatchObject({ reason: 'incomplete' })
    await expect(session.get([item._id])).rejects.toMatchObject({ reason: 'incomplete' })
  })
  it('prevents unbounded fetches and unsupported identifiers before contacting the provider', async () => {
    const requests = mock(user, user)
    const session = await connected()
    for (const ids of [
      [],
      ['arbitrary'],
      [item._id, item._id],
      Array.from({ length: STREMIO_PAGE_SIZE + 1 }, (_, i) => `tmdb:${i + 1}`),
    ])
      await expect(session.get(ids)).rejects.toMatchObject({ reason: 'incomplete' })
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
