// Run against an isolated local Worker or an explicitly selected HTTPS deployment.
// Session credentials, recovery key and TV link are never printed or written to disk.
import { setTimeout as sleep } from 'node:timers/promises'
import { defaults, type LibraryItem, type Rating, type Status } from '../src/shared/types'

class SmokeFailure extends Error {}
function check(value: unknown, message: string): asserts value {
  if (!value) throw new SmokeFailure(message)
}

interface Manifest {
  id: string
  types: string[]
  catalogs: { id: string; type: string; extra?: { name: string; isRequired?: boolean }[] }[]
}
interface Meta {
  id: string
  name: string
  type: string
  poster: string
  year?: number
  releaseInfo?: string
  released?: string
}

function syntheticRatings(fixture: boolean): Rating[] {
  // The live case uses public movie IDs so the operator can verify real metadata matching.
  // The scores and dates are invented. No user export is read by this script.
  const ids = fixture
    ? Array.from({ length: 40 }, (_, i) => `tt${String(i + 1).padStart(7, '0')}`)
    : ['tt0816692', 'tt1375666', 'tt3417422', 'tt0111161', 'tt0110912']
  return ids.map((id, i) => ({
    id,
    score: [10, 9, 8, 7, 2][i % 5],
    date: `2024-04-${String(1 + (i % 28)).padStart(2, '0')}`,
    kind: 'movie',
  }))
}

