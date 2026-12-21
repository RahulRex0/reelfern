import type { Rating } from '../shared/types'
import { ratingMilestones } from '../server/feedback'
import { valid } from '../server/library'
import { day } from '../server/common'

export interface RatingsPage {
  items: Rating[]
  total: number
  next: string | null
}

/** A provider must be authorized by its operator and the owner of the ratings. */
export interface RatingsProvider {
  source: 'imdb' | 'trakt'
  read(cursor: string | null): Promise<RatingsPage>
  reserveWrites?(cost: number): Promise<boolean> | false
}

export class SourceDelay extends Error {
  constructor(public readonly retryAfter: number) {
    super('The ratings provider is busy. Existing ratings have been kept.')
  }
}

export class SourceUnavailable extends Error {
  constructor(public readonly reason: 'access' | 'incomplete' | 'credentials' | 'size') {
    super(
      {
        access: 'Ratings are private or inaccessible. Previous ratings have been kept.',
        incomplete: 'The provider returned an incomplete snapshot. Previous ratings have been kept.',
        credentials: 'Reconnect Trakt to resume sync. Previous ratings have been kept.',
        size: 'This account exceeds the sync limit. Import your ratings by CSV instead.',
      }[reason],
    )
  }
}

interface Run {
  cursor: string
  total: number | null
  received: number
  attempts: number
}

// Every write after an external call checks both the profile version and page lease.
const current = `EXISTS (SELECT 1 FROM jobs j JOIN profiles p ON j.profile=p.id
  WHERE j.profile=?1 AND j.id=?3 AND p.revision=j.revision)`
const owned = `profile=?1 AND source=?2 AND job=?3 AND claim=?4 AND ${current}`
const active = `EXISTS (SELECT 1 FROM source_runs WHERE ${owned})`
const complete = `EXISTS (SELECT 1 FROM source_runs WHERE ${owned} AND finished=1)`
const staged = `FROM source_pages sp, json_each(sp.items) s
  WHERE sp.profile=?1 AND sp.source=?2`

