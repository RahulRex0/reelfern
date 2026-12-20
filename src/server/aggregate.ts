import { unpack, semanticAffinity, type Taste } from '../engine/semantic'
import { modelKey } from './semantic'
import { exemplarQuery, decodeExamples, type Example } from './references'
export { exemplars } from './references'
import {
  features,
  emptyAggregate,
  update,
  scoreBatch,
  FEATURE_VERSION,
  WATCH_WINDOW,
  type ScoredBatch,
} from '../engine'
import type { Movie } from '../shared/types'
import { sql, excluded, type Job } from './common'

type Change = {
  id: string
  score: number | null
  data: string | null
  old_score: number | null
  old_movie: string | null
}
type Delta = { feature: string; a: number; b: number; directors: number }
export function resetAggregate(env: Env, p: string) {
  return [
    sql(env, 'DELETE FROM vectors WHERE profile=?', p),
    sql(env, 'DELETE FROM contributions WHERE profile=?', p),
    sql(env, 'UPDATE profiles SET feature_version=? WHERE id=?', FEATURE_VERSION, p),
  ]
}
// Both the old film snapshot and score are needed to undo a metadata edit.
// Use independent one-movie aggregates so a negative delta never underflows.
export async function changes(env: Env, j: Job) {
  const p = j.profile
  const rows = await sql(
    env,
    `SELECT l.id,l.score,m.data,c.score old_score,c.movie old_movie FROM library l
  LEFT JOIN contributions c ON c.profile=l.profile AND c.id=l.id
  LEFT JOIN movies m ON m.id=l.id AND l.kind='movie' AND l.score IS NOT NULL
  WHERE l.profile=? AND l.id>? AND ((m.data IS NOT NULL AND (c.movie IS NOT m.data OR c.score IS NOT l.score))
   OR (m.data IS NULL AND c.movie IS NOT NULL)) ORDER BY l.id LIMIT 18`,
    p,
    j.cursor,
  ).all<Change>()
  const changes = new Map<string, Delta>()
  function apply(movie: string, score: number, sign: number) {
    const agg = emptyAggregate()
    update(agg, JSON.parse(movie), score)
    for (const feature in agg.A) {
      const v = changes.get(feature) ?? { feature, a: 0, b: 0, directors: 0 }
      v.a += sign * agg.A[feature]
      v.b += sign * agg.B[feature]
      v.directors += sign * (agg.favoriteDirectors[feature] ?? 0)
      changes.set(feature, v)
    }
  }
  const writes: D1PreparedStatement[] = []
  for (const row of rows.results) {
    if (row.old_movie && row.old_score) apply(row.old_movie, row.old_score, -1)
    if (row.data && row.score) {
      apply(row.data, row.score, 1)
      writes.push(
        sql(
          env,
          `INSERT INTO contributions VALUES(?,?,?,?) ON CONFLICT(profile,id)
    DO UPDATE SET score=excluded.score,movie=excluded.movie`,
          p,
          row.id,
          row.score,
          row.data,
        ),
      )
    } else writes.push(sql(env, 'DELETE FROM contributions WHERE profile=? AND id=?', p, row.id))
  }
  if (changes.size) {
    const data = JSON.stringify(Array.from(changes.values()))
    writes.push(
      sql(
        env,
        `INSERT INTO vectors SELECT ?,value->>'feature',value->>'a',value->>'b',value->>'directors'
   FROM json_each(?) WHERE true ON CONFLICT(profile,feature) DO UPDATE SET
   a=vectors.a+excluded.a,b=vectors.b+excluded.b,directors=vectors.directors+excluded.directors`,
        p,
        data,
      ),
      sql(
        env,
        `DELETE FROM vectors WHERE profile=? AND a<1e-10 AND feature IN (SELECT value->>'feature' FROM json_each(?))`,
        p,
        data,
      ),
    )
  }
  return {
    writes,
    writeCost: changes.size + rows.results.length * 3,
    more: rows.results.length === 18,
    cursor: rows.results.at(-1)?.id ?? '',
  }
}
// A favorite director may recur outside the twelve highest-rated films.
// Send only two examples per director to the bounded credits lookup.
export async function directorExamples(env: Env, p: string) {
  const result = await sql(
    env,
    `WITH distinct_directors AS (
       SELECT DISTINCT c.id,c.score,d.value director
       FROM contributions c,json_each(c.movie,'$.directorIds') d
       WHERE c.profile=? AND c.score>=7
         AND NOT EXISTS(SELECT 1 FROM items i WHERE i.profile=c.profile AND i.id=c.id AND i.hidden=1)
     ), credits AS (
       SELECT id,director, row_number() OVER (PARTITION BY director ORDER BY score DESC,id) rn,
         count(*) OVER (PARTITION BY director) n
       FROM distinct_directors
     )
     SELECT c.movie FROM credits x JOIN contributions c ON c.profile=? AND c.id=x.id
     WHERE x.n>=2 AND x.rn<=2 ORDER BY x.n DESC,x.director,x.rn LIMIT 6`,
    p,
    p,
  ).all<{ movie: string }>()
  return result.results.map((r) => JSON.parse(r.movie) as Movie)
}

