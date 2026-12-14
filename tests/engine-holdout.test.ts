import { expect, it } from 'vitest'
import { evaluate } from '../src/engine/evaluate'
import { fixtureMovie } from '../src/engine/fixtures'

const history = Array.from({ length: 200 }, (_, i) => ({
  movie: fixtureMovie(i + 1),
  score: [10, 9, 8, 5, 3, 1][i % 6],
  date: new Date(Date.UTC(2024, 0, i + 1)).toISOString().slice(0, 10),
}))

it('holds out the most recent 20% by date and compares identical eligible pools', () => {
  const result = evaluate([...history].reverse())
  expect(result).toMatchObject({
    train: 160,
    heldOut: 40,
    eligible: 40,
    cutoff: '2024-06-09',
    sparse: false,
    personal: { judged: 20, hits: 20, intrusions: 0 },
    popularity: { judged: 20, hits: 10, intrusions: 7 },
  })
  const expected = new Set(history.slice(160).map((item) => item.movie.id))
  for (const { top } of [result.personal, result.popularity]) {
    expect(new Set(top).size).toBe(20)
    expect(top.every((id) => expected.has(id))).toBe(true)
  }
  // Labels can change the evaluation only, never the recommendation order.
  const relabeled = evaluate(history.map((item, i) => (i < 160 ? item : { ...item, score: 11 - item.score })))
  expect(relabeled.personal.top).toEqual(result.personal.top)
  expect(relabeled.popularity.top).toEqual(result.popularity.top)
  expect(relabeled.personal.intrusions).toBe(20)
})

it('flags sparse evidence and removes unavailable, duplicate and training candidates', () => {
  const sparse = evaluate(history.slice(0, 62), [
    history[0].movie,
    history[61].movie,
    fixtureMovie(2001),
    { ...fixtureMovie(2002), release: '2021-01-01', id: 'invalid' },
  ])
  expect(sparse).toMatchObject({ sparse: true, train: 49, heldOut: 13, eligible: 13 })
  // All 13 remain eligible for evaluation. The ranker abstains on six
  // that only resemble negative training examples.
  expect(sparse.personal.top).toHaveLength(7)
  expect(sparse.personal.intrusions).toBe(0)
  expect(sparse.popularity.top).toHaveLength(13)
  expect(evaluate([]).sparse).toBe(true)
  expect(() => evaluate([...history, history[0]])).toThrow(/deduplicated/)
})
