import { representatives } from '../src/engine/interests'
import {
  affinity,
  baseline,
  emptyAggregate,
  features,
  isWatchableRelease,
  scoreBatch,
  selectSpecificRows,
  update,
  verified,
} from '../src/engine'
import {
  centerTaste,
  calibrate,
  DEFAULT_SEMANTIC_WEIGHT,
  emptyTaste,
  includeRating,
  pack,
  semanticAffinity,
  unit,
  unpack,
} from '../src/engine/semantic'
import { defaults, type Movie } from '../src/shared/types'

export type EmbeddedRating = { movie: Movie; date: string; score: number; embedding: number[] }
const compareId = (a: Movie, b: Movie) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
const calendarDay = (date: string) =>
  /^\d{4}-\d\d-\d\d$/.test(date) &&
  Number.isFinite(Date.parse(date)) &&
  new Date(date).toISOString().slice(0, 10) === date

// In a11ad6d all keywords carried the same weight. Renaming every keyword
// bijectively lets those tags through the current filter without changing
// their equality or duplicating the original scorer.
function original(movie: Movie) {
  return { ...movie, keywords: movie.keywords.map((tag) => (tag.trim() ? `legacy/${tag.trim()}` : '')) }
}
function gain(scores: number[]) {
  return scores.slice(0, 20).reduce((sum, score, i) => sum + (score - 1) / Math.log2(i + 2), 0)
}

/**
 * Supply a single deduplicated profile with historical public metadata and
 * precomputed embeddings. No network, logging, or per-film output. Scores in
 * the held-out tail enter only the final evaluation.
 */
export function evaluateHybrid(history: readonly EmbeddedRating[], weight = DEFAULT_SEMANTIC_WEIGHT) {
  if (!Number.isFinite(weight) || weight < 0 || weight > 1)
    throw Error('Expected a weight between zero and one')
  const ids = new Set<string>(),
    tmdb = new Set<number>()
  for (const { movie, date, score } of history) {
    if (ids.has(movie.id) || tmdb.has(movie.tmdb)) throw Error('Expected deduplicated movie IDs')
    if (!calendarDay(date)) throw Error('Expected a calendar date')
    if (!Number.isInteger(score) || score < 1 || score > 10) throw Error('Expected a rating from 1 to 10')
    ids.add(movie.id)
    tmdb.add(movie.tmdb)
  }
  const ordered = [...history].sort((a, b) => a.date.localeCompare(b.date) || compareId(a.movie, b.movie))
  const split = Math.floor(ordered.length * 0.8)
  const training = ordered.slice(0, split)
  const heldOut = ordered.slice(split)
  const cutoff = heldOut[0]?.date ?? '1970-01-01'
  const asOf = Date.parse(cutoff)
  const eligible = heldOut.filter(({ movie }) => verified(movie) && isWatchableRelease(movie, asOf))
  const current = emptyAggregate(),
    legacy = emptyAggregate()
  for (const { movie, score } of training) {
    update(current, movie, score)
    update(legacy, original(movie), score)
  }
  const taste = emptyTaste()
  const base = baseline(current)
  for (const { embedding, score } of training) includeRating(taste, unit(embedding), score, base)
  const examples = representatives(training)
  const embeddings = new Map(training.map((r) => [r.movie.id, r.embedding]))
  centerTaste(
    taste,
    examples.map(({ movie, score }) => ({ score, embedding: embeddings.get(movie.id) ?? [] })),
  )
  const candidates = eligible.map(({ movie, embedding }) => ({
    movie,
    original: affinity(legacy, features(original(movie))),
    metadata: affinity(current, features(movie)),
    semantic: semanticAffinity(taste, unit(embedding)),
  }))
  const combined = candidates.map(({ metadata, semantic }) => ({ affinity: metadata, semantic }))
  const calibrated = calibrate(combined, weight)
  const semanticCount = candidates.filter((c) => c.semantic !== undefined).length
  const rank = (value: (item: (typeof candidates)[number], index: number) => number) =>
    candidates
      .map((item, i) => ({ movie: item.movie, value: value(item, i) }))
      .sort((a, b) => b.value - a.value || compareId(a.movie, b.movie))
      .map((c) => c.movie)
  const rankings = {
    original: rank((c) => c.original),
    metadata: rank((c) => c.metadata),
    semantic: semanticCount > 0 && semanticCount === candidates.length ? rank((c) => c.semantic ?? 0) : null,
    hybrid: rank((_, i) => combined[i].affinity),
  }

  // Compare the two shippable rows separately, including exploration and
  // diversity. A pure semantic ranking above must not use metadata penalties.
  const batch = scoreBatch(
    current,
    candidates.map((x) => x.movie),
    examples,
  )
  const byId = new Map(candidates.map((x) => [x.movie.id, x.semantic]))
  const forYou = () =>
    selectSpecificRows(batch, defaults, asOf, ['for-you']).rows['for-you'] ?? []
  const metadataRow = forYou()
  for (const item of batch.items) item.semantic = byId.get(item.movie.id)
  calibrate(batch.items, weight)
  const hybridRow = forYou()

  const labels = new Map(eligible.map((x) => [x.movie.id, x.score]))
  const scores = [...labels.values()]
  const ideal = gain(scores.sort((a, b) => b - a))
  function measure(movies: Movie[]) {
    const top = movies.slice(0, 20).map((m) => labels.get(m.id) ?? 0)
    return {
      judged: top.length,
      hits: top.filter((x) => x >= 8).length,
      intrusions: top.filter((x) => x <= 3).length,
      mean: top.length ? top.reduce((sum, x) => sum + x, 0) / top.length : null,
      ndcg: ideal ? gain(top) / ideal : null,
    }
  }
  const tiedBoundary = training.at(-1)?.date === cutoff
  return {
    train: training.length,
    heldOut: heldOut.length,
    eligible: eligible.length,
    tiedBoundary,
    sparse:
      training.length < 10 ||
      eligible.length <= 20 ||
      tiedBoundary ||
      !scores.some((x) => x >= 8) ||
      !scores.some((x) => x <= 3),
    semanticWeight: weight,
    trainingEmbeddings: taste.count,
    semanticCandidates: semanticCount,
    calibrated,
    original: measure(rankings.original),
    metadata: measure(rankings.metadata),
    semantic: rankings.semantic ? measure(rankings.semantic) : null,
    hybrid: measure(rankings.hybrid),
    forYou: { metadata: measure(metadataRow), hybrid: measure(hybridRow) },
  }
}

