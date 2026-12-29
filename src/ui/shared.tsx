import { type RefObject, createContext, useContext, useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import type { Status } from '../shared/types'

export class RequestError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message)
  }
}

export async function api<T>(path: string, payload?: unknown, csrf?: string): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api/${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      keepalive: payload !== undefined && (path === 'journey' || path === 'install' || path === 'feedback'),
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers:
        payload === undefined
          ? {}
          : { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF': csrf } : {}) },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    })
  } catch {
    throw new RequestError('Could not reach ReelFern. Check your connection and try again.', 0)
  }
  const json = (await response.json().catch(() => null)) as { error?: unknown } | null
  if (!response.ok || json === null)
    throw new RequestError(
      typeof json?.error === 'string' ? json.error : 'ReelFern is unavailable. Try again later.',
      response.status,
    )
  return json as T
}

// A sync can replace a rating or swap one watched movie for another
// without changing any totals. Matching pending watches also changes eligibility.
export function librarySyncKey({ nuvio, stremio, traktHistory, traktRatings }: Status) {
  return [
    traktRatings.lastSync,
    ...[nuvio, stremio, traktHistory].flatMap(({ lastSync, watched, pending }) => [lastSync, watched, pending]),
  ].join('-')
}

export const views = ['Ratings', 'My rows', 'Install', 'Account'] as const
export type View = (typeof views)[number]
export const ratingSources = [
  'IMDb CSV',
  'Letterboxd',
  'Nuvio',
  'Stremio',
  'Manual',
  'IMDb profile',
  'Trakt',
] as const
export type RatingSource = (typeof ratingSources)[number]
export type GoOptions = { source?: RatingSource; focus?: 'popular' }
interface Context {
  status: Status
  busy: boolean
  unsavedKey: boolean
  ratingWrites: RefObject<Promise<void>>
  manifest: string
  remember: (value: string) => void
  go: (view: View, options?: GoOptions) => void
  run: (operation: () => Promise<void>, message?: string) => Promise<void>
  signOut: () => void
  reload: () => void
  post: <T>(path: string, body?: unknown) => Promise<T>
}

export const Profile = createContext<Context | null>(null)
export function useProfile() {
  const context = useContext(Profile)
  if (!context) throw new Error('Sign in to continue.')
  return context
}

export function Secret({
  label,
  value,
  copy,
  masked = true,
  onCopied,
}: {
  label: string
  value: string
  copy: string
  masked?: boolean
  onCopied?: () => void
}) {
  const field = useRef<HTMLInputElement>(null)
  const timer = useRef<number | undefined>(undefined)
  const [result, setResult] = useState('')
  const [reveal, setReveal] = useState(!masked)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  async function copyValue() {
    window.clearTimeout(timer.current)
    try {
      await navigator.clipboard.writeText(value)
      if (!field.current) return
      onCopied?.()
      setResult('Copied')
      timer.current = window.setTimeout(() => setResult(''), 3500)
    } catch {
      setReveal(true)
      requestAnimationFrame(() => {
        field.current?.focus()
        field.current?.select()
      })
      setResult('Select and copy the text above.')
    }
  }
  return (
    <div className="secret stack tight">
      <div className="between">
        <strong>{label}</strong>
        {masked && (
          <button className="plain" type="button" onClick={() => setReveal(!reveal)}>
            {reveal ? 'Hide' : 'Show'}
          </button>
        )}
      </div>
      <div className="line">
        <input
          ref={field}
          aria-label={label}
          readOnly
          value={reveal || !masked ? value : '••••••••••••••••••••••••'}
          onFocus={(event) => event.currentTarget.select()}
          spellCheck={false}
        />
        <button type="button" className="primary" onClick={copyValue}>
          {result === 'Copied' ? <Check /> : <Copy />}
          {copy}
        </button>
      </div>
      <span className="small accent" role="status">
        {result}
      </span>
    </div>
  )
}

export function dateLabel(when: number | null) {
  return when
    ? new Date(when).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : 'No update yet'
}
