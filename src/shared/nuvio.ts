// Public client configuration from https://nuvio.tv/docs/server-api#publishable-key.
// The same fixed API and client key serve sign-in in the browser and read-only sync in the Worker.
const origin = 'https://api.nuvio.tv'
const publishable = 'sb_publishable_1Clq8rlTVACkdcZuqr6_AD__xUUC_EN'
const endpoints = {
  login: '/auth/v1/token?grant_type=password',
  refresh: '/auth/v1/token?grant_type=refresh_token',
  profiles: '/rest/v1/rpc/sync_pull_profiles',
  cursor: '/rest/v1/rpc/sync_get_watched_items_delta_cursor',
  snapshot: '/rest/v1/rpc/sync_pull_watched_items',
  delta: '/rest/v1/rpc/sync_pull_watched_items_delta',
} as const

const messages = {
  credentials: 'Nuvio could not verify this session. Check your email and password and sign in again.',
  locked: 'Choose an unlocked Nuvio profile. PIN-protected profiles cannot be synced.',
  temporary: 'Nuvio is temporarily unavailable. Please try again later.',
  incomplete: 'Nuvio returned incomplete data. Please try again later.',
}

export class NuvioError extends Error {
  constructor(
    readonly reason: keyof typeof messages,
    readonly retryAfter = 0,
  ) {
    super(messages[reason])
  }
}

export function nuvioRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new NuvioError('incomplete')
  return value as Record<string, unknown>
}

export function validToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.~+/=-]{1,4096}$/.test(value)
}

async function json(response: Response, max: number): Promise<unknown> {
  if (!response.body || Number(response.headers.get('Content-Length')) > max) {
    await response.body?.cancel()
    throw new NuvioError('incomplete')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let body = ''
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    bytes += chunk.value.byteLength
    if (bytes > max) {
      await reader.cancel()
      throw new NuvioError('incomplete')
    }
    body += decoder.decode(chunk.value, { stream: true })
  }
  try {
    return JSON.parse(body + decoder.decode())
  } catch {
    throw new NuvioError('incomplete')
  }
}

export async function nuvioRequest(
  endpoint: keyof typeof endpoints,
  body: Record<string, string | number>,
  access?: string,
): Promise<unknown> {
  const auth = endpoint === 'login' || endpoint === 'refresh'
  if (!auth && !validToken(access)) throw new NuvioError('credentials')
  try {
    const headers = new Headers({ 'Content-Type': 'application/json', apikey: publishable })
    if (!auth) headers.set('Authorization', `Bearer ${access}`)
    const result = await fetch(origin + endpoints[endpoint], {
      method: 'POST',
      headers,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify(body),
    })
    if (result.status === 200)
      return await json(result, endpoint === 'snapshot' || endpoint === 'delta' ? 512 * 1024 : 64 * 1024)
    await result.body?.cancel()
    if (result.status === 429 || result.status >= 500 || result.status === 408) {
      const after = result.headers.get('Retry-After') ?? ''
      const delay = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now()
      throw new NuvioError('temporary', Number.isSafeInteger(delay) && delay > 0 ? delay : 0)
    }
    if (auth || result.status === 401 || result.status === 403) throw new NuvioError('credentials')
    throw new NuvioError('incomplete')
  } catch (error) {
    // Never propagate provider bodies, session tokens, or network error text to the UI or logs.
    if (error instanceof NuvioError) throw error
    throw new NuvioError('temporary')
  }
}

export interface NuvioProfile {
  index: number
  name: string
  locked: boolean
}
export async function readProfiles(access: string) {
  const data = await nuvioRequest('profiles', {}, access)
  if (!Array.isArray(data) || data.length > 6) throw new NuvioError('incomplete')
  const seen = new Set<number>()
  const ids = new Set<string>()
  const rows = data.map((value) => {
    const {
      user_id: user,
      id,
      name,
      profile_index: index,
      pin_enabled,
      pin_locked_until,
    } = nuvioRecord(value)
    if (
      typeof user !== 'string' ||
      !/^[\w-]{1,128}$/.test(user) ||
      typeof id !== 'string' ||
      !/^[\w-]{1,128}$/.test(id) ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 256 ||
      typeof index !== 'number' ||
      !Number.isInteger(index) ||
      index < 1 ||
      index > 6 ||
      seen.has(index) ||
      ids.has(id)
    )
      throw new NuvioError('incomplete')
    seen.add(index)
    ids.add(id)
    const locked =
      pin_enabled !== false ||
      (pin_locked_until != null &&
        !(typeof pin_locked_until === 'string' && Date.parse(pin_locked_until) <= Date.now()))
    return { user, id, index, name, locked }
  })
  if (rows.some((row) => row.user !== rows[0].user)) throw new NuvioError('incomplete')
  return rows
}

/** Browser only. Passwords go directly to Nuvio and never enter the returned session. */
export async function loginNuvio(
  email: string,
  password: string,
): Promise<{
  access: string
  refresh: string
  profiles: NuvioProfile[]
}> {
  const login = nuvioRecord(await nuvioRequest('login', { email: email.trim(), password }))
  const { access_token: access, refresh_token: refresh } = login
  if (!validToken(access) || !validToken(refresh)) throw new NuvioError('credentials')
  const rows = await readProfiles(access)
  if (login.user && rows.some((row) => row.user !== nuvioRecord(login.user).id))
    throw new NuvioError('credentials')
  return { access, refresh, profiles: rows.map(({ index, name, locked }) => ({ index, name, locked })) }
}
