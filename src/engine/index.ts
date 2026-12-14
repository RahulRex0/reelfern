import {
  regionOf,
  rowOptions,
  type Movie,
  type PickMovie,
  type Preferences,
  type RowId,
} from '../shared/types'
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
  semantic?: number
  reason: string
  because: number
  becauseReason: string
  director?: string
  novelty: number
  linked: boolean
}
export type ScoredBatch = { mode: Mode; favorite?: string; items: Scored[] }
const ROW_SIZE = 24
const FILL_TARGET = 20
const FAVORITE_MATCH = 0.1
const EXPLORATION_DISTANCE = 0.15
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
  const overlap=Object.keys(q).filter(k=> x[k] && /^(director|keyword|cast|genre):/.test(k))
    .sort((a,b)=>q[b]*x[b]-q[a]*x[a])
  if(!overlap.length)return ''
  const main=overlap[0]
  const other=overlap.find(k=>k!==main && !k.startsWith('director:') && !k.startsWith('cast:'))
  const trait=label(main)
  const second=other ? ` and ${label(other)}` : ''
  if(main.startsWith('director:'))return `The same director as “${name}”, ${trait.slice(9)}, returns here${other ? ` with another connection to ${label(other)}` : ''}.`
  if(main.startsWith('cast:'))return `${trait.slice(6)} appears in this film and in “${name}”${other?`. The two also share ${label(other)}`:''}.`
  if(main.startsWith('keyword:'))return `Like “${name}”, this film explores ${trait}${second}.`
  if(other)return `This film brings together ${trait}${second}, a combination you’ve seen in “${name}”.`
  return `A looser match for “${name}”. Both are in the ${trait} genre, so this pick gives you another way into a familiar genre.`
}

// Only explicit ratings enter A, B, the baseline and favorite counts. The
// separate watch signal is a recency-weighted average, so many watches cannot
// turn a single shared trait into unlimited evidence.
export const WATCH_WINDOW = 40
const WATCH_CAP = 0.03

function watchSignal(watches: readonly Movie[], seen: Set<string>, seenTmdb: Set<number>) {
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
    const weight = 1 / (1 + count / 10)
    for (const key in x) signal[key] = (signal[key] ?? 0) + weight * x[key]
    mass += weight
    count++
  }
  for (const key in signal) signal[key] /= mass
  return count ? signal : undefined
}

/**
 * D1 may prefilter the candidates or pass all known exclusions here, including
 * pending ratings. Exemplars serve explanations only and never replace history.
 * Pass only unrated, unhidden watched films, ordered from newest to oldest.
 */
export function scoreBatch(
  aggregate: Aggregate,
  candidates: Movie[],
  favorites: Rated[],
  excluded?: ReadonlySet<string>,
  watches: readonly Movie[] = [],
  recent?: readonly Movie[],
): ScoredBatch {
  const seen = new Set(favorites.map((r) => r.movie.id))
  const seenTmdb = new Set(favorites.map((r) => r.movie.tmdb))
  const signal = watchSignal(watches, seen, seenTmdb)
  const mode: Mode =
    aggregate.n === 0
      ? signal
        ? 'personalized'
        : 'discovery'
      : aggregate.histogram.slice(6).some(Boolean)
        ? 'personalized'
        : 'exploration'
  const b = baseline(aggregate)
  const positive = favorites
    .filter((r) => r.score > b && r.score >= 7)
    .sort((a, b) => b.score - a.score || compareId(a.movie, b.movie))
    .map((r) => ({ ...r, x: features(r.movie) }))
  // Use real watch order when known. In a ratings-only account the latest
  // positively rated films stand in for unavailable play timestamps.
  const recentFilms=recent ?? (watches.length ? watches : positive.slice(0,1).map(x=>x.movie))
  const anchors = [...new Map(recentFilms.map(m=>[m.id,m])).values()].slice(0,5)
    .map(movie=>({movie,x:features(movie)}))
  const favorite = anchors[0]
  const items: Scored[] = []

  for (const movie of candidates) {
    if (!verified(movie) || seen.has(movie.id) || seenTmdb.has(movie.tmdb) || excluded?.has(movie.id))
      continue
    seen.add(movie.id)
    seenTmdb.add(movie.tmdb)
    const q = features(movie)
    const overlap = dot(q, aggregate.A)
    if (mode === 'exploration' && overlap / aggregate.n >= 0.3) continue
    const explicit = affinity(aggregate, q)
    const watched = signal ? Math.min(1, dot(q, signal)) : 0
    // When ratings speak to this candidate, history can reinforce a positive
    // match by at most a quarter. Never offset a dislike or a neutral verdict.
    const bonus = Math.min(WATCH_CAP * watched, overlap > 0 ? Math.max(0, explicit) / 4 : WATCH_CAP)
    const score = explicit + bonus

    let match: (typeof positive)[number] | undefined
    let contribution = 0
    let because = 0
    let becauseReason=''
    let nearest = 0
    for(const [i,anchor] of anchors.entries()){
      const sim=dot(q,anchor.x)
      const link=sim/(1+i*.18)
      if(link<=because)continue
      const evidence=shared(q,anchor.x,anchor.movie.name)
      if(!evidence)continue
      because=link
      becauseReason=evidence
    }
    for (const exemplar of positive) {
      const sim = dot(q, exemplar.x)

      nearest = Math.max(nearest, sim)
      const value = (exemplar.score - b) * sim
      if (value > contribution && shared(q,exemplar.x,exemplar.movie.name)) {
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
      if (key.startsWith('language:') || key.startsWith('era:') || key.startsWith('runtime:') || key.startsWith('country:')) continue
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
    else if (watchDetail && explicit === 0) reason = `Shares ${label(watchDetail)} with your recent watches.`
    else if (mode === 'exploration') reason = 'Exploratory pick with little overlap with your low ratings.'
    else if (score <= 0) reason = 'Exploratory pick outside your strongest matches.'
    else if (match) reason = shared(q, match.x, match.movie.name)
    else if (detail) reason = `Your higher scores favor ${label(detail)}.`
    else reason = 'A small positive match across your ratings.'
    if (watchDetail && explicit > 0 && /^(keyword|cast|director):/.test(watchDetail) && !reason.includes(label(watchDetail)))
      reason += ` Your recent watches also include ${label(watchDetail)}.`

    items.push({
      movie,
      affinity: score,
      reason,
      because,
      becauseReason,
      director: movie.directors.find((d) => aggregate.favoriteDirectors[`director:${d}`] >= 2),
      novelty: Math.max(0, 1 - Math.max(nearest, aggregate.n ? overlap / aggregate.n : watched / 2)),
      linked: !!detail || !!watchDetail,
    })
  }
  return { mode, favorite: favorite?.movie.name, items }
}

/** Greedy, row-local diversity with deterministic ties. Keep affinity dominant. */
function diversify(
  pool: Scored[],
  row: RowId,
  exploration: number,
  mode: Mode,
  fill: Scored[] = [],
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
    const base =
      mode === 'discovery'
        ? Math.log1p(movie.popularity) / 30
        : row==='explore'
        ? 0.35 * item.affinity + (0.16 + 0.32*exploration)*item.novelty + 0.014/(1+Math.log1p(movie.votes)) - (item.director ? .04:0)
        : item.affinity +
          exploration * item.novelty * 0.03 +
          (row === 'because' ? 0.14 * item.because : 0)
    return { item, keys, base }
  }
  const choices = pool.map(choiceFor)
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
      row==='explore' ? `A stretch beyond your usual picks. ${item.reason}` :
      row === 'because'
        ? item.becauseReason
        : row === 'directors'
          ? `You rated multiple films by ${item.director} at least 7 out of 10.`
          : item.reason
    selected.push({ ...item.movie, affinity: item.affinity, reason })
  }
  return selected
}

