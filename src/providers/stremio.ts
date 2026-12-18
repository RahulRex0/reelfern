import { inspectStremioProfileFailure } from './stremio-profile-error'
import {
  type StremioDiagnostic,
  StremioError,
  stremioRecord,
  stremioRequest,
  stremioUser,
  validStremioId,
  validStremioKey,
} from '../shared/stremio'

export { StremioError }
export const STREMIO_PAGE_SIZE = 80
const maxEntries = 10000
const encoder = new TextEncoder()
const aad = (owner: string) => encoder.encode(`stremio:v1:${owner}`)
interface Connection {
  authKey: string
  profileId: string
  parent: string | null
}
export type StremioMeta = { id: string; modified: number }
export type StremioEvent = StremioMeta & { movie: boolean; watched: boolean; watchedAt: number }

export function stremioEnabled(env: Env): boolean {
  return env.FIXTURES !== 'local' && /^[0-9a-f]{64}$/i.test(env.HISTORY_ENCRYPTION_KEY ?? '')
}

async function key(env: Env) {
  if (!stremioEnabled(env)) throw new StremioError('credentials', 0, 'stremio:session:disabled')
  const hex = env.HISTORY_ENCRYPTION_KEY ?? ''
  const bytes = Uint8Array.from(hex.match(/../g) ?? [], (b) => Number.parseInt(b, 16))
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

async function seal(secret: CryptoKey, owner: string, connection: Connection) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(owner) },
    secret,
    encoder.encode(JSON.stringify(connection)),
  )
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(encrypted)))
}

async function open(secret: CryptoKey, owner: string, sealed: string): Promise<Connection> {
  let diagnostic: StremioDiagnostic = 'stremio:session:invalid_encoding'
  try {
    const bytes = Uint8Array.from(atob(sealed), (char) => char.charCodeAt(0))
    diagnostic = 'stremio:session:decrypt_failed'
    const result = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: aad(owner) },
      secret,
      bytes.slice(12),
    )
    diagnostic = 'stremio:session:invalid_json'
    const session = JSON.parse(new TextDecoder().decode(result))
    if (!session || typeof session !== 'object' || Array.isArray(session))
      throw new StremioError('credentials', 0, 'stremio:session:invalid_shape')
    return session
  } catch (error) {
    if (error instanceof StremioError) throw error
    throw new StremioError('credentials', 0, diagnostic)
  }
}

async function verify(authKey: string, profileId: string) {
  if (authKey == null) throw new StremioError('credentials', 0, 'stremio:session:missing_key')
  if (!validStremioKey(authKey)) throw new StremioError('credentials', 0, 'stremio:session:invalid_key')
  if (profileId == null) throw new StremioError('credentials', 0, 'stremio:session:missing_profile_id')
  if (!validStremioId(profileId))
    throw new StremioError('credentials', 0, 'stremio:session:invalid_profile_id')
  // A locally supplied profileId never chooses the datastore. The provider must
  // confirm that this exact key is authenticated as that specific profile.
  const user = stremioUser(
    await stremioRequest('user', { type: 'GetUser', authKey }, inspectStremioProfileFailure),
  )
  if (user.primary !== profileId) throw new StremioError('credentials', 0, 'stremio:user:profile_mismatch')
  if (user.profiles[0].locked) throw new StremioError('locked', 0, 'stremio:user:locked')
  return { name: user.profiles[0].name, parent: user.parent }
}

export async function connectStremio(env: Env, owner: string, authKey: string, profileId: string) {
  const secret = await key(env)
  const { name, parent } = await verify(authKey, profileId)
  return { name, sealed: await seal(secret, owner, { authKey, profileId, parent }) }
}

function supported(id: string) {
  return /^tt\d{7,10}$/.test(id) || (/^tmdb:[1-9]\d{0,9}$/.test(id) && Number(id.slice(5)) <= 2147483647)
}

function timestamp(raw: unknown, diagnostic: StremioDiagnostic): number {
  const time = typeof raw === 'string' && /^\d{4}-\d\d-\d\dT/.test(raw) ? Date.parse(raw) : raw
  if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0 || time > 8.64e15)
    throw new StremioError('incomplete', 0, diagnostic)
  return time
}

// Stremio Core defines watched() as state.timesWatched > 0. Removed and temporary
// items can still be watched. Progress, a bookmark or a stale flaggedWatched cannot prove completion.
function parseItem(value: unknown, expected: ReadonlySet<string>): StremioEvent {
  const row = stremioRecord(value, 'stremio:get:invalid_item')
  const id = row._id
  if (id == null) throw new StremioError('incomplete', 0, 'stremio:get:missing_id')
  if (typeof id !== 'string') throw new StremioError('incomplete', 0, 'stremio:get:invalid_id')
  if (!expected.has(id)) throw new StremioError('incomplete', 0, 'stremio:get:unexpected_id')
  if (row.type == null) throw new StremioError('incomplete', 0, 'stremio:get:missing_type')
  if (typeof row.type !== 'string' || !row.type)
    throw new StremioError('incomplete', 0, 'stremio:get:invalid_type')
  if (row._mtime == null) throw new StremioError('incomplete', 0, 'stremio:get:missing_mtime')
  const modified = timestamp(row._mtime, 'stremio:get:invalid_mtime')
  if (row.type !== 'movie') return { id, modified, movie: false, watched: false, watchedAt: 0 }
  if (row.state == null) throw new StremioError('incomplete', 0, 'stremio:get:missing_state')
  const state = stremioRecord(row.state, 'stremio:get:invalid_state')
  const count = state.timesWatched
  if (count == null) throw new StremioError('incomplete', 0, 'stremio:get:missing_watched_count')
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
    throw new StremioError('incomplete', 0, 'stremio:get:invalid_watched_count')
  const watched = count > 0
  const watchedAt = !watched
    ? 0
    : state.lastWatched == null || state.lastWatched === ''
      ? modified
      : timestamp(state.lastWatched, 'stremio:get:invalid_last_watched')
  return { id, modified, movie: true, watched, watchedAt }
}

