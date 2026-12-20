import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import {
  affinity,
  emptyAggregate,
  features,
  rank,
  scoreBatch,
  selectRows,
  selectSpecificRows,
  update,
  WATCH_WINDOW,
} from '../src/engine'
import { fixtureMovie } from '../src/engine/fixtures'
import { changes, score } from '../src/server/aggregate'
import { sql, type Job } from '../src/server/common'
import { edit } from '../src/server/library'
import { defaults, type Movie } from '../src/shared/types'
import { meter } from './meter'

const now = Date.UTC(2026, 11, 14)
const profile = 'local-history'
const other = 'unconnected-viewer'

// Separate the two themes completely, including release decade.
function film(n: number, theme: 'hiking' | 'piano'): Movie {
  return {
    ...fixtureMovie(n),
    release: theme === 'hiking' ? '1994-04-12' : '2012-03-20',
    directors: [],
    cast: [],
    genres: [],
    countries: [],
    keywords: [theme],
    language: '',
    runtime: 0,
    collection: undefined,
  }
}
const walk = film(1, 'hiking')
const song = film(2, 'piano')
const candidates = [film(2001, 'hiking'), film(2002, 'piano')]

it('uses completed watch history alone, with recency, alias deduplication and no fabricated ratings', () => {
  const model = emptyAggregate()
  const watches = [song, walk]
  const result = rank(model, [walk, song, ...candidates], [], defaults, now, undefined, watches)
  expect(result.mode).toBe('personalized')
  expect(result.favorite).toBe(song.name)
  expect(result.rows.because.map((m) => m.id)).toEqual([candidates[1].id])
  expect(result.rows.because[0].reason).toContain(song.name)
  expect(result.rows.because[0].reason).not.toContain(walk.name)
  expect(result.rows.directors).toEqual([])
  expect(result.rows['for-you'].map((m) => m.id)).toEqual([candidates[1].id, candidates[0].id])
  expect(result.rows['for-you'][0].reason).toMatch(/recent watches.*features a piano/)
  const extra = [song, { ...song, tmdb: 444 }, { ...song, id: 'tt9999000' }, walk]
  expect(rank(model, candidates, [], defaults, now, undefined, extra)).toEqual(result)
  const reversed = rank(model, candidates, [], defaults, now, undefined, [walk, song])
  expect(reversed.rows['for-you'][0].id).toBe(candidates[0].id)
  expect(model).toEqual(emptyAggregate())
})

it('keeps a strong IMDb rating above forty watches and never cancels a negative rating', () => {
  const model = emptyAggregate()
  const watches = Array.from({ length: WATCH_WINDOW }, (_, i) => film(i + 10, 'piano'))
  update(model, walk, 10)
  const rated = [{ movie: walk, score: 10 }]
  const result = scoreBatch(model, candidates, rated, undefined, watches)
  expect(result.items[0].affinity).toBeGreaterThan(result.items[1].affinity)
  expect(result.items[1].affinity).toBeGreaterThan(0)
  expect(result.items[1].affinity).toBeLessThanOrEqual(0.03)
  expect(result.items[1].reason).toContain('recent watches')
  const reference = scoreBatch(model, candidates, rated)
  expect(result.items[0].because).toBe(0)
  expect({
    ...result.items[0],
    direct: reference.items[0].direct,
    because: reference.items[0].because,
    becauseReason: reference.items[0].becauseReason,
  }).toEqual(reference.items[0])
  const reinforced = scoreBatch(model, candidates, rated, undefined, [film(3, 'hiking')]).items[0]
  expect(reinforced.affinity).toBeGreaterThan(reference.items[0].affinity)
  expect(reinforced.affinity).toBeLessThanOrEqual(reference.items[0].affinity * 1.25)
  const extraWatch = { ...film(3, 'hiking'), directors: ['Mira'] }
  const extraCandidate = { ...candidates[0], directors: ['Mira'] }
  expect(scoreBatch(model, [extraCandidate], rated, undefined, [extraWatch]).items[0].reason).toContain(
    'recent watches',
  )
  update(model, song, 1)
  const negative = affinity(model, features(candidates[1]))
  expect(negative).toBeLessThan(0)
  const after = scoreBatch(model, candidates, rated, undefined, watches).items[1]
  expect(after.affinity).toBe(negative)
  expect(after.bonus).toBe(0)
  expect(after.reason).not.toContain('recent watches')
})

