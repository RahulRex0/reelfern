import { expect, test } from '@playwright/test'
import { popularFixtureMovies } from '../src/engine/fixtures'
import { defaults, type Status, type TraktCheck } from '../src/shared/types'

test('phone-sized Trakt sign-in, optional history, library and disconnect', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const testButton = button('Test Trakt connection')
  const result = page.getByRole('status', { name: 'Trakt connection test' })
  const synced = Date.now() - 3_600_000
  let available = true
  let connected = false
  let history = false
  const switches: boolean[] = []

  // Isolate this fixture from other tests sharing the local sign-in quota.
  await page.route('**/api/create', (route) =>
    route.continue({ headers: { ...route.request().headers(), 'CF-Connecting-IP': '192.0.2.18' } }),
  )
  await page.route('**/api/status', async (route) => {
    const response = await route.fetch()
    if (!response.ok()) return route.fulfill({ response })
    const data = await response.json()
    data.traktEnabled = available
    data.traktConnected = connected
    data.traktRatings = { lastSync: connected ? synced : null, total: connected ? 2 : null, syncing: false }
    data.traktHistory = {
      enabled: history,
      watched: history ? 1 : 0,
      total: history ? 1 : null,
      pending: 0,
      lastSync: history ? synced + 60_000 : null,
      syncing: false,
      error: null,
    }
    return route.fulfill({ response, json: data })
  })
  await page.route('**/api/library?*', (route) => {
    const items = history ? [{ id: 'tt0000001', kind: 'movie', score: null, watched: true, trakt: true }] : []
    return route.fulfill({ json: { items, total: items.length } })
  })
  await page.route('**/api/trakt/connect', (route) => {
    expect(route.request().postDataJSON()).toEqual({ history: true })
    connected = history = true
    return route.fulfill({ json: { url: '/configure?trakt=connected' } })
  })
  await page.route('**/api/trakt/test', (route) => {
    expect(route.request().method()).toBe('POST')
    expect(route.request().postDataJSON()).toEqual({})
    expect(route.request().headers()['x-csrf']).toBeTruthy()
    const checkedAt = Date.now()
    return route.fulfill({
      json: { signIn: 'ok', ratings: 'ok', history: 'incomplete', checkedAt, retryAt: checkedAt + 60_000 },
    })
  })
  await page.route('**/api/trakt/history', (route) => {
    history = route.request().postDataJSON().enabled
    switches.push(history)
    return route.fulfill({ json: { ok: true } })
  })
  await page.route('**/api/trakt/disconnect', (route) => {
    connected = history = false
    return route.fulfill({ json: { ok: true, revoked: false } })
  })

  await page.goto('/configure')
  await button('Create profile').click()
  await button('Trakt').click()
  await expect(testButton).toHaveCount(0)
  await expect(button('Connect Trakt')).toBeDisabled()
  await button('I’ve saved my key').click()
  const include = page.getByLabel('Include movie watch history')
  await expect(include).not.toBeChecked()
  await include.check()
  await button('Connect Trakt').click()
  await expect(page.getByRole('heading', { name: 'Trakt connected' })).toBeVisible()
  await expect(button('Trakt')).toHaveAttribute('aria-pressed', 'true')
  await expect(page).toHaveURL(/\/configure$/)
  await expect(page.getByText('1 watched on Trakt')).toBeVisible()
  await expect(page.getByText('2 movie ratings at the last sync')).toBeVisible()
  const lastRatings = await page.getByText(/^Last ratings sync · /).innerText()
  const lastHistory = await page.getByText(/^Last history sync · /).innerText()
  await testButton.click()
  await expect(result).toContainText('Sign-in · Verified')
  await expect(result).toContainText('Ratings · First page verified')
  await expect(result).toContainText('Watch history · Incomplete response from Trakt')
  await expect(testButton).toBeDisabled()
  await expect(page.getByText(lastRatings)).toBeVisible()
  await expect(page.getByText(lastHistory)).toBeVisible()
  await expect(page.getByText(/1 saved in ReelFern/)).toBeVisible()
  const filtered = page.waitForRequest('**/api/library?*filter=trakt')
  await page.getByRole('combobox', { name: 'Show' }).selectOption('trakt')
  await filtered
  await expect(page.locator('.record')).toContainText('Watched on Trakt')
  await expect(page.locator('.record').getByRole('checkbox')).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

  page.once('dialog', (dialog) => dialog.dismiss())
  await button('Turn off watch history').click()
  expect(switches).toEqual([])
  await expect(result).toContainText('Sign-in · Verified')
  page.once('dialog', (dialog) => dialog.accept())
  await button('Turn off watch history').click()
  await expect(page.getByText('No titles match this filter.')).toBeVisible()
  await expect(result).toBeEmpty()
  await expect(testButton).toBeDisabled()
  await expect(button('Disconnect Trakt')).toBeVisible()
  await button('Enable watch history').click()
  await expect(button('Turn off watch history')).toBeEnabled()
  await expect(page.locator('.record')).toContainText('Watched on Trakt')
  expect(switches).toEqual([false, true])

  available = false
  const reloaded = page.waitForResponse('**/api/status')
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await reloaded
  await expect(page.getByText('History sync paused')).toBeVisible()
  await expect(testButton).toHaveCount(0)
  page.once('dialog', (dialog) => dialog.accept())
  await button('Disconnect Trakt').click()
  await expect(page.getByText(/Disconnected locally/)).toBeVisible()
  await expect(page.locator('.record')).toHaveCount(0)
  await button('Account').click()
  await button('Delete profile').click()
  await page.getByLabel('Type DELETE to confirm').fill('DELETE')
  await button('Delete permanently').click()
  await expect(button('Create profile')).toBeVisible()
})