// Five blocks, each containing all 100 director × plot combinations. The
// plot signal is synthetic and deliberately independent of the director.
// Embeddings never depend on the viewer's preference direction or rating.
export function syntheticHistory(reverseDirectors = false, reversePlots = false): EmbeddedRating[] {
  const themes = [
    'lost letters',
    'island rescue',
    'inheritance',
    'double identity',
    'vanishing town',
    'family reunion',
    'first contact',
    'courtroom rivalry',
    'buried treasure',
    'spaceflight',
  ]
  const tags = ['sequel', 'based on novel or book', 'prequel', 'remake', 'imax']
  let seed = 20261214
  function random(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * n)
  }
  return Array.from({ length: 5 }, (_, block) => {
    const pairs = Array.from({ length: 100 }, (_, i) => i)
    for (let i = pairs.length - 1; i > 0; i--) {
      const j = random(i + 1)
      ;[pairs[i], pairs[j]] = [pairs[j], pairs[i]]
    }
    return pairs.map((pair, i) => {
      const ordinal = block * 100 + i + 1
      const director = Math.floor(pair / 10),
        plot = pair % 10
      const movie: Movie = {
        id: `tt${String(ordinal).padStart(7, '0')}`,
        tmdb: ordinal,
        name: `Fixture ${ordinal}`,
        poster: '/poster.svg',
        release: '2001-01-01',
        genres: [['Mystery', 'Comedy', 'Drama', 'Fantasy'][random(4)]],
        overview: `A story about ${themes[plot]}.`,
        keywords: [tags[random(tags.length)], `setting ${random(15)}`],
        directors: [`Director ${director}`],
        cast: [`Actor ${random(24)}`],
        language: ['en', 'ml', 'fr'][random(3)],
        countries: [],
        runtime: 80 + random(70),
        popularity: 1,
        votes: 100,
      }
      const x = Array<number>(32).fill(0)
      x[plot] = 1
      x[10] = 0.5
      x[11 + random(21)] = 0.25
      const creatorTaste = reverseDirectors ? 9 - director : director
      const storyTaste = reversePlots ? 9 - plot : plot
      const score = 1 + Math.floor((creatorTaste + storyTaste + (creatorTaste > storyTaste ? 1 : 0)) / 2)
      return {
        movie,
        score,
        embedding: unpack(pack(x)),
        date: new Date(Date.UTC(2020, 0, ordinal)).toISOString().slice(0, 10),
      }
    })
  }).flat()
}

if (import.meta.main) {
  for (const reverseDirectors of [false, true])
    for (const reversePlots of [false, true]) {
      console.log(
        JSON.stringify({
          synthetic: true,
          reverseDirectors,
          reversePlots,
          ...evaluateHybrid(syntheticHistory(reverseDirectors, reversePlots)),
        }),
      )
    }
}
