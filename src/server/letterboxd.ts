import { ratingMilestones } from './feedback'
import { check, day, importBudget, mutationBudget, spend, sql, tt } from './common'

function validDate(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  )
}

// A single D1 batch commits all accepted films and schedules one refresh.
// Keep the existing score on a same-day conflict or an older snapshot.
export async function importLetterboxd(env: Env, profile: string, body: Record<string, unknown>) {
  const { films, remove } = body
  let write: D1PreparedStatement
  const ids = new Set<string>()
  if (remove !== undefined) {
    check(typeof remove === 'string' && tt.test(remove) && films === undefined)
    write = sql(
      env,
      `UPDATE items SET letterboxd=0,letterboxd_score=NULL,letterboxd_date=NULL,letterboxd_at=NULL
      WHERE profile=? AND id=? AND letterboxd=1`,
      profile,
      remove,
    )
  } else {
    check(Array.isArray(films) && films.length && films.length <= 4000, 'Import up to 4,000 movies at once.')
    const rows = films.map((f) => {
      check(f && typeof f === 'object' && !Array.isArray(f))
      const { id, score, date, watchedDate } = f
      check(typeof id === 'string' && tt.test(id) && !ids.has(id), 'Missing or duplicate movie ID.')
      ids.add(id)
      check(
        score === undefined
          ? date === undefined
          : Number.isInteger(score) && score >= 1 && score <= 10 && validDate(date),
        'Invalid rating or rating date.',
      )
      check(watchedDate === undefined || validDate(watchedDate), 'Invalid diary date.')
      return { id, score, date, at: watchedDate ? Date.parse(watchedDate) : undefined }
    })
    check(
      await spend(env, 'imports', importBudget, day, Math.ceil(rows.length / 40)),
      'Import capacity reached. Retry after midnight UTC.',
      429,
    )
    // Use one statement so changes() covers the whole import. Each parameter
    // carries at most 200 films. Only placeholders enter the SQL string.
    const chunks: string[] = []
    for (let start = 0; start < rows.length; start += 200) {
      chunks.push(JSON.stringify(rows.slice(start, start + 200)))
    }
    write = sql(
      env,
      `WITH chunks(payload) AS (VALUES ${chunks.map(() => '(?)').join(',')})
        INSERT INTO items(profile,id,letterboxd,letterboxd_score,letterboxd_date,letterboxd_at)
        SELECT ?,value->>'id',1,value->>'score',value->>'date',value->>'at' FROM chunks,json_each(payload) WHERE true
        ON CONFLICT(profile,id) DO UPDATE SET letterboxd=1,
          letterboxd_score=CASE WHEN excluded.letterboxd_date>coalesce(items.letterboxd_date,'')
            THEN excluded.letterboxd_score ELSE items.letterboxd_score END,
          letterboxd_date=CASE WHEN excluded.letterboxd_date>coalesce(items.letterboxd_date,'')
            THEN excluded.letterboxd_date ELSE items.letterboxd_date END,
          letterboxd_at=CASE WHEN items.letterboxd_at IS NULL OR excluded.letterboxd_at>items.letterboxd_at
            THEN excluded.letterboxd_at ELSE items.letterboxd_at END
        WHERE items.letterboxd=0 OR excluded.letterboxd_date>coalesce(items.letterboxd_date,'')
          OR (excluded.letterboxd_at IS NOT NULL AND (items.letterboxd_at IS NULL OR excluded.letterboxd_at>items.letterboxd_at))`,
      ...chunks,
      profile,
    )
  }
  check(
    await spend(env, 'mutations', mutationBudget, day, 20 + 4 * ids.size),
    'Daily write capacity reached. Retry after midnight UTC.',
    429,
  )
  // Include the revision in this transaction, even if the browser disconnects.
  const [result] = await env.DB.batch([
    write,
    sql(
      env,
      'UPDATE profiles SET revision=revision+1,next_due=0,retry_at=NULL,error=NULL WHERE id=? AND changes()>0',
      profile,
    ),
    ratingMilestones(env.DB, profile),
  ])
  return { changed: result.meta.changes }
}
