import { day, mutationBudget, spend, tt } from '../server/common'
import { parseImdbProfile } from './imdb'
import { confirmRemovals, reconcilePage, SourceDelay } from './reconcile'
import { beginTrakt, disconnectTrakt, finishTrakt, readTrakt, traktEnabled } from './trakt'

export { SourceDelay }

declare global {
  interface Env {
    TRAKT_CLIENT_ID?: string
    TRAKT_ENCRYPTION_KEY?: string
  }
}

const privacy = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' }
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: privacy })

/** Called by the authenticated settings router after its session and CSRF checks. */
export async function sourceApi(
  path: string,
  request: Request,
  env: Env,
  profile: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const url = new URL(request.url)
  if (path === '/api/trakt/callback' && request.method === 'GET') {
    const connected = await finishTrakt(env, profile, url).catch(() => false)
    return new Response(null, {
      status: 303,
      headers: { ...privacy, Location: `/configure?trakt=${connected ? 'connected' : 'error'}` },
    })
  }
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
  if (path === '/api/imdb') {
    const parsed = parseImdbProfile(body.id)
    if (!parsed && body.id !== '')
      return json({ error: 'Enter an IMDb profile ID or profile or ratings link.' }, 400)
    const imdb = parsed?.id ?? null
    await env.DB.prepare(`INSERT INTO source_accounts(profile,imdb) VALUES(?,?)
      ON CONFLICT(profile) DO UPDATE SET imdb=excluded.imdb`)
      .bind(profile, imdb)
      .run()
    return json({ imdb, automatic: false, message: 'Automatic IMDb sync unavailable' })
  }
  if (path === '/api/trakt/connect') {
    if (!traktEnabled(env)) return json({ error: 'Trakt is disabled on this server.' }, 503)
    if (url.protocol !== 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
      return json({ error: 'Trakt requires a registered HTTPS callback.' }, 400)
    return json({ url: await beginTrakt(env, profile, url.origin) })
  }
  if (path === '/api/trakt/disconnect') {
    const revoked = await disconnectTrakt(env, profile)
    return json({ ok: true, revoked })
  }
  if (path === '/api/removals') {
    const ids = body.ids
    if (
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > 50 ||
      ids.some((id) => typeof id !== 'string' || !tt.test(id))
    )
      return json({ error: 'Select up to 50 pending removals.' }, 400)
    await confirmRemovals(env.DB, profile, 'trakt', ids)
    return json({ ok: true })
  }
  return json({ error: 'Unknown source action.' }, 404)
}

export async function sourceStatus(env: Env, profile: string) {
  const result = await env.DB.batch([
    env.DB.prepare(
      'SELECT imdb,tokens IS NOT NULL AS connected,error FROM source_accounts WHERE profile=?',
    ).bind(profile),
    env.DB.prepare(
      "SELECT id FROM source_removals WHERE profile=? AND source='trakt' ORDER BY id LIMIT 50",
    ).bind(profile),
  ])
  const row = result[0].results[0] as
    | { imdb: string | null; connected: number; error: string | null }
    | undefined
  return {
    imdb: row?.imdb ?? null,
    traktEnabled: traktEnabled(env),
    traktConnected: Boolean(row?.connected),
    removals: (result[1].results as { id: string }[]).map((item) => item.id),
    sourceError: row?.error ?? undefined,
  }
}

/** IMDb is deliberately absent until an authorized ratings API is available. */
export async function syncPage(env: Env, profile: string, job: string): Promise<boolean> {
  if (!traktEnabled(env)) return true
  const account = await env.DB.prepare(
    'SELECT resume_at FROM source_accounts WHERE profile=? AND tokens IS NOT NULL',
  )
    .bind(profile)
    .first<{ resume_at: number }>()
  if (!account) return true
  if (account.resume_at > Date.now()) throw new SourceDelay(account.resume_at - Date.now())
  return reconcilePage(env.DB, profile, job, {
    source: 'trakt',
    read: (cursor) => readTrakt(env, profile, cursor),
    reserveWrites: (cost) => cost <= mutationBudget && spend(env, 'mutations', mutationBudget, day, cost),
  })
}
