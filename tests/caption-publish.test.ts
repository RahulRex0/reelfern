import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { emptyAggregate, scoreBatch, selectSpecificRows, update } from '../src/engine'
import { fixtureMovie } from '../src/engine/fixtures'
import { score } from '../src/server/aggregate'
import { day, sql } from '../src/server/common'
import { advance, scheduled, type Payload } from '../src/server/jobs'
import { applyRatingCaptions, exemplarQuery, type Example } from '../src/server/references'
import { defaults, shelfKey, type Movie, type Preferences, type SavedPick } from '../src/shared/types'

function film(
  n: number,
  language: string,
  name: string,
  cast: string[] = [],
  keywords: string[] = [],
): Movie {
  return {
    ...fixtureMovie(n),
    name,
    language,
    release: '2020-01-01',
    genres: [],
    directors: [],
    directorIds: [],
    cast,
    keywords,
  }
}

it('publishes language captions from eligible ratings outside the ranking sample without reordering picks', async () => {
  const profile = 'language-captions'
  const prefs: Preferences = {
    ...defaults,
    language: 'es',
    regions: ['lang-es', 'lang-de'],
    rows: ['for-you', 'language', 'because', 'hidden-gems', 'lang-de'],
  }
  // Both 7/10 films sort beyond the first 256 D1 results and fall outside
  // the 64-film ranking sample and its 12 representatives.
  const spanish = film(301, 'es', 'The Last Harbour', ['Noa Sol'])
  const german = film(302, 'de', 'Winter Signal', [], ['polar expedition'])
  const hidden = film(303, 'es', 'Hidden Shore', ['Sia Luz'])
  const low = film(304, 'de', 'The Last Summit', [], ['mountain rescue'])
  const ratings = [
    ...Array.from({ length: 260 }, (_, i) => ({
      movie: film(i + 1, i % 2 ? 'es' : 'de', `Other ${i}`),
      score: 9,
    })),
    { movie: spanish, score: 7 },
    { movie: german, score: 7 },
    { movie: hidden, score: 10 },
    { movie: low, score: 6 },
  ]
  // Preload these four entries from the local discovery pool. The remaining fixtures
  // have other languages and cannot enter either language row.
  const candidates = [
    film(2001, 'es', 'River Walk', ['Noa Sol']),
    film(2002, 'de', 'Frost Line', [], ['polar expedition']),
    film(2003, 'es', 'Quiet Town', ['Sia Luz']),
    film(2004, 'de', 'High Ridge', [], ['mountain rescue']),
  ]
  await env.DB.batch([
    sql(
      env,
      'INSERT INTO profiles(id,recovery,preferences,fixture,next_due) VALUES(?,?,?,1,0)',
      profile,
      profile,
      JSON.stringify(prefs),
    ),
    sql(
      env,
      `INSERT INTO movies(id,tmdb,data,expires)
      SELECT value->>'id',value->>'tmdb',value,? FROM json_each(?)`,
      Date.now() + day,
      JSON.stringify([...ratings.map((r) => r.movie), ...candidates]),
    ),
    sql(
      env,
      `INSERT INTO items(profile,id,manual,manual_date,hidden)
      SELECT ?,value->>'id',value->>'score','2025-01-01',value->>'id'=? FROM json_each(?)`,
      profile,
      hidden.id,
      JSON.stringify(ratings.map(({ movie, score }) => ({ id: movie.id, score }))),
    ),
  ])

  const queue: Payload[] = []
  const bindings = {
    DB: env.DB,
    FIXTURES: 'local',
    REFRESH_WORKFLOW: { create: async ({ params }: { params: Payload }) => queue.push(params) },
  } as unknown as Env
  await scheduled(bindings)
  expect(queue).toHaveLength(1)
  let steps = 0
  while (await advance(bindings, queue[0])) expect(++steps).toBeLessThan(40)
  expect(await sql(env, 'SELECT active FROM profiles WHERE id=?', profile).first('active')).toBe(queue[0].job)

  const sample = await exemplarQuery(env, profile).all<Example>()
  expect(sample.results).toHaveLength(64)
  expect(sample.results.every((r) => r.score === 9)).toBe(true)
  const pool = await sql(env, 'SELECT tmdb FROM movies ORDER BY tmdb').all<{ tmdb: number }>()
  const scored = await score(
    env,
    profile,
    pool.results.map((m) => m.tmdb),
    undefined,
    true,
  )
  const ranked = selectSpecificRows(scored, prefs, Date.UTC(2026, 11, 14), prefs.rows)
  for (const [row, pick, reference, link] of [
    ['language', candidates[0], spanish, /You’ll see Noa Sol here and in/],
    ['lang-de', candidates[1], german, /features a polar expedition/],
  ] as const) {
    const raw = await sql(
      env,
      'SELECT picks FROM shelves WHERE profile=? AND version=? AND row=?',
      profile,
      queue[0].job,
      shelfKey(row, prefs),
    ).first<string>('picks')
    const saved = JSON.parse(raw ?? '[]') as SavedPick[]
    expect(saved).toHaveLength(2)
    expect(saved.map((m) => m.name)).toEqual(ranked.rows[row]?.map((m) => m.name))
    const caption = saved.find((m) => m.id === pick.id)?.reason
    expect.soft(caption, row).toContain(reference.name)
    expect.soft(caption, row).toMatch(link)
    for (const { reason } of saved) {
      expect(reason).not.toContain(hidden.name)
      expect(reason).not.toContain(low.name)
    }
  }
})

