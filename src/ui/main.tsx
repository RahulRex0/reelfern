import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowRight,
  ArrowLeft,
  Star,
  KeyRound,
  Clapperboard,
  TvMinimal,
  LockKeyhole,
  LoaderCircle,
  RefreshCw,
  Upload,
  Settings2,
  TriangleAlert,
  X,
} from 'lucide-react'
import { connection, exploreReason, genreStretch } from '../engine/captions'
import type { Status } from '../shared/types'
import {
  api,
  dateLabel,
  Profile,
  RequestError,
  Secret,
  useProfile,
  views,
  type GoOptions,
  type RatingSource,
  type View,
} from './shared'
import { Ratings } from './ratings'
import { Feedback, useFeedback } from './feedback'
import { useQuickRatings } from './quick-ratings'
import { Rows } from './rows'
import { Account, Install, preparingLink, readyRows } from './access'
import { useInstallJourney } from './install-check'
import './style.css'

const storageKey = 'reelfern-manifest'
async function verifies(value: string, fingerprint: string | null) {
  if (!fingerprint || !value) return false
  const url = new URL(value)
  const token = url.pathname.match(/^\/a\/([^/]+)\/manifest\.json$/)?.[1]
  if (!token || url.origin !== location.origin) return false
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return (
    Array.from(new Uint8Array(hash).slice(0, 8), (n) => n.toString(16).padStart(2, '0')).join('') ===
    fingerprint
  )
}

const initialTrakt = new URLSearchParams(location.search).get('trakt')
if (location.pathname !== '/configure' || location.search || location.hash)
  history.replaceState(null, '', '/configure')

