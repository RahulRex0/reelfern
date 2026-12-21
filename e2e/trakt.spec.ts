import { expect, test } from '@playwright/test'

test('phone-sized Trakt sign-in, optional history, library and disconnect', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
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
    data.traktHistory = {
      enabled: history,
      watched: history ? 1 : 0,
      pending: 0,
      lastSync: history ? Date.now() : null,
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
  const filtered = page.waitForRequest('**/api/library?*filter=trakt')
  await page.getByRole('combobox', { name: 'Show' }).selectOption('trakt')
  await filtered
  await expect(page.locator('.record')).toContainText('Watched on Trakt')
  await expect(page.locator('.record').getByRole('checkbox')).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

  page.once('dialog', (dialog) => dialog.dismiss())
  await button('Turn off watch history').click()
  expect(switches).toEqual([])
  page.once('dialog', (dialog) => dialog.accept())
  await button('Turn off watch history').click()
  await expect(page.getByText('No titles match this filter.')).toBeVisible()
  await expect(button('Disconnect Trakt')).toBeVisible()
  await button('Enable watch history').click()
  await expect(page.locator('.record')).toContainText('Watched on Trakt')
  expect(switches).toEqual([false, true])

  available = false
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(page.getByText('History sync paused')).toBeVisible()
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
