import { day, fixture, sql } from './common'

export type ErrorSource = 'http' | 'workflow' | 'cron' | 'history'

export function sanitizeReason(raw: string): string {
  const cleaned = raw
    .replace(/https?:\/\/[^\s'"]+/gi, '[url]')
    .replace(/\/a\/[A-Za-z0-9_-]{12,}/g, '/a/[redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[id]')
    .replace(/\btt\d{7,10}\b/gi, '[title]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[token]')
    .replace(/\s+/g, ' ')
    .trim()
  return (cleaned || 'Unknown error').slice(0, 140)
}

export function routePhase(url: URL): string {
  const path = url.pathname
  if (path === '/manifest.json') return 'addon:public-manifest'
  if (path.startsWith('/a/')) {
    if (path.endsWith('/manifest.json')) return 'addon:manifest'
    if (path.includes('/catalog/')) return 'addon:catalog'
    if (path.endsWith('/configure')) return 'addon:configure'
    return 'addon:other'
  }
  if (path.startsWith('/api/')) {
    const parts = path.split('/').filter(Boolean).slice(0, 3)
    return `/${parts.join('/')}`.slice(0, 48)
  }
  if (path === '/configure' || path === '/configure.html') return 'ui:configure'
  return 'assets'
}

function classify(error: unknown): { code: string; reason: string } {
  if (error instanceof Error) {
    const raw = error.message || error.name || 'Error'
    const d1 = /\b(D1_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+)\b/.exec(raw)
    const code = (d1?.[1] ?? error.constructor?.name ?? error.name ?? 'Error').slice(0, 48)
    return { code, reason: sanitizeReason(raw) }
  }
  return { code: 'UnknownError', reason: sanitizeReason(String(error ?? 'Unknown error')) }
}

export async function recordError(
  env: Env,
  source: ErrorSource,
  phase: string,
  error: unknown,
  overrideCode?: string,
  overrideReason?: string,
) {
  const info = classify(error)
  const safePhase = phase.slice(0, 48) || 'unknown'
  const safeCode = (overrideCode ?? info.code).slice(0, 48) || 'Error'
  const safeReason = sanitizeReason(overrideReason ?? info.reason)
  const now = Date.now()
  const utcDay = Math.floor(now / day)
  if (!fixture(env)) {
    console.error(
      JSON.stringify({
        event: 'reelfern_error',
        source,
        phase: safePhase,
        code: safeCode,
        reason: safeReason,
      }),
    )
  }
  try {
    await sql(
      env,
      `INSERT INTO error_events(utc_day,source,phase,code,reason,count,last_at)
       VALUES(?,?,?,?,?,1,?)
       ON CONFLICT(utc_day,source,phase,code,reason)
       DO UPDATE SET count=count+1,last_at=excluded.last_at`,
      utcDay,
      source,
      safePhase,
      safeCode,
      safeReason,
      now,
    ).run()
  } catch {
    // Best effort: never let diagnostic telemetry trigger a secondary failure.
  }
}
