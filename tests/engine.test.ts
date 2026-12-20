import { describe, expect, it } from 'vitest'
import {
  affinity,
  baseline,
  dot,
  emptyAggregate,
  features,
  isWatchableRelease,
  rank,
  scoreBatch,
  selectRows,
  update,
  type Rated,
  type Vector,
} from '../src/engine'
import { fixtureMovie } from '../src/engine/fixtures'
import { defaults, ROWS, type Movie, type Preferences } from '../src/shared/types'

const now = Date.UTC(2026, 11, 14)
const movies = (n: number, start = 1) => Array.from({ length: n }, (_, i) => fixtureMovie(start + i))
const candidates = movies(80, 2001)
const scores = [...Array(56).fill(10), 9, 7, 2, 1, 1, 1]
const sample: Rated[] = movies(62).map((movie, i) => ({ movie, score: scores[i] }))
const missing: Movie = {
  ...fixtureMovie(1200),
  genres: [],
  keywords: [],
  directors: [],
  cast: [],
  countries: [],
  release: '',
  runtime: 0,
  language: '',
}
function aggregate(history: Rated[]) {
  const result = emptyAggregate()
  for (const { movie, score } of history) update(result, movie, score)
  return result
}

// Deliberately independent of the optimized baseline, dot, and affinity functions.
function reference(q: Vector, history: Rated[]): number {
  const sum = history.reduce((t, r) => t + r.score, 0)
  const b = Math.max(4.5, Math.min(6.5, (sum + 110) / (history.length + 20)))
  let numerator = 0
  let denominator = 2
  for (const { movie, score } of history) {
    const x = features(movie)
    let s = 0
    for (const key of Object.keys(q)) s += q[key] * (x[key] || 0)
    numerator += (s * (score - b)) / 5.5
    denominator += s
  }
  return numerator / denominator
}

describe('Versioned sparse profile', () => {
  it('normalizes nonnegative distinct features and treats missing information as no evidence', () => {
    const m = fixtureMovie(1)
    const x = features(m)
    expect(Object.values(x).every((v) => v >= 0)).toBe(true)
    expect(dot(x, x)).toBeCloseTo(1, 12)
    expect(x[`director:${m.directors[0]}`]).toBeGreaterThan(x[`genre:${m.genres[0]}`])
    expect(x[`keyword:${m.keywords[0]}`]).toBeGreaterThan(x[`genre:${m.genres[0]}`])
    expect(features({ ...m, genres: [...m.genres, ...m.genres] })).toEqual(x)
    expect(features(missing)).toEqual({})
    const a = aggregate(sample)
    expect(affinity(a, features(missing))).toBe(0)
    expect(() => affinity({ ...a, version: -1 }, x)).toThrow(/Rebuild/)
    for (const bad of [0, 11, 7.5, NaN]) expect(() => update(a, m, bad)).toThrow()
  })

  it('keeps a 9 positive despite a 9.37 average and a 1 negative', () => {
    const a = aggregate(sample)
    expect(a.n).toBe(62)
    expect(a.sum / a.n).toBeCloseTo(9.37, 2)
    expect(baseline(a)).toBe(6.5)
    const q = features(sample[56].movie)
    const low = features(sample[61].movie)
    expect((dot(q, q) * (9 - baseline(a))) / 5.5).toBeGreaterThan(0)
    expect((dot(low, low) * (1 - baseline(a))) / 5.5).toBeLessThan(0)
  })

  it('produces ten strictly increasing values under incremental edits and JSON persistence', () => {
    let a = aggregate(sample.slice(0, 20))
    const movie = fixtureMovie(901)
    const q = features(fixtureMovie(2001))
    expect(dot(q, features(movie))).toBeGreaterThan(0)
    let previous = -Infinity
    for (let score = 1; score <= 10; score++) {
      if (score > 1) update(a, movie, score - 1, -1)
      update(a, movie, score)
      a = JSON.parse(JSON.stringify(a))
      const value = affinity(a, q)
      expect(a.n).toBe(21)
      expect(value).toBeGreaterThan(previous)
      previous = value
    }
    update(a, movie, 10, -1)
    expect(a.n).toBe(20)
    expect(a.histogram[10]).toBe(20)
  })

  it('agrees with the direct scorer after random histories, uniform ratings, edits, and deletions', () => {
    let seed = 4375
    function random(n: number) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      return Math.floor((seed / 2 ** 32) * n)
    }
    let maxError = 0
    for (const constant of [undefined, 1, 5, 10]) {
      const history = movies(240).map((movie, i) => ({
        movie:
          i % 13 === 0
            ? { ...missing, id: movie.id, tmdb: movie.tmdb }
            : { ...movie, cast: random(3) === 0 ? [] : movie.cast, keywords: [`random-${random(30)}`] },
        score: constant ?? 1 + random(10),
      }))
      const a = aggregate(history)
      for (let step = 0; step < 20; step++) {
        const q = features(step ? candidates[random(candidates.length)] : missing)
        maxError = Math.max(maxError, Math.abs(affinity(a, q) - reference(q, history)))
        const index = random(history.length)
        const old = history[index]
        update(a, old.movie, old.score, -1)
        if (step % 2) {
          old.score = 1 + random(10)
          update(a, old.movie, old.score)
        } else history.splice(index, 1)
      }
    }
    expect(maxError).toBeLessThan(1e-9)
  })

  it('scores 988 of 1,000 movies, excludes all IDs and responds to an edit beyond the first 200', () => {
    const all = movies(1000)
    const history = all.slice(0, 988).map((movie, i) => ({ movie, score: 1 + (i % 10) }))
    const a = aggregate(history)
    const blocked = new Set(all.map((m) => m.id))
    expect(a.n).toBe(988)
    expect(blocked.size - a.n).toBe(12)
    const result = rank(a, [...all, ...candidates], history.slice(0, 12), defaults, now, blocked)
    const recommendations = Object.values(result.rows).flat()
    expect(recommendations.length).toBeGreaterThan(0)
    expect(recommendations.some((m) => blocked.has(m.id))).toBe(false)
    const old = history[900]
    const q = features(candidates[0])
    expect(dot(q, features(old.movie))).toBeGreaterThan(0)
    const before = affinity(a, q)
    update(a, old.movie, old.score, -1)
    update(a, old.movie, 10)
    expect(affinity(a, q)).toBeGreaterThan(before)
  })
})

