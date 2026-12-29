import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { fixtureMovie } from '../src/engine/fixtures'
import { digest, markMovieMissing, random, sql, storeMovie } from '../src/server/common'
import { exportLetterboxdLists, letterboxdLists, updateLetterboxdList } from '../src/server/letterboxd-lists'
import { defaults } from '../src/shared/types'
import worker from '../src/worker'

async function account(profile: string) {
  const token = random()
  const sid = random()
  const csrf = await digest(`csrf:${sid}`)
  await env.DB.batch([
    sql(
      env,
      'INSERT INTO profiles(id,recovery,token,preferences,fixture,next_due) VALUES(?,?,?,?,1,0)',
      profile,
      random(),
      await digest(token),
      JSON.stringify(defaults),
    ),
    sql(env, 'INSERT INTO sessions VALUES(?,?,?)', await digest(sid), profile, Date.now() + 60000),
  ])
  const request = (path: string, body?: unknown, auth = csrf) =>
    worker.fetch(
      new Request(`http://localhost${path}`, {
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
        headers: {
          cookie: `__Host-reelfern=${sid}`,
          Origin: 'http://localhost',
          'content-type': 'application/json',
          'x-csrf': auth,
        },
      }),
      env,
    )
  const page = (id: string, skip = 0) => request(`/a/${token}/catalog/movie/${id}/skip%3D${skip}.json`)
  const films = async (id: string, skip = 0) => {
    const response = await page(id, skip)
    expect(response.status).toBe(200)
    const { metas } = (await response.json()) as { metas: { id: string }[] }
    return metas.map((m) => m.id)
  }
  return { request, page, films, manifest: () => request(`/a/${token}/manifest.json`) }
}

async function seed(n: number) {
  const movies = Array.from({ length: n }, (_, i) => fixtureMovie(i + 1))
  movies[0].poster = ''
  movies[0].release = ''
  await env.DB.batch(movies.map((m) => storeMovie(env, m, m.id, m.tmdb)))
  return movies.map((m) => m.id)
}

it('keeps ordered list snapshots private, independent of recommendations and safe to replace or remove', async () => {
  const a = await account('a')
  const b = await account('b')
  const ids = (await seed(27)).reverse()
  const list = { name: ' Malayalam favourites ', watchlist: false, ids: [ids[0], ...ids] }
  const [saved] = await updateLetterboxdList(env, 'a', list)
  expect(saved).toMatchObject({ name: list.name.trim(), watchlist: false, count: 27 })
  expect(await (await a.manifest()).json()).toMatchObject({
    catalogs: expect.arrayContaining([
      expect.objectContaining({ id: saved.id, name: 'Letterboxd · Malayalam favourites' }),
    ]),
  })
  expect(await (await a.request('/manifest.json')).json()).toMatchObject({ catalogs: [] })
  expect(await (await b.manifest()).text()).not.toContain(saved.name)
  expect((await b.page(saved.id)).status).toBe(404)
  expect(await updateLetterboxdList(env, 'b', { remove: saved.id })).toEqual([])
  expect(await a.films(saved.id)).toEqual(ids.slice(0, 20))
  expect(await a.films(saved.id, 20)).toEqual(ids.slice(20))
  expect(await a.films(saved.id, 27)).toEqual([])
  const result = await (await a.page(saved.id, 26)).json()
  expect(result).toEqual({
    metas: [
      {
        type: 'movie',
        id: ids[26],
        name: fixtureMovie(1).name,
        genres: fixtureMovie(1).genres,
        posterShape: 'poster',
      },
    ],
  })
  expect(await updateLetterboxdList(env, 'a', { ...list, ids: [ids[9]] })).toEqual([{ ...saved, count: 1 }])
  expect(await exportLetterboxdLists(env, 'a')).toEqual([
    { name: saved.name, watchlist: false, ids: [ids[9]] },
  ])
  expect(await a.films(saved.id)).toEqual([ids[9]])
  expect(await updateLetterboxdList(env, 'a', { remove: saved.id })).toEqual([])
  expect((await a.page(saved.id)).status).toBe(404)
})

