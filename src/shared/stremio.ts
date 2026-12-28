// Fixed subset of Stremio's public client protocol. No account changes or datastore writes.
// https://github.com/Stremio/stremio-core/blob/development/src/types/api/request.rs
const methods = {
  login: 'login',
  profile: 'premiumPrefs/authenticateProfile',
  user: 'getUser',
  addons: 'addonCollectionGet',
  meta: 'datastoreMeta',
  get: 'datastoreGet',
} as const
const messages = {
  credentials: 'Stremio could not verify this session. Check your account and sign in again.',
  locked: 'Stremio could not open this profile. Check your PIN or select another profile.',
  temporary: 'Stremio is temporarily unavailable. Please try again later.',
  incomplete: 'Stremio returned incomplete data. Please try again later.',
  expired: 'This sign-in link has expired. Start again to get a fresh link.',
}

// Keep operator descriptions out of the browser bundle. Only fixed keys and
// validated numeric HTTP statuses can be recorded, never provider text.
type RequestStage = 'user' | 'meta' | 'get' | 'link'
export type StremioDiagnostic =
  keyof typeof import('./stremio-diagnostics.json') | `stremio:${RequestStage}:http_${number}`

export class StremioError extends Error {
  constructor(
    readonly reason: keyof typeof messages,
    readonly retryAfter = 0,
    readonly diagnostic: StremioDiagnostic = `stremio:link:${reason}`,
  ) {
    super(messages[reason])
  }
}

export function stremioRecord(
  value: unknown,
  diagnostic: StremioDiagnostic = 'stremio:link:incomplete',
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new StremioError('incomplete', 0, diagnostic)
  return value as Record<string, unknown>
}

export function validStremioKey(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,4096}$/.test(value)
}

export function validStremioId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

export async function readStremioText(response: Response, max: number, stage: RequestStage) {
  if (!response.body) throw new StremioError('incomplete', 0, `stremio:${stage}:missing_body`)
  if (Number(response.headers.get('Content-Length')) > max) {
    await response.body.cancel()
    throw new StremioError('incomplete', 0, `stremio:${stage}:declared_too_large`)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0,
    raw = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > max) {
      await reader.cancel()
      throw new StremioError('incomplete', 0, `stremio:${stage}:body_too_large`)
    }
    raw += decoder.decode(value, { stream: true })
  }
  return raw + decoder.decode()
}

async function readResult(response: Response, max: number, stage: RequestStage) {
  const text = await readStremioText(response, max, stage)
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new StremioError('incomplete', 0, `stremio:${stage}:invalid_json`)
  }
  return stremioRecord(data, `stremio:${stage}:invalid_envelope`)
}

function httpDiagnostic(stage: RequestStage, status: number): StremioDiagnostic {
  if (Number.isInteger(status) && status >= 100 && status <= 599 && status !== 200)
    return `stremio:${stage}:http_${status}`
  return `stremio:${stage}:http_other`
}

function retryDelay(response: Response) {
  const after = response.headers.get('retry-after') ?? ''
  const delay = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now()
  return Number.isSafeInteger(delay) && delay > 0 ? delay : 0
}

