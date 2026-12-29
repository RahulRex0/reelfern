import { directorReason, exploreReason, genreStretch, hasConnection, shared, signalReason, withWatchDetail } from './captions'
import { matchesCountry } from './country'
import { interestScorer } from './interests'
import { isPerformanceRecording } from './performances'
import { eligibleForYou } from './votes'
import {
  buildRowRotationContext,
  MAX_ROTATION_PENALTY,
  type ProfileRotationHistory,
  type RowRotationContext,
} from './rotation'
import {
  regionOf,
  rowOptions,
  shelfKey,
  type Movie,
  type PickMovie,
  type Preferences,
  type RowId,
} from '../shared/types'
import { affinity, baseline, dot, features, type Aggregate, type Vector } from './scoring'

export {
  activeRotationPenalty,
  advanceRowHistory,
  buildRowRotationContext,
  MAX_ROTATION_PENALTY,
  recoveryFactor,
  resolveFilmBeforeDay,
  resolveRowBeforeDay,
  ROTATION_GRACE_DAYS,
  ROTATION_MEMORY_DAYS,
  ROTATION_RECOVERY_DAYS,
  ROTATION_STEP_DAYS,
  ROTATION_TOP5_GRACE_DAYS,
  type FilmHistoryUpdate,
  type ProfileRotationHistory,
  type RotationFilmEntry,
  type RotationRowState,
  type RowRotationContext,
  type RowRotationHistory,
  type RowStateUpdate,
} from './rotation'

export {
  affinity,
  baseline,
  dot,
  emptyAggregate,
  features,
  FEATURE_VERSION,
  update,
  type Aggregate,
  type Vector,
} from './scoring'

export type Rated = { movie: Movie; score: number }
type Mode = 'personalized' | 'discovery' | 'exploration'
export type RankResult = { mode: Mode; favorite?: string; rows: Record<RowId, PickMovie[]> }
type Scored = {
  movie: Movie
  affinity: number
  semantic?: number
  semanticLift?: number
  coverage?: number
  reliability?: number
  interest?: number
  bonus?: number
  stretch?: string
  direct?: boolean
  reason: string
  // Only positive explicit matches can cite a rating during publication.
  ratingCaption?: { watchDetail?: string }
  because: number
  becauseReason: string
  director?: string
  novelty: number
  linked: boolean
}
export type ScoredBatch = { mode: Mode; favorite?: string; items: Scored[] }
type RankingPools = ScoredBatch & { countryItems?: ReadonlyMap<string, Scored[]> }
export const ROW_SIZE = 24
const FILL_TARGET = 20
const FAVORITE_MATCH = 0.1
const EXPLORATION_DISTANCE = 0.15
export const HOME_RELEASE_WAIT_DAYS = 45
const PREMIERE_WAIT_DAYS = 180
const compareId = (a: Movie, b: Movie) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/**
 * Determine whether a film is genuinely released and watchable at home (Stremio/Nuvio):
 * - Non-'Released' TMDB statuses (Planned, In Production, Post Production, etc.) are excluded.
 * - Confirmed Digital/Physical/TV releases (TMDB types 4/5/6) are eligible immediately on `homeRelease`.
 * - Festival/red-carpet premiere-only films (type 1 only) wait 180 days unless a public release arrives.
 * - Theatrical-only or legacy cached films without a recorded home release date wait 45 days so brand-new
 *   or preview-only theater films (e.g. early screenings) are never recommended before home availability,
 *   while older and regional films lacking Digital tags on TMDB remain eligible.
 */
export function isWatchableRelease(movie: Movie, now: number): boolean {
  const today = new Date(now).toISOString().slice(0, 10)
  if (movie.status && movie.status !== 'Released') return false
  if (!movie.release || movie.release > today) return false
  if (movie.homeRelease) return movie.homeRelease <= today
  if (movie.premiereOnly) {
    const premiereCutoff = new Date(now - PREMIERE_WAIT_DAYS * 86_400_000).toISOString().slice(0, 10)
    return movie.release <= premiereCutoff
  }
  const cutoff = new Date(now - HOME_RELEASE_WAIT_DAYS * 86_400_000).toISOString().slice(0, 10)
  const effective = movie.theatricalRelease || movie.release
  return effective <= cutoff
}