it('filters before paging, omitting hidden titles from all lists and watched or rated titles only from watchlists', async () => {
  const a = await account('a')
  const ids = await seed(30)
  const [custom] = await updateLetterboxdList(env, 'a', { name: 'Collection', watchlist: false, ids })
  const [watch] = await updateLetterboxdList(env, 'a', { name: 'My watchlist', watchlist: true, ids })
  expect(watch).toMatchObject({ name: 'Watchlist', watchlist: true, count: 30 })
  expect(await a.films(watch.id)).toEqual(ids.slice(0, 20))
  await env.DB.batch([
    sql(env, `INSERT INTO items(profile,id,hidden) VALUES('a',?,1)`, ids[0]),
    sql(env, `INSERT INTO items(profile,id,watched) VALUES('a',?,1)`, ids[1]),
    sql(env, `INSERT INTO items(profile,id,manual) VALUES('a',?,9)`, ids[2]),
    sql(env, `INSERT INTO items(profile,id,letterboxd) VALUES('a',?,1)`, ids[5]),
    sql(env, `INSERT INTO history_watches(profile,content_id,id,watched_at) VALUES('a','movie',?,1)`, ids[3]),
    sql(
      env,
      `INSERT INTO history_watches(profile,content_id,tmdb,watched_at) VALUES('a','tmdb',?,1)`,
      fixtureMovie(5).tmdb,
    ),
  ])
  expect(await a.films(watch.id)).toEqual(ids.slice(6, 26))
  expect(await a.films(watch.id, 20)).toEqual(ids.slice(26))
  expect(await a.films(custom.id)).toEqual(ids.slice(1, 21))
  expect(await a.films(custom.id, 20)).toEqual(ids.slice(21))
  await sql(env, "DELETE FROM profiles WHERE id='a'").run()
  expect(await letterboxdLists(env, 'a')).toEqual([])
})

it('protects list changes with CSRF and handles the full 4,000-film limit on the Worker route', async () => {
  const a = await account('a')
  const path = '/api/letterboxd/lists'
  const ids = Array.from({ length: 4000 }, (_, i) => `tt${1000000000 + i}`)
  await sql(
    env,
    `INSERT INTO movies(id,data,expires)
    SELECT value,json_object('id',value,'name',value),1 FROM json_each(?)`,
    JSON.stringify(ids),
  ).run()
  const list = { name: 'Top films', watchlist: false, ids }
  expect((await a.request(path, list, '')).status).toBe(403)
  const response = await a.request(path, list)
  expect(response.status).toBe(200)
  const [saved] = await letterboxdLists(env, 'a')
  expect(saved.count).toBe(4000)
  expect(await response.json()).toEqual({ lists: [saved] })
  expect(await (await a.request(path)).json()).toEqual({ lists: [saved] })
  expect(await a.films(saved.id, 3980)).toEqual(ids.slice(-20))
  expect(await (await a.request('/api/export')).json()).toMatchObject({ letterboxdLists: [list] })
  expect(await (await a.request(path, { remove: saved.id })).json()).toEqual({ lists: [] })
})

it('preserves the saved list if TMDB removes a match between preview and confirmation', async () => {
  await account('a')
  const ids = await seed(3)
  const list = { name: 'Favourites', watchlist: false, ids: ids.slice(0, 2) }
  await updateLetterboxdList(env, 'a', list)
  await markMovieMissing(env, fixtureMovie(3).tmdb).run()
  await expect(updateLetterboxdList(env, 'a', { ...list, ids: ids.slice(1) })).rejects.toMatchObject({
    status: 409,
  })
  expect(await exportLetterboxdLists(env, 'a')).toEqual([list])
})

it('rejects invalid or unmatched lists without replacing saved titles and enforces the cap on new rows only', async () => {
  await account('a')
  const ids = await seed(3)
  const list = { name: 'Ranked', watchlist: false, ids }
  const [saved] = await updateLetterboxdList(env, 'a', list)
  for (const part of [
    { name: '\t' },
    { name: 'X'.repeat(201) },
    { name: 'a\nb' },
    { watchlist: 1 },
    { ids: [] },
    { ids: ['https://example.com'] },
    { ids: Array(4001).fill(ids[0]) },
    { ids: [ids[1], 'tt1234567'] },
  ]) {
    await expect(updateLetterboxdList(env, 'a', { ...list, ...part })).rejects.toThrow()
  }
  expect(await letterboxdLists(env, 'a')).toEqual([saved])
  for (let i = 1; i < 12; i++) await updateLetterboxdList(env, 'a', { ...list, name: `List ${i}` })
  await expect(updateLetterboxdList(env, 'a', { ...list, name: 'One too many' })).rejects.toThrow(
    '12 TV lists',
  )
  expect(await updateLetterboxdList(env, 'a', { ...list, ids: [ids[0]] })).toContainEqual({
    ...saved,
    count: 1,
  })
})
