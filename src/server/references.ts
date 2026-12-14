import type { Rated } from '../engine'
import { representatives } from '../engine/interests'
import { sql } from './common'
import type { Movie } from '../shared/types'

export type Example = { movie: string; score: number }
// Select one favourite per language before taking a second from any.
// Keep movie JSON out of the sort and bound the data sent to each scoring step.
export function exemplarQuery(env: Env, p: string) {
  return sql(
    env,
    `WITH ranked AS (
       SELECT c.id,c.score,((c.movie->>'tmdb') * 2654435761) & 4294967295 AS tie,row_number() OVER (
         PARTITION BY c.movie->>'language'
         ORDER BY c.score DESC, ((c.movie->>'tmdb') * 2654435761) & 4294967295, c.id
       ) AS position
       FROM contributions c WHERE c.profile=? AND c.score>=7
         AND NOT EXISTS(SELECT 1 FROM items i WHERE i.profile=c.profile AND i.id=c.id AND i.hidden=1)
     ), sample AS (
       SELECT id FROM ranked ORDER BY position,score DESC,tie,id LIMIT 64
     )
     SELECT c.movie,c.score FROM sample s JOIN contributions c ON c.profile=? AND c.id=s.id`,
    p,
    p,
  )
}
export function decodeExamples(rows: Example[]): Rated[] {
  return representatives(rows.map((r) => ({ movie: JSON.parse(r.movie) as Movie, score: r.score })))
}
export async function exemplars(env: Env, p: string) {
  return decodeExamples((await exemplarQuery(env, p).all<Example>()).results)
}
