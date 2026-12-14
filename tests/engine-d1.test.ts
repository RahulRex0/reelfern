import { env } from 'cloudflare:workers'
import { beforeEach, expect, it } from 'vitest'
import { affinity, emptyAggregate, features, FEATURE_VERSION, update } from '../src/engine'
import { fixtureMovie } from '../src/engine/fixtures'
import { changes, resetAggregate, score } from '../src/server/aggregate'
import { excluded, sql, type Job } from '../src/server/common'
import { edit, ingest } from '../src/server/library'
import { defaults, type Movie, type Rating } from '../src/shared/types'

const profile = 'local-test'
const candidate = fixtureMovie(2001)
const testJob: Job = {
  id: 'job-fixture',
  profile,
  revision: 0,
  phase: 'score',
  cursor: '',
  candidates: '[]',
  owner: 'test',
  steps: 0,
  attempt: 0,
  lease: 0,
}

async function seedMovies(movies: Movie[]) {
  for (let offset = 0; offset < movies.length; offset += 40) {
    await sql(
      env,
      `INSERT OR REPLACE INTO movies(id,tmdb,data,expires)
       SELECT value->>'id', value->>'tmdb', value, ? FROM json_each(?)`,
      Date.now() + 86400000,
      JSON.stringify(movies.slice(offset, offset + 40)),
    ).run()
  }
}

async function upload(ratings: Rating[]) {
  const batch = crypto.randomUUID()
  const total = Math.ceil(ratings.length / 40)
  // Deliver the last chunk first to avoid relying on request order.
  for (let index = total - 1; index >= 0; index--) {
    const response = await ingest(env, profile, {
      batch,
      index,
      total,
      ratings: ratings.slice(index * 40, index * 40 + 40),
    })
    expect(response.dispatch).toBe(index === 0)
    expect(response.result.complete).toBe(index === 0)
  }
}

async function refresh() {
  const job = { ...testJob }
  for (let i = 0; i < 100; i++) {
    const delta = await changes(env, job)
    if (delta.writes.length) await env.DB.batch(delta.writes)
    if (!delta.more) return (await score(env, profile, [candidate.tmdb])).items[0]?.affinity
    job.cursor = delta.cursor
  }
  throw new Error('Aggregate cursor did not finish')
}

beforeEach(async () => {
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
    profile,
    'test-key',
    JSON.stringify(defaults),
  ).run()
  await seedMovies([candidate])
})

it('preserves all 62 scores and exact dates through out-of-order and repeat imports', async () => {
  const scores: number[] = [...Array(56).fill(10), 9, 7, 2, 1, 1, 1]
  const history = scores.map((score, i) => ({
    id: fixtureMovie(i + 1).id,
    score,
    kind: 'movie' as const,
    date: new Date(Date.UTC(2022, 0, i + 1)).toISOString().slice(0, 10),
  }))
  await seedMovies(history.map((_, i) => fixtureMovie(i + 1)))
  await upload(history)
  const first = await refresh()
  await upload([...history].reverse())
  expect(await refresh()).toBe(first)
  expect((await changes(env, testJob)).writes).toHaveLength(0)
  const persisted = await sql(
    env,
    'SELECT id,score,kind,date FROM library WHERE profile=? ORDER BY id',
    profile,
  ).all<Rating>()
  expect(persisted.results).toEqual(history)
  const mean = await sql(
    env,
    'SELECT avg(score) avg FROM contributions WHERE profile=?',
    profile,
  ).first<number>('avg')
  expect(mean).toBeCloseTo(9.37, 2)
  const featuresBefore = await sql(
    env,
    'SELECT count(*) n FROM vectors WHERE profile=?',
    profile,
  ).first<number>('n')
  expect(featuresBefore).toBeGreaterThan(0)
  await env.DB.batch(resetAggregate(env, profile))
  expect(
    await sql(env, 'SELECT feature_version FROM profiles WHERE id=?', profile).first('feature_version'),
  ).toBe(FEATURE_VERSION)
  expect(await refresh()).toBeCloseTo(first, 10)
})

it('persists all ten incremental values and reverses score, metadata and deletion deltas', async () => {
  const movie = fixtureMovie(1)
  // A second rating holds the profile in personalized mode at scores 1–5.
  const fixed = fixtureMovie(2)
  await seedMovies([movie, fixed])
  await edit(env, profile, { id: fixed.id, score: 8 })
  let previous = -Infinity
  for (let value = 1; value <= 10; value++) {
    await edit(env, profile, { id: movie.id, score: value })
    const saved = await refresh()
    expect(saved).toBeGreaterThan(previous)
    expect(await refresh()).toBe(saved)
    previous = saved
    expect(
      await sql(env, 'SELECT score FROM contributions WHERE profile=? AND id=?', profile, movie.id).first(
        'score',
      ),
    ).toBe(value)
  }
  const updated = { ...movie, directors: ['New Name'], cast: [], keywords: ['another story'] }
  await seedMovies([updated])
  const expected = emptyAggregate()
  update(expected, updated, 10)
  update(expected, fixed, 8)
  expect(await refresh()).toBeCloseTo(affinity(expected, features(candidate)), 10)
  await edit(env, profile, { id: fixed.id, score: null })
  await edit(env, profile, { id: movie.id, score: null, watched: true })
  expect(await refresh()).toBe(0)
  expect((await score(env, profile, [movie.tmdb])).items).toHaveLength(0)
  expect(await sql(env, 'SELECT count(*) n FROM vectors WHERE profile=?', profile).first('n')).toBe(0)
  await edit(env, profile, { id: movie.id, watched: false })
  expect((await score(env, profile, [movie.tmdb])).items).toHaveLength(1)
})

it('maintains D1 contributions for 988 films while all 1,000 IDs remain blocked', async () => {
  const movies = Array.from({ length: 1000 }, (_, i) => fixtureMovie(i + 1))
  const ratings = movies.map((movie, i) => ({
    id: movie.id,
    score: 1 + (i % 10),
    kind: 'movie' as const,
    date: new Date(Date.UTC(2018, 0, i + 1)).toISOString().slice(0, 10),
  }))
  await seedMovies(movies.slice(0, 988))
  await upload(ratings)
  const before = await refresh()
  const total = await sql(env, 'SELECT count(*) n FROM contributions WHERE profile=?', profile).first('n')
  expect(total).toBe(988)
  const pending = await sql(
    env,
    'SELECT count(*) n FROM library l LEFT JOIN movies m ON l.id=m.id WHERE l.profile=? AND m.data IS NULL',
    profile,
  ).first('n')
  expect(pending).toBe(12)
  const available = await sql(
    env,
    `SELECT value id FROM json_each(?) f WHERE ${excluded('f.value')}`,
    JSON.stringify([...movies.map((m) => m.id), candidate.id]),
    profile,
  ).all<{ id: string }>()
  expect(available.results).toEqual([{ id: candidate.id }])
  const expected = emptyAggregate()
  for (let i = 0; i < 988; i++) update(expected, movies[i], ratings[i].score)
  expect(before).toBeCloseTo(affinity(expected, features(candidate)), 10)
  // The first movie is the oldest by date, outside the 200 newest records.
  await edit(env, profile, { id: movies[0].id, score: 10 })
  expect(await refresh()).toBeGreaterThan(before)
  await edit(env, profile, { id: movies[0].id, score: null })
  expect(await refresh()).toBeCloseTo(before, 10)
})
