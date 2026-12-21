import { expect, test, type Page } from '@playwright/test'
import { fixtureMovie } from '../src/engine/fixtures'
import { defaults, type Status } from '../src/shared/types'

const movie = { ...fixtureMovie(1), reason: 'A discovery pick' }
const manifest = `https://tv.example.invalid/a/${'a'.repeat(43)}/manifest.json`
const linkFingerprint = '1234567890abcdef'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const fits = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
const returning = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))

// Simulate the signed-in HTTPS setup page, never a TV client. Local test profiles
// deliberately don't produce install or delivery events.
async function installPage(page: Page, loading = false) {
  const history = {
    enabled: false,
    name: null,
    lastSync: null,
    retryAt: null,
    error: null,
    watched: 0,
    pending: 0,
    syncing: false,
  }
  const install: Status['install'] = {
    linkFingerprint,
    startedAt: null,
    manifestAt: null,
    rowAt: null,
    attemptAt: null,
    outcome: null,
    now: Date.now(),
  }
  const status: Status = {
    csrf: 'test-csrf',
    fixture: false,
    tmdb: true,
    preferences: defaults,
    lastUpdate: loading ? null : install.now,
    nextDue: install.now + 86400000,
    progress: loading ? 'Preparing movies' : '',
    error: null,
    retryAt: null,
    counts: { movies: 0, scored: 0, unresolved: 0, series: 0, episode: 0, other: 0 },
    preview: loading ? {} : { 'for-you': [movie] },
    mode: 'discovery',
    imdb: null,
    nuvio: history,
    stremio: history,
    traktEnabled: false,
    traktConnected: false,
    traktRatings: { lastSync: null, total: null, syncing: false },
    traktHistory: { ...history },
    removals: [],
    hasLink: true,
    linkFingerprint,
    manifest,
    install,
  }
  const calls = { reads: 0, starts: 0, addon: 0, events: [] as string[], actions: [] as string[] }
  await page.route('**/a/**', (route) => {
    calls.addon++
    return route.abort()
  })
  await page.route('**/api/library?*', (route) => route.fulfill({ json: { items: [], total: 0 } }))
  await page.route('**/api/popular?*', (route) =>
    route.fulfill({ json: { movies: [], excluded: [], nextCursor: 0, hasMore: false } }),
  )
  await page.route('**/api/status', (route) => route.fulfill({ json: status }))
  await page.route('**/api/journey', (route) => {
    const request = route.request()
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf']).toBe(status.csrf)
    const payload = request.postDataJSON()
    expect(Object.keys(payload)).toEqual(['event'])
    calls.events.push(payload.event)
    // A dropped observation cannot prevent the user navigating setup.
    return payload.event === 'open'
      ? route.fulfill({ json: { ok: true } })
      : route.fulfill({ status: 503, json: { error: 'Try later' } })
  })
  await page.route('**/api/install', (route) => {
    const request = route.request()
    if (request.method() === 'POST') {
      expect(request.headers()['x-csrf']).toBe(status.csrf)
      expect(request.postDataJSON()).toMatchObject({ linkFingerprint })
      calls.actions.push(request.postDataJSON().action)
      calls.starts++
      install.now += 1000
      install.startedAt = install.now
      install.attemptAt = install.manifestAt = install.rowAt = install.outcome = null
    } else {
      expect(request.method()).toBe('GET')
      calls.reads++
    }
    return route.fulfill({ json: install })
  })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } })
  })
  await page.goto('/configure')
  await button(page, 'Install').click()
  return { status, calls, install }
}

test('Install records each exit while preparing rows just once', async ({ page }) => {
  const { calls, status } = await installPage(page, true)
  await expect.poll(() => calls.events).toEqual(['open'])
  await button(page, 'My rows').click()
  await expect.poll(() => calls.events).toEqual(['open', 'leftPreparing'])
  await button(page, 'Install').click()
  await expect(page.getByText('Preparing your TV link…')).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('pagehide'))
    Reflect.deleteProperty(document, 'hidden')
  })
  await expect.poll(() => calls.events).toEqual(['open', 'leftPreparing', 'leftPreparing'])
  status.preview = { 'for-you': [movie] }
  await returning(page)
  await expect(button(page, 'Copy link')).toBeVisible()
  await button(page, 'Ratings').click()
  await expect(page.getByRole('heading', { name: 'Your ratings' })).toBeVisible()
  expect(calls.events).toEqual(['open', 'leftPreparing', 'leftPreparing'])
  expect(calls.starts).toBe(0)
  expect(calls.addon).toBe(0)
})

