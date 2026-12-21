import { useEffect, useState } from 'react'
import { ArrowRight, ArrowUpRight, ArrowLeft, Check, FileUp, Search, Star, Upload, X } from 'lucide-react'
import { parseRatings, compareRatings, chunkSize, fileBytes, type CsvResults } from '../shared/csv'
import type { LibraryItem, SearchResult, TraktCheck, TraktCheckResult } from '../shared/types'
import {
  api,
  dateLabel,
  ratingSources,
  RequestError,
  useProfile,
  type GoOptions,
  type RatingSource,
} from './shared'
import { Letterboxd } from './letterboxd'
import { HistoryConnection } from './history'
import { PopularMovies } from './popular'
import type { QuickRatings } from './quick-ratings'
import './library.css'

interface Page {
  items: LibraryItem[]
  total: number
}
type Counts = ReturnType<typeof compareRatings>
type Batch = CsvResults & {
  batch: string
  expected: Counts
  done: number
  result: Counts
  complete: boolean
}
export function Ratings({
  quick,
  target,
}: {
  quick: QuickRatings
  target?: (GoOptions & { nonce: number }) | null
}) {
  const { status, busy, go } = useProfile()
  const [source, setSource] = useState<RatingSource>(target?.source ?? 'IMDb CSV')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!target) return
    if (target.source) setSource(target.source)
    if (target.focus === 'popular') {
      requestAnimationFrame(() => {
        const heading = document.getElementById('popular-movies-heading')
        heading?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        heading?.focus({ preventScroll: true })
      })
    }
  }, [target])
  const history = source === 'Nuvio' || source === 'Stremio'
  const rows = () => go('My rows')
  const update = () => setRevision((n) => n + 1)
  return (
    <>
      <div className="split ratings-split">
        <div className="panel stack">
          <div className="switch rating-sources">
            {ratingSources.map((item) => (
              <button
                aria-pressed={source === item}
                key={item}
                type="button"
                disabled={busy}
                onClick={() => setSource(item)}
              >
                {item}
              </button>
            ))}
          </div>
          <div className="stack" hidden={source !== 'IMDb CSV'}>
            <Uploader changed={update} />
          </div>
          {source === 'Letterboxd' && <Letterboxd changed={update} />}
          {source === 'IMDb profile' && <Imdb choose={() => setSource('IMDb CSV')} />}
          {history && <HistoryConnection key={source} source={source} changed={update} />}
          {source === 'Manual' && <Manual changed={update} />}
          {source === 'Trakt' && <Trakt changed={update} />}
        </div>
        <aside className="stack side">
          <PopularMovies externalRevision={revision} quick={quick} />
        </aside>
      </div>
      <button type="button" className="primary preview-rows-cta" disabled={busy} onClick={rows}>
        Preview my rows <ArrowRight />
      </button>
      <Library revision={revision} changed={update} />
      {status.removals.length > 0 && source !== 'Trakt' && (
        <button type="button" disabled={busy} onClick={() => setSource('Trakt')}>
          Review missing Trakt ratings
        </button>
      )}
    </>
  )
}

