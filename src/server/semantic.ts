import { exemplars } from './references'
import { HOME_RELEASE_WAIT_DAYS } from '../engine'
import { baseline } from '../engine/scoring'
import { ENGLISH_MIN_VOTES } from '../engine/votes'
import {
  centerTaste,
  emptyTaste,
  includeRating,
  movieText,
  pack,
  unpack,
  similarity,
  semanticAffinity,
  type Taste,
} from '../engine/semantic'
import { aiEnabled, embed, EMBED_DIMENSIONS, EMBED_MODEL, recordCache } from '../providers/ai'
import type { Movie } from '../shared/types'
import { sql, excluded, day, type Job } from './common'

export const modelKey = `${EMBED_MODEL}:${EMBED_DIMENSIONS}:1`
const group = 24

// Keep profile data out of the public cache. Compare the exact text hash on
// every lookup, including during a rolling refresh of shared movie details.
export async function embeddings(env: Env, j: Job) {
  if (!aiEnabled(env)) return { phase: 'score' }
  const batch = Number(j.cursor)
  const join = `WITH chosen AS (
      SELECT c.id,0 AS priority FROM contributions c WHERE c.profile=?
      UNION ALL SELECT m.id,1 FROM json_each(?) k JOIN movies m ON k.value=m.tmdb
    ), candidates AS (
      SELECT m.id,m.data,e.vector,chosen.priority FROM (SELECT id, min(priority) priority FROM chosen GROUP BY id) chosen JOIN movies m ON m.id=chosen.id
      LEFT JOIN movie_embeddings e ON e.id=m.id AND e.model=? AND e.signature=m.data->>'semanticKey'
      WHERE m.data IS NOT NULL AND m.data->>'semanticKey' IS NOT NULL
        AND (chosen.priority=0 OR (m.data->>'tmdbMissing') IS NOT 1)
    )`
  const args = [j.profile, j.candidates, modelKey]
  const read = sql(
    env,
    `${join} SELECT id,data FROM candidates WHERE vector IS NULL ORDER BY priority,id LIMIT ?`,
    ...args,
    group,
  )
  const [missing, counts] = await env.DB.batch(
    batch
      ? [read]
      : [read, sql(env, `${join} SELECT count(*) n,count(vector) hits FROM candidates`, ...args)],
  )
  if (counts) {
    const { n, hits } = counts.results[0] as { n: number; hits: number }
    await recordCache(env, 'embed', Number(hits), Number(n) - Number(hits))
  }
  if (!missing.results.length) return { phase: 'taste' }
  const films = (missing.results as { data: string }[]).map((r) => JSON.parse(r.data) as Movie)
  const vectors = await embed(env, films.map(movieText))
  if (!vectors) return { phase: 'taste', external: true }
  const data = films.map((movie, i) => ({ id: movie.id, key: movie.semanticKey, vector: pack(vectors[i]) }))
  const writes = [
    sql(
      env,
      `INSERT INTO movie_embeddings(id,model,signature,vector)
    SELECT m.id,?,f.value->>'key',f.value->>'vector' FROM json_each(?) f JOIN movies m ON m.id=(f.value->>'id')
    WHERE m.data->>'semanticKey'=(f.value->>'key')
    ON CONFLICT(id) DO UPDATE SET model=excluded.model,signature=excluded.signature,vector=excluded.vector
    WHERE signature<>excluded.signature OR model<>excluded.model`,
      modelKey,
      JSON.stringify(data),
    ),
  ]
  // Additional work waits for the next refresh. A long library cannot starve
  // the other profiles or force a partial taste vector into production.
  const more = films.length === group && batch < 17
  return {
    phase: more ? 'embed' : 'taste',
    cursor: more ? String(batch + 1) : '',
    writes,
    writeCost: data.length,
    external: true,
  }
}