/** Process at most one page, keeping uncommitted data out of the effective library. */
export async function reconcilePage(
  db: D1Database,
  profile: string,
  job: string,
  provider: RatingsProvider,
): Promise<boolean> {
  const args = [profile, provider.source, job]
  const now = Date.now()
  const claim = crypto.randomUUID()
  const bind = (sql: string, ...extra: unknown[]) => db.prepare(sql).bind(...args, claim, ...extra)
  const results = await db.batch([
    db
      .prepare(`DELETE FROM source_runs WHERE profile=?1 AND source=?2 AND job<>?3 AND ${current}`)
      .bind(...args),
    db
      .prepare(`INSERT OR IGNORE INTO source_runs(profile, source, job) SELECT ?1,?2,?3 WHERE ${current}`)
      .bind(...args),
    bind(
      `UPDATE source_runs SET claim=?4, lease_until=?5
      WHERE profile=?1 AND source=?2 AND job=?3 AND finished=0 AND lease_until<=?6 AND ${current}
      RETURNING cursor,total,received,attempts`,
      now + 60_000,
      now,
    ),
  ])
  const run = results[2]?.results[0] as Run | undefined
  if (!run) {
    const running = await db
      .prepare(
        `SELECT lease_until FROM source_runs WHERE profile=?1 AND source=?2 AND job=?3 AND finished=0 AND ${current}`,
      )
      .bind(...args)
      .first<number>('lease_until')
    if (running) throw new SourceDelay(Math.max(1000, running - now))
    return true
  }
  let page: RatingsPage
  try {
    page = await provider.read(run.cursor || null)
    const { items, total, next } = page
    if (total > 4000) throw new SourceUnavailable('size')
    // Trakt users can have watches without ever rating a movie. A verified
    // empty first page must never generate removals for an existing library.
    const empty =
      provider.source === 'trakt' &&
      total === 0 &&
      !run.received &&
      next === null &&
      !(await db
        .prepare("SELECT 1 FROM ratings WHERE profile=? AND source='trakt' LIMIT 1")
        .bind(profile)
        .first())
    if (
      !Number.isInteger(total) ||
      (total < 1 && !empty) ||
      (run.total !== null && run.total !== total) ||
      !Array.isArray(items) ||
      (!items.length && !empty) ||
      items.length > 100 ||
      !items.every(valid) ||
      (next === null ? run.received + items.length !== total : run.received + items.length >= total) ||
      (next !== null &&
        (typeof next !== 'string' ||
          !next ||
          next.length > 512 ||
          next === run.cursor ||
          (await db
            .prepare('SELECT 1 FROM source_pages WHERE profile=? AND source=? AND cursor=?')
            .bind(profile, provider.source, next)
            .first())))
    ) {
      throw new SourceUnavailable('incomplete')
    }
  } catch (error) {
    const transient = !(error instanceof SourceUnavailable)
    const retry = transient && run.attempts < 3
    const wait = error instanceof SourceDelay ? error.retryAfter : 0
    const delay = new SourceDelay(Math.ceil(Math.max(wait, 5000 * 2 ** run.attempts + Math.random() * 1000)))
    const message = transient ? delay.message : error.message
    const clearCredentials =
      provider.source === 'trakt' && error instanceof SourceUnavailable && error.reason === 'credentials'
    await db.batch([
      bind(
        `UPDATE source_accounts SET error=?5, resume_at=max(resume_at,?6), tokens=CASE WHEN ?7 THEN NULL ELSE tokens END
        WHERE profile=?1 AND ${active}`,
        message,
        transient ? Date.now() + delay.retryAfter : 0,
        Number(clearCredentials),
      ),
      ...(retry ? [] : [bind(`DELETE FROM source_pages WHERE profile=?1 AND source=?2 AND ${active}`)]),
      bind(
        `UPDATE source_runs SET claim=NULL, lease_until=?5, attempts=attempts+1, finished=?6 WHERE ${owned}`,
        retry ? Math.ceil(Date.now() + delay.retryAfter) : 0,
        retry ? 0 : -1,
      ),
    ])
    if (retry) throw delay
    return true
  }

  const batch = [
    bind(
      `INSERT INTO source_pages(profile,source,cursor,items) SELECT ?1,?2,?5,?6 WHERE ${active}`,
      run.cursor,
      JSON.stringify(page.items),
    ),
  ]
  if (page.next !== null) {
    batch.push(
      bind(
        `UPDATE source_runs SET cursor=?5,total=?6,received=received+?7,
      claim=NULL,lease_until=0,attempts=0 WHERE ${owned}`,
        page.next,
        page.total,
        page.items.length,
      ),
    )
  } else {
    // Reserve for ratings + items + their indexes and creation/cleanup of removal previews.
    // The current page is included directly because it is committed in the final batch.
    if (provider.reserveWrites) {
      const cost = await db
        .prepare(`WITH incoming(item) AS (
        SELECT s.value ${staged} UNION ALL SELECT value FROM json_each(?3)
      )
      SELECT sum(CASE WHEN r.id IS NULL THEN 4
        WHEN r.date<>json_extract(item,'$.date') OR r.score<>json_extract(item,'$.score')
          OR r.kind<>json_extract(item,'$.kind') THEN 2 ELSE 0 END)
        + 4 * max(0, (SELECT count(*) FROM ratings WHERE profile=?1 AND source=?2)-count(r.id)) AS writes
        FROM incoming LEFT JOIN ratings r ON r.profile=?1 AND r.source=?2 AND r.id=json_extract(item,'$.id')`)
        .bind(profile, provider.source, JSON.stringify(page.items))
        .first<number>('writes')
      if (cost && !(await provider.reserveWrites(cost))) {
        const resume = (Math.floor(Date.now() / day) + 1) * day
        await db.batch([
          bind(
            `UPDATE source_accounts SET error=?5,resume_at=max(resume_at,?6) WHERE profile=?1 AND ${active}`,
            'Daily sync budget reached. Ratings will resume after midnight UTC.',
            resume,
          ),
          bind(`UPDATE source_runs SET claim=NULL,lease_until=?5 WHERE ${owned}`, resume),
        ])
        throw new SourceDelay(resume - Date.now())
      }
    }
    // Count unique IDs across all pages before changing even one rating. D1 batch is atomic.
    batch.push(
      bind(
        `UPDATE source_runs SET finished=CASE WHEN
        (SELECT count(DISTINCT json_extract(s.value,'$.id')) ${staged})=?5 THEN 1 ELSE -1 END
        WHERE ${owned}`,
        page.total,
      ),
      bind(`INSERT INTO ratings(profile,id,source,score,date,kind)
        SELECT ?1, json_extract(s.value,'$.id'), ?2, json_extract(s.value,'$.score'),
          json_extract(s.value,'$.date'), json_extract(s.value,'$.kind') ${staged} AND ${complete}
        ON CONFLICT(profile,id,source) DO UPDATE SET score=excluded.score, date=excluded.date, kind=excluded.kind
        WHERE ratings.score<>excluded.score OR ratings.date<>excluded.date OR ratings.kind<>excluded.kind`),
      bind(`INSERT INTO source_removals(profile,source,id,date,score)
        SELECT profile,source,id,date,score FROM ratings
        WHERE profile=?1 AND source=?2 AND ${complete}
        AND id NOT IN (SELECT json_extract(s.value,'$.id') ${staged})`),
      bind(
        `UPDATE source_accounts SET resume_at=CASE WHEN resume_at>?6 THEN resume_at ELSE 0 END,
        ratings_synced_at=CASE WHEN ?2='trakt' AND ${complete} THEN ?6 ELSE ratings_synced_at END,
        ratings_total=CASE WHEN ?2='trakt' AND ${complete} THEN ?7 ELSE ratings_total END,
        error=CASE WHEN ${complete} THEN NULL ELSE ?5 END
        WHERE profile=?1 AND ${active}`,
        new SourceUnavailable('incomplete').message,
        Date.now(),
        page.total,
      ),
      bind(`DELETE FROM source_pages WHERE profile=?1 AND source=?2 AND ${active}`),
      ratingMilestones(db, profile),
    )
  }
  await db.batch(batch)
  return page.next === null
}

/** Apply only explicitly selected IDs whose current values still match the preview. */
export async function confirmRemovals(
  db: D1Database,
  profile: string,
  source: RatingsProvider['source'],
  ids: string[],
) {
  const args = [profile, source, JSON.stringify(ids)]
  await db.batch([
    db
      .prepare(`DELETE FROM ratings WHERE profile=?1 AND source=?2 AND id IN (SELECT value FROM json_each(?3))
      AND EXISTS (SELECT 1 FROM source_removals r WHERE r.profile=?1 AND r.source=?2
      AND r.id=ratings.id AND r.score=ratings.score AND r.date=ratings.date)`)
      .bind(...args),
    db
      .prepare(
        'DELETE FROM source_removals WHERE profile=?1 AND source=?2 AND id IN (SELECT value FROM json_each(?3))',
      )
      .bind(...args),
    db
      .prepare('UPDATE profiles SET revision=revision+1,next_due=0,retry_at=NULL,error=NULL WHERE id=?')
      .bind(profile),
  ])
}
