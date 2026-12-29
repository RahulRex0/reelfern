export const ROTATION_MEMORY_DAYS = 30
export const ROTATION_GRACE_DAYS = 7
export const ROTATION_TOP5_GRACE_DAYS = 14
export const ROTATION_STEP_DAYS = 3
export const ROTATION_RECOVERY_DAYS = ROTATION_MEMORY_DAYS
export const MAX_ROTATION_PENALTY = 0.045

export interface RotationFilmEntry {
  id: string
  firstDay: number
  lastDay: number
  daysShown: number
  bestRank: number
  prevDaysShown: number
  prevLastDay: number | null
  prevBestRank: number
}

export interface RotationRowState {
  startedDay: number
  lastRotatedDay: number | null
  lastPublishDay: number
  latestPage: readonly string[] | null
  prevLastRotatedDay: number | null
  prevLastPublishDay: number | null
  prevPage: readonly string[] | null
}

export interface RowRotationHistory {
  row?: RotationRowState
  films: ReadonlyMap<string, RotationFilmEntry>
}

export type ProfileRotationHistory = ReadonlyMap<string, RowRotationHistory>

export interface ResolvedFilmHistory {
  daysShown: number
  lastDay: number
  bestRank: number
}

export interface RowRotationContext {
  canRotate: boolean
  /** Keep the one-swap limit when the last resting penalty expires. */
  hasRotated: boolean
  previousPage: ReadonlySet<string>
  /** Resting penalty for films NOT on the previous first page (gradually recovering). */
  restingPenalties: ReadonlyMap<string, number>
  /** Candidate rotation penalty for films ON the previous first page (0 during grace / Top-5 protection). */
  activePenalties: ReadonlyMap<string, number>
  /** Effective days shown for tie-breaking which single film rotates first on a rotation day. */
  daysShown: ReadonlyMap<string, number>
}

/**
 * Resolve a film's state strictly prior to `today` so repeated refreshes on the same UTC day
 * observe identical history and cause zero additional rotation.
 */
export function resolveFilmBeforeDay(entry: RotationFilmEntry, today: number): ResolvedFilmHistory | null {
  if (entry.lastDay >= today) {
    if (entry.prevLastDay === null || entry.prevDaysShown <= 0) return null
    if (today - entry.prevLastDay > ROTATION_MEMORY_DAYS) return null
    return {
      daysShown: entry.prevDaysShown,
      lastDay: entry.prevLastDay,
      bestRank: entry.prevBestRank,
    }
  }
  if (today - entry.lastDay > ROTATION_MEMORY_DAYS) return null
  return {
    daysShown: entry.daysShown,
    lastDay: entry.lastDay,
    bestRank: entry.bestRank,
  }
}

/**
 * Resolve row-level publish/rotation tracking strictly prior to `today`.
 */
export function resolveRowBeforeDay(
  state: RotationRowState | undefined,
  today: number,
): Pick<RotationRowState, 'startedDay' | 'lastRotatedDay' | 'lastPublishDay' | 'latestPage'> | null {
  if (!state) return null
  if (state.lastPublishDay >= today) {
    if (state.prevLastPublishDay === null) return null
    return {
      startedDay: state.startedDay,
      lastRotatedDay: state.prevLastRotatedDay,
      lastPublishDay: state.prevLastPublishDay,
      latestPage: state.prevPage,
    }
  }
  return {
    startedDay: state.startedDay,
    lastRotatedDay: state.lastRotatedDay,
    lastPublishDay: state.lastPublishDay,
    latestPage: state.latestPage,
  }
}

/**
 * Gradual repetition penalty once a film passes its protection window:
 * - Initial period without rotation: 7 days for positions 6-20.
 * - Top 5 recommendations: extra protection for 14 days.
 * - Capped at MAX_ROTATION_PENALTY (0.045) so poor-quality replacements are never forced
 *   and standout recommendations can remain for weeks.
 */
export function activeRotationPenalty(daysShown: number, bestRank: number): number {
  const grace = bestRank < 5 ? ROTATION_TOP5_GRACE_DAYS : ROTATION_GRACE_DAYS
  if (!Number.isFinite(daysShown) || daysShown < grace) return 0
  const excess = daysShown - grace + 1
  return Math.min(MAX_ROTATION_PENALTY, 0.004 * excess + 0.0003 * excess * excess)
}

/**
 * Gradual recovery factor for a movie that rotated off the first page.
 * Starts near 1.0 the day after leaving (preventing next-day flip-flopping) and recovers
 * smoothly back to 0 over ROTATION_RECOVERY_DAYS (21 days), fully forgotten after 30 days.
 */