function Uploader({ changed }: { changed: () => void }) {
  const { run, busy, post, go } = useProfile()
  const [dragging, setDragging] = useState(false)
  const [upload, setUpload] = useState<Batch>()
  const [offset, setOffset] = useState(0)
  const [reading, setReading] = useState(false)
  const [uploading, setUploading] = useState(false)

  async function read(files: File[]) {
    if (!files.length || busy) return
    await run(async () => {
      if (files.length !== 1) throw new Error('Choose one CSV file at a time.')
      const file = files[0]
      if (file.size > fileBytes)
        throw new Error(
          'This CSV exceeds 10 MiB. Split the export into smaller files and repeat the headers.',
        )
      setReading(true)
      try {
        const data = parseRatings(await file.text())
        const saved: LibraryItem[] = []
        // Compare locally against the existing library. No data from the chosen file
        // (including title IDs) goes to the server until the user confirms.
        let expectedTotal = 1
        while (data.ratings.length && saved.length < expectedTotal) {
          const page = await api<Page>(`library?offset=${saved.length}`)
          if (!page.items.length && page.total > saved.length)
            throw new Error('The library changed. Choose the file again.')
          saved.push(...page.items)
          expectedTotal = page.total
        }
        setOffset(0)
        setUpload({
          ...data,
          batch: crypto.randomUUID(),
          expected: compareRatings(data.ratings, saved),
          done: 0,
          result: { added: 0, changed: 0, duplicate: 0, conflict: 0, manual: 0 },
          complete: false,
        })
      } finally {
        setReading(false)
      }
    })
  }

  async function submit(current: Batch) {
    const total = Math.ceil(current.ratings.length / chunkSize)
    let result = current.result
    await run(async () => {
      setUploading(true)
      try {
        for (let i = current.done; i < total; i++) {
          const payload = {
            batch: current.batch,
            index: i,
            total,
            ratings: current.ratings.slice(i * chunkSize, (i + 1) * chunkSize),
          }
          const part = await post<Batch['result'] & { complete: boolean }>('import', payload)
          result = {
            added: result.added + part.added,
            changed: result.changed + part.changed,
            duplicate: result.duplicate + part.duplicate,
            conflict: result.conflict + part.conflict,
            manual: result.manual + (part.manual ?? 0),
          }
          if (i + 1 === total && !part.complete)
            throw new Error('Import incomplete. Retry to verify the remaining records.')
          setUpload({ ...current, done: i + 1, result, complete: part.complete && i + 1 === total })
        }
        changed()
      } finally {
        setUploading(false)
      }
    })
  }
  if (!upload)
    return (
      <>
        <div>
          <h2>Import your IMDb ratings</h2>
          <p className="small">Check your scores on this device before sending them.</p>
        </div>
        <label
          className={`drop${dragging ? ' drag' : ''}`}
          onDragOver={(e) => {
            e.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            void read(Array.from(event.dataTransfer.files))
          }}
        >
          <FileUp className="big" />
          <span>{reading ? 'Checking your file…' : 'Drop your ratings CSV here'}</span>
          <span className="primary button">
            <Upload />
            Choose CSV
          </span>
          <span className="small">10 MiB or 4,000 records maximum</span>
          <input
            type="file"
            accept=".csv,text/csv"
            aria-label="Choose CSV"
            disabled={busy}
            onChange={(event) => {
              void read(Array.from(event.currentTarget.files ?? []))
              event.currentTarget.value = ''
            }}
          />
        </label>
        <p className="small">
          Newer scores replace earlier CSV ratings. Ratings you enter in ReelFern are never overwritten by
          uploads. Series, episodes and other titles stay separate from your movie recommendations.
        </p>
        <details className="helper-tip">
          <summary>How to export from IMDb</summary>
          <ol className="guide">
            <li>
              Open{' '}
              <a href="https://www.imdb.com/list/ratings/" target="_blank" rel="noreferrer">
                Your Ratings <ArrowUpRight />
              </a>{' '}
              on IMDb.
            </li>
            <li>
              Select <b>Export</b>. When it’s ready, save the CSV to your computer or the Files app on iPhone.
            </li>
            <li>Review your scores here and confirm the import.</li>
          </ol>
          <p className="small">
            Request a fresh export for each update. ReelFern never asks for your IMDb password.
          </p>
        </details>
      </>
    )
  const { ratings, names, counts, complete, expected, done, result, issues } = upload
  const stats = complete ? result : expected
  const total = Math.ceil(ratings.length / chunkSize)
  return (
    <>
      <h2>{complete ? 'Import complete' : 'Review your ratings'}</h2>
      <div className="stats">
        <span>
          <b>{stats.added}</b> new
        </span>
        <span>
          <b>{stats.changed}</b> changed
        </span>
        <span>
          <b>{stats.duplicate + upload.duplicate}</b> duplicate
        </span>
        <span>
          <b>{upload.invalid}</b> invalid
        </span>
        <span>
          <b>{upload.conflict + stats.conflict}</b> conflicts
        </span>
        <span>
          <b>{ratings.length - counts.movie}</b> non-movie
        </span>
        {stats.manual > 0 && (
          <span>
            <b>{stats.manual}</b> kept
          </span>
        )}
      </div>
      <p className="small">
        {counts.movie} movie{counts.movie !== 1 && 's'} · {counts.series} series · {counts.episode} episode
        {counts.episode !== 1 && 's'} · {counts.other} other.{' '}
        {stats.manual > 0 &&
          `${stats.manual} existing ReelFern rating${stats.manual === 1 ? '' : 's'} kept unchanged. `}
        {complete
          ? 'See scored and unresolved totals above as movie matching progresses.'
          : 'Counts are estimates until import. Only IDs, dates, personal scores and title types are sent.'}
      </p>
      {stats.conflict > 0 && (
        <p className="warning">
          Conflicting same-day ratings keep the saved score. Use a manual rating to override it.
        </p>
      )}
      {issues.length > 0 && (
        <details className="warning" open>
          <summary>{issues.length} issues · affected records skipped</summary>
          <ul className="issues">
            {issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        </details>
      )}
      {!complete && ratings.length > 0 && (
        <>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Date rated</th>
                  <th>Score</th>
                </tr>
              </thead>
              <tbody>
                {ratings.slice(offset, offset + 10).map((r) => (
                  <tr key={r.id}>
                    <td>
                      {names.get(r.id)} <small>{r.kind}</small>
                    </td>
                    <td>{r.date}</td>
                    <td>{r.score}/10</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pager offset={offset} total={ratings.length} step={10} change={setOffset} />
          {(done > 0 || uploading) && (
            <label className="stack tight">
              Uploaded {done} of {total} batches
              <progress value={done} max={total} />
            </label>
          )}
          <p className="small">
            Keep this tab open until upload finishes. Movie matching continues in the background.
          </p>
        </>
      )}
      <div className="line wrapline">
        {complete ? (
          <button type="button" disabled={busy} className="primary" onClick={() => go('My rows')}>
            See my rows <ArrowRight />
          </button>
        ) : (
          ratings.length > 0 && (
            <button type="button" className="primary" disabled={busy} onClick={() => void submit(upload)}>
              <Check />
              {done ? 'Resume import' : `Import ${ratings.length} rating${ratings.length === 1 ? '' : 's'}`}
            </button>
          )
        )}
        <button type="button" disabled={busy} onClick={() => setUpload(undefined)}>
          {complete ? 'Import another file' : 'Choose another file'}
        </button>
      </div>
    </>
  )
}

function Imdb({ choose }: { choose: () => void }) {
  const { status, busy, post, run } = useProfile()
  const [value, setValue] = useState(status.imdb ?? '')
  useEffect(() => {
    setValue(status.imdb ?? '')
  }, [status.imdb])
  return (
    <>
      <div>
        <h2>Automatic IMDb sync unavailable</h2>
        <p>
          IMDb hasn’t authorized direct ratings access for this service. Saving a profile ID only records a
          reference.
        </p>
      </div>
      <button className="primary" type="button" disabled={busy} onClick={choose}>
        <Upload />
        Import CSV instead
      </button>
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault()
          const id = value.trim()
          if (!id) return
          void run(async () => {
            const { imdb } = await post<{ imdb: string | null }>('imdb', { id })
            setValue(imdb ?? '')
          }, 'IMDb reference saved. Automatic IMDb sync unavailable.')
        }}
      >
        <label className="stack tight">
          Profile ID or URL
          <input
            value={value}
            required
            maxLength={1024}
            onChange={(e) => setValue(e.target.value)}
            placeholder="p.…, ur… or IMDb profile link"
          />
        </label>
        <div className="line wrapline">
          <button type="submit" disabled={busy || !value.trim()}>
            Save reference
          </button>
          {status.imdb && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await post('imdb', { id: '' })
                  setValue('')
                }, 'Reference removed.')
              }
            >
              Clear ID
            </button>
          )}
        </div>
      </form>
    </>
  )
}

