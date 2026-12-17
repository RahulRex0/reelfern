import { TextReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js/lib/zip-core-native.js'
import { describe, expect, it } from 'vitest'
import { letterboxdZipBytes, parseLetterboxd } from '../src/shared/letterboxd'

async function archive(files: Record<string, string>, level = 6) {
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false, level })
  for (const [path, contents] of Object.entries(files)) await zip.add(path, new TextReader(contents))
  return zip.close()
}

const watched = 'Date,Name,Year,Letterboxd URI'
const ratings = `${watched},Rating`
const diary = `${ratings},Rewatch,Tags,Watched Date`
const film = '2025-04-30,"ഒരു, ""film""",2024,https://boxd.it/Xy4'
const list = `Letterboxd list export v7
Date,Name,Tags,URL,Description
2025-01-01,"May, June",,https://boxd.it/01,"private
description"

Position,Name,Year,URL,Description
1,On my list,2025,https://boxd.it/listFilm,notes
2,"ഒരു, ""film""",2024,https://boxd.it/Xy4,
3,On my list,2025,https://boxd.it/listFilm,
`

describe('Letterboxd ZIP import', () => {
  it('combines the current rating with the latest rewatch, without keeping private or deleted text', async () => {
    const zipped = await archive({
      'diary.csv': [
        diary,
        '2026-01-01,"ഒരു, ""film""",2024,https://boxd.it/diary2,1,Yes,secret,2025-12-30',
        '2025-01-02,"ഒരു, ""film""",2024,https://boxd.it/diary1,2,,secret,2024-12-30',
        '2025-01-02,Unrated now,2020,https://boxd.it/no,4,,,2024-12-26',
      ].join('\r\n'),
      'watched.csv': `${watched}\n${film}\n2026-05-06,Seen before,2019,https://boxd.it/abc`,
      'ratings.csv': `\uFEFF${ratings}\r\n${film},4.5\r\n`,
      'deleted/ratings.csv': `${ratings}\n2024-10-10,Deleted,1950,https://boxd.it/del,1`,
      'reviews.csv': 'private',
      'likes/films.csv': 'private',
      'reviews/ratings.csv': 'private',
      'other.zip': 'private',
    })
    const parsed = await parseLetterboxd(zipped)
    expect(parsed).toEqual({
      films: [
        {
          key: 'https://boxd.it/Xy4',
          name: 'ഒരു, "film"',
          year: 2024,
          score: 9,
          date: '2025-04-30',
          watched: true,
          watchedDate: '2025-12-30',
        },
        { key: 'https://boxd.it/abc', name: 'Seen before', year: 2019, watched: true },
        {
          key: 'https://boxd.it/no',
          name: 'Unrated now',
          year: 2020,
          watched: true,
          watchedDate: '2024-12-26',
        },
      ],
      lists: [],
      issues: [],
      skipped: 0,
    })
  })

  it('keeps a watchlist and custom list ordered and distinct from watching or rating a movie', async () => {
    const zipped = await archive(
      {
        'letterboxd-reviewer-2026-01-01/lists/films.csv': list,
        'letterboxd-reviewer-2026-01-01/watchlist.csv': `${watched}\n2026-01-01,On my watchlist,,https://boxd.it/future`,
        'letterboxd-reviewer-2026-01-01/ratings.csv': `${ratings}\n${film},0.5`,
      },
      0,
    )
    const result = await parseLetterboxd(zipped)
    expect(result.lists).toEqual([
      { name: 'Letterboxd Watchlist', watchlist: true, keys: ['https://boxd.it/future'] },
      { name: 'May, June', watchlist: false, keys: ['https://boxd.it/listFilm', 'https://boxd.it/Xy4'] },
    ])
    expect(result.films[0]).toMatchObject({ score: 1, watched: true })
    expect(result.films[1]).toEqual({ name: 'On my watchlist', year: null, key: 'https://boxd.it/future' })
    expect(result.films[2]).toEqual({ name: 'On my list', year: 2025, key: 'https://boxd.it/listFilm' })
    const core = await parseLetterboxd(zipped, { lists: false })
    expect(core.lists).toEqual([])
    expect(core.films).toEqual([result.films[0]])
  })

  it('keeps same-name TV lists separate and skips malformed optional lists', async () => {
    const result = await parseLetterboxd(
      await archive({
        'lists/first.csv': list,
        'lists/second.csv': list,
        'lists/invalid.csv': 'Unsupported format',
        'lists/drafts/ignored.csv': list,
      }),
    )
    expect(result.lists.map((l) => l.name)).toEqual(['May, June', 'May, June (2)'])
    expect(result.skipped).toBe(1)
    expect(result.films.every((f) => !f.watched && !f.score)).toBe(true)
  })

  it('accepts all half stars in reordered columns and rejects invalid scores and dates', async () => {
    const csv = [
      'Name,Rating,Date,Year',
      ...Array.from({ length: 10 }, (_, i) => `Movie ${i},${(i + 1) / 2},2024-02-29,1999`),
      'Invalid,0,2024-02-29,1999',
      'Invalid,2.25,2024-02-29,1999',
      'Invalid,6,2024-02-29,1999',
      'Invalid,5,2025-02-29,1999',
      'Invalid,5,2025-01-01,not a year',
    ].join('\n')
    const result = await parseLetterboxd(await archive({ 'ratings.csv': csv }))
    expect(result.films.map((f) => f.score)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(result.skipped).toBe(5)
    expect(result.issues).toHaveLength(5)
  })

  it('supports a diary-only archive with no film links and keeps newer ratings', async () => {
    const csv = [
      diary,
      '2025-04-20,Example,2021,,5,Yes,,2025-04-19',
      '2025-04-10,Example,2021,,2,,,2025-04-10',
    ].join('\n')
    const result = await parseLetterboxd(await archive({ 'diary.csv': csv }))
    expect(result.films).toHaveLength(1)
    expect(result.films[0]).toMatchObject({
      name: 'Example',
      score: 10,
      date: '2025-04-20',
      watchedDate: '2025-04-19',
    })
  })

  it('does not conflate different films with the same title, year and distinct identifiers', async () => {
    const csv = [ratings, `${film},1`, `${film.replace('Xy4', 'xyz')},5`].join('\n')
    const result = await parseLetterboxd(await archive({ 'ratings.csv': csv }))
    expect(result.films.map((f) => f.score)).toEqual([2, 10])
  })

  it('rejects wrong archives, malformed columns and duplicate source files', async () => {
    await expect(parseLetterboxd(new Uint8Array(0))).rejects.toThrow(/ZIP/)
    await expect(
      parseLetterboxd(await archive({ 'reviews.csv': ratings, 'deleted/ratings.csv': ratings })),
    ).rejects.toThrow(/No supported/)
    await expect(parseLetterboxd(await archive({ 'ratings.csv': watched }))).rejects.toThrow(
      /Invalid ratings/,
    )
    await expect(
      parseLetterboxd(await archive({ 'ratings.csv': ratings, 'Ratings.csv': ratings })),
    ).rejects.toThrow(/More than one/)
  })

  it('verifies actual bytes and rejects oversize or inconsistent archives before accepting titles', async () => {
    await expect(parseLetterboxd(new Uint8Array(letterboxdZipBytes + 1))).rejects.toThrow(/25 MiB/)
    const broken = await archive({ 'ratings.csv': `${ratings}\n${film},2` }, 0)
    const start = broken.findIndex(
      (value, i) => value === 68 && broken[i + 1] === 97 && broken[i + 2] === 116,
    )
    expect(start).toBeGreaterThan(0)
    broken[start + 10] ^= 1
    await expect(parseLetterboxd(broken)).rejects.toThrow(/ZIP/)
    const forged = await archive({ 'ratings.csv': `${ratings}\n${film},2` })
    const directory = forged.findIndex(
      (v, i) => v === 0x50 && forged[i + 1] === 0x4b && forged[i + 2] === 1 && forged[i + 3] === 2,
    )
    expect(directory).toBeGreaterThan(0)
    new DataView(forged.buffer).setUint32(directory + 24, 20 * 1024 * 1024, true)
    await expect(parseLetterboxd(forged)).rejects.toThrow(/16 MiB/)
  })
})
