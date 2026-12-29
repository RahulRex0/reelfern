import { connectNuvio, nuvioEnabled, NuvioError, PAGE_SIZE, type NuvioEvent } from '../providers/nuvio'
import {
  connectStremio,
  resumeStremio,
  STREMIO_PAGE_SIZE,
  stremioEnabled,
  StremioError,
} from '../providers/stremio'
import nuvioDiagnostics from '../shared/nuvio-diagnostics.json'
import { readTraktHistory, traktEnabled } from '../providers/trakt'
import { SourceDelay, SourceUnavailable } from '../providers/reconcile'
import stremioDiagnostics from '../shared/stremio-diagnostics.json'
import type { Status } from '../shared/types'
import { ApiError, check, day, digest, sql, tt, type Job } from './common'
import { recordError } from './errors'
import { resumeSavedNuvio } from './nuvio-save'
import { dirty } from './library'

type HistorySource = 'nuvio' | 'stremio'
type WatchSource = HistorySource | 'trakt'
const enabled = (env: Env, source: HistorySource) =>
  source === 'nuvio' ? nuvioEnabled(env) : stremioEnabled(env)
const interval = day / 2
const hour = day / 24
type HistoryAccount = {
  sealed: string
  staged: number
  unresolved: number
  cursor: number | null
  page: number
  previous_page: string | null
  meta_index: string | null
  attempts: number
}

const refusedProfile =
  'Stremio refused the profile check. Saved watches are preserved. ReelFern will retry automatically.'
const unknownProfileError =
  'Stremio could not verify this profile. Saved watches are preserved. ReelFern will retry automatically.'
const missingProfile =
  'Nuvio could not find the linked profile. Check that the original profile still exists before reconnecting. Saved watches are preserved.'
const expiredRecovery = '[nuvio:refresh:recovery_expired]'

// A fresh sign-in can repair these links. Never offer it to override a PIN,
// provider throttle, pending token save, or ambiguous service failure.
function canReconnect(source: HistorySource, error: unknown) {
  if (typeof error !== 'string') return false
  if (source === 'nuvio' && error.endsWith(expiredRecovery)) return true
  return source === 'nuvio'
    ? /\[nuvio:(?:refresh:(?:refresh_token_not_found|refresh_token_already_used|session_expired|session_not_found|invalid_credentials|http_401)|profiles:(?:missing|profile_mismatch|http_401))\]$/.test(
        error,
      )
    : /\[stremio:user:(?:api_session|http_403_session|http_540_session|http_401)\]$/.test(error)
}

// Never record a provider body, header, status text or thrown message.
const stremioChecks = {
  user: 'profile check',
  meta: 'library index request',
  get: 'library page request',
  link: 'sign-in request',
}
export function stremioDiagnosticMessage(code: unknown): string | null {
  if (typeof code !== 'string') return null
  if (Object.hasOwn(stremioDiagnostics, code))
    return stremioDiagnostics[code as keyof typeof stremioDiagnostics]
  const match = /^stremio:(user|meta|get|link):http_([1-5][0-9]{2})$/.exec(code)
  if (!match || match[2] === '200') return null
  const check = stremioChecks[match[1] as keyof typeof stremioChecks]
  return `The Stremio ${check} returned HTTP ${match[2]}.`
}

async function logStremio(env: Env, phase: 'stremio' | 'stremio:link', error: StremioError) {
  const message = stremioDiagnosticMessage(error.diagnostic)
  const code = message ? error.diagnostic : null
  await recordError(
    env,
    'history',
    phase,
    error,
    code ?? 'stremio:unknown',
    message ?? 'Stremio failed an unknown check.',
  )
  return code
}

async function logNuvio(env: Env, error: NuvioError) {
  const detail = error.sessionCode
  const known = detail && Object.hasOwn(nuvioDiagnostics, detail)
  const code = known ? detail : error.reason === 'credentials' ? 'nuvio:credentials' : error.diagnostic
  await recordError(env, 'history', 'nuvio', error, code, known ? nuvioDiagnostics[detail] : error.message)
  return code
}

// A PIN can change between scheduled checks. Only the explicit PIN pause
// can be rechecked early, never a provider delay or an uncertain lock state.
const pinPause =
  'Sync paused. This Nuvio profile has a PIN. If it is now unlocked, select Refresh to check again. Saved watches are preserved.'