describe('Saved catalog selection', () => {
  const a = aggregate(sample)
  const examples = sample.slice(0, 12)
  const settings: Preferences = { ...defaults, regions: ['lang-ml'], rows: [...defaults.rows, 'language'] }
  const result = rank(a, candidates, examples, settings, now)
  it('does not reward an absence of votes over well-reviewed Hidden Gems with the same personal fit', () => {
    const pool = [0, 1, 50, 120, 150, 160, 180].map((votes, i) => ({
      ...candidates[0],
      id: candidates[i].id,
      tmdb: candidates[i].tmdb,
      votes,
      voteAverage: votes === 0 ? 0 : 8,
    }))
    const batch = scoreBatch(a, pool, examples)
    const gems = selectRows(batch, { ...defaults, rows: ['hidden-gems'] }, now).rows['hidden-gems']
    expect(gems.map((movie) => movie.votes)).toEqual([50, 1, 0])
  })

  it('builds seven eligible rows with real, specific explanations', () => {
    expect(result.mode).toBe('personalized')
    expect(Object.keys(result.rows)).toEqual(Object.keys(ROWS))
    expect(Object.values(result.rows).every((row) => row.length === 24)).toBe(true)
    expect(result.rows.language.every((movie) => movie.language === 'ml')).toBe(true)
    expect(result.rows['new-releases'].every((movie) => movie.release >= '2025-12-14')).toBe(true)
    const votes = candidates.map((m) => m.votes).sort((x, y) => x - y)
    expect(result.rows['hidden-gems'].every((movie) => movie.votes < votes[40])).toBe(true)
    for (const item of result.rows.because) {
      expect(item.reason).toContain(examples[0].movie.name)
      const q = features(item)
      const x = features(examples[0].movie)
      expect(Object.keys(q).some((key) => x[key] && item.reason.toLowerCase().includes(key.split(':')[1].toLowerCase()))).toBe(true)
    }
    expect(
      result.rows.directors.every((movie) =>
        movie.directors.some((d) => a.favoriteDirectors[`director:${d}`] >= 2),
      ),
    ).toBe(true)
    expect(result.rows.explore.every((movie) => movie.affinity > 0)).toBe(true)
  })

  it('gives deterministic ties and identical batch results, with diversity and language controls', () => {
    const first = scoreBatch(a, candidates.slice(0, 45), examples)
    first.items.push(...scoreBatch(a, candidates.slice(45), examples).items)
    expect(selectRows(first, settings, now)).toEqual(result)
    expect(rank(a, [...candidates].reverse(), examples, settings, now)).toEqual(result)
    const adventurous = rank(a, candidates, examples, { ...settings, regions: ['lang-fr'], exploration: 100 }, now)
    expect(adventurous.rows.language[0].language).toBe('fr')
    expect(adventurous.rows['for-you']).not.toEqual(result.rows['for-you'])
    expect(new Set(result.rows['for-you'].slice(0, 6).map((m) => m.directors[0])).size).toBeGreaterThan(1)
  })

  it('rejects missing IDs, duplicate providers, rated, watched, hidden, and unreleased movies', () => {
    const candidatesWithIssues = [
      ...candidates.slice(0, 4),
      { ...candidates[4], tmdb: candidates[0].tmdb },
      { ...candidates[5], id: candidates[0].id },
      { ...candidates[6], tmdb: 0 },
      { ...candidates[7], id: 'foo' },
      { ...candidates[8], release: '2030-01-01' },
      { ...candidates[9], poster: '' },
      examples[0].movie,
    ]
    const blocked = new Set(candidates.slice(1, 4).map((m) => m.id))
    const rows = rank(a, candidatesWithIssues, examples, defaults, now, blocked).rows
    expect(rows['for-you'].map((m) => m.id)).toEqual([candidates[0].id])
    expect(
      Object.values(rows)
        .flat()
        .every((m) => m.id === candidates[0].id),
    ).toBe(true)
  })

  it('handles discovery, unrelated titles, and an all-low history honestly', () => {
    const empty = rank(emptyAggregate(), candidates, [], defaults, now)
    expect(empty.mode).toBe('discovery')
    expect(empty.rows['for-you'][0].reason).toContain('Discovery')
    expect(empty.rows.because).toHaveLength(0)
    const low = [{ movie: fixtureMovie(1), score: 1 }]
    const avoided = rank(aggregate(low), candidates, low, defaults, now)
    expect(avoided.mode).toBe('exploration')
    expect(avoided.rows['for-you'][0].reason).toContain('Exploratory')
    expect(avoided.rows['for-you'].some((m) => m.id === candidates[0].id)).toBe(false)
    expect(avoided.rows.directors).toHaveLength(0)
  })

  it('reverses the best match for opposing preferences', () => {
    const profiles = [
      [10, 1],
      [1, 10],
    ].map((scores) => scores.map((score, i) => ({ movie: fixtureMovie(i + 1), score })))
    const first = profiles.map(
      (profile) =>
        rank(aggregate(profile), candidates.slice(0, 2), profile, defaults, now).rows['for-you'][0],
    )
    expect(first.map((x) => x.id)).toEqual(candidates.slice(0, 2).map((x) => x.id))
  })

  it('excludes unreleased, premiere-only, and recent theatrical-only films while allowing confirmed Digital and older releases', () => {
    const todayNow = Date.UTC(2026, 11, 15)
    const base = candidates[0]
    // Theatrical/preview opening today with no Digital release (like Dune: Part Three on Dec 15, 2026).
    const dunePart3: Movie = {
      ...base,
      id: 'tt31378509',
      tmdb: 1170608,
      name: 'Dune: Part Three',
      release: '2026-12-15',
      status: 'Released',
      homeRelease: '',
      theatricalRelease: '2026-12-15',
    }
    // Non-released TMDB status (even if release date is in the past).
    const postProd: Movie = {
      ...base,
      id: 'tt31378510',
      tmdb: 1170609,
      release: '2026-01-10',
      status: 'Post Production',
    }
    // Festival premiere only from 2 weeks ago.
    const festivalOnly: Movie = {
      ...base,
      id: 'tt31378511',
      tmdb: 1170610,
      release: '2026-12-01',
      status: 'Released',
      homeRelease: '',
      premiereOnly: true,
    }
    // Legacy cached movie from today lacking homeRelease field.
    const legacyToday: Movie = {
      ...base,
      id: 'tt31378512',
      tmdb: 1170611,
      release: '2026-12-15',
    }
    // Future scheduled Digital date.
    const futureDigital: Movie = {
      ...base,
      id: 'tt31378513',
      tmdb: 1170612,
      release: '2026-11-20',
      status: 'Released',
      homeRelease: '2027-01-15',
    }
    // Same-day streaming/Digital release -> watchable immediately.
    const sameDayDigital: Movie = {
      ...base,
      id: 'tt31378514',
      tmdb: 1170613,
      release: '2026-12-15',
      status: 'Released',
      homeRelease: '2026-12-15',
    }
    // Older regional film (>45 days) with no Digital tag on TMDB -> watchable.
    const olderRegional: Movie = {
      ...base,
      id: 'tt31378515',
      tmdb: 1170614,
      release: '2026-09-01',
      status: 'Released',
      homeRelease: '',
      theatricalRelease: '2026-09-01',
    }

    expect(isWatchableRelease(dunePart3, todayNow)).toBe(false)
    expect(isWatchableRelease(postProd, todayNow)).toBe(false)
    expect(isWatchableRelease(festivalOnly, todayNow)).toBe(false)
    expect(isWatchableRelease(legacyToday, todayNow)).toBe(false)
    expect(isWatchableRelease(futureDigital, todayNow)).toBe(false)
    expect(isWatchableRelease(sameDayDigital, todayNow)).toBe(true)
    expect(isWatchableRelease(olderRegional, todayNow)).toBe(true)

    const ranked = rank(
      a,
      [dunePart3, postProd, festivalOnly, legacyToday, futureDigital, sameDayDigital, olderRegional],
      examples,
      defaults,
      todayNow,
    )
    expect(ranked.rows['for-you'].map((m) => m.id).toSorted()).toEqual(
      [sameDayDigital.id, olderRegional.id].toSorted(),
    )
  })
})