function Manual({ changed }: { changed: () => void }) {
  const { status, busy, post, run, signOut } = useProfile()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchResult[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [searchedQuery, setSearchedQuery] = useState('')
  const [picked, setPicked] = useState<SearchResult | null>(null)
  const [id, setId] = useState('')
  const [score, setScore] = useState('')
  const trimmed = query.trim()

  useEffect(() => {
    if (!status.tmdb || picked || trimmed.length < 2) {
      setSearching(false)
      return
    }
    let current = true
    setSearching(true)
    setSearchError('')
    const timer = window.setTimeout(() => {
      void api<{ results: SearchResult[] }>(`search?q=${encodeURIComponent(trimmed)}`)
        .then((data) => {
          if (!current) return
          setResults(data.results)
          setSearchedQuery(trimmed)
          setSearching(false)
        })
        .catch((err) => {
          if (!current) return
          if (err instanceof RequestError && err.code === 401) {
            signOut()
            return
          }
          setResults([])
          setSearchedQuery(trimmed)
          setSearchError(err instanceof Error ? err.message : 'Unable to search movies right now.')
          setSearching(false)
        })
    }, 250)
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [trimmed, picked, status.tmdb, signOut])

  function choose(movie: SearchResult) {
    setPicked(movie)
    setId(movie.id ?? '')
    setResults([])
    setSearchError('')
    setSearchedQuery('')
  }

  function clearPicked() {
    setPicked(null)
    setId('')
  }

  return (
    <>
      <h2>Rate a movie</h2>
      {!picked && (
        <div className="stack tight movie-search">
          <label className="stack tight">
            Search movies
            <span className="region-search">
              <Search aria-hidden="true" />
              <input
                type="search"
                autoComplete="off"
                aria-label="Search movies"
                placeholder={status.tmdb ? 'Search by movie name…' : 'Search unavailable until TMDB is configured'}
                value={query}
                maxLength={100}
                disabled={busy || !status.tmdb}
                onChange={(event) => {
                  const next = event.target.value
                  setQuery(next)
                  if (next.trim().length < 2) {
                    setResults([])
                    setSearchError('')
                    setSearchedQuery('')
                  }
                }}
              />
            </span>
          </label>
          {searching && (
            <p className="small" role="status">
              Searching movies…
            </p>
          )}
          {searchError && (
            <p className="warning" role="alert">
              {searchError}
            </p>
          )}
          {!searching && results.length > 0 && (
            <div className="search-results" role="listbox" aria-label="Movie search results">
              {results.map((movie) => (
                <button
                  key={movie.tmdb}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="search-result"
                  disabled={busy}
                  onClick={() => choose(movie)}
                >
                  <img
                    src={movie.poster || '/poster.svg'}
                    alt=""
                    width={46}
                    height={69}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                  />
                  <span className="search-meta">
                    <strong>
                      {movie.name} {movie.release && <small>{movie.release.slice(0, 4)}</small>}
                    </strong>
                    {movie.overview && <span className="small search-overview">{movie.overview}</span>}
                  </span>
                </button>
              ))}
            </div>
          )}
          {!searching && !searchError && trimmed.length >= 2 && searchedQuery === trimmed && results.length === 0 && (
            <p className="small" role="status">
              No movies found for “{trimmed}”. Try another title or enter an IMDb ID below.
            </p>
          )}
        </div>
      )}
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault()
          const target = picked ? (picked.id ? { id: picked.id } : { tmdb: picked.tmdb }) : { id }
          const label = picked?.name
          const ratingMessage = score
            ? label
              ? `Rated ${label} ${score}/10.`
              : 'Manual rating saved.'
            : label
              ? `Marked ${label} as watched.`
              : 'Marked watched without a score.'
          void run(async () => {
            await post('edit', {
              ...target,
              ...(score ? { score: Number(score), origin: 'manual' } : { watched: true }),
            })
            setScore('')
            setId('')
            setPicked(null)
            setQuery('')
            setResults([])
            setSearchedQuery('')
            setSearchError('')
            changed()
          }, ratingMessage)
        }}
      >
        {picked ? (
          <div className="selected-movie">
            <img
              src={picked.poster || '/poster.svg'}
              alt=""
              width={52}
              height={78}
              referrerPolicy="no-referrer"
            />
            <div className="stack tight">
              <strong>
                {picked.name} {picked.release && <small>{picked.release.slice(0, 4)}</small>}
              </strong>
              <span className="small">
                {[picked.id, picked.language?.toUpperCase()].filter(Boolean).join(' · ') || 'Selected movie'}
              </span>
            </div>
            <button
              type="button"
              className="bare"
              aria-label="Clear selected movie"
              disabled={busy}
              onClick={clearPicked}
            >
              <X />
            </button>
          </div>
        ) : (
          <label className="stack tight">
            IMDb movie ID
            <input
              type="text"
              pattern="tt[0-9]{7,10}"
              title="tt followed by 7 to 10 digits"
              value={id}
              onChange={(event) => setId(event.target.value.trim())}
              maxLength={40}
              required
              placeholder="Or enter tt0000001 directly"
            />
          </label>
        )}
        <label className="stack tight">
          Your score
          <select value={score} onChange={(event) => setScore(event.target.value)}>
            <option value="">Watched without rating</option>
            <Scores />
          </select>
        </label>
        <p className="small">
          Rating a movie marks it watched. You can also mark it watched without a score. Undo a manual rating in
          your library to restore the imported score.
        </p>
        <button type="submit" className="primary" disabled={busy}>
          <Star />
          {score ? 'Save rating' : 'Mark watched'}
        </button>
      </form>
    </>
  )
}

