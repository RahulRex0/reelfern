import {
  baseline,
  emptyAggregate,
  isWatchableRelease,
  scoreBatch,
  selectSpecificRows,
  update,
  verified,
  WATCH_WINDOW,
} from '../src/engine'
import { representatives } from '../src/engine/interests'
import {
  centerTaste,
  calibrate,
  emptyTaste,
  includeRating,
  semanticAffinity,
  unit,
} from '../src/engine/semantic'
import { defaults, type Movie } from '../src/shared/types'
import type { EmbeddedRating } from './evaluate-hybrid'

type Cached = { movie: Movie; embedding: number[] }
type Watched = { movie: Movie; watchedAt: number }

function calendarDay(day: string) {
  return (
    /^\d{4}-\d\d-\d\d$/.test(day) &&
    Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day
  )
}

// The same title may have a different service ID after a metadata correction.
function lookup<T extends { movie: Movie }>(entries: readonly T[]) {
  const imdb = new Map(entries.map((e) => [e.movie.id, e]))
  const tmdb = new Map(entries.map((e) => [e.movie.tmdb, e]))
  return (movie: Movie) => imdb.get(movie.id) ?? tmdb.get(movie.tmdb)
}

function unique<T extends { movie: Movie }>(entries: readonly T[]) {
  const ids = new Set<string>(),
    tmdb = new Set<number>()
  return entries.filter(({ movie }) => {
    if (ids.has(movie.id) || tmdb.has(movie.tmdb)) return false
    ids.add(movie.id)
    tmdb.add(movie.tmdb)
    return true
  })
}

function metrics(k: number) {
  let hits = 0,
    intrusions = 0,
    judged = 0,
    shown = 0,
    ndcg = 0,
    positiveDays = 0
  return {
    record(row: Movie[], labels: Map<string, number>, positives: number) {
      let gain = 0,
        ideal = 0
      for (let i = 0; i < Math.min(k, positives); i++) ideal += 1 / Math.log2(i + 2)
      for (const [i, movie] of row.slice(0, k).entries()) {
        shown++
        const score = labels.get(movie.id)
        if (score === undefined) continue
        judged++
        if (score >= 8) {
          hits++
          gain += 1 / Math.log2(i + 2)
        }
        if (score <= 3) intrusions++
      }
      if (ideal) {
        ndcg += gain / ideal
        positiveDays++
      }
    },
    summary(positives: number) {
      return {
        hits,
        intrusions,
        judged,
        shown,
        positiveDays,
        recall: positives ? hits / positives : null,
        ndcg: positiveDays ? ndcg / positiveDays : null,
      }
    },
  }
}

/**
 * Walk forward one rating day at a time. Only strictly earlier UTC days
 * influence the profile, including watch timestamps in milliseconds.
 * The caller supplies a cache of public metadata and precomputed vectors,
 * with hidden movies removed from the cache, history and watches.
 * No held-out title is injected. The current cache may itself include films
 * because they were later rated, and vote counts can change over time.
 * Pool coverage is descriptive. Historical retrieval requires archived pools.
 *
 * Score the real For You ranking against all eligible distractors. Binary
 * NDCG tracks the positions of known favorites (8+) and averages over days
 * with at least one such candidate. Recall pools those favorites across days.
 * Unjudged titles occupy positions but never count as dislikes (1–3).
 * Rating dates may reflect batch imports. Sparse results cannot establish
 * a preferred weight. Only aggregate numbers leave this offline function.
 */
