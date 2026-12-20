import { expect, it } from 'vitest'
import { evaluateChronological } from '../scripts/evaluate-chronological'
import { fixtureMovie } from '../src/engine/fixtures'

const early = '2024-02-01'
const late = '2024-02-12'
const cutoff = Date.parse(late)

function rating(n: number, score = 10, date = late) {
  const { id, tmdb, name } = fixtureMovie(n)
  // Identical metadata makes the tie order predictable in the baseline.
  const movie = { ...fixtureMovie(1), id, tmdb, name, release: '2001-01-01' }
  return { movie, score, date, embedding: [1, 0] }
}

it('keeps tied days intact, separates candidate coverage and leaves unknown films unjudged', () => {
  const history = [rating(1, 10, early), rating(2, 10, early), rating(3), rating(4, 1), rating(5)]
  const pool = [rating(1), rating(2), rating(3), rating(4), rating(6), rating(6)]
  const result = evaluateChronological(history, pool, [])
  expect(result).toEqual(evaluateChronological([...history].reverse(), [...pool].reverse(), []))
  expect(result).toMatchObject({
    folds: 1,
    heldOut: 3,
    eligible: 3,
    inPool: 2,
    favorites: 2,
    favoritesInPool: 1,
    favoriteCoverage: 0.5,
    dislikes: 1,
    dislikesInPool: 1,
    meanCandidates: 3,
    sparse: true,
    hybrid: { top10: { hits: 1, recall: 1, judged: 2, shown: 3, intrusions: 1, ndcg: 1 } },
  })
  expect(JSON.stringify(result)).not.toContain(history[0].movie.id)
  expect(JSON.stringify(result)).not.toContain(history[0].movie.name)
})

it('only uses prior watches, matches either ID, and skips unavailable targets', () => {
  const future = rating(5)
  future.movie.release = '2024-02-13'
  const theatrical = rating(6)
  theatrical.movie.release = '2024-02-01'
  const history = [rating(1, 9, early), rating(2), rating(3), rating(4), future, theatrical]
  const pool = [...history, { ...rating(10), movie: { ...rating(10).movie, tmdb: history[0].movie.tmdb } }]
  const watches = [
    { movie: history[0].movie, watchedAt: cutoff - 20 },
    { movie: { ...history[1].movie, id: 'tt0000999' }, watchedAt: cutoff - 10 },
    { movie: history[1].movie, watchedAt: cutoff - 9 },
    { movie: history[2].movie, watchedAt: cutoff },
    { movie: history[3].movie, watchedAt: cutoff + 3600000 },
  ]
  const result = evaluateChronological(history, pool, watches)
  expect(result).toEqual(evaluateChronological(history, pool, watches.slice(0, 3)))
  expect(result).toMatchObject({
    foldsWithWatches: 1,
    signalMovies: 1,
    excludedWatched: 1,
    heldOut: 5,
    eligible: 2,
    inPool: 2,
    meanCandidates: 2,
    hybrid: { top10: { hits: 2, ndcg: 1 } },
  })
})

it('rolls forward and measures favorites among unjudged distractors at both cutoffs', () => {
  const train = rating(1, 10, early)
  const favorite = rating(16)
  const pool = Array.from({ length: 30 }, (_, i) => ({
    ...rating(i + 2),
    embedding: i === 14 ? [1, 0] : [0, 1],
  }))
  const result = evaluateChronological([train, favorite], pool, [])
  expect(result.calibratedFolds).toBe(1)
  expect(result.metadata.top10).toMatchObject({
    hits: 0,
    shown: 10,
    judged: 0,
    recall: 0,
    ndcg: 0,
    intrusions: 0,
  })
  expect(result.metadata.top20).toMatchObject({ hits: 1, shown: 20, judged: 1, recall: 1, intrusions: 0 })
  expect(result.metadata.top20.ndcg).toBeCloseTo(1 / Math.log2(16))
  expect(result.hybrid.top10).toMatchObject({ hits: 1, ndcg: 1 })
  // An altered future rating affects evaluation, never the ranking.
  const relabeled = evaluateChronological([train, { ...favorite, score: 1 }], pool, [])
  expect(relabeled.metadata.top10).toMatchObject({ intrusions: 0, ndcg: null })
  expect(relabeled.metadata.top20).toMatchObject({ intrusions: 1, ndcg: null })
  expect(relabeled.hybrid.top10).toMatchObject({ intrusions: 1, ndcg: null })
  const next = evaluateChronological([train, favorite, rating(40, 9, '2024-03-01')], pool, [])
  expect(next).toMatchObject({ folds: 2, meanCandidates: 29.5, heldOut: 2, favoritesInPool: 1 })
})

it('reports missing evidence and rejects ambiguous or invalid input', () => {
  expect(evaluateChronological([], [], [])).toMatchObject({
    sparse: true,
    folds: 0,
    meanCandidates: null,
    favoriteCoverage: null,
    metadata: { top20: { recall: null, ndcg: null } },
  })
  expect(() => evaluateChronological([rating(1), rating(1)], [], [])).toThrow(/deduplicated/)
  expect(() => evaluateChronological([rating(1, 10, '2024-02-30')], [], [])).toThrow(/calendar date/)
  expect(() => evaluateChronological([rating(1, 0)], [], [])).toThrow(/rating from/)
})
