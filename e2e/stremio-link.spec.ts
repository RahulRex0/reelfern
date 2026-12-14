import { expect, test } from '@playwright/test'

test('phone-sized Stremio Link allows Facebook on the provider site before separate profile consent', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const host = 'https://link.stremio.com'
  const authKey = 'private-test-session'
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  }
  let connected = false
  let reads = 0
  await context.route(`${host}/**`, async (route) => {
    const req = route.request()
    expect(req.method()).toBe('GET')
    expect(req.headers().referer).toBeUndefined()
    const url = req.url()
    if (url === `${host}/api/v2/create?type=Create`)
      return route.fulfill({ headers, json: { result: { code: 'aBcD', link: `${host}/aBcD` } } })
    if (url === `${host}/aBcD`)
      return route.fulfill({ contentType: 'text/html', body: '<title>Stremio sign-in</title>' })
    expect(url).toBe(`${host}/api/v2/read?type=Read&code=aBcD`)
    reads++
    return route.fulfill({ headers, json: reads === 1 ? { error: { code: 101 } } : { result: { authKey } } })
  })
  await page.route('https://api.strem.io/**', async (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ headers, status: 204 })
    expect(req.url()).toBe('https://api.strem.io/api/getUser')
    expect(req.postDataJSON()).toEqual({ authKey })
    return route.fulfill({ headers, json: { result: { _id: 'owner', email: 'viewer@example.invalid' } } })
  })
  await page.route('**/api/status', async (route) => {
    const response = await route.fetch()
    const data = await response.json()
    data.stremio = { ...data.stremio, enabled: true, name: connected ? 'Main profile' : null }
    return route.fulfill({ response, json: data })
  })
  await page.route('**/api/stremio/connect', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ authKey, profileId: 'owner' })
    connected = true
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto('/configure')
  await button('Create profile').click()
  await button('I’ve saved my key').click()
  await button('Stremio').click()
  await button('Use Stremio Link').click()
  await expect(button('Check Stremio sign-in')).toBeDisabled()
  await expect(page.getByLabel('Stremio password')).toHaveCount(0)
  const link = page.getByRole('link', { name: 'Open Stremio' })
  await expect(link).toHaveAttribute('href', `${host}/aBcD`)
  const popup = context.waitForEvent('page')
  await link.click()
  const auth = await popup
  await expect(auth).toHaveTitle('Stremio sign-in')
  await auth.close()
  await button('Check Stremio sign-in').click()
  await expect(page.getByText(/Stremio hasn’t confirmed/)).toBeVisible()
  await button('Check Stremio sign-in').click()
  await expect(page.getByText('v•••@example.invalid')).toBeVisible()
  await page.getByRole('radio', { name: 'Main profile' }).check()
  expect(connected).toBe(false)
  await button('Connect & sync').click()
  await expect(page.getByText('Connected to Main profile')).toBeVisible()
  expect(connected).toBe(true)
  expect(reads).toBe(2)
  const saved = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, location.href]))
  for (const value of [authKey, 'aBcD', 'viewer@example.invalid']) expect(saved).not.toContain(value)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await button('Account').click()
  await button('Delete profile').click()
  await page.getByLabel('Type DELETE to confirm').fill('DELETE')
  await button('Delete permanently').click()
  await expect(button('Create profile')).toBeVisible()
})
