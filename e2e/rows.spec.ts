import { expect, test, type Page } from '@playwright/test'
import { fixtureMovie } from '../src/engine/fixtures'
import { defaults, type Status } from '../src/shared/types'

async function openRows(page: Page) {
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
    tmdb: true,
    preferences: defaults,
    preview: { 'for-you': films, explore: films.slice().reverse(), language: films.slice(0, 1) },
    counts: { movies: 0, scored: 0, unresolved: 0, series: 0, episode: 0, other: 0 },
    nuvio: history,
    stremio: history,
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
  return { row, next, previous }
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
