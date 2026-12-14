import {
  features,
  emptyAggregate,
  update,
  scoreBatch,
  FEATURE_VERSION,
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
export async function exemplars(env: Env, p: string) {
  const rows = await sql(
    env,
    `SELECT movie,score FROM contributions WHERE profile=? AND score>=7 ORDER BY score DESC,id LIMIT 12`,
    p,
  ).all<{ movie: string; score: number }>()
  return rows.results.map((r) => ({ movie: JSON.parse(r.movie) as Movie, score: r.score })) satisfies Rated[]
}
// Project only the relevant sparse coordinates. Memory and serialized input
// remain bounded even if an entire history has a unique cast on every film.
export async function score(env: Env, p: string, ids: number[]): Promise<ScoredBatch> {
  const movies = (
    await sql(
      env,
      `SELECT m.data FROM json_each(?) keys JOIN movies m ON keys.value=m.tmdb
    WHERE m.data IS NOT NULL AND ${excluded('m.id')} ORDER BY keys.key`,
      JSON.stringify(ids),
      p,
    ).all<{ data: string }>()
  ).results.map((x) => JSON.parse(x.data) as Movie)
  const keys = [...new Set(movies.flatMap((m) => Object.keys(features(m))))]
  const vector = emptyAggregate()
  const counts = await sql(
    env,
    'SELECT score,count(*) n FROM contributions WHERE profile=? GROUP BY score',
    p,
  ).all<{ score: number; n: number }>()
  for (const { score, n } of counts.results) {
    vector.n += n
    vector.sum += score * n
    vector.histogram[score] = n
  }
  const part = await sql(
    env,
    `SELECT feature,a,b,directors FROM vectors WHERE profile=? AND feature IN (SELECT value FROM json_each(?))`,
    p,
    JSON.stringify(keys),
  ).all<Delta>()
  for (const { feature, a, b, directors } of part.results) {
    vector.A[feature] = a
    vector.B[feature] = b
    if (directors) vector.favoriteDirectors[feature] = directors
  }
  return scoreBatch(vector, movies, await exemplars(env, p))
}