export const recheckNuvioPin = (env: Env, profile: string) =>
  sql(
    env,
    `UPDATE history_accounts SET retry_at=0,next_sync=0
     WHERE profile=? AND source='nuvio' AND claim IS NULL AND error=? AND changes()=1`,
    profile,
    `${pinPause} [nuvio:profile:pin_enabled]`,
  )

function nuvioPause(error: NuvioError, backoff: number) {
  const preserved = 'Saved watches are preserved.'
  const retry = `${preserved} ReelFern will retry automatically.`
  if (error.sessionCode === 'nuvio:refresh:save_failed')
    return { message: `Sync paused while ReelFern saves the renewed session. ${retry}`, wait: backoff }
  if (error.sessionCode === 'nuvio:profiles:missing') return { message: missingProfile, wait: interval }
  // Operator diagnostics are more specific than the user-facing recovery policy.
  if (error.reason === 'credentials')
    return {
      message:
        'Reconnect your Nuvio profile to verify the session. Your saved watches will stay in ReelFern.',
      wait: interval,
    }
  switch (error.diagnostic) {
    case 'nuvio:profile:pin_enabled':
      return { message: pinPause, wait: interval }
    case 'nuvio:profile:temporary_lock':
      return { message: `Sync paused. Nuvio temporarily locked this profile. ${retry}`, wait: 0 }
    case 'nuvio:profile:unknown_lock':
      return {
        message: `Sync paused. Nuvio could not confirm this profile is unlocked. ${retry}`,
        wait: backoff,
      }
    default:
      return { message: `Sync paused. ${retry}`, wait: backoff }
  }
}

// Browser credentials go directly to the selected service. This protected endpoint receives
// only the dedicated session after the user confirms which profile to link.
export async function linkHistory(
  env: Env,
  profile: string,
  source: HistorySource,
  body: Record<string, unknown>,
) {
  check(enabled(env, source), 'This history source is disabled.', 503)
  const { access, refresh, index, authKey, profileId } = body
  const conflict = 'The connection changed or a sync is running. Refresh the page and try again.'
  type Previous = { sealed: string; error: string | null; rotation: string | null }
  let previous: Previous | undefined
  if (body.reconnect === true) {
    const existing = await sql(
      env,
      `SELECT sealed,error,nuvio_rotation AS rotation FROM history_accounts WHERE profile=? AND source=? AND claim IS NULL
       AND (nuvio_rotation IS NULL OR nuvio_save_state='failed') AND nuvio_pending_sealed IS NULL
       AND NOT EXISTS(SELECT 1 FROM jobs WHERE profile=? AND lease>?)`,
      profile,
      source,
      profile,
      Date.now(),
    ).first<Previous>()
    check(existing?.sealed && canReconnect(source, existing.error), conflict, 409)
    // Keep the failed renewal recoverable until a verified replacement wins the update below.
    check(existing.rotation === null || existing.error?.endsWith(expiredRecovery), conflict, 409)
    previous = existing
  }
  let connection: { name: string; sealed: string }
  try {
    if (source === 'nuvio') {
      check(
        typeof access === 'string' && typeof refresh === 'string' && typeof index === 'number',
        'Choose a Nuvio profile.',
      )
      connection = await connectNuvio(env, profile, access, refresh, index, previous?.sealed)
    } else {
      check(typeof authKey === 'string' && typeof profileId === 'string', 'Choose a Stremio profile.')
      connection = await connectStremio(env, profile, authKey, profileId, previous?.sealed)
    }
  } catch (error) {
    if (error instanceof StremioError && error.diagnostic === 'stremio:link:different_profile')
      throw new ApiError(
        'Choose the same Stremio account and profile. Your saved watches are unchanged.',
        422,
      )
    if (error instanceof StremioError) await logStremio(env, 'stremio:link', error)
    if (error instanceof NuvioError || error instanceof StremioError)
      throw new ApiError(error.message, error.reason === 'temporary' ? 503 : 422)
    throw error
  }
  // Compare the exact old session again after the provider round trip. Keep
  // watches, page progress, the provider index and the last successful sync.
  const link = previous
    ? sql(
        env,
        `UPDATE history_accounts SET sealed=?,name=?,error=NULL,attempts=0,retry_at=0,next_sync=0,
          nuvio_save_state=NULL,nuvio_saved_at=NULL,nuvio_rotation=NULL
         WHERE profile=? AND source=? AND sealed=? AND error=? AND claim IS NULL
          AND nuvio_rotation IS ? AND nuvio_pending_sealed IS NULL
          AND NOT EXISTS(SELECT 1 FROM jobs WHERE profile=? AND lease>?)`,
        connection.sealed,
        connection.name,
        profile,
        source,
        previous.sealed,
        previous.error,
        previous.rotation,
        profile,
        Date.now(),
      )
    : sql(
        env,
        'INSERT OR IGNORE INTO history_accounts(profile,source,sealed,name) VALUES(?,?,?,?)',
        profile,
        source,
        connection.sealed,
        connection.name,
      )
  const result = await env.DB.batch([
    link,
    sql(
      env,
      'UPDATE profiles SET revision=revision+1,next_due=0,error=NULL,retry_at=NULL WHERE id=? AND changes()=1',
      profile,
    ),
  ])
  check(
    result[0].meta.changes === 1,
    previous ? conflict : 'Disconnect the current profile for this service before linking another.',
    409,
  )
}

