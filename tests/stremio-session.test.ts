import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectStremio } from '../src/providers/stremio'
import { loginStremio, stremioRequest } from '../src/shared/stremio'

const enabled: Env = { ...env, FIXTURES: undefined, HISTORY_ENCRYPTION_KEY: 'ab'.repeat(32) }
const authKey = 'synthetic-auth-key'
const detail = 'private@example.invalid'
const verify = () => connectStremio(enabled, 'local-profile', authKey, 'owner')

function reply(body: unknown, after = '') {
  const fetch = vi.fn(async () => Response.json(body, { headers: { 'Retry-After': after } }))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Stremio GetUser errors in HTTP 200 responses', () => {
  it('requires a new session only on an explicit rejection and keeps provider text private', async () => {
    const calls = reply({ error: { code: 1, message: detail } }, '86400')
    await expect(verify()).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:user:api_session',
      retryAfter: 86400000,
      message: expect.not.stringContaining(detail),
    })
    expect(calls).toHaveBeenCalledTimes(1)
  })

  it('retries ambiguous failures, even when the message sounds like a session error', async () => {
    const error = { code: 1, message: 'Session does not exist' }
    for (const body of [
      { error, result: { _id: 'owner' } },
      { error: { code: 1 } },
      { error: { code: 1, message: null } },
      { error: { ...error, code: '1' } },
      { error: { ...error, code: 907 } },
      { error: { message: detail } },
    ]) {
      const calls = reply(body, '72000')
      await expect(verify()).rejects.toMatchObject({
        reason: 'temporary',
        diagnostic: 'stremio:user:api_error',
        retryAfter: 72000000,
        message: expect.not.stringContaining(detail),
      })
      expect(calls).toHaveBeenCalledTimes(1)
    }
  })

  it('preserves the API category and honors Retry-After dates for temporary failures', async () => {
    const now = Date.parse('2026-12-24T12:00:00Z')
    vi.spyOn(Date, 'now').mockReturnValue(now)
    for (const code of [429, 503]) {
      reply({ error: { code } }, new Date(now + 86400000).toUTCString())
      await expect(verify()).rejects.toMatchObject({
        diagnostic: `stremio:user:api_${code}`,
        reason: 'temporary',
        retryAfter: 86400000,
      })
    }
  })

  it('leaves direct sign-in, profile selection and library checks unchanged', async () => {
    reply({ error: { code: 1, message: detail } })
    await expect(loginStremio('person@example.invalid', 'synthetic')).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:link:api_error',
    })
    await expect(stremioRequest('user', { authKey })).rejects.toMatchObject({
      reason: 'credentials',
      diagnostic: 'stremio:user:api_error',
    })
    await expect(stremioRequest('profile', { authKey })).rejects.toMatchObject({ reason: 'locked' })
    await expect(stremioRequest('get', { authKey })).rejects.toMatchObject({
      reason: 'incomplete',
      diagnostic: 'stremio:get:api_error',
    })
  })
})
