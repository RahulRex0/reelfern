import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { fixtureMovie } from '../src/engine/fixtures'
import { interestScorer, representatives } from '../src/engine/interests'
import { features } from '../src/engine/scoring'
import { details, expandPool, pool } from '../src/providers/tmdb'
import { exemplars, seedMovies } from '../src/server/aggregate'
import { day, sql } from '../src/server/common'
import { defaults } from '../src/shared/types'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function film(n: number, theme: string, language = 'en') {
  return {
    ...fixtureMovie(n),
    directors: [],
    cast: [],
    language,
    genres: [],
    keywords: [theme],
    collection: undefined,
  }
}

it('finds secondary languages and themes even when the earliest IDs have the same score', () => {
  const samples = Array.from({ length: 34 }, (_, i) => ({ movie: film(i + 1, 'sea'), score: 10 }))
  for (const [index, lang] of ['ml', 'ta', 'fr', 'ja', 'tr', 'nl'].entries()) {
    samples.push({ movie: film(500 + index, `theme ${index}`, lang), score: 9 })
  }
  const varied = { movie: film(800, 'heist'), score: 10 }
  const input = [...samples, samples[0], { movie: film(600, 'avoid', 'de'), score: 1 }, varied]
  const result = representatives(input)
  expect(result).toHaveLength(12)
  expect(new Set(result.map((x) => x.movie.language)).size).toBe(7)
  expect(result).toContainEqual(varied)
  expect(new Set(result.map((x) => x.movie.id)).size).toBe(12)
  expect(result.every((x) => x.score >= 7)).toBe(true)
  expect(representatives([...input].reverse())).toEqual(result)
  expect(representatives(input, 4)).toEqual(result.slice(0, 4))
})

it('keeps a minority interest competitive without rewarding language, runtime or format alone', () => {
  const secondary = film(42, 'migration')
  const score = interestScorer([
    ...Array.from({ length: 10 }, (_, i) => ({ movie: film(i + 1, 'courtroom'), score: 10 })),
    { movie: secondary, score: 10 },
    { movie: film(43, 'sequel'), score: 10 },
    { movie: film(44, 'boats'), score: 2 },
  ])
  const fresh = film(501, 'migration', 'de')
  expect(score(fresh, features(fresh))).toBe(score(fresh))
  expect(score(fresh)).toBeGreaterThan(0.4)
  expect(score(fresh)).toBeLessThanOrEqual(1)
  expect(score(film(502, 'courtroom'))).toBeGreaterThan(0.4)
  expect(score(film(503, 'sequel'))).toBe(0)
  expect(score(film(504, 'boats'))).toBe(0)
  expect(interestScorer([])(fresh)).toBe(0)
  expect(interestScorer([{ movie: secondary, score: 7 }])(fresh)).toBeLessThan(score(fresh))
})

it('stratifies the D1 sample before the limit, excludes hidden examples and seeds with the latest eligible watch', async () => {
  const p = 'interest-sample'
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
    p,
    p,
    JSON.stringify(defaults),
  ).run()
  const movies = Array.from({ length: 100 }, (_, i) => film(i + 1, 'ocean'))
  const unique = film(700, 'boats', 'nl')
  const hidden = film(701, 'forest', 'fr')
  const watched = film(702, 'piano')
  movies.push(unique, hidden)
  await sql(
    env,
    `INSERT INTO contributions (profile,id,score,movie) SELECT ?, value->>'id',10,value FROM json_each(?)`,
    p,
    JSON.stringify(movies),
  ).run()
  await sql(env, `INSERT INTO items(profile,id,hidden) VALUES (?,?,1)`, p, hidden.id).run()
  for (const [i, movie] of [movies[0], watched, hidden].entries()) {
    await sql(
      env,
      'INSERT INTO movies(id,tmdb,data,expires) VALUES(?,?,?,?)',
      movie.id,
      movie.tmdb,
      JSON.stringify(movie),
      Date.now() + day,
    ).run()
    await sql(
      env,
      'INSERT INTO history_watches(profile,id,content_id,watched_at) VALUES(?,?,?,?)',
      p,
      movie.id,
      movie.id,
      100 + i,
    ).run()
  }
  const examples = await exemplars(env, p)
  expect(examples).toHaveLength(12)
  const replay = representatives(
    movies.filter((m) => m.id !== hidden.id).map((movie) => ({ movie, score: 10 })),
  )
  expect(examples.map((x) => x.movie.id)).toEqual(replay.map((x) => x.movie.id))
  expect(examples.some((x) => x.movie.id === unique.id)).toBe(true)
  expect(examples.some((x) => x.movie.id === hidden.id)).toBe(false)
  const ids = (await seedMovies(env, p)).map((m) => m.id)
  expect(ids[0]).toBe(watched.id)
  expect(ids).toContain(unique.id)
  expect(ids).not.toContain(hidden.id)
})

it('rotates a second recommendation seed within the same request ceiling and caches each day', async () => {
  let now = Date.UTC(2026, 11, 14)
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const requests: URL[] = []
  vi.stubGlobal('fetch', async (path: string) => {
    requests.push(new URL(path))
    return Response.json({ results: [{ id: 77 }] })
  })
  const live = { ...env, DB: env.DB, TMDB_READ_TOKEN: 'mock' }
  const a = fixtureMovie(1),
    b = fixtureMovie(2),
    c = fixtureMovie(3)
  const seeds = [a, a, b, c]
  const run = async () => {
    const first = await pool(live, 'ml', seeds)
    return expandPool(live, ['lang-ml'], seeds, first)
  }
  await run()
  await run()
  expect(requests).toHaveLength(9)
  now += day
  await run()
  expect(requests).toHaveLength(18)
  const related = requests.filter((u) => u.pathname.endsWith('/recommendations'))
  expect(related).toHaveLength(4)
  expect(related.every((u) => !u.searchParams.has('page'))).toBe(true)
  const ids = related.map((u) => Number(u.pathname.split('/')[3]))
  expect([ids[0], ids[2]]).toEqual([a.tmdb, a.tmdb])
  expect(new Set([ids[1], ids[3]])).toEqual(new Set([b.tmdb, c.tmdb]))
})

it('retains the public vote average alongside vote count for confidence-adjusted ranking', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({ id: 78, imdb_id: 'tt0000078', title: 'Test', vote_count: 41, vote_average: 8.7 }),
  )
  const movie = await details({ ...env, DB: env.DB, TMDB_READ_TOKEN: 'mock' }, 78)
  expect(movie).toMatchObject({ votes: 41, voteAverage: 8.7 })
})
