import { SourceDelay, SourceUnavailable, type RatingsPage } from './reconcile'
import { check, sql, tt } from '../server/common'
import { validTmdbId } from './tmdb'

const oauth = 'https://auth.trakt.tv/oauth/'
const ratingsUrl = 'https://api.trakt.tv/users/me/ratings/movies'
const encoder = new TextEncoder()
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const base64url = (bytes: Uint8Array) =>
  base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)))
const hash = async (value: string) =>
  base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))))

interface Settings {
  client: string
  key: CryptoKey
}

interface Tokens {
  access: string
  refresh: string
  expires: number
  callback: string
}

export function traktEnabled(env: Env) {
  return Boolean(
    env.FIXTURES !== 'local' && env.TRAKT_CLIENT_ID && /^[\da-f]{64}$/i.test(env.TRAKT_ENCRYPTION_KEY ?? ''),
  )
}

async function settings(env: Env): Promise<Settings> {
  if (!traktEnabled(env)) throw new SourceUnavailable('credentials')
  const hex = env.TRAKT_ENCRYPTION_KEY ?? ''
  const bytes = Uint8Array.from(hex.match(/../g) ?? [], (item) => Number.parseInt(item, 16))
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
  return { client: env.TRAKT_CLIENT_ID ?? '', key }
}

async function seal(config: Settings, owner: string, value: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(owner) },
    config.key,
    encoder.encode(value),
  )
  return base64(iv) + base64(new Uint8Array(encrypted))
}

async function open(config: Settings, owner: string, value: string) {
  const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0))
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: encoder.encode(owner) },
    config.key,
    bytes.slice(12),
  )
  return new TextDecoder().decode(plain)
}

async function request(config: Settings, url: string, params?: Record<string, string>, access?: string) {
  const headers = new Headers({
    'User-Agent': 'ReelFern/1.0.0',
    'trakt-api-key': config.client,
    'trakt-api-version': '2',
    'content-type': 'application/json',
  })
  if (access) headers.set('authorization', `Bearer ${access}`)
  const result = await fetch(url, {
    method: params ? 'POST' : 'GET',
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(9000),
    body: params ? JSON.stringify({ ...params, client_id: config.client }) : undefined,
  })
  if (!result.ok) await result.body?.cancel()
  if (result.status === 429 || result.status >= 500) {
    const after = result.headers.get('Retry-After') ?? ''
    const ms = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now()
    throw new SourceDelay(Number.isFinite(ms) ? Math.max(0, ms) : 0)
  }
  if (result.status === 401 || (result.status === 400 && params)) throw new SourceUnavailable('credentials')
  if (!result.ok) throw new SourceUnavailable('access')
  return result
}

async function boundedJson(
  response: Response,
  limit: number,
  oversized: 'incomplete' | 'size' = 'incomplete',
): Promise<unknown> {
  if (!response.body) throw new SourceUnavailable('incomplete')
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel()
    throw new SourceUnavailable(oversized)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    bytes += chunk.value.byteLength
    if (bytes > limit) {
      await reader.cancel()
      throw new SourceUnavailable(oversized)
    }
    text += decoder.decode(chunk.value, { stream: true })
  }
  try {
    return JSON.parse(text + decoder.decode())
  } catch {
    throw new SourceUnavailable('incomplete')
  }
}

async function exchange(config: Settings, callback: string, grant: Record<string, string>) {
  const response = await request(config, `${oauth}token`, { ...grant, redirect_uri: callback })
  const raw = await boundedJson(response, 32 * 1024)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SourceUnavailable('credentials')
  const { access_token, refresh_token, expires_in, created_at } = raw as {
    access_token: string
    refresh_token: string
    expires_in: number
    created_at: number
  }
  if (
    !access_token ||
    !refresh_token ||
    typeof access_token !== 'string' ||
    typeof refresh_token !== 'string' ||
    access_token.length > 4096 ||
    refresh_token.length > 4096 ||
    !Number.isSafeInteger(expires_in) ||
    expires_in <= 0 ||
    !Number.isSafeInteger(created_at)
  )
    throw new SourceUnavailable('credentials')
  return { access: access_token, refresh: refresh_token, expires: (created_at + expires_in) * 1000, callback }
}

