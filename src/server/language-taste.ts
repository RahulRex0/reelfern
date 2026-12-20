import { sql } from './common'

// Cached movie details use English names. Discover accepts numeric IDs.
// https://developer.themoviedb.org/reference/genre-movie-list
const genreIds = new Map<string, number>([
  ['Action', 28],
  ['Adventure', 12],
  ['Animation', 16],
  ['Comedy', 35],
  ['Crime', 80],
  ['Documentary', 99],
  ['Drama', 18],
  ['Family', 10751],
  ['Fantasy', 14],
  ['History', 36],
  ['Horror', 27],
  ['Music', 10402],
  ['Mystery', 9648],
  ['Romance', 10749],
  ['Science Fiction', 878],
  ['TV Movie', 10770],
  ['Thriller', 53],
  ['War', 10752],
  ['Western', 37],
])

// Aggregate the full language history in D1. Each favourite contributes 1–4
// points per genre. For the second seed, break score ties in favour of a
// different franchise and primary genre before considering the rating date.
export async function languageTaste(env: Env, profile: string, language: string) {
  const { results } = await sql(
    env,
    `WITH favourites AS MATERIALIZED (
       SELECT c.movie->>'tmdb' tmdb,c.movie->'genres' genres,c.movie->>'collection' franchise,c.score,l.date
       FROM contributions c JOIN library l ON l.profile=c.profile AND l.id=c.id
       WHERE c.profile=? AND c.score>=7 AND l.hidden=0 AND l.score=c.score AND l.kind='movie'
         AND c.movie->>'language'=? AND json_type(c.movie,'$.tmdb')='integer'
         AND c.movie->>'tmdb' BETWEEN 1 AND 2147483647
     ), first_pick AS (
       SELECT * FROM favourites ORDER BY score DESC,date DESC,tmdb LIMIT 1
     ), second_pick AS (
       SELECT f.tmdb FROM favourites f CROSS JOIN first_pick p WHERE f.tmdb<>p.tmdb
       ORDER BY f.score DESC,coalesce(f.franchise=p.franchise,0),
         coalesce((f.genres->>0)=(p.genres->>0),0),f.date DESC,f.tmdb LIMIT 1
     ), totals AS (
       SELECT g.value genre,sum(f.score-6) strength,max(f.date) latest
       FROM favourites f,json_each(f.genres) g GROUP BY g.value
     )
     SELECT p.tmdb first,s.tmdb second,t.genre
     FROM first_pick p LEFT JOIN second_pick s ON true LEFT JOIN totals t ON true
     ORDER BY t.strength DESC,t.latest DESC,t.genre`,
    profile,
    language,
  ).all<{ first: number; second: number | null; genre: string | null }>()
  const top = results[0]
  const seeds = top ? [top.first] : []
  if (top?.second) seeds.push(top.second)
  const genres = results.flatMap(({ genre }) => genreIds.get(genre ?? '') ?? []).slice(0, 2)
  return { genres, seeds }
}