export async function unlinkHistory(env: Env, profile: string, source: HistorySource) {
  // Do not call a global logout endpoint that could sign the user out of their TV.
  // Removing the connection and advancing the revision invalidate in-flight reads.
  await env.DB.batch([
    sql(env, 'DELETE FROM history_accounts WHERE profile=? AND source=?', profile, source),
    sql(env, 'DELETE FROM history_watches WHERE profile=? AND source=?', profile, source),
    sql(
      env,
      `UPDATE profiles SET ${source === 'stremio' ? 'verified_stremio' : 'verified_nuvio'}=NULL WHERE id=?`,
      profile,
    ),
    dirty(env, profile),
  ])
}

export const historyStatusQuery = (env: Env, profile: string) =>
  sql(
    env,
    `SELECT source,name,last_sync,error,retry_at,
    (SELECT count(DISTINCT coalesce(w.id,w.content_id)) FROM history_watches w WHERE w.profile=a.profile AND w.source=a.source) watched,
    (SELECT count(DISTINCT coalesce(w.id,w.content_id)) FROM history_watches w LEFT JOIN movies m ON w.id=m.id
       WHERE w.profile=a.profile AND w.source=a.source AND m.data IS NULL) pending
    FROM history_accounts a WHERE profile=?`,
    profile,
  )

export function historyStatus(
  env: Env,
  source: HistorySource,
  data: Record<string, unknown> | undefined,
  active: boolean,
): Status['nuvio'] {
  // Old HTTP 403s and unclassified API failures do not establish a session rejection.
  let error = data?.error
  if (source === 'stremio' && typeof error === 'string' && error.endsWith(' [stremio:user:http_403]'))
    error = refusedProfile
  if (source === 'stremio' && typeof error === 'string') {
    if (error.endsWith(' [stremio:user:api_error]')) error = unknownProfileError
    else if (error.endsWith(' [stremio:user:http_540_database]'))
      error =
        'Stremio reported a database error during the profile check. Your watches are saved. ReelFern will retry automatically.'
  }
  if (source === 'nuvio' && typeof error === 'string' && error.endsWith(' [nuvio:profiles:missing]'))
    error = missingProfile
  // Older Nuvio pauses used the same message for a lock and a failed session check.
  if (source === 'nuvio' && error === 'Reconnect your profile to resume sync. Saved watches are preserved.')
    error =
      'Nuvio sync paused. ReelFern will check the profile and session again automatically. Saved watches are preserved.'
  return {
    enabled: enabled(env, source),
    canReconnect: canReconnect(source, data?.error),
    name: typeof data?.name === 'string' ? data.name : null,
    watched: Number(data?.watched ?? 0),
    pending: Number(data?.pending ?? 0),
    lastSync: data?.last_sync ? Number(data.last_sync) : null,
    retryAt: data?.retry_at ? Number(data.retry_at) : null,
    error: typeof error === 'string' ? error.replace(/ \[(?:stremio|nuvio):[a-z0-9:_-]+\]$/, '') : null,
    syncing: !!data && active,
  }
}

