import {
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
  if (!stremioEnabled(env)) throw new StremioError('credentials')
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
  try {
    const bytes = Uint8Array.from(atob(sealed), (char) => char.charCodeAt(0))
    const result = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: aad(owner) },
      secret,
      bytes.slice(12),
    )
    return JSON.parse(new TextDecoder().decode(result))
  } catch {
    throw new StremioError('credentials')
  }
}

async function verify(authKey: string, profileId: string) {
  if (!validStremioKey(authKey) || !validStremioId(profileId)) throw new StremioError('credentials')
  // A locally supplied profileId never chooses the datastore. The provider must
  // confirm that this exact key is authenticated as that specific profile.
  const user = stremioUser(await stremioRequest('user', { authKey }))
  if (user.primary !== profileId) throw new StremioError('credentials')
  if (user.profiles[0].locked) throw new StremioError('locked')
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

function timestamp(raw: unknown): number {
  const time = typeof raw === 'string' && /^\d{4}-\d\d-\d\dT/.test(raw) ? Date.parse(raw) : raw
  if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0 || time > 8.64e15)
    throw new StremioError('incomplete')
  return time
}

// Stremio Core defines watched() as state.timesWatched > 0. Removed and temporary
// items can still be watched. Progress, a bookmark or a stale flaggedWatched cannot prove completion.
function parseItem(value: unknown, expected: Set<string>): StremioEvent {
  const row = stremioRecord(value)
  const id = row._id
  if (typeof id !== 'string' || !expected.delete(id) || typeof row.type !== 'string' || !row.type)
    throw new StremioError('incomplete')
  const modified = timestamp(row._mtime)
  if (row.type !== 'movie') return { id, modified, movie: false, watched: false, watchedAt: 0 }
  const state = stremioRecord(row.state)
  const count = state.timesWatched
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
    throw new StremioError('incomplete')
  const watched = count > 0
  const watchedAt = !watched
    ? 0
    : state.lastWatched == null || state.lastWatched === ''
      ? modified
      : timestamp(state.lastWatched)
  return { id, modified, movie: true, watched, watchedAt }
}

/** Revalidate the session, read the modification index, then request bounded changed ID groups only. */
export async function resumeStremio(env: Env, owner: string, sealed: string) {
  const { authKey, profileId, parent } = await open(await key(env), owner, sealed)
  const current = await verify(authKey, profileId)
  if (parent !== current.parent) throw new StremioError('credentials')
  const collection = { authKey, collection: 'libraryItem' }
  return {
    async meta(): Promise<StremioMeta[]> {
      const rows = await stremioRequest('meta', collection)
      if (!Array.isArray(rows) || rows.length > maxEntries) throw new StremioError('incomplete')
      const meta: StremioMeta[] = []
      const seen = new Set<string>()
      for (const pair of rows) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string')
          throw new StremioError('incomplete')
        const [id, mtime] = pair
        if (!supported(id)) continue
        if (seen.has(id)) throw new StremioError('incomplete')
        seen.add(id)
        meta.push({ id, modified: timestamp(mtime) })
      }
      return meta
    },
    async get(ids: string[]): Promise<StremioEvent[]> {
      const expected = new Set(ids)
      if (
        !ids.length ||
        ids.length > STREMIO_PAGE_SIZE ||
        expected.size !== ids.length ||
        !ids.every(supported)
      )
        throw new StremioError('incomplete')
      const data = await stremioRequest('get', { ...collection, ids, all: false })
      if (!Array.isArray(data) || data.length !== ids.length) throw new StremioError('incomplete')
      return data.map((row) => parseItem(row, expected))
    },
  }
}
