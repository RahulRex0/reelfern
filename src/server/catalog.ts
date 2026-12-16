import { matchesCountry } from '../engine/country'
import { ROW_SIZE } from '../engine'
import { regionOf, rowLabel, shelfKey, type Preferences, type RowId, type SavedPick } from '../shared/types'
import { check, day, digest, excluded, fixture, sql, type Profile } from './common'

const pageSize = 20
const addon = {
  id: 'io.github.rahulrex0.reelfern',
  version: '1.1.1',
  name: 'ReelFern • Movie Recommendation Rows',
}
function label(row: RowId, p: Profile, prefs: Preferences) {
  if (row === 'for-you' && p.mode !== 'personalized')
    return p.mode === 'exploration' ? 'Exploratory Picks' : 'Discover Movies'
  if (row === 'because' && prefs.exposeFavorite && p.favorite) return `Because You Watched ${p.favorite}`
  return rowLabel(row, prefs)
}
// Older snapshots store only display fields. Recheck country rows against the
// cached metadata in the same query, before counting picks for either page.
export function pickPage(env: Env, p: Profile, prefs: Preferences, row: RowId, skip = 0) {
  const region = regionOf(row, prefs)
  const country = region?.startsWith('country-') ? region.slice(8) : undefined
  const id = "json_extract(j.value,'$.id')"
  const query = sql(
    env,
    `SELECT j.value pick${country ? ", json_extract(m.data,'$.origins','$.countries','$.language') metadata" : ''}
     FROM shelves s, json_each(s.picks) j
     ${country ? `JOIN movies m ON m.id=${id} AND m.data IS NOT NULL` : ''}
     WHERE s.profile=? AND s.version=? AND s.row=? AND ${excluded(id)}
     ORDER BY j.key LIMIT ? OFFSET ?`,
    p.id,
    p.active,
    shelfKey(row, prefs),
    p.id,
    country ? ROW_SIZE : pageSize,
    country ? 0 : skip,
  )
  function read(result: D1Result<Record<string, unknown>>) {
    const picks = country
      ? result.results
          .filter((item) => {
            const [origins, countries, language] = JSON.parse(item.metadata as string)
            return matchesCountry({ origins, countries, language }, country)
          })
          .slice(skip, skip + pageSize)
      : result.results
    return picks.map((item) => JSON.parse(item.pick as string) as SavedPick)
  }
  return { query, read }
}
// Record at most one write per active profile per UTC day. Concurrent rows
// can arrive together. Recompute against the current row inside the UPDATE.
async function markActivity(env: Env, id: string, today: number) {
  try {
    await sql(
      env,
      `UPDATE profiles SET installed_day=coalesce(installed_day,?1),
         first_row_day=coalesce(first_row_day,?1),
         row_days=((row_days << min(30,?1-coalesce(last_row_day,?1))) & 1073741823) | 1,
         last_row_day=?1
       WHERE id=?2 AND fixture=0 AND (last_row_day IS NULL OR last_row_day<?1)`,
      today,
      id,
    ).run()
  } catch {
    // Best effort. Do not leak private URLs or fail a catalog if D1 is busy.
  }
}
async function markInstalled(env: Env, id: string, today: number) {
  try {
    await sql(
      env,
      'UPDATE profiles SET installed_day=?1 WHERE id=?2 AND fixture=0 AND installed_day IS NULL',
      today,
      id,
    ).run()
  } catch {
    // Best effort. Never fail manifest delivery if D1 is busy.
  }
}
export async function tv(request: Request, env: Env, url: URL, ctx?: Pick<ExecutionContext, 'waitUntil'>) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 })
  check(request.method === 'GET', 'Read only.', 405)
  if (url.pathname === '/manifest.json') {
    return Response.json({
      ...addon,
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
    'SELECT id,preferences,active,mode,favorite,installed_day,last_row_day FROM profiles WHERE token=? AND fixture=?',
    await digest(match[1]),
    Number(fixture(env)),
  ).first<Profile>()
  check(profile, 'Unknown link.', 404)
  const prefs: Preferences = JSON.parse(profile.preferences)
  if (match[2] === 'manifest.json') {
    const response = Response.json({
      ...addon,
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
    if (!env.FIXTURES && profile.installed_day == null) {
      const pending = markInstalled(env, profile.id, Math.floor(Date.now() / day))
      if (ctx) ctx.waitUntil(pending)
      else await pending
    }
    return response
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
  if (!profile.active || skip >= ROW_SIZE) return Response.json({ metas: [] })
  const picks = pickPage(env, profile, prefs, row, skip)
  const page = picks.read(await picks.query.all())
  const response = Response.json({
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
  const today = Math.floor(Date.now() / day)
  if (!env.FIXTURES && page.length && (profile.last_row_day == null || profile.last_row_day < today)) {
    const pending = markActivity(env, profile.id, today)
    if (ctx) ctx.waitUntil(pending)
    else await pending
  }
  return response
}
