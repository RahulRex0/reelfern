import { matchesCountry } from '../engine/country'
import { isPerformanceRecording } from '../engine/performances'
import { eligibleForYou } from '../engine/votes'
import { ROW_SIZE } from '../engine'
import {
  regionOf,
  rowLabel,
  shelfKey,
  type CatalogOutcome,
  type Movie,
  type Preferences,
  type RowId,
  type SavedPick,
} from '../shared/types'
import { observe, type EmptyRowKind, type InstallRecord } from './install'
import { ApiError, check, digest, excluded, fixture, sql, type Profile } from './common'
import { letterboxdLists, letterboxdPage } from './letterboxd-lists'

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
// Snapshots store only display fields. Check at most one shelf (24 picks) against
// cached recording and origin evidence before either TV or preview pagination.
export function pickPage(env: Env, p: Profile, prefs: Preferences, row: RowId, skip = 0) {
  const region = regionOf(row, prefs)
  const country = region?.startsWith('country-') ? region.slice(8) : undefined
  const id = "json_extract(j.value,'$.id')"
  const query = sql(
    env,
    `SELECT j.value pick,
       json_extract(m.data,'$.origins','$.countries','$.language',
         '$.performanceRecording','$.keywords','$.runtime','$.genres','$.votes') metadata,
       substr(m.data->>'overview',1,100) intro
     FROM shelves s, json_each(s.picks) j
     LEFT JOIN movies m ON m.id=${id}
     WHERE s.profile=? AND s.version=? AND s.row=? AND (m.data->>'tmdbMissing') IS NOT 1 AND ${excluded(id)}
     ORDER BY j.key LIMIT ?`,
    p.id,
    p.active,
    shelfKey(row, prefs),
    p.id,
    ROW_SIZE,
  )
  function read(result: D1Result<Record<string, unknown>>) {
    const picks: SavedPick[] = []
    for (const item of result.results) {
      const [origins, countries, language, performanceRecording, keywords, runtime, genres, votes] = item.metadata
        ? JSON.parse(item.metadata as string)
        : []
      if (row === 'for-you' && !eligibleForYou({ language, votes })) continue
      if (country && !matchesCountry({ origins, countries, language }, country)) continue
      const pick = JSON.parse(item.pick as string) as SavedPick
      if (
        isPerformanceRecording({
          name: pick.name,
          genres: genres ?? pick.genres ?? [],
          performanceRecording,
          keywords: keywords ?? [],
          runtime: runtime ?? 0,
          overview: item.intro as string | undefined,
        })
      )
        continue
      picks.push(pick)
    }
    return picks.slice(skip, skip + pageSize)
  }
  return { query, read }
}
export async function tv(request: Request, env: Env, url: URL, ctx?: Pick<ExecutionContext, 'waitUntil'>) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 })
  check(request.method === 'GET', 'Read only.', 405)
  if (url.pathname === '/manifest.json') {
    return Response.json({
      ...addon,
      description: `Personal movie recommendations from IMDb and Letterboxd ratings, Stremio and Nuvio watch history (movies only — TV series are not included yet). Configure at ${url.origin}/configure`,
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
  const at = Date.now()
  const profile = await sql(
    env,
    `SELECT id,token,preferences,active,mode,favorite,last_row_day,catalog_flags,
      install_started_at,install_manifest_at,install_row_at,install_outcome,journey_manifest_at
     FROM profiles WHERE token=? AND fixture=?`,
    await digest(match[1]),
    Number(fixture(env)),
  ).first<Profile & InstallRecord>()
  check(profile, 'Unknown link.', 404)
  const record = async (
    event: CatalogOutcome | 'manifest',
    openingPage = true,
    emptyKind?: EmptyRowKind,
  ) => {
    // Keep delivery independent of analytics availability.
    try {
      const pending = observe(env, profile, event, at, openingPage, emptyKind)
      if (!pending) return
      if (ctx) ctx.waitUntil(pending.catch(() => {}))
      else await pending
    } catch {
      // Retry on the next real request. Never log private links.
    }
  }
  if (match[2] === 'manifest.json') {
    const prefs: Preferences = JSON.parse(profile.preferences)
    const lists = await letterboxdLists(env, profile.id)
    const response = Response.json({
      ...addon,
      description: `Your personal movie recommendation rows (movies only — TV series are not included yet). Configure at ${url.origin}/configure`,
      logo: `${url.origin}/icon.svg`,
      types: ['movie'],
      resources: ['catalog'],
      idPrefixes: ['tt'],
      behaviorHints: { configurable: true, configurationRequired: false },
      catalogs: [
        ...prefs.rows.map((row) => ({ id: row, name: label(row, profile, prefs) })),
        ...lists.map(({ id, name }) => ({ id, name: `Letterboxd · ${name}` })),
      ].map(({ id, name }) => ({
        type: 'movie',
        id,
        name,
        extra: [{ name: 'skip', isRequired: false }],
      })),
    })
    await record('manifest')
    return response
  }
  let openingPage = true
  if (!match[2].startsWith('catalog/')) throw new ApiError('Unknown resource.', 404)
  try {
    const prefs: Preferences = JSON.parse(profile.preferences)
    const path = /^catalog\/movie\/([^/]+?)(?:\/([^/]+))?\.json$/.exec(match[2])
    check(path, 'Unknown resource.', 404)
    let row: RowId, extra: string
    try {
      row = decodeURIComponent(path[1]) as RowId
      extra = decodeURIComponent(path[2] ?? 'skip=0')
    } catch {
      throw new ApiError('Invalid encoding.')
    }
    check(/^skip=\d{1,10}$/.test(extra), 'Invalid offset.')
    const skip = Number(extra.slice(5))
    openingPage = skip === 0
    let page: (SavedPick | Movie)[]
    if (row.startsWith('letterboxd-')) {
      page = await letterboxdPage(env, profile.id, row, skip, pageSize)
    } else {
      check(prefs.rows.includes(row), 'Unknown shelf.', 404)
      if (!profile.active || skip >= ROW_SIZE) {
        if (openingPage) await record('preparing')
        return Response.json({ metas: [] })
      }
      const picks = pickPage(env, profile, prefs, row, skip)
      page = picks.read(await picks.query.all())
    }
    const response = Response.json({
      metas: page.map((m) => ({
        id: m.id,
        type: 'movie',
        name: m.name,
        poster: m.poster ? new URL(m.poster, url.origin).href : undefined,
        posterShape: 'poster',
        releaseInfo: m.release ? m.release.slice(0, 4) : undefined,
        released: m.release ? `${m.release}T00:00:00.000Z` : undefined,
        genres: m.genres,
      })),
    })
    const emptyKind: EmptyRowKind = row === 'for-you' || regionOf(row, prefs) ? 'core' : 'optional'
    await record(page.length ? 'served' : 'empty', openingPage, page.length ? undefined : emptyKind)
    return response
  } catch (error) {
    await record('failed', openingPage)
    throw error
  }
}
