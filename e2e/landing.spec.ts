import { expect, test } from '@playwright/test'
import { connection } from '../src/engine/captions'

const title = 'ReelFern • Movie Recommendation Rows'

test.beforeEach(async ({ page }) => {
  await page.route('https://image.tmdb.org/**', (route) => route.fulfill({ path: 'public/poster.svg' }))
})

test.describe('Public landing page without JavaScript', () => {
  test.use({ javaScriptEnabled: false })

  test('shows an indexable introduction and a link to setup', async ({ page }) => {
    const home = await page.goto('/')
    expect(home?.headers()['cache-control']).toContain('no-transform')
    await expect(page.getByRole('heading', { level: 1, name: /\S/ })).toBeVisible()
    await expect(page.locator('a[href="/configure"]:visible').first()).toHaveAccessibleName(/\S/)
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', 'https://reelfern.me/')
    await expect(page.locator('meta[property="og:url"]')).toHaveAttribute('content', 'https://reelfern.me/')
    await expect(page).toHaveTitle(title)
    await expect(page.locator('meta[property="og:title"]')).toHaveAttribute('content', title)
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
      'content',
      'https://reelfern.me/reelfern-og.jpg',
    )
    await expect(page.locator('meta[name="robots"][content*="noindex" i]')).toHaveCount(0)
  })

  test('shows three poster rows and explains a pick from the keyboard', async ({ page }) => {
    await page.goto('/#preview')
    const preview = page.locator('#preview')
    await expect(preview.getByRole('list')).toHaveCount(3)
    for (const [name, lead] of [
      ['For You', /Prisoners\s*2013/],
      ['From Your Favourite Directors', /The Game\s*1997/],
      ['Outside Your Comfort Zone', /Past Lives\s*2023/],
    ] as const) {
      const films = preview.getByRole('list', { name }).getByRole('button')
      await expect(films).toHaveCount(6)
      await expect(films.first()).toHaveAccessibleName(lead)
    }
    const posters = preview.locator('button img')
    await expect(posters).toHaveCount(18)
    const urls = await posters.evaluateAll((images: HTMLImageElement[]) => images.map((img) => img.src))
    expect(new Set(urls).size).toBe(18)
    for (const url of urls) expect(url).toMatch(/^https:\/\/image\.tmdb\.org\/t\/p\/w\d+\/[\w-]+\.jpg$/)
    await expect
      .poll(() => posters.first().evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0)

    const pick = preview.getByRole('button', { name: /Prisoners/ })
    await pick.press('Enter')
    const details = page.getByRole('dialog', { name: /Prisoners/ })
    await expect(details).toBeVisible()
    await expect(details).toHaveAccessibleDescription(connection(['cast:Jake Gyllenhaal'], 'Zodiac', 146233))
    await page.keyboard.press('Escape')
    await expect(details).toBeHidden()
  })
})

test('a narrow phone can reach the last poster without scrolling the page sideways', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto('/#preview')
  const row = page.getByRole('list', { name: 'For You' })
  const last = row.getByRole('button').last()
  await last.focus()
  await expect(last).toBeInViewport({ ratio: 0.95 })
  expect(await row.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('the sample fits a small phone even if the stylesheet fails to load', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await page.route('**/*.css', (route) => route.abort())
  await page.goto('/')
  await expect(page.locator('#preview h2')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('mobile visitors reach private setup without a profile check on the public page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const statusCalls: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/status') statusCalls.push(request.url())
  })
  await page.goto('/')
  await expect(page).toHaveURL('/')
  const setup = page.locator('a[href="/configure"]:visible').first()
  await expect(setup).toBeVisible()
  await expect(page.locator('header')).toHaveCSS('display', 'flex')
  await page.evaluate(() => document.fonts.ready)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(statusCalls).toHaveLength(0)

  await setup.click()
  await expect(page).toHaveURL('/configure')
  await expect(page).toHaveTitle(title)
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/i)
  await expect(page.getByRole('button', { name: 'Create profile' })).toBeVisible()
})