export async function beginTrakt(env: Env, profile: string, origin: string, history = false) {
  const config = await settings(env)
  const callback = `${origin}/api/trakt/callback`
  const state = random()
  const verifier = random()
  const params = new URLSearchParams({
    client_id: config.client,
    response_type: 'code',
    redirect_uri: callback,
    state,
    code_challenge_method: 'S256',
    code_challenge: await hash(verifier),
  })
  // A cancelled authorization must not change the scope of an existing connection.
  const result =
    await env.DB.prepare(`INSERT INTO source_accounts(profile,state_hash,verifier,state_until,callback,pending_history)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(profile) DO UPDATE SET state_hash=excluded.state_hash,verifier=excluded.verifier,
    state_until=excluded.state_until,callback=excluded.callback,pending_history=excluded.pending_history,exchanging=0
    WHERE trakt_history=0 OR excluded.pending_history=1`)
      .bind(
        profile,
        await hash(state),
        await seal(config, `verifier:${profile}`, verifier),
        Date.now() + 600_000,
        callback,
        Number(history),
      )
      .run()
  check(result.meta.changes, 'Turn off Trakt watch history before connecting ratings only.', 409)
  return `${oauth}authorize?${params}`
}

export async function finishTrakt(env: Env, profile: string, url: URL) {
  const config = await settings(env)
  const state = url.searchParams.get('state')
  const code = url.searchParams.get('code')
  if (state?.length !== 43 || !code || code.length > 2048 || url.searchParams.has('error')) return false
  const digest = await hash(state)
  const callback = `${url.origin}/api/trakt/callback`
  // Claim once before exchanging the code. Disconnect and a new sign-in invalidate this operation.
  const row = await env.DB.prepare(`UPDATE source_accounts SET exchanging=1
    WHERE profile=? AND state_hash=? AND callback=? AND state_until>? AND exchanging=0 RETURNING verifier`)
    .bind(profile, digest, callback, Date.now())
    .first<{ verifier: string }>()
  if (!row) return false
  const verifier = await open(config, `verifier:${profile}`, row.verifier)
  const tokens = await exchange(config, callback, {
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
  })
  const result = await env.DB.batch([
    env.DB.prepare(`UPDATE source_accounts SET tokens=?,verifier=NULL,state_hash=NULL,callback=NULL,state_until=NULL,
      trakt_history=pending_history,pending_history=0,history_error=NULL,history_synced_at=NULL,history_total=NULL,
      ratings_synced_at=NULL,ratings_total=NULL,test_after=0,
      exchanging=0,error=NULL,resume_at=0,refreshing_until=0 WHERE profile=? AND state_hash=? AND exchanging=1`).bind(
      await seal(config, `tokens:${profile}`, JSON.stringify(tokens)),
      profile,
      digest,
    ),
    env.DB.prepare(
      'UPDATE profiles SET revision=revision+1,next_due=0,retry_at=NULL,error=NULL WHERE id=? AND changes()=1',
    ).bind(profile),
    env.DB.prepare("DELETE FROM source_runs WHERE profile=? AND source='trakt' AND changes()=1").bind(
      profile,
    ),
  ])
  return result[0].meta.changes === 1
}