export function verified(movie: Movie): boolean {
  return (
    /^tt\d{7,10}$/.test(movie.id) &&
    Number.isSafeInteger(movie.tmdb) &&
    movie.tmdb > 0 &&
    movie.name.trim().length > 0 &&
    /^(?:https:\/\/|\/[^/])/.test(movie.poster) &&
    /^\d{4}-\d{2}-\d{2}$/.test(movie.release) &&
    Number.isFinite(Date.parse(movie.release)) &&
    new Date(movie.release).toISOString().slice(0, 10) === movie.release
  )
}

// Only explicit ratings enter A, B, the baseline and favorite counts. The
// separate watch signal is a recency-weighted average, so many watches cannot
// turn a single shared trait into unlimited evidence.
export const WATCH_WINDOW = 40
const WATCH_CAP = 0.03

function watchSignal(watches: readonly Movie[], seen: Set<string>, seenTmdb: Set<number>, now: number) {
  const signal: Vector = {}
  let mass = 0
  let count = 0
  for (const movie of watches) {
    if (seen.has(movie.id) || seenTmdb.has(movie.tmdb)) continue
    seen.add(movie.id)
    seenTmdb.add(movie.tmdb)
    if (count >= WATCH_WINDOW) continue
    // A common decade, duration or production country alone says little.
    const x = features({ ...movie, release: '', runtime: 0, countries: [] })
    if (!Object.keys(x).length) continue
    const days = movie.watchedAt ? Math.max(0, now - movie.watchedAt) / 86400000 : 0
    const weight = 2 ** (-days / 60) / (1 + count / 10)
    for (const key in x) signal[key] = (signal[key] ?? 0) + weight * x[key]
    mass += weight
    count++
  }
  for (const key in signal) signal[key] /= Math.max(1, mass)
  return count ? signal : undefined
}

/**
 * D1 may prefilter the candidates or pass all known exclusions here, including
 * pending ratings. Exemplars describe distinct interests alongside the full rating history.
 * Pass only unrated, unhidden watched films, ordered from newest to oldest.
 */
