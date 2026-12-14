import { getRegions, type Movie, type PickMovie, type Preferences, type RowId } from '../shared/types'
import { affinity, baseline, dot, features, type Aggregate, type Vector } from './scoring'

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
  reason: string
  because: number
  becauseReason: string
  director?: string
  novelty: number
  linked: boolean
}
export type ScoredBatch = { mode: Mode; favorite?: string; items: Scored[] }
const ROW_SIZE = 24
const compareId = (a: Movie, b: Movie) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

export function verified(movie: Movie): boolean {
  return (
    /^tt\d{7,10}$/.test(movie.id) &&
    Number.isSafeInteger(movie.tmdb) &&
    movie.tmdb > 0 &&
    movie.name.trim().length > 0 &&
    /^(?:https:\/\/|\/[^/])/.test(movie.poster) &&
    /^\d{4}-\d{2}-\d{2}$/.test(movie.release)
  )
}

function label(key: string): string {
  const index = key.indexOf(':')
  const field = key.slice(0, index)
  const value = key.slice(index + 1)
  if (field === 'director') return `director ${value}`
  if (field === 'cast') return `actor ${value}`
  if (field === 'language' || field === 'country') return `${field} (${value})`
  return value
}

function shared(q: Vector, x: Vector, name: string): string {
  let best = ''
  let strength = 0
  for (const key in q) {
    const weight = q[key] * (x[key] ?? 0)
    if (weight > strength) {
      best = key
      strength = weight
    }
  }
  return best ? `Shares ${label(best)} with “${name}”.` : ''
}

/**
 * D1 may prefilter the candidates or pass all known exclusions here, including
 * pending ratings. Exemplars serve explanations only and never replace history.
 */
export function scoreBatch(
  aggregate: Aggregate,
  candidates: Movie[],
  favorites: Rated[],
  excluded?: ReadonlySet<string>,
): ScoredBatch {
  const mode: Mode =
    aggregate.n === 0
      ? 'discovery'
      : aggregate.histogram.slice(6).some(Boolean)
        ? 'personalized'
        : 'exploration'
  const b = baseline(aggregate)
  const positive = favorites
    .filter((r) => r.score > b && r.score >= 7)
    .sort((a, b) => b.score - a.score || compareId(a.movie, b.movie))
    .map((r) => ({ ...r, x: features(r.movie) }))
  const favorite = positive[0]
  const seen = new Set(favorites.map((r) => r.movie.id))
  const seenTmdb = new Set(favorites.map((r) => r.movie.tmdb))
  const items: Scored[] = []

  for (const movie of candidates) {
    if (!verified(movie) || seen.has(movie.id) || seenTmdb.has(movie.tmdb) || excluded?.has(movie.id))
      continue
    seen.add(movie.id)
    seenTmdb.add(movie.tmdb)
    const q = features(movie)
    const overlap = dot(q, aggregate.A)
    if (mode === 'exploration' && overlap / aggregate.n >= 0.3) continue
    const score = affinity(aggregate, q)

    let match: typeof favorite | undefined
    let contribution = 0
    let because = 0
    let nearest = 0
    for (const exemplar of positive) {
      const sim = dot(q, exemplar.x)
      if (exemplar === favorite) because = sim
      nearest = Math.max(nearest, sim)
      const value = (exemplar.score - b) * sim
      if (value > contribution) {
        contribution = value
        match = exemplar
      }
    }
    let detail = ''
    let strength = 0
    for (const key in q) {
      // Era and runtime alone are too weak to justify an exploration link.
      if (key.startsWith('era:') || key.startsWith('runtime:') || key.startsWith('country:')) continue
      const value = q[key] * ((aggregate.B[key] ?? 0) - b * (aggregate.A[key] ?? 0))
      if (value > strength) {
        detail = key
        strength = value
      }
    }
    let reason: string
    if (mode === 'discovery') reason = 'Discovery pick while you build your rating history.'
    else if (mode === 'exploration') reason = 'Exploratory pick with little overlap with your low ratings.'
    else if (score <= 0) reason = 'Exploratory pick outside your strongest matches.'
    else if (match) reason = shared(q, match.x, match.movie.name)
    else if (detail) reason = `Your higher scores favor ${label(detail)}.`
    else reason = 'A small positive match across your ratings.'

    items.push({
      movie,
      affinity: score,
      reason,
      because,
      becauseReason: favorite && because ? shared(q, favorite.x, favorite.movie.name) : '',
      director: movie.directors.find((d) => aggregate.favoriteDirectors[`director:${d}`] >= 2),
      novelty: Math.max(0, 1 - (nearest || overlap / Math.max(1, aggregate.n))),
      linked: !!detail,
    })
  }
  return { mode, favorite: favorite?.movie.name, items }
}