test('phone-sized Install waits for a usable movie, then keeps the link during refresh', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const { status, calls } = await installPage(page, true)
  const input = page.getByLabel('Manifest URL', { exact: true })
  const qr = page.getByRole('img', { name: 'QR code for TV manifest URL' })
  const apps = page.getByRole('link', { name: /Open in (Stremio|Nuvio)/ })
  const spinner = button(page, 'Install').locator('.spin')
  await expect(page.getByText('Preparing your TV link…')).toBeVisible()
  await expect(spinner).toBeVisible()
  await expect(input).toHaveCount(0)
  await expect(qr).toHaveCount(0)
  await expect(button(page, 'Copy link')).toHaveCount(0)
  await expect(apps).toHaveCount(0)
  await expect(button(page, 'Revoke link')).toBeHidden()
  await page.getByText('Manage TV link').click()
  await expect(button(page, 'Revoke link')).toBeVisible()
  await fits(page)

  // Let the production auto-refresh code discover a nonempty enabled row.
  status.preview = { 'for-you': [], explore: [movie] }
  status.lastUpdate = Date.now()
  await expect(input).toHaveValue(manifest, { timeout: 8000 })
  await expect(spinner).toHaveCount(0)
  await expect(page.locator('.stats')).toContainText('1 of 5 movie rows ready')
  await expect(qr).toBeVisible()
  await expect(button(page, 'Copy link')).toBeEnabled()
  await expect(apps).toHaveCount(2)
  await fits(page)

  status.progress = ''
  // An old cached preview of a disabled row cannot make the link ready.
  status.preferences = { ...defaults, rows: ['for-you'] }
  status.preview = { 'for-you': [], explore: [movie] }
  await returning(page)
  await expect(page.getByText('No movies ready yet')).toBeVisible()
  await expect(input).toHaveCount(0)
  expect(calls.addon).toBe(0)
})

test('phone-sized Install distinguishes preview, troubleshooting, actual delivery and a fresh check', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { calls, install } = await installPage(page)
  const success = page.getByText('Movies delivered', { exact: true })
  const waiting = page.getByText('Waiting for your app', { exact: true })
  await button(page, 'Copy link').click()
  await expect.poll(() => calls.starts).toBe(1)
  await expect(waiting).toBeInViewport()
  await expect(success).toHaveCount(0)
  install.now += 3000
  install.manifestAt = install.now
  // A regular foreground poll, without clicking or switching tabs.
  await expect(page.getByText('TV link opened', { exact: true })).toBeVisible({ timeout: 8000 })
  expect(calls.reads).toBeGreaterThan(0)
  await expect(success).toHaveCount(0)
  await expect(page.getByText('Need help?')).toHaveCount(0)
  install.now += 61000
  await returning(page)
  await expect(page.getByText('Need help?')).toBeVisible()
  await expect(success).toHaveCount(0)
  await fits(page)
  install.now += 5000
  install.attemptAt = install.rowAt = install.now
  install.outcome = 'served'
  await returning(page)
  await expect(success).toBeVisible()
  await expect(page.getByText('Need help?')).toHaveCount(0)
  await fits(page)

  await page.reload()
  await button(page, 'Install').click()
  await expect(success).toBeVisible()
  await button(page, 'Check again').click()
  await expect.poll(() => calls.starts).toBe(2)
  expect(calls.actions).toEqual(['copy', 'recheck'])
  await expect(waiting).toBeVisible()
  await expect(success).toHaveCount(0)
  expect(calls.addon).toBe(0)
})