function eventStatements(env: Env, profile: string, source: WatchSource, events: NuvioEvent[]) {
  const latest = new Map<string, NuvioEvent>()
  for (const event of events) {
    if (!event.movie) continue
    const previous = latest.get(event.contentId)
    if (!previous || event.eventId !== undefined || previous.watchedAt < event.watchedAt)
      latest.set(event.contentId, event)
  }
  const removed: string[] = []
  const additions = []
  for (const [key, event] of latest) {
    if (event.deleted) removed.push(key)
    else
      additions.push({
        key,
        id: tt.test(key) ? key : null,
        tmdb:
          /^tmdb:[1-9]\d{0,9}$/.test(key) && Number(key.slice(5)) <= 2147483647 ? Number(key.slice(5)) : null,
        at: event.watchedAt,
      })
  }
  const writes: D1PreparedStatement[] = []
  if (removed.length)
    writes.push(
      sql(
        env,
        'DELETE FROM history_watches WHERE profile=? AND source=? AND content_id IN (SELECT value FROM json_each(?))',
        profile,
        source,
        JSON.stringify(removed),
      ),
    )
  // A snapshot can repeat a normalized ID on different pages. Keep the most
  // recent watch across all pages, but accept intentional backdated changes.
  const snapshot = source === 'nuvio' && events[0]?.eventId === undefined
  // Keep an existing mapping until resolveHistory can update its library entry too.
  if (additions.length) {
    writes.push(
      sql(
        env,
        `INSERT INTO history_watches(profile,source,content_id,id,watched_at,tmdb)
      SELECT ?,?,j.value->>'key',coalesce(j.value->>'id',m.id),j.value->>'at',j.value->>'tmdb'
      FROM json_each(?) j LEFT JOIN movies m ON m.tmdb=(j.value->>'tmdb') AND m.data IS NOT NULL WHERE true
      ON CONFLICT(profile,source,content_id) DO UPDATE SET
        watched_at=excluded.watched_at
      WHERE history_watches.watched_at<>excluded.watched_at AND
            (?=0 OR excluded.watched_at>history_watches.watched_at)`,
        profile,
        source,
        JSON.stringify(additions),
        Number(snapshot),
      ),
    )
    // A DO UPDATE clause forces SQLite's ABORT policy on nested triggers.
    // Resolve prior unmatched watches separately so history_resolved can
    // ignore an existing library item, e.g. a movie the user already rated.
    const aliases = additions.filter((r) => r.tmdb !== null).map((r) => r.key)
    if (aliases.length) writes.push(resolveUnmatched(env, profile, aliases, source))
  }
  return { writes, writeCost: latest.size * 7 }
}

function resolveUnmatched(env: Env, profile: string, keys: string[], source?: WatchSource) {
  return sql(
    env,
    `UPDATE history_watches AS w SET id=m.id FROM movies m
     WHERE w.profile=? AND w.id IS NULL AND w.content_id IN (SELECT value FROM json_each(?))
       AND w.tmdb=m.tmdb AND m.data IS NOT NULL AND (? IS NULL OR w.source=?)`,
    profile,
    JSON.stringify(keys),
    source ?? null,
    source ?? null,
  )
}

function guardedUpdate(env: Env, query: D1PreparedStatement) {
  return [query, sql(env, 'INSERT INTO guard VALUES(changes())'), sql(env, 'DELETE FROM guard')]
}

async function nuvioPage(env: Env, profile: string, account: HistoryAccount, claim: string) {
  const source = await resumeSavedNuvio(env, profile, claim, account)
  const cursor = account.cursor ?? (await source.cursor())
  const snapshot = account.page > 0
  const events = snapshot ? await source.snapshot(account.page) : await source.delta(cursor)
  const full = events.length === PAGE_SIZE
  const fingerprint = snapshot && full ? await digest(JSON.stringify(events)) : null
  if (fingerprint && fingerprint === account.previous_page)
    throw NuvioError.incomplete('nuvio:snapshot:repeated_page')
  const nextCursor = snapshot ? cursor : (events.at(-1)?.eventId ?? cursor)
  const nextPage = snapshot && full ? account.page + 1 : 0
  const finished = !snapshot && !full

  return { nextCursor, nextPage, fingerprint, finished, events, staged: [] as D1PreparedStatement[], cost: 0 }
}