export function scoreBatch(
  aggregate: Aggregate,
  candidates: Movie[],
  favorites: Rated[],
  excluded?: ReadonlySet<string>,
  watches: readonly Movie[] = [],
  recent?: readonly Movie[],
  now = Date.now(),
): ScoredBatch {
  const seen = new Set(favorites.map((r) => r.movie.id))
  const seenTmdb = new Set(favorites.map((r) => r.movie.tmdb))
  const signal = watchSignal(watches, seen, seenTmdb, now)
  // Manual watches and recent ratings can be absent from both the synced
  // history and the representative favourites. Never recommend a seed itself.
  for (const movie of recent ?? []) {
    seen.add(movie.id)
    seenTmdb.add(movie.tmdb)
  }
  const mode: Mode =
    aggregate.n === 0
      ? signal
        ? 'personalized'
        : 'discovery'
      : aggregate.histogram.slice(6).some(Boolean)
        ? 'personalized'
        : 'exploration'
  const b = baseline(aggregate)
  // Similarity alone cannot distinguish a favorite from an unwanted film.
  // With few counterexamples treat it as a tie breaker. Grow smoothly after
  // two ratings on each side, reaching full weight at ten of each.
  const support = Math.min(
    aggregate.histogram.slice(1, 5).reduce((a, b) => a + b, 0),
    aggregate.histogram.slice(7).reduce((a, b) => a + b, 0),
  )
  const reliability = Math.min(1, Math.max(0.2, support / 10))
  const positive = favorites
    .filter((r) => r.score > b && r.score >= 7)
    .sort((a, b) => b.score - a.score || compareId(a.movie, b.movie))
    .map((r) => ({ ...r, x: features(r.movie) }))
  // Use real watch order when known. In a ratings-only account the latest
  // positively rated films stand in for unavailable play timestamps.
  // A manually marked watch can anchor its own row even if the rest of the
  // catalog still has no preference signal. Respect an explicit empty list.
  const anchor = recent ? recent[0] : mode === 'discovery' ? undefined : watches[0] ?? positive[0]?.movie
  const favorite = anchor ? { movie: anchor, x: features(anchor) } : undefined
  const interest = interestScorer(favorites)
  const usualLanguages = new Set(positive.map(({ movie }) => movie.language))
  const usualGenres = new Set(positive.flatMap(({ movie }) => movie.genres))
  const usualDecades = new Set(positive.map(({ movie }) => movie.release.slice(0, 3)))
  const items: Scored[] = []

  for (const movie of candidates) {
    if (!verified(movie) || seen.has(movie.id) || seenTmdb.has(movie.tmdb) || excluded?.has(movie.id))
      continue
    if (isPerformanceRecording(movie)) continue
    seen.add(movie.id)
    seenTmdb.add(movie.tmdb)
    const q = features(movie)
    let overlap = dot(q, aggregate.A)
    let explicit = affinity(aggregate, q)
    const watched = signal ? Math.sqrt(Math.min(1, dot(q, signal))) : 0
    // A shared duration or decade alone cannot veto a watch match. Treat
    // it exactly like a watch-only candidate, including in sparse profiles.
    if (
      watched > 0 &&
      overlap > 0 &&
      explicit <= 0 &&
      Object.keys(q).every((key) => !aggregate.A[key] || key.startsWith('era:') || key.startsWith('runtime:'))
    ) {
      overlap = 0
      explicit = 0
    }
    if (mode === 'exploration' && overlap / aggregate.n >= 0.3) continue
    // When ratings speak to this candidate, history can reinforce a positive
    // match by at most a quarter. Never offset a dislike or a neutral verdict.
    const bonus = Math.min(WATCH_CAP * watched, overlap > 0 ? Math.max(0, explicit) / 4 : WATCH_CAP)
    const score = explicit + bonus

    let match: (typeof positive)[number] | undefined
    let contribution = 0
    let because = 0
    let becauseReason = ''
    let nearest = 0
    // Keep the title, evidence, and score tied to the same completed watch.
    let direct = false
    if (favorite) {
      becauseReason = shared(q, favorite.x, favorite.movie.name, movie.tmdb)
      if (becauseReason) {
        because = dot(q, favorite.x)
        let genres = 0
        for (const key in q) {
          if (!favorite.x[key]) continue
          if (key.startsWith('genre:')) genres++
          if (genres >= 2 || /^(director|cast|keyword):/.test(key)) {
            direct = true
            break
          }
        }
      }
    }
    for (const exemplar of positive) {
      const sim = dot(q, exemplar.x)

      nearest = Math.max(nearest, sim)
      const value = (exemplar.score - b) * sim
      if (value > contribution && hasConnection(q, exemplar.x)) {
        contribution = value
        match = exemplar
      }
    }
    let detail = ''
    let watchDetail = ''
    let watchStrength = 0
    let strength = 0
    for (const key in q) {
      // Era and runtime alone are too weak to justify an exploration link.
      if (
        key.startsWith('language:') ||
        key.startsWith('era:') ||
        key.startsWith('runtime:') ||
        key.startsWith('country:')
      )
        continue
      if (signal && bonus > 0) {
        const link = q[key] * (signal[key] ?? 0)
        if (link > watchStrength) {
          watchDetail = key
          watchStrength = link
        }
      }
      const value = q[key] * ((aggregate.B[key] ?? 0) - b * (aggregate.A[key] ?? 0))
      if (value > strength) {
        detail = key
        strength = value
      }
    }
    let reason: string
    if (mode === 'discovery') reason = 'Discovery pick while you build your rating history.'
    else if (watchDetail && explicit === 0) reason = signalReason(watchDetail, true)
    else if (mode === 'exploration') reason = 'Exploratory pick with little overlap with your low ratings.'
    else if (score <= 0) reason = 'Exploratory pick outside your strongest matches.'
    else if (match) reason = shared(q, match.x, match.movie.name, movie.tmdb)
    else if (detail) reason = signalReason(detail, false)
    else if (explicit === 0 && bonus > 0) reason = 'Matches your recent watch language.'
    else reason = 'A small positive match across your ratings.'
    const ratingCaption =
      mode === 'personalized' && explicit > 0
        ? { watchDetail: /^(keyword|cast|director):/.test(watchDetail) ? watchDetail : undefined }
        : undefined

    const freshGenre = movie.genres.find((g) => !usualGenres.has(g))
    const stretch = !positive.length
      ? undefined
      : freshGenre
        ? genreStretch(freshGenre)
        : movie.language && !usualLanguages.has(movie.language)
          ? 'A change from the languages of your favourites.'
          : !usualDecades.has(movie.release.slice(0, 3))
            ? `Explore another decade with this ${movie.release.slice(0, 4)} release.`
            : undefined
    items.push({
      direct,
      bonus,
      interest: interest(movie, q),
      stretch,
      reliability,
      movie,
      affinity: score,
      reason: withWatchDetail(reason, ratingCaption?.watchDetail),
      ratingCaption,
      because,
      becauseReason,
      director: movie.directors.find((d) => aggregate.favoriteDirectors[`director:${d}`] >= 2),
      novelty: Math.max(0, 1 - Math.max(nearest, aggregate.n ? overlap / aggregate.n : watched / 2)),
      linked: !!detail || !!watchDetail,
    })
  }
  return { mode, favorite: favorite?.movie.name, items }
}