test('a QR install can recover from an early request without the website probing the add-on', async ({
  page,
}) => {
  const { calls, install } = await installPage(page)
  await expect(page.getByRole('img', { name: 'QR code for TV manifest URL' })).toBeVisible()
  install.now += 1000
  install.manifestAt = install.now
  install.attemptAt = install.now
  install.outcome = 'preparing'
  await expect(page.getByText('Your app requested movies too early')).toBeVisible({ timeout: 8000 })
  const success = page.getByText('Movies delivered', { exact: true })
  await expect(success).toHaveCount(0)
  install.now += 1000
  install.attemptAt = install.rowAt = install.now
  install.outcome = 'served'
  await returning(page)
  await expect(success).toBeVisible()
  expect(calls.starts).toBe(0)
  expect(calls.addon).toBe(0)
})

for (const [outcome, message] of [
  ['empty', 'This row was empty'],
  ['failed', 'The row request failed'],
] as const) {
  test(`catalog response with outcome “${outcome}” does not confirm delivery`, async ({ page }) => {
    const { install } = await installPage(page)
    install.now += 1000
    install.attemptAt = install.now
    install.outcome = outcome
    await returning(page)
    await expect(page.getByText(message)).toBeVisible()
    await expect(page.getByText('Movies delivered', { exact: true })).toHaveCount(0)
  })
}

test('a failed recheck cannot reuse an earlier receipt when the tab resumes', async ({ page }) => {
  const { calls, install } = await installPage(page)
  install.attemptAt = install.rowAt = install.now
  install.outcome = 'served'
  await returning(page)
  const success = page.getByText('Movies delivered', { exact: true })
  await expect(success).toBeVisible()
  await page.route(
    '**/api/install',
    (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 503, json: { error: 'Try again later.' } })
        : route.fallback(),
    { times: 1 },
  )
  await button(page, 'Check again').click()
  const retry = page.getByText('Couldn’t check delivery')
  await expect(retry).toBeVisible()
  const resumed = page.waitForResponse('**/api/status')
  await returning(page)
  await resumed
  await expect(retry).toBeVisible()
  await expect(success).toHaveCount(0)
  await button(page, 'Check again').click()
  await expect(page.getByText('Waiting for your app', { exact: true })).toBeVisible()
  expect(calls.starts).toBe(1)
})

test('both Open in app links start a check without the page requesting a catalog', async ({ page }) => {
  const { calls } = await installPage(page)
  // Keep the browser on the fixture page instead of launching a native app.
  await page.evaluate(() => window.addEventListener('click', (event) => event.preventDefault()))
  for (const app of ['Stremio', 'Nuvio']) {
    const link = page.getByRole('link', { name: `Open in ${app}` })
    await expect(link).toHaveAttribute('href', manifest.replace('https:', `${app.toLowerCase()}:`))
    const checked = page.waitForResponse(
      (response) => response.url().endsWith('/api/install') && response.request().method() === 'POST',
    )
    await link.click()
    await checked
    await expect(page.getByText('Waiting for your app', { exact: true })).toBeVisible()
  }
  expect(calls.starts).toBe(2)
  expect(calls.actions).toEqual(['stremio', 'nuvio'])
  expect(calls.addon).toBe(0)
})

test('Install nudges discovery profiles without ratings or history sync and deep-links to setup', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const { status } = await installPage(page)
  status.stremio.enabled = true
  status.nuvio.enabled = true
  status.preferences = { ...defaults, regions: ['lang-ml'], rows: [...defaults.rows, 'language'] }
  status.preview = { 'for-you': [movie], language: [movie] }
  await returning(page)

  await expect(page.locator('.stats')).toContainText('2 of 6 movie rows ready')
  const banner = page.getByRole('region', { name: 'Personalize your movie rows' })
  await expect(banner).toBeVisible()
  await expect(banner).toContainText(
    'Only 2 of 6 rows have movies — add ratings or watch history first',
  )
  await expect(banner).toContainText(
    'You haven’t rated any movies or synced Stremio or Nuvio yet, so only generic discovery rows will show.',
  )
  // Banner appears above the TV link panel, and the link remains directly usable.
  const bannerBox = await banner.boundingBox()
  const linkHeadingBox = await page.getByRole('heading', { name: 'TV link' }).boundingBox()
  expect(bannerBox && linkHeadingBox && bannerBox.y < linkHeadingBox.y).toBe(true)
  await expect(page.getByLabel('Manifest URL', { exact: true })).toHaveValue(manifest)
  await fits(page)

  // Deep-link directly to Stremio watch sync.
  await banner.getByRole('button', { name: 'Connect Stremio' }).click()
  await expect(button(page, 'Stremio')).toHaveAttribute('aria-pressed', 'true')

  // Deep-link directly to Nuvio watch sync.
  await button(page, 'Install').click()
  await banner.getByRole('button', { name: 'Connect Nuvio' }).click()
  await expect(button(page, 'Nuvio')).toHaveAttribute('aria-pressed', 'true')

  status.traktEnabled = true
  await returning(page)
  await button(page, 'Install').click()
  await banner.getByRole('button', { name: 'Connect Trakt' }).click()
  await expect(button(page, 'Trakt')).toHaveAttribute('aria-pressed', 'true')

  // Deep-link to quick movie rating and focus its heading.
  await button(page, 'Install').click()
  await banner.getByRole('button', { name: 'Rate movies' }).click()
  await expect(page.getByRole('heading', { name: 'Rate popular movies' })).toBeFocused()

  // Normal navigation back to Ratings resets to the default IMDb CSV source.
  await button(page, 'My rows').click()
  await button(page, 'Ratings').click()
  await expect(button(page, 'IMDb CSV')).toHaveAttribute('aria-pressed', 'true')
})

