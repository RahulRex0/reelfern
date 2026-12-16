import type { Movie } from '../shared/types'
import { features, type Vector } from './scoring'

export function label(key: string): string {
  const index = key.indexOf(':')
  const field = key.slice(0, index)
  const value = key.slice(index + 1)
  if (field === 'director') return `director ${value}`
  if (field === 'cast') return `actor ${value}`
  if (field === 'language' || field === 'country') return `${field} (${value})`
  return value
}

export function shared(q: Vector, x: Vector, name: string): string {
  const overlap = Object.keys(q)
    .filter((k) => x[k] && /^(director|keyword|cast|genre):/.test(k))
    .sort((a, b) => q[b] * x[b] - q[a] * x[a])
  if (!overlap.length) return ''
  const main = overlap[0]
  const other = overlap.find((k) => k !== main && !k.startsWith('director:') && !k.startsWith('cast:'))
  const trait = label(main)
  const second = other ? ` and ${label(other)}` : ''
  if (main.startsWith('director:'))
    return `The same director as “${name}”, ${trait.slice(9)}, returns here${other ? ` with another connection to ${label(other)}` : ''}.`
  if (main.startsWith('cast:'))
    return `${trait.slice(6)} appears in this film and in “${name}”${other ? `. The two also share ${label(other)}` : ''}.`
  if (main.startsWith('keyword:')) return `Like “${name}”, this film explores ${trait}${second}.`
  if (other) return `This film brings together ${trait}${second}, a combination you’ve seen in “${name}”.`
  return `A looser match for “${name}”. Both are in the ${trait} genre, so this pick gives you another way into a familiar genre.`
}

export function withWatchDetail(reason: string, key?: string) {
  if (!key || reason.includes(label(key))) return reason
  return `${reason} Your recent watches also include ${label(key)}.`
}

export function exploreReason(reason: string, stretch?: string) {
  return `${stretch ?? 'A stretch beyond your usual picks.'} ${reason}`
}

type Match = {
  movie: Movie
  vector: Vector
  value: number
  date: string
}

// A row can use at most one reference per card. Keep that many alternatives
// for each language preference so a large library cannot crowd out local ties.
function retain(best: Match[], match: Match, limit: number) {
  let i = best.length
  while (i > 0) {
    const prev = best[i - 1]
    if (prev.value > match.value) break
    if (prev.value === match.value) {
      if (prev.date > match.date || (prev.date === match.date && prev.movie.id <= match.movie.id)) break
    }
    i--
  }
  if (i >= limit) return
  best.splice(i, 0, match)
  if (best.length > limit) best.pop()
}

// Index only the selected cards. Stream favourites through this index so even
// a large library needs no persistent per-user index or per-card SQL queries.
export function captionMatcher(movies: Movie[], rowSize: number) {
  const targets = movies.map((movie) => ({
    movie,
    vector: features(movie),
    tier: 0,
    sameLanguage: [] as Match[],
    other: [] as Match[],
  }))
  const byId = new Map(targets.map((t, i) => [t.movie.id, i]))
  const index = new Map<string, [number, number][]>()
  for (const [i, target] of targets.entries()) {
    for (const [key, weight] of Object.entries(target.vector)) {
      const entries = index.get(key) ?? []
      entries.push([i, weight])
      index.set(key, entries)
    }
  }
  const similarity = new Float64Array(targets.length)
  const evidence = new Uint8Array(targets.length)

  function consider(movie: Movie, score: number, date: string) {
    if (score < 7) return
    const vector = features(movie)
    similarity.fill(0)
    evidence.fill(0)
    for (const key in vector) {
      const entries = index.get(key)
      if (!entries) continue
      // A specific link beats two genres, which beat a single broad genre.
      // Language, country, era and runtime refine only supported comparisons.
      const direct = /^(director|cast|keyword):/.test(key)
      const genre = key.startsWith('genre:')
      for (const [i, weight] of entries) {
        similarity[i] += weight * vector[key]
        if (direct) evidence[i] = 3
        else if (genre && evidence[i] < 2) evidence[i]++
      }
    }
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]
      if (!evidence[i] || evidence[i] < target.tier) continue
      if (movie.id === target.movie.id || movie.tmdb === target.movie.tmdb) continue
      if (evidence[i] > target.tier) {
        target.tier = evidence[i]
        target.sameLanguage.length = target.other.length = 0
      }
      const local = movie.language && target.movie.language === movie.language
      retain(
        local ? target.sameLanguage : target.other,
        { movie, vector, value: similarity[i] * score, date },
        rowSize,
      )
    }
  }

  function reason(id: string, uses: Map<number, number>) {
    const i = byId.get(id)
    if (i === undefined) return
    const { vector, sameLanguage, other } = targets[i]
    const strongest = Math.max(sameLanguage[0]?.value ?? 0, other[0]?.value ?? 0)
    if (!strongest) return
    // Only use language and variety to break close calls. A clearly stronger
    // cross-language connection or the sole good example can always win.
    const minimum = strongest * 0.9
    const close = [...sameLanguage, ...other].filter((m) => m.value >= minimum)
    const count = (m: Match) => uses.get(m.movie.tmdb) ?? 0
    const match = close.reduce((a, b) => (count(b) < count(a) ? b : a))
    uses.set(match.movie.tmdb, count(match) + 1)
    return shared(vector, match.vector, match.movie.name)
  }
  return { consider, reason }
}
