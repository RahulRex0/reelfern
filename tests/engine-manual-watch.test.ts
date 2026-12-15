import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { emptyAggregate, scoreBatch, selectRows } from '../src/engine'
import { fixtureMovie } from '../src/engine/fixtures'
import { score } from '../src/server/aggregate'
import { day, sql } from '../src/server/common'
import { edit } from '../src/server/library'
import { defaults } from '../src/shared/types'

const now = Date.UTC(2026, 11, 14)
const anchor = { ...fixtureMovie(1), watchedAt: now }
const strong = { ...fixtureMovie(2001), popularity: 1 }
const weaker = { ...fixtureMovie(2006), popularity: 1000 }
const unrelated = { ...fixtureMovie(2002), popularity: 2000 }

it('uses a dated manual watch for Because You Watched without treating it as a rating or synced history', async () => {
  const profile = 'manual-only'
  const movies = [fixtureMovie(1), strong, weaker, unrelated]
  await env.DB.batch([
    sql(
      env,
      'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
      profile,
      profile,
      JSON.stringify(defaults),
    ),
    ...movies.map((movie) =>
      sql(env, 'INSERT INTO movies VALUES(?,?,?,?)', movie.id, movie.tmdb, JSON.stringify(movie), now + day),
    ),
  ])
  const read = async () => {
    const batch = await score(
      env,
      profile,
      movies.map((m) => m.tmdb),
      undefined,
      true,
    )
    return selectRows(batch, defaults, now)
  }

  await edit(env, profile, { id: anchor.id, watched: true })
  const { mode, favorite, rows } = await read()
  expect(mode).toBe('discovery')
  expect(rows['for-you'].every((movie) => movie.affinity === 0)).toBe(true)
  expect(rows['for-you'][0].id).toBe(unrelated.id)
  expect(favorite).toBe(anchor.name)
  expect(rows.because.map((movie) => movie.id)).toEqual([strong.id, weaker.id])
  expect(rows.because.every((movie) => movie.reason.includes(anchor.name))).toBe(true)

  await edit(env, profile, { id: anchor.id, hidden: true })
  expect((await read()).rows.because).toEqual([])
  await edit(env, profile, { id: anchor.id, hidden: false, score: 2 })
  expect((await read()).rows.because).toEqual([])
})

it('excludes recent seeds and aliases of those seeds from every row even without D1 prefiltering', () => {
  const alias = { ...anchor, id: 'tt9999999' }
  const batch = scoreBatch(emptyAggregate(), [anchor, alias, strong], [], undefined, [], [anchor], now)
  expect(batch.items.map(({ movie }) => movie.id)).toEqual([strong.id])
})