export function recoveryFactor(restDays: number): number {
  if (!Number.isFinite(restDays) || restDays <= 0) return 1
  if (restDays >= ROTATION_RECOVERY_DAYS) return 0
  return Math.max(0, 1 - restDays / ROTATION_RECOVERY_DAYS)
}

/**
 * Build the per-row rotation context used inside `diversify()` for UTC day `today`.
 * - Enforces the 7-day initial grace period and 3-day cooldown between rotations per row.
 * - Protects Top 5 recommendations for 14 days.
 * - Applies decaying penalties to previously rotated-out films so they gradually regain priority.
 */
export function buildRowRotationContext(
  history: RowRotationHistory | undefined,
  today: number,
): RowRotationContext {
  const previousPage = new Set<string>()
  const restingPenalties = new Map<string, number>()
  const activePenalties = new Map<string, number>()
  const daysShown = new Map<string, number>()
  if (!history?.films.size) {
    return { canRotate: false, hasRotated: false, previousPage, restingPenalties, activePenalties, daysShown }
  }
  const priorRow = resolveRowBeforeDay(history.row, today)
  let lastPublishDay = priorRow?.lastPublishDay ?? -Infinity
  const resolved = new Map<string, ResolvedFilmHistory>()
  for (const [id, entry] of history.films) {
    const state = resolveFilmBeforeDay(entry, today)
    if (!state) continue
    resolved.set(id, state)
    if (priorRow === null && state.lastDay > lastPublishDay) lastPublishDay = state.lastDay
  }
  if (!resolved.size || !Number.isFinite(lastPublishDay)) {
    return { canRotate: false, hasRotated: false, previousPage, restingPenalties, activePenalties, daysShown }
  }

  let startedDay = priorRow?.startedDay ?? lastPublishDay
  if (!priorRow) {
    for (const entry of history.films.values()) {
      if (entry.firstDay < startedDay && entry.lastDay < today) startedDay = entry.firstDay
    }
  }
  // Initial 7-day period without rotation spans startedDay..startedDay+6;
  // the first rotation slot opens 3 days later (Day 10 when started on Day 1),
  // and at most once every 3 days thereafter (Days 10, 13, 16, 19, 22, ..., 31).
  const graceEndDay = startedDay + (ROTATION_GRACE_DAYS - 1)
  const cooldownAnchor = priorRow?.lastRotatedDay ?? graceEndDay
  const canRotate = today - cooldownAnchor >= ROTATION_STEP_DAYS

  // Same-day publishes can replace the whole page. Keep the exposure of
  // dropped films, but only consider the final page active. Older rows
  // without a saved page fall back to the last known publication day.
  const published = priorRow?.latestPage ? new Set(priorRow.latestPage) : null
  for (const [id, state] of resolved) {
    if (state.lastDay === lastPublishDay && (!published || published.has(id))) {
      previousPage.add(id)
      daysShown.set(id, state.daysShown)
      const penalty = activeRotationPenalty(state.daysShown, state.bestRank)
      if (penalty > 0) activePenalties.set(id, penalty)
    } else {
      const restDays = Math.max(0, today - state.lastDay - 1)
      const factor = recoveryFactor(restDays)
      if (factor <= 0) continue
      // Previously rotated film retains its decayed penalty until it gradually recovers.
      const exitPenalty = activeRotationPenalty(state.daysShown, state.bestRank)
      const penalty = exitPenalty * factor
      if (penalty > 1e-6) restingPenalties.set(id, penalty)
      daysShown.set(id, state.daysShown * factor)
    }
  }
  const hasRotated = priorRow?.lastRotatedDay != null
  return { canRotate, hasRotated, previousPage, restingPenalties, activePenalties, daysShown }
}

export interface FilmHistoryUpdate {
  row: string
  id: string
  firstDay: number
  lastDay: number
  daysShown: number
  bestRank: number
  prevDaysShown: number
  prevLastDay: number | null
  prevBestRank: number
}

export interface RowStateUpdate extends RotationRowState {
  row: string
  latestPage: readonly string[]
}

/**
 * Compute only the changed `recommendation_history` and `recommendation_rows` records to upsert
 * after publishing a row's visible first page (positions 0..19) on UTC day `today`.
 * Same-day refreshes with unchanged picks emit zero writes.
 */
