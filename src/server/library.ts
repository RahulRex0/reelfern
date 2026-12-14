import type { LibraryItem, Rating } from '../shared/types'
import { check, day, digest, mutationBudget, spend, sql, tt, visible } from './common'

export const dirty = (env: Env, p: string) =>
  sql(env, 'UPDATE profiles SET revision=revision+1,next_due=0,retry_at=NULL,error=NULL WHERE id=?', p)
export async function edit(env: Env, p: string, b: Record<string, unknown>) {
  const { id, score, watched, hidden } = b
  check(typeof id === 'string' && tt.test(id), 'Enter a valid IMDb title ID.')
  check(score !== undefined || watched !== undefined || hidden !== undefined)
  check(score == null || validScore(score), 'Use an integer rating from 1 to 10.')
  check(
    (watched === undefined || typeof watched === 'boolean') &&
      (hidden === undefined || typeof hidden === 'boolean'),
  )
  await env.DB.batch([
    sql(env, 'INSERT OR IGNORE INTO items(profile,id) VALUES(?,?)', p, id),
    sql(
      env,
      `UPDATE items SET manual=CASE WHEN ? THEN ? ELSE manual END,
    manual_date=CASE WHEN ? THEN ? ELSE manual_date END,
    watched=coalesce(?,watched),hidden=coalesce(?,hidden) WHERE profile=? AND id=?`,
      Number(score !== undefined),
      score ?? null,
      Number(score !== undefined),
      score ? new Date().toISOString().slice(0, 10) : null,
      watched === undefined ? null : Number(watched),
      hidden === undefined ? null : Number(hidden),
      p,
      id,
    ),
    dirty(env, p),
  ])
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
type Result = { added: number; changed: number; duplicate: number; conflict: number; complete: boolean }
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
    (uploads.batch=excluded.batch AND uploads.total=excluded.total) OR uploads.expires<=?
    RETURNING batch`,
    p,
    batch,
    total,
    now + 120000,
    now,
  ).first()
  check(lease, 'Another import is running. Retry in two minutes.', 409)
  const ids = ratings.map((r: Rating) => r.id)
  const old = await sql(
    env,
    `SELECT id,score,date,kind FROM ratings WHERE profile=? AND source='csv'
   AND id IN (SELECT value FROM json_each(?))`,
    p,
    JSON.stringify(ids),
  ).all<Rating>()
  const seen = new Map(old.results.map((x) => [x.id, x]))
  const result: Result = { added: 0, changed: 0, duplicate: 0, conflict: 0, complete: false }
  const ops: D1PreparedStatement[] = []
  for (const r of ratings as Rating[]) {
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
        `INSERT INTO ratings VALUES(?,?,'csv',?,?,?) ON CONFLICT(profile,id,source)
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
export async function library(env: Env, p: string, url: URL) {
  const offset = Number(url.searchParams.get('offset') || '0')
  const ids = url.searchParams.get('ids')?.split(',')
  check(
    Number.isSafeInteger(offset) &&
      offset >= 0 &&
      (!ids || (ids.length <= 100 && ids.every((x) => tt.test(x)))),
  )
  const rows = await sql(
    env,
    `SELECT l.*,json_extract(m.data,'$.name') name,
   (l.kind='movie' AND l.score IS NOT NULL AND m.data IS NULL) pending FROM library l
   LEFT JOIN movies m ON l.id=m.id WHERE profile=? AND ${visible}
   ${ids ? 'AND l.id IN (SELECT value FROM json_each(?))' : ''} ORDER BY l.id LIMIT 100 OFFSET ?`,
    p,
    ...(ids ? [JSON.stringify(ids)] : []),
    offset,
  ).all<LibraryItem>()
  const total = ids
    ? rows.results.length
    : await sql(env, `SELECT count(*) n FROM library WHERE profile=? AND ${visible}`, p).first<number>('n')
  return {
    items: rows.results.map(({ id, name, kind, source, date, score, watched, hidden, pending }) => ({
      id,
      name,
      kind,
      source,
      date,
      score,
      watched: !!watched,
      hidden: !!hidden,
      pending: !!pending,
    })),
    total,
  }
}
export async function exportData(env: Env, p: string) {
  const parts = await env.DB.batch<Record<string, unknown>>([
    sql(env, 'SELECT id,score,source,date,kind FROM ratings WHERE profile=? ORDER BY id', p),
    sql(
      env,
      'SELECT id,manual,manual_date,watched,hidden FROM items WHERE profile=? AND (watched OR hidden OR manual IS NOT NULL)',
      p,
    ),
    sql(env, 'SELECT imdb FROM source_accounts WHERE profile=?', p),
    sql(env, 'SELECT preferences FROM profiles WHERE id=?', p),
  ])
  return Response.json(
    {
      ratings: parts[0].results,
      overrides: parts[1].results,
      imdb: parts[2].results[0]?.imdb ?? null,
      preferences: JSON.parse(parts[3].results[0].preferences as string),
    },
    { headers: { 'Content-Disposition': 'attachment; filename="reelfern.json"' } },
  )
}