// Treat an unrated or very lightly reviewed movie as average rather than
// letting a handful of votes dominate. The prior also handles older cache rows.
export function confidence(movie: Movie) {
  const n = Math.max(0, movie.votes)
  const avg = movie.voteAverage && movie.voteAverage <= 10 ? movie.voteAverage : 6.5
  return Math.max(0, Math.min(1, 0.5 + ((avg - 6.5) * n) / (n + 100) / 4))
}

// Keep little-reviewed films eligible. The Hidden Gems bonus phases in over the first 20 votes.
function obscurityBonus(votes: number) {
  if (!(votes > 0)) return 0
  return (0.015 * Math.min(1, votes / 20)) / (1 + Math.log1p(votes))
}

function personalScore(item: Scored, exploration: number) {
  if (item.affinity <= 0) return item.affinity
  const bonus = item.bonus ?? 0
  const calibratedCore = Math.max(0, item.affinity - bonus)
  // A 0.30 point range puts auxiliary signals on the scale of a strong
  // rating match. Watch-only matches keep the same 0.60 core scaling so they
  // cannot outrank stronger explicit matches.
  if (calibratedCore <= 0 && bonus > 0) return 0.6 * item.affinity
  return (
    0.6 * calibratedCore +
    0.15 * 0.3 * (item.interest ?? 0) +
    bonus +
    0.1 * 0.3 * (confidence(item.movie) - 0.5) +
    0.05 * 0.3 * item.novelty * exploration
  )
}

export function publishingOrder(rows: readonly RowId[]): RowId[] {
  return rows.includes('for-you') ? ['for-you', ...rows.filter((r) => r !== 'for-you')] : [...rows]
}

export type PriorRows = Partial<Record<RowId, { id: string }[]>>
function recordExposure(counts: Map<string, number>, picks: { id: string }[]) {
  for (const [i, movie] of picks.slice(0, 20).entries())
    counts.set(movie.id, (counts.get(movie.id) ?? 0) + (i < 5 ? 1.5 : 1))
}