function App() {
  const [status, setStatus] = useState<Status | null>(null)
  const [initialized, setInitialized] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [key, setKey] = useState('')
  const [manifest, setManifest] = useState('')
  const [view, setView] = useState<View>('Ratings')
  const [ratingTarget, setRatingTarget] = useState<(GoOptions & { nonce: number }) | null>(
    initialTrakt === 'connected' || initialTrakt === 'error' ? { source: 'Trakt', nonce: 0 } : null,
  )
  const [recover, setRecover] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(
    initialTrakt === 'error' ? 'Trakt connection failed. Try connecting again from Ratings.' : '',
  )
  const [notice, setNotice] = useState('')
  const active = useRef(false)
  const navNonce = useRef(0)
  const ratingWrites = useRef(Promise.resolve())
  const generation = useRef(0)
  const link = useRef('')
  const session = useRef('')
  const remember = useCallback((value: string) => {
    link.current = value
    setManifest(value)
    try {
      if (value) sessionStorage.setItem(storageKey, value)
      else sessionStorage.removeItem(storageKey)
    } catch {
      /* In-memory access still works when storage is blocked. */
    }
  }, [])
  const signOut = useCallback(() => {
    generation.current++
    session.current = ''
    setStatus(null)
    setKey('')
    remember('')
    setRecover(false)
    setView('Ratings')
    setRatingTarget(null)
    setNotice('')
  }, [remember])
  const reload = useCallback(
    async (expectSession = false) => {
      const tick = ++generation.current
      try {
        const next = await api<Status>('status')
        if (tick !== generation.current) return false
        if (session.current && session.current !== next.csrf) {
          signOut()
          setLoadFailed(true)
          setError('This profile changed in another tab. Reload to continue.')
          return false
        }
        setLoadFailed(false)
        session.current = next.csrf
        setStatus(next)
        if (next.manifest) {
          remember(next.manifest)
        } else {
          let saved = link.current
          try {
            saved ||= sessionStorage.getItem(storageKey) ?? ''
          } catch {}
          const valid = await verifies(saved, next.linkFingerprint).catch(() => false)
          if (tick === generation.current) remember(valid ? saved : '')
        }
        return true
      } catch (err) {
        if (tick !== generation.current) return false
        if (err instanceof RequestError && err.code === 401) {
          if (!session.current && expectSession) {
            setError(
              location.protocol === 'https:'
                ? 'The sign-in cookie didn’t reach ReelFern. Save your key, allow first-party cookies and recover your profile.'
                : 'This browser requires HTTPS to sign in locally. Save your key, then open the HTTPS setup page to recover your profile.',
            )
            return false
          }
          setLoadFailed(false)
          if (session.current) setError('Your session has ended. Recover your profile to sign in.')
          signOut()
        } else {
          if (!session.current) setLoadFailed(true)
          setError(err instanceof Error ? err.message : 'Unable to load this profile. Try again.')
        }
        return false
      } finally {
        setInitialized(true)
      }
    },
    [signOut, remember],
  )
  const reloadProfile = useCallback(() => {
    if (!active.current && session.current) void reload()
  }, [reload])
  const post = useCallback(
    <T,>(path: string, body: unknown = {}) => api<T>(path, body, status?.csrf),
    [status?.csrf],
  )
  useEffect(() => {
    void reload()
    const check = () => {
      if (!document.hidden) reloadProfile()
    }
    document.addEventListener('visibilitychange', check)
    return () => document.removeEventListener('visibilitychange', check)
  }, [reload, reloadProfile])
  const polling =
    !!(
      status?.progress ||
      status?.nuvio.syncing ||
      status?.stremio.syncing ||
      status?.traktHistory.syncing
    ) && !status?.retryAt
  useEffect(() => {
    if (!polling) return
    let cancelled = false
    let timer: number
    const schedule = () => {
      timer = window.setTimeout(async () => {
        if (!document.hidden && !active.current) await reload()
        if (!cancelled) schedule()
      }, 3000)
    }
    schedule()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [polling, reload])

  function go(next: View, options?: GoOptions) {
    setView(next)
    setNotice('')
    setError('')
    if (next === 'Ratings' && (options?.source || options?.focus)) {
      setRatingTarget({ ...options, nonce: ++navNonce.current })
      if (options.focus === 'popular') return
    } else {
      setRatingTarget(null)
    }
    window.scrollTo(0, 0)
    requestAnimationFrame(() => document.getElementById('heading')?.focus())
  }
  async function run(operation: () => Promise<void>, message = '', sync = true) {
    if (active.current) return
    active.current = true
    generation.current++
    setBusy(true)
    setError('')
    setNotice('')
    try {
      // Finish any earlier scores before a competing edit, import or sign-out.
      if (status) {
        await ratingWrites.current
        if (session.current !== status.csrf) return
      }
      await operation()
      const ok = !sync ? true : session.current || !status ? await reload(!status) : true
      if (ok && message) setNotice(message)
    } catch (err) {
      if (status && err instanceof RequestError && err.code === 401) signOut()
      setError(err instanceof Error ? err.message : 'Something went wrong. Please retry.')
      if (status && session.current) await reload()
    } finally {
      active.current = false
      setBusy(false)
    }
  }
  function enter(recovery?: string) {
    void run(
      async () => {
        const result = await api<{ key?: string; manifest?: string }>(
          recovery === undefined ? 'create' : 'recover',
          recovery === undefined ? {} : { key: recovery.trim() },
        )
        remember(result.manifest ?? '')
        setKey(result.key ?? '')
        if (recovery === undefined) {
          setRecover(false)
          go('Ratings')
          await reload(true)
        } else if (await reload(true)) {
          setRecover(false)
          go('Ratings')
        }
      },
      '',
      false,
    )
  }
  const signedIn = !!status
  const keyBanner =
    key && status ? (
      <section className="panel key-banner stack tight" aria-label="Save your recovery key">
        <div className="between wrapline">
          <div className="line">
            <KeyRound className="accent" />
            <h2>Save your recovery key</h2>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setKey('')
            }}
          >
            I’ve saved my key <ArrowRight />
          </button>
        </div>
        <p className="small">
          Save this key in a password manager before signing out. You can start importing ratings or linking
          your TV right below.
        </p>
        <Secret label="Recovery key" value={key} copy="Copy key" />
      </section>
    ) : null
  return (
    <>
      <header className="site wrap">
        <div className="brand">
          <img src="/icon.svg" width="36" height="36" alt="" />
          ReelFern
        </div>
        {signedIn ? (
          <nav aria-label="Profile">
            {views.map((item, i) => {
              const Icon = [Upload, Clapperboard, TvMinimal, Settings2][i]
              return (
                <button
                  type="button"
                  key={item}
                  aria-current={view === item ? 'page' : undefined}
                  disabled={busy}
                  onClick={() => go(item)}
                >
                  {item === 'Install' && preparingLink(status) ? <LoaderCircle className="spin" /> : <Icon />}
                  {item}
                </button>
              )
            })}
          </nav>
        ) : (
          !status &&
          !loadFailed &&
          initialized &&
          !key && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setRecover(!recover)
                setError('')
              }}
            >
              {recover ? (
                <>
                  <ArrowLeft />
                  Back
                </>
              ) : (
                <>
                  <KeyRound />
                  Recover profile
                </>
              )}
            </button>
          )
        )}
      </header>
      <main className="wrap">
        {error && (
          <div className="alert danger" role="alert">
            <TriangleAlert />
            {error}
            <button className="bare" type="button" aria-label="Dismiss error" onClick={() => setError('')}>
              <X />
            </button>
          </div>
        )}
        {notice && (
          <div className="alert" role="status">
            {notice}
            <button className="bare" type="button" aria-label="Dismiss message" onClick={() => setNotice('')}>
              <X />
            </button>
          </div>
        )}
        {!initialized ? (
          <div className="center" role="status">
            <LoaderCircle className="spin" /> Loading ReelFern…
          </div>
        ) : key && !status ? (
          <div className="panel gate stack">
            <KeyRound className="big accent" />
            <h1>Save your recovery key</h1>
            <p>
              This is the only time you’ll see it. Store it in a password manager. Anyone with this key can
              manage your ratings and settings.
            </p>
            <Secret label="Recovery key" value={key} copy="Copy key" />
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setKey('')
                setRecover(true)
              }}
            >
              I’ve saved my key <ArrowRight />
            </button>
          </div>
        ) : loadFailed && !status ? (
          <div className="gate panel stack">
            <h1>Unable to load your profile</h1>
            <button type="button" onClick={() => location.reload()}>
              Reload
            </button>
          </div>
        ) : !status ? (
          <Welcome recover={recover} busy={busy} enter={enter} />
        ) : (
          <Profile.Provider
            value={{
              status,
              busy,
              unsavedKey: !!key,
              manifest,
              remember,
              go,
              run,
              signOut,
              ratingWrites,
              reload: reloadProfile,
              post,
            }}
          >
            <div className="stack">
              {keyBanner}
              <Dashboard view={view} ratingTarget={ratingTarget} />
            </div>
          </Profile.Provider>
        )}
      </main>
      <footer className="wrap">
        <div className="credits">
          <a href="https://www.themoviedb.org" target="_blank" rel="noreferrer">
            <img alt="TMDB" width="78" height="11" src="/tmdb.svg" />
          </a>
          <span>This product uses the TMDB API but is not endorsed or certified by TMDB.</span>
        </div>
        <details>
          <summary>Privacy &amp; credits</summary>
          <p>
            ReelFern keeps ratings, watched and hidden IDs, preferences, source connections and generated rows
            in Cloudflare D1. Your CSV or ZIP stays on this device. Only lists you select are saved with your
            profile. Searching and matching send movie titles or IDs to TMDB. Poster images load from TMDB.
            Anyone with a TV link can view the rows. Keep both your link and recovery key private.
          </p>
          <p>
            When you save a rating, ReelFern records which screen you used so we can count ratings by screen.
            Editing a score replaces its screen label. Undoing the rating removes the label.
            We record when new profiles reach one and five rated movies, first see recommendations building,
            leave or hide the page while waiting, and first see personalized picks. We count skips and
            ratings on popular movies, plus preview cards seen and hidden by reason category.
            These counts contain no titles, individual movie IDs or playback data.
          </p>
          <p>
            To measure setup, ReelFern saves when you join, first open Install, copy your link or use each app
            button. It also records the first time you left or hid Install while the link was loading. If you
            choose to check an app’s saved add-ons, ReelFern keeps the latest result and time for the current
            link.
          </p>
          <p>
            ReelFern records the first private manifest request, first movie row delivery, up to 31 days of
            activity ending on the latest delivery and the last return after 14 inactive days. It keeps the
            first request outcome, which outcomes occurred, and times for the current link check, manifest,
            request outcome and delivery. Automatic loads can count. Usage data excludes device IDs, movie
            titles and playback.
          </p>
          <p>
            You can export or delete your profile from Account. This catalog add-on leaves playback to your
            existing providers.
          </p>
          <p>
            History sync is optional. ReelFern encrypts each connected account session and reads watched
            movies from the services you choose. To remove a session and its synced watches, open Ratings,
            select the service and disconnect it. ReelFern keeps your imported ratings.
          </p>
          {status?.traktEnabled && <p>ReelFern uses Trakt but is not endorsed or certified by Trakt.</p>}
        </details>
      </footer>
    </>
  )
}

