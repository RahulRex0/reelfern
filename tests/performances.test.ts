import { afterEach, expect, it, vi } from 'vitest'
import { emptyAggregate, rank, update } from '../src/engine'
import { fixtureMovie } from '../src/engine/fixtures'
import { isPerformanceRecording } from '../src/engine/performances'
import { details } from '../src/providers/tmdb'
import { defaults, type Movie, type Preferences } from '../src/shared/types'

afterEach(() => vi.unstubAllGlobals())

function movie(n: number, patch: Partial<Movie> = {}): Movie {
  return {
    ...fixtureMovie(n),
    release: '1990-05-04',
    directors: ['David Fincher'],
    genres: ['Music'],
    keywords: [],
    language: 'en',
    ...patch,
  }
}

it('blocks recordings before discovery, director matching and fallback in every recommendation row', () => {
  const concert = movie(3, {
    name: 'Rick Springfield: The Beat of the Live Drum',
    release: '1985-01-01',
    genres: ['Music', 'Documentary'],
    overview: 'This concert event features a rock singer performing live.',
  })
  const musicVideo = movie(4, { keywords: ['music video'] })
  const live = movie(5, { name: 'Summer Nights: Live at the Garden' })
  const feature = movie(6, { genres: ['Music', 'Drama'], keywords: ['concert'] })
  const unrelated = movie(7, {
    keywords: ['concert'],
    directors: [],
    cast: [],
    countries: [],
    language: 'fr',
    runtime: 0,
    release: '1985-01-01',
  })
  const candidates = [concert, musicVideo, live, feature, unrelated]
  const settings: Preferences = {
    ...defaults,
    regions: ['lang-en'],
    rows: [...defaults.rows, 'directors', 'language'],
  }
  const profile = emptyAggregate()
  const now = Date.UTC(2026, 11, 15)
  const discovery = rank(profile, candidates, [], settings, now)
  expect(discovery.rows['for-you'].map((m) => m.id)).toEqual([feature.id])
  const ratings = [1, 2].map((n) => ({ movie: movie(n, { genres: ['Thriller'] }), score: 9 }))
  for (const r of ratings) update(profile, r.movie, r.score)
  const { rows } = rank(profile, candidates, ratings, settings, now)
  for (const row of ['for-you', 'language', 'directors'] as const) {
    expect(rows[row].map((m) => m.id)).toEqual([feature.id])
  }
  expect(
    Object.values(rows)
      .flat()
      .every((m) => m.id === feature.id),
  ).toBe(true)
})

it('uses format clues without blanket exclusions for musicals, biopics or documentaries', () => {
  for (const patch of [
    { keywords: ['Concert'] },
    { keywords: ['live performance'] },
    { keywords: ['music video collection'] },
    { keywords: ['CONCERT FILM'], genres: ['Documentary'] },
    { keywords: ['filmed play'], genres: ['Drama', 'Music'] },
    { name: 'National Theatre Live: Hamlet', genres: ['Drama'] },
    { genres: ['Comedy'], overview: 'A stand-up comedy special recorded in London.' },
    { overview: 'Recorded live at a stadium in Seoul.' },
    { overview: 'The official music video for a hit single.' },
    { genres: ['Horror', 'Music'], runtime: 6, keywords: ['music video'] },
  ]) {
    expect(isPerformanceRecording(movie(1, patch)), JSON.stringify(patch)).toBe(true)
  }
  for (const patch of [
    { name: 'Music without format clues' },
    { name: 'Whiplash', genres: ['Drama', 'Music'], keywords: ['jazz', 'live performance', 'concert'] },
    { name: 'A Star Is Born', genres: ['Music', 'Romance'], keywords: ['live concert', 'musical'] },
    { name: 'They Live', genres: ['Science Fiction'] },
    { genres: ['Music', 'Thriller'], overview: 'A live performance turns into a murder investigation.' },
    { name: 'Behind the Scenes', genres: ['Documentary'], keywords: ['concert', 'musician'] },
    {
      genres: ['Music', 'Comedy'],
      keywords: ['music video'],
      overview: 'A music video director leaves home.',
    },
    { overview: 'Two friends reunite after a live concert and decide to record their own music video.' },
  ]) {
    expect(isPerformanceRecording(movie(1, patch)), JSON.stringify(patch)).toBe(false)
  }
})

it('keeps explicit lookups available and preserves video or late tag evidence across the movie cache', async () => {
  const tags = Array.from({ length: 12 }, (_, n) => ({ name: `topic ${n}` }))
  const base = { id: 17, imdb_id: 'tt0000017', title: 'A song', genres: [{ name: 'Music' }] }
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ...base, video: true }))
    .mockResolvedValueOnce(
      Response.json({ ...base, keywords: { keywords: [...tags, { name: 'concert film' }] } }),
    )
  vi.stubGlobal('fetch', fetcher)
  for (let i = 0; i < 2; i++) {
    const result = await details({ TMDB_READ_TOKEN: 'mock' } as Env, 17)
    expect(result?.id).toBe(base.imdb_id)
    expect(result?.keywords).toHaveLength(i === 0 ? 0 : 12)
    expect(isPerformanceRecording(JSON.parse(JSON.stringify(result)))).toBe(true)
  }
  expect(fetcher).toHaveBeenCalledTimes(2)
})
