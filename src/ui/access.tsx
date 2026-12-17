import { useMemo, useState } from 'react'
import {
  Download,
  KeyRound,
  LoaderCircle,
  LogOut,
  RefreshCw,
  Trash2,
  TriangleAlert,
  Unlink,
} from 'lucide-react'
import type { Status } from '../shared/types'
import { DeliveryStatus, useInstallCheck } from './install-check'
import { VerifyAddon } from './verify-addon'
import { qrMatrix } from './qr'
import { dateLabel, Secret, useProfile } from './shared'

function QrCode({ matrix, label }: { matrix: boolean[][]; label: string }) {
  const n = matrix.length
  const cells: string[] = []
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) cells.push(`M${c},${r}h1v1h-1z`)
    }
  }
  return (
    <div className="qr-box">
      <svg
        viewBox={`-3 -3 ${n + 6} ${n + 6}`}
        width={156}
        height={156}
        role="img"
        aria-label={label}
        shapeRendering="crispEdges"
      >
        <rect x={-3} y={-3} width={n + 6} height={n + 6} fill="#ffffff" rx={2} />
        <path d={cells.join('')} fill="#0b1512" />
      </svg>
    </div>
  )
}

// The authenticated preview uses the same enabled rows and exclusions as the
// add-on. An existing row remains available during a background refresh.
export function readyRows(status: Status) {
  return status.preferences.rows.filter((row) => status.preview[row]?.length).length
}

export function preparingLink(status: Status) {
  return !!status.progress && !status.retryAt && !status.error && !readyRows(status)
}

export function hasTasteSignal(status: Status) {
  return (
    status.counts.movies > 0 ||
    status.traktConnected ||
    Boolean(status.stremio.name || status.nuvio.name) ||
    status.stremio.watched > 0 ||
    status.nuvio.watched > 0
  )
}

export function needsTasteSetup(status: Status) {
  return status.mode === 'discovery' && !hasTasteSignal(status)
}

