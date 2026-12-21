import { day, mutationBudget, spend, sql, tt } from '../server/common'
import { parseImdbProfile } from './imdb'
import { confirmRemovals, reconcilePage, SourceDelay } from './reconcile'
import { beginTrakt, disconnectTrakt, finishTrakt, readTrakt, traktEnabled } from './trakt'
import { checkTrakt } from './trakt-check'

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
    if (body.history !== undefined && typeof body.history !== 'boolean')
      return json({ error: 'Choose whether to sync movie watch history.' }, 400)
    return json({ url: await beginTrakt(env, profile, url.origin, body.history === true) })
  }
  if (path === '/api/trakt/test') {
    if (!traktEnabled(env)) return json({ error: 'Trakt is disabled on this server.' }, 503)
    const result = await checkTrakt(env, profile)
    return 'error' in result ? json({ error: result.error }, result.status) : json(result)
  }
  if (path === '/api/trakt/history') {
    const { enabled } = body
    if (typeof enabled !== 'boolean')
      return json({ error: 'Choose whether to sync movie watch history.' }, 400)
    if (enabled && !traktEnabled(env)) return json({ error: 'Trakt is disabled on this server.' }, 503)
    // A pending callback must not silently undo a newer consent change.
    const [updated] = await env.DB.batch([
      sql(
        env,
        `UPDATE source_accounts SET trakt_history=?1,history_synced_at=NULL,history_total=NULL,history_error=NULL,
         pending_history=0,state_hash=NULL,verifier=NULL,callback=NULL,state_until=NULL,exchanging=0
         WHERE profile=?2 AND trakt_history<>?1 AND (?1=0 OR tokens IS NOT NULL)`,
        Number(enabled),
        profile,
      ),
      sql(
        env,
        'UPDATE profiles SET revision=revision+1,next_due=0,retry_at=NULL,error=NULL WHERE id=? AND changes()=1',
        profile,
      ),
      sql(
        env,
        "DELETE FROM history_watches WHERE profile=? AND source='trakt' AND ?=0 AND changes()=1",
        profile,
        Number(enabled),
      ),
    ])
    if (!updated.meta.changes) return json({ error: 'Check your Trakt connection and try again.' }, 409)
    return json({ ok: true })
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

export async function sourceStatus(
  env: Env,
  profile: string,
  syncingHistory = false,
  syncingRatings = false,
) {
  const result = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT imdb,tokens IS NOT NULL AS connected,error,ratings_synced_at,ratings_total,
       trakt_history,history_synced_at,history_total,history_error
       FROM source_accounts WHERE profile=?`,
    ).bind(profile),
    env.DB.prepare(
      "SELECT id FROM source_removals WHERE profile=? AND source='trakt' ORDER BY id LIMIT 50",
    ).bind(profile),
    sql(
      env,
      `SELECT count(DISTINCT coalesce(w.id,w.content_id)) watched,
         count(DISTINCT coalesce(w.id,w.content_id)) FILTER (WHERE m.data IS NULL) pending
       FROM history_watches w LEFT JOIN movies m ON m.id=w.id
       WHERE w.profile=? AND w.source='trakt'`,
      profile,
    ),
  ])
  const row = result[0].results[0] as
    | {
        imdb: string | null
        connected: number
        error: string | null
        ratings_synced_at: number | null
        ratings_total: number | null
        trakt_history: number
        history_synced_at: number | null
        history_total: number | null
        history_error: string | null
      }
    | undefined
  return {
    imdb: row?.imdb ?? null,
    traktEnabled: traktEnabled(env),
    traktConnected: Boolean(row?.connected),
    traktRatings: {
      lastSync: row?.ratings_synced_at ?? null,
      total: row?.ratings_total ?? null,
      syncing: syncingRatings,
    },
    traktHistory: {
      enabled: Boolean(row?.trakt_history),
      watched: Number(result[2].results[0].watched),
      pending: Number(result[2].results[0].pending),
      lastSync: row?.history_synced_at ?? null,
      total: row?.history_total ?? null,
      error: row?.history_error ?? null,
      syncing: syncingHistory,
    },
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