it('keeps 200 watch matches when the only rated overlap is a disliked film’s runtime or decade', () => {
  const watched = { ...song, language: 'ml' }
  const films = Array.from({ length: 200 }, (_, i) => ({
    ...film(2100 + i, 'piano'),
    language: 'ml',
    runtime: 109,
    // Include genuine creative links and weaker language-only watch matches.
    keywords: i < 58 ? ['piano'] : [`unrelated ${i}`],
  }))
  const scores = (runtime: number, release: string) => {
    const model = emptyAggregate()
    update(model, walk, 10)
    update(model, { ...film(3, 'hiking'), language: 'en', runtime, release }, 1)
    return scoreBatch(model, films, [{ movie: walk, score: 10 }], undefined, [watched])
  }
  const prefs = { ...defaults, regions: ['lang-ml'] as ['lang-ml'] }
  const control = scores(125, '2001-01-01')
  const affinities = control.items.map((item) => item.affinity)
  expect(affinities).toHaveLength(200)
  expect(affinities.every((value) => value > 0 && value <= 0.03)).toBe(true)
  expect(affinities[0]).toBeGreaterThan(affinities[58])
  for (const batch of [scores(95, '2001-01-01'), scores(125, '2014-01-01')]) {
    expect(batch.items.map((item) => item.affinity)).toEqual(affinities)
    expect(batch.items[58].reason).toBe('Matches your recent watch language.')
    const row = selectSpecificRows(batch, prefs, now, ['language']).rows.language
    expect(row?.slice(0, 20)).toHaveLength(20)
  }
})

it('rescues watch matches before sparse exploration filtering without overriding a neutral rating signal', () => {
  const sparse = emptyAggregate()
  const candidate = { ...candidates[1], runtime: 100 }
  update(sparse, { ...film(3, 'piano'), keywords: [], runtime: 100 }, 1)
  expect(scoreBatch(sparse, [candidate], []).items).toHaveLength(0)
  expect(scoreBatch(sparse, [candidate], [], undefined, [walk]).items).toHaveLength(0)
  const result = scoreBatch(sparse, [candidate], [], undefined, [song])
  expect(result.mode).toBe('exploration')
  expect(result.items[0].affinity).toBeGreaterThan(0)

  const balanced = emptyAggregate()
  update(balanced, film(4, 'piano'), 1)
  update(balanced, film(5, 'piano'), 10)
  const neutral = scoreBatch(balanced, [candidates[1]], [], undefined, [song])
  expect(neutral.items[0]).toMatchObject({ affinity: 0, bonus: 0 })
})

async function seed(movies: Movie[]) {
  for (const id of [profile, other])
    await sql(
      env,
      'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
      id,
      id,
      JSON.stringify(defaults),
    ).run()
  await sql(
    env,
    `INSERT INTO movies(id,tmdb,data,expires)
    SELECT value->>'id',value->>'tmdb',value,? FROM json_each(?)`,
    now + 86400000,
    JSON.stringify(movies),
  ).run()
}

function watch(movie: Movie, time: number, contentId = movie.id, source = 'nuvio') {
  return sql(
    env,
    'INSERT INTO history_watches(profile,source,content_id,id,watched_at) VALUES(?,?,?,?,?)',
    profile,
    source,
    contentId,
    movie.id,
    time,
  )
}

it('isolates D1 watch history, ignores hidden films and gives imported and manual ratings precedence', async () => {
  const movies = [walk, song, ...candidates]
  await seed(movies)
  await env.DB.batch([watch(song, now), watch(walk, now - 1), watch(song, now, `tmdb:${song.tmdb}`)])
  const ids = movies.map((m) => m.tmdb)
  const candidateIds = candidates.map((m) => m.tmdb)
  const result = await score(env, profile, ids)
  expect(result).toEqual(scoreBatch(emptyAggregate(), candidates, [], undefined, [song, walk]))
  expect((await score(env, other, ids)).items).toHaveLength(4)
  expect((await score(env, other, ids)).mode).toBe('discovery')
  await edit(env, profile, { id: walk.id, hidden: true })
  expect(await score(env, profile, candidateIds)).toEqual(
    scoreBatch(emptyAggregate(), candidates, [], undefined, [song]),
  )
  await edit(env, profile, { id: walk.id, hidden: false, score: 10 })
  await sql(env, "INSERT INTO ratings VALUES(?,?,'csv',1,'2026-11-22','movie')", profile, song.id).run()
  const delta = await changes(env, { profile, cursor: '' } as Job)
  await env.DB.batch(delta.writes)
  const explicit = emptyAggregate()
  update(explicit, walk, 10)
  update(explicit, song, 1)
  const onlyRatings = scoreBatch(explicit, candidates, [{ movie: walk, score: 10 }])
  expect(await score(env, profile, ids)).toEqual(onlyRatings)
  await sql(env, 'DELETE FROM history_watches WHERE profile=?', profile).run()
  expect(await score(env, profile, ids)).toEqual(onlyRatings)
})