async function stremioPage(env: Env, profile: string, account: HistoryAccount) {
  const client = await resumeStremio(env, profile, account.sealed)
  const nextCursor = account.cursor ?? 0
  const staged: D1PreparedStatement[] = []
  let cost = 0
  let index: Record<string, number>
  try {
    index = JSON.parse(account.meta_index ?? '{}')
  } catch {
    throw new StremioError('incomplete', 0, 'stremio:queue:invalid_index_json')
  }
  if (
    !index ||
    typeof index !== 'object' ||
    Array.isArray(index) ||
    !Object.values(index).every(Number.isFinite)
  )
    throw new StremioError('incomplete', 0, 'stremio:queue:invalid_index_shape')
  const queue = await sql(
    env,
    'SELECT idx,ids FROM stremio_pages WHERE profile=? ORDER BY idx LIMIT 2',
    profile,
  ).all<{ idx: number; ids: string }>()
  let ids: string[], finished: boolean
  if (queue.results.length) {
    const page = queue.results[0]
    try {
      ids = JSON.parse(page.ids)
    } catch {
      throw new StremioError('incomplete', 0, 'stremio:queue:invalid_json')
    }
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string'))
      throw new StremioError('incomplete', 0, 'stremio:queue:invalid_shape')
    finished = queue.results.length === 1
    staged.push(sql(env, 'DELETE FROM stremio_pages WHERE profile=? AND idx=?', profile, page.idx))
  } else {
    // Stremio records modifications per library item. A new watch can be
    // backdated, so a global latest-time watermark would silently skip it.
    const meta = await client.meta()
    const old = index
    index = {}
    const changed: string[] = []
    for (const item of meta) {
      if (old[item.id] !== item.modified) changed.push(item.id)
      index[item.id] = item.modified
    }
    // A missing item isn't evidence of an explicit unwatch. Save the new
    // index and outstanding ID batches atomically with the first good page.
    if (changed.length)
      staged.push(
        sql(
          env,
          "UPDATE history_accounts SET meta_index=? WHERE profile=? AND source='stremio'",
          JSON.stringify(index),
          profile,
        ),
      )
    ids = changed.slice(0, STREMIO_PAGE_SIZE)
    finished = changed.length <= STREMIO_PAGE_SIZE
    if (!finished) {
      const pages: string[][] = []
      for (let i = STREMIO_PAGE_SIZE; i < changed.length; i += STREMIO_PAGE_SIZE)
        pages.push(changed.slice(i, i + STREMIO_PAGE_SIZE))
      staged.push(
        sql(
          env,
          'INSERT INTO stremio_pages(profile,idx,ids) SELECT ?,key,value FROM json_each(?)',
          profile,
          JSON.stringify(pages),
        ),
      )
      cost += pages.length
    }
  }
  const records = ids.length ? await client.get(ids) : []
  // A stale item cannot confirm the revision in the index. Committing it
  // would skip the corrected watch state on every subsequent unchanged sync.
  for (const { id, modified } of records) {
    if (index[id] === undefined) throw new StremioError('incomplete', 0, 'stremio:queue:invalid_index_shape')
    if (modified < index[id]) throw new StremioError('incomplete', 0, 'stremio:get:stale_mtime')
  }
  const events: NuvioEvent[] = records.map((r) => ({
    contentId: r.id,
    movie: r.movie,
    watchedAt: r.watchedAt,
    deleted: !r.watched,
  }))
  return { nextCursor, nextPage: 0, fingerprint: null, finished, events, staged, cost }
}