export function Install() {
  const { manifest, remember, post, run, busy, status, go } = useProfile()
  function rotate() {
    if (
      status.hasLink &&
      !confirm(
        'Replace your link? All installed copies will stop working. Reinstall the new link on your devices.',
      )
    )
      return
    void run(async () => {
      const result = await post<{ manifest: string }>('rotate')
      remember(result.manifest)
    }, 'A new TV link is ready.')
  }
  function revoke() {
    if (!confirm('Revoke your TV link? All installed copies will stop working.')) return
    void run(async () => {
      await post('revoke')
      remember('')
    }, 'TV link revoked.')
  }
  const readyCount = readyRows(status)
  const totalRows = status.preferences.rows.length
  const movies = readyCount > 0
  const showSetupPrompt = needsTasteSetup(status)
  const historyProviders = [status.stremio.enabled && 'Stremio', status.nuvio.enabled && 'Nuvio'].filter(
    Boolean,
  ) as ('Stremio' | 'Nuvio')[]
  const missingSourceText =
    historyProviders.length === 2
      ? 'rated any movies or synced Stremio or Nuvio'
      : historyProviders.length === 1
        ? `rated any movies or synced ${historyProviders[0]}`
        : 'rated any movies'
  const setupAction = historyProviders.length ? 'add ratings or watch history' : 'add ratings'
  const setupTitle =
    readyCount > 0 && readyCount < totalRows
      ? `Only ${readyCount} of ${totalRows} rows ${readyCount === 1 ? 'has' : 'have'} movies — ${setupAction} first`
      : `${historyProviders.length ? 'Add ratings or watch history' : 'Add ratings'} to personalize your rows`
  const showLink =
    movies && status.hasLink && !!manifest && (!status.manifest || status.manifest === manifest)
  const qr = useMemo(() => (showLink ? qrMatrix(manifest) : null), [showLink, manifest])
  const verify = showLink && !status.fixture
  const ready = verify && manifest.startsWith('https://')
  const delivery = useInstallCheck(verify)
  const revokeButton = status.hasLink && (
    <button type="button" className="danger" disabled={busy} onClick={revoke}>
      <Unlink /> Revoke link
    </button>
  )
  return (
    <div className="stack">
      {showSetupPrompt && (
        <section className="link-feedback caution setup-nudge" aria-label="Personalize your movie rows">
          <TriangleAlert />
          <div className="stack tight">
            <strong>{setupTitle}</strong>
            <p className="small">
              You haven’t {missingSourceText} yet, so only generic discovery rows will show. Your TV link
              stays the same if you install now.
            </p>
            <div className="line wrapline setup-nudge-actions">
              {status.stremio.enabled && (
                <button type="button" disabled={busy} onClick={() => go('Ratings', { source: 'Stremio' })}>
                  Connect Stremio
                </button>
              )}
              {status.nuvio.enabled && (
                <button type="button" disabled={busy} onClick={() => go('Ratings', { source: 'Nuvio' })}>
                  Connect Nuvio
                </button>
              )}
              <button type="button" disabled={busy} onClick={() => go('Ratings', { focus: 'popular' })}>
                Rate movies
              </button>
            </div>
          </div>
        </section>
      )}
      <section className="panel stack">
        <h2>TV link</h2>
        {preparingLink(status) ? (
          <div className="link-feedback" role="status">
            <LoaderCircle className="spin" />
            <div>
              <strong>Preparing your TV link…</strong>
              <p className="small">Your link will appear here as soon as your first movie row is ready.</p>
            </div>
          </div>
        ) : !movies ? (
          <div className="link-feedback caution">
            <TriangleAlert />
            <div role="status">
              <strong>No movies ready yet</strong>
              <p className="small">
                {status.retryAt
                  ? `Try Refresh from ${dateLabel(status.retryAt)}.`
                  : 'Use Refresh above to try again, or enable more movie rows in My rows.'}
              </p>
            </div>
            <button type="button" disabled={busy} onClick={() => go('My rows')}>
              Review rows
            </button>
          </div>
        ) : showLink ? (
          <>
            <p>
              Install this link in Stremio or Nuvio to show your movie rows. The link stays the same when your
              picks update.
            </p>
            <div className="qr-wrap">
              <div className="stack tight qr-copy">
                <Secret
                  key={manifest}
                  label="Manifest URL"
                  value={manifest}
                  copy="Copy link"
                  masked={false}
                  onCopied={() => delivery.start('copy')}
                />
                <p className="small">
                  {qr
                    ? 'Scan the QR code or copy the link, then paste it in Stremio or Nuvio and choose Install.'
                    : 'Copy or paste this link in Stremio or Nuvio.'}
                </p>
              </div>
              {qr && <QrCode matrix={qr} label="QR code for TV manifest URL" />}
            </div>
            {verify && <DeliveryStatus {...delivery} />}
          </>
        ) : (
          <p className="warning">
            {status.hasLink
              ? 'Your installed link still works. Older links created before this update were not stored on the server; click Replace link once to save and show a new link here.'
              : 'No active TV link. Generate one to install ReelFern.'}
          </p>
        )}
        {showLink && !ready && (
          <p className="warning">Local preview only. Installation requires a live HTTPS address.</p>
        )}
        {movies ? (
          <div className="line wrapline">
            <button type="button" disabled={busy} onClick={rotate}>
              <RefreshCw />
              {status.hasLink ? 'Replace link' : 'Generate link'}
            </button>
            {revokeButton}
          </div>
        ) : (
          status.hasLink && (
            <details>
              <summary className="small">Manage TV link</summary>
              {revokeButton}
            </details>
          )
        )}
      </section>
      <div className="halves">
        <section className="panel stack">
          <h2>Stremio</h2>
          <ol className="guide">
            <li>
              Sign in to{' '}
              <a href="https://web.stremio.com" target="_blank" rel="noreferrer">
                Stremio Web
              </a>{' '}
              with the same account and profile as your TV.
            </li>
            <li>
              Open <b>Addons → Add Addon</b>. Paste the full manifest URL and select <b>Install</b>.
            </li>
            <li>Reopen Stremio on Android TV. Check Home for your movie rows.</li>
          </ol>
          {ready && (
            <a
              className="button"
              href={manifest.replace('https:', 'stremio:')}
              onClick={() => delivery.start('stremio')}
            >
              Open in Stremio
            </a>
          )}
        </section>
        <section className="panel stack">
          <h2>Nuvio</h2>
          <ol className="guide">
            <li>
              Open{' '}
              <a href="https://nuvio.tv" target="_blank" rel="noreferrer">
                nuvio.tv
              </a>{' '}
              and go to <b>Account → Addons</b>.
            </li>
            <li>
              Paste the full manifest URL for your TV profile. You can also use{' '}
              <b>Settings → Content &amp; Discovery → Addons</b> in the app.
            </li>
            <li>Reopen Nuvio on Android TV and check for ReelFern on the same profile.</li>
          </ol>
          {ready && (
            <a
              className="button"
              href={manifest.replace('https:', 'nuvio:')}
              onClick={() => delivery.start('nuvio')}
            >
              Open in Nuvio
            </a>
          )}
        </section>
      </div>
      {ready && <VerifyAddon />}
      <p className="small">
        ReelFern recommends movies only (TV series are not included yet). Keep your existing playback
        providers installed.
      </p>
    </div>
  )
}