const SAMPLES = {
  'for-you': {
    label: 'For You',
    note: 'Blends your ratings, semantic plot similarity, and recent watches while excluding watched titles.',
    films: [
      {
        title: 'Prisoners',
        year: '2013',
        genres: 'Thriller · Drama',
        reason: connection(['cast:Jake Gyllenhaal'], 'Zodiac', 146233),
      },
      {
        title: 'Arrival',
        year: '2016',
        genres: 'Sci-Fi · Drama',
        reason: connection(['genre:Science Fiction', 'genre:Drama'], 'Interstellar', 329865),
      },
      {
        title: 'Memories of Murder',
        year: '2003',
        genres: 'Crime · Mystery',
        reason: connection(['keyword:serial killer'], 'Zodiac', 11423),
      },
    ],
  },
  because: {
    label: 'Because You Watched The Dark Knight',
    note: 'Automatically updates from what you actually finished in Stremio or Nuvio.',
    films: [
      {
        title: 'Heat',
        year: '1995',
        genres: 'Crime · Drama',
        reason: connection(['keyword:bank robbery'], 'The Dark Knight', 949),
      },
      {
        title: 'Nightcrawler',
        year: '2014',
        genres: 'Thriller · Crime',
        reason: connection(['genre:Crime', 'genre:Thriller'], 'The Dark Knight', 242582),
      },
      {
        title: 'Sicario',
        year: '2015',
        genres: 'Action · Thriller',
        reason: connection(['genre:Action', 'genre:Crime'], 'The Dark Knight', 273481),
      },
    ],
  },
  explore: {
    label: 'Outside Your Comfort Zone',
    note: 'Excludes everything in For You so exploration rows genuinely broaden your feed.',
    films: [
      {
        title: 'Past Lives',
        year: '2023',
        genres: 'Drama · Romance',
        reason: exploreReason(connection(['genre:Drama'], 'Zodiac', 666277), genreStretch('Romance')),
      },
      {
        title: 'The Holdovers',
        year: '2023',
        genres: 'Comedy · Drama',
        reason: exploreReason(connection(['genre:Drama'], 'Zodiac', 840430), genreStretch('Comedy')),
      },
      {
        title: 'Anatomy of a Fall',
        year: '2023',
        genres: 'Drama · Mystery',
        reason: exploreReason(connection(['keyword:murder investigation'], 'Zodiac', 915935), 'A change from the languages of your favourites.'),
      },
    ],
  },
} as const

