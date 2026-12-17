import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Check, FileArchive, Search, Upload } from 'lucide-react'
import {
  letterboxdZipBytes,
  parseLetterboxd,
  type LetterboxdFilm,
  type LetterboxdExport,
} from '../shared/letterboxd'
import type { SearchResult } from '../shared/types'
import { api, useProfile } from './shared'

type List = { id: string; name: string; count: number; watchlist: boolean }
type Match = {
  id: string
  name: string
  year: number | null
  poster?: string
  director?: string
  runtime?: number
  release?: string
}
type Matches = { matches: Match[][] }
type Pick = { film: LetterboxdFilm; options: Match[]; match?: Match }
type Entry = { id: string; score?: number; date?: string; watchedDate?: string }
type Plan = { films: LetterboxdFilm[]; history: Set<string>; lists: LetterboxdExport['lists'] }
type Summary = { changed: number; processed: number; skipped: number; lists: number }
const perPage = 8

// Two export titles may resolve to one IMDb movie. Count the film once, using
// the latest watch independently of the date on its current rating.
function prepare(plan: Plan, picks: Pick[]) {
  const mapped = new Map<string, string>()
  const entries = new Map<string, Entry>()
  for (const { film, match } of picks) {
    if (!match) continue
    const id = match.id
    mapped.set(film.key, id)
    if (!plan.history.has(film.key)) continue
    const entry = entries.get(id) ?? { id }
    if (film.score && film.date && film.date > (entry.date ?? '')) {
      entry.score = film.score
      entry.date = film.date
    }
    if (film.watchedDate && film.watchedDate > (entry.watchedDate ?? '')) entry.watchedDate = film.watchedDate
    entries.set(id, entry)
  }
  const lists = plan.lists.map(({ name, keys, watchlist }) => ({
    name,
    watchlist,
    ids: [...new Set(keys.flatMap((key) => mapped.get(key) ?? []))],
  }))
  return { rows: [...entries.values()], lists }
}

