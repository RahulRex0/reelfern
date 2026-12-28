import { digest } from '../server/common'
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

export async function connectNuvio(
  env: Env,
  owner: string,
  access: string,
  refresh: string,
  index: number,
  previousSealed?: string,
) {
  if (!validToken(access) || !validToken(refresh) || !Number.isInteger(index) || index < 1 || index > 6)
    throw new NuvioError('credentials')
  const key = await encryptionKey(env)
  const { user, id, name, lock } = await selected(access, index)
  if (lock) throw lock
  if (previousSealed !== undefined) {
    const previous = await open(key, owner, previousSealed)
    if (previous.user !== user || previous.id !== id || previous.index !== index)
      throw new NuvioError('differentProfile')
  }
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

const legacyId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
function normalize(id: string) {
  const imdb = /^(?:imdb:)?(tt\d{7,10})$/i.exec(id)
  if (imdb) return imdb[1].toLowerCase()
  const tmdb = /^tmdb:(\d{1,10})$/i.exec(id)
  if (tmdb && Number(tmdb[1]) > 0) return `tmdb:${Number(tmdb[1])}`
  // Preserve unknown namespaces for accounting. Never reinterpret a bare number as a TMDB ID.
  return id
}

// Nuvio accepts provider-specific string identifiers. Keep the original mapping for
// existing watches. For unfamiliar formats, use a profile-scoped, non-resolvable key
// that cannot collide with any previous key, including on an explicit deletion.
async function movieKey(id: unknown, connection: Connection, stage: 'snapshot' | 'delta') {
  if (id == null || (typeof id === 'string' && !id.trim()))
    throw NuvioError.incomplete(`nuvio:${stage}:missing_id`)
  if (typeof id !== 'string') throw NuvioError.incomplete(`nuvio:${stage}:invalid_id`)
  if (legacyId.test(id)) return normalize(id)
  // Even a custom stream URI is just an opaque identifier. The response
  // reader caps the entire page at 512 KiB. Never parse, open, log or
  // retain the original value, and use the same key on a later unwatch.
  return `~${await digest(JSON.stringify([connection.user, connection.id, id]))}`
}

async function parsePage(data: unknown, connection: Connection, since?: number): Promise<NuvioEvent[]> {
  const delta = since !== undefined
  const stage = delta ? 'delta' : 'snapshot'
  if (!Array.isArray(data) || data.length > PAGE_SIZE)
    throw NuvioError.incomplete(`nuvio:${stage}:invalid_response`)
  let last = since ?? 0
  const events: NuvioEvent[] = []
  for (const item of data) {
    const row = nuvioRecord(item, `nuvio:${stage}:invalid_row`)
    if (row.user_id !== undefined && row.user_id !== connection.user)
      throw NuvioError.session(`nuvio:${stage}:account_mismatch`)
    if (row.profile_id !== undefined && row.profile_id !== connection.index)
      throw NuvioError.session(`nuvio:${stage}:profile_mismatch`)
    const { event_id: eventId, content_type: type, operation } = row
    const deleted = delta && operation === 'delete'
    if (delta) {
      if (!isCursor(eventId) || eventId <= last) throw NuvioError.incomplete('nuvio:delta:invalid_event_id')
      if (!deleted && operation !== 'upsert') throw NuvioError.incomplete('nuvio:delta:invalid_operation')
      last = eventId
    } else if (operation !== undefined || eventId !== undefined)
      throw NuvioError.incomplete('nuvio:snapshot:invalid_row')
    if (typeof type !== 'string' || !type.trim()) throw NuvioError.incomplete(`nuvio:${stage}:invalid_row`)
    const movie = type === 'movie' && row.season == null && row.episode == null
    // Episodes contribute only to paging. Never apply a series change to a movie,
    // even if the provider omits its episode metadata or reuses a movie ID.
    const validTime = isCursor(row.watched_at) && row.watched_at <= 8.64e15
    if (movie && !validTime && !(deleted && row.watched_at == null))
      throw NuvioError.incomplete(`nuvio:${stage}:invalid_watched_at`)
    const contentId = movie
      ? await movieKey(row.content_id, connection, stage)
      : typeof row.content_id === 'string' && legacyId.test(row.content_id)
        ? normalize(row.content_id)
        : 'other'
    events.push({
      contentId,
      movie,
      watchedAt: validTime ? Number(row.watched_at) : 0,
      deleted,
      // Distinguish full pages of episodes marked together. Only the digest is persisted.
      ...(!movie && !delta
        ? { episodeKey: await digest(JSON.stringify([row.id, row.content_id, row.season, row.episode])) }
        : {}),
      ...(delta ? { eventId: last } : {}),
    })
  }
  return events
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
    const response = nuvioRecord(
      await nuvioRequest('refresh', { refresh_token: connection.refresh }),
      'nuvio:refresh:invalid_response',
    )
    const { access_token: access, refresh_token: refresh } = response
    if (!validToken(access)) throw NuvioError.session('nuvio:refresh:invalid_access_token')
    if (!validToken(refresh)) throw NuvioError.session('nuvio:refresh:invalid_refresh_token')
    if (response.user && nuvioRecord(response.user, 'nuvio:refresh:invalid_response').id !== user)
      throw NuvioError.session('nuvio:refresh:account_mismatch')
    connection.access = access
    connection.refresh = refresh
    connection.expires = expiry(access, response.expires_in)
    await save(await seal(key, owner, connection))
  }
  const expired = connection.expires <= Date.now() + 60_000
  if (expired) await refreshSession()
  const current = await selected(connection.access, index).catch(async (error) => {
    // A successful profile listing with a missing slot is not an auth failure.
    // Do not consume a single-use grant for that response.
    if (
      expired ||
      !(error instanceof NuvioError) ||
      (error.diagnostic !== 'nuvio:profiles:http_401' && error.diagnostic !== 'nuvio:profiles:http_403')
    )
      throw error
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
      if (!isCursor(cursor)) throw NuvioError.incomplete('nuvio:cursor:invalid_response')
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