export function evaluateChronological(
  history: readonly EmbeddedRating[],
  pool: readonly Cached[],
  watches: readonly Watched[],
  semanticWeight?: number,
) {
  if (unique(history).length !== history.length) throw Error('Expected deduplicated movie IDs')
  for (const { date, score } of history) {
    if (!calendarDay(date)) throw Error('Expected a calendar date')
    if (!Number.isInteger(score) || score < 1 || score > 10) throw Error('Expected a rating from 1 to 10')
  }
  const ordered = [...history].sort(
    (a, b) => a.date.localeCompare(b.date) || a.movie.id.localeCompare(b.movie.id),
  )
  const dates = [...new Set(ordered.map((r) => r.date))].slice(1)
  const cache = unique(pool.filter(({ movie }) => verified(movie) && calendarDay(movie.release)))
  const watched = watches
    .filter((w) => Number.isFinite(w.watchedAt) && w.watchedAt > 0)
    .sort((a, b) => b.watchedAt - a.watchedAt || a.movie.id.localeCompare(b.movie.id))
  const metadata = [metrics(10), metrics(20)],
    hybrid = [metrics(10), metrics(20)]
  const used = new Set<string>()
  let heldOut = 0,
    eligible = 0,
    inPool = 0,
    favorites = 0,
    favoritesInPool = 0,
    dislikes = 0,
    dislikesInPool = 0
  let calibratedFolds = 0,
    foldsWithWatches = 0,
    candidateSlots = 0,
    excludedWatched = 0
  for (const day of dates) {
    const cutoff = Date.parse(day)
    // Match the streaming sum order for deterministic floating-point ties.
    const train = ordered.filter((r) => r.date < day).sort((a, b) => a.movie.id.localeCompare(b.movie.id))
    const rated = lookup(train)
    const observed = watched.filter((w) => w.watchedAt < cutoff)
    const prior = unique(observed)
    const seen = lookup(observed)
    const timed = ({ movie, watchedAt }: Watched) => ({ ...movie, watchedAt })
    const signal = prior
      .filter((w) => !rated(w.movie))
      .slice(0, WATCH_WINDOW)
      .map(timed)
    const anchors = [
      ...prior.filter((w) => (rated(w.movie)?.score ?? 7) >= 7).map(timed),
      ...train
        .filter((r) => r.score >= 7 && !seen(r.movie))
        .sort((a, b) => b.date.localeCompare(a.date))
        .map((r) => r.movie),
    ].slice(0, 5)
    if (signal.length) foldsWithWatches++
    for (const movie of signal) used.add(movie.id)
    const candidates = cache.filter(
      ({ movie }) => !rated(movie) && !seen(movie) && isWatchableRelease(movie, cutoff),
    )
    candidateSlots += candidates.length

    const aggregate = emptyAggregate()
    for (const { movie, score } of train) update(aggregate, movie, score)
    const taste = emptyTaste()
    const base = baseline(aggregate)
    for (const { score, embedding } of train) includeRating(taste, unit(embedding), score, base)
    const refs = representatives(train)
    centerTaste(
      taste,
      refs.map(({ movie, score }) => ({ score, embedding: rated(movie)?.embedding ?? [] })),
    )
    const available = lookup(candidates)
    const batch = scoreBatch(
      aggregate,
      candidates.map((c) => c.movie),
      refs,
      undefined,
      signal,
      anchors,
      cutoff,
    )
    const rank = (semantic: boolean) => {
      const items = batch.items.map((item) => ({
        ...item,
        coverage: semantic ? taste.count / taste.total : 0,
      }))
      if (semantic)
        for (const item of items) {
          item.semantic = semanticAffinity(taste, unit(available(item.movie)?.embedding ?? []))
        }
      if (calibrate(items, semantic ? semanticWeight : 0)) calibratedFolds++
      // For You is published first and has no earlier row exposures.
      return selectSpecificRows({ ...batch, items }, defaults, cutoff, ['for-you'], {}).rows['for-you'] ?? []
    }
    const before = rank(false)
    const after = rank(true)

    // Open the day's labels only after computing both lists.
    const labels = new Map<string, number>()
    let positives = 0
    for (const entry of ordered) {
      if (entry.date !== day) continue
      heldOut++
      if (seen(entry.movie)) {
        excludedWatched++
        continue
      }
      if (!verified(entry.movie) || !isWatchableRelease(entry.movie, cutoff)) continue
      eligible++
      if (entry.score >= 8) favorites++
      if (entry.score <= 3) dislikes++
      const candidate = available(entry.movie)
      if (!candidate) continue
      inPool++
      if (entry.score >= 8) positives++
      if (entry.score <= 3) dislikesInPool++
      labels.set(candidate.movie.id, entry.score)
    }
    favoritesInPool += positives
    for (const metric of metadata) metric.record(before, labels, positives)
    for (const metric of hybrid) metric.record(after, labels, positives)
  }
  const summary = (scores: ReturnType<typeof metrics>[]) => ({
    top10: scores[0].summary(favoritesInPool),
    top20: scores[1].summary(favoritesInPool),
  })
  return {
    folds: dates.length,
    calibratedFolds,
    foldsWithWatches,
    signalMovies: used.size,
    excludedWatched,
    heldOut,
    eligible,
    inPool,
    favorites,
    favoritesInPool,
    dislikes,
    dislikesInPool,
    favoriteCoverage: favorites ? favoritesInPool / favorites : null,
    meanCandidates: dates.length ? candidateSlots / dates.length : null,
    sparse:
      dates.length < 5 || favoritesInPool < 20 || dislikesInPool < 5 || candidateSlots <= dates.length * 20,
    metadata: summary(metadata),
    hybrid: summary(hybrid),
  }
}