/** Evaluate only requested rows so a durable job can publish in bounded slices. */
export function selectSpecificRows(
  batch: ScoredBatch,
  settings: Preferences,
  now: number,
  requested: readonly RowId[],
): { mode: Mode; favorite?: string; rows: Partial<RankResult['rows']> } {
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
  const rows: Partial<RankResult['rows']> = {}
  const exploration = Math.min(1, Math.max(0, settings.exploration / 100))
  const matches = pool.filter((x) => x.affinity > 0)
  for (const row of requested) {
    let primary: Scored[] = []
    let fill: Scored[] = []
    switch (row) {
      case 'for-you':
        primary = pool
        break
      case 'because':
        if (!favorite) break
        primary = matches.filter((x) => x.because >= FAVORITE_MATCH && x.becauseReason)
        if (primary.length < FILL_TARGET)
          fill = matches.filter((x) => x.because > 0 && x.because < FAVORITE_MATCH && x.becauseReason)
        break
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
        const familiar=settings.rows.includes('for-you')
          ? rows['for-you'] ?? diversify(pool,'for-you',exploration,mode)
          : []
        const reserved=new Set(familiar.map(m=>m.id))
        const franchises=new Set(familiar.flatMap(m=>m.collection?[m.collection]:[]))
        const other=matches.filter(x=>x.linked && x.novelty>.05 && !reserved.has(x.movie.id) &&
          (!x.movie.collection || !franchises.has(x.movie.collection)))
        primary=other.filter(x=>x.novelty>EXPLORATION_DISTANCE)
        if(primary.length<FILL_TARGET)fill=other.filter(x=>x.novelty<=EXPLORATION_DISTANCE)
        break
      }
      default: {
        const area = regionOf(row, settings)
        if (!area) break
        const code = area.split('-')[1]
        primary = (mode === 'personalized' ? matches : pool).filter(({ movie }) =>
          area.startsWith('lang-')
            ? movie.language === code
            : (movie.origins ?? movie.countries).includes(code),
        )
      }
    }
    rows[row] = diversify(primary, row, exploration, mode, fill)
  }
  return { rows, mode, favorite }
}

export function selectRows(batch: ScoredBatch, settings: Preferences, now = Date.now()): RankResult {
  // Request every configured row, including rows hidden from the manifest.
  return selectSpecificRows(batch, settings, now, rowOptions(settings)) as RankResult
}

export function rank(
  aggregate: Aggregate,
  candidates: Movie[],
  favorites: Rated[],
  settings: Preferences,
  now = Date.now(),
  excluded?: ReadonlySet<string>,
  watches: readonly Movie[] = [],
): RankResult {
  return selectRows(scoreBatch(aggregate, candidates, favorites, excluded, watches), settings, now)
}
