import { expect, it } from 'vitest'
import { ROW_SIZE } from '../src/engine'
import { captionMatcher } from '../src/engine/captions'
import { fixtureMovie } from '../src/engine/fixtures'
import { languageCodes, type Movie } from '../src/shared/types'

function movie(n: number, language: string, details: Partial<Movie> = {}): Movie {
  return {
    ...fixtureMovie(n),
    language,
    name: `Film ${n}`,
    release: '2021-02-15',
    countries: [],
    directors: [],
    genres: ['Comedy'],
    keywords: [],
    cast: [],
    runtime: 90,
    ...details,
  }
}

it('uses the original language of each film in mixed rows across every supported language', () => {
  for (const language of languageCodes) {
    const other = language === 'ja' ? 'fr' : 'ja'
    const first = movie(1, language)
    const second = movie(2, other)
    const matcher = captionMatcher([first, second], ROW_SIZE)
    matcher.consider(movie(3, other), 10, '2026-01-01')
    matcher.consider(movie(4, language), 10, '2025-01-01')
    const uses = new Map()
    expect(matcher.reason(first.id, uses)).toContain('“Film 4”')
    expect(matcher.reason(second.id, uses)).toContain('“Film 3”')
  }
})

it('keeps a clearly stronger cross-language match over a local genre match', () => {
  const film = movie(1, 'ko', { genres: ['Comedy', 'Drama'], directors: ['Lee'] })
  const matcher = captionMatcher([film], ROW_SIZE)
  matcher.consider(movie(2, 'ko', { genres: film.genres }), 10, '2026-01-01')
  matcher.consider(movie(3, 'fr', { directors: ['Lee'] }), 7, '2010-01-01')
  expect(matcher.reason(film.id, new Map())).toContain('The same director as “Film 3”, Lee')
})

it('prefers recent ties and spreads comparable matches within each row, independent of input order', () => {
  const films = [movie(1, 'ta'), movie(2, 'ta'), movie(3, 'ta')]
  for (const ids of [
    [4, 5, 6],
    [6, 5, 4],
  ]) {
    const matcher = captionMatcher(films, ROW_SIZE)
    for (const id of ids) matcher.consider(movie(id, 'ta'), 10, id === 6 ? '2026-01-01' : '2025-01-01')
    const uses = new Map()
    const names = films.map((film) => matcher.reason(film.id, uses)?.match(/“([^”]+)”/)?.[1])
    expect(names).toEqual(['Film 6', 'Film 4', 'Film 5'])
    expect(matcher.reason(films[1].id, new Map())).toContain('“Film 6”')
  }
})

it('keeps the only good match and never invents a link from language, date or generic tags', () => {
  const film = movie(1, 'ar', { keywords: ['sequel'] })
  const matcher = captionMatcher([film], ROW_SIZE)
  matcher.consider(film, 10, '')
  matcher.consider(movie(2, 'ar', { tmdb: film.tmdb }), 10, '')
  matcher.consider(movie(3, 'ar', { keywords: ['sequel'], genres: [] }), 10, '')
  matcher.consider(movie(4, 'ar'), 6, '')
  const uses = new Map()
  expect(matcher.reason(film.id, uses)).toBeUndefined()
  matcher.consider(movie(5, 'ar'), 7, '')
  for (let i = 0; i < 5; i++) expect(matcher.reason(film.id, uses)).toContain('A looser match for “Film 5”')
})

it('preserves a close local link even in a larger cross-language pool, then varies the next card', () => {
  const topic = { directors: ['Lo'], keywords: ['music lesson'] }
  const picks = [movie(1, 'zh', topic), movie(2, 'zh', topic)]
  const matcher = captionMatcher(picks, ROW_SIZE)
  for (let i = 0; i < 100; i++) matcher.consider(movie(100 + i, 'en', topic), 10, '2026-01-01')
  matcher.consider(movie(3, 'zh', topic), 9, '2025-01-01')
  const uses = new Map<number, number>()
  expect(matcher.reason(picks[0].id, uses)).toContain('“Film 3”')
  expect(matcher.reason(picks[1].id, uses)).toContain('“Film 100”')
})
