import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowRight, ArrowUpRight, Check, LoaderCircle, LockKeyhole, RefreshCw, Unlink } from 'lucide-react'
import { loginNuvio, NuvioError } from '../shared/nuvio'
import { loginStremio, selectStremio, startStremioLink, StremioError } from '../shared/stremio'
import type { HistoryStatus } from '../shared/types'
import { dateLabel, useProfile } from './shared'

type Source = 'Nuvio' | 'Stremio'
interface Props {
  source: Source
  changed: () => void
}

export function HistoryGuide({ source }: { source: Source }) {
  return (
    <details className="helper-tip">
      <summary>How history shapes your rows</summary>
      <ol className="guide">
        <li>
          {source === 'Nuvio' ? (
            <>
              Use <b>Nuvio Sync</b> for watch history on your TV. Choose the same profile here.
            </>
          ) : (
            <>
              Sign in to the <b>Stremio account</b> you use on your TV. Make sure films you’ve finished are
              marked watched.
            </>
          )}
        </li>
        <li>
          ReelFern skips watched movies and uses recent ones to find similar picks. A movie watched in both
          apps counts once. Partial plays and TV episodes stay out of the mix.
        </li>
        <li>
          <b>Your ratings matter more.</b> If you rate a movie on IMDb and import that score, it replaces the
          weaker signal from watching it.
        </li>
      </ol>
      <p className="small">
        History sync runs in the cloud about every 12 hours. Use Refresh above to check sooner.
      </p>
    </details>
  )
}

export function HistoryConnection({ source, changed }: Props) {
  const { status, busy, post, run } = useProfile()
  const key = source === 'Nuvio' ? 'nuvio' : 'stremio'
  const account: HistoryStatus = status[key]
  const [reconnecting, setReconnecting] = useState(false)
  if (!account.name) {
    if (!account.enabled)
      return (
        <div>
          <h2>{source} sync unavailable</h2>
          <p>
            {status.fixture
              ? 'Local test mode keeps personal watch history offline.'
              : `This server has not enabled ${source} sync.`}{' '}
            You can still mark movies watched under Manual.
          </p>
        </div>
      )
    return <Connect source={source} changed={changed} />
  }
  if (reconnecting && account.canReconnect && account.enabled) {
    return (
      <>
        <button type="button" className="plain" disabled={busy} onClick={() => setReconnecting(false)}>
          Back to {source} status
        </button>
        <Connect
          source={source}
          reconnect={account.name}
          changed={() => {
            setReconnecting(false)
            changed()
          }}
        />
      </>
    )
  }
  function disconnect() {
    if (
      !confirm(
        `Disconnect ${source} and remove its watch history from ReelFern? Your ratings, manual watches and other connections will stay unchanged.`,
      )
    )
      return
    void run(async () => {
      await post(`${key}/disconnect`)
      changed()
    }, `${source} disconnected. Your ratings and manual watches are safe.`)
  }
  return (
    <>
      <div>
        <h2>{source} watch history</h2>
        <p className="line accent">
          <Check /> Connected to {account.name}
        </p>
      </div>
      <div className="sync-details stack tight" role="status">
        <span className="line">
          {account.syncing && <RefreshCw className="spin accent" />}
          <strong>
            {account.syncing
              ? 'Syncing watch history…'
              : account.error
                ? 'Sync paused'
                : account.lastSync
                  ? 'Last sync'
                  : 'Waiting for the first sync'}
          </strong>
        </span>
        {account.error && !account.syncing && <span className="small">{account.error}</span>}
        {account.lastSync && (
          <span className="small">
            {account.syncing || account.error ? 'Last sync · ' : ''}
            {dateLabel(account.lastSync)}
          </span>
        )}
        {!!account.retryAt && !account.syncing && (
          <span className="small">Retry from {dateLabel(account.retryAt)}</span>
        )}
        <div className="stats">
          <span>
            <b>{account.watched}</b> watched
          </span>
          <span>
            <b>{account.pending}</b> without movie details
          </span>
        </div>
      </div>
      {account.canReconnect && account.enabled && !account.syncing && (
        <button type="button" className="primary" disabled={busy} onClick={() => setReconnecting(true)}>
          <RefreshCw /> Reconnect {source}
        </button>
      )}
      {account.pending > 0 && (
        <p className="small">
          Matching prioritizes recent watches. Movies with a known ID stay excluded even before their details
          load. Some older or unsupported titles may lack details.
        </p>
      )}
      <p className="small">
        Disconnecting removes the encrypted {source} session and its synced watches from ReelFern. Your{' '}
        {source} history, ratings, manual watches and other connections stay intact.
      </p>
      <div className="line wrapline">
        <button type="button" disabled={busy} className="danger" onClick={disconnect}>
          <Unlink /> Disconnect {source}
        </button>
      </div>
      <HistoryGuide source={source} />
    </>
  )
}

