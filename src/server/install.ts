import type { CatalogOutcome, InstallStatus } from '../shared/types'
import { check, day, sql, type Profile } from './common'

export const outcomeBits = { preparing: 1, empty: 2, failed: 4, served: 8 } as const
// 16 core row (for-you / regional) empty, 32 optional row (because / directors / etc.) empty.
export const emptyRowBits = { core: 16, optional: 32 } as const
export type EmptyRowKind = keyof typeof emptyRowBits
export type InstallRecord = {
  install_started_at: number | null
  install_manifest_at: number | null
  install_attempt_at: number | null
  install_outcome: CatalogOutcome | null
  install_row_at: number | null
  catalog_flags: number
  catalog_first: CatalogOutcome | null
  catalog_tracked: number
}

type CheckRecord = Pick<
  InstallRecord,
  'install_started_at' | 'install_manifest_at' | 'install_attempt_at' | 'install_outcome' | 'install_row_at'
> &
  Pick<Profile, 'token'>

export function installStatus(p: CheckRecord): InstallStatus {
  return {
    linkFingerprint: p.token?.slice(0, 16) ?? null,
    startedAt: p.install_started_at,
    manifestAt: p.install_manifest_at,
    attemptAt: p.install_attempt_at,
    outcome: p.install_outcome,
    rowAt: p.install_row_at,
    now: Date.now(),
  }
}

// An explicit copy/open starts a fresh check, never a synthetic TV request.
// Opening an app can trigger a request while the POST is still being processed.
// Preserve those new receipts, but discard any from before this check.
export async function startCheck(env: Env, p: Profile, fingerprint: unknown, now: number) {
  check(p.token && fingerprint === p.token.slice(0, 16), 'Your TV link changed. Refresh and try again.', 409)
  const updated = await sql(
    env,
    `UPDATE profiles SET install_started_at=?1,
       install_manifest_at=CASE WHEN install_manifest_at>?1 THEN install_manifest_at END,
       install_attempt_at=CASE WHEN install_attempt_at>?1 THEN install_attempt_at END,
       install_outcome=CASE WHEN install_attempt_at>?1 THEN install_outcome END,
       install_row_at=CASE WHEN install_row_at>?1 THEN install_row_at END
     WHERE id=?2 AND token=?3 AND (install_started_at IS NULL OR install_started_at<=?1)
     RETURNING token,install_started_at,install_manifest_at,install_attempt_at,install_outcome,install_row_at`,
    now,
    p.id,
    p.token,
  ).first<CheckRecord>()
  check(updated, 'Your TV link or check changed. Refresh and try again.', 409)
  return Response.json(installStatus(updated))
}

// Skip repeat writes, including when a client loads many shelves concurrently.
// Compare against the active token hash and check start again inside the UPDATE.
// A late response must never verify a newer link or a newer check.
export function observe(
  env: Env,
  p: Pick<Profile, 'id' | 'last_row_day' | 'token'> &
    Pick<InstallRecord, 'catalog_flags' | 'install_manifest_at' | 'install_row_at' | 'install_outcome'>,
  event: CatalogOutcome | 'manifest',
  at: number,
  openingPage = true,
  emptyKind?: EmptyRowKind,
) {
  if (env.FIXTURES) return
  const today = Math.floor(at / day)
  if (event === 'manifest') {
    if (p.install_manifest_at != null) return
    return sql(
      env,
      `UPDATE profiles SET installed_day=coalesce(installed_day,?1),
        catalog_tracked=CASE WHEN installed_day IS NULL THEN 1 ELSE catalog_tracked END,
        install_manifest_at=?2
       WHERE id=?3 AND token=?4 AND fixture=0 AND install_manifest_at IS NULL
         AND coalesce(install_started_at,0)<=?2`,
      today,
      at,
      p.id,
      p.token,
    ).run()
  }
  const served = event === 'served'
  if (!openingPage && !served) return
  const bit = openingPage
    ? outcomeBits[event] | (event === 'empty' && emptyKind ? emptyRowBits[emptyKind] : 0)
    : 0
  const unseen = (p.catalog_flags & bit) !== bit && bit !== 0
  const newDay = served && (p.last_row_day == null || p.last_row_day < today)
  const needsReceipt =
    p.install_row_at == null &&
    (served || p.install_outcome == null || (p.install_outcome === 'preparing' && event !== 'preparing'))
  if (!unseen && !newDay && !needsReceipt) return

  // Serve and record the daily activity bit in the same write as the receipt.
  // A first-page miss never sets a signup signal or overwrites a successful check.
  const received = `install_row_at IS NULL AND coalesce(install_started_at,0)<=?2`
  const activity = served
    ? `
    installed_day=coalesce(installed_day,?6),
    first_row_day=coalesce(first_row_day,?6),
    row_days=CASE WHEN last_row_day IS NULL OR last_row_day<?6
      THEN ((row_days << min(30,?6-coalesce(last_row_day,?6))) & 1073741823) | 1 ELSE row_days END,
    last_row_day=max(coalesce(last_row_day,?6),?6),
    install_row_at=CASE WHEN ${received} THEN ?2 ELSE install_row_at END,`
    : ''
  return sql(
    env,
    `UPDATE profiles SET ${activity}
      catalog_first=CASE WHEN ?1>0 THEN coalesce(catalog_first,?3) ELSE catalog_first END,
      catalog_flags=catalog_flags | ?1,
      install_attempt_at=CASE WHEN ${received} THEN ?2 ELSE install_attempt_at END,
      install_outcome=CASE WHEN ${received} THEN ?3 ELSE install_outcome END
     WHERE id=?4 AND token=?5 AND fixture=0 AND (
       (catalog_flags & ?1)<>?1
       OR (${received} AND (install_outcome IS NULL OR (install_outcome='preparing' AND ?3<>'preparing')))
       ${served ? `OR last_row_day IS NULL OR last_row_day<?6 OR (${received})` : ''}
     )`,
    bit,
    at,
    event,
    p.id,
    p.token,
    ...(served ? [today] : []),
  ).run()
}
