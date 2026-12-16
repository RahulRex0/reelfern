import { ROW_SIZE, type Rated, type ScoredBatch } from '../engine'
import { captionMatcher, exploreReason, withWatchDetail } from '../engine/captions'
import { representatives } from '../engine/interests'
import { sql } from './common'
import type { Movie, PickMovie, RowId } from '../shared/types'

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

// Caption evidence is independent of the small sample used to rank candidates.
// Process each publish checkpoint once, including alternate picks and mixed rows.
export async function applyRatingCaptions(
  env: Env,
  profile: string,
  rows: Partial<Record<RowId, PickMovie[]>>,
  items: ScoredBatch['items'],
) {
  const eligible = Object.entries(rows).filter(
    (entry): entry is [string, PickMovie[]] =>
      entry[0] !== 'because' && entry[0] !== 'directors' && !!entry[1],
  )
  const contexts = new Map(items.filter((item) => item.ratingCaption).map((item) => [item.movie.id, item]))
  const ids = new Set(
    eligible.flatMap(([, picks]) => picks.map((p) => p.id)).filter((id) => contexts.has(id)),
  )
  if (!ids.size) return

  // Score checkpoints omit cast and keywords. Recover them just for the
  // distinct selected films, without growing the checkpoints or TV snapshots.
  const cards = await sql(
    env,
    'SELECT m.data FROM json_each(?) k JOIN movies m ON m.id=k.value WHERE m.data IS NOT NULL',
    JSON.stringify([...ids]),
  ).all<{ data: string }>()
  const matcher = captionMatcher(
    cards.results.map(({ data }) => JSON.parse(data) as Movie),
    ROW_SIZE,
  )
  const pageSize = 256
  let cursor = ''
  for (;;) {
    const page = await sql(
      env,
      `SELECT c.id,c.score,l.date,json_remove(c.movie,'$.overview','$.poster','$.semanticKey') movie
       FROM contributions c JOIN library l ON l.profile=c.profile AND l.id=c.id
       WHERE c.profile=? AND c.id>? AND c.score>=7 AND l.hidden=0 AND l.score=c.score AND l.kind='movie'
       ORDER BY c.id LIMIT ?`,
      profile,
      cursor,
      pageSize,
    ).all<Example & { id: string; date: string | null }>()
    for (const row of page.results) {
      matcher.consider(JSON.parse(row.movie) as Movie, row.score, row.date ?? '')
      cursor = row.id
    }
    if (page.results.length < pageSize) break
  }

  for (const [key, picks] of eligible) {
    const uses = new Map<number, number>()
    for (const pick of picks) {
      const item = contexts.get(pick.id)
      if (!item) continue
      const proof = matcher.reason(pick.id, uses)
      if (!proof) continue
      const reason = withWatchDetail(proof, item.ratingCaption?.watchDetail)
      pick.reason = key === 'explore' ? exploreReason(reason, item.stretch) : reason
    }
  }
}