function traktStatus() {
  const history = { enabled: false, lastSync: null, watched: 0, pending: 0, syncing: false, error: null }
  const status = {
    csrf: 'test-csrf',
    tmdb: true,
    preferences: defaults,
    counts: { movies: 0, scored: 0, unresolved: 0, series: 0, episode: 0, other: 0 },
    nuvio: { ...history, name: null, retryAt: null },
    stremio: { ...history, name: null, retryAt: null },
    traktConnected: true,
    traktEnabled: true,
    traktRatings: { total: 0, lastSync: Date.now(), syncing: false },
    traktHistory: { ...history, enabled: true, total: 0, lastSync: Date.now(), watched: 3 },
    removals: [],
    preview: {},
  } satisfies Partial<Status>
  return { status, history }
}

test('background sync refreshes revised scores, popular movies and skipped films', async ({ page }) => {
  await page.clock.install()
  const { status } = traktStatus()
  status.traktRatings.total = 1
  status.counts.movies = 1
  status.counts.unresolved = 1
  status.traktHistory.watched = 0
  const [skipped, watched, next, final] = popularFixtureMovies()
  const firstSync = Date.now()
  const nuvio = { ...status.nuvio, enabled: true, name: 'Home', watched: 1, lastSync: firstSync }
  const refreshAt = Date.now() + 86_400_000
  let score = 6
  const item = { id: 'tt0000999', kind: 'movie', watched: true, source: 'trakt' }
  await page.route('**/api/status', (route) =>
    route.fulfill({ json: { ...status, nuvio, fixture: true, progress: 'Checking rating sources' } }),
  )
  await page.route('**/api/library?*', (route) =>
    route.fulfill({ json: { items: [{ ...item, score }], total: 1 } }),
  )
  await page.route('**/api/popular?*', (route) => {
    const synced = status.traktHistory.watched > 0
    const check = new URL(route.request().url()).searchParams.get('check')?.split(',').map(Number) ?? []
    const seen = synced ? [skipped.tmdb, watched.tmdb] : []
    if (nuvio.lastSync > firstSync) seen.push(next.tmdb)
    const excluded = check.filter((id) => seen.includes(id))
    const movies = [skipped, watched, next, final].filter((m) => !seen.includes(m.tmdb))
    return route.fulfill({ json: { movies, refreshAt, excluded, nextCursor: 1, hasMore: false } })
  })
  await page.goto('/configure')
  const rating = page.getByLabel(`Score for ${item.id}`)
  const card = page.locator('.popular-card strong')
  await expect(rating).toHaveValue('6')
  await page.getByRole('button', { name: `Skip ${skipped.name}` }).click()
  await expect(card).toHaveText(watched.name)

  // The rating changed without affecting the number of rated titles.
  score = 9
  status.traktRatings.lastSync += 1000
  await page.clock.fastForward(3001)
  await expect(rating).toHaveValue('9')

  // History can finish on a later poll without another ratings update.
  status.traktHistory.watched = 2
  status.traktHistory.lastSync += 2000
  await page.clock.fastForward(3001)
  await expect(page.getByText('2 watched on Trakt')).toBeVisible()
  await expect(card).toHaveText(next.name)
  await expect(page.getByRole('button', { name: /Show skipped/ })).toHaveCount(0)

  // Nuvio can add one watch and remove another in the same sync.
  nuvio.lastSync += 3000
  await page.clock.fastForward(3001)
  await expect(card).toHaveText(final.name)
})