it('bounds recent evidence and still excludes an older watched movie from all candidates', async () => {
  const history = Array.from({ length: WATCH_WINDOW }, (_, i) => film(i + 10, 'hiking'))
  await seed([song, ...history, ...candidates])
  await env.DB.batch([watch(song, now - 100), ...history.map((m, i) => watch(m, now - i))])
  const { db, counts } = meter(env.DB)
  const result = await score({ ...env, DB: db }, profile, [song.tmdb, ...candidates.map((m) => m.tmdb)])
  expect(counts.calls).toBe(2)
  expect(counts.writes).toBe(0)
  expect(counts.reads).toBeLessThan(500)
  expect(result.items.map((item) => item.movie.id)).toEqual(candidates.map((m) => m.id))
  expect(result.items[0].affinity).toBeGreaterThan(0)
  expect(result.items[1].affinity).toBe(0)
  await sql(env, 'DELETE FROM history_watches WHERE profile=?', profile).run()
  expect((await score(env, profile, [song.tmdb])).items).toHaveLength(1)
})

it('blocks a TMDB-only watch immediately after resolution and keeps manual watched flags on removal', async () => {
  await seed([song, ...candidates])
  const ids = [song.tmdb, ...candidates.map((m) => m.tmdb)]
  await sql(
    env,
    'INSERT INTO history_watches(profile,content_id,tmdb,watched_at) VALUES(?,?,?,?)',
    profile,
    `tmdb:${song.tmdb}`,
    song.tmdb,
    now,
  ).run()
  await sql(
    env,
    'UPDATE history_watches SET id=? WHERE profile=? AND tmdb=?',
    song.id,
    profile,
    song.tmdb,
  ).run()
  const resolved = await score(env, profile, ids)
  expect(resolved.items.map((m) => m.movie.id)).not.toContain(song.id)
  expect(resolved.items.find((m) => m.movie.id === candidates[1].id)?.affinity).toBeGreaterThan(0)
  await edit(env, profile, { id: song.id, watched: true })
  await sql(env, 'DELETE FROM history_watches WHERE profile=?', profile).run()
  const removed = await score(env, profile, ids)
  expect(removed.mode).toBe('discovery')
  expect(removed.items.map((m) => m.movie.id)).not.toContain(song.id)
  expect(removed.items.every((m) => m.affinity === 0)).toBe(true)
})

it('counts shared Nuvio and Stremio movies once before limiting history and preserves the other source on unlink', async () => {
  const recent = Array.from({ length: WATCH_WINDOW - 1 }, (_, i) => film(i + 10, 'hiking'))
  const history = [...recent, song]
  await seed([...history, ...candidates])
  await env.DB.batch(history.map((movie, i) => watch(movie, now - i)))
  const ids = [recent[0].tmdb, song.tmdb, ...candidates.map((movie) => movie.tmdb)]
  const initial = await score(env, profile, ids)
  expect(initial.items).toHaveLength(2)
  expect(initial.items[1].affinity).toBeGreaterThan(0)
  // Even one duplicate at the newest timestamp would displace the last
  // movie in a 40-title window if ties were only resolved in memory.
  await env.DB.batch(recent.map((movie, i) => watch(movie, now - i, movie.id, 'stremio')))
  expect(await score(env, profile, ids)).toEqual(initial)
  await watch(song, now + 1, `tmdb:${song.tmdb}`, 'stremio').run()
  const latest = await score(env, profile, ids)
  expect(latest.items[1].affinity).toBeGreaterThan(initial.items[1].affinity)
  await sql(env, "DELETE FROM history_watches WHERE profile=? AND source='nuvio'", profile).run()
  expect(await score(env, profile, ids)).toEqual(latest)
  await sql(env, "DELETE FROM history_watches WHERE profile=? AND source='stremio'", profile).run()
  expect((await score(env, profile, ids)).items).toHaveLength(4)
})