// Walk the recency index. Select one record per film BEFORE the limit,
// breaking timestamp ties by source and content ID. This preserves the full
// window when both services report the same watch or use different IDs.
function watchQuery(env: Env, p: string) {
  return sql(
    env,
    `WITH connected AS (
     SELECT w.id,w.watched_at FROM history_watches w JOIN movies m ON m.id=w.id
     WHERE w.profile=? AND w.id IS NOT NULL AND m.data IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM items i WHERE i.profile=w.profile AND i.id=w.id
                       AND (i.hidden=1 OR i.manual IS NOT NULL OR i.letterboxd_score IS NOT NULL))
       AND NOT EXISTS (SELECT 1 FROM ratings r WHERE r.profile=w.profile AND r.id=w.id)
       AND NOT EXISTS (SELECT 1 FROM history_watches newer INDEXED BY history_by_movie
                       WHERE newer.profile=w.profile AND newer.id=w.id
                         AND (newer.watched_at,newer.source,newer.content_id)>
                             (w.watched_at,w.source,w.content_id))
     ORDER BY w.watched_at DESC,w.id LIMIT ?
    ), diary AS (
     SELECT i.id,i.letterboxd_at watched_at FROM items i JOIN movies m ON m.id=i.id
     WHERE i.profile=? AND i.letterboxd_at IS NOT NULL AND m.data IS NOT NULL
       AND i.hidden=0 AND i.manual IS NULL AND i.letterboxd_score IS NULL
       AND NOT EXISTS (SELECT 1 FROM ratings r WHERE r.profile=i.profile AND r.id=i.id)
     ORDER BY i.letterboxd_at DESC,i.id LIMIT ?
    ), recent AS (
     SELECT id,max(watched_at) watched_at FROM (SELECT * FROM connected UNION ALL SELECT * FROM diary)
     GROUP BY id ORDER BY watched_at DESC,id LIMIT ?
    )
    SELECT m.data,w.watched_at FROM recent w JOIN movies m ON m.id=w.id ORDER BY w.watched_at DESC,w.id`,
    p,
    WATCH_WINDOW,
    p,
    WATCH_WINDOW,
    WATCH_WINDOW,
  )
}

// Completed watches outrank inferred dates from batch imports. Ratings on a
// watched movie can veto it as a seed without double counting the watch.
export function recentQuery(env: Env, p: string) {
  return sql(
    env,
    `WITH observed AS (
    SELECT w.id,max(w.watched_at) at FROM (
      SELECT coalesce(w.id,m.id) AS id,w.watched_at FROM history_watches w
      LEFT JOIN movies m ON w.id IS NULL AND m.tmdb=w.tmdb AND m.data IS NOT NULL
      WHERE w.profile=? AND (w.id IS NOT NULL OR m.id IS NOT NULL)
      UNION ALL SELECT id,letterboxd_at FROM items WHERE profile=? AND letterboxd_at IS NOT NULL
      UNION ALL SELECT id,watched_at FROM items WHERE profile=? AND watched=1 AND watched_at IS NOT NULL
    ) w GROUP BY 1
  ), seeds AS (
    SELECT w.id,1 priority,w.at at FROM observed w LEFT JOIN library l ON l.id=w.id AND l.profile=?
      WHERE coalesce(l.hidden,0)=0 AND (l.score IS NULL OR l.score>=7) AND coalesce(l.kind,'movie')='movie'
    UNION ALL SELECT l.id,0 priority,unixepoch(l.date)*1000 at FROM library l
      WHERE l.profile=? AND l.kind='movie' AND l.score>=7 AND l.hidden=0 AND NOT EXISTS(SELECT 1 FROM observed w WHERE w.id=l.id)
  )
  SELECT m.data, CASE WHEN s.priority=1 THEN s.at END watched_at FROM seeds s JOIN movies m ON m.id=s.id AND m.data IS NOT NULL
    ORDER BY s.priority DESC,s.at DESC,s.id LIMIT 5`,
    p,
    p,
    p,
    p,
    p,
  )
}
type Observed = { data: string; watched_at: number | null }
function observed(rows: Observed[], timed: boolean) {
  return rows.map(({ data, watched_at }) => {
    const movie = JSON.parse(data) as Movie
    if (timed && watched_at != null) movie.watchedAt = watched_at
    return movie
  })
}

