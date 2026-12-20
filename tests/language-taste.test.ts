import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { sql } from '../src/server/common'
import { languageTaste } from '../src/server/language-taste'

type Rating = {
  tmdb: number
  language: string
  score: number
  genres: string[]
  date?: string
  collection?: string
  hidden?: boolean
  currentScore?: number
}

async function seed(profile: string, ratings: Rating[]) {
  const data = JSON.stringify(
    ratings.map((rating, i) => ({ ...rating, id: `tt${String(i + 1).padStart(7, '0')}` })),
  )
  await env.DB.batch([
    sql(
      env,
      'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
      profile,
      profile,
      '{}',
    ),
    sql(
      env,
      `INSERT INTO items(profile,id,manual,manual_date,hidden)
       SELECT ?,value->>'id',coalesce(value->>'currentScore',value->>'score'),
         coalesce(value->>'date','2025-01-01'),coalesce(value->>'hidden',0) FROM json_each(?)`,
      profile,
      data,
    ),
    sql(
      env,
      `INSERT INTO contributions(profile,id,score,movie)
       SELECT ?,value->>'id',value->>'score',value FROM json_each(?)`,
      profile,
      data,
    ),
  ])
}

it('uses only current visible favourites in the requested language and profile', async () => {
  await seed('one', [
    { tmdb: 1, language: 'ta', score: 7, genres: ['Drama'] },
    { tmdb: 2, language: 'ta', score: 8, genres: ['Mystery'] },
    { tmdb: 3, language: 'it', score: 6, genres: ['Comedy'] },
    { tmdb: 4, language: 'ta', score: 10, genres: ['Horror'], hidden: true },
    { tmdb: 5, language: 'ta', score: 10, genres: ['Crime'], currentScore: 2 },
    { tmdb: 6, language: 'ko', score: 10, genres: ['War'] },
  ])
  await seed('two', [{ tmdb: 7, language: 'ta', score: 10, genres: ['Fantasy'] }])
  expect(await languageTaste(env, 'one', 'ta')).toEqual({ genres: [9648, 18], seeds: [2, 1] })
  expect(await languageTaste(env, 'one', 'ko')).toEqual({ genres: [10752], seeds: [6] })
  expect(await languageTaste(env, 'one', 'it')).toEqual({ genres: [], seeds: [] })
  expect(await languageTaste(env, 'two', 'ta')).toEqual({ genres: [14], seeds: [7] })
  expect(await languageTaste(env, 'two', 'ko')).toEqual({ genres: [], seeds: [] })
})

it('counts favourites beyond the 64-film sample and diversifies seeds on a score tie', async () => {
  await seed('many', [
    ...Array.from({ length: 64 }, (_, i) => ({
      tmdb: i + 1,
      language: 'de',
      score: 10,
      genres: ['Science Fiction'],
      collection: 'Series',
      date: i >= 62 ? '2025-06-01' : '2025-05-01',
    })),
    { tmdb: 65, language: 'de', score: 10, genres: ['Drama'], date: '2025-03-01' },
    ...Array.from({ length: 5 }, (_, i) => ({
      tmdb: i + 66,
      language: 'de',
      score: 7,
      genres: ['Adventure'],
    })),
  ])
  // Five 7s for Adventure outweigh a single 10 for Drama.
  expect(await languageTaste(env, 'many', 'de')).toEqual({ genres: [878, 12], seeds: [63, 65] })
})

it('ignores invalid IDs and unknown genres, deduplicates seeds and returns empty arrays without history', async () => {
  await seed('empty', [])
  expect(await languageTaste(env, 'empty', 'ml')).toEqual({ genres: [], seeds: [] })
  await seed('sparse', [
    { tmdb: 0, language: 'es', score: 10, genres: ['Drama'] },
    { tmdb: 8, language: 'es', score: 9, genres: ['Other'] },
    { tmdb: 8, language: 'es', score: 9, genres: [] },
    { tmdb: 9, language: 'fr', score: 9, genres: [] },
  ])
  expect(await languageTaste(env, 'sparse', 'es')).toEqual({ genres: [], seeds: [8] })
  expect(await languageTaste(env, 'sparse', 'fr')).toEqual({ genres: [], seeds: [9] })
})