export function Letterboxd({ changed }: { changed: () => void }) {
  const { post, run, busy, go } = useProfile()
  const [archive, setArchive] = useState<LetterboxdExport>()
  const [reading, setReading] = useState(false)
  const [drag, setDrag] = useState(false)
  const [saved, setSaved] = useState<List[]>()
  const [listError, setListError] = useState(false)
  const [ratings, setRatings] = useState(true)
  const [watches, setWatches] = useState(true)
  const [selected, setSelected] = useState<number[]>([])
  const [plan, setPlan] = useState<Plan>()
  const [picks, setPicks] = useState<Pick[]>([])
  const pause = useRef(false)
  const [matching, setMatching] = useState(false)
  const [problem, setProblem] = useState('')
  const [offset, setOffset] = useState(0)
  const [missing, setMissing] = useState(false)
  const [summary, setSummary] = useState<Summary>()
  const [progress, setProgress] = useState<Summary>()
  useEffect(() => {
    let active = true
    void api<{ lists: List[] }>('letterboxd/lists')
      .then(({ lists }) => {
        if (active) setSaved(lists)
      })
      .catch(() => {
        if (active) setListError(true)
      })
    return () => {
      active = false
      pause.current = true
    }
  }, [])

  const reset = () => {
    setPlan(undefined)
    setPicks([])
    setProblem('')
    setOffset(0)
    setMissing(false)
    setProgress(undefined)
  }
  async function read(files: File[]) {
    if (!files.length || busy) return
    setProblem('')
    if (files.length !== 1 || files[0].size > letterboxdZipBytes) {
      setProblem('Choose one Letterboxd ZIP up to 25 MiB.')
      return
    }
    await run(async () => {
      setReading(true)
      try {
        const data = await parseLetterboxd(new Uint8Array(await files[0].arrayBuffer()))
        setArchive(data)
        setSelected([])
        setRatings(true)
        setWatches(true)
      } catch (err) {
        setProblem(err instanceof Error ? err.message : 'Unable to read this export.')
      } finally {
        setReading(false)
      }
    })
  }
  const rated = archive?.films.filter((f) => f.score).length ?? 0
  const unrated = archive?.films.filter((f) => f.watched && !f.score).length ?? 0
  function selection(data: LetterboxdExport): Plan {
    const history = new Set(
      data.films.filter((f) => (f.score ? ratings : f.watched && watches)).map((f) => f.key),
    )
    const lists = data.lists.filter((_, i) => selected.includes(i))
    const keys = new Set([...history, ...lists.flatMap((l) => l.keys)])
    return { films: data.films.filter((f) => keys.has(f.key)), lists, history }
  }
  async function match(next: Plan) {
    setProblem('')
    if (!next.films.length) {
      setProblem('Choose at least one group of movies.')
      return
    }
    const existing = new Set((saved ?? []).map((l) => (l.watchlist ? 'watchlist' : `list:${l.name}`)))
    for (const l of next.lists) existing.add(l.watchlist ? 'watchlist' : `list:${l.name.normalize('NFC')}`)
    if (existing.size > 12) {
      setProblem('You can have up to 12 Letterboxd TV rows. Remove a saved row or choose fewer lists.')
      return
    }
    await run(async () => {
      setPlan(next)
      pause.current = false
      setMatching(true)
      const done = [...picks]
      try {
        while (done.length < next.films.length && !pause.current) {
          const batch = next.films.slice(done.length, done.length + 8)
          const { matches } = await post<Matches>('letterboxd/match', {
            films: batch.map(({ name, year }) => ({ name, year })),
          })
          batch.forEach((film, i) => {
            const options = matches[i]
            done.push({ film, options, match: options.length === 1 ? options[0] : undefined })
          })
          setPicks([...done])
        }
      } catch (err) {
        setProblem(err instanceof Error ? err.message : 'Matching paused.')
      } finally {
        setMatching(false)
      }
    })
  }
  const unresolved = picks.filter((p) => !p.match)
  const filtered = missing ? unresolved : picks
  const start = offset >= filtered.length ? Math.max(0, offset - perPage) : offset
  const review = plan && picks.length === plan.films.length ? prepare(plan, picks) : undefined
  async function save() {
    if (!review) return
    const { rows, lists } = review
    const tasks = lists.filter((l) => l.ids.length > 0)
    const totals = progress
      ? { ...progress }
      : { processed: 0, skipped: unresolved.length, changed: 0, lists: 0 }
    setProblem('')
    await run(async () => {
      try {
        setProgress({ ...totals })
        while (totals.processed < rows.length) {
          const films = rows.slice(totals.processed, totals.processed + 4000)
          const result = await post<{ changed: number }>('letterboxd/import', { films })
          totals.changed += result.changed
          totals.processed += films.length
          setProgress({ ...totals })
          changed()
        }
        for (const list of tasks.slice(totals.lists)) {
          const result = await post<{ lists: List[] }>('letterboxd/lists', list)
          setSaved(result.lists)
          totals.lists++
          setProgress({ ...totals })
        }
        setSummary({ ...totals })
        reset()
        setArchive(undefined)
      } catch (err) {
        setProblem(err instanceof Error ? err.message : 'Import paused. Try again.')
      }
    })
  }
  return (
    <div className="stack lb-import">
      {problem && (
        <div role="alert" className="warning">
          {problem}
        </div>
      )}
      {summary ? (
        <>
          <h2>Letterboxd import complete</h2>
          <p role="status">
            {summary.processed} library movies checked · {summary.changed} added or updated · {summary.lists}{' '}
            TV lists saved · {summary.skipped} skipped
          </p>
          <p className="small">
            Existing scores from other sources keep priority.{' '}
            {summary.changed > 0 && 'Your recommendations will update after the refresh.'}{' '}
            {summary.lists > 0 && 'If a new list is missing on TV, reinstall your existing private link.'}
          </p>
          <button type="button" className="primary" onClick={() => go('My rows')}>
            See my rows
          </button>
          <button type="button" onClick={() => setSummary(undefined)}>
            Choose another ZIP
          </button>
        </>
      ) : !archive ? (
        <>
          <div className="stack tight">
            <h2>Import from Letterboxd</h2>
            <p>
              On a computer, open{' '}
              <a href="https://letterboxd.com/settings/data/" target="_blank" rel="noreferrer">
                Letterboxd settings <ArrowUpRight size={15} />
              </a>{' '}
              and choose <b>Export your data</b>. Keep the ZIP intact.
            </p>
          </div>
          <label
            className={`drop${drag ? ' drag' : ''}`}
            onDragOver={(e) => {
              e.preventDefault()
              setDrag(true)
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDrag(false)
              void read([...e.dataTransfer.files])
            }}
          >
            <FileArchive className="big" />
            <span>{reading ? 'Reading your export…' : 'Drop your Letterboxd ZIP here'}</span>
            <span className="primary button">
              <Upload />
              Choose ZIP
            </span>
            <span className="small">One account export · up to 25 MiB</span>
            <input
              type="file"
              accept=".zip,application/zip,application/x-zip-compressed"
              aria-label="Choose Letterboxd ZIP"
              disabled={busy}
              onChange={(e) => {
                void read(Array.from(e.currentTarget.files ?? []))
                e.currentTarget.value = ''
              }}
            />
          </label>
          <p className="small">
            Your ZIP stays on this device. Pick what to import, check movie matches and confirm. Reviews and
            deleted files are ignored. Import a fresh ZIP whenever you want to update your library.
          </p>
        </>
      ) : !plan ? (
        <>
          <div className="stack tight">
            <h2>Choose what to import</h2>
            <p className="small">
              Ratings use ReelFern’s 10-point scale. A 4½-star film becomes 9/10. Watched films stay out of
              your recommendations.
            </p>
          </div>
          {rated > 0 && (
            <label className="line">
              <input type="checkbox" checked={ratings} onChange={(e) => setRatings(e.target.checked)} />
              Ratings · {rated}
            </label>
          )}
          {unrated > 0 && (
            <label className="line">
              <input type="checkbox" checked={watches} onChange={(e) => setWatches(e.target.checked)} />
              Watched without a rating · {unrated}
            </label>
          )}
          {archive.films.some((f) => f.watchedDate) && (
            <p className="small">Includes the latest diary date for selected films when available.</p>
          )}
          {archive.lists.length > 0 && (
            <div className="stack tight">
              <h3>Optional TV rows</h3>
              <p className="small">
                Anyone with your private TV link can see selected list names and movies. Importing a list
                alone won’t mark movies as watched. A saved list with the same name will be replaced.
              </p>
              <div className="stack lb-lists">
                {archive.lists.map((list, i) => (
                  <label className="line" key={list.name}>
                    <input
                      type="checkbox"
                      disabled={!saved || list.keys.length > 4000}
                      checked={selected.includes(i)}
                      onChange={(e) =>
                        setSelected(e.target.checked ? [...selected, i] : selected.filter((n) => n !== i))
                      }
                    />
                    {list.name} · {list.keys.length}
                    {list.keys.length > 4000 ? ' (4,000 maximum)' : ''}
                  </label>
                ))}
              </div>
            </div>
          )}
          {archive.skipped > 0 && (
            <details className="warning">
              <summary>{archive.skipped} skipped during file check</summary>
              <ul>
                {[...new Set(archive.issues)].map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
            </details>
          )}
          <p className="small">
            Matching sends selected titles and years to ReelFern and TMDB. No ratings or watch dates are saved
            until you confirm. Keep this tab open while matching.
          </p>
          <button
            type="button"
            className="primary"
            disabled={busy || (!selected.length && !(ratings && rated) && !(watches && unrated))}
            onClick={() => void match(selection(archive))}
          >
            Match movies
          </button>
        </>
      ) : !review ? (
        <>
          <h2>{matching ? 'Matching your movies…' : 'Matching paused'}</h2>
          <progress value={picks.length} max={plan.films.length} aria-label="Matching movies" />
          <p role="status">
            {picks.length} of {plan.films.length} checked · {picks.length - unresolved.length} matched
          </p>
          {matching ? (
            <button
              type="button"
              onClick={() => {
                pause.current = true
              }}
            >
              Pause matching
            </button>
          ) : (
            <button type="button" className="primary" disabled={busy} onClick={() => void match(plan)}>
              Resume matching
            </button>
          )}
        </>
      ) : (
        <>
          <div className="stack tight">
            <h2>Review Letterboxd matches</h2>
            <p role="status">
              {picks.length - unresolved.length} matched · {unresolved.length} unmatched
            </p>
            <p className="small">
              Unmatched movies will be skipped. Choose a different match if needed. A movie counts once even
              when it appears in several files.
            </p>
          </div>
          {unresolved.length > 0 && (
            <label className="line">
              <input
                type="checkbox"
                checked={missing}
                onChange={(e) => {
                  setMissing(e.target.checked)
                  setOffset(0)
                }}
              />
              Only show unmatched movies
            </label>
          )}
          {filtered.slice(start, start + perPage).map((p) => (
            <MovieChoice
              key={p.film.key}
              pick={p}
              history={plan.history.has(p.film.key)}
              locked={!!progress}
              choose={(value) => {
                setPicks(picks.map((item) => (item === p ? { ...item, match: value } : item)))
                if (missing && unresolved.length === 1 && value) {
                  setMissing(false)
                  setOffset(0)
                }
              }}
            />
          ))}
          {filtered.length > perPage && (
            <div className="between wrapline">
              <button type="button" disabled={busy || start === 0} onClick={() => setOffset(start - perPage)}>
                Previous
              </button>
              <span className="small">
                {start + 1}–{Math.min(filtered.length, start + perPage)} of {filtered.length}
              </span>
              <button
                type="button"
                disabled={busy || start + perPage >= filtered.length}
                onClick={() => setOffset(start + perPage)}
              >
                Next
              </button>
            </div>
          )}
          <div className="sync-details stack tight">
            <b>
              {review.rows.filter((r) => r.score).length} ratings ·{' '}
              {review.rows.filter((r) => !r.score).length} unrated watches
            </b>
            {review.lists.map((l) => (
              <span key={l.name}>
                {l.name} · {l.ids.length ? `${l.ids.length} movies` : 'No matches, list skipped'}
              </span>
            ))}
            <p className="small">
              Manual, IMDb and Trakt ratings keep priority. Newer Letterboxd ratings update earlier ones.
              Importing again won’t delete missing movies.
            </p>
          </div>
          {progress && (
            <p role="status">
              Saved {progress.processed} of {review.rows.length} movies and {progress.lists} TV lists.
            </p>
          )}
          <button
            type="button"
            className="primary"
            disabled={busy || (!review.rows.length && !review.lists.some((l) => l.ids.length))}
            onClick={() => void save()}
          >
            {progress ? 'Resume import' : 'Import to ReelFern'}
          </button>
        </>
      )}
      {archive && !busy && (
        <div className="between wrapline">
          {plan && !progress && (
            <button type="button" className="plain" onClick={reset}>
              Change selection
            </button>
          )}
          <button
            type="button"
            className="plain"
            onClick={() => {
              reset()
              setArchive(undefined)
            }}
          >
            {progress ? 'Close import' : 'Cancel'}
          </button>
        </div>
      )}
      {listError && <p role="alert">Couldn’t load saved TV rows. Reopen Letterboxd to try again.</p>}
      {!archive && !!saved?.length && (
        <div className="stack tight">
          <h3>Letterboxd TV rows</h3>
          {saved.map((l) => (
            <div className="between wrapline" key={l.id}>
              <span>
                {l.name} · {l.count}
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (confirm(`Remove “${l.name}” from your TV rows? Your library will stay the same.`))
                    void run(async () =>
                      setSaved((await post<{ lists: List[] }>('letterboxd/lists', { remove: l.id })).lists),
                    )
                }}
              >
                Remove row
              </button>
            </div>
          ))}
          <p className="small">
            The watchlist hides watched movies. Custom lists keep them. Hidden movies stay out of every row.
          </p>
        </div>
      )}
    </div>
  )
}