async function verifiedKey(env: Env, owner: string, sealed: string) {
  const { authKey, profileId, parent } = await open(await key(env), owner, sealed)
  const current = await verify(authKey, profileId)
  if (parent !== current.parent) throw new StremioError('credentials', 0, 'stremio:user:parent_mismatch')
  return authKey
}

// The optional check uses the linked profile's own key. Never request an
// update of the collection or enumerate other profiles' add-ons.
export async function stremioAddons(env: Env, owner: string, sealed: string) {
  const authKey = await verifiedKey(env, owner, sealed)
  const { addons } = stremioRecord(await stremioRequest('addons', { authKey, update: false }))
  if (!Array.isArray(addons)) throw new StremioError('incomplete')
  return addons.map((addon) => stremioRecord(addon).transportUrl)
}

/** Revalidate the session, read the modification index, then request bounded changed ID groups only. */
export async function resumeStremio(env: Env, owner: string, sealed: string) {
  const authKey = await verifiedKey(env, owner, sealed)
  const collection = { authKey, collection: 'libraryItem' }
  return {
    async meta(): Promise<StremioMeta[]> {
      const rows = await stremioRequest('meta', collection)
      if (!Array.isArray(rows)) throw new StremioError('incomplete', 0, 'stremio:meta:invalid_list')
      if (rows.length > maxEntries) throw new StremioError('incomplete', 0, 'stremio:meta:too_many_rows')
      // The index can repeat an ID. Keep its first position for paging, but
      // compare the newest modification with the saved index on every sync.
      const latest = new Map<string, number>()
      for (const pair of rows) {
        if (!Array.isArray(pair)) throw new StremioError('incomplete', 0, 'stremio:meta:invalid_pair')
        if (pair.length !== 2) throw new StremioError('incomplete', 0, 'stremio:meta:invalid_pair_length')
        const [id, mtime] = pair
        if (id == null) throw new StremioError('incomplete', 0, 'stremio:meta:missing_id')
        if (typeof id !== 'string') throw new StremioError('incomplete', 0, 'stremio:meta:invalid_id')
        if (!supported(id)) continue
        if (mtime == null) throw new StremioError('incomplete', 0, 'stremio:meta:missing_mtime')
        const modified = timestamp(mtime, 'stremio:meta:invalid_mtime')
        const previous = latest.get(id)
        if (previous === undefined || modified > previous) latest.set(id, modified)
      }
      return Array.from(latest, ([id, modified]) => ({ id, modified }))
    },
    async get(ids: string[]): Promise<StremioEvent[]> {
      const expected = new Set(ids)
      if (!ids.length) throw new StremioError('incomplete', 0, 'stremio:get:empty_request')
      if (ids.length > STREMIO_PAGE_SIZE)
        throw new StremioError('incomplete', 0, 'stremio:get:request_too_large')
      if (expected.size !== ids.length)
        throw new StremioError('incomplete', 0, 'stremio:get:duplicate_request_id')
      if (!ids.every(supported)) throw new StremioError('incomplete', 0, 'stremio:get:unsupported_request_id')
      const data = await stremioRequest('get', { ...collection, ids, all: false })
      if (!Array.isArray(data)) throw new StremioError('incomplete', 0, 'stremio:get:invalid_list')
      if (data.length < ids.length || data.length > maxEntries)
        throw new StremioError('incomplete', 0, 'stremio:get:count_mismatch')
      // Stremio can return several revisions for one ID. An older watch must
      // never undo a newer unwatch, even when records arrive out of order.
      const latest = new Map<string, StremioEvent>()
      const conflicts = new Set<string>()
      for (const row of data) {
        const event = parseItem(row, expected)
        const prior = latest.get(event.id)
        if (!prior || event.modified > prior.modified) {
          latest.set(event.id, event)
          conflicts.delete(event.id)
        } else if (
          event.modified === prior.modified &&
          (event.movie !== prior.movie || event.watched !== prior.watched || event.watchedAt !== prior.watchedAt)
        ) {
          conflicts.add(event.id)
        }
      }
      // Require complete coverage. A duplicate cannot stand in for a missing
      // item, and conflicting latest revisions cannot safely change a watch.
      return ids.map((id) => {
        const event = latest.get(id)
        if (!event || conflicts.has(id)) throw new StremioError('incomplete', 0, 'stremio:get:duplicate_id')
        return event
      })
    },
  }
}
