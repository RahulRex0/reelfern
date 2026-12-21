import { expect, test, type Page } from '@playwright/test'
import { fixtureMovie } from '../src/engine/fixtures'
import { defaults, type Status } from '../src/shared/types'

async function openRows(page: Page, building = false) {
  const films = Array.from({ length: 10 }, (_, i) => ({ ...fixtureMovie(i + 1), reason: 'A discovery pick' }))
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
  const status = {
    csrf: 'test-csrf',
    ...(building && {
      mode: 'discovery',
      progress: 'Matching your movies',
      buildingRecommendations: Boolean(building),
      lastUpdate: 1,
    }),
    tmdb: true,
    preferences: { ...defaults, regions: ['lang-ml'], rows: [...defaults.rows, 'language'] },
    preview: { 'for-you': films, explore: films.slice().reverse(), language: films.slice(0, 1) },
    counts: { movies: building ? 2 : 0, scored: 0, unresolved: 0, series: 0, episode: 0, other: 0 },
    nuvio: history,
    stremio: history,
    traktRatings: { lastSync: null, total: null, syncing: false },
    traktHistory: history,
    removals: [],
  } satisfies Partial<Status>
  await page.route('**/api/status', (route) => route.fulfill({ json: status }))
  await page.route('**/api/library?*', (route) => route.fulfill({ json: { items: [], total: 0 } }))
  await page.route('**/api/popular?*', (route) =>
    route.fulfill({ json: { movies: [], excluded: [], nextCursor: 0, hasMore: false } }),
  )
  await page.goto('/configure')
  await page.getByRole('button', { name: 'My rows', exact: true }).click()
  const row = page.locator('.picks')
  const next = page.getByRole('button', { name: 'Next movies' })
  const previous = page.getByRole('button', { name: 'Previous movies' })
  await expect(previous).toBeHidden()
  await expect(next).toBeVisible()
  return { row, next, previous, status }
}

test('catalog arrows page through posters, reset for another row and disappear when all movies fit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  const { row, next, previous } = await openRows(page)
  const posters = row.locator('img')
  await expect(posters.nth(5)).not.toBeInViewport()
  await next.click()
  await expect(posters.nth(5)).toBeInViewport({ ratio: 0.98 })
  await expect(posters.last()).toBeInViewport({ ratio: 0.98 })
  await expect(next).toBeHidden()
  await previous.press('Enter')
  await expect(previous).toBeHidden()
  await expect(posters.first()).toBeInViewport({ ratio: 0.98 })

  // Scroll without clicking an arrow, as with a trackpad.
  await row.evaluate((el) => {
    el.scrollLeft = el.scrollWidth
  })
  await expect(next).toBeHidden()
  await expect(previous).toBeVisible()
  const select = page.getByLabel('Preview row')
  await select.selectOption('explore')
  await expect(row).toHaveJSProperty('scrollLeft', 0)
  await expect(previous).toBeHidden()
  await expect(next).toBeVisible()
  await select.selectOption('language')
  await expect(posters).toHaveCount(1)
  await expect(previous).toBeHidden()
  await expect(next).toBeHidden()
})

test('phone-sized catalog advances by one movie and scrolls back without widening the page', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 740 })
  const { row, next, previous } = await openRows(page)
  await next.click()
  await expect(row.locator('img').nth(1)).toBeInViewport({ ratio: 0.98 })
  await expect(row.locator('img').first()).not.toBeInViewport()
  await previous.click()
  await expect(previous).toBeHidden()
  await expect(row.locator('img').first()).toBeInViewport({ ratio: 0.98 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('phone-sized preview keeps the published row during refresh and records only visible personalized picks', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 850 })
  const events: { event: string; counts?: Record<string, number> }[] = []
  await page.route('**/api/feedback', (route) => {
    events.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true } })
  })
  await page.route('**/api/edit', (route) => route.fulfill({ json: { ok: true } }))
  const { row, status } = await openRows(page, true)
  const notice = page.locator('.picks-building')
  await expect(notice).toContainText('Building your recommendations…')
  await expect(notice).toContainText('Learning from your 2 ratings.')
  await expect(notice).toContainText('You can continue rating movies while we work.')
  await expect(page.getByText(/Rate a few movies/)).toHaveCount(0)
  await expect(row.locator('article').first()).toContainText('A discovery pick')
  expect(await notice.evaluate((el) => el.nextElementSibling?.querySelector('h2')?.textContent)).toBe(
    'Catalog preview',
  )
  await expect.poll(() => events.filter((e) => e.event === 'building').length).toBe(1)
  expect(events.some((e) => e.event === 'preview')).toBe(false)
  status.mode = 'personalized'
  status.progress = 'Preparing explanations'
  status.buildingRecommendations = false
  status.lastUpdate = 2
  status.preview['for-you'][0].reason = 'Exploratory pick outside your strongest matches.'
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(notice).toHaveCount(0)
  await row.locator('article').first().scrollIntoViewIfNeeded()
  await expect.poll(() => events.filter((e) => e.event === 'preview').length).toBe(1)
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await row.locator('article').first().getByRole('button', { name: 'Hide movie' }).click()
  const total = (key: string) => events.reduce((n, e) => n + (e.counts?.[key] ?? 0), 0)
  await expect.poll(() => total('hide_exploration')).toBe(1)
  expect(total('show_exploration')).toBe(1)
  expect(events.filter((e) => e.event === 'preview')).toHaveLength(1)
  expect(JSON.stringify(events)).not.toContain('tt000')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('immediate Preview after rating bridges an in-flight save and batches skips without leaving the site', async ({
  page,
}) => {
  const events: { event: string; counts?: Record<string, number> }[] = []
  await page.route('**/api/feedback', (route) => {
    events.push(route.request().postDataJSON())
    return route.fulfill({ json: { ok: true } })
  })
  const { status } = await openRows(page)
  status.mode = 'discovery'
  await page.route('**/api/popular?*', (route) =>
    route.fulfill({
      json: {
        movies: [fixtureMovie(2), fixtureMovie(3)],
        excluded: [],
        nextCursor: 1,
        hasMore: false,
        refreshAt: Date.now() + 60000,
      },
    }),
  )
  let release = () => {}
  const saved = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/edit', async (route) => {
    await saved
    status.counts.movies = 1
    status.progress = 'Matching movies'
    status.buildingRecommendations = true
    await route.fulfill({ json: { ok: true } })
  })
  await page.getByRole('button', { name: 'Ratings', exact: true }).click()
  await page.getByRole('button', { name: /^Skip / }).click()
  await page
    .getByRole('button', { name: /^Rate .+ 9 out of 10/ })
    .first()
    .click()
  await page.getByRole('button', { name: 'Preview my rows' }).click()
  await expect(page.locator('.picks-building')).toContainText('Saving your ratings.')
  release()
  await expect(page.locator('.picks-building')).toContainText('Learning from your 1 rating.')
  await page.getByRole('button', { name: 'Ratings', exact: true }).click()
  const total = (key: string) => events.reduce((n, e) => n + (e.counts?.[key] ?? 0), 0)
  await expect.poll(() => total('rate')).toBe(1)
  expect(total('skip')).toBe(1)
  expect(events.some((e) => e.event === 'left')).toBe(false)
})