function favoriteMatch(n: number, keywords: string[]) {
  return { ...film(n, 'hiking'), genres: ['Adventure'], keywords }
}
const topics = ['islands', 'rivers', 'bridges', 'maps', 'camping']
const favorite = favoriteMatch(100, topics)
function preferenceBatch(choices: Movie[]) {
  const model = emptyAggregate()
  update(model, favorite, 10)
  return scoreBatch(model, choices, [{ movie: favorite, score: 10 }])
}

it('fills a sparse Because row to 20 with genuine overlap after stronger matches, never a generic era alone', () => {
  const strong = favoriteMatch(2010, topics)
  const genreOnly = favoriteMatch(2050, ['unrelated'])
  const watched = { ...favorite, genres: ['Adventure', 'Family'] }
  const weaker = Array.from({ length: 24 }, (_, i) => ({
    ...favoriteMatch(
      2100 + i,
      Array.from({ length: 12 }, (_, k) => `other ${k}`),
    ),
    genres: watched.genres,
  }))
  const eraOnly = film(2040, 'hiking')
  const model = emptyAggregate()
  update(model, watched, 10)
  const batch = scoreBatch(
    model,
    [genreOnly, eraOnly, strong, ...weaker, watched],
    [{ movie: watched, score: 10 }],
  )
  const result = selectSpecificRows(batch, defaults, now, ['because'])
  expect(Object.keys(result.rows)).toEqual(['because'])
  const row = result.rows.because ?? []
  expect(row).toHaveLength(20)
  expect(row[0].id).toBe(strong.id)
  expect(row.slice(1).every((m) => m.reason.includes('adventure') && m.reason.includes(favorite.name))).toBe(
    true,
  )
  expect(row.some((m) => m.id === genreOnly.id || m.id === eraOnly.id || m.id === favorite.id)).toBe(false)
  expect(
    selectSpecificRows({ ...batch, favorite: undefined }, defaults, now, ['because']).rows.because,
  ).toEqual([])
})

it('reserves Explore for linked and distinct recommendations while filling to 20 after the most novel picks', () => {
  const novel = favoriteMatch(2040, ['voyage', 'tide', 'seashells'])
  const close = Array.from({ length: 44 }, (_, i) => favoriteMatch(2100 + i, topics.slice(1)))
  const identical = favoriteMatch(2041, topics)
  const batch = preferenceBatch([identical, novel, ...close])
  const selected = selectSpecificRows(batch, defaults, now, ['for-you', 'explore'])
  const row = selected.rows.explore ?? []
  const forYouIds = new Set((selected.rows['for-you'] ?? []).map((m) => m.id))
  expect(row).toHaveLength(20)
  expect(row[0].id).toBe(novel.id)
  expect(row.every((m) => m.id !== identical.id && !forYouIds.has(m.id) && m.affinity > 0)).toBe(true)
})

it('gives identical single-row and full selections without filling restricted rows with ineligible films', () => {
  const movies = Array.from({ length: 60 }, (_, i) => ({
    ...favoriteMatch(2300 + i, topics),
    language: i < 18 ? 'ml' : 'ta',
    origins: i < 4 ? ['KR'] : ['IN'],
    release: i < 5 ? '2026-02-01' : '1999-01-01',
    directors: ['Someone new'],
  }))
  const prefs = { ...defaults, regions: ['lang-ml', 'country-KR'] as ['lang-ml', 'country-KR'] }
  const batch = preferenceBatch([movies[0], ...movies])
  const all = selectRows(batch, prefs, now)
  expect(all.rows['for-you']).toHaveLength(24)
  expect(all.rows['new-releases']).toHaveLength(5)
  expect(all.rows.directors).toHaveLength(0)
  expect(all.rows.language).toHaveLength(18)
  expect(all.rows['country-KR']).toHaveLength(4)
  for (const row of [...defaults.rows, 'language', 'country-KR'] as const) {
    const part = selectSpecificRows(batch, prefs, now, [row])
    expect(part).toEqual({ ...all, rows: { [row]: all.rows[row] } })
  }
})
