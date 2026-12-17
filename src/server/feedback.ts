import { reasonKinds } from '../shared/feedback'
import { check, spend, sql, type Profile } from './common'

// Called once per committed edit or import batch, never per imported title.
// Count effective movie scores, including overrides, once per movie. Stop at five.
export function ratingMilestones(db: D1Database, profile: string) {
  return db
    .prepare(`UPDATE profiles SET
      first_rating_at=coalesce(first_rating_at,?2),
      five_ratings_at=CASE WHEN EXISTS (
        SELECT 1 FROM library WHERE profile=?1 AND kind='movie' AND score IS NOT NULL LIMIT 1 OFFSET 4
      ) THEN ?2 END
    WHERE id=?1 AND fixture=0 AND picks_tracked=1 AND five_ratings_at IS NULL AND
      (first_rating_at IS NOT NULL OR EXISTS (
        SELECT 1 FROM library WHERE profile=?1 AND kind='movie' AND score IS NOT NULL))`)
    .bind(profile, Date.now())
}

const keys = new Set(['rate', 'skip', ...reasonKinds.flatMap((k) => [`show_${k}`, `hide_${k}`])])

// Observations never advance the recommendation revision or start a refresh.
export async function recordFeedback(env: Env, p: Profile, data: Record<string, unknown>, now: number) {
  const { event, counts, published } = data
  check(event === 'building' || event === 'left' || event === 'preview' || event === 'counts')
  if (p.fixture) return Response.json({ ok: true })
  if (event === 'counts') {
    check(counts && typeof counts === 'object' && !Array.isArray(counts))
    const entries = Object.entries(counts)
    check(
      entries.length > 0 &&
        entries.every(([key, n]) => keys.has(key) && Number.isInteger(n) && n > 0 && n <= 100),
    )
    check(await spend(env, `feedback:${p.id}`, 30, 60000), 'Too many updates.', 429)
    // Only whitelisted paths enter SQL. Atomic increments also cover simultaneous tabs.
    const fields = entries.map(([key]) => `'$.${key}',coalesce(json_extract(picks_counts,'$.${key}'),0)+?`)
    await sql(
      env,
      `UPDATE profiles SET picks_counts=json_set(picks_counts,${fields.join(',')})
      WHERE id=? AND fixture=0`,
      ...entries.map(([, n]) => n),
      p.id,
    ).run()
  } else if (event === 'preview') {
    check(Number.isSafeInteger(published))
    // A visible card on My rows, from a published personalized batch. Polling
    // status, discovery cards and installing without visiting never count.
    await sql(
      env,
      `UPDATE profiles SET first_preview_at=?1,
      preview_before_install=(installed_day IS NULL AND first_row_day IS NULL
        AND coalesce(verified_stremio,0)<=0 AND coalesce(verified_nuvio,0)<=0)
      WHERE id=?2 AND fixture=0 AND first_preview_at IS NULL AND mode='personalized'
      AND active IS NOT NULL AND last_update=?3 AND (first_rating_at IS NULL OR last_update>=first_rating_at)`,
      now,
      p.id,
      published,
    ).run()
  } else {
    // A fast departure can overtake the initial event. Preserve both milestones.
    const left = event === 'left'
    await sql(
      env,
      `UPDATE profiles SET first_build_at=coalesce(first_build_at,?1)
      ${left ? ',left_build_at=?1' : ''}
      WHERE id=?2 AND fixture=0 AND first_preview_at IS NULL
      AND ${left ? 'left_build_at' : 'first_build_at'} IS NULL`,
      now,
      p.id,
    ).run()
  }
  return Response.json({ ok: true })
}
