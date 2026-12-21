import { defaults, type Movie, type Preferences, type SearchResult, type Status } from '../shared/types'
import { searchFixtureMovies } from '../engine/fixtures'
import { sourceApi, sourceStatus } from '../providers/sources'
import { find, ProviderDelay, searchMovies } from '../providers/tmdb'
import {
  ApiError,
  check,
  day,
  digest,
  fixture,
  importBudget,
  pauseTmdb,
  preferences,
  random,
  signupBudget,
  spend,
  sql,
  tmdbPausedUntil,
  tt,
  type Profile,
} from './common'
import { dirty, edit, exportData, ingest, library } from './library'
import { dispatch } from './jobs'
import { historyStatus, historyStatusQuery, linkHistory, recheckNuvioPin, unlinkHistory } from './history'
import { installStatus, recordJourney, startCheck, type InstallRecord } from './install'
import { verifyAddon } from './verify-addon'
import { pickPage } from './catalog'
import { matchLetterboxd } from './letterboxd-match'
import { letterboxdLists, updateLetterboxdList } from './letterboxd-lists'
import { importLetterboxd } from './letterboxd'
import { recordFeedback } from './feedback'
import { popular } from './popular'

const cookie = (sid = '') =>
  `__Host-reelfern=${sid}; Max-Age=${sid ? 2592000 : 0}; Path=/; Secure; HttpOnly; SameSite=Lax`