function selectGreedy(
  pool: Scored[],
  row: RowId,
  exploration: number,
  mode: Mode,
  fill: Scored[],
  exposures: Map<string, number>,
  now: number,
  penalties?: ReadonlyMap<string, number>,
): PickMovie[] {
  const selected: PickMovie[] = []
  const recent = new Map<string, number>()
  const choiceFor = (item: Scored) => {
    const movie = item.movie
    const keys: [string, number][] = []
    if (movie.collection) keys.push([`f:${movie.collection}`, 0.065])
    if (movie.language && row !== 'language') keys.push([`l:${movie.language}`, 0.009])
    for (const d of movie.directors) keys.push([`d:${d}`, 0.025])
    for (const g of movie.genres) keys.push([`g:${g}`, 0.008])
    // Metadata and the calibrated semantic channel already share a scale.
    // Missing semantic evidence returns its weight to explicit ratings.
    const quality = confidence(movie)
    const fit = personalScore(item, exploration)
    const rawBase =
      mode === 'discovery' && row !== 'because'
        ? quality * 0.1 + Math.log1p(movie.popularity) / 30
        : row === 'explore'
          ? 0.35 * fit +
            (0.16 + 0.32 * exploration) * item.novelty +
            (item.stretch?.length ? 0.06 : 0) -
            (item.director?.length ? 0.04 : 0) -
            Math.max(0, item.semanticLift ?? 0) * 0.5
          : row === 'because'
            ? 0.4 * fit + 0.6 * item.because
            : row === 'hidden-gems'
              ? fit + 0.06 * quality + obscurityBonus(movie.votes)
              : row === 'new-releases'
                ? fit + 0.012 * (1 - (now - Date.parse(movie.release)) / 31536000000)
                : fit
    const base = rawBase - (penalties?.get(movie.id) ?? 0)
    return { item, keys, base }
  }
  const choices = pool.map(choiceFor)
  const languages = new Map<string, number>()
  const penalty = (mode === 'exploration' ? 0.1 : 0.25 + exploration) * (row === 'explore' ? 2 : 1)
  // Only consider looser matches once all strict matches are selected.
  // Keep the same diversity state and stop the fallback at the target.
  const limit = fill.length ? FILL_TARGET : ROW_SIZE
  while (selected.length < limit) {
    if (!choices.length && selected.length === pool.length) choices.push(...fill.map(choiceFor))
    if (!choices.length) break
    let best = 0
    let high = -Infinity
    for (let i = 0; i < choices.length; i++) {
      const choice = choices[i]
      // First impressions matter most. Relax the penalty lower in the row.
      const m = choice.item.movie
      const shown = exposures.get(m.id) ?? 0
      let value =
        choice.base - Math.min(2, shown) * (selected.length < 5 ? 0.09 : selected.length < 20 ? 0.032 : 0.004)
      if (row === 'for-you' && mode === 'personalized' && m.language)
        value -= Math.min(4, languages.get(m.language) ?? 0) * (0.003 + 0.009 * exploration)
      for (const [key, weight] of choice.keys) {
        const last = recent.get(key)
        if (last !== undefined) value -= (penalty * weight) / (selected.length - last)
      }
      if (value > high || (value === high && compareId(choice.item.movie, choices[best].item.movie) < 0)) {
        high = value
        best = i
      }
    }
    const { item, keys } = choices.splice(best, 1)[0]
    languages.set(item.movie.language, (languages.get(item.movie.language) ?? 0) + 1)
    for (const [key] of keys) recent.set(key, selected.length)
    const reason =
      row === 'explore'
        ? exploreReason(item.reason, item.stretch)
        : row === 'because'
          ? item.becauseReason
          : row === 'directors' && item.director
            ? directorReason(item.director, item.movie.tmdb)
            : item.reason
    selected.push({ ...item.movie, affinity: item.affinity, reason })
  }
  return selected
}

/**
 * Greedy, row-local diversity with deterministic ties and conservative multi-day rotation.
 * Keep affinity dominant: apply decaying recovery penalties to previously rotated films,
 * and on eligible rotation days (after 7d grace, 14d Top-5 protection, max 1 movie/row every 3d)
 * allow at most one previous first-page movie to rotate out when a suitable replacement beats it.
 */