function MovieChoice({
  pick,
  history,
  locked,
  choose,
}: {
  pick: Pick
  history: boolean
  locked: boolean
  choose: (m?: Match) => void
}) {
  const { busy, run, post } = useProfile()
  const { film, match, options } = pick
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState(film.name.slice(0, 100))
  const [results, setResults] = useState<SearchResult[]>()
  const [error, setError] = useState('')
  const select = (m?: Match) => {
    choose(m)
    setOpen(false)
    setError('')
  }
  return (
    <div className="lb-movie stack tight">
      <div className="between wrapline">
        <div className="stack tight">
          <strong>
            {film.name} {film.year && `(${film.year})`}
          </strong>
          <span className="small">
            {history ? (film.score ? `${film.score}/10` : 'Watched') : 'List only'}
            {history && film.watchedDate ? ` · ${film.watchedDate}` : ''}
          </span>
          {match ? (
            <span className="line accent">
              <Check size={16} />
              {match.name} · {match.year} · {match.id}
            </span>
          ) : (
            <span className="small">
              {options.length > 1
                ? `${options.length} movies share this title and year. Choose one or leave it out.`
                : 'No match selected'}
            </span>
          )}
        </div>
        {!locked && (
          <button type="button" disabled={busy} onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? 'Close' : match ? 'Change' : options.length > 1 ? 'Choose match' : 'Find match'}
          </button>
        )}
      </div>
      {open && !locked && (
        <>
          {options.map((o) => (
            <button
              key={o.id}
              type="button"
              className="search-result"
              disabled={busy}
              onClick={() => select(o)}
            >
              {o.poster && <img src={o.poster} width="46" height="69" alt="" />}
              <span className="search-meta">
                <strong>
                  {o.name} ({o.year})
                </strong>
                {o.director && <span>Directed by {o.director}</span>}
                <small>
                  {[o.release, o.runtime ? `${o.runtime} min` : '', o.id].filter(Boolean).join(' · ')}
                </small>
              </span>
            </button>
          ))}
          <form
            className="line wrapline"
            onSubmit={(e) => {
              e.preventDefault()
              void run(async () => {
                setError('')
                setResults(undefined)
                const answer = await api<{ results: SearchResult[] }>(
                  `search?q=${encodeURIComponent(query.trim())}`,
                )
                setResults(answer.results)
              })
            }}
          >
            <input
              aria-label="Search by movie title or IMDb ID"
              maxLength={100}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button type="submit" disabled={busy || query.trim().length < 2}>
              <Search /> Search
            </button>
          </form>
          {results && !results.length && (
            <p className="small">No results. Try another title or an IMDb ID.</p>
          )}
          {error && <p role="alert">{error}</p>}
          {results?.map((r) => (
            <button
              key={r.tmdb}
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const answer = await post<Matches>('letterboxd/match', {
                    films: [{ name: film.name, year: film.year, tmdb: r.tmdb }],
                  })
                  const chosen = answer.matches[0][0]
                  if (chosen) select(chosen)
                  else setError('No IMDb ID available for that movie. Try another match.')
                })
              }
            >
              {r.poster && <img src={r.poster} alt="" width="36" height="54" />}
              {r.name} · {r.release?.slice(0, 4)} · {r.language}
            </button>
          ))}
          {match && (
            <button type="button" disabled={busy} onClick={() => select(undefined)}>
              Skip this movie
            </button>
          )}
        </>
      )}
    </div>
  )
}
