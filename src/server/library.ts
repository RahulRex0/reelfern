import type { LibraryItem, Movie, Rating } from '../shared/types'
import { fixtureMovie } from '../engine/fixtures'
import { details, ProviderDelay, validTmdbId } from '../providers/tmdb'
import {
  ApiError,
  check,
  day,
  digest,
  fixture,
  mutationBudget,
  pauseTmdb,
  spend,
  sql,
  storeMovie,
  synced,
  tmdbPausedUntil,
  tt,
  visible,
} from './common'

import { exportLetterboxdLists } from './letterboxd-lists'
import { ratingMilestones } from './feedback'
import { emptyRowBits, outcomeBits, type InstallRecord } from './install'

const ratingOrigins = new Set(['popular', 'rows', 'manual', 'library'])

export const dirty = (env: Env, p: string) =>
  sql(env, 'UPDATE profiles SET revision=revision+1,next_due=0,retry_at=NULL,error=NULL WHERE id=?', p)
export async function edit(env: Env, p: string, b: Record<string, unknown>) {
  const { id, tmdb, score, watched, hidden, origin } = b
  check(
    (typeof id === 'string' && tt.test(id)) || (id === undefined && validTmdbId(tmdb)),
    'Enter a valid IMDb title ID or choose a movie.',
  )
  check(score !== undefined || watched !== undefined || hidden !== undefined)
  check(score == null || validScore(score), 'Use an integer rating from 1 to 10.')
  check(
    origin === undefined || (score != null && typeof origin === 'string' && ratingOrigins.has(origin)),
    'Invalid rating origin.',
  )
  check(
    (watched === undefined || typeof watched === 'boolean') &&
      (hidden === undefined || typeof hidden === 'boolean'),
  )
  let targetId: string
  let resolvedMovie: Movie | null = null
  let resolvedName: string | undefined
  if (typeof id === 'string') {
    targetId = id
  } else {
    const tmdbId = tmdb as number
    const cached = await sql(env, 'SELECT id,data,expires FROM movies WHERE tmdb=?', tmdbId).first<{
      id: string
      data: string | null
      expires: number
    }>()
    const cachedMovie =
      cached && tt.test(cached.id) && cached.data ? (JSON.parse(cached.data) as Movie) : null
    if (cachedMovie && cached && cached.expires > Date.now()) {
      targetId = cached.id
      resolvedName = cachedMovie.name
    } else if (fixture(env)) {
      const n = tmdbId - 8_000_000
      check(n > 0 && n <= 1_000_000 && !(n >= 989 && n <= 1000), 'Movie not found.', 404)
      resolvedMovie = fixtureMovie(n)
      targetId = resolvedMovie.id
      resolvedName = resolvedMovie.name
    } else if (cachedMovie && (await tmdbPausedUntil(env))) {
      targetId = cachedMovie.id
      resolvedName = cachedMovie.name
    } else {
      check(env.TMDB_READ_TOKEN, 'Movie lookup is unavailable until TMDB is configured.', 503)
      if (await tmdbPausedUntil(env)) throw new ApiError('TMDB is busy. Try again shortly.', 429)
      try {
        resolvedMovie = await details(env, tmdbId)
      } catch (error) {
        if (error instanceof ProviderDelay) {
          await pauseTmdb(env, error.retryAfter)
          throw new ApiError('TMDB is busy. Try again shortly.', 429)
        }
        throw error
      }
      check(resolvedMovie, 'This movie does not have an IMDb ID yet and cannot be added.', 422)
      targetId = resolvedMovie.id
      resolvedName = resolvedMovie.name
    }
  }
  const writes: D1PreparedStatement[] = []
  if (resolvedMovie) {
    writes.push(
      sql(env, 'DELETE FROM movies WHERE tmdb=? AND id<>?', resolvedMovie.tmdb, resolvedMovie.id),
      storeMovie(env, resolvedMovie, resolvedMovie.id, resolvedMovie.tmdb),
    )
  }
  writes.push(
    sql(env, 'INSERT OR IGNORE INTO items(profile,id) VALUES(?,?)', p, targetId),
    sql(
      env,
      `UPDATE items SET manual=CASE WHEN ? THEN ? ELSE manual END,
    manual_date=CASE WHEN ? THEN ? ELSE manual_date END,
    manual_origin=CASE WHEN ? THEN ? ELSE manual_origin END,
    watched_at=CASE ? WHEN 1 THEN coalesce(watched_at,?) WHEN 0 THEN NULL ELSE watched_at END,
    watched=coalesce(?,watched),hidden=coalesce(?,hidden) WHERE profile=? AND id=?`,
      Number(score !== undefined),
      score ?? null,
      Number(score !== undefined),
      score ? new Date().toISOString().slice(0, 10) : null,
      Number(score !== undefined),
      origin ?? null,
      watched === undefined ? null : Number(watched),
      Date.now(),
      watched === undefined ? null : Number(watched),
      hidden === undefined ? null : Number(hidden),
      p,
      targetId,
    ),
    dirty(env, p),
    ...(score != null ? [ratingMilestones(env.DB, p)] : []),
  )
  await env.DB.batch(writes)
  return { id: targetId, ...(resolvedName ? { name: resolvedName } : {}) }
}
const validScore = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 10
export function valid(r: Rating) {
  return (
    r &&
    typeof r.id === 'string' &&
    tt.test(r.id) &&
    validScore(r.score) &&
    ['movie', 'series', 'episode', 'other'].includes(r.kind) &&
    typeof r.date === 'string' &&
    /^\d{4}-\d\d-\d\d$/.test(r.date) &&
    Number.isFinite(Date.parse(r.date)) &&
    new Date(r.date).toISOString().slice(0, 10) === r.date
  )
}
type Result = {
  added: number
  changed: number
  duplicate: number
  conflict: number
  manual: number
  complete: boolean
}
export async function ingest(env: Env, p: string, b: Record<string, unknown>) {
  const { batch, index, total, ratings } = b
  check(typeof batch === 'string' && /^[a-f0-9-]{36}$/i.test(batch))
  check(
    typeof total === 'number' &&
      Number.isInteger(total) &&
      total > 0 &&
      total <= 100 &&
      typeof index === 'number' &&
      Number.isInteger(index) &&
      index >= 0 &&
      index < total,
    'Invalid chunk range.',
  )
  check(
    Array.isArray(ratings) && ratings.length > 0 && ratings.length <= 40 && ratings.every(valid),
    'Expected 1–40 valid personal scores, dates and title IDs.',
  )
  const hash = await digest(JSON.stringify(ratings))
  const previous = await sql(
    env,
    'SELECT hash,result,total FROM chunks WHERE profile=? AND batch=? AND idx=?',
    p,
    batch,
    index,
  ).first<{ hash: string; result: string; total: number }>()
  if (previous) {
    check(previous.hash === hash && previous.total === total, 'This chunk changed. Start a new upload.', 409)
    return { result: JSON.parse(previous.result) as Result, dispatch: false }
  }
  const now = Date.now()
  const lease = await sql(
    env,
    `INSERT INTO uploads VALUES(?,?,?,?) ON CONFLICT(profile) DO UPDATE SET
    batch=excluded.batch,total=excluded.total,expires=excluded.expires WHERE
    (uploads.batch=excluded.batch AND uploads.total=excluded.total) OR (uploads.batch<>excluded.batch AND uploads.expires<=?)
    RETURNING batch`,
    p,
    batch,
    total,
    now + 120000,
    now,
  ).first()
  check(lease, 'Another import is running. Retry in two minutes.', 409)
  const ids = ratings.map((r: Rating) => r.id)
  const idsJson = JSON.stringify(ids)
  const [old, manualRows] = await env.DB.batch<Record<string, unknown>>([
    sql(
      env,
      `SELECT id,score,date,kind FROM ratings WHERE profile=? AND source='csv'
     AND id IN (SELECT value FROM json_each(?))`,
      p,
      idsJson,
    ),
    sql(
      env,
      `SELECT id FROM items WHERE profile=? AND manual IS NOT NULL
     AND id IN (SELECT value FROM json_each(?))`,
      p,
      idsJson,
    ),
  ])
  const seen = new Map((old.results as unknown as Rating[]).map((x) => [x.id, x]))
  const manualIds = new Set(manualRows.results.map((x) => String(x.id)))
  const result: Result = { added: 0, changed: 0, duplicate: 0, conflict: 0, manual: 0, complete: false }
  const winners = new Map<string, Rating>()
  for (const r of ratings as Rating[]) {
    const prior = winners.get(r.id)
    if (!prior) {
      winners.set(r.id, r)
      continue
    }
    if (r.date > prior.date) {
      result.duplicate++
      winners.set(r.id, r)
    } else if (r.date === prior.date && (r.score !== prior.score || r.kind !== prior.kind)) {
      result.conflict++
    } else {
      result.duplicate++
    }
  }
  const ops: D1PreparedStatement[] = []
  for (const r of winners.values()) {
    // Keep ratings entered in ReelFern untouched so uploads never overwrite or overlap them.
    if (manualIds.has(r.id)) {
      result.manual++
      continue
    }
    const prior = seen.get(r.id)
    if (prior && prior.date >= r.date) {
      if (prior.date === r.date && (prior.score !== r.score || prior.kind !== r.kind)) result.conflict++
      else result.duplicate++
      continue
    }
    if (prior) result.changed++
    else result.added++
    seen.set(r.id, r)
    ops.push(
      sql(
        env,
        `INSERT INTO ratings(profile,id,source,score,date,kind)
     SELECT ?1,?2,'csv',?3,?4,?5
     WHERE NOT EXISTS(SELECT 1 FROM items WHERE profile=?1 AND id=?2 AND manual IS NOT NULL)
     ON CONFLICT(profile,id,source)
     DO UPDATE SET score=excluded.score,date=excluded.date,kind=excluded.kind WHERE excluded.date>ratings.date`,
        p,
        r.id,
        r.score,
        r.date,
        r.kind,
      ),
    )
  }
  // Reserve the ratings and item primary-key/index writes before accepting a chunk.
  check(
    await spend(env, 'mutations', mutationBudget, day, 20 + 4 * ops.length),
    'Daily write capacity reached. Resume after midnight UTC.',
    429,
  )
  // Serialized by D1. Only the chunk closing the set can release the upload and queue work.
  const all = await env.DB.batch([
    ...ops,
    ratingMilestones(env.DB, p),
    sql(
      env,
      'INSERT INTO chunks VALUES(?,?,?,?,?,?,?)',
      p,
      batch,
      index,
      total,
      hash,
      JSON.stringify(result),
      now,
    ),
    sql(env, `UPDATE profiles SET revision=revision+1,next_due=? WHERE id=?`, now + 120000, p),
    sql(
      env,
      `DELETE FROM uploads WHERE profile=? AND batch=? AND total=(SELECT count(*) FROM chunks WHERE profile=? AND batch=?)`,
      p,
      batch,
      p,
      batch,
    ),
    sql(
      env,
      `UPDATE chunks SET result=json_set(result,'$.complete',json('true')) WHERE profile=? AND batch=? AND idx=?
   AND NOT EXISTS(SELECT 1 FROM uploads WHERE profile=?) RETURNING result`,
      p,
      batch,
      index,
      p,
    ),
    sql(
      env,
      `UPDATE profiles SET next_due=0,error=NULL,retry_at=NULL WHERE id=? AND NOT EXISTS(SELECT 1 FROM uploads WHERE profile=?)`,
      p,
      p,
    ),
  ]).catch(async (error) => {
    // Simultaneous retries can both pass the first lookup. The unique key rolls
    // back the losing batch. Replay the committed response for identical data.
    const winner = await sql(
      env,
      'SELECT hash,total,result FROM chunks WHERE profile=? AND batch=? AND idx=?',
      p,
      batch,
      index,
    ).first<{ hash: string; total: number; result: string }>()
    if (!winner) throw error
    check(winner.hash === hash && winner.total === total, 'This chunk changed. Start a new upload.', 409)
    Object.assign(result, JSON.parse(winner.result))
    await sql(
      env,
      'DELETE FROM uploads WHERE profile=? AND batch=? AND total=(SELECT count(*) FROM chunks WHERE profile=? AND batch=?)',
      p,
      batch,
      p,
      batch,
    ).run()
    return null
  })
  if (!all) return { result, dispatch: false }
  result.complete = all[all.length - 2].results.length > 0
  return { result, dispatch: result.complete }
}
// Keep the default ID order stable for paged CSV comparisons. The UI chooses
// a library-wide order explicitly. Prefer a known watch over the date rated.
const activity = 'coalesce(watchedAt,unixepoch(date)*1000)'
const orders = new Map([
  ['id', 'id'],
  ['recent', `${activity} DESC NULLS LAST, id`],
  ['oldest', `${activity} ASC NULLS LAST, id`],
  ['rated', 'date DESC NULLS LAST, id'],
  ['high', 'score DESC NULLS LAST, id'],
  ['low', 'score ASC NULLS LAST, id'],
  ['title', 'name COLLATE NOCASE ASC NULLS LAST, id'],
  ['title-desc', 'name COLLATE NOCASE DESC NULLS LAST, id'],
])
const fromNuvio = `EXISTS(SELECT 1 FROM history_watches w WHERE w.profile=l.profile AND w.id=l.id AND w.source='nuvio')`
const fromStremio = `EXISTS(SELECT 1 FROM history_watches w WHERE w.profile=l.profile AND w.id=l.id AND w.source='stremio')`
const fromTrakt = `EXISTS(SELECT 1 FROM history_watches w WHERE w.profile=l.profile AND w.id=l.id AND w.source='trakt')`
const filters = new Map([
  ['all', visible],
  ['movies', `l.kind='movie' AND ${visible}`],
  ['rated', 'l.score IS NOT NULL'],
  ['unrated', `l.kind='movie' AND l.score IS NULL AND (l.watched=1 OR ${synced})`],
  ['hidden', 'l.hidden=1'],
  ['letterboxd', 'l.letterboxd=1'],
  ['nuvio', fromNuvio],
  ['stremio', fromStremio],
  ['trakt', fromTrakt],
])

