import Papa from 'papaparse'
import type { Kind, LibraryItem, Rating } from './types'

export const fileBytes = 10 * 1024 * 1024
export const chunkSize = 40
const columns = ['Const', 'Your Rating', 'Date Rated', 'Title Type'] as const
const maxRows = 4000
export const imdbPattern = /^tt[0-9]{7,10}$/

function category(type: string): Kind {
  switch (type.toLowerCase().replace(/[\s_-]/g, '')) {
    case 'movie':
    case 'tvmovie':
      return 'movie'
    case 'tvseries':
    case 'tvminiseries':
    case 'series':
      return 'series'
    case 'tvepisode':
    case 'episode':
      return 'episode'
    default:
      return 'other'
  }
}

function problem(row: Rating, type: string) {
  if (!imdbPattern.test(row.id)) return 'expected an IMDb title ID such as tt0000001 in Const'
  if (!Number.isInteger(row.score) || row.score < 1 || row.score > 10)
    return 'Your Rating must be a whole number from 1 to 10'
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(row.date) ||
    !Number.isFinite(Date.parse(row.date)) ||
    new Date(row.date).toISOString().slice(0, 10) !== row.date
  )
    return 'use a valid date in YYYY-MM-DD format'
  if (!type) return 'Title Type is missing'
  return null
}

export function parseRatings(csv: string) {
  const { data, errors } = Papa.parse<string[]>(csv.replace(/^\uFEFF/, ''), {
    delimiter: ',',
    skipEmptyLines: 'greedy',
  })
  if (errors.length)
    throw new Error(`CSV formatting error. ${errors[0].message}. Re-export from IMDb and try again.`)
  const headers = data.shift()?.map((s) => s.trim()) ?? []
  const positions = columns.map((name) => {
    const index = headers.indexOf(name)
    if (index === -1) throw new Error(`Missing “${name}” column. Choose an IMDb ratings export.`)
    if (headers.lastIndexOf(name) !== index)
      throw new Error(`More than one “${name}” column. Remove duplicates before importing.`)
    return index
  })
  const titleColumn = headers.indexOf('Title')
  if (!data.length) throw new Error('No ratings found. Choose an export that contains at least one rating.')
  if (data.length > maxRows)
    throw new Error(
      'Over 4,000 records. Split into smaller files with the same headers. No ratings were sent.',
    )

  const latest = new Map<string, { rating: Rating; title: string; conflict: boolean }>()
  const issues: string[] = []
  let invalid = 0
  let duplicate = 0
  for (const [index, record] of data.entries()) {
    const [id, raw, date, type] = positions.map((column) => record[column]?.trim() ?? '')
    const rating: Rating = {
      id,
      score: /^(?:[1-9]|10)$/.test(raw) ? Number(raw) : NaN,
      date,
      kind: category(type),
    }
    const error =
      record.length === headers.length ? problem(rating, type) : 'column count differs from the header'
    if (error) {
      issues.push(`Record ${index + 1} — ${error}.`)
      invalid++
      continue
    }
    const previous = latest.get(id)
    if (previous) {
      duplicate++
      if (previous.rating.date > date) continue
      if (previous.rating.date === date) {
        if (previous.rating.score !== rating.score || previous.rating.kind !== rating.kind)
          previous.conflict = true
        continue
      }
    }
    latest.set(id, { rating, title: record[titleColumn]?.trim() || id, conflict: false })
  }
  const ratings: Rating[] = []
  const names = new Map<string, string>()
  const counts = { movie: 0, series: 0, episode: 0, other: 0 }
  let conflict = 0
  for (const { rating, title, conflict: ambiguous } of latest.values()) {
    if (ambiguous) {
      issues.push(
        `${rating.id} — conflicting scores or title types on ${rating.date}. Keep one and import again.`,
      )
      conflict++
    } else {
      ratings.push(rating)
      names.set(rating.id, title)
      counts[rating.kind]++
    }
  }
  return { ratings, names, counts, issues, invalid, duplicate, conflict, total: data.length }
}

export type CsvResults = ReturnType<typeof parseRatings>

// The server is authoritative, particularly when a manual override hides an older source score.
export function compareRatings(ratings: Rating[], existing: LibraryItem[]) {
  const library = new Map(existing.map((item) => [item.id, item]))
  const summary = { added: 0, changed: 0, duplicate: 0, conflict: 0, manual: 0 }
  for (const row of ratings) {
    const saved = library.get(row.id)
    if (saved?.source === 'manual') summary.manual++
    else if (!saved?.date || saved.score === null || saved.source === 'trakt' || saved.source === 'imdb')
      summary.added++
    else if (
      saved.date > row.date ||
      (saved.date === row.date && saved.score === row.score && saved.kind === row.kind)
    )
      summary.duplicate++
    else if (saved.date === row.date) summary.conflict++
    else summary.changed++
  }
  return summary
}
