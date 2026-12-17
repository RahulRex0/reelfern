import {
  NuvioError,
  nuvioRecord,
  nuvioRequest,
  type NuvioSessionCode,
  readNuvioAddons,
  readProfiles,
  validToken,
} from '../shared/nuvio'

export { NuvioError }

declare global {
  interface Env {
    HISTORY_ENCRYPTION_KEY?: string
  }
}

export const PAGE_SIZE = 100
export interface NuvioEvent {
  eventId?: number
  episodeKey?: string
  movie: boolean
  watchedAt: number
  contentId: string
  deleted: boolean
}

interface Connection {
  user: string
  id: string
  index: number
  access: string
  refresh: string
  expires: number
}

const encoder = new TextEncoder()
export function nuvioEnabled(env: Env): boolean {
  return env.FIXTURES !== 'local' && /^[0-9a-f]{64}$/i.test(env.HISTORY_ENCRYPTION_KEY ?? '')
}

async function encryptionKey(env: Env) {
  if (!nuvioEnabled(env)) throw NuvioError.session('nuvio:session:key_unavailable')
  const hex = env.HISTORY_ENCRYPTION_KEY ?? ''
  const bytes = Uint8Array.from(hex.match(/../g) ?? [], (b) => Number.parseInt(b, 16))
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

const aad = (owner: string) => encoder.encode(`nuvio:v1:${owner}`)
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
async function seal(key: CryptoKey, owner: string, value: Connection) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(owner) },
    key,
    encoder.encode(JSON.stringify(value)),
  )
  return encode(iv) + encode(new Uint8Array(encrypted))
}

async function open(key: CryptoKey, owner: string, sealed: string): Promise<Connection> {
  let failure: NuvioSessionCode = 'nuvio:session:invalid_encoding'
  try {
    const bytes = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0))
    failure = 'nuvio:session:decrypt_failed'
    const data = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: aad(owner) },
      key,
      bytes.slice(12),
    )
    failure = 'nuvio:session:invalid_json'
    const session = JSON.parse(new TextDecoder().decode(data))
    if (
      typeof session?.user !== 'string' ||
      !session.user ||
      typeof session.id !== 'string' ||
      !session.id ||
      !Number.isInteger(session.index) ||
      session.index < 1 ||
      session.index > 6
    )
      throw NuvioError.session('nuvio:session:invalid_profile')
    if (!validToken(session.refresh)) throw NuvioError.session('nuvio:session:invalid_refresh_token')
    return session
  } catch (error) {
    if (error instanceof NuvioError) throw error
    throw NuvioError.session(failure)
  }
}

// The JWT expiry is a refresh hint only. Nuvio authenticates every profile check and read.
function expiry(access: string, seconds?: unknown): number {
  const ttl = typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 3600
  const fallback = Date.now() + Math.min(ttl, 3600) * 1000
  try {
    const payload = access.split('.')[1].replace(/_/g, '/').replace(/-/g, '+')
    const { exp } = JSON.parse(atob(payload))
    if (Number.isSafeInteger(exp)) return Math.min(exp * 1000, fallback)
  } catch {
    // Opaque tokens are also supported.
  }
  return fallback
}

async function selected(access: string, index: number) {
  const row = (await readProfiles(access)).find((r) => r.index === index)
  if (!row) throw NuvioError.session('nuvio:profiles:missing')
  return row
}

export async function connectNuvio(env: Env, owner: string, access: string, refresh: string, index: number) {
  if (!validToken(access) || !validToken(refresh) || !Number.isInteger(index) || index < 1 || index > 6)
    throw new NuvioError('credentials')
  const key = await encryptionKey(env)
  const { user, id, name, lock } = await selected(access, index)
  if (lock) throw lock
  return {
    sealed: await seal(key, owner, { user, id, index, access, refresh, expires: expiry(access) }),
    name,
  }
}

// Verification may read a valid session but must never race a background
// sync for its single-use refresh token or read a different profile's list.
export async function nuvioAddons(env: Env, owner: string, sealed: string) {
  const { user, index, id, access, expires } = await open(await encryptionKey(env), owner, sealed)
  if (!(expires > Date.now())) throw new NuvioError('credentials')
  const current = await selected(access, index)
  if (current.user !== user || current.id !== id) throw new NuvioError('credentials')
  if (current.lock) throw current.lock
  if (index !== 1 && current.usesPrimaryAddons !== false) return null
  return readNuvioAddons(access, user, index)
}

function isCursor(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
}

