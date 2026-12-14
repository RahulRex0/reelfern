import {unpack,semanticAffinity,type Taste} from '../engine/semantic'
import {modelKey} from './semantic'
import {
  features,
  emptyAggregate,
  update,
  scoreBatch,
  FEATURE_VERSION,
  WATCH_WINDOW,
  type Rated,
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
type Example = { movie: string; score: number }
function exemplarQuery(env: Env, p: string) {
  return sql(
    env,
    `SELECT movie,score FROM contributions WHERE profile=? AND score>=7 ORDER BY score DESC,id LIMIT 12`,
    p,
  )
}
function decodeExamples(rows: Example[]): Rated[] {
  return rows.map((r) => ({ movie: JSON.parse(r.movie) as Movie, score: r.score }))
}
export async function exemplars(env: Env, p: string) {
  return decodeExamples((await exemplarQuery(env, p).all<Example>()).results)
}

// A favorite director may recur outside the twelve highest-rated films.
// Send only two examples per director to the bounded credits lookup.
export async function directorExamples(env: Env, p: string) {
  const result = await sql(
    env,
    `WITH credits AS (
       SELECT c.id,d.value director, row_number() OVER (PARTITION BY d.value ORDER BY c.score DESC,c.id) rn,
         count(*) OVER (PARTITION BY d.value) n
       FROM contributions c,json_each(c.movie,'$.directorIds') d
       WHERE c.profile=? AND c.score>=7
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
    `SELECT m.data FROM history_watches w JOIN movies m ON m.id=w.id
     WHERE w.profile=? AND w.id IS NOT NULL AND m.data IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM items i WHERE i.profile=w.profile AND i.id=w.id
                       AND (i.hidden=1 OR i.manual IS NOT NULL))
       AND NOT EXISTS (SELECT 1 FROM ratings r WHERE r.profile=w.profile AND r.id=w.id)
       AND NOT EXISTS (SELECT 1 FROM history_watches newer INDEXED BY history_by_movie
                       WHERE newer.profile=w.profile AND newer.id=w.id
                         AND (newer.watched_at,newer.source,newer.content_id)>
                             (w.watched_at,w.source,w.content_id))
     ORDER BY w.watched_at DESC,w.id LIMIT ?`,
    p,
    WATCH_WINDOW,
  )
}

// Completed watches outrank inferred dates from batch imports. Ratings on a
// watched movie can veto it as a seed without double counting the watch.
function recentQuery(env:Env,p:string){
  return sql(env,`WITH observed AS (
    SELECT id,max(watched_at) at FROM (
      SELECT id,watched_at FROM history_watches WHERE profile=? AND id IS NOT NULL
      UNION ALL SELECT id,watched_at FROM items WHERE profile=? AND watched=1 AND watched_at IS NOT NULL
    ) GROUP BY id
  ), seeds AS (
    SELECT w.id,1 priority,w.at at FROM observed w JOIN library l ON l.id=w.id AND l.profile=?
      WHERE l.hidden=0 AND (l.score IS NULL OR l.score>=7) AND l.kind='movie'
    UNION ALL SELECT l.id,0 priority,unixepoch(l.date)*1000 at FROM library l
      WHERE l.profile=? AND l.kind='movie' AND l.score>=7 AND l.hidden=0 AND NOT EXISTS(SELECT 1 FROM observed w WHERE w.id=l.id)
  )
  SELECT m.data FROM seeds s JOIN movies m ON m.id=s.id AND m.data IS NOT NULL
    ORDER BY s.priority DESC,s.at DESC,s.id LIMIT 5`,p,p,p,p)
}
export async function seedMovies(env:Env,p:string) {
  const [watched,ratings]=await env.DB.batch([recentQuery(env,p),exemplarQuery(env,p)])
  const seeds=[...(watched.results as { data: string }[]).map(x=>JSON.parse(x.data) as Movie),...decodeExamples(ratings.results as Example[]).map(r=>r.movie)]
  return [...new Map(seeds.map(m=>[m.id,m])).values()]
}

// Project only the relevant sparse coordinates. Memory and serialized input
// remain bounded even if an entire history has a unique cast on every film.
export async function score(env: Env, p: string, ids: number[],taste?:Taste,watchSeeds=false): Promise<ScoredBatch> {
  const rows = (
    await sql(
      env,
      `SELECT m.data,e.vector FROM json_each(?) keys JOIN movies m ON keys.value=m.tmdb
    LEFT JOIN movie_embeddings e ON e.id=m.id AND e.signature=m.data->>'semanticKey' AND e.model=?
    WHERE m.data IS NOT NULL AND ${excluded('m.id')} ORDER BY keys.key`,
      JSON.stringify(ids),
      taste?modelKey:'',
      p,
    ).all<{ data: string,vector:string|null }>()
  ).results
  const movies=rows.map((x) => JSON.parse(x.data) as Movie)
  const keys = [...new Set(movies.flatMap((m) => Object.keys(features(m))))]
  const vector = emptyAggregate()
  // Read all preference signals in one D1 transaction, after projecting
  // candidate features. Watch history adds no additional round trips.
  const [counts, part, samples, watches,seeds] = await env.DB.batch([
    sql(env, 'SELECT score,count(*) n FROM contributions WHERE profile=? GROUP BY score', p),
    sql(
      env,
      `SELECT feature,a,b,directors FROM vectors WHERE profile=? AND feature IN (SELECT value FROM json_each(?))`,
      p,
      JSON.stringify(keys),
    ),
    exemplarQuery(env, p),
    watchQuery(env, p),
    ...(watchSeeds?[recentQuery(env,p)]:[]),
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
  const recent = (watches.results as { data: string }[]).map((r) => JSON.parse(r.data) as Movie)
  const anchors=(seeds?.results as { data: string }[] | undefined)?.map(x=>JSON.parse(x.data) as Movie)
  const result=scoreBatch(vector,movies,decodeExamples(samples.results as Example[]),undefined,recent,anchors)
  if(taste){
    const vectors=new Map(movies.map((m,i)=>[m.id,rows[i].vector]))
    for(const item of result.items){
      const v=vectors.get(item.movie.id)
      if(v)item.semantic=semanticAffinity(taste,unpack(v))
    }
  }
  return result
}