export async function seedMovies(env: Env, p: string) {
  const [watched, ratings] = await env.DB.batch([recentQuery(env, p), exemplarQuery(env, p)])
  const recent = observed(watched.results as Observed[], false)
  const favourites = decodeExamples(ratings.results as Example[]).map((r) => r.movie)
  // Keep the latest eligible watch as the first seed. Rotate across balanced
  // favourites next, falling back to earlier watches for unscored profiles.
  const lead = recent[0] ?? favourites[0]
  if (!lead) return []
  const others = favourites.filter((m) => m.tmdb !== lead.tmdb)
  return [lead, ...(others.length ? others : recent.slice(1))]
}

// Project only the relevant sparse coordinates. Memory and serialized input
// remain bounded even if an entire history has a unique cast on every film.
export async function score(
  env: Env,
  p: string,
  ids: number[],
  taste?: Taste,
  watchSeeds = false,
): Promise<ScoredBatch> {
  const rows = (
    await sql(
      env,
      `SELECT m.data,e.vector FROM json_each(?) keys JOIN movies m ON keys.value=m.tmdb
    LEFT JOIN movie_embeddings e ON e.id=m.id AND e.signature=m.data->>'semanticKey' AND e.model=?
    WHERE m.data IS NOT NULL AND (m.data->>'tmdbMissing') IS NOT 1 AND ${excluded('m.id')} ORDER BY keys.key`,
      JSON.stringify(ids),
      taste ? modelKey : '',
      p,
    ).all<{ data: string; vector: string | null }>()
  ).results
  const movies = rows.map((x) => JSON.parse(x.data) as Movie)
  const keys = [...new Set(movies.flatMap((m) => Object.keys(features(m))))]
  const vector = emptyAggregate()
  // Read all preference signals in one D1 transaction, after projecting
  // candidate features. Watch history adds no additional round trips.
  const [counts, part, samples, watches, seeds] = await env.DB.batch([
    sql(env, 'SELECT score,count(*) n FROM contributions WHERE profile=? GROUP BY score', p),
    sql(
      env,
      `SELECT feature,a,b,directors FROM vectors WHERE profile=? AND feature IN (SELECT value FROM json_each(?))`,
      p,
      JSON.stringify(keys),
    ),
    exemplarQuery(env, p),
    watchQuery(env, p),
    ...(watchSeeds ? [recentQuery(env, p)] : []),
  ])
  for (const { score, n } of counts.results as { score: number; n: number }[]) {
    vector.n += n
    vector.sum += score * n
    vector.histogram[score] = n
  }
  for (const { feature, a, b, directors } of part.results as Delta[]) {
    vector.A[feature] = a
    vector.B[feature] = b
    if (directors) vector.favoriteDirectors[feature] = directors
  }
  const recent = observed(watches.results as Observed[], watchSeeds)
  const anchors = seeds ? observed(seeds.results as Observed[], true) : undefined
  const result = scoreBatch(
    vector,
    movies,
    decodeExamples(samples.results as Example[]),
    undefined,
    recent,
    anchors,
  )
  if (taste) {
    const vectors = new Map(movies.map((m, i) => [m.id, rows[i].vector]))
    for (const item of result.items) {
      const v = vectors.get(item.movie.id)
      if (v) {
        item.semantic = semanticAffinity(taste, unpack(v))
        if (item.semantic !== undefined && taste.total) item.coverage = taste.count / taste.total
      }
    }
  }
  return result
}