function diversify(
  pool: Scored[],
  row: RowId,
  exploration: number,
  mode: Mode,
  fill: Scored[] = [],
  exposures: Map<string, number> = new Map(),
  now = Date.now(),
  rotation?: RowRotationContext,
): PickMovie[] {
  if (!rotation || (!rotation.restingPenalties.size && (!rotation.canRotate || !rotation.activePenalties.size))) {
    return selectGreedy(pool, row, exploration, mode, fill, exposures, now)
  }
  const rank = (penalties: ReadonlyMap<string, number>) =>
    selectGreedy(pool, row, exploration, mode, fill, exposures, now, penalties)
  const pageIds = (picks: PickMovie[]) => new Set(picks.slice(0, FILL_TARGET).map((m) => m.id))
  const hold = (ids: ReadonlySet<string>) => {
    const penalties = new Map<string, number>()
    for (const { movie } of pool)
      if (!ids.has(movie.id)) penalties.set(movie.id, MAX_ROTATION_PENALTY)
    return penalties
  }
  // A swap can change later diversity choices. Reject one that would
  // immediately reverse even with the maximum recovery penalty.
  const stable = (ids: ReadonlySet<string>) =>
    rank(hold(ids)).slice(0, FILL_TARGET).every((m) => ids.has(m.id))

  const baseSelected = rank(rotation.restingPenalties)
  const basePage = baseSelected.slice(0, FILL_TARGET)
  const additions = basePage.filter((m) => !rotation.previousPage.has(m.id))
  if (
    additions.length &&
    rotation.previousPage.size === FILL_TARGET &&
    (rotation.restingPenalties.size || rotation.hasRotated)
  ) {
    // A removed or newly ineligible film requires a genuine rebuild.
    if (pool.filter(({ movie }) => rotation.previousPage.has(movie.id)).length < FILL_TARGET)
      return baseSelected
    // Recovery can change later diversity choices even when the added film
    // itself has never been shown. Check the whole page against yesterday.
    const penalties = hold(rotation.previousPage)
    if (rotation.canRotate && rotation.activePenalties.size) {
      // Prefer fresh films to returning ones. One promotion can itself cause
      // multiple replacements, so try other candidates before deferring.
      const resting = rotation.restingPenalties
      additions.sort((a, b) => Number(resting.has(a.id)) - Number(resting.has(b.id)))
      for (const { id } of additions.slice(0, 4)) {
        penalties.set(id, resting.get(id) ?? 0)
        const next = additions.length === 1 ? baseSelected : rank(penalties)
        const ids = pageIds(next)
        const dropped = [...rotation.previousPage].filter((old) => !ids.has(old))
        if (dropped.length === 1 && rotation.activePenalties.has(dropped[0]) && stable(ids)) return next
        penalties.set(id, MAX_ROTATION_PENALTY)
      }
    }
    // The bounded penalty still lets substantially stronger matches through.
    return rank(penalties)
  }
  if (!rotation.canRotate || !rotation.activePenalties.size || pool.length <= FILL_TARGET) {
    return baseSelected
  }
  const combined = new Map(rotation.restingPenalties)
  for (const [id, value] of rotation.activePenalties) combined.set(id, value)
  const probePageIds = pageIds(rank(combined))
  const displaced = basePage
    .map((movie, rank) => ({ id: movie.id, rank, days: rotation.daysShown.get(movie.id) ?? 0 }))
    .filter(({ id }) => rotation.previousPage.has(id) && rotation.activePenalties.has(id) && !probePageIds.has(id))
    .sort((a, b) => b.days - a.days || b.rank - a.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  if (!displaced.length) return baseSelected
  // A single penalty can change later diversity choices. Accept a swap only
  // when every other first-page pick survives the rerank. Try up to four
  // candidates to keep the work per row bounded.
  for (const victim of displaced.slice(0, 4)) {
    const single = new Map(rotation.restingPenalties)
    const active = rotation.activePenalties.get(victim.id)
    if (!active) continue
    single.set(victim.id, active)
    const next = rank(single)
    const nextPageIds = pageIds(next)
    if (
      !nextPageIds.has(victim.id) &&
      basePage.every((m) => m.id === victim.id || nextPageIds.has(m.id)) &&
      stable(nextPageIds)
    )
      return next
  }
  return baseSelected
}

/** Evaluate only requested rows so a durable job can publish in bounded slices. */
export function selectSpecificRows(
  batch: RankingPools,
  settings: Preferences,
  now: number,
  requested: readonly RowId[],
  prior?: PriorRows,
  rotation?: ProfileRotationHistory,
  utcDay = Math.floor(now / 86_400_000),
): { mode: Mode; favorite?: string; rows: Partial<RankResult['rows']> } {
  const { mode, favorite } = batch
  const lastYear = new Date(now - 365 * 86_400_000).toISOString().slice(0, 10)
  function eligiblePool(items: Scored[]) {
    const ids = new Set<string>()
    const tmdb = new Set<number>()
    return items.filter(({ movie, affinity }) => {
      if (mode === 'exploration' && affinity < -0.05) return false
      if (!isWatchableRelease(movie, now) || ids.has(movie.id) || tmdb.has(movie.tmdb)) return false
      ids.add(movie.id)
      tmdb.add(movie.tmdb)
      return true
    })
  }
  const pool = eligiblePool(batch.items)
  const rows: Partial<RankResult['rows']> = {}
  const exploration = Math.min(1, Math.max(0, settings.exploration / 100))
  const matches = pool.filter((x) => x.affinity > 0)
  const exposure = new Map<string, number>()
  const enabled = publishingOrder(settings.rows)
  const lastRequested = Math.max(-1, ...requested.map((r) => enabled.indexOf(r)))
  const needAllEnabled = requested.some((r) => !enabled.includes(r))
  const order = prior
    ? [
        ...(requested.includes('explore') &&
        settings.rows.includes('for-you') &&
        !prior['for-you'] &&
        !requested.includes('for-you')
          ? (['for-you'] as RowId[])
          : []),
        ...requested,
      ]
    : [
        ...enabled.slice(0, needAllEnabled ? enabled.length : lastRequested + 1),
        ...requested.filter((r) => !enabled.includes(r)),
      ]
  for (const row of enabled) if (prior?.[row]) recordExposure(exposure, prior[row])
  for (const row of order) {
    let primary: Scored[] = []
    let fill: Scored[] = []
    switch (row) {
      case 'for-you': {
        const eligible = pool.filter(({ movie }) => eligibleForYou(movie))
        primary = mode === 'personalized' ? eligible.filter((item) => item.affinity > 0) : eligible
        if (mode === 'personalized' && primary.length < FILL_TARGET)
          fill = eligible.filter((item) => item.affinity === 0)
        break
      }
      case 'because': {
        if (!favorite) break
        const related = mode === 'discovery' ? pool : matches
        primary = related.filter((x) => x.becauseReason && x.direct && x.because >= FAVORITE_MATCH)
        if (primary.length < FILL_TARGET)
          fill = related.filter(
            (x) => x.becauseReason && x.direct && x.because >= 0.03 && x.because < FAVORITE_MATCH,
          )
        break
      }
      case 'hidden-gems': {
        const exposures = pool.map((x) => x.movie.votes).sort((a, b) => a - b)
        const median = exposures[Math.floor(exposures.length / 2)]
        primary = matches.filter((x) => x.movie.votes < median)
        break
      }
      case 'new-releases':
        primary = matches.filter((x) => x.movie.release >= lastYear)
        break
      case 'directors':
        primary = matches.filter((x) => x.director)
        break
      case 'explore': {
        // Derive the same exclusions regardless of row order or checkpoint.
        // Reserve all 24 slots, including alternates that appear after a hide.
        const familiar = settings.rows.includes('for-you')
          ? (prior?.['for-you'] ?? rows['for-you'] ?? [])
          : []
        const reserved = new Set(familiar.map((m) => m.id))
        const franchises = new Set(
          pool.flatMap(({ movie }) => (reserved.has(movie.id) && movie.collection ? [movie.collection] : [])),
        )
        const other = matches.filter(
          (x) =>
            x.linked &&
            x.novelty > 0.05 &&
            !reserved.has(x.movie.id) &&
            (!x.movie.collection || !franchises.has(x.movie.collection)),
        )
        primary = other.filter((x) => x.novelty > EXPLORATION_DISTANCE)
        if (primary.length < FILL_TARGET) fill = other.filter((x) => x.novelty <= EXPLORATION_DISTANCE)
        break
      }
      default: {
        const area = regionOf(row, settings)
        if (!area) break
        const code = area.split('-')[1]
        // An empty discovery still owns its row. Only fixtures and jobs already
        // past discovery at deployment lack a country snapshot.
        const dedicated = batch.countryItems?.get(area)
        const candidates = dedicated
          ? eligiblePool(dedicated).filter((item) => mode !== 'personalized' || item.affinity > 0)
          : mode === 'personalized' ? matches : pool
        primary = candidates.filter(({ movie }) =>
          area.startsWith('lang-')
            ? movie.language === code
            : matchesCountry(movie, code),
        )
      }
    }
    const rowContext = rotation
      ? buildRowRotationContext(rotation.get(shelfKey(row, settings)), utcDay)
      : undefined
    rows[row] = diversify(primary, row, exploration, mode, fill, exposure, now, rowContext)
    if (enabled.includes(row)) recordExposure(exposure, rows[row])
  }
  return { rows: Object.fromEntries(requested.map((r) => [r, rows[r]])), mode, favorite }
}

export function selectRows(
  batch: ScoredBatch,
  settings: Preferences,
  now = Date.now(),
  rotation?: ProfileRotationHistory,
  today = Math.floor(now / 86_400_000),
): RankResult {
  // Request every configured row, including rows hidden from the manifest.
  return selectSpecificRows(
    batch,
    settings,
    now,
    rowOptions(settings),
    undefined,
    rotation,
    today,
  ) as RankResult
}

export function rank(
  aggregate: Aggregate,
  candidates: Movie[],
  favorites: Rated[],
  settings: Preferences,
  now = Date.now(),
  excluded?: ReadonlySet<string>,
  watches: readonly Movie[] = [],
  rotation?: ProfileRotationHistory,
  today = Math.floor(now / 86_400_000),
): RankResult {
  return selectRows(
    scoreBatch(aggregate, candidates, favorites, excluded, watches, undefined, now),
    settings,
    now,
    rotation,
    today,
  )
}