export async function library(env: Env, p: string, url: URL) {
  const offset = Number(url.searchParams.get('offset') || '0')
  const ids = url.searchParams.get('ids')?.split(',')
  const order = orders.get(url.searchParams.get('sort') ?? 'id')
  const filter = filters.get(url.searchParams.get('filter') ?? 'all')
  check(
    order &&
      filter &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      (!ids || (ids.length <= 100 && ids.every((x) => tt.test(x)))),
  )
  // Allow pre-1970 diary dates and preserve null when no date is known.
  const unknownTime = -8640000000000000
  // The count and page share one D1 snapshot. Only allowlisted constants reach
  // SQL syntax. A single IMDb ID can have multiple watches across services.
  const page = sql(
    env,
    `WITH entries AS (
       SELECT l.id,l.kind,l.source,l.date,l.score,l.hidden,i.watched AS manualWatched,l.letterboxd,i.letterboxd_at AS diaryAt,
              ${fromNuvio} AS nuvio, ${fromStremio} AS stremio, ${fromTrakt} AS trakt,
              nullif(max(coalesce(i.watched_at,${unknownTime}),coalesce(i.letterboxd_at,${unknownTime}),coalesce((
                SELECT max(w.watched_at) FROM history_watches w WHERE w.profile=l.profile AND w.id=l.id
              ),${unknownTime})),${unknownTime}) AS watchedAt,
              json_extract(m.data,'$.name') AS name,
              (l.kind='movie' AND l.score IS NOT NULL AND m.data IS NULL) AS pending
       FROM library l JOIN items i ON i.profile=l.profile AND i.id=l.id
       LEFT JOIN movies m ON l.id=m.id
       WHERE l.profile=? AND ${filter}
       ${ids ? 'AND l.id IN (SELECT value FROM json_each(?))' : ''}
    )
    SELECT * FROM entries ORDER BY ${order} LIMIT 100 OFFSET ?`,
    p,
    ...(ids ? [JSON.stringify(ids)] : []),
    offset,
  )
  const [rows, count] = await env.DB.batch<LibraryItem & { total?: number }>(
    ids && offset === 0
      ? [page]
      : [
          page,
          sql(
            env,
            `SELECT count(*) total FROM library l WHERE l.profile=? AND ${filter} ${ids ? 'AND l.id IN (SELECT value FROM json_each(?))' : ''}`,
            p,
            ...(ids ? [JSON.stringify(ids)] : []),
          ),
        ],
  )
  return {
    items: rows.results.map((item) => ({
      ...item,
      watched:
        item.kind === 'movie' &&
        (item.score !== null ||
          !!item.manualWatched ||
          !!item.nuvio ||
          !!item.stremio ||
          !!item.trakt ||
          !!item.letterboxd),
      letterboxd: !!item.letterboxd,
      manualWatched: !!item.manualWatched,
      nuvio: !!item.nuvio,
      stremio: !!item.stremio,
      trakt: !!item.trakt,
      hidden: !!item.hidden,
      pending: !!item.pending,
    })),
    total: count?.results[0]?.total ?? rows.results.length,
  }
}
export async function exportData(env: Env, p: string) {
  const parts = await env.DB.batch<Record<string, unknown>>([
    sql(
      env,
      `SELECT id,score,source,date,kind FROM ratings WHERE profile=?1
      UNION ALL SELECT id,letterboxd_score,'letterboxd',letterboxd_date,'movie' FROM items
      WHERE profile=?1 AND letterboxd_score IS NOT NULL ORDER BY id`,
      p,
    ),
    sql(
      env,
      `SELECT id,manual,manual_date,manual_origin,watched,watched_at,hidden
       FROM items WHERE profile=? AND (watched OR hidden OR manual IS NOT NULL)`,
      p,
    ),
    sql(env, 'SELECT imdb FROM source_accounts WHERE profile=?', p),
    sql(
      env,
      `SELECT preferences,registered_day,installed_day,first_row_day,last_row_day,row_days,
        catalog_tracked,catalog_first,catalog_flags,install_started_at,install_manifest_at,
        install_attempt_at,install_outcome,install_row_at,registered_at,journey_open_at,
        journey_copy_at,journey_stremio_at,journey_nuvio_at,journey_manifest_at,journey_row_at,
        journey_left_at,reactivated_day,verified_stremio,verified_nuvio,
        first_rating_at,five_ratings_at,first_build_at,left_build_at,first_preview_at,preview_before_install,picks_counts
        FROM profiles WHERE id=?`,
      p,
    ),
    sql(
      env,
      `SELECT source,content_id,id,watched_at FROM history_watches WHERE profile=?1
       UNION ALL SELECT 'letterboxd',id,id,letterboxd_at FROM items WHERE profile=?1 AND letterboxd=1
       ORDER BY watched_at DESC`,
      p,
    ),
  ])
  const profileRow = parts[3].results[0] as
    | (InstallRecord & {
        preferences: string
        first_rating_at: number | null
        five_ratings_at: number | null
        first_build_at: number | null
        left_build_at: number | null
        first_preview_at: number | null
        preview_before_install: number | null
        picks_counts: string
        registered_day: number | null
        installed_day: number | null
        first_row_day: number | null
        last_row_day: number | null
        row_days: number
      })
    | undefined
  check(profileRow, 'Session expired.', 401)
  const date = (d: number | null) => (d == null ? null : new Date(d * 86400000).toISOString().slice(0, 10))
  const verification = (at: number | null) => (at == null ? null : { checkedAt: Math.abs(at), found: at > 0 })
  return Response.json(
    {
      ratings: parts[0].results,
      history: parts[4].results,
      letterboxdLists: await exportLetterboxdLists(env, p),
      overrides: parts[1].results,
      imdb: parts[2].results[0]?.imdb ?? null,
      preferences: JSON.parse(profileRow.preferences),
      recommendationActivity: {
        firstRatingAt: profileRow.first_rating_at,
        fiveRatingsAt: profileRow.five_ratings_at,
        firstBuildShownAt: profileRow.first_build_at,
        leftWhileBuildingAt: profileRow.left_build_at,
        firstPersonalizedPreviewAt: profileRow.first_preview_at,
        previewBeforeInstallSignal: profileRow.preview_before_install,
        counts: JSON.parse(profileRow.picks_counts),
      },
      installJourney: {
        registeredAt: profileRow.registered_at,
        firstInstallTabAt: profileRow.journey_open_at,
        firstLinkCopyAt: profileRow.journey_copy_at,
        firstOpenInStremioAt: profileRow.journey_stremio_at,
        firstOpenInNuvioAt: profileRow.journey_nuvio_at,
        firstLeftWhilePreparingAt: profileRow.journey_left_at,
        firstRecordedManifestAt: profileRow.journey_manifest_at,
        firstRowAt: profileRow.journey_row_at,
        currentLinkVerification: {
          stremio: verification(profileRow.verified_stremio),
          nuvio: verification(profileRow.verified_nuvio),
        },
      },
      catalogActivity: {
        trackedFromFirstSignal: Boolean(profileRow.catalog_tracked),
        firstRecordedOutcome: profileRow.catalog_first,
        recordedOutcomes: Object.entries(outcomeBits)
          .filter(([, bit]) => profileRow.catalog_flags & bit)
          .map(([outcome]) => outcome),
        emptyRowTypes: Object.entries(emptyRowBits)
          .filter(([, bit]) => profileRow.catalog_flags & bit)
          .map(([kind]) => kind),
        currentLinkCheck: {
          startedAt: profileRow.install_started_at,
          manifestAt: profileRow.install_manifest_at,
          attemptAt: profileRow.install_attempt_at,
          outcome: profileRow.install_outcome,
          rowAt: profileRow.install_row_at,
        },
      },
      activityUTC: {
        registered: date(profileRow.registered_day),
        installed: date(profileRow.installed_day),
        firstRowServed: date(profileRow.first_row_day),
        lastRowServed: date(profileRow.last_row_day),
        lastReactivated: date(profileRow.reactivated_day),
        recentDays: Array.from({ length: 31 }, (_, i) =>
          profileRow.last_row_day != null && profileRow.row_days & (1 << i)
            ? date(profileRow.last_row_day - i)
            : null,
        ).filter(Boolean),
      },
    },
    { headers: { 'Content-Disposition': 'attachment; filename="reelfern.json"' } },
  )
}
