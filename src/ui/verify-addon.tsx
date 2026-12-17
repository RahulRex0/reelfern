import { useState } from 'react'
import { LoaderCircle, ShieldCheck } from 'lucide-react'
import { useProfile } from './shared'

type Source = 'stremio' | 'nuvio'
type Result = { saved: boolean; checkedAt: number }

function CheckService({ source }: { source: Source }) {
  const { status, post, busy, run } = useProfile()
  const [result, setResult] = useState<Result>()
  const [checking, setChecking] = useState(false)
  const service = source === 'stremio' ? 'Stremio' : 'Nuvio'
  function check() {
    void run(async () => {
      setResult(undefined)
      setChecking(true)
      try {
        setResult(
          await post<Result>('verify-addon', {
            source,
            consent: true,
            linkFingerprint: status.linkFingerprint,
            revision: status.verifyRevision,
          }),
        )
      } finally {
        setChecking(false)
      }
    })
  }
  return (
    <div className="stack tight">
      <div className="line wrapline">
        <button type="button" onClick={check} disabled={busy}>
          {checking ? <LoaderCircle className="spin" /> : <ShieldCheck />}
          Allow one {service} check
        </button>
        <span className="small">{status[source].name}</span>
      </div>
      <div role="status" className="small">
        {checking
          ? 'Checking saved add-ons…'
          : result && (
              <>
                <b>
                  {result.saved
                    ? `TV link saved in ${service}`
                    : `Link missing from the synced ${service} list`}
                </b>
                {' · '}
                {new Date(result.checkedAt).toLocaleTimeString()}
                {!result.saved && ' Check your app’s profile and sync, then try again.'}
              </>
            )}
      </div>
    </div>
  )
}

export function VerifyAddon() {
  const { status } = useProfile()
  const linked = (['stremio', 'nuvio'] as const).filter((s) => status[s].enabled && status[s].name)
  if (!linked.length || status.verifyRevision == null) return null
  return (
    <details className="panel">
      <summary>Check saved add-ons (optional)</summary>
      <div className="stack">
        <p className="small">
          Allow ReelFern to use your linked session to read this profile’s saved add-ons once. The list can
          contain private links. ReelFern discards it and keeps only the result and time for installation
          counts. This won’t change your account. A saved add-on may be disabled.
        </p>
        {linked.map((source) => (
          <CheckService key={`${source}:${status[source].name}`} source={source} />
        ))}
      </div>
    </details>
  )
}
