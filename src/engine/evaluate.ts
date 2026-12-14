import { defaults, type Movie } from '../shared/types'
import { emptyAggregate, rank, update, verified, type Rated } from './index'

export interface DatedRating extends Rated {
  date: string
}

/**
 * Offline temporal evaluation on matched movie ratings. Supply only metadata
 * available before the cutoff, including the popularity snapshot. No withheld
 * labels are used for training, feature weights, exemplars or candidate choice.
 */
export function evaluate(history: DatedRating[], others: Movie[] = []) {
  const chron = [...history].sort((a, b) =>
    a.date === b.date ? a.movie.id.localeCompare(b.movie.id) : a.date.localeCompare(b.date),
  )
  const ids = new Set<string>()
  const tmdb = new Set<number>()
  for (const { movie, date } of chron) {
    if (ids.has(movie.id) || tmdb.has(movie.tmdb)) throw new Error('Evaluate only deduplicated histories')
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date
    )
      throw new Error('Expected a calendar date')
    ids.add(movie.id)
    tmdb.add(movie.tmdb)
  }
  const split = Math.floor(chron.length * 0.8)
  const train = chron.slice(0, split)
  const heldOut = chron.slice(split)
  const cutoff = heldOut[0]?.date ?? '1970-01-01'
  const a = emptyAggregate()
  for (const { movie, score } of train) update(a, movie, score)
  const examples = [...train].sort((x, y) => y.score - x.score).slice(0, 12)
  const candidates = heldOut.map((x) => x.movie)
  for (const movie of others) {
    if (ids.has(movie.id) || tmdb.has(movie.tmdb)) continue
    ids.add(movie.id)
    tmdb.add(movie.tmdb)
    candidates.push(movie)
  }
  const eligible = candidates.filter((movie) => verified(movie) && movie.release <= cutoff)
  const ranked = rank(a, eligible, examples, defaults, Date.parse(cutoff)).rows['for-you']
  const popular = [...eligible].sort((x, y) => y.popularity - x.popularity || x.id.localeCompare(y.id))
  const labels = new Map(heldOut.map((x) => [x.movie.id, x.score]))
  function measure(picks: Movie[]) {
    const top = picks.slice(0, 20).map((movie) => movie.id)
    const observed = top.flatMap((id) => labels.get(id) ?? [])
    return {
      top,
      judged: observed.length,
      hits: observed.filter((score) => score >= 8).length,
      intrusions: observed.filter((score) => score <= 3).length,
    }
  }
  const judged = eligible.flatMap((movie) => labels.get(movie.id) ?? [])
  return {
    train: train.length,
    heldOut: heldOut.length,
    eligible: eligible.length,
    cutoff,
    sparse:
      train.length < 10 ||
      eligible.length <= 20 ||
      judged.length < 20 ||
      !judged.some((s) => s >= 8) ||
      !judged.some((s) => s <= 3) ||
      train.at(-1)?.date === cutoff,
    personal: measure(ranked),
    popularity: measure(popular),
  }
}