export async function stremioRequest(
  method: keyof typeof methods,
  body: Record<string, unknown>,
  inspectProfileFailure?: (response: Response) => Promise<StremioDiagnostic | undefined>,
): Promise<unknown> {
  if (method !== 'login' && !validStremioKey(body.authKey))
    throw new StremioError(
      'credentials',
      0,
      body.authKey == null ? 'stremio:session:missing_key' : 'stremio:session:invalid_key',
    )
  const stage = method === 'login' || method === 'profile' || method === 'addons' ? 'link' : method
  const signal = AbortSignal.timeout(10000)
  let received = false
  try {
    const response = await fetch(`https://api.strem.io/api/${methods[method]}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'manual',
      signal,
      body: JSON.stringify(body),
    })
    received = true
    if (response.status !== 200) {
      let diagnostic = httpDiagnostic(stage, response.status)
      const refused = method === 'user' && response.status === 403
      if ((refused || (method === 'user' && response.status === 540)) && inspectProfileFailure)
        diagnostic = (await inspectProfileFailure(response).catch(() => undefined)) ?? diagnostic
      else await response.body?.cancel().catch(() => {})
      if (refused || response.status === 429 || response.status >= 500 || response.status === 408) {
        const reason =
          diagnostic === 'stremio:user:http_540_session' || diagnostic === 'stremio:user:http_403_session'
            ? 'credentials'
            : 'temporary'
        throw new StremioError(reason, retryDelay(response), diagnostic)
      }
      throw new StremioError(method === 'profile' ? 'locked' : 'credentials', 0, diagnostic)
    }
    const data = await readResult(
      response,
      method === 'meta' || method === 'get' || method === 'addons' ? 1024 * 1024 : 256 * 1024,
      stage,
    )
    if (data.error) {
      const { code, message } = stremioRecord(data.error, `stremio:${stage}:invalid_error`)
      // Browser pairing also calls GetUser, but only the Worker checks a saved session.
      const profileCheck = method === 'user' && !!inspectProfileFailure
      const delay = profileCheck ? retryDelay(response) : 0
      if (code === 429 || code === 503)
        throw new StremioError('temporary', delay, `stremio:${stage}:api_${code}`)
      if (profileCheck) {
        // Match the server's 403/540 checks. Only a standalone GetUser
        // error with numeric code 1 confirms a rejected session.
        if (Object.keys(data).length === 1 && code === 1 && typeof message === 'string')
          throw new StremioError('credentials', delay, 'stremio:user:api_session')
        throw new StremioError('temporary', delay, 'stremio:user:api_error')
      }
      throw new StremioError(
        method === 'profile'
          ? 'locked'
          : method === 'meta' || method === 'get'
            ? 'incomplete'
            : 'credentials',
        0,
        `stremio:${stage}:api_error`,
      )
    }
    if (data.result == null) throw new StremioError('incomplete', 0, `stremio:${stage}:missing_result`)
    return data.result
  } catch (error) {
    if (error instanceof StremioError) throw error
    const timedOut = signal.aborted || (error instanceof Error && error.name === 'TimeoutError')
    const check = timedOut ? 'timeout' : received ? 'read_failed' : 'transport'
    throw new StremioError('temporary', 0, `stremio:${stage}:${check}`)
  }
}

export interface StremioProfile {
  id: string
  name: string
  locked: boolean
  hasPin: boolean
}

export interface StremioLogin {
  authKey: string
  profiles: StremioProfile[]
  primary: string
  accountHint?: string
}

// Free accounts usually have no profile map. Only expose provider-issued profile
// IDs and display labels. The rest of getUser can contain unrelated private data.
export function stremioUser(value: unknown) {
  const user = stremioRecord(value, 'stremio:user:invalid_user')
  const primary = user._id
  const parent = user.parent_id ?? null
  if (primary == null) throw new StremioError('credentials', 0, 'stremio:user:missing_id')
  if (!validStremioId(primary)) throw new StremioError('credentials', 0, 'stremio:user:invalid_id')
  if (parent !== null && !validStremioId(parent))
    throw new StremioError('credentials', 0, 'stremio:user:invalid_parent_id')
  const prefs =
    user.premiumPrefs == null ? {} : stremioRecord(user.premiumPrefs, 'stremio:user:invalid_preferences')
  const names =
    prefs.userProfiles == null ? {} : stremioRecord(prefs.userProfiles, 'stremio:user:invalid_profiles')
  const ids = new Set([primary, ...Object.keys(names)])
  const profiles = [...ids].map((id) => {
    if (!validStremioId(id)) throw new StremioError('incomplete', 0, 'stremio:user:invalid_profile_id')
    const entry = Object.hasOwn(names, id) ? stremioRecord(names[id], 'stremio:user:invalid_profile') : {}
    const fallback = id === primary && !parent ? 'Main profile' : 'Stremio profile'
    const name =
      typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 128) : fallback
    return { id, name, locked: entry.locked === true, hasPin: entry.hasPin === true }
  })
  return { parent, primary, profiles }
}

/** Browser only. No passwords, PINs, emails or full user records leave the direct sign-in flow. */
export async function loginStremio(email: string, password: string): Promise<StremioLogin> {
  const login = stremioRecord(
    await stremioRequest('login', { email: email.trim(), password, facebook: false }),
  )
  if (!validStremioKey(login.authKey)) throw new StremioError('credentials')
  const { profiles, primary } = stremioUser(login.user)
  return { authKey: login.authKey, profiles, primary }
}

// Stremio Core's LinkRequest v2 is a separate, browser-only device flow.
// https://github.com/Stremio/stremio-core/blob/d3bb18ea5808e15cd8abf397817c5f32d31ef3f1/src/types/api/request.rs#L430-L458
const linkHost = 'https://link.stremio.com'
async function linkRequest(code?: string) {
  const endpoint = code ? `read?type=Read&code=${code}` : 'create?type=Create'
  try {
    const response = await fetch(`${linkHost}/api/v2/${endpoint}`, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(10000),
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new StremioError('temporary', 0, httpDiagnostic('link', response.status))
    }
    const data = await readResult(response, 64 * 1024, 'link')
    if (data.error) {
      // Before approval the provider returns 101, also used for stale links.
      if (code && stremioRecord(data.error).code === 101) return null
      throw new StremioError('temporary')
    }
    return stremioRecord(data.result)
  } catch (error) {
    if (error instanceof StremioError) throw error
    throw new StremioError('temporary')
  }
}

/** Only accept a fresh provider-issued code. Never read a code from an app URL or a form. */
export async function startStremioLink() {
  const created = await linkRequest()
  const code = created?.code
  if (typeof code !== 'string' || !/^[a-zA-Z0-9]{4}$/.test(code) || created?.link !== `${linkHost}/${code}`)
    throw new StremioError('incomplete')
  const expires = Date.now() + 3 * 60_000
  let closed = false
  let reading = false
  return {
    href: `${linkHost}/${code}`,
    expires,
    cancel() {
      closed = true
    },
    async check(): Promise<StremioLogin | null> {
      if (closed || Date.now() >= expires) throw new StremioError('expired')
      if (reading) throw new StremioError('temporary')
      reading = true
      try {
        const data = await linkRequest(code)
        if (closed || Date.now() >= expires) throw new StremioError('expired')
        if (!data) return null
        if (!validStremioKey(data.authKey)) throw new StremioError('incomplete')
        const user = stremioRecord(await stremioRequest('user', { authKey: data.authKey }))
        if (closed || Date.now() >= expires) throw new StremioError('expired')
        closed = true
        const { profiles, primary } = stremioUser(user)
        // A browser might already be signed into a different account. Show
        // a masked hint in the chooser without keeping the email or user record.
        const parts =
          typeof user.email === 'string' && /^\S+@[^@\s]+$/.test(user.email) ? user.email.split('@') : []
        const accountHint =
          parts.length === 2 ? `${parts[0].slice(0, 1)}•••@${parts[1].slice(0, 80)}` : undefined
        return { authKey: data.authKey, profiles, primary, accountHint }
      } finally {
        reading = false
      }
    },
  }
}

/** Obtain the selected profile's own auth key. A secondary profile never uses the master key for sync. */
export async function selectStremio(login: StremioLogin, profileId: string, pin = ''): Promise<string> {
  const profile = login.profiles.find((item) => item.id === profileId)
  if (!profile || profile.locked || (profile.hasPin && !/^\d{1,12}$/.test(pin)))
    throw new StremioError('locked')
  if (profileId === login.primary && !profile.hasPin) return login.authKey
  const selected = stremioRecord(
    await stremioRequest('profile', {
      authKey: login.authKey,
      profileId,
      pin: profile.hasPin ? pin : '',
    }),
  )
  const user = stremioUser(selected.user)
  if (
    !validStremioKey(selected.authKey) ||
    user.primary !== profileId ||
    (user.parent !== null && user.parent !== login.primary) ||
    user.profiles[0].locked
  )
    throw new StremioError('credentials')
  return selected.authKey
}
