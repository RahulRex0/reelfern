import type { Movie } from '../shared/types'

// Bump whenever either feature extraction or weighting changes. Never mix
// vectors from different vocabularies, even for an incremental edit.
export const FEATURE_VERSION = 2
// Format and adaptation tags occur across unrelated stories. Never use
// them to claim a creative link, either in a score or its explanation.
export const meaningful = (word:string) => !/^(sequel|prequel|remake|reboot|spin[ -]?off|based on .+|duringcreditsstinger|aftercreditsstinger|post-credit(s)? scene|woman director|independent film|3d|imax|new york city|london, england|los angeles, california)$/i.test(word.trim())
export type Vector = Record<string, number>

export interface Aggregate {
  version: number
  n: number
  sum: number
  A: Vector
  B: Vector
  // Index by score so that removing the last high rating is reversible.
  histogram: number[]
  favoriteDirectors: Record<string, number>
}

export function emptyAggregate(): Aggregate {
  return {
    version: FEATURE_VERSION,
    n: 0,
    sum: 0,
    A: {},
    B: {},
    histogram: Array(11).fill(0),
    favoriteDirectors: {},
  }
}

/** Nonnegative unit vector. No sentinel features for missing metadata. */
export function features(movie: Movie): Vector {
  const x: Vector = {}
  function include(kind: string, value: string, weight: number) {
    if (value.trim()) x[`${kind}:${value.trim()}`] = weight
  }
  for (const director of movie.directors) include('director', director, 3.2)
  for (const keyword of movie.keywords.slice(0, 12)) if (meaningful(keyword)) include('keyword', keyword, 2.4)
  for (const actor of movie.cast.slice(0, 6)) include('cast', actor, 1.9)
  for (const genre of movie.genres) include('genre', genre, 1.35)
  include('language', movie.language, 1.2)
  for (const country of movie.countries) include('country', country, 0.8)
  if (/^[1-9]\d{3}-/.test(movie.release)) include('era', `${movie.release.slice(0, 3)}0s`, 0.65)
  if (movie.runtime > 0 && Number.isFinite(movie.runtime)) {
    const start = Math.floor(movie.runtime / 30) * 30
    include('runtime', `${start}–${start + 29} min`, 0.5)
  }
  let norm = 0
  for (const key in x) norm += x[key] ** 2
  if (norm > 0) {
    const scale = 1 / Math.sqrt(norm)
    for (const key in x) x[key] *= scale
  }
  return x
}

export function dot(q: Vector, x: Vector): number {
  let product = 0
  for (const key in q) product += q[key] * (x[key] ?? 0)
  return product
}

export function baseline({ n, sum }: Pick<Aggregate, 'n' | 'sum'>): number {
  return Math.min(6.5, Math.max(4.5, (sum + 20 * 5.5) / (n + 20)))
}

function requireCurrent(aggregate: Aggregate) {
  if (aggregate.version !== FEATURE_VERSION) throw new Error('Rebuild the profile for this feature version')
}

/** Apply once per persisted delta. For an edit remove the old record first. */
export function update(aggregate: Aggregate, movie: Movie, score: number, sign: 1 | -1 = 1): void {
  requireCurrent(aggregate)
  if (!Number.isInteger(score) || score < 1 || score > 10)
    throw new RangeError('Expected an integer rating from 1 to 10')
  if (sign < 0 && !aggregate.histogram[score]) throw new Error('No such rating to remove')
  aggregate.n += sign
  aggregate.sum += sign * score
  aggregate.histogram[score] += sign
  const x = features(movie)
  for (const key in x) {
    // Each observed weight is materially larger than round-off from undo.
    const next = (aggregate.A[key] ?? 0) + sign * x[key]
    if (next < 1e-10) {
      delete aggregate.A[key]
      delete aggregate.B[key]
    } else {
      aggregate.A[key] = next
      aggregate.B[key] = (aggregate.B[key] ?? 0) + sign * score * x[key]
    }
    if (score >= 7 && key.startsWith('director:')) {
      const count = (aggregate.favoriteDirectors[key] ?? 0) + sign
      if (count) aggregate.favoriteDirectors[key] = count
      else delete aggregate.favoriteDirectors[key]
    }
  }
}

export function affinity(aggregate: Aggregate, q: Vector): number {
  requireCurrent(aggregate)
  const overlap = dot(q, aggregate.A)
  return (dot(q, aggregate.B) - baseline(aggregate) * overlap) / (5.5 * (2 + overlap))
}