const manifest = (origin: string, token: string) => `${origin}/a/${token}/manifest.json`
const stages: Record<string, string> = {
  sync: 'Checking rating sources',
  trakt: 'Syncing Trakt watch history',
  nuvio: 'Syncing Nuvio watch history',
  stremio: 'Syncing Stremio watch history',
  recent: 'Matching watched movies',
  resolve: 'Checking watched movie IDs',
  match: 'Matching your movies',
  aggregate: 'Updating taste profile',
  pool: 'Finding candidates',
  expand: 'Finding more regional and related films',
  directors: 'Checking directing credits',
  regional: 'Finding films for your selected languages and countries',
  details: 'Checking movie details',
  embed: 'Matching movie themes',
  taste: 'Learning from your ratings',
  explain: 'Preparing explanations',
  score: 'Scoring candidates',
  publish: 'Saving your rows',
}
async function status(env: Env, p: Profile & InstallRecord, csrf: string, origin: string) {
  const prefs: Preferences = JSON.parse(p.preferences)
  // One D1 round trip for counts, progress and all enabled previews, even
  // with four regional rows. Each page uses the same exclusions as the TV.
  const previewRows = (p.active ? prefs.rows : []).map((row) => ({ row, ...pickPage(env, p, prefs, row) }))
  const data = await env.DB.batch<Record<string, unknown>>([
    sql(
      env,
      `SELECT kind,count(*) n,sum(CASE WHEN c.score=l.score AND kind='movie' THEN 1 ELSE 0 END) AS scored
   FROM library l LEFT JOIN contributions c ON c.profile=l.profile AND c.id=l.id
   WHERE l.profile=? AND l.score IS NOT NULL GROUP BY kind`,
      p.id,
    ),
    sql(env, 'SELECT phase,steps FROM jobs WHERE profile=? AND revision=?', p.id, p.revision),
    historyStatusQuery(env, p.id),
    ...previewRows.map(({ query }) => query),
  ])
  const counts = { movies: 0, scored: 0, unresolved: 0, series: 0, episode: 0, other: 0 }
  for (const r of data[0].results) {
    if (r.kind === 'movie') {
      counts.movies = Number(r.n)
      counts.scored = Number(r.scored)
      counts.unresolved = counts.movies - counts.scored
    } else counts[r.kind as 'series' | 'episode' | 'other'] = Number(r.n)
  }
  const job = data[1].results[0]
  const preview: Status['preview'] = {}
  previewRows.forEach(({ row, read }, index) => {
    preview[row] = read(data[index + 3])
  })
  return Response.json({
    csrf,
    fixture: fixture(env),
    tmdb: fixture(env) || !!env.TMDB_READ_TOKEN,
    preferences: prefs,
    lastUpdate: p.last_update,
    nextDue: p.next_due,
    buildingRecommendations: !!job && job.phase !== 'explain' && !p.retry_at && !p.error && counts.movies > 0,
    progress: job ? `${stages[String(job.phase)]} · step ${Number(job.steps) + 1}` : '',
    error: p.error,
    retryAt: p.retry_at,
    counts,
    preview,
    nuvio: historyStatus(
      env,
      'nuvio',
      data[2].results.find((x) => x.source === 'nuvio'),
      job?.phase === 'nuvio' && !p.retry_at,
    ),
    stremio: historyStatus(
      env,
      'stremio',
      data[2].results.find((x) => x.source === 'stremio'),
      job?.phase === 'stremio' && !p.retry_at,
    ),
    semantic: Boolean(p.semantic),
    mode: p.mode,
    favorite: p.favorite ?? undefined,
    install: installStatus(p),
    verifyRevision: p.revision,
    hasLink: !!p.token,
    linkFingerprint: p.token?.slice(0, 16) ?? null,
    manifest: p.link_token ? manifest(origin, p.link_token) : undefined,
    ...(await sourceStatus(
      env,
      p.id,
      job?.phase === 'trakt' && !p.retry_at,
      job?.phase === 'sync' && !p.retry_at,
    )),
  } satisfies Status)
}
async function search(env: Env, profileId: string, url: URL) {
  const q = (url.searchParams.get('q') ?? '').trim()
  check(q.length >= 2 && q.length <= 100, 'Enter at least 2 characters to search.')
  check(await spend(env, `search:${profileId}`, 30, 60000), 'Too many searches. Try again in a minute.', 429)
  if (fixture(env)) return Response.json({ results: searchFixtureMovies(q) })
  check(env.TMDB_READ_TOKEN, 'Movie search is unavailable until TMDB is configured.', 503)
  if (tt.test(q)) {
    const cached = await sql(env, 'SELECT data FROM movies WHERE id=? AND data IS NOT NULL', q).first<string>(
      'data',
    )
    if (cached) {
      const m = JSON.parse(cached) as Movie
      const item: SearchResult = {
        tmdb: m.tmdb,
        id: m.id,
        name: m.name,
        poster: m.poster,
        release: m.release,
        language: m.language,
        overview: (m.overview ?? '').slice(0, 220),
      }
      return Response.json({ results: [item] })
    }
    if (await tmdbPausedUntil(env)) throw new ApiError('TMDB is busy. Try again shortly.', 429)
    try {
      const m = await find(env, q)
      if (!m) return Response.json({ results: [] })
      const item: SearchResult = {
        tmdb: m.tmdb,
        id: m.id,
        name: m.name,
        poster: m.poster,
        release: m.release,
        language: m.language,
        overview: (m.overview ?? '').slice(0, 220),
      }
      return Response.json({ results: [item] })
    } catch (error) {
      if (error instanceof ProviderDelay) {
        await pauseTmdb(env, error.retryAfter)
        throw new ApiError('TMDB is busy. Try again shortly.', 429)
      }
      throw error
    }
  }
  if (await tmdbPausedUntil(env)) throw new ApiError('TMDB is busy. Try again shortly.', 429)
  let results: SearchResult[]
  try {
    results = await searchMovies(env, q)
  } catch (error) {
    if (error instanceof ProviderDelay) {
      await pauseTmdb(env, error.retryAfter)
      throw new ApiError('TMDB is busy. Try again shortly.', 429)
    }
    throw error
  }
  if (results.length) {
    const cached = await sql(
      env,
      'SELECT tmdb,id FROM movies WHERE tmdb IN (SELECT value FROM json_each(?)) AND data IS NOT NULL',
      JSON.stringify(results.map((r) => r.tmdb)),
    ).all<{ tmdb: number; id: string }>()
    const ids = new Map(cached.results.filter((r) => tt.test(r.id)).map((r) => [r.tmdb, r.id]))
    for (const item of results) {
      const imdb = ids.get(item.tmdb)
      if (imdb) item.id = imdb
    }
  }
  return Response.json({ results })
}
async function readBody(req: Request, url: URL) {
  check(req.headers.get('Origin') === url.origin, 'Use the setup website to make changes.', 403)
  check(
    req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json',
    'Expected JSON.',
    415,
  )
  const limit =
    url.pathname === '/api/letterboxd/import'
      ? 400 * 1024
      : url.pathname === '/api/letterboxd/lists'
        ? 65536
        : 16384
  const contentLength = req.headers.get('content-length')
  check(
    contentLength === null || (Number.isFinite(Number(contentLength)) && Number(contentLength) <= limit),
    'Request too large.',
    413,
  )
  check(req.body, 'Invalid JSON.')
  const reader = req.body.getReader()
  const decoder = new TextDecoder()
  let size = 0,
    data = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.byteLength
    check(size <= limit, 'Request too large.', 413)
    data += decoder.decode(value, { stream: true })
  }
  let b: unknown
  try {
    b = JSON.parse(data + decoder.decode())
  } catch {
    b = null
  }
  check(typeof b === 'object' && b && !Array.isArray(b), 'Invalid JSON.')
  return b as Record<string, unknown>
}
export async function api(req: Request, env: Env, url: URL) {
  const path = url.pathname
  const post = req.method === 'POST'
  check(post || req.method === 'GET', 'Method not allowed.', 405)
  const b = post ? await readBody(req, url) : {}
  const now = Date.now()
  if (post && (path === '/api/create' || path === '/api/recover')) {
    const ip = await digest(req.headers.get('CF-Connecting-IP') ?? 'local')
    check(await spend(env, `auth:${ip}`, 12, 600000), 'Please wait before signing in again.', 429)
    const sid = random()
    const token = random()
    const key = random()
    let id: string
    const fresh = path === '/api/create'
    if (fresh) {
      check(
        await spend(env, 'signups', signupBudget, day),
        'Daily profile capacity reached. Try again after midnight UTC.',
        429,
      )
      id = crypto.randomUUID()
      await sql(
        env,
        `INSERT INTO profiles(id,recovery,token,link_token,preferences,fixture,next_due,registered_day,registered_at,catalog_tracked,picks_tracked)
         VALUES(?,?,?,?,?,?,?,?,?,1,?)`,
        id,
        await digest(key),
        await digest(token),
        token,
        JSON.stringify(defaults),
        Number(fixture(env)),
        now,
        fixture(env) ? null : Math.floor(now / day),
        fixture(env) ? null : now,
        Number(!fixture(env)),
      ).run()
    } else {
      check(typeof b.key === 'string' && /^[A-Za-z0-9_-]{43}$/.test(b.key), 'Invalid recovery key.', 401)
      const recovered = await sql(
        env,
        'SELECT id FROM profiles WHERE recovery=? AND fixture=?',
        await digest(b.key),
        Number(fixture(env)),
      ).first<string>('id')
      check(recovered, 'Invalid recovery key.', 401)
      id = recovered
    }
    await sql(env, 'INSERT INTO sessions VALUES(?,?,?)', await digest(sid), id, now + 30 * day).run()
    if (fresh) await dispatch(env, id)
    return Response.json(fresh ? { key, manifest: manifest(url.origin, token) } : { ok: true }, {
      headers: { 'Set-Cookie': cookie(sid) },
    })
  }
  const sid = req.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-reelfern=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1]
  check(sid, 'Sign in to continue.', 401)
  const hash = await digest(sid)
  // Frequent verification polls only need this link's receipt. Avoid loading
  // the library, sources, private link value or any recommendations.
  const poll = !post && path === '/api/install'
  const fields = poll
    ? 'p.token,p.install_started_at,p.install_manifest_at,p.install_attempt_at,p.install_outcome,p.install_row_at'
    : 'p.*'
  const p = await sql(
    env,
    `SELECT ${fields} FROM sessions s JOIN profiles p ON p.id=s.profile WHERE s.digest=? AND s.expires>? AND p.fixture=?`,
    hash,
    now,
    Number(fixture(env)),
  ).first<Profile & InstallRecord>()
  check(p, 'Session expired.', 401)
  if (poll) return Response.json(installStatus(p))
  const csrf = await digest(`csrf:${sid}`)
  if (!post) {
    if (path === '/api/status') return status(env, p, csrf, url.origin)
    if (path === '/api/letterboxd/lists') return Response.json({ lists: await letterboxdLists(env, p.id) })
    if (path === '/api/library') return Response.json(await library(env, p.id, url))
    if (path === '/api/popular') return popular(env, p.id, url)
    if (path === '/api/search') return search(env, p.id, url)
    if (path === '/api/export') return exportData(env, p.id)
    check(path === '/api/trakt/callback', 'Unknown action.', 404)
    const result = await sourceApi(path, req, env, p.id, b)
    if (result.headers.get('Location')?.endsWith('trakt=connected')) await dispatch(env, p.id, true)
    return result
  }
  check(req.headers.get('X-CSRF') === csrf, 'Refresh settings and try again.', 403)
  if (path === '/api/logout' || path === '/api/delete') {
    if (path === '/api/delete') {
      check(b.confirm === true, 'Confirm deletion first.')
      await sql(env, 'DELETE FROM profiles WHERE id=?', p.id).run()
    } else await sql(env, 'DELETE FROM sessions WHERE digest=?', hash).run()
    return Response.json({ ok: true }, { headers: { 'Set-Cookie': cookie() } })
  }
  if (path === '/api/revoke' || path === '/api/rotate') {
    const token = path.endsWith('rotate') ? random() : null
    await sql(
      env,
      `UPDATE profiles SET token=?,link_token=?,install_started_at=NULL,install_manifest_at=NULL,
         install_attempt_at=NULL,install_outcome=NULL,install_row_at=NULL,
         verified_stremio=NULL,verified_nuvio=NULL WHERE id=?`,
      token ? await digest(token) : null,
      token,
      p.id,
    ).run()
    return Response.json(token ? { manifest: manifest(url.origin, token) } : { ok: true })
  }
  // Best-effort observations must not consume the profile editing budget.
  if (path === '/api/feedback') return recordFeedback(env, p, b, now)
  if (path === '/api/journey') return recordJourney(env, p, b.event, now)
  if (path === '/api/letterboxd/match') return Response.json(await matchLetterboxd(env, p.id, b))
  const importing = path === '/api/import'
  check(
    await spend(env, (importing ? 'import:' : 'edit:') + p.id, importing ? 120 : 30, 60000),
    'Too many updates. Try again in a minute.',
    429,
  )
  if (path === '/api/letterboxd/lists')
    return Response.json({ lists: await updateLetterboxdList(env, p.id, b) })
  if (path === '/api/letterboxd/import') {
    const result = await importLetterboxd(env, p.id, b)
    if (result.changed) await dispatch(env, p.id)
    return Response.json(result)
  }
  if (path === '/api/verify-addon') return verifyAddon(env, p, b, url)
  if (path === '/api/install') return startCheck(env, p, b.linkFingerprint, now, b.action)
  if (importing) {
    check(
      await spend(env, 'imports', importBudget, day),
      'Import capacity reached. Retry after midnight UTC.',
      429,
    )
    const { result, dispatch: ready } = await ingest(env, p.id, b)
    if (ready) await dispatch(env, p.id)
    return Response.json(result)
  }
  const historySource = path.startsWith('/api/stremio/') ? 'stremio' : 'nuvio'
  if (path === `/api/${historySource}/connect`) {
    check(url.protocol === 'https:', 'Use the HTTPS setup page to connect watch history.', 403)
    check(
      await spend(env, `history-link:${p.id}`, 6, 600000),
      'Please wait before linking another profile.',
      429,
    )
    await linkHistory(env, p.id, historySource, b)
  } else if (path === `/api/${historySource}/disconnect`) await unlinkHistory(env, p.id, historySource)
  else if (path === '/api/edit') {
    const updated = await edit(env, p.id, b)
    await dispatch(env, p.id, false)
    return Response.json({ ok: true, ...updated })
  } else if (path === '/api/preferences')
    await env.DB.batch([
      sql(env, 'UPDATE profiles SET preferences=? WHERE id=?', JSON.stringify(preferences(b)), p.id),
      dirty(env, p.id),
    ])
  else if (path === '/api/refresh') {
    const [changed] = await env.DB.batch([
      sql(
        env,
        `UPDATE profiles SET manual_after=?,next_due=0 WHERE id=? AND manual_after<=?
   AND (retry_at IS NULL OR retry_at<=?) AND NOT EXISTS(SELECT 1 FROM jobs WHERE profile=? AND lease>?)`,
        now + 300000,
        p.id,
        now,
        now,
        p.id,
        now,
      ),
      // The second statement requires changes()=1 from the authorized refresh above.
      recheckNuvioPin(env, p.id),
    ])
    check(
      changed.meta.changes === 1,
      'Refresh already running or paused. Wait at least five minutes between requests.',
      429,
    )
  } else {
    const result = await sourceApi(path, req, env, p.id, b)
    if (result.ok && ['/api/trakt/disconnect', '/api/trakt/history', '/api/removals'].includes(path)) {
      // A consent change replaces the job. Restart an interrupted ratings
      // import without forcing a full ratings read on every toggle.
      const restartRatings =
        path === '/api/trakt/history' &&
        !!(await sql(env, "SELECT 1 FROM jobs WHERE profile=? AND phase='sync'", p.id).first())
      await dispatch(env, p.id, restartRatings)
    }
    return result
  }
  await dispatch(env, p.id, path === '/api/refresh')
  return Response.json({ ok: true })
}