export async function disconnectTrakt(env: Env, profile: string) {
  // Erase local access before trying network revocation. A failed revoke never re-enables sync.
  const result = await env.DB.batch([
    env.DB.prepare('SELECT tokens FROM source_accounts WHERE profile=?').bind(profile),
    env.DB.prepare(`UPDATE source_accounts SET tokens=NULL,state_hash=NULL,verifier=NULL,callback=NULL,state_until=NULL,
      trakt_history=0,pending_history=0,history_synced_at=NULL,history_total=NULL,history_error=NULL,
      ratings_synced_at=NULL,ratings_total=NULL,test_after=0,
      exchanging=0,refreshing_until=0,resume_at=0,error=NULL WHERE profile=?`).bind(profile),
    env.DB.prepare("DELETE FROM history_watches WHERE profile=? AND source='trakt'").bind(profile),
    env.DB.prepare("DELETE FROM source_runs WHERE profile=? AND source='trakt'").bind(profile),
    env.DB.prepare(
      'UPDATE profiles SET revision=revision+1,next_due=0,retry_at=NULL,error=NULL WHERE id=?',
    ).bind(profile),
  ])
  const value = (result[0].results[0] as { tokens: string | null } | undefined)?.tokens
  if (typeof value !== 'string') return true
  try {
    const config = await settings(env)
    const { access } = JSON.parse(await open(config, `tokens:${profile}`, value)) as Tokens
    await request(config, `${oauth}revoke`, { token: access })
    return true
  } catch {
    return false
  }
}

async function accessToken(env: Env, profile: string, config: Settings, encrypted: string) {
  let tokens: Tokens
  try {
    tokens = JSON.parse(await open(config, `tokens:${profile}`, encrypted)) as Tokens
  } catch {
    throw new SourceUnavailable('credentials')
  }
  const now = Date.now()
  if (tokens.expires > now + 60_000) return { access: tokens.access, encrypted }
  // The provider issues single-use refresh tokens. Only one job may consume a token.
  const lease = await env.DB.prepare(`UPDATE source_accounts SET refreshing_until=?
    WHERE profile=? AND tokens=? AND refreshing_until<=?`)
    .bind(now + 30_000, profile, encrypted, now)
    .run()
  if (!lease.meta.changes) throw new SourceDelay(30_000)
  const next = await exchange(config, tokens.callback, {
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh,
  })
  const rotated = await seal(config, `tokens:${profile}`, JSON.stringify(next))
  const saved = await env.DB.prepare(
    'UPDATE source_accounts SET tokens=?,refreshing_until=0 WHERE profile=? AND tokens=?',
  )
    .bind(rotated, profile, encrypted)
    .run()
  if (!saved.meta.changes) throw new SourceUnavailable('credentials')
  return { access: next.access, encrypted: rotated }
}

interface TraktItem {
  type: string
  rated_at: string
  rating: number
  movie?: { ids?: { imdb?: string } }
}

export async function readTrakt(
  env: Env,
  profile: string,
  cursor: string | null,
  authorized?: () => void,
): Promise<RatingsPage> {
  const config = await settings(env)
  const encrypted = await sql(
    env,
    'SELECT tokens FROM source_accounts WHERE profile=?',
    profile,
  ).first<string>('tokens')
  if (!encrypted) throw new SourceUnavailable('credentials')
  const page = Number(cursor ?? '1')
  const response = await request(
    config,
    `${ratingsUrl}?page=${page}&limit=100`,
    undefined,
    (await accessToken(env, profile, config, encrypted)).access,
  )
  const number = (key: string) => {
    const header = response.headers.get(`X-Pagination-${key}`) ?? ''
    return /^\d+$/.test(header) ? Number(header) : NaN
  }
  const total = number('Item-Count')
  const pages = number('Page-Count')
  const limit = number('Limit')
  const rows = (await boundedJson(response, 256 * 1024)) as TraktItem[]
  if (response.status === 200 && Array.isArray(rows)) authorized?.()
  if (
    !Array.isArray(rows) ||
    response.status !== 200 ||
    limit < 1 ||
    limit > 100 ||
    !Number.isInteger(limit) ||
    !Number.isSafeInteger(total) ||
    page !== number('Page') ||
    (total === 0
      ? page !== 1 || ![0, 1].includes(pages)
      : page > pages || pages !== Math.ceil(total / limit)) ||
    rows.length !== Math.min(limit, total - (page - 1) * limit)
  )
    throw new SourceUnavailable('incomplete')
  return {
    total,
    next: page < pages ? String(page + 1) : null,
    items: rows.map((row) => {
      const id = row?.movie?.ids?.imdb
      if (
        row?.type !== 'movie' ||
        !id ||
        typeof row.rated_at !== 'string' ||
        !Number.isFinite(Date.parse(row.rated_at))
      )
        throw new SourceUnavailable('incomplete')
      return { id, score: row.rating, date: row.rated_at.slice(0, 10), kind: 'movie' }
    }),
  }
}

