import type { FileEntry } from '@zip.js/zip.js/lib/zip-core-native.js'
import Papa from 'papaparse'

export interface LetterboxdFilm {
  key: string
  name: string
  year: number | null
  score?: number
  date?: string
  watched?: boolean
  watchedDate?: string
}

export interface LetterboxdExport {
  films: LetterboxdFilm[]
  lists: { name: string; keys: string[]; watchlist: boolean }[]
  issues: string[]
  skipped: number
}

export const letterboxdZipBytes = 25 * 1024 * 1024
const maxExtracted = 16 * 1024 * 1024
const maxFilms = 20_000
const sources = ['ratings.csv', 'watched.csv', 'diary.csv', 'watchlist.csv', 'list'] as const
type Source = (typeof sources)[number]

class ImportError extends Error {}

function validDate(value: string) {
  return (
    /^\d{4}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  )
}

function sourceFor(filename: string) {
  // Account exports have these files at the root. Allow a single named export folder too.
  const path = filename.toLowerCase().replace(/^letterboxd-[^/]+\//, '')
  if (/^lists\/[^/\\]+\.csv$/.test(path)) return 'list'
  return sources.find((name) => name !== 'list' && name === path)
}

function readCSV(
  csv: string,
  source: Source,
  fallback: string,
  includeScores: boolean,
  skip: (message: string) => void,
) {
  const list = source === 'list' || source === 'watchlist.csv'
  let name = source === 'watchlist.csv' ? 'Letterboxd Watchlist' : fallback
  const films: LetterboxdFilm[] = []
  let header: string[] | undefined
  let metadataName = -1
  let line = 0
  const invalid = () => new ImportError(`Invalid ${source} format. Choose an original Letterboxd export.`)
  Papa.parse<string[]>(csv, {
    delimiter: ',',
    fastMode: false,
    skipEmptyLines: 'greedy',
    step({ data, errors }) {
      if (++line > 100_000) throw new ImportError('Too many rows in a Letterboxd file.')
      if (errors.length || data.length > 100) throw invalid()
      if (!header) {
        const columns = data.map((value) => value.trim().toLowerCase().replaceAll(' ', ''))
        if (columns.includes('name') && columns.includes('year')) {
          header = columns
          if (new Set(header).size !== header.length) throw invalid()
          if (source === 'ratings.csv' && !(header.includes('date') && header.includes('rating')))
            throw invalid()
        } else if (source === 'list' && line <= 5) {
          // Custom lists start with a version line and a separate metadata table.
          if (metadataName >= 0) name = data[metadataName]?.trim() || fallback
          metadataName = columns.indexOf('name')
        } else throw invalid()
        return
      }
      const columns = header
      const get = (column: string) => data[columns.indexOf(column)]?.trim() ?? ''
      const title = get('name').replace(/\s+/g, ' ')
      const year = get('year')
      const issue = (problem: string) => skip(`${source}, row ${line} — ${problem}.`)
      if (
        data.length !== header.length ||
        !title ||
        /\p{Cc}/u.test(title) ||
        title.length > 200 ||
        (year && !/^(18|19|20|21)\d\d$/.test(year))
      ) {
        return issue('check the title, year and number of columns')
      }
      const uri = get('letterboxduri') || get('url')
      // Never visit export URLs or keep review/diary links as movie identifiers.
      const key = /^https?:\/\/(?:boxd\.it\/[a-zA-Z0-9]+|letterboxd\.com\/film\/[^/?#]+)\/?$/.test(uri)
        ? uri.replace(/\/$/, '')
        : ''
      const film: LetterboxdFilm = { key, name: title, year: year ? Number(year) : null }
      if (!list) film.watched = true
      if (source === 'diary.csv' && get('watcheddate')) {
        const watched = get('watcheddate')
        if (!validDate(watched)) return issue('invalid watched date')
        film.watchedDate = watched
      }
      if (source === 'ratings.csv' || (source === 'diary.csv' && includeScores && get('rating'))) {
        const rating = get('rating')
        const date = get('date') || film.watchedDate || ''
        if (!/^(?:0\.5|[1-4](?:\.[05])?|5(?:\.0)?)$/.test(rating) || !validDate(date))
          return issue('invalid rating or rating date')
        film.score = Number(rating) * 2
        film.date = date
      }
      films.push(film)
    },
  })
  if (!header && line) throw invalid()
  return { films, name }
}

// ReelFern identifies TV lists by name. Avoid collisions after trimming and shortening.
function uniqueListName(input: string, names: Set<string>) {
  const base =
    input
      .normalize('NFC')
      .replace(/[\p{Cc}\s]+/gu, ' ')
      .trim() || 'Letterboxd list'
  const chars = Array.from(base)
  let name = chars.slice(0, 100).join('').trimEnd()
  for (let index = 2; names.has(name); index++) {
    const suffix = ` (${index})`
    name =
      chars
        .slice(0, 100 - suffix.length)
        .join('')
        .trimEnd() + suffix
  }
  names.add(name)
  return name
}

export async function parseLetterboxd(
  bytes: Uint8Array,
  { lists = true }: { lists?: boolean } = {},
): Promise<LetterboxdExport> {
  if (bytes.length > letterboxdZipBytes) throw new ImportError('This Letterboxd ZIP exceeds 25 MiB.')
  // Lazy-load native ZIP support only on file selection, without remote assets or worker scripts.
  const { ZipReader, Uint8ArrayReader, Uint8ArrayWriter } = await import(
    '@zip.js/zip.js/lib/zip-core-native.js'
  )
  const reader = new ZipReader(new Uint8ArrayReader(bytes), {
    useWebWorkers: false,
    checkCrc32: true,
    checkOverlappingEntry: true,
    strictness: 'strict',
  })
  const result: LetterboxdExport = { films: [], lists: [], issues: [], skipped: 0 }
  const skip = (message: string) => {
    result.skipped++
    if (result.issues.length < 10) result.issues.push(message)
  }
  const films = new Map<string, LetterboxdFilm>()
  const byTitle = new Map<string, string | null>()
  const entries = new Map<Source, FileEntry[]>()
  const names = new Set<string>()
  let count = 0
  let remaining = maxExtracted
  try {
    for await (const entry of reader.getEntriesGenerator()) {
      if (++count > 4096) throw new ImportError('Too many files in the ZIP.')
      if (entry.directory) continue
      const source = sourceFor(entry.filename)
      if (!source || (!lists && (source === 'list' || source === 'watchlist.csv'))) continue
      const files = entries.get(source) ?? []
      if (source !== 'list' && files.length) throw new ImportError(`More than one ${source} in the ZIP.`)
      if (files.length >= 250) {
        skip('Skipped an extra list. Up to 250 custom lists are supported.')
        continue
      }
      files.push(entry)
      entries.set(source, files)
    }
    // Current ratings override any historic diary ratings, even if the film is now unrated.
    for (const source of sources) {
      for (const entry of entries.get(source) ?? []) {
        const list = source === 'list' || source === 'watchlist.csv'
        // zip.js enforces the declared size against actual decoded bytes while streaming.
        if (entry.uncompressedSize > remaining) {
          if (!list) throw new ImportError('Letterboxd CSV files exceed 16 MiB uncompressed.')
          skip('Skipped a list that would exceed the 16 MiB uncompressed limit.')
          continue
        }
        remaining -= entry.uncompressedSize
        const csv = new TextDecoder('utf-8', { fatal: true }).decode(
          await entry.getData(new Uint8ArrayWriter()),
        )
        const fallback = entry.filename.split('/').pop()?.slice(0, -4) || 'Letterboxd list'
        let parsed: ReturnType<typeof readCSV>
        try {
          parsed = readCSV(csv, source, fallback, !entries.has('ratings.csv'), skip)
        } catch (error) {
          if (!list || !(error instanceof ImportError)) throw error
          skip('Skipped a list with unsupported CSV formatting.')
          continue
        }
        const keys = new Set<string>()
        for (const film of parsed.films) {
          const title = `title:${film.name.toLowerCase()}:${film.year ?? ''}`
          const known = byTitle.get(title)
          // A diary URL can identify the entry rather than the film. Reuse a unique film match.
          if (known === null && !film.key) {
            skip(`${source} — ambiguous title and year.`)
            continue
          }
          if (known && (!film.key || known === title || (source === 'diary.csv' && !films.has(film.key)))) {
            film.key = known
          }
          film.key ||= title
          const existing = films.get(film.key)
          if (!existing) {
            if (films.size >= maxFilms) {
              if (!list) throw new ImportError('This export exceeds 20,000 distinct films.')
              skip('Skipped additional list titles above the 20,000-film limit.')
              continue
            }
            films.set(film.key, film)
          } else {
            if (film.watched) existing.watched = true
            if (film.watchedDate && film.watchedDate > (existing.watchedDate ?? ''))
              existing.watchedDate = film.watchedDate
            if (film.date && film.date > (existing.date ?? '')) {
              existing.score = film.score
              existing.date = film.date
            } else if (film.date && film.date === existing.date && film.score !== existing.score) {
              skip(`${source} — conflicting same-day rating. Kept the first.`)
            }
          }
          byTitle.set(title, known !== undefined && known !== film.key ? null : film.key)
          if (list) keys.add(film.key)
        }
        if (keys.size)
          result.lists.push({
            name: uniqueListName(parsed.name, names),
            keys: [...keys],
            watchlist: source === 'watchlist.csv',
          })
      }
    }
  } catch (error) {
    if (error instanceof ImportError) throw error
    throw new ImportError('Could not read this ZIP. Choose an intact, unencrypted Letterboxd export.')
  } finally {
    await reader.close()
  }
  if (!films.size) throw new ImportError('No supported movies found. Choose a Letterboxd account ZIP.')
  result.films = [...films.values()]
  return result
}
