import { useContext, useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { Check, LoaderCircle, RotateCcw, SkipForward, Star, X } from 'lucide-react'
import type { PopularResponse, SearchResult } from '../shared/types'
import { Feedback } from './feedback'
import type { QuickRatings } from './quick-ratings'
import { api, librarySyncKey, RequestError, useProfile } from './shared'

const previewCount = 5
const refillAt = previewCount + 4
const maxCheckIds = 30
const languages = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' })

function useMovieQueue(externalRevision: number, excluded: RefObject<Set<number>>) {
  const { status, signOut } = useProfile()
  const [movies, setMovies] = useState<SearchResult[]>([])
  const current = useRef<SearchResult[]>([])
  const skipped = useRef(new Map<number, SearchResult>())
  const [checking, setChecking] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const cursor = useRef(0)
  const refreshAt = useRef(0)
  const refreshTimer = useRef<number | undefined>(undefined)
  const more = useRef(true)
  const fetching = useRef(false)
  const generation = useRef(0)

  const display = useCallback((items: SearchResult[]) => {
    current.current = items
    setMovies(items)
  }, [])

  const load = useCallback(
    async function load(sync = false): Promise<void> {
      if (!status.tmdb || (!sync && (fetching.current || !more.current))) return
      if (sync) setChecking(true)
      const request = ++generation.current
      fetching.current = true
      setLoading(true)
      setError('')
      try {
        // Re-check existing picks after imports or watch history changes.
        const check = sync ? [...current.current.map((m) => m.tmdb), ...skipped.current.keys()] : []
        const removed = new Set<number>()
        let next = sync ? 0 : cursor.current
        do {
          const ids = check.splice(0, maxCheckIds)
          const query = `popular?cursor=${next}${ids.length ? `&check=${ids.join(',')}` : ''}`
          const data = await api<PopularResponse>(query)
          if (request !== generation.current) return
          // Cursors and skips belong to one daily shuffle. Keep the old cards
          // usable until the first page of the new day has actually arrived.
          if (refreshAt.current && data.refreshAt !== refreshAt.current) {
            if (next !== 0) return load(true)
            check.length = 0
            skipped.current.clear()
            current.current = []
          }
          // Keep skipped films in order, but only offer them again after all
          // batches have been checked against the updated library.
          for (const id of data.excluded) removed.add(id)
          if (check.length) continue
          for (const id of removed) skipped.current.delete(id)
          setChecking(false)
          const blocked = new Set([...removed, ...excluded.current, ...skipped.current.keys()])
          display(
            [...current.current, ...data.movies].filter(({ tmdb }) => {
              if (blocked.has(tmdb)) return false
              blocked.add(tmdb)
              return true
            }),
          )
          cursor.current = data.nextCursor
          more.current = data.hasMore && data.nextCursor > next
          next = data.nextCursor
          refreshAt.current = data.refreshAt
          window.clearTimeout(refreshTimer.current)
          // Use the server's day boundary, with a backoff for clocks that run ahead.
          const delay = data.refreshAt - Date.now()
          refreshTimer.current = window.setTimeout(
            () => {
              if (!document.hidden) void load(true)
            },
            delay > 0 ? Math.min(delay, 86_400_000) : 5 * 60_000,
          )
        } while (check.length || (current.current.length <= refillAt && more.current))
      } catch (err) {
        if (request !== generation.current) return
        if (err instanceof RequestError && err.code === 401) signOut()
        else setError(err instanceof Error ? err.message : 'Unable to load popular movies.')
      } finally {
        if (request === generation.current) {
          fetching.current = false
          setLoading(false)
        }
      }
    },
    [display, excluded, signOut, status.tmdb],
  )

  const syncKey = librarySyncKey(status)
  // biome-ignore lint/correctness/useExhaustiveDependencies: these values invalidate existing picks, unlike our own score confirmations.
  useEffect(() => {
    void load(true)
    const sync = () => {
      if (!document.hidden) void load(true)
    }
    document.addEventListener('visibilitychange', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      window.clearTimeout(refreshTimer.current)
      generation.current++
      fetching.current = false
    }
  }, [load, externalRevision, syncKey])

  function advance(movie: SearchResult, skip = false) {
    if (current.current[0] !== movie) return
    if (skip) {
      skipped.current.set(movie.tmdb, movie)
    }
    display(current.current.slice(1))
    if (!error && current.current.length <= refillAt) void load()
  }

  function show(movie: SearchResult) {
    if (current.current.includes(movie)) display([movie, ...current.current.filter((m) => m !== movie)])
  }

  function revisit() {
    display([...skipped.current.values(), ...current.current])
    skipped.current.clear()
  }

  return {
    movies,
    checking,
    loading,
    error,
    advance,
    show,
    skipped: skipped.current.size,
    revisit,
    retry: () => load(true),
  }
}

function Poster({ movie }: { movie: SearchResult }) {
  return (
    <img
      src={movie.poster || '/poster.svg'}
      referrerPolicy="no-referrer"
      width={112}
      height={168}
      alt=""
      onError={(event) => {
        const img = event.currentTarget
        if (img.getAttribute('src') !== '/poster.svg') img.src = '/poster.svg'
      }}
    />
  )
}

export function PopularMovies({
  externalRevision,
  quick,
}: {
  externalRevision: number
  quick: QuickRatings
}) {
  const { status, busy } = useProfile()
  const count = useContext(Feedback)
  const { pending, saved, failures } = quick
  const { movies, loading, checking, error, advance, show, skipped, revisit, retry } = useMovieQueue(
    externalRevision,
    quick.excluded,
  )
  const [movie, ...rest] = movies
  const language = movie?.language && /^[a-z]{2}$/.test(movie.language) ? languages.of(movie.language) : ''
  const rate = (score: number) => {
    if (busy || !movie) return
    quick.save(movie, score)
    advance(movie)
  }

  function shortcut(event: KeyboardEvent) {
    if (busy || event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    if (/^[0-9]$/.test(event.key)) {
      event.preventDefault()
      rate(Number(event.key) || 10)
    }
  }

  return (
    <section className="panel stack popular-box" aria-label="Rate popular movies">
      <div className="popular-head">
        <h2 id="popular-movies-heading" tabIndex={-1}>
          Rate popular movies
        </h2>
        {saved.count > 0 && (
          <span className="popular-count" title="Rated here this session">
            {saved.count} rated
          </span>
        )}
        <div className="popular-feedback small" role="status" aria-atomic="true">
          {pending ? (
            <>
              <LoaderCircle className="spin" /> Saving {pending === 1 ? 'rating' : `${pending} ratings`}…
            </>
          ) : saved.last ? (
            <>
              <Check />
              <span>
                Rated {saved.last.movie.name} {saved.last.score}/10.
              </span>
            </>
          ) : (
            <span>Shuffled daily. Pick a score to continue.</span>
          )}
        </div>
      </div>

      {!status.tmdb ? (
        <p className="small">Popular movies are unavailable until TMDB is configured.</p>
      ) : movie ? (
        <div className="popular-card">
          <div className="popular-feature">
            <Poster key={movie.tmdb} movie={movie} />
            <div className="popular-meta">
              <strong title={movie.name} aria-live="polite">
                {movie.name}
              </strong>
              <span className="popular-facts">
                {[movie.release?.slice(0, 4), language].filter(Boolean).join(' · ')}
              </span>
              {movie.overview && (
                <p className="small" title={movie.overview}>
                  {movie.overview}
                </p>
              )}
            </div>
          </div>
          <div className="popular-actions">
            <span className="line">
              <Star /> Your rating
            </span>
            <button
              type="button"
              aria-label={`Skip ${movie.name}`}
              title="Show another movie without rating"
              disabled={busy}
              onClick={() => {
                count('skip')
                advance(movie, true)
              }}
            >
              Skip <SkipForward />
            </button>
          </div>
          <fieldset className="popular-scores" aria-label={`Rate ${movie.name}`} onKeyDown={shortcut}>
            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
              <button
                key={n}
                type="button"
                disabled={busy}
                aria-label={`Rate ${movie.name} ${n} out of 10`}
                aria-keyshortcuts={String(n % 10)}
                title={`Rate ${n}/10 (key ${n % 10})`}
                onClick={() => rate(n)}
              >
                {n}
              </button>
            ))}
          </fieldset>
        </div>
      ) : loading ? (
        <p className="small line" role="status">
          <LoaderCircle className="spin" /> Loading popular movies…
        </p>
      ) : (
        !error && (
          <p className="small">You’re all caught up. Search for a movie under Manual or preview your rows.</p>
        )
      )}

      {failures.map((failure) => (
        <div className="warning popular-error" role="alert" key={failure.movie.tmdb}>
          <span>
            Couldn’t save {failure.movie.name} ({failure.score}/10). {failure.message}
          </span>
          {failure.retryable && (
            <button type="button" disabled={busy} onClick={() => quick.retry(failure)}>
              Retry
            </button>
          )}
          <button
            type="button"
            className="bare"
            aria-label={`Dismiss error for ${failure.movie.name}`}
            onClick={() => quick.dismiss(failure)}
          >
            <X />
          </button>
        </div>
      ))}
      {error && (
        <div role="alert" className="warning between wrapline">
          <span>{error}</span>
          <button type="button" className="plain" onClick={retry}>
            Try again
          </button>
        </div>
      )}

      {status.tmdb && (rest.length > 0 || skipped > 0) && (
        <div className="popular-queue">
          <div className="between">
            <span>{rest.length > 0 && 'Up next'}</span>
            {skipped > 0 && (
              <button type="button" className="plain" onClick={revisit} disabled={busy || checking}>
                <RotateCcw /> Show skipped ({skipped})
              </button>
            )}
          </div>
          <div className="popular-next">
            {rest.slice(0, previewCount).map((item) => (
              <button
                type="button"
                key={item.tmdb}
                disabled={busy}
                aria-label={`Show ${item.name}`}
                title={[item.name, item.release?.slice(0, 4)].filter(Boolean).join(' · ')}
                onClick={() => show(item)}
              >
                <Poster movie={item} />
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}