interface WatchedMovie {
  plays: number
  last_watched_at: string
  movie?: { ids?: { imdb?: string | null; tmdb?: number | null; trakt?: number } }
}

// The full watched endpoint returns one entry per movie. The paginated
// minimal variant omits the external IDs needed for library matching.
export async function readTraktHistory(env: Env, profile: string, authorized?: () => void) {
  // Read consent and the grant together so a new ratings-only grant cannot
  // be picked up by a history job started under the old connection.
  const config = await settings(env)
  const encrypted = await sql(
    env,
    'SELECT tokens FROM source_accounts WHERE profile=? AND trakt_history=1 AND resume_at<=?',
    profile,
    Date.now(),
  ).first<string>('tokens')
  if (!encrypted) return null
  const grant = await accessToken(env, profile, config, encrypted)
  // Renewal can outlast an opt-out. Keep the rotated grant for ratings but
  // only request watches if this same grant still has history enabled.
  const allowed = await sql(
    env,
    'SELECT 1 FROM source_accounts WHERE profile=? AND tokens=? AND trakt_history=1 AND resume_at<=?',
    profile,
    grant.encrypted,
    Date.now(),
  ).first()
  if (!allowed) return null
  const response = await request(
    config,
    'https://api.trakt.tv/users/me/watched/movies',
    undefined,
    grant.access,
  )
  const rows = (await boundedJson(response, 4 * 1024 * 1024, 'size')) as WatchedMovie[]
  if (response.status === 200 && Array.isArray(rows)) authorized?.()
  const total = response.headers.get('X-Pagination-Item-Count')
  const page = response.headers.get('X-Pagination-Page')
  const pages = response.headers.get('X-Pagination-Page-Count')
  if (
    !Array.isArray(rows) ||
    response.status !== 200 ||
    (page !== null && page !== '1') ||
    (pages !== null && pages !== '1' && !(pages === '0' && rows.length === 0)) ||
    (total !== null && total !== String(rows.length))
  )
    throw new SourceUnavailable('incomplete')
  if (rows.length > 10_000) throw new SourceUnavailable('size')
  const watches = new Map<string, number>()
  for (const row of rows) {
    const ids = row?.movie?.ids
    const date = row?.last_watched_at
    const watchedAt = Date.parse(date)
    if (
      !ids ||
      !Number.isSafeInteger(row.plays) ||
      row.plays < 1 ||
      typeof date !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(date) ||
      !Number.isFinite(watchedAt) ||
      new Date(watchedAt).toISOString().slice(0, 10) !== date.slice(0, 10)
    )
      throw new SourceUnavailable('incomplete')
    const contentId =
      typeof ids.imdb === 'string' && tt.test(ids.imdb)
        ? ids.imdb
        : validTmdbId(ids.tmdb)
          ? `tmdb:${ids.tmdb}`
          : null
    if (!contentId) {
      // Some Trakt titles have no external IDs yet. Recheck on the next sync.
      if (ids.imdb == null && ids.tmdb == null && Number.isSafeInteger(ids.trakt) && Number(ids.trakt) > 0)
        continue
      throw new SourceUnavailable('incomplete')
    }
    const previous = watches.get(contentId)
    if (previous === undefined || watchedAt > previous) watches.set(contentId, watchedAt)
  }
  return { watches, total: rows.length }
}