it('preserves watch and exploration details, dedicated explanations and other profiles’ privacy', async () => {
  const profile = 'caption-test'
  const rated = film(1, 'it', 'Imported pick', ['Kim'])
  const watched = film(2, 'es', 'Latest watch', ['Lee'])
  const pick = film(3, 'it', 'Next film', ['Kim', 'Lee'])
  const privateFilm = film(4, 'it', 'Private rating', pick.cast)
  const model = emptyAggregate()
  update(model, rated, 8)
  const { items } = scoreBatch(model, [pick], [], undefined, [watched])
  const card = { ...pick, affinity: items[0].affinity, reason: items[0].reason }
  const rows = {
    'for-you': [{ ...card }],
    'country-IT': [{ ...card }],
    explore: [{ ...card }],
    because: [{ ...card, reason: items[0].becauseReason }],
    directors: [{ ...card, reason: 'Director evidence' }],
  }
  items[0].stretch = 'A change from the languages of your favourites.'
  for (const [owner, movie, score] of [
    [profile, rated, 8],
    ['caption-other', privateFilm, 10],
  ] as const) {
    await env.DB.batch([
      sql(env, 'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)', owner, owner, '{}'),
      sql(env, "INSERT INTO ratings VALUES(?,?,'csv',?,'2025-01-01','movie')", owner, movie.id, score),
      sql(env, 'INSERT INTO contributions VALUES(?,?,?,?)', owner, movie.id, score, JSON.stringify(movie)),
    ])
  }
  await sql(
    env,
    'INSERT INTO movies VALUES(?,?,?,?)',
    pick.id,
    pick.tmdb,
    JSON.stringify(pick),
    Date.now() + day,
  ).run()
  await applyRatingCaptions(env, profile, rows, items)
  const reason = rows['for-you'][0].reason
  expect(reason).toContain('You’ll see Kim here and in “Imported pick”')
  expect(reason).toContain('Lee also appears in one of your recent watches.')
  expect(rows['country-IT'][0].reason).toBe(reason)
  expect(rows.explore[0].reason).toBe(`${items[0].stretch} ${reason}`)
  expect(rows.because[0].reason).toContain(watched.name)
  expect(rows.directors[0].reason).toBe('Director evidence')

  const watchOnly = scoreBatch(emptyAggregate(), [pick], [], undefined, [watched])
  const watchRow = [{ ...card, reason: watchOnly.items[0].reason }]
  await applyRatingCaptions(env, profile, { 'for-you': watchRow }, watchOnly.items)
  expect(watchRow[0].reason).toBe(watchOnly.items[0].reason)
})