test('Install hides the setup banner once ratings, history sync, Trakt, or personalization is active', async ({
  page,
}) => {
  const { status } = await installPage(page)
  const banner = page.getByRole('region', { name: 'Personalize your movie rows' })
  await expect(banner).toBeVisible()

  // Connected Stremio account (even before first watch count arrives) hides the banner.
  status.stremio.name = 'viewer@example.invalid'
  await returning(page)
  await expect(banner).toHaveCount(0)

  // Disconnected again restores it.
  status.stremio.name = null
  await returning(page)
  await expect(banner).toBeVisible()

  // Connected Nuvio profile hides the banner.
  status.nuvio.name = 'Living Room'
  await returning(page)
  await expect(banner).toHaveCount(0)

  // Ratings count hides the banner even while still refreshing out of discovery mode.
  status.nuvio.name = null
  status.counts.movies = 1
  await returning(page)
  await expect(banner).toHaveCount(0)

  // Trakt connection hides the banner.
  status.counts.movies = 0
  status.traktConnected = true
  await returning(page)
  await expect(banner).toHaveCount(0)

  // Personalized mode with all rows ready hides the banner and shows the plain row total.
  status.traktConnected = false
  status.mode = 'personalized'
  status.preview = Object.fromEntries(defaults.rows.map((row) => [row, [movie]]))
  await returning(page)
  await expect(banner).toHaveCount(0)
  await expect(page.locator('.stats')).toContainText('5 movie rows ready')
})

test('phone-sized saved add-on check reads only a separately approved service and never starts a TV request', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 700 })
  const { status, calls } = await installPage(page)
  const checks: unknown[] = []
  await page.route('**/api/verify-addon', (route) => {
    const request = route.request()
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf']).toBe(status.csrf)
    const body = request.postDataJSON()
    checks.push(body)
    return route.fulfill({ json: { saved: body.source === 'stremio', checkedAt: Date.now() } })
  })
  const summary = page.getByText('Check saved add-ons (optional)', { exact: true })
  await expect(summary).toHaveCount(0)
  status.verifyRevision = 4
  status.nuvio = { ...status.nuvio, enabled: true, name: 'Cinema' }
  status.stremio = { ...status.stremio, enabled: true, name: 'Main' }
  await returning(page)
  await summary.click()
  await expect(page.getByText(/ReelFern discards it/)).toBeVisible()
  await fits(page)
  expect(checks).toHaveLength(0)
  await button(page, 'Allow one Stremio check').click()
  await expect(page.getByText('TV link saved in Stremio')).toBeVisible()
  expect(checks).toEqual([{ source: 'stremio', consent: true, linkFingerprint, revision: 4 }])
  await button(page, 'Allow one Nuvio check').click()
  await expect(page.getByText('Link missing from the synced Nuvio list')).toBeVisible()
  await fits(page)
  expect(checks[1]).toEqual({ source: 'nuvio', consent: true, linkFingerprint, revision: 4 })
  expect(checks).toHaveLength(2)
  expect(calls.addon).toBe(0)
  expect(calls.starts).toBe(0)
})