type Session =
  | { app: 'Nuvio'; login: Awaited<ReturnType<typeof loginNuvio>> }
  | { app: 'Stremio'; login: Awaited<ReturnType<typeof loginStremio>> }
type ProfileChoice = { id: string; name: string; locked: boolean; hasPin: boolean }

async function signInTo(source: Source, email: string, password: string): Promise<Session> {
  return source === 'Nuvio'
    ? { app: source, login: await loginNuvio(email, password) }
    : { app: source, login: await loginStremio(email, password) }
}

function Connect({ source, changed, reconnect }: Props & { reconnect?: string }) {
  const { busy, post, run } = useProfile()
  const email = useRef<HTMLInputElement>(null)
  const password = useRef<HTMLInputElement>(null)
  const pin = useRef<HTMLInputElement>(null)
  const credentials = useRef<Session | null>(null)
  const [profiles, setProfiles] = useState<ProfileChoice[]>([])
  const [choice, setChoice] = useState<string>()
  const [error, setError] = useState('')
  const [signingIn, setSigningIn] = useState(false)
  const [pairing, setPairing] = useState<Awaited<ReturnType<typeof startStremioLink>>>()
  const [opened, setOpened] = useState(false)
  const [hint, setHint] = useState<string>()

  // Account credentials live only in the form. Session tokens stay in memory
  // while the viewer chooses a profile, and are sent only on explicit consent.
  const clearSession = useCallback(() => {
    credentials.current = null
    setProfiles([])
    setHint(undefined)
    setChoice(undefined)
    setError('')
  }, [])
  useEffect(() => {
    if (!profiles.length) return
    function expire() {
      clearSession()
      setError('Profile selection expired. Sign in again to continue.')
    }
    const timer = window.setTimeout(expire, 5 * 60_000)
    window.addEventListener('pagehide', expire)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pagehide', expire)
    }
  }, [profiles, clearSession])

  useEffect(() => {
    if (!pairing) return
    function expire() {
      pairing?.cancel()
      setPairing(undefined)
      setError('This sign-in link expired. Start again to get a fresh link.')
    }
    const timer = window.setTimeout(expire, Math.max(0, pairing.expires - Date.now()))
    window.addEventListener('pagehide', expire)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pagehide', expire)
      pairing.cancel()
    }
  }, [pairing])

  function pair() {
    void run(async () => {
      clearSession()
      try {
        if (!pairing) {
          if (password.current) password.current.value = ''
          setOpened(false)
          setPairing(await startStremioLink())
          return
        }
        const login = await pairing.check()
        if (!login) {
          setError(
            'Stremio hasn’t confirmed sign-in. Finish in the other tab and check again, or cancel to get a fresh link.',
          )
          return
        }
        setPairing(undefined)
        credentials.current = { app: 'Stremio', login }
        setHint(login.accountHint)
        setProfiles(login.profiles)
      } catch (error) {
        if (error instanceof StremioError && error.reason === 'expired') setPairing(undefined)
        setError(error instanceof StremioError ? error.message : 'Couldn’t connect to Stremio. Try again.')
      }
    })
  }

  function signIn() {
    void run(async () => {
      if (!email.current || !password.current) return
      clearSession()
      setSigningIn(true)
      try {
        const login = signInTo(source, email.current.value.trim(), password.current.value)
        password.current.value = ''
        const result = await login
        if (!result.login.profiles.length) {
          setError(`No profiles found. Set up your profile in ${source} first.`)
          return
        }
        credentials.current = result
        setProfiles(
          result.app === 'Nuvio'
            ? result.login.profiles.map(({ index, name, locked }) => ({
                id: String(index),
                name,
                locked,
                hasPin: false,
              }))
            : result.login.profiles,
        )
      } catch (err) {
        setError(
          (err instanceof NuvioError || err instanceof StremioError) && err.reason === 'credentials'
            ? `${source} couldn’t sign you in. Check your email and password.`
            : `Couldn’t load your ${source} profiles. Try again in a moment.`,
        )
      } finally {
        setSigningIn(false)
      }
    })
  }
  const selected = profiles.find((profile) => profile.id === choice && !profile.locked)
  function connect() {
    const session = credentials.current
    if (!selected || !session || session.app !== source) return
    const mode = reconnect ? { reconnect: true } : {}
    void run(
      async () => {
        if (session.app === 'Stremio') {
          const selection = selectStremio(session.login, selected.id, pin.current?.value ?? '')
          if (pin.current) pin.current.value = ''
          const authKey = await selection.catch(() => {
            throw new Error('Stremio couldn’t verify that profile. Check the selected profile and try again.')
          })
          if (session !== credentials.current) throw new Error('Session expired. Sign in again.')
          await post('stremio/connect', { authKey, profileId: selected.id, ...mode })
        } else {
          const { access, refresh } = session.login
          await post('nuvio/connect', { access, refresh, index: Number(selected.id), ...mode })
        }
        clearSession()
        changed()
      },
      reconnect
        ? `${source} reconnected. Your watches are saved and sync will resume in the background.`
        : `${source} connected. ReelFern will check for watched movies in the background.`,
    )
  }
  if (pairing)
    return (
      <div className="stack">
        <h2>Sign in on Stremio</h2>
        <p>
          In the new tab, choose <b>Login with Facebook</b> or another sign-in method on Stremio. Approve the
          device link, then return here and check your account.
        </p>
        <a
          className="button primary"
          target="_blank"
          rel="noopener noreferrer"
          href={pairing.href}
          onClick={() => setOpened(true)}
          onAuxClick={() => setOpened(true)}
          onContextMenu={() => setOpened(true)}
        >
          Open Stremio <ArrowUpRight />
        </a>
        <p className="small">
          This private link works here for three minutes. Don’t share it. Approval gives this browser a
          Stremio session. Only {reconnect ? 'Reconnect & sync' : 'Connect & sync'} saves it to ReelFern.
        </p>
        {error && (
          <p role="alert" className="warning">
            {error}
          </p>
        )}
        <button type="button" onClick={pair} disabled={busy || !opened}>
          <RefreshCw /> Check Stremio sign-in
        </button>
        <button
          type="button"
          className="plain"
          disabled={busy}
          onClick={() => {
            pairing.cancel()
            setPairing(undefined)
            clearSession()
          }}
        >
          Cancel
        </button>
      </div>
    )
  if (profiles.length)
    return (
      <form
        className="stack"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault()
          connect()
        }}
      >
        {hint && (
          <p className="small">
            Check that <b>{hint}</b> is your Stremio account before connecting.
          </p>
        )}
        {reconnect && (
          <p>
            Choose the original profile, <b>{reconnect}</b>, to keep its saved watches.
          </p>
        )}
        <fieldset className="history-profiles">
          <legend>Choose your {source} profile</legend>
          {profiles.map((profile) => (
            <label className="history-profile line" key={profile.id}>
              <input
                type="radio"
                name="history-profile"
                checked={choice === profile.id}
                onChange={() => setChoice(profile.id)}
                disabled={busy || profile.locked}
              />
              {profile.name}
              {(profile.locked || profile.hasPin) && (
                <span className="line small">
                  <LockKeyhole /> {profile.locked ? 'Locked' : 'PIN required'}
                </span>
              )}
            </label>
          ))}
        </fieldset>
        {profiles.some((profile) => profile.locked) && (
          <p className="small">
            {source === 'Nuvio'
              ? 'Only profiles Nuvio confirms are unlocked can sync. Check the profile in Nuvio and try again.'
              : 'Locked profiles are unavailable. Check your profile in Stremio.'}
          </p>
        )}
        {selected?.hasPin && source === 'Stremio' && (
          <label className="stack tight">
            Stremio profile PIN
            <input
              key={selected.id}
              ref={pin}
              type="password"
              inputMode="numeric"
              pattern="[0-9]{1,12}"
              maxLength={12}
              autoComplete="off"
              required
              disabled={busy}
            />
            <span className="small">Your PIN goes directly to Stremio for verification.</span>
          </label>
        )}
        {profiles.some((profile) => !profile.locked) && (
          <>
            <p className="small">
              Connecting lets ReelFern store an encrypted {source} session for automatic sync.{' '}
              {source === 'Nuvio'
                ? 'The session has account-wide access. Sync reads profile details and your selected profile’s watch history.'
                : 'The session can access more than watch history. ReelFern reads your selected profile’s library to identify watched movies.'}{' '}
              ReelFern never changes your {source} data. Reading your saved add-ons requires separate
              permission in Install.
            </p>
            <button type="submit" className="primary" disabled={busy || !selected}>
              <RefreshCw /> {reconnect ? 'Reconnect & sync' : 'Connect & sync'}
            </button>
          </>
        )}
        <button type="button" disabled={busy} onClick={clearSession}>
          Cancel
        </button>
      </form>
    )
  return (
    <>
      <div>
        <h2>{source} watch history</h2>
        {reconnect ? (
          <p>
            Sign in to the same account and choose <b>{reconnect}</b>. This replaces the session and keeps
            your saved watches.
          </p>
        ) : (
          <p>Sign in to choose which {source} profile to sync. You’ll confirm before sharing a session.</p>
        )}
      </div>
      {source === 'Stremio' && (
        <div className="stack tight">
          <button type="button" onClick={pair} disabled={busy}>
            Use Stremio Link <ArrowRight />
          </button>
          <p className="small">
            Use Facebook or an existing Stremio sign-in on Stremio’s website. Never enter your Facebook
            password here. You can also{' '}
            <a
              href="https://stremio.zendesk.com/hc/en-us/articles/9877172192786-How-to-use-Facebook-created-account-with-email-and-password"
              target="_blank"
              rel="noopener noreferrer"
            >
              set a Stremio password
            </a>{' '}
            for the same account.
          </p>
        </div>
      )}
      <form
        className="stack"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault()
          signIn()
        }}
      >
        <label className="stack tight">
          {source} email
          <input
            type="email"
            ref={email}
            autoCapitalize="none"
            spellCheck={false}
            maxLength={320}
            required
            disabled={busy}
          />
        </label>
        <label className="stack tight">
          {source} password
          <input type="password" ref={password} autoComplete="off" required disabled={busy} />
        </label>
        <p className="line small">
          <LockKeyhole /> Your browser sends your email and password directly to {source}. ReelFern never
          stores them.
        </p>
        {error && (
          <p className="warning" role="alert">
            {error}
          </p>
        )}
        <button className="primary" type="submit" disabled={busy}>
          {signingIn ? (
            <>
              <LoaderCircle className="spin" /> Signing in…
            </>
          ) : (
            <>
              Sign in to {source} <ArrowRight />
            </>
          )}
        </button>
      </form>
      <HistoryGuide source={source} />
    </>
  )
}