// The caller commits one page, its cursor, and the workflow checkpoint in the
// same guarded D1 transaction. Never infer an unwatch from an absent page.
export async function historyPage(env: Env, job: Job, source: HistorySource, following: string) {
  const profile = job.profile
  const claim = `${job.id}:${job.revision}:${crypto.randomUUID()}`
  const now = Date.now()
  const account = await sql(
    env,
    `UPDATE history_accounts SET claim=?,lease_until=?
    WHERE profile=? AND source=? AND retry_at<=?
      AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND owner=? AND revision=?)
      AND (lease_until<=? OR (nuvio_rotation IS NULL AND NOT EXISTS(
        SELECT 1 FROM jobs active JOIN profiles ap ON ap.id=active.profile
        WHERE active.profile=history_accounts.profile AND active.revision=ap.revision
          AND history_accounts.claim LIKE active.id || ':' || active.revision || ':%'
      )))
    RETURNING coalesce(nuvio_pending_sealed,sealed) AS sealed,nuvio_pending_sealed IS NOT NULL AS staged,
      nuvio_rotation IS NOT NULL AS unresolved,cursor,page,previous_page,meta_index,attempts`,
    claim,
    now + 90000,
    profile,
    source,
    now,
    job.id,
    job.owner,
    job.revision,
    now,
  ).first<HistoryAccount>()
  if (!account) return { phase: following }
  try {
    const { events, finished, nextCursor, nextPage, fingerprint, staged, cost } =
      source === 'nuvio'
        ? await nuvioPage(env, profile, account, claim)
        : await stremioPage(env, profile, account)
    const now = Date.now()
    const { writes, writeCost } = eventStatements(env, profile, source, events)
    writes.push(...staged)
    writes.push(
      ...guardedUpdate(
        env,
        sql(
          env,
          `UPDATE history_accounts SET claim=NULL,lease_until=0,
      cursor=?,page=?,previous_page=?,last_sync=coalesce(?,last_sync),next_sync=?,retry_at=0,error=NULL,attempts=0
      WHERE profile=? AND source=? AND claim=?`,
          nextCursor,
          nextPage,
          fingerprint,
          finished ? now : null,
          finished ? now + interval : 0,
          profile,
          source,
          claim,
        ),
      ),
    )
    return { phase: finished ? following : source, writes, writeCost: writeCost + cost }
  } catch (error) {
    if (!(error instanceof NuvioError || error instanceof StremioError)) throw error
    const code =
      error instanceof StremioError ? await logStremio(env, 'stremio', error) : await logNuvio(env, error)
    // An offline or expired source must not block IMDb imports and normal recommendations.
    const backoff = hour * 2 ** Math.min(3, account.attempts)
    const { wait, message } =
      error instanceof NuvioError
        ? nuvioPause(error, backoff)
        : error.reason === 'locked' || error.reason === 'credentials'
          ? { wait: interval, message: 'Reconnect your profile to resume sync. Saved watches are preserved.' }
          : code === 'stremio:user:api_error'
            ? { wait: interval, message: unknownProfileError }
            : code?.startsWith('stremio:user:http_403')
              ? // Keep the normal 12-hour interval. A refusal should not increase request frequency.
                { wait: interval, message: refusedProfile }
              : {
                  wait: backoff,
                  message: 'Sync paused. Saved watches are preserved. ReelFern will retry automatically.',
                }
    const retry = Date.now() + Math.max(wait, error.retryAfter)
    const writes = guardedUpdate(
      env,
      sql(
        env,
        `UPDATE history_accounts SET claim=NULL,lease_until=0,
      retry_at=?,next_sync=?,error=?,attempts=attempts+1 WHERE profile=? AND source=? AND claim=?`,
        retry,
        retry,
        code ? `${message} [${code}]` : message,
        profile,
        source,
        claim,
      ),
    )
    // An item can disappear between the index and a queued read. Rebuild the
    // queue from a fresh index next time, retaining all confirmed watches.
    if (error instanceof StremioError && error.reason === 'incomplete') {
      const badIndex =
        code === 'stremio:queue:invalid_index_json' || code === 'stremio:queue:invalid_index_shape'
      writes.push(
        sql(
          env,
          `UPDATE history_accounts SET meta_index=NULL WHERE profile=? AND source='stremio'
          AND (? OR EXISTS (SELECT 1 FROM stremio_pages WHERE profile=?))`,
          profile,
          badIndex ? 1 : 0,
          profile,
        ),
        sql(env, 'DELETE FROM stremio_pages WHERE profile=?', profile),
      )
    }
    return { phase: following, writes }
  }
}