test('phone-sized Trakt distinguishes an empty history, disabled history and expired access', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.clock.install()
  const { status, history } = traktStatus()
  await page.route('**/api/status', (route) => route.fulfill({ json: status }))
  await page.route('**/api/library?*', (route) => route.fulfill({ json: { items: [], total: 0 } }))
  await page.route('**/api/popular?*', (route) =>
    route.fulfill({ json: { movies: [], excluded: [], nextCursor: 0, hasMore: false } }),
  )
  await page.route('**/api/trakt/history', (route) => {
    Object.assign(status.traktHistory, history, { total: null })
    return route.fulfill({ json: { ok: true } })
  })
  const checks: Omit<TraktCheck, 'checkedAt' | 'retryAt'>[] = [
    { signIn: 'ok', ratings: 'incomplete', history: 'empty' },
    { signIn: 'ok', ratings: 'empty', history: 'off' },
    { signIn: 'reconnect', ratings: 'reconnect', history: 'off' },
  ]
  await page.route('**/api/trakt/test', (route) => {
    const checkedAt = Date.now()
    return route.fulfill({ json: { ...checks.shift(), checkedAt, retryAt: checkedAt + 60_000 } })
  })
  await page.route('**/api/trakt/connect', (route) => {
    expect(route.request().postDataJSON()).toEqual({ history: false })
    return route.fulfill({ json: { url: '/configure?trakt=connected' } })
  })
  await page.goto('/configure?trakt=connected')
  const testButton = page.getByRole('button', { name: 'Test Trakt connection' })
  const result = page.getByRole('status', { name: 'Trakt connection test' })
  await expect(page.getByText('No movies rated at the last sync')).toBeVisible()
  await expect(page.getByText('No movies watched on Trakt at the last sync')).toBeVisible()
  await expect(page.getByText(/3 saved in ReelFern/)).toBeVisible()
  await testButton.click()
  await expect(result).toContainText('Ratings · Incomplete response from Trakt')
  await expect(result).toContainText('Watch history · No movies watched')
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: 'Turn off watch history' }).click()
  await expect(result).toBeEmpty()
  await page.clock.fastForward(60_001)
  await testButton.click()
  await expect(result).toContainText('Ratings · No movies rated')
  await expect(result).toContainText('Watch history · Off')
  await page.clock.fastForward(60_001)
  await testButton.click()
  await expect(result).toContainText('Sign-in · Sign in again')
  await page.getByRole('button', { name: 'Reconnect Trakt' }).click()
  await expect(result).toBeEmpty()
  await expect(testButton).toBeEnabled()
  expect(checks).toHaveLength(0)
})
