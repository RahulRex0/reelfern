import { rowLabel, shelfKey, type Preferences, type RowId, type SavedPick } from '../shared/types'
import { check, digest, excluded, fixture, sql, type Profile } from './common'

const pageSize = 20
const id = 'io.github.rahulrex0.reelfern'
function label(row: RowId, p: Profile, prefs: Preferences) {
  if (row === 'for-you' && p.mode !== 'personalized')
    return p.mode === 'exploration' ? 'Exploratory Picks' : 'Discover Movies'
  if (row === 'because' && prefs.exposeFavorite && p.favorite) return `Because You Watched ${p.favorite}`
  return rowLabel(row, prefs)
}
// Each shelf is a bounded snapshot of up to 24 picks. Look up exclusions by
// primary key at read time, even before a replacement snapshot is ready.
export function pickQuery(env: Env, p: Profile, prefs: Preferences, row: RowId, skip = 0, limit = pageSize) {
  return sql(
    env,
    `SELECT j.value pick FROM shelves s,json_each(s.picks) j
  WHERE s.profile=? AND s.version=? AND s.row=? AND ${excluded("json_extract(j.value,'$.id')")}
  ORDER BY j.key LIMIT ? OFFSET ?`,
    p.id,
    p.active,
    shelfKey(row, prefs),
    p.id,
    limit,
    skip,
  )
}
export function readPicks(result: D1Result<Record<string, unknown>>) {
  return result.results.map((x) => JSON.parse(x.pick as string) as SavedPick)
}
export async function tv(request: Request, env: Env, url: URL) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 })
  check(request.method === 'GET', 'Read only.', 405)
  if (url.pathname === '/manifest.json') {
    return Response.json({
      id,
      version: '1.1.0',
      name: 'ReelFern · Personal Movie Rows',
      description: `Personal movie recommendations from your IMDb ratings, Stremio and Nuvio watch history (movies only — TV series are not included yet). Configure at ${url.origin}/configure`,
      logo: `${url.origin}/icon.svg`,
      types: ['movie'],
      resources: ['catalog'],
      idPrefixes: ['tt'],
      catalogs: [],
      behaviorHints: { configurable: true, configurationRequired: true },
    })
  }
  const match = /^\/a\/([A-Za-z0-9_-]{43})\/(.+)$/.exec(url.pathname)
  check(match, 'Unknown link.', 404)
  if (match[2] === 'configure')
    return new Response(null, { status: 303, headers: { Location: '/configure' } })
  const profile = await sql(
    env,
    'SELECT id,preferences,active,mode,favorite FROM profiles WHERE token=? AND fixture=?',
    await digest(match[1]),
    Number(fixture(env)),
  ).first<Profile>()
  check(profile, 'Unknown link.', 404)
  const prefs: Preferences = JSON.parse(profile.preferences)
  if (match[2] === 'manifest.json') {
    return Response.json({
      id,
      version: '1.1.0',
      name: 'ReelFern · Personal Movie Rows',
      description: `Your personal movie recommendation rows (movies only — TV series are not included yet). Configure at ${url.origin}/configure`,
      logo: `${url.origin}/icon.svg`,
      types: ['movie'],
      resources: ['catalog'],
      idPrefixes: ['tt'],
      behaviorHints: { configurable: true, configurationRequired: false },
      catalogs: prefs.rows.map((row) => ({
        type: 'movie',
        id: row,
        name: label(row, profile, prefs),
        extra: [{ name: 'skip', isRequired: false }],
      })),
    })
  }
  const path = /^catalog\/movie\/([^/]+?)(?:\/([^/]+))?\.json$/.exec(match[2])
  check(path, 'Unknown resource.', 404)
  let row: RowId, extra: string
  try {
    row = decodeURIComponent(path[1]) as RowId
    extra = decodeURIComponent(path[2] ?? 'skip=0')
  } catch {
    return Response.json({ error: 'Invalid encoding.' }, { status: 400 })
  }
  check(prefs.rows.includes(row), 'Unknown shelf.', 404)
  check(/^skip=\d{1,10}$/.test(extra), 'Invalid offset.')
  const skip = Number(extra.slice(5))
  if (!profile.active || skip >= 24) return Response.json({ metas: [] })
  const page = readPicks(await pickQuery(env, profile, prefs, row, skip).all())
  return Response.json({
    metas: page.map((m) => ({
      id: m.id,
      type: 'movie',
      name: m.name,
      poster: new URL(m.poster, url.origin).href,
      posterShape: 'poster',
      releaseInfo: m.release.slice(0, 4),
      released: `${m.release}T00:00:00.000Z`,
      genres: m.genres,
    })),
  })
}
