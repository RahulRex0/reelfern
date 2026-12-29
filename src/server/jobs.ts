import {
  advanceRowHistory,
  FEATURE_VERSION,
  HOME_RELEASE_WAIT_DAYS,
  isWatchableRelease,
  publishingOrder,
  ROTATION_MEMORY_DAYS,
  selectSpecificRows,
  type FilmHistoryUpdate,
  type PriorRows,
  type RotationFilmEntry,
  type RotationRowState,
  type RowRotationHistory,
  type RowStateUpdate,
  type ScoredBatch,
} from '../engine'
import { aiEnabled } from '../providers/ai'
import type { Taste } from '../engine/semantic'
import { prepareRankingPools, type CountrySnapshot } from '../engine/pools'
import { eligibleForYou } from '../engine/votes'
import { embeddings, modelKey, tastePage } from './semantic'
import {explainShelves} from './explanations'
import { applyRatingCaptions } from './references'
import { DeferredNuvioSave } from './nuvio-save'
import { historyPage, resolveHistory, traktHistory } from './history'
import { fixtureMovie } from '../engine/fixtures'
import { SourceDelay, syncPage } from '../providers/sources'
import { traktEnabled } from '../providers/trakt'
import {
  countryPool, details, find, pool, expandPool, directorPool, languagePool, ProviderDelay,
} from '../providers/tmdb'
import { regionOf, shelfKey, type Preferences, type SavedPick } from '../shared/types'
import { changes, seedMovies, directorExamples, resetAggregate, score } from './aggregate'
import {
  day,
  digest,
  fixture,
  mutationBudget,
  pauseTmdb,
  spend,
  sql,
  stepBudget,
  storeMovie,
  tmdbPausedUntil,
  type Job,
  type Profile,
} from './common'
import { recordError } from './errors'
import { languageTaste } from './language-taste'

const leaseMs = 8 * 60000
const budgetMessage =
  'Daily work budget reserved. Saved rows remain available. Refresh resumes after UTC midnight.'