function checkLabel(result: TraktCheckResult, section: 'ratings' | 'history') {
  return {
    ok: section === 'ratings' ? 'First page verified' : 'Complete response',
    empty: section === 'ratings' ? 'No movies rated' : 'No movies watched',
    off: 'Off',
    skipped: 'Not checked',
    incomplete: 'Incomplete response from Trakt',
    inaccessible: 'Access denied',
    tooLarge: 'Over the sync limit',
    busy: 'Trakt is busy. Try again later.',
    reconnect: 'Reconnect Trakt',
    unavailable: 'Couldn’t reach Trakt',
  }[result]
}

function TraktTest({ reconnect }: { reconnect: () => void }) {
  const { status, busy, post, run, unsavedKey } = useProfile()
  const history = status.traktHistory.enabled
  const [testing, setTesting] = useState(false)
  const [check, setCheck] = useState<TraktCheck & { includedHistory: boolean }>()
  const [wait, setWait] = useState(0)
  useEffect(() => {
    // Clear stale results on consent changes while retaining the cooldown.
    if (check && check.includedHistory !== history) setCheck(undefined)
  }, [history, check])
  useEffect(() => {
    if (!wait) return
    const timer = window.setTimeout(() => setWait(0), wait)
    return () => window.clearTimeout(timer)
  }, [wait])
  function test() {
    void run(async () => {
      setTesting(true)
      setCheck(undefined)
      try {
        const result = await post<TraktCheck>('trakt/test')
        setCheck({ ...result, includedHistory: history })
        setWait(Math.max(0, result.retryAt - result.checkedAt))
      } finally {
        setTesting(false)
      }
    })
  }
  return (
    <div className="stack tight">
      <button type="button" disabled={busy || wait > 0} onClick={test}>
        {testing ? 'Testing Trakt connection…' : 'Test Trakt connection'}
      </button>
      <p className="small">
        Checks access without changing your library.{' '}
        {wait > 60_000 && check
          ? `Try again from ${dateLabel(check.retryAt)}.`
          : 'You can test once a minute.'}
      </p>
      <div role="status" aria-label="Trakt connection test">
        {check && (
          <div className="sync-details stack tight">
            <span className="small">Tested · {dateLabel(check.checkedAt)}</span>
            <span>
              <b>Sign-in</b> ·{' '}
              {{ ok: 'Verified', reconnect: 'Sign in again', unknown: 'Couldn’t verify' }[check.signIn]}
            </span>
            <span>
              <b>Ratings</b> · {checkLabel(check.ratings, 'ratings')}
            </span>
            <span>
              <b>Watch history</b> · {checkLabel(check.history, 'history')}
            </span>
            {check.signIn === 'reconnect' && (
              <button type="button" disabled={busy || unsavedKey} onClick={reconnect}>
                Reconnect Trakt
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function Trakt({ changed }: { changed: () => void }) {
  const { status, busy, post, run, unsavedKey } = useProfile()
  const { traktConnected, traktEnabled, traktHistory, traktRatings } = status
  const [includeHistory, setIncludeHistory] = useState(false)
  const [warning, setWarning] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const missing = status.removals
  const activeSelected = selected.filter((id) => missing.includes(id))
  function connect() {
    void run(async () => {
      const { url } = await post<{ url: string }>('trakt/connect', {
        history: traktHistory.enabled || (!traktConnected && includeHistory),
      })
      location.assign(url)
    })
  }
  function toggleHistory() {
    const enabled = !traktHistory.enabled
    if (!enabled && !confirm('Remove Trakt watches from ReelFern? Ratings and other watch history will stay.'))
      return
    void run(async () => {
      await post('trakt/history', { enabled })
      changed()
    }, enabled ? 'Trakt watch history enabled.' : 'Trakt watch history removed.')
  }
  function disconnect() {
    if (
      traktHistory.enabled &&
      !confirm('Disconnect Trakt and remove its watches from ReelFern? Ratings and other watch history will stay.')
    )
      return
    void run(async () => {
      const result = await post<{ revoked: boolean }>('trakt/disconnect')
      if (!result.revoked)
        setWarning('Disconnected locally. Check Trakt settings and remove ReelFern if it is still authorized.')
      changed()
    }, 'Trakt sync disconnected.')
  }
  return (
    <>
      <h2>Trakt {traktConnected ? 'connected' : traktEnabled ? '' : 'unavailable'}</h2>
      <p>
        ReelFern checks movie ratings about every 12 hours. Manual and IMDb ratings take priority. ReelFern
        never changes your ratings or history on Trakt.
      </p>
      {!traktEnabled && (
        <p className="warning">
          The operator hasn’t enabled this connector. You can still import a CSV or rate movies manually.
        </p>
      )}
      {traktConnected && (
        <div className="sync-details stack tight" role="status">
          <h3>Movie ratings</h3>
          {traktRatings.syncing ? (
            <strong>Syncing ratings…</strong>
          ) : !traktEnabled || status.sourceError ? (
            <strong>Ratings sync paused</strong>
          ) : (
            !traktRatings.lastSync && <strong>Waiting for the first sync</strong>
          )}
          {traktRatings.lastSync && (
            <span className="small">Last ratings sync · {dateLabel(traktRatings.lastSync)}</span>
          )}
          {traktRatings.total != null && (
            <span>
              {traktRatings.total === 0
                ? 'No movies rated at the last sync'
                : `${traktRatings.total} movie rating${traktRatings.total === 1 ? '' : 's'} at the last sync`}
            </span>
          )}
        </div>
      )}
      {(traktEnabled || traktHistory.enabled) && (
        <div className="sync-details stack tight">
          {traktConnected || traktHistory.enabled ? (
            <h3>Movie watch history</h3>
          ) : (
            <label className="line">
              <input
                type="checkbox"
                disabled={busy}
                checked={includeHistory}
                onChange={(e) => setIncludeHistory(e.target.checked)}
              />
              Include movie watch history
            </label>
          )}
          <p className="small">
            ReelFern can save the latest watch for each movie to skip films you’ve seen and use recent
            watches to shape your picks. Removing a watch on Trakt won’t remove it here.
          </p>
          {traktHistory.enabled && (
            <div role="status" className="stack tight">
              <strong>
                {traktHistory.syncing
                  ? 'Syncing watch history…'
                  : !traktConnected || !traktEnabled || traktHistory.error
                    ? 'History sync paused'
                    : traktHistory.lastSync
                      ? 'History sync on'
                      : 'Waiting for the first sync'}
              </strong>
              {traktHistory.lastSync && (
                <span className="small">Last history sync · {dateLabel(traktHistory.lastSync)}</span>
              )}
              {traktHistory.total === 0 && <span>No movies watched on Trakt at the last sync</span>}
              <span className="small">
                {traktHistory.watched} saved in ReelFern · {traktHistory.pending} without movie details
              </span>
              {!traktConnected && traktEnabled && <p>Reconnecting will resume watch history sync.</p>}
            </div>
          )}
          {(traktConnected || traktHistory.enabled) && (
            <button type="button" disabled={busy} onClick={toggleHistory}>
              {traktHistory.enabled ? 'Turn off watch history' : 'Enable watch history'}
            </button>
          )}
        </div>
      )}
      {traktEnabled && traktConnected && <TraktTest reconnect={connect} />}
      {traktConnected ? (
        <button type="button" disabled={busy} onClick={disconnect}>
          Disconnect Trakt
        </button>
      ) : traktEnabled && (
        <>
          {unsavedKey && (
            <p className="warning">
              Save your recovery key above and choose “I’ve saved my key” before leaving for Trakt.
            </p>
          )}
          <button className="primary" type="button" disabled={busy || unsavedKey} onClick={connect}>
            Connect Trakt <ArrowUpRight />
          </button>
        </>
      )}
      {warning && <p className="warning">{warning}</p>}
      {missing.length > 0 && (
        <div className="stack">
          <h3>Review missing ratings</h3>
          <p className="small">
            These titles were absent from the latest complete Trakt snapshot. Select which Trakt ratings to
            remove. Other sources remain intact.
          </p>
          {missing.map((id) => (
            <label key={id} className="line">
              <input
                type="checkbox"
                checked={activeSelected.includes(id)}
                onChange={(e) =>
                  setSelected(
                    e.target.checked ? [...activeSelected, id] : activeSelected.filter((s) => s !== id),
                  )
                }
              />
              {id}
            </label>
          ))}
          <button
            type="button"
            disabled={busy || !activeSelected.length}
            onClick={() => {
              if (confirm(`Remove ${activeSelected.length} selected Trakt ratings?`))
                void run(async () => {
                  await post('removals', { ids: activeSelected })
                  setSelected([])
                  changed()
                }, 'Selected Trakt ratings removed.')
            }}
          >
            Remove selected
          </button>
        </div>
      )}
    </>
  )
}

function Scores() {
  return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
    <option key={n} value={n}>
      {n}/10
    </option>
  ))
}
function Pager({
  offset,
  total,
  step,
  change,
}: {
  offset: number
  total: number
  step: number
  change: (offset: number) => void
}) {
  if (total <= step) return null
  return (
    <div className="between">
      <button
        type="button"
        aria-label="Previous page"
        disabled={offset === 0}
        onClick={() => change(offset - step)}
      >
        <ArrowLeft />
      </button>
      <span>
        {offset + 1}–{Math.min(offset + step, total)} of {total}
      </span>
      <button
        type="button"
        aria-label="Next page"
        disabled={offset + step >= total}
        onClick={() => change(offset + step)}
      >
        <ArrowRight />
      </button>
    </div>
  )
}
const sourceLabels: Record<string, string> = {
  csv: 'IMDb CSV',
  letterboxd: 'Letterboxd',
  imdb: 'IMDb',
  trakt: 'Trakt',
  manual: 'Manual rating',
}
// Letterboxd supplies a calendar day with no local time zone.
const diaryDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' })
const watchDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

function Library({ revision, changed }: { revision: number; changed: () => void }) {
  const { status, busy, post, run, signOut } = useProfile()
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<Page>()
  const [error, setError] = useState('')
  const [retryTick, setRetryTick] = useState(0)
  const { counts, nuvio, stremio, traktHistory } = status
  const [sort, setSort] = useState('recent')
  const [filter, setFilter] = useState('all')
  const query = `library?offset=${offset}&sort=${sort}&filter=${filter}`
  function selectView(nextSort: string, nextFilter: string) {
    setOffset(0)
    setSort(nextSort)
    setFilter(nextFilter)
    setPage(undefined)
  }
  const cacheKey = [
    revision,
    retryTick,
    status.lastUpdate,
    counts.movies,
    counts.scored,
    counts.unresolved,
    ...[nuvio, stremio, traktHistory].flatMap((connection) => [
      connection.lastSync,
      connection.watched,
      connection.pending,
    ]),
  ].join('-')
  // biome-ignore lint/correctness/useExhaustiveDependencies: changes to the remote library invalidate the displayed page.
  useEffect(() => {
    let current = true
    setError('')
    void api<Page>(query)
      .then((data) => {
        if (!current) return
        if (offset > 0 && offset >= data.total) setOffset(0)
        else setPage(data)
      })
      .catch((err) => {
        if (!current) return
        if (err instanceof RequestError && err.code === 401) {
          signOut()
          return
        }
        setError(err instanceof Error ? err.message : 'Unable to load library.')
      })
    return () => {
      current = false
    }
  }, [query, offset, cacheKey, signOut])
  function edit(id: string, fields: object) {
    void run(async () => {
      await post('edit', { id, ...fields })
      changed()
    }, 'Library updated.')
  }
  return (
    <section className="panel stack">
      <div className="between wrapline">
        <h2>Your library</h2>
        <span className="small">
          {counts.series} series · {counts.episode} episode{counts.episode !== 1 && 's'} · {counts.other}{' '}
          other
        </span>
      </div>
      <div className="library-tools">
        <label className="stack tight">
          Sort library
          <select value={sort} onChange={(event) => selectView(event.target.value, filter)}>
            <option value="recent">Most recent</option>
            <option value="oldest">Oldest first</option>
            <option value="rated">Recently rated</option>
            <option value="high">Highest score</option>
            <option value="low">Lowest score</option>
            <option value="title">Title A–Z</option>
            <option value="title-desc">Title Z–A</option>
            <option value="id">IMDb ID</option>
          </select>
        </label>
        <label className="stack tight">
          Show
          <select value={filter} onChange={(event) => selectView(sort, event.target.value)}>
            <option value="all">All titles</option>
            <option value="movies">Movies</option>
            <option value="rated">Rated</option>
            <option value="unrated">Watched, unrated</option>
            <option value="hidden">Hidden</option>
            <option value="letterboxd">Letterboxd</option>
            {(nuvio.name || filter === 'nuvio') && <option value="nuvio">Nuvio</option>}
            {(stremio.name || filter === 'stremio') && <option value="stremio">Stremio</option>}
            {(traktHistory.enabled || filter === 'trakt') && <option value="trakt">Trakt watches</option>}
          </select>
        </label>
        <span role="status" className="small">
          {page && `${page.total} title${page.total === 1 ? '' : 's'}`}
        </span>
      </div>
      {error ? (
        <div role="alert" className="warning between wrapline">
          <span>{error}</span>
          <button type="button" className="plain" onClick={() => setRetryTick((n) => n + 1)}>
            Try again
          </button>
        </div>
      ) : !page ? (
        <p>Loading…</p>
      ) : page.total === 0 ? (
        filter === 'all' ? (
          <p>Imported ratings, manual scores, hidden and watched movies will appear here.</p>
        ) : (
          <div className="line wrapline">
            <p>No titles match this filter.</p>
            <button type="button" className="plain" onClick={() => selectView(sort, 'all')}>
              Show all titles
            </button>
          </div>
        )
      ) : (
        <>
          <p className="small">
            Rated movies count as watched. Watched and hidden movies stay out of recommendations.
            {(sort === 'recent' || sort === 'oldest') &&
              ' This order uses the last watch date when available, then the rating date.'}
          </p>
          <div className="library">
            {page.items.map((item) => (
              <div key={item.id} className="record">
                <div>
                  <strong>{item.name ?? item.id}</strong>
                  <small>
                    {[
                      item.name && item.id,
                      item.kind,
                      item.source && (sourceLabels[item.source] ?? item.source),
                      item.date && `Rated ${item.date}`,
                      item.letterboxd && item.source !== 'letterboxd' && 'Watched on Letterboxd',
                      item.nuvio && 'Watched on Nuvio',
                      item.stremio && 'Watched on Stremio',
                      item.trakt && 'Watched on Trakt',
                      item.manualWatched && 'Marked manually',
                      item.watchedAt != null &&
                        `Last watched ${(item.diaryAt === item.watchedAt ? diaryDate : watchDate).format(item.watchedAt)}`,
                      item.hidden && 'Hidden',
                      item.pending && 'Awaiting match',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </div>
                {item.kind === 'movie' ? (
                  <div className="line wrapline">
                    <select
                      aria-label={`Score for ${item.id}`}
                      value={item.score ?? ''}
                      disabled={busy}
                      onChange={(e) => edit(item.id, { score: Number(e.target.value), origin: 'library' })}
                    >
                      <option value="" disabled>
                        Unrated
                      </option>
                      <Scores />
                    </select>
                    {item.letterboxd && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          if (
                            confirm(
                              'Remove the Letterboxd rating and watch for this movie? Other sources will stay.',
                            )
                          )
                            void run(async () => {
                              await post('letterboxd/import', { remove: item.id })
                              changed()
                            }, 'Letterboxd entry removed.')
                        }}
                      >
                        Remove Letterboxd entry
                      </button>
                    )}
                    {item.source === 'manual' && (
                      <button type="button" disabled={busy} onClick={() => edit(item.id, { score: null })}>
                        Undo rating
                      </button>
                    )}
                    {item.score !== null || item.nuvio || item.stremio || item.trakt || item.letterboxd ? (
                      <>
                        <span className="line accent library-watched">
                          <Check aria-hidden="true" /> Watched
                        </span>
                        {item.manualWatched && (
                          <button
                            type="button"
                            className="plain"
                            disabled={busy}
                            onClick={() => edit(item.id, { watched: false })}
                          >
                            Remove manual mark
                          </button>
                        )}
                      </>
                    ) : (
                      <label className="line">
                        <input
                          type="checkbox"
                          checked={item.watched}
                          disabled={busy}
                          onChange={() => edit(item.id, { watched: !item.watched })}
                        />
                        Watched
                      </label>
                    )}
                    {item.hidden ? (
                      <button type="button" disabled={busy} onClick={() => edit(item.id, { hidden: false })}>
                        Unhide
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <span>{item.score}/10</span>
                )}
              </div>
            ))}
          </div>
          <Pager offset={offset} total={page.total} step={100} change={setOffset} />
        </>
      )}
    </section>
  )
}
