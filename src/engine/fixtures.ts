import type { Movie, SearchResult } from '../shared/types'
import { ENGLISH_MIN_VOTES } from './votes'

// Invented titles and IDs for local, offline development only.
const themes = [
  ['Valley of Glass', 'Mira Linden', 'Drama', 'lost letters', 'Aster Vale'],
  ['A Moon in Transit', 'Ira Venn', 'Adventure', 'lunar voyage', 'Nell Breeze'],
  ['The Copper Tides', 'Sol Keene', 'Mystery', 'ghost ship', 'Yuri Moss'],
  ['City of Crows', 'Pia Arden', 'Comedy', 'mistaken twins', 'Max Dune'],
  ['Ice Orchard', 'Avi Wynn', 'Fantasy', 'frozen time', 'Jaya Linden'],
  ['Silver Frequency', 'Mira Linden', 'Thriller', 'radio silence', 'Remy Shore'],
] as const

export function fixtureMovie(n: number): Movie {
  const ordinal = n > 2000 ? n - 2001 : Math.max(0, n - 1)
  const [title, director, genre, keyword, actor] = themes[ordinal % themes.length]
  const languages = ['ml', 'en', 'ml', 'ta', 'fr'] as const
  const language =
    n > 2000 && ordinal % 5 === 1
      ? ['en', 'hi', 'te', 'ko', 'ja'][Math.floor(ordinal / 5) % 5]
      : languages[ordinal % languages.length]
  const year = n > 2000 && ordinal % 3 !== 2 ? 2026 : 1990 + ((ordinal * 7) % 32)
  const month = String(1 + (ordinal % 6)).padStart(2, '0')
  return {
    id: `tt${String(n).padStart(7, '0')}`,
    tmdb: 8_000_000 + n,
    name: `${title} · ${n}`,
    poster: '/poster.svg',
    release: `${year}-${month}-01`,
    genres: [genre, ordinal % 2 ? 'Family' : 'History'],
    keywords: [keyword, `chapter ${ordinal % 7}`],
    directors: [director],
    directorIds: [800 + themes.findIndex((theme) => theme[1] === director)],
    cast: [actor],
    language,
    origins: [
      language === 'ko'
        ? 'KR'
        : language === 'ja'
          ? 'JP'
          : language === 'fr'
            ? 'FR'
            : language === 'en'
              ? 'CA'
              : 'IN',
    ],
    countries: [language === 'fr' ? 'FR' : language === 'en' ? 'CA' : 'IN'],
    runtime: 80 + ((ordinal * 13) % 90),
    popularity: 1 + ((ordinal * 37) % 150),
    // Default fixtures qualify for For You. Vote-boundary tests supply explicit counts.
    votes: Math.max(language === 'en' ? ENGLISH_MIN_VOTES : 0, 100 + ((ordinal * 71) % 2000)),
    collection: ordinal % 3 === 0 ? title : undefined,
  }
}

function asSearchResult(movie: Movie): SearchResult {
  return {
    tmdb: movie.tmdb,
    id: movie.id,
    name: movie.name,
    poster: movie.poster,
    release: movie.release,
    language: movie.language,
    overview: `${movie.genres.join(' · ')} · Directed by ${movie.directors.join(', ')}`,
  }
}

export function fixtureIdFromTmdb(tmdb: number): string | null {
  const n = tmdb - 8_000_000
  if (n > 0 && n <= 1_000_000 && !(n >= 989 && n <= 1000)) return `tt${String(n).padStart(7, '0')}`
  return null
}

export function popularFixtureMovies(): SearchResult[] {
  const movies: Movie[] = []
  const ranges = [
    [1, 60],
    [2001, 2060],
  ] as const
  for (const [start, end] of ranges) {
    for (let n = start; n <= end; n++) movies.push(fixtureMovie(n))
  }
  movies.sort((a, b) => b.popularity - a.popularity || a.tmdb - b.tmdb)
  return movies.map(asSearchResult)
}

export function searchFixtureMovies(query: string): SearchResult[] {
  const term = query.trim().toLowerCase()
  if (term.length < 2) return []
  const direct = /^tt(\d{7,10})$/.exec(term)
  if (direct) {
    const n = Number(direct[1])
    if (n > 0 && n <= 1_000_000 && !(n >= 989 && n <= 1000)) return [asSearchResult(fixtureMovie(n))]
    return []
  }
  const results: SearchResult[] = []
  const ranges = [
    [1, 60],
    [2001, 2060],
  ] as const
  for (const [start, end] of ranges) {
    for (let n = start; n <= end; n++) {
      const movie = fixtureMovie(n)
      const haystack = [movie.name, movie.id, movie.release, ...movie.directors, ...movie.genres]
        .join(' ')
        .toLowerCase()
      if (haystack.includes(term)) {
        results.push(asSearchResult(movie))
        if (results.length >= 10) return results
      }
    }
  }
  return results
}