async function main() {
  const base = new URL(process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:8790')
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
  check(
    (base.protocol === 'https:' || (local && base.protocol === 'http:')) &&
      !base.username &&
      !base.password &&
      !base.search &&
      !base.hash &&
      ['/', '/configure'].includes(base.pathname),
    'Provide a public HTTPS origin or the local Worker origin, without a private link.',
  )
  const { origin } = base
  let cookie = ''
  let csrf = ''
  let manifest: URL | undefined
  async function publicGet(url: string | URL) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
      } catch {
        const target = new URL(url).origin === origin ? 'Worker' : 'poster'
        if (attempt >= 3) throw new SmokeFailure(`Three failed GETs to the ${target} host.`)
        console.log(`Retrying ${target} connection.`)
        await sleep(attempt * 700)
      }
    }
  }
  async function api(path: string, body?: Record<string, unknown>) {
    const headers = new Headers({ Origin: origin })
    if (cookie) headers.set('Cookie', cookie)
    if (body) {
      headers.set('Content-Type', 'application/json')
      if (csrf) headers.set('X-CSRF', csrf)
    }
    const response = await fetch(`${origin}/api/${path}`, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    })
    check(response.ok, `Settings request ${path} returned HTTP ${response.status}.`)
    const session = response.headers.get('set-cookie')
    if (session) {
      cookie = session.split(';', 1)[0]
      if (path === 'create')
        check(
          /\bsecure\b/i.test(session) &&
            /\bhttponly\b/i.test(session) &&
            /samesite=(lax|strict)/i.test(session),
          'Settings cookie protections are missing.',
        )
    }
    return response
  }
  async function status() {
    const value = (await (await api('status')).json()) as Status
    check(value.csrf, 'Missing settings authorization.')
    csrf = value.csrf
    return value
  }
  async function waitForRefresh(previous: number | null, expected: number) {
    const start = Date.now()
    while (Date.now() - start < (local ? 120_000 : 300_000)) {
      const value = await status()
      if (
        value.lastUpdate &&
        value.lastUpdate > (previous ?? 0) &&
        value.counts.scored === expected &&
        !value.progress &&
        !value.error &&
        !value.counts.unresolved &&
        value.preview['for-you']?.length
      )
        return value
      check(!value.error, 'Refresh deferred or failed. Check settings and provider configuration.')
      await sleep(local ? 1500 : 5000)
    }
    throw new SmokeFailure('Timed out waiting for scored ratings and a new catalog version.')
  }
  async function tv<T>(url: URL): Promise<T> {
    const response = await publicGet(url)
    check(response.ok, `Public catalog read returned HTTP ${response.status}.`)
    check(
      response.headers.get('access-control-allow-origin') === '*' &&
        /private|no-store/i.test(response.headers.get('cache-control') ?? ''),
      'Missing TV CORS or private caching headers.',
    )
    check(
      response.headers.get('content-type')?.includes('application/json'),
      'TV endpoint did not return JSON.',
    )
    return (await response.json()) as T
  }
  const configure = await publicGet(`${origin}/configure`)
  check(
    configure.ok &&
      configure.headers.get('content-type')?.includes('text/html') &&
      /<title>ReelFern/i.test(await configure.text()),
    'Setup page check failed.',
  )
  console.log('Setup page passed.')
  try {
    const created = (await (await api('create', {})).json()) as { key: string; manifest: string }
    check(cookie && created.key && created.manifest, 'Profile creation did not return credentials.')
    const link = new URL(created.manifest)
    check(
      link.origin === origin &&
        /^\/a\/[\w-]+\/manifest\.json$/.test(link.pathname) &&
        !link.search &&
        !link.hash &&
        !link.username &&
        !link.password,
      'Unexpected manifest location.',
    )
    manifest = link
    const initial = await status()
    check(!initial.fixture || local, 'A remote deployment must never run fixture mode.')
    check(initial.fixture || initial.tmdb, 'The Worker needs its TMDB read token before a live smoke test.')
    const ratings = syntheticRatings(initial.fixture)
    // A watch without a rating should produce a related row even in discovery mode.
    const watched = ratings[0].id
    await api('edit', { id: watched, watched: true })
    const manual = await waitForRefresh(initial.lastUpdate, 0)
    const related = await tv<{ metas: Meta[] }>(new URL('catalog/movie/because.json', link))
    check(
      manual.mode === 'discovery' && manual.favorite && related.metas.length > 0 &&
        related.metas.every((m, i) => m.id !== watched && m.id === manual.preview.because?.[i]?.id),
      'The manual watch did not produce matching dashboard and TV recommendations.',
    )
    console.log('Manual watch produced matching recommendations before any ratings were imported.')
    await api('import', { batch: crypto.randomUUID(), index: 0, total: 1, ratings })
    const fresh = await waitForRefresh(manual.lastUpdate, ratings.length)
    const library = (await (await api('library')).json()) as { items: LibraryItem[] }
    check(
      ratings.every((r) =>
        library.items.some((x) => x.id === r.id && x.score === r.score && x.date === r.date),
      ),
      'Imported scores or dates did not persist.',
    )
    console.log(
      `${ratings.length} synthetic scores persisted and matched in ${initial.fixture ? 'fixture' : 'live metadata'} mode.`,
    )
    const addon = await tv<Manifest>(link)
    const rows = defaults.rows
    check(
      addon.id && addon.types.includes('movie') && addon.catalogs.length === rows.length,
      'Manifest shape check failed.',
    )
    let poster: string | undefined
    for (const id of rows) {
      const catalog = addon.catalogs.find((row) => row.id === id && row.type === 'movie')
      check(
        catalog?.extra?.some((extra) => extra.name === 'skip' && !extra.isRequired),
        `Missing optional skip for ${id}.`,
      )
      const read = async (extra: string) => {
        const data = await tv<{ metas: Meta[] }>(new URL(`catalog/movie/${id}${extra}.json`, link))
        check(
          Array.isArray(data.metas) &&
            data.metas.every(
              (m) =>
                m.type === 'movie' &&
                m.name &&
                m.poster &&
                (m.releaseInfo || m.released || m.year) &&
                /^tt\d{7,10}$/.test(m.id) &&
                !ratings.some((r) => r.id === m.id),
            ),
          `Invalid metadata or exclusions in ${id}.`,
        )
        return data.metas
      }
      const first = await read('')
      const next = await read('/skip=1')
      check((await read('/skip=9999')).length === 0, `Expected an empty final page in ${id}.`)
      if (id === 'for-you' || initial.fixture) check(first.length, `Unexpected empty row in ${id}.`)
      check(next[0]?.id === first[1]?.id, `Paging changed the order in ${id}.`)
      console.log(id, first.length, 'on first page')
      poster ??= first[0]?.poster
    }
    check(poster, 'No movie poster returned.')
    const image = new URL(poster, origin)
    check(
      !image.username &&
        !image.password &&
        (initial.fixture
          ? image.origin === origin
          : image.origin === 'https://image.tmdb.org' && image.pathname.startsWith('/t/p/')),
      'Unexpected poster host.',
    )
    const photo = await publicGet(image)
    check(
      photo.ok &&
        photo.headers.get('content-type')?.startsWith('image/') &&
        (await photo.arrayBuffer()).byteLength > 0,
      'Poster download failed.',
    )
    console.log('All default catalogs, skip paging, exclusions and a poster passed.')
    await api('refresh', {})
    const updated = await waitForRefresh(fresh.lastUpdate, ratings.length)
    const again = await tv<Manifest>(link)
    const saved = await tv<{ metas: Meta[] }>(new URL('catalog/movie/for-you.json', link))
    check(
      again.id === addon.id && saved.metas.length && updated.linkFingerprint === fresh.linkFingerprint,
      'The installed link did not survive a new published version.',
    )
    console.log('Manual refresh passed on the original TV link.')
    const editedId = saved.metas[0].id
    await api('edit', { id: editedId, score: 8 })
    const filtered = await tv<{ metas: Meta[] }>(new URL('catalog/movie/for-you.json', link))
    check(
      filtered.metas.every((m) => m.id !== editedId),
      'A new rating did not take effect immediately.',
    )
    const edited = await waitForRefresh(updated.lastUpdate, ratings.length + 1)
    check(edited.linkFingerprint === fresh.linkFingerprint, 'Manual edit changed the TV link.')
    const changed = (await (await api('library')).json()) as { items: LibraryItem[] }
    check(
      changed.items.some((m) => m.id === editedId && m.score === 8 && m.source === 'manual'),
      'Manual rating did not persist.',
    )
    console.log('Manual rating, immediate exclusion and recomputation passed.')
  } finally {
    if (cookie) {
      try {
        if (!csrf) await status()
        await api('revoke', {})
        if (manifest) {
          const rejected = await publicGet(manifest)
          check([401, 403, 404, 410].includes(rejected.status), 'Revoked link remained accessible.')
        }
        console.log('Test link revoked.')
      } finally {
        if (!csrf) await status()
        await api('delete', { confirm: true })
        console.log('Synthetic profile deleted.')
      }
    }
  }
}

main().catch((error) => {
  // Never pass a fetch error, response, credentials, or request URL to the console.
  console.error(
    error instanceof SmokeFailure
      ? error.message
      : 'Smoke test could not complete. Check connectivity, server configuration and cleanup confirmation.',
  )
  process.exitCode = 1
})