function Welcome({
  recover,
  busy,
  enter,
}: {
  recover: boolean
  busy: boolean
  enter: (value?: string) => void
}) {
  const [sample, setSample] = useState<keyof typeof SAMPLES>('for-you')
  if (recover)
    return (
      <form
        className="panel gate stack"
        onSubmit={(event) => {
          event.preventDefault()
          enter(String(new FormData(event.currentTarget).get('recovery')))
        }}
      >
        <KeyRound className="big accent" />
        <h1>Recover your profile</h1>
        <p>Paste the key you saved when you created your profile. Your TV link can only show movie rows.</p>
        <label className="stack tight">
          Recovery key
          <input type="password" required name="recovery" autoComplete="current-password" maxLength={200} />
        </label>
        <button type="submit" className="primary" disabled={busy}>
          Sign in <ArrowRight />
        </button>
      </form>
    )
  const preview = SAMPLES[sample]
  return (
    <>
      <section className="hero">
        <div className="intro">
          <div className="eyebrow">
            <span />
            STREMIO &amp; NUVIO MOVIE ADD-ON
          </div>
          <h1>
            Your ratings.
            <br />
            <em>Your next film.</em>
          </h1>
          <p>
            Turn your IMDb or Letterboxd ratings and Stremio or Nuvio watch history into personal movie rows
            on your TV. Already-watched films stay hidden, every pick explains why it fits, and catalogs focus
            on movies only (TV series are not included yet).
          </p>
          <button className="primary cta" type="button" disabled={busy} onClick={() => enter()}>
            Create profile {busy ? <LoaderCircle className="spin" /> : <ArrowRight />}
          </button>
          <span className="small privacy">
            <LockKeyhole />
            Free &amp; private by default. No email needed.
          </span>
        </div>
        <div className="art" aria-hidden="true">
          <img className="orbit" alt="" src="/orbit.svg" width="400" height="600" />
          <img className="tide" alt="" src="/tide.svg" width="400" height="600" />
          <img className="light" alt="" src="/poster.svg" width="400" height="600" />
        </div>
      </section>
      <section className="steps" aria-label="How it works">
        <div>
          <Upload />
          <h2>Import or connect history</h2>
          <p>Import a Letterboxd ZIP or IMDb CSV, or link Stremio and Nuvio watch history.</p>
        </div>
        <div>
          <Star />
          <h2>Hybrid AI recommendations</h2>
          <p>Combines rating math, semantic plot similarity, regional catalogs, and clear explanations.</p>
        </div>
        <div>
          <TvMinimal />
          <h2>Connect your TV</h2>
          <p>
            Copy or scan one link into Stremio or Nuvio. Your rows refresh automatically while you’re away.
          </p>
        </div>
      </section>
      <section className="panel stack sample-section" aria-label="Interactive sample preview">
        <div className="between wrapline">
          <div>
            <h2>Sample TV rows</h2>
            <p className="small">Sample ratings and watch history · {preview.note}</p>
          </div>
          <div className="switch sample-switch">
            {(Object.keys(SAMPLES) as (keyof typeof SAMPLES)[]).map((id) => (
              <button key={id} type="button" aria-pressed={sample === id} onClick={() => setSample(id)}>
                {SAMPLES[id].label}
              </button>
            ))}
          </div>
        </div>
        <div className="sample-picks">
          {preview.films.map((film) => (
            <article key={film.title} className="sample-card stack tight">
              <div className="between">
                <h3>
                  {film.title} <small>{film.year}</small>
                </h3>
              </div>
              <span className="small accent">{film.genres}</span>
              <p className="small">{film.reason}</p>
            </article>
          ))}
        </div>
      </section>
    </>
  )
}

