import { expect, it } from 'vitest'
import { ROW_SIZE } from '../src/engine'
import {
  captionMatcher,
  connection,
  directorReason,
  exploreReason,
  genreStretch,
  hasConnection,
  reasonKind,
  shared,
  signalReason,
  withWatchDetail,
} from '../src/engine/captions'
import { explanationOptions, validateExplanation } from '../src/server/explanations'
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
  expect(matcher.reason(film.id, new Map())).toContain('Lee also directed “Film 3”.')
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
  for (let i = 0; i < 5; i++)
    expect(matcher.reason(film.id, uses)).toContain('This film and “Film 5” are both comedies.')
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

it('uses shared evidence for roles and settings and preserves real names and multilingual titles', () => {
  const tags = { 'keyword:police': 1, 'keyword:san francisco, california': 1 }
  const proof = shared(tags, tags, 'Zodiac')
  expect(proof).toBe(
    'Like “Zodiac”, this film features the police and has ties to San Francisco, California.',
  )
  expect(shared(tags, { 'keyword:police': 1 }, 'Zodiac')).not.toContain('San Francisco')
  expect(connection(['keyword:journalist'], 'വാർത്ത')).toBe('Like “വാർത്ത”, this film features a journalist.')
  expect(connection(['keyword:fbi agent'], 'Witness')).toContain('an FBI agent')
  expect(connection(['keyword:an astronaut'], 'Example')).toContain('features an astronaut.')
  expect(connection(['keyword:astronaut'], 'Orbit')).toContain('an astronaut')
  expect(connection(['director:david fincher'], 'Se7en')).toBe(
    'David Fincher directed both this film and “Se7en”.',
  )
  const initials = connection(['director:J. J. Abrams'], 'Star Trek', 1)
  expect(explanationOptions(initials)[1]).toBe('J. J. Abrams directed both this film and “Star Trek”.')
  expect(connection(['cast:Frances McDormand'], 'Fargo')).toContain('Frances McDormand')
  expect(genreStretch('Action')).toBe('Try an action film for a change.')
  expect(genreStretch('Romance')).toBe('Try a romance for a change.')
  expect(connection(['keyword:revenge'], 'Oldboy')).toContain('explores revenge')
  expect(connection(['genre:Thriller', 'genre:Crime'], 'Heat')).toContain('crime thrillers')
})

it('never inserts unknown raw tags and never decides eligibility from the wording', () => {
  const unknown = 'keyword:meta_tag / <raw> 123'
  const q = { [unknown]: 1, 'language:en': 1, 'country:US': 1 }
  expect(hasConnection(q, q)).toBe(true)
  expect(shared(q, q, 'Film')).toBe('This film shares a theme with “Film”.')
  expect(hasConnection(q, { 'language:en': 1, 'country:US': 1 })).toBe(false)
  expect(shared(q, { 'language:en': 1, 'country:US': 1 }, 'Film')).toBe('')
  expect(connection([unknown, 'genre:Mystery'], 'Film')).toContain('Both are mysteries.')
  expect(connection([unknown, 'cast:Kim'], 'Film')).toContain('Kim appears')
  expect(signalReason(unknown, false)).not.toContain('meta_tag')
  expect(withWatchDetail('Original.', unknown)).toBe('Original.')
})

it('keeps evidence, watch context and Insights categories stable across alternate wording', () => {
  const title = 'A director appears in court'
  for (const [traits, kind] of [
    [['director:Jane'], 'director'],
    [['cast:Lee'], 'cast'],
    [['keyword:journalist', 'keyword:san francisco, california'], 'topic'],
    [['keyword:revenge'], 'topic'],
    [['keyword:tokyo, japan'], 'topic'],
    [['genre:Comedy', 'genre:Drama'], 'genre'],
  ] as const) {
    for (const id of [1, 2]) {
      const reason = connection([...traits], title, id)
      const proof = exploreReason(withWatchDetail(reason, 'director:Fincher'), genreStretch('Comedy'))
      expect(reasonKind(proof)).toBe(kind)
      const options = explanationOptions(proof)
      expect(options).toHaveLength(2)
      expect(options[0]).not.toBe(options[1])
      for (const option of options) {
        expect(reasonKind(option)).toBe(kind)
        expect(option).toContain(title)
        expect(option).toContain('Fincher also directed one of your recent watches.')
        expect(option).toContain(genreStretch('Comedy'))
        if (traits.length === 2 && kind === 'topic') expect(option).toContain('San Francisco, California')
      }
      expect(validateExplanation(options[1].replace('Fincher', 'Invented'), options)).toBeNull()
    }
  }
  expect(reasonKind(directorReason('Lee', 1))).toBe('director')
  expect(reasonKind(signalReason('cast:Lee', true))).toBe('history')
  expect(reasonKind('Discovery pick while you build your rating history.')).toBe('discovery')
  expect(reasonKind('Exploratory pick outside your strongest matches.')).toBe('exploration')
  expect(reasonKind('The same director as “Film”, Lee, returns here.')).toBe('director')
  expect(reasonKind('A small positive match across your ratings.')).toBe('other')
})
