import { sql } from '../server/common'
import { valid } from '../server/library'
import type { TraktCheck, TraktCheckResult } from '../shared/types'
import { SourceDelay, SourceUnavailable } from './reconcile'
import { readTrakt, readTraktHistory } from './trakt'

// Exercise the authenticated readers without staging pages, importing anything
// or advancing a sync timestamp. A successful /me response verifies the grant
// even if the page subsequently fails validation.
export async function checkTrakt(
  env: Env,
  profile: string,
): Promise<TraktCheck | { status: number; error: string }> {
  const checkedAt = Date.now()
  const after = checkedAt + 60_000
  const claim = await sql(
    env,
    `UPDATE source_accounts SET test_after=?1 WHERE profile=?2 AND tokens IS NOT NULL
     AND test_after<=?3 AND resume_at<=?3 RETURNING trakt_history`,
    after,
    profile,
    checkedAt,
  ).first<{ trakt_history: number }>()
  if (!claim) {
    const linked = await sql(
      env,
      'SELECT 1 FROM source_accounts WHERE profile=? AND tokens IS NOT NULL',
      profile,
    ).first()
    return linked
      ? {
          status: 429,
          error: 'Trakt checks are paused. Wait at least a minute or until Trakt allows another request.',
        }
      : { status: 409, error: 'Connect Trakt before testing.' }
  }

  const result: TraktCheck = {
    signIn: 'unknown',
    ratings: 'skipped',
    history: claim.trakt_history ? 'skipped' : 'off',
    checkedAt,
    retryAt: after,
  }
  const authorized = () => {
    result.signIn = 'ok'
  }
  let pause = 0
  function failure(error: unknown): TraktCheckResult {
    if (error instanceof SourceDelay) {
      pause = Date.now() + Math.ceil(Math.max(5_000, error.retryAfter))
      return 'busy'
    }
    if (!(error instanceof SourceUnavailable)) return 'unavailable'
    switch (error.reason) {
      case 'credentials':
        result.signIn = 'reconnect'
        return 'reconnect'
      case 'size':
        return 'tooLarge'
      case 'access':
        return 'inaccessible'
      case 'incomplete':
        return 'incomplete'
    }
  }

  try {
    const { items, total } = await readTrakt(env, profile, null, authorized)
    if (total > 4000) throw new SourceUnavailable('size')
    if (!items.every(valid) || new Set(items.map((item) => item.id)).size !== items.length)
      throw new SourceUnavailable('incomplete')
    result.ratings = total ? 'ok' : 'empty'
  } catch (error) {
    result.ratings = failure(error)
  }
  if (claim.trakt_history && !pause && result.signIn !== 'reconnect') {
    try {
      const snapshot = await readTraktHistory(env, profile, authorized)
      if (snapshot) result.history = snapshot.total ? 'ok' : 'empty'
    } catch (error) {
      result.history = failure(error)
    }
  }

  // A replacement grant invalidates the check. Respect a provider delay across
  // both automatic sync and manual checks, even if consent changed mid-request.
  const current = await (pause
    ? sql(
        env,
        `UPDATE source_accounts SET resume_at=max(resume_at,?)
        WHERE profile=? AND test_after=? AND tokens IS NOT NULL RETURNING trakt_history,resume_at`,
        pause,
        profile,
        after,
      )
    : sql(
        env,
        `SELECT trakt_history,resume_at FROM source_accounts
        WHERE profile=? AND test_after=? AND tokens IS NOT NULL`,
        profile,
        after,
      )
  ).first<{ trakt_history: number; resume_at: number }>()
  if (!current || current.trakt_history !== claim.trakt_history)
    return { status: 409, error: 'Your Trakt connection changed. Refresh settings and try again.' }
  result.retryAt = Math.max(after, current.resume_at)
  return result
}