// Trakt shares its grant and rate limit with ratings. Like other history
// stages, the job commits these writes and its checkpoint under one guard.
export async function traktHistory(env: Env, profile: string) {
  if (!traktEnabled(env)) return {}
  let snapshot: Awaited<ReturnType<typeof readTraktHistory>>
  try {
    snapshot = await readTraktHistory(env, profile)
    if (!snapshot) return {}
  } catch (error) {
    const reason = error instanceof SourceUnavailable ? error.reason : null
    const message =
      reason === 'credentials'
        ? 'Reconnect Trakt to resume sync. Saved watches are preserved.'
        : reason === 'size'
          ? 'Trakt history exceeds 10,000 movies or 4 MiB. Saved watches are preserved.'
          : reason === 'incomplete'
            ? 'Trakt returned incomplete watch history. Saved watches are preserved. ReelFern will retry automatically.'
            : 'Trakt history sync paused. Saved watches are preserved. ReelFern will retry automatically.'
    const resume = error instanceof SourceDelay ? Date.now() + error.retryAfter : 0
    return {
      writes: [
        sql(
          env,
          `UPDATE source_accounts SET history_error=?,resume_at=max(resume_at,?),
           tokens=CASE WHEN ? THEN NULL ELSE tokens END WHERE profile=?`,
          message,
          resume,
          Number(reason === 'credentials'),
          profile,
        ),
      ],
    }
  }

  // The endpoint sends the entire library each time. Only reserve writes
  // for changed watches. Missing titles are not explicit unwatch events.
  const { watches, total } = snapshot
  const saved = await sql(
    env,
    "SELECT content_id,watched_at FROM history_watches WHERE profile=? AND source='trakt'",
    profile,
  ).all<{ content_id: string; watched_at: number }>()
  for (const row of saved.results) {
    if (watches.get(row.content_id) === row.watched_at) watches.delete(row.content_id)
  }
  const events = Array.from(watches, ([contentId, watchedAt]) => ({
    contentId,
    watchedAt,
    movie: true,
    deleted: false,
  }))
  const result = eventStatements(env, profile, 'trakt', events)
  result.writes.push(
    sql(
      env,
      'UPDATE source_accounts SET history_synced_at=?,history_total=?,history_error=NULL WHERE profile=?',
      Date.now(),
      total,
      profile,
    ),
  )
  return result
}

// Resolve cached aliases in bounded groups. Candidate lookups can supply a
// match for an old watch even when it is outside the personalization window.
export async function resolveHistory(env: Env, profile: string, next: string) {
  const rows = await sql(
    env,
    `SELECT w.source,w.content_id,w.tmdb,w.watched_at,w.id FROM history_watches w
     JOIN movies m ON m.tmdb=w.tmdb WHERE w.profile=? AND w.tmdb IS NOT NULL
       AND m.data IS NOT NULL AND w.id IS NOT m.id LIMIT 100`,
    profile,
  ).all<{ source: WatchSource; content_id: string; tmdb: number; watched_at: number; id: string | null }>()
  if (!rows.results.length) return { phase: next }
  const writes: D1PreparedStatement[] = []
  const corrected = rows.results.filter((row) => row.id !== null)
  // On a corrected mapping, let the existing delete/insert triggers retire the
  // old library entry (unless independently held) and create the new one.
  if (corrected.length) {
    const payload = JSON.stringify(corrected)
    writes.push(
      sql(
        env,
        `DELETE FROM history_watches WHERE profile=? AND (source,content_id) IN
        (SELECT value->>'source',value->>'content_id' FROM json_each(?))`,
        profile,
        payload,
      ),
      sql(
        env,
        `INSERT INTO history_watches(profile,source,content_id,id,watched_at,tmdb)
         SELECT ?,j.value->>'source',j.value->>'content_id',coalesce(m.id,j.value->>'id'),
                j.value->>'watched_at',j.value->>'tmdb'
         FROM json_each(?) j LEFT JOIN movies m ON m.tmdb=(j.value->>'tmdb') AND m.data IS NOT NULL`,
        profile,
        payload,
      ),
    )
  }
  const unresolved = rows.results.filter((row) => row.id === null).map((row) => row.content_id)
  if (unresolved.length) writes.push(resolveUnmatched(env, profile, unresolved))
  return {
    phase: rows.results.length === 100 ? 'resolve' : next,
    writeCost: rows.results.length * 14,
    writes,
  }
}
