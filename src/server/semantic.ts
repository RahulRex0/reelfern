import { baseline } from '../engine/scoring'
import { emptyTaste, includeRating, movieText, pack, unpack, type Taste } from '../engine/semantic'
import { aiEnabled, embed, EMBED_DIMENSIONS, EMBED_MODEL, recordCache } from '../providers/ai'
import type { Movie } from '../shared/types'
import { sql, type Job } from './common'

export const modelKey = `${EMBED_MODEL}:${EMBED_DIMENSIONS}:1`
const group=24

// Keep profile data out of the public cache. Compare the exact text hash on
// every lookup, including during a rolling refresh of shared movie details.
export async function embeddings(env:Env,j:Job){
  if(!aiEnabled(env))return {phase:'score'}
  const batch=Number(j.cursor)
  const join=`WITH chosen AS (
      SELECT c.id FROM contributions c WHERE c.profile=?
      UNION SELECT m.id FROM json_each(?) k JOIN movies m ON k.value=m.tmdb
    ), candidates AS (
      SELECT m.id,m.data,e.vector FROM chosen JOIN movies m ON m.id=chosen.id
      LEFT JOIN movie_embeddings e ON e.id=m.id AND e.model=? AND e.signature=m.data->>'semanticKey'
      WHERE m.data IS NOT NULL AND m.data->>'semanticKey' IS NOT NULL
    )`
  const args=[j.profile,j.candidates,modelKey]
  const read = sql(env, `${join} SELECT id,data FROM candidates WHERE vector IS NULL ORDER BY id LIMIT ?`, ...args, group)
  const [missing, counts] = await env.DB.batch(
    batch ? [read] : [read, sql(env, `${join} SELECT count(*) n,count(vector) hits FROM candidates`, ...args)],
  )
  if (counts) {
    const { n, hits } = counts.results[0] as { n: number; hits: number }
    await recordCache(env, 'embed', Number(hits), Number(n) - Number(hits))
  }
  if (!missing.results.length) return { phase: 'taste' }
  const films = (missing.results as { data: string }[]).map((r) => JSON.parse(r.data) as Movie)
  const vectors=await embed(env,films.map(movieText))
  if(!vectors)return {phase:'taste'}
  const data=films.map((movie,i)=>({id:movie.id,key:movie.semanticKey,vector:pack(vectors[i])}))
  const writes=[sql(env,`INSERT INTO movie_embeddings(id,model,signature,vector)
    SELECT m.id,?,f.value->>'key',f.value->>'vector' FROM json_each(?) f JOIN movies m ON m.id=(f.value->>'id')
    WHERE m.data->>'semanticKey'=(f.value->>'key')
    ON CONFLICT(id) DO UPDATE SET model=excluded.model,signature=excluded.signature,vector=excluded.vector
    WHERE signature<>excluded.signature OR model<>excluded.model`,modelKey,JSON.stringify(data))]
  // Additional work waits for the next refresh. A long library cannot starve
  // the other profiles or force a partial taste vector into production.
  const more=films.length===group && batch<17
  return {phase:more?'embed':'taste',cursor:more?String(batch+1):'',writes,writeCost:data.length}
}

export async function tastePage(env:Env,j:Job){
  const taste:Taste=j.taste?JSON.parse(j.taste):emptyTaste()
  const [counts,items]=await env.DB.batch([
    sql(env,'SELECT count(*) n, coalesce(sum(score),0) total FROM contributions WHERE profile=?',j.profile),
    sql(env,`SELECT c.id,c.score,e.vector FROM contributions c LEFT JOIN movie_embeddings e
    ON e.id=c.id AND e.signature=c.movie->>'semanticKey' AND e.model=?
    WHERE c.profile=? AND c.id>? ORDER BY c.id LIMIT 160`,modelKey,j.profile,j.cursor)
  ])
  const { n, total } = counts.results[0] as { n: number; total: number }
  const base = baseline({ n: Number(n), sum: Number(total) })
  const rows = items.results as { id: string; score: number; vector: string | null }[]
  for (const row of rows) {
    const v = row.vector ? unpack(row.vector) : []
    if (v.length !== EMBED_DIMENSIONS)
      return { phase: 'score', writes: [sql(env, 'UPDATE jobs SET taste=NULL WHERE id=?', j.id)] }
    includeRating(taste, v, Number(row.score), base)
  }
  const more = taste.total < Number(n) && rows.length === 160
  return {
    phase: more ? 'taste' : 'score',
    cursor: more ? String(rows.at(-1)?.id ?? '') : '',
    writes: [
      sql(
        env,
        'UPDATE jobs SET taste=? WHERE id=?',
        more || (n && taste.total === n) ? JSON.stringify(taste) : null,
        j.id,
      ),
    ],
  }
}