function Dashboard({
  view,
  ratingTarget,
}: {
  view: View
  ratingTarget: { source?: RatingSource; focus?: 'popular'; nonce: number } | null
}) {
  const { status, busy, run, post, go } = useProfile()
  const count = useFeedback()
  const quick = useQuickRatings(count)
  const { counts, progress, lastUpdate, retryAt, nextDue, error, sourceError, traktHistory } = status
  const preparing = view === 'Install' && preparingLink(status)
  useInstallJourney(view === 'Install', preparing)
  const available = readyRows(status)
  const totalRows = status.preferences.rows.length
  return (
    <div className="stack dashboard">
      {status.fixture && (
        <div className="warning">
          Local test mode · Synthetic movie metadata only. Use test ratings and links on this computer.
        </div>
      )}
      <div className="between wrapline">
        <h1 id="heading" tabIndex={-1}>
          {
            {
              Ratings: 'Your ratings',
              'My rows': 'Your movie rows',
              Install: 'Connect your TV',
              Account: 'Account settings',
            }[view]
          }
        </h1>
        {preparing ? null : progress && !retryAt ? (
          <span className="line small" role="status" aria-live="polite">
            <RefreshCw className="spin" />
            {view === 'Ratings' ? 'Updating…' : 'Updating automatically…'}
          </span>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => void run(() => post('refresh'), 'Refresh requested.')}
          >
            <RefreshCw />
            Refresh
          </button>
        )}
      </div>
      <div className="status">
        {view === 'Install' ? (
          <div className="stats" aria-live="polite">
            {preparing ? (
              <span>Preparing movie rows</span>
            ) : (
              <span>
                <b>{available}</b>
                {available < totalRows
                  ? ` of ${totalRows} movie ${totalRows === 1 ? 'row' : 'rows'} ready`
                  : ` movie ${available === 1 ? 'row' : 'rows'} ready`}
              </span>
            )}
          </div>
        ) : (
          <div className="stats" aria-live="polite">
            <span>
              <b>{counts.movies}</b> movie{counts.movies !== 1 && 's'}
            </span>
            <span>
              <b>{counts.scored}</b> scored
            </span>
            <span>
              <b>{counts.unresolved}</b> unresolved
            </span>
            {status.stremio.name && (
              <span>
                <b>{status.stremio.watched}</b> watched on Stremio
              </span>
            )}
            {status.nuvio.name && (
              <span>
                <b>{status.nuvio.watched}</b> watched on Nuvio
              </span>
            )}
            {traktHistory.enabled && (
              <span>
                <b>{traktHistory.watched}</b> watched on Trakt
              </span>
            )}
          </div>
        )}
        <div className="timing">
          <span>
            {progress || (lastUpdate ? `Updated ${dateLabel(lastUpdate)}` : 'Awaiting first update')}
          </span>
          <span>
            {retryAt
              ? `Retry from ${dateLabel(retryAt)}`
              : `Next check · ${nextDue ? dateLabel(nextDue) : 'Due now'}`}
          </span>
        </div>
      </div>
      {(error ||
        sourceError ||
        status.nuvio.error ||
        status.stremio.error ||
        traktHistory.error ||
        !status.tmdb) && (
        <div role="alert" className="warning stack tight">
          {!status.tmdb && <span>Movie matching is unavailable. The operator needs to configure TMDB.</span>}
          {error && <span>{error}</span>}
          {sourceError && <span>{sourceError}</span>}
          {status.nuvio.error && <span>Nuvio · {status.nuvio.error}</span>}
          {status.stremio.error && <span>Stremio · {status.stremio.error}</span>}
          {traktHistory.error && <span>{traktHistory.error}</span>}
          {lastUpdate && <span>Previously published rows stay available during retries.</span>}
        </div>
      )}
      {view !== 'Ratings' && quick.failures.length > 0 && (
        <div role="alert" className="warning between wrapline">
          Some movie ratings couldn’t be saved.
          <button type="button" disabled={busy} onClick={() => go('Ratings')}>
            Review ratings
          </button>
        </div>
      )}
      <Feedback.Provider value={count}>
        {view === 'Ratings' ? (
          <Ratings quick={quick} target={ratingTarget} />
        ) : view === 'My rows' ? (
          <Rows saving={quick.pending > 0 || quick.awaitingStatus} />
        ) : view === 'Install' ? (
          <Install key={status.linkFingerprint} />
        ) : (
          <Account />
        )}
      </Feedback.Provider>
    </div>
  )
}

const root = document.getElementById('root')
if (root) createRoot(root).render(<App />)
