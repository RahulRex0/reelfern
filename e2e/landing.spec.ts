import { expect, test } from '@playwright/test'

test.describe('Public landing page without JavaScript', () => {
  test.use({ javaScriptEnabled: false })

  test('shows an indexable introduction and a link to setup', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1, name: /\S/ })).toBeVisible()
    await expect(page.locator('a[href="/configure"]:visible').first()).toHaveAccessibleName(/\S/)
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', 'https://reelfern.me/')
    await expect(page.locator('meta[property="og:url"]')).toHaveAttribute('content', 'https://reelfern.me/')
    await expect(page.locator('meta[property="og:title"]')).toHaveAttribute('content', /ReelFern/i)
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
      'content',
      'https://reelfern.me/reelfern-og.jpg',
    )
    await expect(page.locator('meta[name="robots"][content*="noindex" i]')).toHaveCount(0)
  })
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
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/i)
  await expect(page.getByRole('button', { name: 'Create profile' })).toBeVisible()
})
