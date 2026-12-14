import type { Movie } from '../shared/types'
import type { Rated } from './index'
import { dot, features, type Vector } from './scoring'

// Multiplicative hashing gives a reproducible tie break without favoring films
// that happened to receive a lower catalogue number.
const tie = ({ movie }: Rated) => Math.imul(movie.tmdb, 0x9e3779b1) >>> 0
const byPreference = (a: Rated, b: Rated) =>
  b.score - a.score || tie(a) - tie(b) || a.movie.id.localeCompare(b.movie.id)

// Match the D1 sample in offline replays. The server already returns at most
// 64 examples, so the second sort is only needed for longer offline histories.
function positiveSample(samples: Rated[]) {
  const unique = new Set<string>()
  const tmdb = new Set<number>()
  const sorted = samples
    .filter(({ score }) => score >= 7)
    .sort(byPreference)
    .filter(({ movie }) => {
      if (unique.has(movie.id) || tmdb.has(movie.tmdb)) return false
      unique.add(movie.id)
      tmdb.add(movie.tmdb)
      return true
    })
  if (sorted.length <= 64) return sorted
  const counts = new Map<string, number>()
  return sorted
    .map((rating) => {
      const lang = rating.movie.language
      const position = (counts.get(lang) ?? 0) + 1
      counts.set(lang, position)
      return { rating, position }
    })
    .sort((a, b) => a.position - b.position || byPreference(a.rating, b.rating))
    .slice(0, 64)
    .map((x) => x.rating)
    .sort(byPreference)
}

// Greedy maximal marginal relevance over the bounded positive sample. Count
// language only once, so a second film must earn its place on other evidence.
export function representatives(samples: Rated[], limit = 12): Rated[] {
  const choices = positiveSample(samples).map((rating) => ({ rating, x: features(rating.movie), nearest: 0 }))
  const result: Rated[] = []
  const languages = new Set<string>()
  const collections = new Set<string>()
  while (choices.length && result.length < Math.min(12, limit)) {
    let best = 0
    let high = -Infinity
    for (const [i, choice] of choices.entries()) {
      const { movie, score } = choice.rating
      const coverage = movie.language && !languages.has(movie.language) ? 0.35 : 0
      const repeat = movie.collection && collections.has(movie.collection) ? 0.25 : 0
      const value = 0.1 * (score - 6) + coverage - 0.3 * choice.nearest - repeat
      if (value > high) {
        best = i
        high = value
      }
    }
    const { rating, x } = choices.splice(best, 1)[0]
    result.push(rating)
    languages.add(rating.movie.language)
    if (rating.movie.collection) collections.add(rating.movie.collection)
    for (const c of choices) c.nearest = Math.max(c.nearest, dot(x, c.x))
  }
  return result
}

// Cluster similar representatives using creative evidence. Language, runtime
// and era alone cannot form a cluster or trigger a match. A broad genre is a
// weaker link than the same director, theme or cast.
const creative = /^(director|cast|keyword|genre):/
type Cluster = { center: Vector; mass: number; strongest: number; size: number }
export function interestScorer(examples: Rated[]) {
  const groups: Cluster[] = []
  for (const { movie, score } of examples
    .filter((x) => x.score >= 7)
    .sort(byPreference)
    .slice(0, 12)) {
    const x = features(movie)
    let group: Cluster | undefined
    let closest = 0.08
    for (const g of groups) {
      const link = dot(x, g.center) / g.mass
      if (link > closest) {
        closest = link
        group = g
      }
    }
    if (!group) {
      group = { center: {}, mass: 0, strongest: 0, size: 0 }
      groups.push(group)
    }
    const weight = score - 6
    group.mass += weight
    group.strongest = Math.max(group.strongest, weight)
    group.size++
    for (const key in x) {
      if (!creative.test(key)) continue
      const strength = key.startsWith('genre:') ? 0.45 : 1
      group.center[key] = (group.center[key] ?? 0) + x[key] * strength * weight
    }
  }

  // A secondary interest can win outright even if it has fewer ratings.
  // Support saturates so a long franchise cannot dominate every other group.
  // Invert the sparse centers once per scoring batch, saving a scan of all
  // candidate coordinates for every group on every lookup.
  const coordinates = new Map<string, [number, number][]>()
  for (const [index, group] of groups.entries()) {
    const confidence = Math.min(1, 0.35 + 0.12 * group.strongest + 0.06 * group.size)
    for (const key in group.center) {
      const weights = coordinates.get(key) ?? []
      weights.push([index, (group.center[key] * confidence) / group.mass])
      coordinates.set(key, weights)
    }
  }
  const sums = new Float64Array(groups.length)
  return (movie: Movie, x = features(movie)) => {
    sums.fill(0)
    for (const key in x) {
      const weights = coordinates.get(key)
      if (weights) for (const [index, weight] of weights) sums[index] += x[key] * weight
    }
    return Math.min(1, Math.max(0, ...sums))
  }
}