export type Payload = { job: string; owner: string }
type Stage = {
  phase: string
  writeCost?: number
  cursor?: string
  ids?: number[]
  writes?: D1PreparedStatement[]
  external?: boolean
}
const store = storeMovie
export async function dispatch(env: Env, profile: string, sync = false) {
  const now = Date.now()
  const bucket = Math.floor(now / day)
  const nextDay = (bucket + 1) * day
  const budgets = await sql(
    env,
    'SELECT key,amount FROM counters WHERE key IN (?,?)',
    `steps:${bucket}`,
    `mutations:${bucket}`,
  ).all<{ key: string; amount: number }>()
  const stepsUsed = budgets.results.find((r) => r.key === `steps:${bucket}`)?.amount ?? 0
  const mutationsUsed = budgets.results.find((r) => r.key === `mutations:${bucket}`)?.amount ?? 0
  if (stepsUsed >= stepBudget || mutationsUsed + 10 > mutationBudget) {
    await sql(
      env,
      'UPDATE profiles SET next_due=?,retry_at=?,error=? WHERE id=? AND next_due<=? AND fixture=?',
      nextDay,
      nextDay,
      budgetMessage,
      profile,
      now,
      Number(fixture(env)),
    ).run()
    return false
  }
  const job = crypto.randomUUID()
  const owner = crypto.randomUUID()
  const res = await env.DB.batch([
    sql(
      env,
      `DELETE FROM jobs WHERE profile=? AND revision<>(SELECT revision FROM profiles WHERE id=?)`,
      profile,
      profile,
    ),
    sql(
      env,
      `INSERT OR IGNORE INTO jobs(id,profile,revision,phase)
   SELECT ?,id,revision,
    CASE WHEN ? AND EXISTS(SELECT 1 FROM source_accounts s WHERE s.profile=profiles.id AND s.tokens IS NOT NULL
           AND s.resume_at<=? AND (? OR (s.ratings_synced_at IS NULL AND s.error IS NULL))) THEN 'sync'
         WHEN ? AND EXISTS(SELECT 1 FROM source_accounts s WHERE s.profile=profiles.id AND s.tokens IS NOT NULL
           AND s.trakt_history=1 AND s.history_synced_at IS NULL AND s.history_error IS NULL AND s.resume_at<=?) THEN 'trakt'
         WHEN EXISTS(SELECT 1 FROM history_accounts a WHERE a.profile=profiles.id AND a.source='nuvio' AND (? OR a.next_sync<=?) AND a.retry_at<=?) THEN 'nuvio'
         WHEN EXISTS(SELECT 1 FROM history_accounts a WHERE a.profile=profiles.id AND a.source='stremio' AND (? OR a.next_sync<=?) AND a.retry_at<=?) THEN 'stremio'
         WHEN EXISTS(SELECT 1 FROM items i WHERE i.profile=profiles.id) OR EXISTS(SELECT 1 FROM contributions c WHERE c.profile=profiles.id) THEN 'match'
         ELSE 'pool' END
    FROM profiles WHERE id=? AND next_due<=? AND fixture=?`,
      job,
      Number(traktEnabled(env)),
      now,
      Number(sync),
      Number(traktEnabled(env)),
      now,
      Number(sync),
      now,
      now,
      Number(sync),
      now,
      now,
      profile,
      now,
      Number(fixture(env)),
    ),
    sql(
      env,
      `UPDATE jobs SET lease=?,owner=? WHERE profile=? AND lease<=? AND
   EXISTS(SELECT 1 FROM profiles p WHERE p.id=? AND p.next_due<=? AND p.fixture=?) RETURNING id`,
      now + leaseMs,
      owner,
      profile,
      now,
      profile,
      now,
      Number(fixture(env)),
    ),
  ])
  const id = (res[2].results[0] as { id: string } | undefined)?.id
  if (!id) return false
  // Moving leased jobs off the head of the due index avoids starving other profiles.
  const moved = await sql(
    env,
    `UPDATE profiles SET next_due=?,retry_at=NULL,error=NULL WHERE id=? AND next_due<=?
   AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND owner=? AND revision=profiles.revision) RETURNING id`,
    now + leaseMs,
    profile,
    now,
    id,
    owner,
  ).first()
  if (!moved) return false
  try {
    await env.REFRESH_WORKFLOW.create({ id: owner, params: { job: id, owner } })
  } catch (error) {
    await recordError(env, 'workflow', 'dispatch', error)
    await sql(
      env,
      `UPDATE profiles SET error='Dispatcher busy. Retrying on the next hourly check.',retry_at=next_due WHERE id=?
     AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND owner=? AND revision=profiles.revision)`,
      profile,
      id,
      owner,
    ).run()
  }
  return true
}
export async function scheduled(env: Env) {
  const now = Date.now()
  const due = await sql(
    env,
    `SELECT p.id FROM profiles p WHERE p.next_due<=? AND p.fixture=? AND NOT EXISTS
 (SELECT 1 FROM jobs j WHERE j.profile=p.id AND j.revision=p.revision AND j.lease>?)
 ORDER BY p.next_due,p.id LIMIT 50`,
    now,
    Number(fixture(env)),
    now,
  ).all<{ id: string }>()
  for (const { id } of due.results) await dispatch(env, id, true)
  await env.DB.batch([
    sql(
      env,
      'DELETE FROM counters WHERE rowid IN (SELECT rowid FROM counters WHERE expires<? LIMIT 100)',
      now,
    ),
    sql(
      env,
      'DELETE FROM chunks WHERE rowid IN (SELECT rowid FROM chunks WHERE created<? LIMIT 100)',
      now - day * 2,
    ),
    sql(
      env,
      'DELETE FROM sessions WHERE rowid IN (SELECT rowid FROM sessions WHERE expires<? LIMIT 100)',
      now,
    ),
    sql(
      env,
      'DELETE FROM pools WHERE rowid IN (SELECT rowid FROM pools WHERE expires<? LIMIT 50)',
      now - day,
    ),
    sql(env, 'DELETE FROM error_events WHERE utc_day<?', Math.floor(now / day) - 14),
    sql(
      env,
      'DELETE FROM recommendation_history WHERE last_day<?',
      Math.floor(now / day) - ROTATION_MEMORY_DAYS,
    ),
    sql(
      env,
      'DELETE FROM recommendation_rows WHERE last_publish_day<?',
      Math.floor(now / day) - ROTATION_MEMORY_DAYS,
    ),
  ])
}

function enabledRegions(prefs: Preferences) {
  return prefs.rows.flatMap((row) => regionOf(row, prefs) ?? [])
}

function discoveryRegions(prefs: Preferences) {
  const regions = [...new Set(enabledRegions(prefs))]
  // Finish the original shared pool before adding any country-only titles.
  // This also keeps language cursors valid across a deployment.
  return [...regions.filter((r) => r.startsWith('lang-')), ...regions.filter((r) => r.startsWith('country-'))]
}

