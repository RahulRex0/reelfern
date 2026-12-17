import { CircleCheck, CircleHelp, LoaderCircle, TriangleAlert } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { InstallStatus } from '../shared/types'
import { api, dateLabel, RequestError, useProfile } from './shared'

type CheckState = InstallStatus | 'starting' | 'offline' | 'retry' | null
type InstallAction = 'copy' | 'stremio' | 'nuvio' | 'recheck'

// Observe the panel, independently of the TV link and its verification
// component. A refresh or link change while the panel is visible isn't an exit.
export function useInstallJourney(active: boolean, preparing: boolean) {
  const {
    status: { csrf, fixture },
  } = useProfile()
  const waiting = useRef(false)
  const opened = useRef('')
  useEffect(() => {
    if (active) waiting.current = preparing
  }, [active, preparing])
  useEffect(() => {
    if (!active || fixture) return
    const report = (event: 'open' | 'leftPreparing') => {
      void api('journey', { event }, csrf).catch(() => {
        // Setup must still work offline. Allow an open retry on the next visit.
        if (event === 'open' && opened.current === csrf) opened.current = ''
      })
    }
    if (opened.current !== csrf) {
      opened.current = csrf
      report('open')
    }
    // Browsers can send visibilitychange followed by pagehide and unmount
    // for the same departure. Record it once and re-arm on return.
    let away = false
    function leave() {
      if (!away && waiting.current) report('leftPreparing')
      away = true
    }
    function visibility() {
      if (document.hidden) leave()
      else away = false
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', leave)
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', leave)
      leave()
    }
  }, [active, csrf, fixture])
}

// Never request the private manifest or catalog here. Only actual add-on
// requests should advance verification. Install remounts when the link changes.
export function useInstallCheck(enabled: boolean) {
  const { status, post, signOut, reload } = useProfile()
  const { linkFingerprint } = status
  const [state, setState] = useState<CheckState>(null)
  const begin = useRef<((action: InstallAction) => void) | null>(null)

  useEffect(() => {
    if (!enabled || !linkFingerprint) {
      setState(null)
      return
    }
    let generation = 0
    let starting = false
    let retry = false
    let timer: number
    let since = Date.now()

    async function check(action?: InstallAction) {
      // A copy or new app launch supersedes any outstanding status read. A
      // delayed reply from the last installation cannot confirm this one.
      const fresh = action !== undefined
      if (!fresh && (starting || document.hidden || retry)) return
      const current = ++generation
      window.clearTimeout(timer)
      if (fresh) {
        starting = true
        since = Date.now()
        setState('starting')
      }
      try {
        const next = fresh
          ? await post<InstallStatus>('install', { linkFingerprint, action })
          : await api<InstallStatus>('install')
        if (current !== generation) return
        if (next.linkFingerprint !== linkFingerprint) {
          setState(null)
          reload()
          return
        }
        retry = false
        setState(next)
        if (next.rowAt) return
      } catch (error) {
        if (current !== generation) return
        if (error instanceof RequestError && error.code === 401) return signOut()
        if (error instanceof RequestError && error.code === 409) reload()
        // If we couldn't start a fresh check, a later GET might still contain
        // an earlier delivery. Ask for an explicit retry before polling again.
        retry = fresh
        setState(fresh ? 'retry' : 'offline')
        if (fresh) return
      } finally {
        if (fresh && current === generation) starting = false
      }
      const age = Date.now() - since
      if (!document.hidden) {
        timer = window.setTimeout(() => void check(), age < 180000 ? 3000 : age < 600000 ? 15000 : 60000)
      }
    }

    function onVisibility() {
      window.clearTimeout(timer)
      if (!document.hidden) {
        since = Date.now()
        void check()
      }
    }

    begin.current = (action) => void check(action)
    void check()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      generation++
      begin.current = null
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled, linkFingerprint, post, reload, signOut])

  return { state, start: (action: InstallAction) => begin.current?.(action) }
}

const issues = {
  preparing: ['Your app requested movies too early', 'Your picks are ready now. Reopen Home to load them.'],
  empty: ['This row was empty', 'Open another ReelFern row or choose more rows in My rows.'],
  failed: ['The row request failed', 'Check that your app has the current TV link and reopen Home.'],
}

export function DeliveryStatus({ state, start }: ReturnType<typeof useInstallCheck>) {
  const feedback = useRef<HTMLDivElement>(null)
  // The app buttons sit below the link, sometimes a full screen away on a
  // phone. Bring the feedback into view after the user acts, never on polls.
  useEffect(() => {
    if (state === 'starting') feedback.current?.scrollIntoView({ block: 'nearest' })
  }, [state])
  if (!state) return null
  const check = typeof state === 'string' ? null : state
  const since = check?.startedAt ?? check?.manifestAt ?? check?.attemptAt
  const delivered = check?.rowAt
  const issue = check?.outcome && check.outcome !== 'served' ? issues[check.outcome] : null
  const network = state === 'offline' || state === 'retry'
  const warn = network || (!delivered && issue)
  if (check && !since && !delivered) return null

  let title = 'Waiting for your app'
  let detail = 'Install the link in Stremio or Nuvio. ReelFern will check for movie requests automatically.'
  if (network) {
    title = 'Couldn’t check delivery'
    detail = state === 'retry' ? 'Check your connection and try again.' : 'ReelFern will retry automatically.'
  } else if (delivered) {
    title = 'Movies delivered'
    detail = `ReelFern sent movies through this link on ${dateLabel(delivered)}. Check Home in your app.`
  } else if (issue) {
    title = issue[0]
    detail = issue[1]
  } else if (check?.manifestAt) {
    title = 'TV link opened'
    detail = 'Confirm Install in your app, then reopen Home on the same profile to load your movies.'
  }

  return (
    <div className={`link-feedback${warn ? ' caution' : ''}`} ref={feedback}>
      {warn ? <TriangleAlert /> : delivered ? <CircleCheck /> : <LoaderCircle className="spin" />}
      <div role="status" aria-atomic="true">
        <strong>{title}</strong>
        <p className="small">{detail}</p>
        {check && !delivered && since && check.now - since >= 60000 && (
          <div className="link-help">
            <strong className="line">
              <CircleHelp /> Need help?
            </strong>
            <p className="small">
              Check that ReelFern appears in Addons on the same profile as your TV. If it’s missing, paste the
              full link and choose Install. Reopen the app and look for ReelFern on Home.
            </p>
          </div>
        )}
      </div>
      {(!!delivered || state === 'retry') && (
        <button type="button" onClick={() => start('recheck')}>
          Check again
        </button>
      )}
    </div>
  )
}