export async function tastePage(env: Env, j: Job, taste: Taste = emptyTaste()) {
  const [counts, items] = await env.DB.batch([
    sql(env, 'SELECT count(*) n, coalesce(sum(score),0) total FROM contributions WHERE profile=?', j.profile),
    sql(
      env,
      `SELECT c.id,c.score,e.vector FROM contributions c
    LEFT JOIN movies m ON m.id=c.id
    LEFT JOIN movie_embeddings e ON e.id=c.id AND e.model=? AND (e.signature=c.movie->>'semanticKey' OR e.signature=m.data->>'semanticKey')
    WHERE c.profile=? AND c.id>? ORDER BY c.id LIMIT 160`,
      modelKey,
      j.profile,
      j.cursor,
    ),
  ])
  const { n, total } = counts.results[0] as { n: number; total: number }
  const base = baseline({ n: Number(n), sum: Number(total) })
  const rows = items.results as { id: string; score: number; vector: string | null }[]
  for (const row of rows) {
    const v = row.vector ? unpack(row.vector) : []
    includeRating(taste, v.length === EMBED_DIMENSIONS ? v : [], Number(row.score), base)
  }
  const more = taste.total < Number(n) && rows.length === 160
  const ready = taste.total === Number(n) && taste.total > 0 && taste.count / taste.total >= 0.6
  if (ready && !more) {
    const refs = await exemplars(env, j.profile)
    const vectors = await sql(
      env,
      `SELECT e.id,e.vector FROM json_each(?) k
      LEFT JOIN movies m ON m.id=(k.value->>'id')
      JOIN movie_embeddings e ON e.id=(k.value->>'id') AND e.model=?
        AND (e.signature=(k.value->>'key') OR e.signature=m.data->>'semanticKey')`,
      JSON.stringify(refs.map(({ movie }) => ({ id: movie.id, key: movie.semanticKey }))),
      modelKey,
    ).all<{ id: string; vector: string }>()
    const map = new Map(vectors.results.map((r) => [r.id, unpack(r.vector)]))
    centerTaste(
      taste,
      refs.map(({ movie, score }) => ({ score, embedding: map.get(movie.id) ?? [] })),
    )
  }
  const ids = ready && !more && taste.centers?.length ? await neighbors(env, j, taste) : undefined
  return {
    phase: more ? 'taste' : 'score',
    ids,
    cursor: more ? String(rows.at(-1)?.id ?? '') : '',
    writes: [
      sql(env, 'UPDATE jobs SET taste=? WHERE id=?',
        more || ready ? JSON.stringify({ ...taste, model: modelKey }) : null, j.id),
    ],
  }
}

// Rotate a bounded, indexed rowid window daily and wrap at the end.
// The window only provides candidates. User-specific exclusions still apply.
export async function neighbors(env: Env, j: Job, taste: Taste) {
  const ids: number[] = JSON.parse(j.candidates)
  if (!taste.centers?.length) return ids
  const now = Date.now()
  const today = new Date(now).toISOString().slice(0, 10)
  const homeCutoff = new Date(now - HOME_RELEASE_WAIT_DAYS * day).toISOString().slice(0, 10)
  const rows = await sql(
    env,
    `WITH pivot AS (SELECT (? * 509) % max(1, coalesce(max(rowid),0)) n FROM movies),
    upper_page AS (SELECT rowid AS k FROM movies WHERE rowid>(SELECT n FROM pivot) ORDER BY rowid LIMIT 512),
    lower_page AS (SELECT rowid AS k FROM movies WHERE rowid<=(SELECT n FROM pivot) ORDER BY rowid LIMIT 512),
    windowed AS (SELECT k FROM upper_page UNION ALL SELECT k FROM lower_page LIMIT 512)
    SELECT m.tmdb,e.vector FROM windowed w CROSS JOIN movies m ON m.rowid=w.k
    CROSS JOIN movie_embeddings e ON e.id=m.id AND e.model=?
    WHERE m.expires>? AND e.signature=m.data->>'semanticKey' AND (m.data->>'tmdbMissing') IS NOT 1
    AND ((m.data->>'language') IS NOT 'en' OR CAST(m.data->>'votes' AS INTEGER)>=?)
    AND length(m.data->>'release')=10 AND (m.data->>'release')<=? AND length(m.data->>'poster')>0 AND m.tmdb IS NOT NULL
    AND coalesce(m.data->>'status','Released')='Released'
    AND coalesce(json_extract(m.data,'$.premiereOnly'),0)=0
    AND (
      (length(coalesce(m.data->>'homeRelease',''))=10 AND (m.data->>'homeRelease')<=?)
      OR (coalesce(m.data->>'homeRelease','')='' AND coalesce(nullif(m.data->>'theatricalRelease',''),m.data->>'release')<=?)
    )
    AND m.tmdb NOT IN (SELECT value FROM json_each(?))
    AND ${excluded('m.id')}
    AND NOT EXISTS(SELECT 1 FROM history_watches h WHERE h.profile=? AND h.tmdb=m.tmdb)
    LIMIT 192`,
    Math.floor(now / day),
    modelKey,
    now,
    ENGLISH_MIN_VOTES,
    today,
    today,
    homeCutoff,
    j.candidates,
    j.profile,
    j.profile,
  ).all<{ tmdb: number; vector: string }>()
  const options = rows.results.flatMap(({ tmdb, vector }) => {
    const x = unpack(vector)
    const score = semanticAffinity(taste, x)
    return x.length === EMBED_DIMENSIONS && score !== undefined && score > 0 ? [{ tmdb, x, score }] : []
  })
  const lists = taste.centers.map((c) =>
    options
      .map((item) => ({
        id: item.tmdb,
        value: 0.65 * similarity(c.vector, item.x) + 0.35 * item.score,
      }))
      .sort((a, b) => b.value - a.value || a.id - b.id),
  )
  const total = ids.length + 40
  const result = new Set(ids)
  for (let i = 0; i < options.length && result.size < total; i++) {
    for (const list of lists) {
      result.add(list[i].id)
      if (result.size === total) break
    }
  }
  return [...result]
}