export function Account() {
  const { status, post, signOut, busy, run } = useProfile()
  const retries = [
    { name: 'Movie rows', at: status.retryAt },
    { name: 'Nuvio', at: status.nuvio.retryAt },
    { name: 'Stremio', at: status.stremio.retryAt },
  ].filter(({ at }) => at)
  const [confirming, setConfirming] = useState(false)
  const [confirmation, setConfirmation] = useState('')
  return (
    <div className="split">
      <section className="panel stack">
        <h2>Profile &amp; data</h2>
        <p className="line">
          <KeyRound /> Keep your recovery key safe. It’s the only way to sign in again.
        </p>
        <div className="line wrapline">
          <a className="button" href="/api/export" download="reelfern.json">
            <Download /> Export profile
          </a>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await post('logout')
                signOut()
              }, 'Signed out.')
            }
          >
            <LogOut /> Sign out
          </button>
        </div>
        <hr />
        <h3>Delete profile</h3>
        <p>
          Deleting your profile permanently removes your ratings, settings, pending jobs, stored rows and
          access links.
        </p>
        {!confirming ? (
          <button type="button" className="danger" disabled={busy} onClick={() => setConfirming(true)}>
            <Trash2 /> Delete profile
          </button>
        ) : (
          <form
            className="stack"
            onSubmit={(event) => {
              event.preventDefault()
              if (confirmation === 'DELETE')
                void run(async () => {
                  await post('delete', { confirm: true })
                  signOut()
                }, 'Profile deleted.')
            }}
          >
            <label className="stack tight">
              Type DELETE to confirm
              <input
                value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)}
                autoComplete="off"
              />
            </label>
            <div className="line wrapline">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setConfirmation('')
                  setConfirming(false)
                }}
              >
                Cancel
              </button>
              <button type="submit" className="danger" disabled={confirmation !== 'DELETE' || busy}>
                Delete permanently
              </button>
            </div>
          </form>
        )}
      </section>
      <section className="panel stack">
        <h2>Refresh schedule</h2>
        <div>
          <b>Last successful update</b>
          <p>{dateLabel(status.lastUpdate)}</p>
        </div>
        <div>
          <b>Next scheduled check</b>
          <p>{status.nextDue ? dateLabel(status.nextDue) : 'Due now'}</p>
        </div>
        <div>
          <b>Retry status</b>
          {retries.length ? (
            retries.map(({ name, at }) => (
              <p key={name}>
                {name} · Retry from {dateLabel(at)}
              </p>
            ))
          ) : (
            <p>{status.progress || 'No retry pending'}</p>
          )}
        </div>
        <div>
          <b>Provider limits</b>
          <p className="small">
            Updates share a daily processing budget. Matching can pause when TMDB asks us to wait or the
            budget runs low. Your published picks stay available while you wait.
          </p>
        </div>
      </section>
    </div>
  )
}