/** Greedy, row-local diversity with deterministic ties. Keep affinity dominant. */
function diversify(pool: Scored[], row: RowId, exploration: number, mode: Mode): PickMovie[] {
  const selected: PickMovie[] = []
  const recent = new Map<string, number>()
  const choices = pool.map((item) => {
    const movie = item.movie
    const keys: [string, number][] = []
    if (movie.collection) keys.push([`f:${movie.collection}`, 0.065])
    if (movie.language && row !== 'language') keys.push([`l:${movie.language}`, 0.009])
    for (const d of movie.directors) keys.push([`d:${d}`, 0.025])
    for (const g of movie.genres) keys.push([`g:${g}`, 0.008])
    const base =
      mode === 'discovery'
        ? Math.log1p(movie.popularity) / 30
        : item.affinity +
          exploration * item.novelty * (row === 'explore' ? 0.13 : 0.03) +
          (row === 'because' ? 0.14 * item.because : 0)
    return { item, keys, base }
  })
  const penalty = (mode === 'exploration' ? 0.1 : 0.25 + exploration) * (row === 'explore' ? 2 : 1)
  while (selected.length < ROW_SIZE && choices.length) {
    let best = 0
    let high = -Infinity
    for (let i = 0; i < choices.length; i++) {
      const choice = choices[i]
      let value = choice.base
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
    for (const [key] of keys) recent.set(key, selected.length)
    const reason =
      row === 'because'
        ? item.becauseReason
        : row === 'directors'
          ? `You rated multiple films by ${item.director} at least 7 out of 10.`
          : item.reason
    selected.push({ ...item.movie, affinity: item.affinity, reason })
  }
  return selected
}

export function selectRows(batch: ScoredBatch, settings: Preferences, now = Date.now()): RankResult {
  const { mode, favorite } = batch
  const today = new Date(now).toISOString().slice(0, 10)
  const lastYear = new Date(now - 365 * 86_400_000).toISOString().slice(0, 10)
  const ids = new Set<string>()
  const tmdb = new Set<number>()
  const pool = batch.items.filter(({ movie }) => {
    if (movie.release > today || ids.has(movie.id) || tmdb.has(movie.tmdb)) return false
    ids.add(movie.id)
    tmdb.add(movie.tmdb)
    return true
  })
  const exposures = pool.map((x) => x.movie.votes).sort((a, b) => a - b)
  const median = exposures[Math.floor(exposures.length / 2)]
  const matches = pool.filter((x) => x.affinity > 0)
  const groups: Record<RowId, Scored[]> = {
    'for-you': pool,
    because: matches.filter((x) => x.because >= 0.1),
    'hidden-gems': matches.filter((x) => x.movie.votes < median),
    'new-releases': matches.filter((x) => x.movie.release >= lastYear),
    directors: matches.filter((x) => x.director),
    language: [],
    explore: matches.filter((x) => x.linked && x.novelty > 0.15),
  }
  const regionalPool = mode === 'personalized' ? matches : pool
  getRegions(settings).forEach((area, i) => {
    const code = area.split('-')[1]
    groups[i === 0 ? 'language' : area] = regionalPool.filter(({ movie }) =>
      area.startsWith('lang-') ? movie.language === code : (movie.origins ?? movie.countries).includes(code),
    )
  })
  const rows = {} as RankResult['rows']
  const exploration = Math.min(1, Math.max(0, settings.exploration / 100))
  for (const row of Object.keys(groups) as RowId[]) rows[row] = diversify(groups[row], row, exploration, mode)
  return { rows, mode, favorite }
}

export function rank(
  aggregate: Aggregate,
  candidates: Movie[],
  favorites: Rated[],
  settings: Preferences,
  now = Date.now(),
  excluded?: ReadonlySet<string>,
): RankResult {
  return selectRows(scoreBatch(aggregate, candidates, favorites, excluded), settings, now)
}