async function nextStage(env: Env, j: Job, p: Profile): Promise<Stage> {
  const local = fixture(env)
  const ids: number[] = JSON.parse(j.candidates)
  const prefs: Preferences = JSON.parse(p.preferences)
  const writes: D1PreparedStatement[] = []
  const hasHistory = p.nuvio || p.stremio || p.trakt_history
  const afterHistory = p.has_library || p.has_contrib ? 'match' : hasHistory ? 'recent' : 'pool'
  const afterTrakt = p.nuvio ? 'nuvio' : p.stremio ? 'stremio' : 'match'
  const afterDetails = aiEnabled(env) && p.has_contrib ? 'embed' : 'score'
  const taste: (Taste & { model?: string }) | undefined =
    j.taste && (j.phase === 'taste' || j.phase === 'score') ? JSON.parse(j.taste) : undefined
  // A workflow can resume on a newer release. Rebuild from the same candidates
  // and overwrite staged score pages from page zero before publishing.
  if (taste && taste.model !== modelKey) {
    return { phase: afterDetails, writes: [sql(env, 'UPDATE jobs SET taste=NULL WHERE id=?', j.id)] }
  }
  switch (j.phase) {
    case 'sync': {
      try {
        if (!(await syncPage(env, p.id, j.id))) return { phase: 'sync', external: true }
      } catch (error) {
        // Trakt records its own resume time. Let linked services finish
        // instead of parking their work behind a delayed ratings page.
        if (!(error instanceof SourceDelay) || !(p.nuvio || p.stremio)) throw error
        return { phase: afterTrakt, external: true }
      }
      return {
        // syncPage may just have added the profile's first ratings. The
        // library flags were read before that write and cannot skip matching.
        phase: p.trakt_history ? 'trakt' : afterTrakt,
        external: traktEnabled(env),
      }
    }
    case 'trakt':
      return { ...(await traktHistory(env, p.id)), phase: afterTrakt, external: true }
    case 'nuvio':
      return { ...(await historyPage(env, j, 'nuvio', p.stremio ? 'stremio' : afterHistory)), external: true }
    case 'stremio':
      return { ...(await historyPage(env, j, 'stremio', afterHistory)), external: true }
    case 'match': {
      const size = local ? 40 : 3
      const rows = await sql(
        env,
        `SELECT l.id FROM library l LEFT JOIN movies m ON l.id=m.id
   WHERE l.profile=? AND l.id>? AND l.kind='movie' AND (l.score IS NOT NULL OR l.watched=1) AND (m.expires IS NULL OR m.expires<=?
     OR (? AND m.data IS NOT NULL AND (m.data->>'tmdbMissing') IS NOT 1 AND json_type(m.data,'$.overview') IS NULL))
   ORDER BY l.id LIMIT ?`,
        p.id,
        j.cursor,
        Date.now(),
        Number(aiEnabled(env)),
        size,
      ).all<{ id: string }>()
      for (const { id } of rows.results) {
        const n = Number(id.slice(2))
        const m = local ? (n >= 989 && n <= 1000 ? null : fixtureMovie(n)) : await find(env, id, writes)
        if (m) writes.push(sql(env, 'DELETE FROM movies WHERE tmdb=? AND id<>?', m.tmdb, id))
        writes.push(store(env, m, id, m?.tmdb ?? null))
      }
      if (rows.results.length === size)
        return { phase: 'match', cursor: rows.results.at(-1)?.id, writes, external: !local }
      if (p.feature_version !== FEATURE_VERSION) writes.push(...resetAggregate(env, p.id))
      return { phase: 'aggregate', writes, external: !local && rows.results.length > 0 }
    }
    case 'aggregate': {
      const delta = await changes(env, j)
      return {
        phase: delta.more ? 'aggregate' : hasHistory ? 'recent' : 'pool',
        cursor: delta.more ? delta.cursor : '',
        writes: delta.writes,
        writeCost: delta.writeCost,
      }
    }
    case 'recent': {
      // Match a bounded window for taste. All older watches still exclude
      // candidates by ID, even if we have never fetched their full metadata.
      const watches = await sql(
        env,
        `WITH recent AS (
         SELECT min(w.id) id,max(w.tmdb) tmdb,max(w.watched_at) latest,coalesce(w.id,w.content_id) watch
         FROM history_watches w
         WHERE w.profile=? AND (w.id IS NOT NULL OR w.tmdb IS NOT NULL)
           AND NOT EXISTS(SELECT 1 FROM library l WHERE l.profile=w.profile AND l.id=w.id
             AND (l.score IS NOT NULL OR l.hidden=1))
         GROUP BY coalesce(w.id,w.content_id) ORDER BY latest DESC,watch LIMIT 40),
        numbered AS (SELECT *,row_number() OVER (ORDER BY latest DESC,watch) pos FROM recent)
        SELECT r.id,r.tmdb,r.pos FROM numbered r LEFT JOIN movies a ON a.id=r.id
        LEFT JOIN movies b ON b.tmdb=r.tmdb
        WHERE r.pos>? AND coalesce(a.expires,b.expires,0)<=? ORDER BY r.pos LIMIT 3`,
        p.id,
        Number(j.cursor),
        Date.now(),
      ).all<{ id: string | null; tmdb: number | null; pos: number }>()
      for (const { id, tmdb } of watches.results) {
        const movie = tmdb ? await details(env, tmdb, writes) : id ? await find(env, id, writes) : null
        const targetId = movie?.id ?? id ?? `missing-${tmdb}`
        if (movie) writes.push(sql(env, 'DELETE FROM movies WHERE tmdb=? AND id<>?', movie.tmdb, targetId))
        else if (tmdb && id)
          writes.push(sql(env, "DELETE FROM movies WHERE tmdb=? AND id LIKE 'missing-%' AND id<>?", tmdb, targetId))
        writes.push(store(env, movie, targetId, movie?.tmdb ?? tmdb))
      }
      return {
        phase: watches.results.length === 3 ? 'recent' : 'pool',
        cursor: watches.results.length === 3 ? String(watches.results[2].pos) : '',
        writes,
        external: watches.results.length > 0,
      }
    }
    case 'pool': {
      const tmdb = { fetched: 0 }
      const ids = local
        ? Array.from({ length: 160 }, (_, i) => 8002001 + i)
        : await pool(env, enabledRegions(prefs), await seedMovies(env, p.id), tmdb)
      return { phase: local ? 'details' : 'expand', ids, external: tmdb.fetched > 0 }
    }
    case 'expand': {
      const tmdb = { fetched: 0 }
      const expanded = await expandPool(env, enabledRegions(prefs), await seedMovies(env, p.id), ids, tmdb)
      const afterDirectors = enabledRegions(prefs).length ? 'regional' : 'details'
      return {
        phase: prefs.rows.includes('directors') && p.has_contrib ? 'directors' : afterDirectors,
        ids: expanded,
        external: tmdb.fetched > 0,
      }
    }
    case 'directors': {
      const tmdb = { fetched: 0 }
      return {
        phase: enabledRegions(prefs).length ? 'regional' : 'details',
        ids: await directorPool(env, await directorExamples(env, p.id), ids, tmdb),
        external: tmdb.fetched > 0,
      }
    }
    case 'regional': {
      const regions = discoveryRegions(prefs)
      const index = Number(j.cursor)
      const region = regions[index]
      if (!region) return { phase: 'details' }
      const tmdb = { fetched: 0 }
      const code = region.split('-')[1]
      const country = region.startsWith('country-')
      const found = country
        ? await countryPool(env, code, tmdb)
        : await languagePool(
            env,
            code,
            p.has_contrib ? await languageTaste(env, p.id, code) : { genres: [], seeds: [] },
            tmdb,
          )
      if (!found) return { phase: 'regional', cursor: j.cursor, external: true }
      // Fetch details and score overlapping films once. Keep the exact country
      // membership with this job, even if public pages expire before publication.
      const combined = new Set(ids)
      if (country) {
        const snapshot: CountrySnapshot = { ids: found, added: found.filter((id) => !combined.has(id)) }
        writes.push(
          sql(env, 'INSERT OR REPLACE INTO shelves VALUES(?,?,?,?)', p.id, j.id, `_${region}`, JSON.stringify(snapshot)),
        )
      }
      for (const id of found) combined.add(id)
      const more = index + 1 < regions.length
      return {
        phase: more ? 'regional' : 'details',
        cursor: more ? String(index + 1) : '',
        ids: [...combined],
        writes,
        external: tmdb.fetched > 0,
      }
    }
    case 'details': {
      // A second TMDB ID for one IMDb title can replace the first mapping
      // in the shared cache. Walk forward by position, as in the recent pass,
      // so a displaced mapping cannot cause an endless fetch loop.
      const size = local ? 40 : 6
      const start = Number(j.cursor)
      const now = Date.now()
      const recentCutoff = new Date(now - HOME_RELEASE_WAIT_DAYS * day).toISOString().slice(0, 10)
      // ORDER BY scans the entire input even with LIMIT. Probe a short window
      // on cold runs, then scan the rest once if cache hits leave spare slots.
      const missing: { tmdb: number; pos: number }[] = []
      const windowEnd = Math.min(start + size * 4, ids.length)
      for (const [from, to] of [[start, windowEnd], [windowEnd, ids.length]]) {
        if (from >= to || missing.length === size) break
        const page = await sql(
          env,
          `SELECT k.key + ? pos,k.value tmdb FROM json_each(?) k LEFT JOIN movies m ON k.value=m.tmdb
           WHERE m.expires IS NULL OR m.expires<=? OR (m.data IS NOT NULL AND (m.data->>'tmdbMissing') IS NOT 1
             AND ((? AND json_type(m.data,'$.overview') IS NULL)
               OR (json_extract(m.data,'$.release')>? AND json_type(m.data,'$.homeRelease') IS NULL)))
           ORDER BY k.key LIMIT ?`,
          from,
          JSON.stringify(ids.slice(from, to)),
          now,
          Number(aiEnabled(env)),
          recentCutoff,
          size - missing.length,
        ).all<{ tmdb: number; pos: number }>()
        missing.push(...page.results)
      }
      for (const { tmdb } of missing) {
        const m = local ? fixtureMovie(tmdb - 8000000) : await details(env, tmdb, writes)
        const targetId = m?.id ?? `missing-${tmdb}`
        if (m) writes.push(sql(env, 'DELETE FROM movies WHERE tmdb=? AND id<>?', m.tmdb, targetId))
        writes.push(store(env, m, targetId, tmdb))
      }
      const next = missing.length === size ? missing[size - 1].pos + 1 : ids.length
      const more = next < ids.length
      return {
        phase: more ? 'details' : hasHistory ? 'resolve' : afterDetails,
        cursor: more ? String(next) : '',
        writes,
        external: !local && missing.length > 0,
      }
    }
    case 'resolve':
      return resolveHistory(env, p.id, afterDetails)
    case 'embed':
      return embeddings(env,j)
    case 'taste':
      return tastePage(env, j, taste)
    case 'score': {
      const start = Number(j.cursor)
      const size = 180
      const scored = await score(env, p.id, ids.slice(start, start + size), taste, true)
      // The final pass needs only ranking, diversity and public display fields.
      for (const { movie } of scored.items) {
        movie.cast = []
        movie.keywords = []
        delete movie.directorIds
        delete movie.overview
        delete movie.semanticKey
      }
      writes.push(
        sql(
          env,
          'INSERT OR REPLACE INTO shelves VALUES(?,?,?,?)',
          p.id,
          j.id,
          `_${start}`,
          JSON.stringify(scored),
        ),
      )
      return start + size < ids.length
        ? { phase: 'score', cursor: String(start + size), writes }
        : { phase: 'publish', writes }
    }
    case 'publish': {
      // Freeze eligibility across all slices of one publication, including
      // retries that cross midnight. Older jobs have only a numeric offset.
      const [offset, timestamp] = j.cursor.split(':')
      const start = Number(offset)
      const publishTime = timestamp ? Number(timestamp) : Date.now()
      const rankingTime = local ? Date.UTC(2026, 11, 14) : publishTime
      const order = publishingOrder(prefs.rows)
      const requested = order.slice(start, start + 4)
      const today = Math.floor(publishTime / day)
      const readBatch = [
        sql(
          env,
          "SELECT row,picks FROM shelves WHERE profile=? AND version=? AND substr(row,1,1)='_' ORDER BY CAST(substr(row,2) AS INTEGER)",
          p.id,
          j.id,
        ),
        sql(
          env,
          `SELECT row,id,first_day,last_day,days_shown,best_rank,prev_days_shown,prev_last_day,prev_best_rank
           FROM recommendation_history WHERE profile=? AND last_day>=?`,
          p.id,
          today - ROTATION_MEMORY_DAYS,
        ),
        // Recover the last visible page from the active shelf for pre-migration rows.
        sql(
          env,
          `SELECT r.row,started_day,last_rotated_day,last_publish_day,prev_last_rotated_day,prev_last_publish_day,
             coalesce(r.latest_page, (
               SELECT (SELECT json_group_array(value->>'id') FROM json_each(s.picks) WHERE key<20)
               FROM shelves s WHERE s.profile=r.profile AND s.version=? AND s.row=r.row
             )) latest_page, r.prev_page
           FROM recommendation_rows r WHERE r.profile=? AND last_publish_day>=?`,
          p.active,
          p.id,
          today - ROTATION_MEMORY_DAYS,
        ),
        ...(start
          ? [
              sql(
                env,
                "SELECT row,picks FROM shelves WHERE profile=? AND version=? AND substr(row,1,1)<>'_'",
                p.id,
                j.id,
              ),
            ]
          : []),
      ]
      const readResults = await env.DB.batch(readBatch)
      const batches: ScoredBatch[] = []
      const countries = new Map<string, CountrySnapshot>()
      for (const { row, picks } of readResults[0].results as { row: string; picks: string }[]) {
        if (row.startsWith('_country-')) countries.set(row.slice(1), JSON.parse(picks))
        else batches.push(JSON.parse(picks))
      }
      if (!batches.length) throw new Error('Missing scoring checkpoint.')
      const filmsByRow = new Map<string, Map<string, RotationFilmEntry>>()
      for (const row of readResults[1].results as {
        row: string
        id: string
        first_day: number
        last_day: number
        days_shown: number
        best_rank: number
        prev_days_shown: number
        prev_last_day: number | null
        prev_best_rank: number
      }[]) {
        let map = filmsByRow.get(row.row)
        if (!map) {
          map = new Map()
          filmsByRow.set(row.row, map)
        }
        map.set(row.id, {
          id: row.id,
          firstDay: Number(row.first_day),
          lastDay: Number(row.last_day),
          daysShown: Number(row.days_shown),
          bestRank: Number(row.best_rank),
          prevDaysShown: Number(row.prev_days_shown),
          prevLastDay: row.prev_last_day === null ? null : Number(row.prev_last_day),
          prevBestRank: Number(row.prev_best_rank),
        })
      }
      const rowStates = new Map<string, RotationRowState>()
      for (const row of readResults[2].results as {
        row: string
        started_day: number
        last_rotated_day: number | null
        last_publish_day: number
        latest_page: string | null
        prev_last_rotated_day: number | null
        prev_last_publish_day: number | null
        prev_page: string | null
      }[]) {
        rowStates.set(row.row, {
          startedDay: Number(row.started_day),
          lastRotatedDay: row.last_rotated_day === null ? null : Number(row.last_rotated_day),
          lastPublishDay: Number(row.last_publish_day),
          latestPage: row.latest_page === null ? null : JSON.parse(row.latest_page),
          prevLastRotatedDay: row.prev_last_rotated_day === null ? null : Number(row.prev_last_rotated_day),
          prevLastPublishDay: row.prev_last_publish_day === null ? null : Number(row.prev_last_publish_day),
          prevPage: row.prev_page === null ? null : JSON.parse(row.prev_page),
        })
      }
      const rotation = new Map<string, RowRotationHistory>()
      for (const key of new Set([...filmsByRow.keys(), ...rowStates.keys()])) {
        rotation.set(key, {
          row: rowStates.get(key),
          films: filmsByRow.get(key) ?? new Map(),
        })
      }
      // Already staged rows supply the same exposure counts as a single
      // ranking pass. The user's order in the TV manifest stays untouched.
      const prior: PriorRows = {}
      if (start) {
        const staged = new Map(
          (readResults[3].results as { row: string; picks: string }[]).map((r) => [r.row, r.picks]),
        )
        for (const key of order.slice(0, start)) {
          const previous = staged.get(shelfKey(key, prefs))
          if (previous) prior[key] = JSON.parse(previous)
        }
      }
      // Unavailable titles would change the mean and spread for every
      // eligible movie, even though row selection later discards them.
      const all = batches.flatMap((b) => b.items.filter(({ movie }) => isWatchableRelease(movie, rankingTime)))
      const { items, countryItems, semantic } = prepareRankingPools(all, countries)
      const ranked = selectSpecificRows(
        { ...batches[0], items, countryItems },
        prefs,
        rankingTime,
        requested,
        prior,
        rotation,
        today,
      )
      if (ranked.mode === 'personalized') await applyRatingCaptions(env, p.id, ranked.rows, all)
      for (const key of requested) {
        const movies = ranked.rows[key]
        if (!movies) throw new Error('Missing ranked row.')
        // Do not duplicate cast, credits and feature data into each TV snapshot.
        const saved: SavedPick[] = movies.map(({ id, name, poster, release, genres, reason }) => ({
          id,
          name,
          poster,
          release,
          genres,
          reason,
        }))
        writes.push(
          sql(
            env,
            'INSERT OR REPLACE INTO shelves VALUES(?,?,?,?)',
            p.id,
            j.id,
            shelfKey(key, prefs),
            JSON.stringify(saved),
          ),
        )
      }
      // Keep the previous snapshot visible until every enabled row is saved.
      const cursor = start + requested.length
      if (cursor < prefs.rows.length) return { phase: 'publish', cursor: `${cursor}:${publishTime}`, writes }
      const eligibleIds = new Set(items.map((item) => item.movie.id))
      const filmUpdates: FilmHistoryUpdate[] = []
      const rowUpdates: RowStateUpdate[] = []
      for (const key of order) {
        const picks = ranked.rows[key] ?? prior[key]
        if (!picks) continue
        const storageRow = shelfKey(key, prefs)
        // Dropping a film that no longer qualifies should not consume a rotation.
        const group = countryItems.get(regionOf(key, prefs) ?? '')
        const eligible = group
          ? new Set(group.map(({ movie }) => movie.id))
          : key === 'for-you'
            ? new Set(items.filter(({ movie }) => eligibleForYou(movie)).map(({ movie }) => movie.id))
            : eligibleIds
        const next = advanceRowHistory(storageRow, rotation.get(storageRow), picks, today, eligible)
        filmUpdates.push(...next.films)
        if (next.row) rowUpdates.push(next.row)
      }
      if (filmUpdates.length) {
        writes.push(
          sql(
            env,
            `INSERT INTO recommendation_history(
               profile,row,id,first_day,last_day,days_shown,best_rank,prev_days_shown,prev_last_day,prev_best_rank
             )
             SELECT ?,value->>'row',value->>'id',value->>'firstDay',value->>'lastDay',value->>'daysShown',
                    value->>'bestRank',value->>'prevDaysShown',value->>'prevLastDay',value->>'prevBestRank'
             FROM json_each(?) WHERE true
             ON CONFLICT(profile,row,id) DO UPDATE SET
               first_day=excluded.first_day,
               last_day=excluded.last_day,
               days_shown=excluded.days_shown,
               best_rank=excluded.best_rank,
               prev_days_shown=excluded.prev_days_shown,
               prev_last_day=excluded.prev_last_day,
               prev_best_rank=excluded.prev_best_rank`,
            p.id,
            JSON.stringify(filmUpdates),
          ),
        )
      }
      if (rowUpdates.length) {
        writes.push(
          sql(
            env,
            `INSERT INTO recommendation_rows(
               profile,row,started_day,last_rotated_day,last_publish_day,prev_last_rotated_day,prev_last_publish_day,
               latest_page,prev_page
             )
             SELECT ?,value->>'row',value->>'startedDay',value->>'lastRotatedDay',value->>'lastPublishDay',
                    value->>'prevLastRotatedDay',value->>'prevLastPublishDay',value->>'latestPage',value->>'prevPage'
             FROM json_each(?) WHERE true
             ON CONFLICT(profile,row) DO UPDATE SET
               started_day=excluded.started_day,
               last_rotated_day=excluded.last_rotated_day,
               last_publish_day=excluded.last_publish_day,
               prev_last_rotated_day=excluded.prev_last_rotated_day,
               prev_last_publish_day=excluded.prev_last_publish_day,
               latest_page=excluded.latest_page,
               prev_page=excluded.prev_page`,
            p.id,
            JSON.stringify(rowUpdates),
          ),
        )
      }
      const writeCost = filmUpdates.length + rowUpdates.length || undefined
      const summary = { favorite: ranked.favorite, mode: ranked.mode, semantic }
      if (aiEnabled(env) && ranked.mode === 'personalized') {
        // Atomically serve a complete set of rows before optional caption
        // editing. Private TV links never depend on a generation request.
        writes.push(
          sql(
            env,
            'UPDATE profiles SET active=?,last_update=?,favorite=?,mode=?,semantic=? WHERE id=?',
            j.id,
            Date.now(),
            summary.favorite ?? null,
            summary.mode,
            Number(semantic),
            p.id,
          ),
          sql(env, "DELETE FROM shelves WHERE profile=? AND (version<>? OR substr(row,1,1)='_')", p.id, j.id),
        )
        return { phase: 'explain', cursor: JSON.stringify(summary), writes, writeCost }
      }
      return { ...complete(env, j, p, summary, writes), writeCost }
    }
    case 'explain': {
      const summary = JSON.parse(j.cursor) as {
        mode: string
        favorite?: string
        semantic: boolean
        offset?: number
      }
      const result = await explainShelves(env, j, summary.offset ?? 0)
      if (!result.done) {
        return {
          phase: 'explain',
          cursor: JSON.stringify({ ...summary, offset: result.nextOffset }),
          writes: result.writes,
          writeCost: result.writeCost,
        }
      }
      return { ...complete(env, j, p, summary, result.writes), writeCost: result.writeCost }
    }
    default:
      throw new Error('Unknown refresh stage.')
  }
}
function complete(env:Env,j:Job,p:Profile,ranked:{mode:string,favorite?:string,semantic:boolean},writes:D1PreparedStatement[]):Stage{
  const now=Date.now()
  // Rebuilding rows after an edit must not restart Trakt's 12-hour clock.
  // Keep the existing retry schedule for failed or throttled imports.
      writes.push(
        sql(
          env,
          `UPDATE profiles SET active=?,last_update=?,next_due=min(?+
   CASE WHEN EXISTS(SELECT 1 FROM source_accounts WHERE profile=? AND tokens IS NOT NULL) THEN ? ELSE ? END,
   coalesce((SELECT min(next_sync) FROM history_accounts WHERE profile=profiles.id),9223372036854775807),
   coalesce((SELECT CASE WHEN resume_at>? THEN resume_at
     WHEN ? AND s.error IS NULL THEN ratings_synced_at+? END
     FROM source_accounts s WHERE s.profile=profiles.id AND s.tokens IS NOT NULL),9223372036854775807)),
   favorite=?,mode=?,semantic=?,error=NULL,retry_at=NULL WHERE id=?`,
          j.id,
          now,
          now,
          p.id,
          day / 2,
          day,
          now,
          Number(traktEnabled(env)),
          day / 2,
          ranked.favorite ?? null,
          ranked.mode,
          Number(ranked.semantic),
          p.id,
        ),
        sql(env, "DELETE FROM shelves WHERE profile=? AND (version<>? OR substr(row,1,1)='_')", p.id, j.id),
        sql(env, 'DELETE FROM jobs WHERE id=?', j.id),
      )
  return {phase:'done',writes}
}
async function delay(env: Env, j: Job, message: string, at: number, failed = false) {
  await env.DB.batch([
    sql(
      env,
      `UPDATE profiles SET next_due=?,retry_at=?,error=? WHERE id=? AND revision=?
    AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND owner=?)`,
      at,
      at,
      message,
      j.profile,
      j.revision,
      j.id,
      j.owner,
    ),
    failed && j.attempt >= 3
      ? sql(env, 'DELETE FROM jobs WHERE id=? AND owner=?', j.id, j.owner)
      : sql(
          env,
          'UPDATE jobs SET lease=0,attempt=attempt+? WHERE id=? AND owner=?',
          Number(failed),
          j.id,
          j.owner,
        ),
  ])
}
function isGuardAbort(error: unknown) {
  const text =
    error instanceof Error
      ? `${error.message} ${error.cause instanceof Error ? error.cause.message : ''}`
      : String(error)
  return /CHECK constraint failed:\s*valid=1/i.test(text)
}
function mutationCost(env: Env, phase: string) {
  if (phase === 'publish') return 28
  if (phase === 'regional') return 24
  if (phase === 'explain') return 16
  if (fixture(env) && (phase === 'match' || phase === 'details')) return 140
  if (phase === 'match' || phase === 'recent' || phase === 'details') return 24
  return phase === 'score' ? 10 : 12
}
// One checkpoint per call. Only the current revision and owner may commit.
// Every statement, including cursor movement, succeeds or rolls back together.
export async function advance(env: Env, { job, owner }: Payload): Promise<boolean> {
  let j: Job | null
  let p: Profile | null
  let reserved: number
  try {
    j = await sql(env, 'SELECT * FROM jobs WHERE id=? AND owner=?', job, owner).first<Job>()
    if (!j) return false
    p = await sql(
      env,
      `SELECT *, EXISTS(SELECT 1 FROM history_accounts a WHERE a.profile=profiles.id AND source='nuvio') nuvio,
         EXISTS(SELECT 1 FROM history_accounts a WHERE a.profile=profiles.id AND source='stremio') stremio,
         (SELECT trakt_history FROM source_accounts s WHERE s.profile=profiles.id) trakt_history,
         EXISTS(SELECT 1 FROM contributions c WHERE c.profile=profiles.id) has_contrib,
         EXISTS(SELECT 1 FROM library l WHERE l.profile=profiles.id AND l.kind='movie' AND (l.score IS NOT NULL OR l.watched=1)) has_library
         FROM profiles WHERE id=? AND revision=?`,
      j.profile,
      j.revision,
    ).first<Profile>()
    if (!p || p.fixture !== Number(fixture(env))) return false
    reserved = mutationCost(env, j.phase)
    if (
      !(await spend(env, 'steps', stepBudget, day)) ||
      !(await spend(env, 'mutations', mutationBudget, day, reserved))
    ) {
      await delay(env, j, budgetMessage, (Math.floor(Date.now() / day) + 1) * day)
      return false
    }
    if (!fixture(env) && !env.TMDB_READ_TOKEN) {
      await delay(env, j, 'The server needs a TMDB read token. Your ratings are saved.', Date.now() + day)
      return false
    }
  } catch (error) {
    await recordError(env, 'workflow', 'advance:init', error)
    return false
  }
  let current: Job = j
  try {
    const tmdbPhases = new Set(['match', 'recent', 'pool', 'expand', 'directors', 'regional', 'details'])
    let checkedPause = false
    let next: Stage = { phase: current.phase }
    // Chain consecutive zero-I/O, zero-write cached stages within a single
    // workflow checkpoint so warm refreshes don't burn steps on no-ops.
    for (let hop = 0; hop < 8; hop++) {
      // Only the final stage can write. A cached list lookup can lead to a
      // larger detail batch, so reserve the difference before starting it.
      const cost = mutationCost(env, current.phase)
      if (cost > reserved) {
        if (!(await spend(env, 'mutations', mutationBudget, day, cost - reserved))) {
          await delay(env, j, budgetMessage, (Math.floor(Date.now() / day) + 1) * day)
          return false
        }
        reserved = cost
      }
      if (!fixture(env) && !checkedPause && tmdbPhases.has(current.phase)) {
        checkedPause = true
        const until = await tmdbPausedUntil(env)
        if (until) {
          await delay(env, j, 'TMDB requested a pause. Your previous rows are safe.', until)
          return false
        }
      }
      next = await nextStage(env, current, p)
      if (next.ids) current = { ...current, candidates: JSON.stringify(next.ids) }
      const stop =
        next.phase === 'done' ||
        next.phase === current.phase ||
        Boolean(next.external) ||
        Boolean(next.writes?.length) ||
        Boolean(next.writeCost) ||
        ['score', 'publish', 'explain', 'nuvio', 'stremio', 'sync', 'trakt'].includes(next.phase)
      if (stop) break
      current = { ...current, phase: next.phase, cursor: next.cursor ?? '' }
    }
    if (next.writeCost && !(await spend(env, 'mutations', mutationBudget, day, next.writeCost))) {
      await delay(env, j, budgetMessage, (Math.floor(Date.now() / day) + 1) * day)
      return false
    }
    const statements = [
      sql(
        env,
        `INSERT INTO guard SELECT EXISTS(SELECT 1 FROM jobs j JOIN profiles p
   ON j.profile=p.id WHERE j.id=? AND j.owner=? AND j.steps=? AND j.revision=p.revision)`,
        job,
        owner,
        j.steps,
      ),
      sql(env, 'DELETE FROM guard'),
      ...(next.writes ?? []),
    ]
    if (next.phase !== 'done')
      statements.push(
        sql(
          env,
          `UPDATE jobs SET steps=steps+1,phase=?,cursor=?,candidates=?,lease=?,attempt=0 WHERE id=?`,
          next.phase,
          next.cursor ?? '',
          current.candidates,
          Date.now() + leaseMs,
          job,
        ),
      )
    await env.DB.batch(statements)
    return next.phase !== 'done'
  } catch (error) {
    if (error instanceof DeferredNuvioSave) throw error
    // An optimistic-lock guard abort means a newer profile edit or claim
    // superseded this checkpoint while it was running — stop silently.
    if (isGuardAbort(error)) return false
    if (fixture(env))
      console.warn('Local refresh failed', current.phase, error instanceof Error ? error.message : 'unknown')
    await recordError(env, 'workflow', current.phase, error)
    try {
      if (error instanceof ProviderDelay) {
        await pauseTmdb(env, error.retryAfter)
      }
      const rate = error instanceof ProviderDelay || error instanceof SourceDelay
      const wait = Math.max(rate ? error.retryAfter : 0, j.attempt >= 3 ? day : 60000 * 2 ** j.attempt)
      await delay(
        env,
        j,
        rate
          ? 'Provider rate limit. Your saved rows are safe.'
          : `Refresh paused at ${current.phase}. Your previous rows are safe.`,
        Math.ceil(Date.now() + wait),
        true,
      )
    } catch (delayError) {
      await recordError(env, 'workflow', `${current.phase}:delay`, delayError)
    }
    return false
  }
}
export async function continueJob(env: Env, payload: Payload) {
  try {
    const owner = (await digest(`continue:${payload.job}:${payload.owner}`)).slice(0, 36)
    const claimed = await sql(
      env,
      'UPDATE jobs SET owner=?,lease=? WHERE id=? AND (owner=? OR owner=?) RETURNING id',
      owner,
      Date.now() + leaseMs,
      payload.job,
      payload.owner,
      owner,
    ).first()
    if (claimed) await env.REFRESH_WORKFLOW.create({ id: owner, params: { job: payload.job, owner } })
  } catch (error) {
    await recordError(env, 'workflow', 'continue', error)
    throw error
  }
}