export function advanceRowHistory(
  rowKey: string,
  history: RowRotationHistory | undefined,
  picks: readonly { id: string }[],
  today: number,
  eligibleIds?: ReadonlySet<string>,
): { films: FilmHistoryUpdate[]; row: RowStateUpdate | null } {
  const firstPage = picks.slice(0, 20)
  const existingFilms = history?.films ?? new Map<string, RotationFilmEntry>()
  const existingRow = history?.row
  if (!firstPage.length && (!existingRow || existingRow.latestPage?.length === 0))
    return { films: [], row: null }
  const priorRow = resolveRowBeforeDay(existingRow, today)
  const context = buildRowRotationContext(history, today)

  const pageIds = new Set(firstPage.map((p) => p.id))
  let rotated = false
  if (context.canRotate && context.previousPage.size > 0) {
    const addedNew = firstPage.some((p) => !context.previousPage.has(p.id))
    let droppedEligible = false
    for (const prevId of context.previousPage) {
      if (!pageIds.has(prevId) && (!eligibleIds || eligibleIds.has(prevId))) {
        droppedEligible = true
        break
      }
    }
    rotated = addedNew && droppedEligible
  }

  const filmUpdates: FilmHistoryUpdate[] = []
  for (const [rank, pick] of firstPage.entries()) {
    const prev = existingFilms.get(pick.id)
    if (prev && prev.lastDay >= today) {
      const nextBestRank = Math.min(prev.bestRank, rank)
      if (nextBestRank === prev.bestRank) continue
      filmUpdates.push({
        row: rowKey,
        id: pick.id,
        firstDay: prev.firstDay,
        lastDay: prev.lastDay,
        daysShown: prev.daysShown,
        bestRank: nextBestRank,
        prevDaysShown: prev.prevDaysShown,
        prevLastDay: prev.prevLastDay,
        prevBestRank: prev.prevBestRank,
      })
      continue
    }

    const prior = prev ? resolveFilmBeforeDay(prev, today) : null
    if (!prior) {
      filmUpdates.push({
        row: rowKey,
        id: pick.id,
        firstDay: today,
        lastDay: today,
        daysShown: 1,
        bestRank: rank,
        prevDaysShown: 0,
        prevLastDay: null,
        prevBestRank: 20,
      })
      continue
    }

    const onPrevPage = context.previousPage.has(pick.id)
    if (onPrevPage) {
      const nextDays = Math.min(ROTATION_MEMORY_DAYS, Math.round((prior.daysShown + 1) * 1000) / 1000)
      filmUpdates.push({
        row: rowKey,
        id: pick.id,
        firstDay: prev?.firstDay ?? today,
        lastDay: today,
        daysShown: nextDays,
        bestRank: Math.min(prior.bestRank, rank),
        prevDaysShown: prior.daysShown,
        prevLastDay: prior.lastDay,
        prevBestRank: prior.bestRank,
      })
    } else {
      const restDays = Math.max(0, today - prior.lastDay - 1)
      const factor = recoveryFactor(restDays)
      const carried = Math.round(prior.daysShown * factor * 1000) / 1000
      const freshStint = carried <= 0
      filmUpdates.push({
        row: rowKey,
        id: pick.id,
        firstDay: freshStint ? today : (prev?.firstDay ?? today),
        lastDay: today,
        daysShown: Math.min(ROTATION_MEMORY_DAYS, Math.round((carried + 1) * 1000) / 1000),
        bestRank: freshStint ? rank : Math.min(prior.bestRank, rank),
        prevDaysShown: prior.daysShown,
        prevLastDay: prior.lastDay,
        prevBestRank: prior.bestRank,
      })
    }
  }

  let rowUpdate: RowStateUpdate | null = null
  const nextRotatedDay = rotated ? today : (priorRow?.lastRotatedDay ?? null)
  if (existingRow && existingRow.lastPublishDay >= today) {
    const mergedRotated =
      existingRow.lastRotatedDay === today || nextRotatedDay === today
        ? today
        : existingRow.lastRotatedDay
    const changedPage =
      existingRow.latestPage?.length !== firstPage.length ||
      existingRow.latestPage.some((id, index) => id !== firstPage[index].id)
    if (changedPage || mergedRotated !== existingRow.lastRotatedDay) {
      rowUpdate = {
        ...existingRow,
        row: rowKey,
        lastRotatedDay: mergedRotated,
        latestPage: [...pageIds],
      }
    }
  } else {
    rowUpdate = {
      row: rowKey,
      startedDay: priorRow?.startedDay ?? today,
      lastRotatedDay: nextRotatedDay,
      lastPublishDay: today,
      latestPage: [...pageIds],
      prevLastRotatedDay: priorRow?.lastRotatedDay ?? null,
      prevLastPublishDay: priorRow?.lastPublishDay ?? null,
      prevPage: priorRow?.latestPage ?? null,
    }
  }

  return { films: filmUpdates, row: rowUpdate }
}
