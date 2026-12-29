import type { Movie } from '../shared/types'
import { ApiError, check, day, digest, excluded, mutationBudget, spend, sql, tt } from './common'

const order = 'ORDER BY watchlist DESC, created, id'
const maxLists = 12
const maxFilms = 4000
const listId = /^letterboxd-[a-f0-9]{32}$/

export async function letterboxdLists(env: Env, profile: string) {
  const { results } = await sql(
    env,
    `SELECT id,name,watchlist,json_array_length(ids) AS count FROM letterboxd_lists WHERE profile=? ${order}`,
    profile,
  ).all<{ id: string; name: string; watchlist: number; count: number }>()
  return results.map((row) => ({ ...row, watchlist: !!row.watchlist }))
}

export async function exportLetterboxdLists(env: Env, profile: string) {
  const { results } = await sql(
    env,
    `SELECT name,watchlist,ids FROM letterboxd_lists WHERE profile=? ${order}`,
    profile,
  ).all<{ name: string; watchlist: number; ids: string }>()
  return results.map((row) => ({ name: row.name, watchlist: !!row.watchlist, ids: JSON.parse(row.ids) }))
}

export async function updateLetterboxdList(env: Env, profile: string, body: Record<string, unknown>) {
  const { remove, watchlist, ids } = body
  if (remove !== undefined) {
    check(typeof remove === 'string' && listId.test(remove) && ids === undefined, 'Invalid list.')
    await sql(env, 'DELETE FROM letterboxd_lists WHERE profile=? AND id=?', profile, remove).run()
    return letterboxdLists(env, profile)
  }
  check(typeof watchlist === 'boolean' && typeof body.name === 'string', 'Invalid list.')
  const name = watchlist ? 'Watchlist' : body.name.trim().normalize('NFC')
  check(name && name.length <= 200 && !/\p{Cc}/u.test(name), 'Use a list name of 1–200 characters.')
  check(
    Array.isArray(ids) &&
      ids.length > 0 &&
      ids.length <= maxFilms &&
      ids.every((id) => typeof id === 'string' && tt.test(id)),
    'Select 1–4,000 matched movies for this list.',
  )
  const movies = JSON.stringify([...new Set(ids)])
  // Stable for reimports, scoped to the profile, and safe for TV request URLs.
  const key = await digest(`${profile}:${watchlist ? 'watchlist' : `list:${name}`}`)
  const id = `letterboxd-${key.slice(0, 32)}`
  check(
    await spend(env, 'mutations', mutationBudget, day, 2),
    'Daily write capacity reached. Resume after midnight UTC.',
    429,
  )
  // Keep the previous list intact if even one match is unavailable. The cap
  // and movie checks share the write statement so concurrent imports are safe.
  const saved = await sql(
    env,
    `INSERT INTO letterboxd_lists(profile,id,name,watchlist,ids,created)
     SELECT ?1,?2,?3,?4,?5,?6
     WHERE (SELECT count(*) FROM letterboxd_lists WHERE profile=?1 AND id<>?2) < ?7
       AND NOT EXISTS (
         SELECT 1 FROM json_each(?5) j LEFT JOIN movies m ON m.id=j.value
         WHERE m.data IS NULL OR (m.data->>'tmdbMissing') IS 1
       )
     ON CONFLICT(profile,id) DO UPDATE SET ids=excluded.ids
     RETURNING id`,
    profile,
    id,
    name,
    Number(watchlist),
    movies,
    Date.now(),
    maxLists,
  ).first()
  const lists = await letterboxdLists(env, profile)
  if (!saved) {
    check(
      lists.length < maxLists || lists.some((list) => list.id === id),
      'Remove a list first. You can save up to 12 TV lists.',
      409,
    )
    throw new ApiError('Some movie matches are no longer available. Match the list again.', 409)
  }
  return lists
}

// Curated lists can include rated and watched films. Watchlists additionally
// respect normal recommendation exclusions. Apply both before paging.
export async function letterboxdPage(env: Env, profile: string, id: string, skip: number, limit: number) {
  check(listId.test(id), 'Unknown shelf.', 404)
  const [list, page] = await env.DB.batch<{ data: string }>([
    sql(env, 'SELECT 1 FROM letterboxd_lists WHERE profile=? AND id=?', profile, id),
    sql(
      env,
      `WITH page AS (
         SELECT j.key AS position, j.value AS id FROM letterboxd_lists z, json_each(z.ids) j
         JOIN movies m ON m.id=j.value AND m.data IS NOT NULL
         WHERE z.profile=? AND z.id=? AND json_array_length(z.ids)>?
           AND CASE WHEN z.watchlist THEN ${excluded('j.value')}
             AND NOT EXISTS(SELECT 1 FROM history_watches w WHERE w.profile=z.profile AND w.tmdb=m.tmdb)
           ELSE NOT EXISTS(SELECT 1 FROM items i WHERE i.profile=z.profile AND i.id=j.value AND i.hidden=1) END
         ORDER BY j.key LIMIT ? OFFSET ?
       )
       SELECT m.data FROM page JOIN movies m ON m.id=page.id ORDER BY page.position`,
      profile,
      id,
      skip,
      profile,
      limit,
      skip,
    ),
  ])
  check(list.results.length, 'Unknown shelf.', 404)
  return page.results.map(({ data }) => JSON.parse(data) as Movie)
}
