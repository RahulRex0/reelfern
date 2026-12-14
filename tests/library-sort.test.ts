import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { defaults } from '../src/shared/types'
import { sql } from '../src/server/common'
import { edit, exportData, library } from '../src/server/library'

const profile = 'sort-test'
const id = (n: number) => `tt${String(n).padStart(7, '0')}`
const read = (query = '') => library(env, profile, new URL(`https://example.test/api/library?${query}`))
const watch = (n: number, source: 'nuvio' | 'stremio', when: string) =>
  sql(
    env,
    `INSERT INTO history_watches(profile,source,content_id,id,watched_at)
    VALUES(?,?,?,?,?)`,
    profile,
    source,
    id(n),
    id(n),
    Date.parse(when),
  ).run()
const rating = (n: number, score: number, date: string, kind = 'movie') =>
  sql(env, "INSERT INTO ratings VALUES(?,?,'csv',?,?,?)", profile, id(n), score, date, kind).run()
beforeEach(async () => {
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
    profile,
    'dummy',
    JSON.stringify(defaults),
  ).run()
})
afterEach(() => {
  vi.restoreAllMocks()
})

it('counts a rated movie as watched without manufacturing a manual watch or watch time', async () => {
  await rating(1, 1, '2025-06-01')
  await rating(2, 8, '2025-05-01', 'series')
  const { items } = await read()
  expect(items[0]).toMatchObject({
    id: id(1),
    watched: true,
    pending: true,
    manualWatched: false,
    watchedAt: null,
    source: 'csv',
  })
  expect(items[1]).toMatchObject({ kind: 'series', watched: false })
  expect((await read('filter=movies')).total).toBe(1)
  await edit(env, profile, { id: id(1), watched: false, score: 8 })
  expect((await read()).items[0]).toMatchObject({ watched: true, source: 'manual', score: 8 })
  await edit(env, profile, { id: id(1), score: null })
  expect((await read()).items[0]).toMatchObject({ watched: true, source: 'csv', score: 1 })
})

it('keeps both providers and the manual flag independent and uses actual watch dates before rating dates', async () => {
  await rating(1, 5, '2025-12-12')
  await watch(1, 'nuvio', '2025-01-01')
  await watch(1, 'stremio', '2025-02-01')
  await rating(2, 7, '2025-03-01')
  await watch(3, 'nuvio', '2024-12-01')
  await edit(env, profile, { id: id(4), hidden: true })
  const ids = async (query: string) => (await read(query)).items.map((item) => item.id)
  expect(await ids('sort=recent')).toEqual([id(2), id(1), id(3), id(4)])
  expect(await ids('sort=oldest')).toEqual([id(3), id(1), id(2), id(4)])
  expect(await ids('sort=rated&filter=rated')).toEqual([id(1), id(2)])
  expect(await ids('filter=nuvio')).toEqual([id(1), id(3)])
  expect(await ids('filter=stremio')).toEqual([id(1)])
  expect(await ids('filter=unrated')).toEqual([id(3)])
  expect((await read('filter=hidden')).items[0]).toMatchObject({ hidden: true, watched: false })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2025-04-01'))
  await edit(env, profile, { id: id(1), watched: true })
  clock.mockReturnValue(Date.parse('2025-05-01'))
  await edit(env, profile, { id: id(1), watched: true })
  await edit(env, profile, { id: id(1), hidden: true })
  expect((await read('sort=recent')).items[0]).toMatchObject({
    id: id(1),
    watched: true,
    manualWatched: true,
    watchedAt: Date.parse('2025-04-01'),
    nuvio: true,
    stremio: true,
  })
  const saved = (await (await exportData(env, profile)).json()) as { overrides: { watched_at: number }[] }
  expect(saved.overrides[0].watched_at).toBe(Date.parse('2025-04-01'))
  await edit(env, profile, { id: id(1), watched: false })
  expect((await read()).items[0]).toMatchObject({
    watched: true,
    manualWatched: false,
    watchedAt: Date.parse('2025-02-01'),
  })
})

it('sorts across all pages, keeps stable ties and pushes unknown titles and scores to the end', async () => {
  await sql(
    env,
    `INSERT INTO ratings(profile,id,source,score,date,kind)
    SELECT ?,value->>'id','csv',value->>'score','2025-01-01','movie' FROM json_each(?)`,
    profile,
    JSON.stringify(Array.from({ length: 101 }, (_, i) => ({ id: id(i + 1), score: i === 100 ? 10 : 5 }))),
  ).run()
  await watch(102, 'stremio', '2025-02-01')
  await sql(
    env,
    `INSERT INTO movies(id,data,expires) VALUES(?,json_object('name','Zulu'),1),(?,json_object('name','alpha'),1)`,
    id(4),
    id(101),
  ).run()
  const first = await read('sort=high')
  const last = await read('sort=high&offset=100')
  expect(first.total).toBe(102)
  expect(first.items).toHaveLength(100)
  expect(first.items[0].id).toBe(id(101))
  expect(last.items.map((x) => x.id)).toEqual([id(100), id(102)])
  expect((await read('sort=low&offset=100')).items.map((x) => x.id)).toEqual([id(101), id(102)])
  expect((await read('sort=title')).items[0].id).toBe(id(101))
  expect((await read('sort=title-desc')).items[0].id).toBe(id(4))
  expect((await read(`ids=${id(100)},${id(12)}`)).items.map((x) => x.id)).toEqual([id(12), id(100)])
  expect((await read('filter=rated&offset=100')).total).toBe(101)
  await expect(read('sort=score%20DESC')).rejects.toMatchObject({ status: 400 })
  await expect(read('filter=__proto__')).rejects.toMatchObject({ status: 400 })
})