function normalize(id: unknown) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id))
    throw new NuvioError('incomplete')
  const imdb = /^(?:imdb:)?(tt\d{7,10})$/i.exec(id)
  if (imdb) return imdb[1].toLowerCase()
  const tmdb = /^tmdb:(\d{1,10})$/i.exec(id)
  if (tmdb && Number(tmdb[1]) > 0) return `tmdb:${Number(tmdb[1])}`
  // Preserve unknown namespaces for accounting. Never reinterpret a bare number as a TMDB ID.
  return id
}

function parsePage(data: unknown, connection: Connection, since?: number): NuvioEvent[] {
  if (!Array.isArray(data) || data.length > PAGE_SIZE) throw new NuvioError('incomplete')
  let last = since ?? 0
  return data.map((item) => {
    const row = nuvioRecord(item)
    const delta = since !== undefined
    const stage = delta ? 'delta' : 'snapshot'
    if (row.user_id !== undefined && row.user_id !== connection.user)
      throw NuvioError.session(`nuvio:${stage}:account_mismatch`)
    if (row.profile_id !== undefined && row.profile_id !== connection.index)
      throw NuvioError.session(`nuvio:${stage}:profile_mismatch`)
    const { event_id: eventId, content_type: type, operation } = row
    const deleted = delta && operation === 'delete'
    if (delta) {
      if (!isCursor(eventId) || eventId <= last || (!deleted && operation !== 'upsert'))
        throw new NuvioError('incomplete')
      last = eventId
    } else if (operation !== undefined || eventId !== undefined) throw new NuvioError('incomplete')
    const watchedAt = deleted && row.watched_at == null ? 0 : row.watched_at
    if (typeof type !== 'string' || !type.trim() || !isCursor(watchedAt) || watchedAt > 8.64e15)
      throw new NuvioError('incomplete')
    const movie = type === 'movie' && row.season == null && row.episode == null
    return {
      contentId: !movie && typeof row.content_id==='string' && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(row.content_id) ? 'other' : normalize(row.content_id),
      movie,
      watchedAt,
      deleted,
      // Distinguish full pages of episodes marked together. Only the digest is persisted.
      ...(!movie && !delta ? { episodeKey: JSON.stringify([row.season, row.episode]) } : {}),
      ...(delta ? { eventId: last } : {}),
    }
  })
}

/** Call with an exclusive connection lease. Save rotated tokens before the next network read. */
export async function resumeNuvio(
  env: Env,
  owner: string,
  sealed: string,
  save: (nextSealed: string) => Promise<void>,
  beforeRefresh?: () => Promise<void>,
) {
  const key = await encryptionKey(env)
  const connection = await open(key, owner, sealed)
  const { index, user, id } = connection
  async function refreshSession() {
    await beforeRefresh?.()
    const response = nuvioRecord(await nuvioRequest('refresh', { refresh_token: connection.refresh }))
    const { access_token: access, refresh_token: refresh } = response
    if (!validToken(access)) throw NuvioError.session('nuvio:refresh:invalid_access_token')
    if (!validToken(refresh)) throw NuvioError.session('nuvio:refresh:invalid_refresh_token')
    if (response.user && nuvioRecord(response.user).id !== user)
      throw NuvioError.session('nuvio:refresh:account_mismatch')
    connection.access = access
    connection.refresh = refresh
    connection.expires = expiry(access, response.expires_in)
    await save(await seal(key, owner, connection))
  }
  const expired = connection.expires <= Date.now() + 60_000
  if (expired) await refreshSession()
  const current = await selected(connection.access, index).catch(async (error) => {
    if (expired || !(error instanceof NuvioError) || error.reason !== 'credentials') throw error
    await refreshSession()
    return selected(connection.access, index)
  })
  // Slots can be deleted and reused. Refuse to follow a new account or profile in the same slot.
  if (current.user !== user) throw NuvioError.session('nuvio:profiles:account_mismatch')
  if (current.id !== id) throw NuvioError.session('nuvio:profiles:profile_mismatch')
  if (current.lock) throw current.lock
  const profile = { p_profile_id: index }
  return {
    async cursor() {
      const cursor = await nuvioRequest('cursor', profile, connection.access)
      if (!isCursor(cursor)) throw new NuvioError('incomplete')
      return cursor
    },
    async snapshot(page: number) {
      if (!isCursor(page) || page === 0) throw new NuvioError('incomplete')
      return parsePage(
        await nuvioRequest(
          'snapshot',
          { ...profile, p_page: page, p_page_size: PAGE_SIZE },
          connection.access,
        ),
        connection,
      )
    },
    async delta(since: number) {
      if (!isCursor(since)) throw new NuvioError('incomplete')
      return parsePage(
        await nuvioRequest(
          'delta',
          { ...profile, p_since_event_id: since, p_limit: PAGE_SIZE },
          connection.access,
        ),
        connection,
        since,
      )
    },
  }
}
