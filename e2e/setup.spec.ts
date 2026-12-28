import { expect, test, type Page } from '@playwright/test'

const header = 'IMDb Rating,Title,Your Rating,Date Rated,Title Type,Const'
const csv = [
  header,
  ...[...Array(56).fill(10), 9, 7, 2, 1, 1, 1].map(
    (score, i) => `5.3,"Film, ${i + 1}",${score},2025-01-01,Movie,tt${String(i + 1).padStart(7, '0')}`,
  ),
  '3,Episode,4,2025-01-01,TV Episode,tt0000101',
  '8,Broken,0,2025-01-01,Movie,tt0000102',
].join('\r\n')
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const fits = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

async function start(page: Page) {
  await page.goto('/configure')
  await button(page, 'Create profile').click()
  await expect(page.getByRole('heading', { name: 'Save your recovery key' })).toBeVisible()
  await button(page, 'Show').click()
  const key = await page.getByLabel('Recovery key', { exact: true }).inputValue()
  expect(key.length).toBeGreaterThan(40)
  await button(page, 'I’ve saved my key').click()
  await expect(page.getByText(/Local test mode/)).toBeVisible()
  return key
}

async function remove(page: Page) {
  await button(page, 'Account').click()
  await button(page, 'Delete profile').click()
  await page.getByLabel('Type DELETE to confirm').fill('DELETE')
  await button(page, 'Delete permanently').click()
  await expect(button(page, 'Create profile')).toBeVisible()
}

test('desktop drag-and-drop, interrupted upload, review, preferences and private link', async ({ page }) => {
  const failures: string[] = []
  page.on('pageerror', (err) => failures.push(err.name))
  page.on('console', (msg) => {
    if (msg.text().includes('Content Security Policy')) failures.push('CSP')
  })
  const key = await start(page)
  let calls = 0
  await page.route('**/api/import', async (route) => {
    calls++
    if (calls === 2) await route.abort()
    else await route.continue()
  })
  const dataTransfer = await page.evaluateHandle((content) => {
    const dt = new DataTransfer()
    dt.items.add(new File([content], 'ratings.csv', { type: 'text/csv' }))
    return dt
  }, csv)
  await page.locator('.drop').dispatchEvent('drop', { dataTransfer })
  await expect(page.getByRole('heading', { name: 'Review your ratings' })).toBeVisible()
  await expect(page.getByText('1 invalid', { exact: true })).toBeVisible()
  await expect(page.getByText('Film, 1', { exact: false }).first()).toBeVisible()
  expect(calls).toBe(0)
  await button(page, 'Import 63 ratings').click()
  await expect(page.getByRole('alert')).toContainText('Could not reach')
  await button(page, 'Resume import').click()
  await expect(page.getByRole('heading', { name: 'Import complete' })).toBeVisible()
  expect(calls).toBe(3)
  await expect(page.getByText('62 scored', { exact: true })).toBeVisible({ timeout: 25000 })
  await expect(page.getByText('0 series · 1 episode · 0 other', { exact: true })).toBeVisible()
  await button(page, 'See my rows').click()
  await expect(page.getByRole('article').first()).toBeVisible()
  await expect(page.getByRole('article').first().locator('p')).not.toBeEmpty()
  await expect(page.getByRole('article').first().locator('img')).toHaveJSProperty('complete', true)
  await button(page, 'Hide movie').first().click()
  await expect(page.getByText(/Movie hidden/)).toBeVisible()
  await page.getByRole('checkbox', { name: 'Tamil', exact: true }).check()
  await page.getByRole('slider').press('ArrowRight')
  await expect(page.getByRole('checkbox', { name: 'From Your Favourite Directors' })).not.toBeChecked()
  await button(page, 'Move Hidden Gems up').click()
  await page.getByRole('checkbox', { name: 'Outside Your Comfort Zone' }).uncheck()
  await button(page, 'Save preferences').click()
  await expect(page.getByText(/Preferences saved/)).toBeVisible()
  await button(page, 'Install').click()
  const input = page.getByLabel('Manifest URL', { exact: true })
  const link = await input.inputValue()
  expect(link.endsWith('/manifest.json') && !link.includes(key)).toBe(true)
  const qr = page.getByRole('img', { name: 'QR code for TV manifest URL' })
  await expect(qr).toBeVisible()
  const qrBox = await qr.boundingBox()
  expect(qrBox?.width ?? 0).toBeGreaterThanOrEqual(150)
  expect(qrBox?.height ?? 0).toBeGreaterThanOrEqual(150)
  const manifest = await page.request.get(link)
  expect(manifest.ok()).toBe(true)
  const { catalogs } = await manifest.json()
  expect(catalogs).toHaveLength(5)
  expect(catalogs[1].id).toBe('hidden-gems')
  expect(catalogs.some((c: { id: string; name: string }) => c.id === 'because' && c.name.startsWith('Because You Watched '))).toBe(true)
  expect(catalogs.find((c: { id: string }) => c.id === 'language').name).toMatch(/Tamil/)
  await page.reload()
  await button(page, 'Install').click()
  await expect(button(page, 'Copy link')).toBeVisible()
  await expect(input).toHaveValue(link)
  page.once('dialog', (dialog) => dialog.accept())
  await button(page, 'Replace link').click()
  await expect(page.getByText(/new TV link/)).toBeVisible()
  const rotated = await input.inputValue()
  expect(rotated !== link && rotated.endsWith('/manifest.json')).toBe(true)
  expect((await page.request.get(link)).status()).toBe(404)
  page.once('dialog', (dialog) => dialog.accept())
  await button(page, 'Revoke link').click()
  await expect(button(page, 'Generate link')).toBeVisible()
  expect((await page.request.get(rotated)).status()).toBe(404)
  await remove(page)
  expect(failures).toEqual([])
})

test('phone-sized setup, IMDb fallback, file picker, manual override and recovery', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/configure')
  await expect(page.getByRole('heading', { name: 'Sample TV rows' })).toBeVisible()
  await button(page, 'Outside Your Comfort Zone').click()
  await expect(page.getByText('Past Lives')).toBeVisible()
  await fits(page)
  const key = await start(page)
  await fits(page)
  await button(page, 'Trakt').click()
  await expect(page.getByRole('heading', { name: 'Trakt unavailable' })).toBeVisible()
  await button(page, 'IMDb profile').click()
  await page
    .getByLabel('Profile ID or URL')
    .fill('https://www.imdb.com/user/ur12345678/ratings/?ref_=example')
  await button(page, 'Save reference').click()
  await expect(page.getByText(/reference saved/)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Automatic IMDb sync unavailable' })).toBeVisible()
  await button(page, 'Import CSV instead').click()
  const picker = page.locator('input[type=file]')
  await picker.setInputFiles({ name: 'bad.csv', mimeType: 'text/csv', buffer: Buffer.from('Unrelated\n1') })
  await expect(page.getByRole('alert')).toContainText('Missing')
  // setInputFiles also dispatches events on disabled inputs in WebKit.
  // Wait for the previous upload error to finish updating the profile.
  await expect(picker).toBeEnabled()
  await picker.setInputFiles({
    name: 'film.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(`${header}\n2,Title,8,2025-02-28,Movie,tt0000001`),
  })
  await button(page, 'Import 1 rating').click()
  await expect(page.getByRole('heading', { name: 'Import complete' })).toBeVisible()
  await fits(page)
  const score = page.getByLabel('Score for tt0000001')
  await expect(score).toHaveValue('8')
  await score.selectOption('1')
  await expect(score).toHaveValue('1')
  await button(page, 'Undo rating').click()
  await expect(score).toHaveValue('8')
  await expect(page.locator('.record').getByText('Watched', { exact: true })).toBeVisible()
  await button(page, 'Account').click()
  await fits(page)
  await button(page, 'Sign out').click()
  await button(page, 'Recover profile').click()
  await page.getByLabel('Recovery key').fill(key)
  await button(page, 'Sign in').click()
  await expect(score).toHaveValue('8')
  await expect(page.locator('.record').getByText('Watched', { exact: true })).toBeVisible()
  await button(page, 'Install').click()
  await expect(page.getByLabel('Manifest URL', { exact: true })).toHaveValue(/\/manifest\.json$/, { timeout: 25000 })
  await fits(page)
  await remove(page)
})

test('a blocked sign-in cookie preserves the recovery path', async ({ page }) => {
  // Simulate a browser that accepted neither the secure cookie nor a session.
  await page.route('**/api/status', (route) => route.fulfill({ status: 401, json: { error: 'Sign in.' } }))
  const response = page.waitForResponse('**/api/create')
  await page.goto('/configure')
  await button(page, 'Create profile').click()
  const { key } = await (await response).json()
  const warning = page.getByRole('alert')
  await expect(warning).toContainText(/recover your profile/)
  await expect(page.getByLabel('Recovery key', { exact: true })).toBeVisible()
  await button(page, 'I’ve saved my key').click()
  await expect(warning).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Recover your profile' })).toBeVisible()
  await page.unroute('**/api/status')
  await page.getByLabel('Recovery key').fill(key)
  await button(page, 'Sign in').click()
  await expect(page.getByText(/Local test mode/)).toBeVisible()
  await remove(page)
})

test('phone-sized regional catalogs preserve language, country, order and visibility', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await start(page)
  await button(page, 'My rows').click()
  const option = (name: string) => page.getByRole('checkbox', { name, exact: true })
  await expect(page.getByText('0 of 4', { exact: true })).toBeVisible()
  await expect(option('Malayalam')).not.toBeChecked()
  await expect(option('Malayalam Movies for You')).toHaveCount(0)
  await option('Malayalam').check()
  await expect(option('Malayalam Movies for You')).toBeChecked()
  await button(page, 'Remove Malayalam').click()
  await expect(option('Malayalam Movies for You')).toHaveCount(0)
  await option('Malayalam').check()
  await button(page, 'Next choices').click()
  await expect(option('Tamil')).toHaveCount(0)
  await button(page, 'Previous choices').click()
  await option('Tamil').check()
  await page.getByLabel('Search languages').fill('teLu')
  await option('Telugu').check()
  await button(page, 'Country of origin').click()
  await page.getByLabel('Search countries').fill('korea')
  await option('South Korea').check()
  await expect(page.getByText('4 of 4')).toBeVisible()
  await page.getByLabel('Search countries').clear()
  await expect(option('India')).toBeDisabled()
  await fits(page)
  await button(page, 'Move Movies from South Korea up').click()
  await option('Telugu Movies for You').uncheck()
  await button(page, 'Remove Malayalam').click()
  await option('India').check()
  const slider = page.getByRole('slider')
  await slider.press('ArrowRight')
  await expect(slider).toHaveValue('31')
  // Returning to this tab refreshes status, just like an automatic progress check.
  const update = page.waitForResponse('**/api/status')
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await (await update).finished()
  // A failed save also refreshes status. Neither should erase the draft.
  await page.route('**/api/preferences', (route) =>
    route.fulfill({ status: 503, json: { error: 'Try saving again.' } }), { times: 1 })
  await button(page, 'Save preferences').click()
  await expect(page.getByRole('alert')).toContainText('Try saving again.')
  await expect(button(page, 'Save preferences')).toBeEnabled()
  await expect(slider).toHaveValue('31')
  await expect(option('India')).toBeChecked()
  await expect(option('Telugu Movies for You')).not.toBeChecked()
  await button(page, 'Save preferences').click()
  await expect(page.getByText(/Preferences saved/)).toBeVisible()
  await page.reload()
  await button(page, 'My rows').click()
  await expect(option('Tamil')).toBeChecked()
  await expect(option('Telugu')).toBeChecked()
  await expect(option('Telugu Movies for You')).not.toBeChecked()
  await expect(option('Movies from South Korea')).toBeChecked()
  await expect(option('Movies from India')).toBeChecked()
  await expect(option('Malayalam')).not.toBeChecked()
  const preview = page.getByLabel('Preview row')
  await preview.selectOption('country-IN')
  await expect(preview).toHaveValue('country-IN')
  await button(page, 'Install').click()
  const link = await page.getByLabel('Manifest URL', { exact: true }).inputValue()
  const { catalogs } = await (await page.request.get(link)).json()
  expect(catalogs.slice(-3).map((c: { id: string }) => c.id)).toEqual([
    'language',
    'country-KR',
    'country-IN',
  ])
  expect(catalogs.at(-3).name).toBe('Tamil Movies for You')
  expect(catalogs.at(-2).name).toBe('Movies from South Korea')
  expect(catalogs.at(-1).name).toBe('Movies from India')
  await remove(page)
})

test('phone-sized Nuvio sign-in keeps the password on the provider and waits for profile consent', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await start(page)
  await button(page, 'Nuvio').click()
  await expect(page.getByRole('heading', { name: 'Nuvio sync unavailable' })).toBeVisible()
  await expect(page.getByLabel('Nuvio password')).toHaveCount(0)

  // Replace the provider and the connector entirely. The actual local Worker
  // always rejects Nuvio connections and never sees the test credentials.
  const email = 'test@example.invalid'
  const password = 'fake-browser-only-password'
  const access = 'synthetic-access'
  const refresh = 'synthetic-refresh'
  let reconnected = false
  let linked = false
  let attempts = 0
  let leaked = false
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.origin === 'https://api.nuvio.tv') return
    const body = request.postData() || ''
    if ([email, password].some((value) => body.includes(value) || url.href.includes(value))) leaked = true
  })
  await page.route('https://api.nuvio.tv/**', async (route) => {
    const req = route.request()
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'apikey, authorization, content-type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    }
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
    if (req.url().endsWith('/token?grant_type=password')) {
      expect(req.postDataJSON()).toEqual({ email, password })
      if (!attempts++) return route.fulfill({ status: 400, json: { error: password }, headers })
      return route.fulfill({ json: { access_token: access, refresh_token: refresh }, headers })
    }
    expect(req.url()).toContain('sync_pull_profiles')
    expect(await req.headerValue('authorization')).toBe(`Bearer ${access}`)
    return route.fulfill({
      headers,
      json: [
        { user_id: 'viewer', id: 'one', profile_index: 1, name: 'Family', pin_enabled: true },
        { user_id: 'viewer', id: 'two', profile_index: 2, name: 'Cinema', pin_enabled: false },
      ],
    })
  })
  await page.route('**/api/status', async (route) => {
    const response = await route.fetch()
    const status = await response.json()
    status.nuvio = {
      enabled: true,
      name: linked ? 'Cinema' : null,
      lastSync: linked ? Date.now() : null,
      watched: linked ? 7 : 0,
      pending: 0,
      error: linked && !reconnected ? 'Sync paused.' : null,
      canReconnect: linked && !reconnected,
      retryAt: linked ? Date.now() + 7200000 : null,
      syncing: false,
    }
    await route.fulfill({ response, json: status })
  })
  await page.route('**/api/nuvio/connect', async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      access,
      refresh,
      index: 2,
      ...(linked ? { reconnect: true } : {}),
    })
    reconnected = linked
    linked = true
    await route.fulfill({ json: { ok: true } })
  })
  await page.route('**/api/nuvio/disconnect', async (route) => {
    linked = false
    await route.fulfill({ json: { ok: true } })
  })
  await page.reload()
  await button(page, 'Nuvio').click()
  const login = async () => {
    await page.getByLabel('Nuvio email').fill(email)
    await page.getByLabel('Nuvio password').fill(password)
    await button(page, 'Sign in to Nuvio').click()
  }
  await login()
  await expect(page.getByRole('alert')).toContainText('Check your email')
  await expect(page.getByRole('alert')).not.toContainText(password)
  await expect(page.getByLabel('Nuvio password')).toHaveValue('')
  await login()
  await expect(page.getByRole('radio', { name: /Family/ })).toBeDisabled()
  await expect(button(page, 'Connect & sync')).toBeDisabled()
  await page.getByRole('radio', { name: 'Cinema' }).check()
  await fits(page)
  await button(page, 'Cancel').click()
  await expect(page.getByLabel('Nuvio email')).toHaveValue('')
  expect(linked).toBe(false)
  await login()
  await page.getByRole('radio', { name: 'Cinema' }).check()
  await button(page, 'Connect & sync').click()
  await expect(page.getByText('Connected to Cinema')).toBeVisible()
  await expect(page.getByText('7 watched', { exact: true })).toBeVisible()
  await expect(page.getByText(/^Retry from /)).toBeVisible()
  await button(page, 'Account').click()
  await expect(page.getByText(/^Nuvio · Retry from /)).toBeVisible()
  await expect(page.getByText('No retry pending')).toHaveCount(0)
  await button(page, 'Ratings').click()
  await button(page, 'Nuvio').click()
  await fits(page)
  const persisted = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))
  expect([email, password, access, refresh].some((s) => persisted.includes(s))).toBe(false)
  await button(page, 'Reconnect Nuvio').click()
  await button(page, 'Back to Nuvio status').click()
  await button(page, 'Reconnect Nuvio').click()
  await login()
  await page.getByRole('radio', { name: 'Cinema' }).check()
  await fits(page)
  await button(page, 'Reconnect & sync').click()
  await expect(page.getByText('Connected to Cinema')).toBeVisible()
  await expect(page.getByText('7 watched', { exact: true })).toBeVisible()
  await expect(button(page, 'Reconnect Nuvio')).toHaveCount(0)
  expect(reconnected).toBe(true)
  page.once('dialog', (dialog) => dialog.accept())
  await button(page, 'Disconnect Nuvio').click()
  await expect(button(page, 'Sign in to Nuvio')).toBeVisible()
  expect(linked).toBe(false)
  expect(leaked).toBe(false)
  await remove(page)
})

test('phone-sized Stremio sync keeps the PIN in Stremio and the Nuvio session separate', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await start(page)
  await button(page, 'Stremio').click()
  await expect(page.getByRole('heading', { name: 'Stremio sync unavailable' })).toBeVisible()

  const email = 'person@example.invalid'
  const password = 'synthetic-stremio-password'
  const pin = '0318'
  const primary = 'example-authorization'
  const chosen = 'example-profile-session'
  let linked = false
  let selected = false
  await page.route('https://api.strem.io/**', async (route) => {
    const req = route.request()
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'content-type',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    }
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
    if (req.url().endsWith('/login')) {
      expect(req.postDataJSON()).toMatchObject({ email, password })
      const userProfiles = { owner: { name: 'Main' }, second: { name: 'Movies', hasPin: true } }
      return route.fulfill({
        headers,
        json: { result: { authKey: primary, user: { _id: 'owner', premiumPrefs: { userProfiles } } } },
      })
    }
    expect(req.url()).toContain('/authenticateProfile')
    expect(req.postDataJSON()).toMatchObject({ authKey: primary, profileId: 'second', pin })
    selected = true
    return route.fulfill({
      headers,
      json: { result: { authKey: chosen, user: { _id: 'second', parent_id: 'owner' } } },
    })
  })
  await page.route('**/api/status', async (route) => {
    const response = await route.fetch()
    const status = await response.json()
    status.nuvio = { ...status.nuvio, enabled: true, name: 'Cinema', watched: 7, lastSync: Date.now() }
    status.stremio = {
      ...status.stremio,
      enabled: true,
      name: linked ? 'Movies' : null,
      watched: linked ? 4 : 0,
      lastSync: linked ? Date.now() : null,
    }
    await route.fulfill({ response, json: status })
  })
  await page.route('**/api/stremio/connect', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ authKey: chosen, profileId: 'second' })
    linked = true
    await route.fulfill({ json: { ok: true } })
  })
  await page.route('**/api/stremio/disconnect', async (route) => {
    linked = false
    await route.fulfill({ json: { ok: true } })
  })
  await page.reload()
  await button(page, 'Stremio').click()
  await page.getByLabel('Stremio email').fill(email)
  await page.getByLabel('Stremio password').fill(password)
  await button(page, 'Sign in to Stremio').click()
  await page.getByRole('radio', { name: 'Main' }).check()
  await expect(page.getByLabel('Stremio profile PIN')).toHaveCount(0)
  await page.getByRole('radio', { name: /Movies/ }).check()
  await page.getByLabel('Stremio profile PIN').fill(pin)
  expect(selected).toBe(false)
  expect(linked).toBe(false)
  await button(page, 'Connect & sync').click()
  await expect(page.getByText('Connected to Movies')).toBeVisible()
  await expect(page.getByText('4 watched on Stremio')).toBeVisible()
  await expect(page.getByText('7 watched on Nuvio')).toBeVisible()
  await fits(page)
  const persisted = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))
  expect([email, password, primary, chosen].some((s) => persisted.includes(s))).toBe(false)
  page.once('dialog', (dialog) => dialog.accept())
  await button(page, 'Disconnect Stremio').click()
  await expect(button(page, 'Sign in to Stremio')).toBeVisible()
  await button(page, 'Nuvio').click()
  await expect(page.getByText('Connected to Cinema')).toBeVisible()
  expect(selected).toBe(true)
  expect(linked).toBe(false)
  await remove(page)
})

test('phone-sized library handles manual marks, sorting, filters and rapid movie ratings', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await start(page)
  const rows = [header, '7,First,2,2025-01-02,Movie,tt0000001', '7,Second,9,2025-01-01,Movie,tt0000002']
  await page.locator('input[type=file]').setInputFiles({
    name: 'ratings.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(rows.join('\n')),
  })
  await button(page, 'Import 2 ratings').click()
  const records = page.locator('.record')
  const ids = (id: string) => page.getByLabel(`Score for ${id}`)
  await expect(records).toHaveCount(2)
  await expect(records.first()).toContainText('tt0000001')
  await expect(records.getByText('Watched', { exact: true })).toHaveCount(2)
  await expect(records.getByRole('checkbox')).toHaveCount(0)
  const order = page.getByLabel('Sort library')
  await order.selectOption('high')
  await expect(records.first()).toContainText('tt0000002')
  await order.selectOption('low')
  await expect(records.first()).toContainText('tt0000001')
  const filter = page.locator('.library-tools').getByLabel('Show')
  await filter.selectOption('unrated')
  await expect(page.getByText('No titles match this filter.')).toBeVisible()
  await button(page, 'Manual').click()
  await page.getByLabel('IMDb movie ID').fill('tt0000003')
  await button(page, 'Mark watched').click()
  await expect(ids('tt0000003')).toBeVisible()
  await expect(records.getByRole('checkbox')).toBeChecked()
  await ids('tt0000003').selectOption('5')
  await expect(page.getByText('No titles match this filter.')).toBeVisible()
  await button(page, 'Show all titles').click()
  await expect(records).toHaveCount(3)
  await fits(page)
  await button(page, 'Remove manual mark').click()
  await expect(button(page, 'Remove manual mark')).toHaveCount(0)
  await expect(records.getByText('Watched', { exact: true })).toHaveCount(3)
  await button(page, 'Undo rating').click()
  await expect(records).toHaveCount(2)
  // Keep using this profile so the full suite fits the fixture's sign-in limit.
  await test.step('Advance during a slow save and recover a failed score', () => rapidRatings(page))
  await remove(page)
})

test('phone-sized landing switch grid, alert button sizing, cookie recovery flow, and form/library edge cases', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))

  // Desktop: .sample-switch renders 3 columns
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/configure')
  const desktopCols = await page
    .locator('.sample-switch')
    .evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)
  expect(desktopCols).toBe(3)

  // Mobile: .sample-switch collapses to 1 column & blocked-cookie alert close button keeps 40px target
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  const mobileCols = await page
    .locator('.sample-switch')
    .evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)
  expect(mobileCols).toBe(1)

  await page.route('**/api/status', (route) => route.fulfill({ status: 401, json: { error: 'Sign in.' } }))
  await page.route('**/api/recover', (route) => route.fulfill({ status: 200, json: { ok: true } }))
  await button(page, 'Recover profile').click()
  await page.getByLabel('Recovery key').fill('a'.repeat(43))
  await button(page, 'Sign in').click()
  await expect(page.getByRole('heading', { name: 'Recover your profile' })).toBeVisible()
  const closeBox = await page.getByLabel('Dismiss error').boundingBox()
  expect(closeBox?.width ?? 0).toBeGreaterThanOrEqual(38)
  await page.unroute('**/api/status')
  await page.unroute('**/api/recover')

  // Real session checks: IMDb whitespace Enter, Manual padded 10-digit ID, Uploader false busy progress, Library Retry
  await start(page)

  // Manual: pasting space-padded 10-digit ID keeps all 10 digits
  await button(page, 'Manual').click()
  const manualInput = page.getByLabel('IMDb movie ID')
  await manualInput.fill(' tt1234567890')
  await expect(manualInput).toHaveValue('tt1234567890')
  await button(page, 'Mark watched').click()
  await expect(page.getByLabel('Score for tt1234567890')).toBeVisible()

  // IMDb profile: whitespace Enter submit does not wipe reference or throw runtime TypeError
  await button(page, 'IMDb profile').click()
  const imdbInput = page.getByLabel('Profile ID or URL')
  await imdbInput.fill('   ')
  await imdbInput.press('Enter')
  await expect(page.getByRole('button', { name: 'Save reference' })).toBeDisabled()

  // Uploader: unrelated Refresh while CSV is staged does not show Upload progress bar
  await button(page, 'IMDb CSV').click()
  await page.locator('input[type=file]').setInputFiles({
    name: 'stage.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(`${header}\n5,Film,8,2025-01-01,Movie,tt0000010`),
  })
  await expect(button(page, 'Import 1 rating')).toBeVisible()
  let slowRefresh!: () => void
  await page.route('**/api/refresh', async (route) => {
    await new Promise<void>((resolve) => {
      slowRefresh = resolve
    })
    await route.continue()
  })
  const refreshed = page.waitForResponse('**/api/refresh')
  await button(page, 'Refresh').click()
  await expect(button(page, 'Refresh')).toBeDisabled()
  await expect(page.getByText(/Uploaded 0 of/)).toHaveCount(0)
  slowRefresh()
  await refreshed
  await page.unroute('**/api/refresh')
  await button(page, 'Choose another file').click()

  // Library transient error preserves recovery via Try again button
  let failLib = true
  await page.route('**/api/library*', (route) => {
    if (failLib) return route.fulfill({ status: 503, json: { error: 'Temporary library error.' } })
    return route.continue()
  })
  await page.getByLabel('Sort library').selectOption('high')
  await expect(page.getByText('Temporary library error.')).toBeVisible()
  failLib = false
  await button(page, 'Try again').click()
  await expect(page.locator('.record').first()).toBeVisible()
  await page.unroute('**/api/library*')

  expect(errors).toEqual([])
  await remove(page)
})

test('popular movies quick rating, upload non-overlap, poster search, and recommendation controls', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await start(page)

  const scoreOrigins: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname !== '/api/edit' || request.method() !== 'POST') return
    const body = request.postDataJSON()
    if (typeof body.score === 'number') scoreOrigins.push(body.origin)
  })

  // Right side displays Popular Movies instead of "How to export", with zero horizontal/layout overlap.
  const popularBox = page.getByRole('region', { name: 'Rate popular movies' })
  await expect(popularBox).toBeVisible()
  await expect(page.getByRole('heading', { name: 'How to export', exact: true })).toHaveCount(0)
  await expect(page.getByText('How to export from IMDb')).toBeVisible()
  const card = popularBox.locator('.popular-card')
  const title = card.locator('strong')
  const previews = popularBox.locator('.popular-next button')
  await expect(card).toHaveCount(1)
  await expect(previews).toHaveCount(5)
  await expect(card.locator('img')).toHaveJSProperty('complete', true)
  await fits(page)

  // Verify the left upload panel and right popular movies panel sit side by side without overlapping.
  const leftBox = await page.locator('.ratings-split > .panel').boundingBox()
  const rightBox = await popularBox.boundingBox()
  expect(leftBox).not.toBeNull()
  expect(rightBox).not.toBeNull()
  expect((leftBox?.x ?? 0) + (leftBox?.width ?? 0)).toBeLessThanOrEqual((rightBox?.x ?? 0) + 1)

  // Popular Movies stays visible when switching across tabs (Nuvio, Manual, back to IMDb CSV).
  await button(page, 'Nuvio').click()
  await expect(popularBox).toBeVisible()
  await button(page, 'Manual').click()
  await expect(popularBox).toBeVisible()
  await button(page, 'IMDb CSV').click()
  await expect(popularBox).toBeVisible()

  // Choose a film out of order without rating it, then check automatic advancement.
  const previewTitle = async (index: number) => {
    const label = await previews.nth(index).getAttribute('aria-label')
    expect(label).toMatch(/^Show .+/)
    return label?.slice('Show '.length) ?? ''
  }
  const firstTitle = await previewTitle(2)
  await previews.nth(2).click()
  await expect(title).toHaveText(firstTitle)
  await expect(page.locator('.record')).toHaveCount(0)
  const secondTitle = await previewTitle(0)
  await button(page, `Rate ${firstTitle} 9 out of 10`).click()
  await expect(title).toHaveText(secondTitle)
  await expect(popularBox.getByText(`Rated ${firstTitle} 9/10.`)).toBeVisible()
  await expect(popularBox.getByText('1 rated', { exact: true })).toBeVisible()
  await expect(page.locator('.record').first()).toContainText(firstTitle)

  // Skipping advances the queue without adding another library entry.
  await button(page, `Skip ${secondTitle}`).click()
  await expect(title).not.toHaveText(secondTitle)
  await expect(previews).toHaveCount(5)
  await expect(page.locator('.record')).toHaveCount(1)

  // Upload a conflicting rating and scores for the skipped and featured films.
  const ratedRecordText = await page.locator('.record').first().innerText()
  const ratedImdbId = ratedRecordText.match(/tt\d{7,10}/)?.[0]
  expect(ratedImdbId).toBeTruthy()
  const visibleTitle = await title.innerText()
  const fixtureId = (name: string) => {
    const number = Number(name.match(/·\s*(\d+)$/)?.[1] ?? '0')
    expect(number).toBeGreaterThan(0)
    return `tt${String(number).padStart(7, '0')}`
  }
  const visibleImdbId = fixtureId(visibleTitle)

  await page.locator('input[type=file]').setInputFiles({
    name: 'overlap-check.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      [
        header,
        `5.0,"${firstTitle}",2,2025-06-01,Movie,${ratedImdbId}`,
        `5.5,"${secondTitle}",6,2025-06-01,Movie,${fixtureId(secondTitle)}`,
        `6.0,"${visibleTitle}",7,2025-06-01,Movie,${visibleImdbId}`,
      ].join('\n'),
    ),
  })
  await expect(page.getByText('1 kept', { exact: true })).toBeVisible()
  await expect(page.getByText(/1 existing ReelFern rating kept unchanged/)).toBeVisible()
  await button(page, 'Import 3 ratings').click()
  await expect(page.getByRole('heading', { name: 'Import complete' })).toBeVisible()
  await expect(page.getByText('1 kept', { exact: true })).toBeVisible()

  // Our 9/10 rating stayed 9/10 (not overwritten by CSV's 2/10) and the uploaded popular movie left the box.
  await expect(page.getByLabel(`Score for ${ratedImdbId}`)).toHaveValue('9')
  await expect(page.getByLabel(`Score for ${visibleImdbId}`)).toHaveValue('7')
  await expect(title).not.toHaveText(visibleTitle)
  await expect(button(page, `Show ${visibleTitle}`)).toHaveCount(0)
  await expect(popularBox.getByRole('button', { name: /Show skipped/ })).toHaveCount(0)
  await expect(previews).toHaveCount(5)

  // Switch to phone viewport and verify layout, poster-based Manual search, and My rows quick actions.
  await page.setViewportSize({ width: 390, height: 844 })
  await fits(page)

  // Search by movie name with posters in Manual and rate a result.
  await button(page, 'Manual').click()
  const searchBox = page.getByLabel('Search movies')
  await searchBox.fill('Copper Tides')
  const firstResult = page.getByRole('option').first()
  await expect(firstResult).toBeVisible()
  await expect(firstResult.locator('img')).toHaveJSProperty('complete', true)
  const chosenTitle = (await firstResult.locator('strong').innerText()).split('\n')[0].trim()
  await firstResult.click()
  await expect(page.locator('.selected-movie')).toBeVisible()
  await expect(page.locator('.selected-movie img')).toHaveJSProperty('complete', true)
  await fits(page)

  // Clear selection restores search and IMDb ID input, then re-select and save a rating.
  await button(page, 'Clear selected movie').click()
  await expect(page.getByLabel('IMDb movie ID')).toBeVisible()
  await expect(page.getByRole('option').first()).toBeVisible()
  await page.getByRole('option').first().click()
  await page.getByLabel('Your score').selectOption('8')
  await button(page, 'Save rating').click()
  await expect(page.getByText(/Rated The Copper Tides/)).toBeVisible()
  await expect(page.locator('.library')).toContainText(chosenTitle.split(' ')[0])

  // Wait for initial discovery/personalized rows to load, then exercise Already watched and Rate beside Hide movie.
  await button(page, 'My rows').click()
  const firstCard = page.getByRole('article').first()
  await expect(firstCard).toBeVisible({ timeout: 25000 })
  await expect(firstCard.getByRole('button', { name: 'Already watched', exact: true })).toBeVisible()
  await expect(firstCard.getByRole('button', { name: 'Rate', exact: true })).toBeVisible()
  await expect(firstCard.getByRole('button', { name: 'Hide movie', exact: true })).toBeVisible()
  await fits(page)

  // Mark the first recommendation as Already watched.
  const watchedTitle = (await firstCard.locator('h3').innerText()).replace(/\s+\d{4}$/, '').trim()
  await firstCard.getByRole('button', { name: 'Already watched', exact: true }).click()
  await expect(page.getByText(/Marked watched/)).toBeVisible()
  await expect(page.getByRole('article').first().locator('h3')).not.toContainText(watchedTitle)

  // Open the inline 1-10 rating picker on the next recommendation and rate it 9/10.
  const ratedCard = page.getByRole('article').first()
  const ratedTitle = (await ratedCard.locator('h3').innerText()).replace(/\s+\d{4}$/, '').trim()
  await ratedCard.getByRole('button', { name: 'Rate', exact: true }).click()
  await fits(page)
  await ratedCard.getByRole('button', { name: `Rate ${ratedTitle} 9 out of 10`, exact: true }).click()
  await expect(page.getByText(`Rated ${ratedTitle} 9/10.`)).toBeVisible()
  await expect(page.getByRole('article').first().locator('h3')).not.toContainText(ratedTitle)

  // Confirm both the watched pick and rated pick landed in the Library.
  await button(page, 'Ratings').click()
  const filter = page.locator('.library-tools').getByLabel('Show')
  await filter.selectOption('unrated')
  await expect(page.locator('.record').first()).toContainText(watchedTitle)
  await filter.selectOption('rated')
  await expect(page.locator('.library')).toContainText(ratedTitle)

  await page.getByLabel(`Score for ${ratedImdbId}`).selectOption('7')
  await expect(page.getByText('Library updated.', { exact: true })).toBeVisible()
  expect(scoreOrigins).toEqual(['popular', 'manual', 'rows', 'library'])
  await remove(page)
})

async function rapidRatings(page: Page) {
  await page.reload()
  const records = page.locator('.record')
  await expect(records).toHaveCount(2)
  const popular = page.getByRole('region', { name: 'Rate popular movies' })
  const title = popular.locator('.popular-card strong')
  const scores = popular.getByRole('button', { name: /^Rate .+ out of 10$/ })
  await expect(scores).toHaveCount(10)
  await popular.scrollIntoViewIfNeeded()
  await fits(page)
  const positions = () =>
    scores.evaluateAll((buttons) =>
      buttons.map((el) => {
        const { x, y, width, height } = el.getBoundingClientRect()
        return { x, y, width, height }
      }),
    )
  const initial = await positions()
  for (const target of initial) {
    expect(target.width).toBeGreaterThanOrEqual(44)
    expect(target.height).toBeGreaterThanOrEqual(44)
  }

  // Hold the first POST until the user has rated twice and skipped a third film.
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(
    '**/api/edit',
    async (route) => {
      await gate
      await route.continue()
    },
    { times: 1 },
  )
  const first = await title.innerText()
  const request = page.waitForRequest('**/api/edit')
  await button(page, `Rate ${first} 9 out of 10`).click()
  expect((await request).postDataJSON()).toMatchObject({ origin: 'popular', score: 9 })
  await expect(title).not.toHaveText(first)
  const second = await title.innerText()
  expect(await positions()).toEqual(initial)
  await button(page, `Rate ${second} 8 out of 10`).click()
  await expect(title).not.toHaveText(second)
  const skipped = await title.innerText()
  await button(page, `Skip ${skipped}`).click()
  await expect(title).not.toHaveText(skipped)
  expect(await positions()).toEqual(initial)
  release()
  await expect(popular.getByText('2 rated', { exact: true })).toBeVisible()
  await expect(records).toHaveCount(4)
  // Returning to the tab rechecks the library without losing the skipped order.
  const refreshed = page.waitForResponse('**/api/popular?*')
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await refreshed
  await button(page, 'Show skipped (1)').click()
  await expect(title).toHaveText(skipped)
  await button(page, `Skip ${skipped}`).click()
  await expect(title).not.toHaveText(skipped)

  // A failed POST must not count as saved. Retry writes the original movie and score.
  await page.route(
    '**/api/edit',
    (route) => route.fulfill({ status: 503, json: { error: 'Temporary save error.' } }),
    { times: 1 },
  )
  const failed = await title.innerText()
  await scores.first().press('5')
  const retry = popular.getByRole('button', { name: 'Retry' })
  await expect(retry).toBeVisible()
  await expect(popular.getByText('2 rated', { exact: true })).toBeVisible()
  await expect(records).toHaveCount(4)
  await retry.click()
  await expect(retry).toHaveCount(0)
  await expect(popular.getByText('3 rated', { exact: true })).toBeVisible()
  await expect(records).toHaveCount(5)
  await page.reload()
  await expect(records).toHaveCount(5)
  const score = (name: string) =>
    records.filter({ has: page.getByText(name, { exact: true }) }).getByRole('combobox')
  await expect(score(first)).toHaveValue('9')
  await expect(score(second)).toHaveValue('8')
  await expect(score(failed)).toHaveValue('5')
  await expect(records.getByText(skipped, { exact: true })).toHaveCount(0)
}

test('phone-sized Letterboxd ZIP keeps reviews local, resumes matching and saves only selected data', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 780 })
  // Give this local fixture its own test client. Otherwise the suite can
  // exhaust a single client's 12 sign-ins before the last test starts.
  await page.route('**/api/create', (route) =>
    route.continue({ headers: { ...route.request().headers(), 'CF-Connecting-IP': '192.0.2.17' } }),
  )
  await start(page)
  await button(page, 'Letterboxd').click()
  const tab = page.locator('.lb-import')
  const file = tab.getByLabel('Choose Letterboxd ZIP')
  await file.setInputFiles({
    name: 'corrupt.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from('not an export'),
  })
  await expect(tab.getByRole('alert')).toContainText('ZIP')
  const { ZipWriter, Uint8ArrayWriter, TextReader } = await import('@zip.js/zip.js/lib/zip-core-native.js')
  const zip = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false })
  const fields = 'Date,Name,Year,Letterboxd URI'
  const film = '2025-03-03,Valley of Glass · 1,1990,https://boxd.it/A'
  await zip.add('ratings.csv', new TextReader(`${fields},Rating\n${film},4.5`))
  await zip.add(
    'watched.csv',
    new TextReader(`${fields}\n${film}\n2025-03-04,Correct manually,2004,https://boxd.it/B`),
  )
  await zip.add(
    'diary.csv',
    new TextReader(`${fields},Rating,Rewatch,Tags,Watched Date\n${film},4,Yes,private-tag,2025-03-01`),
  )
  await zip.add('reviews.csv', new TextReader('private-review'))
  await zip.add(
    'watchlist.csv',
    new TextReader(`${fields}\n2025-03-04,A Moon in Transit · 2,1997,https://boxd.it/C`),
  )
  await zip.add(
    'lists/favorites.csv',
    new TextReader('Position,Name,Year,URL\n1,private-title,2001,https://boxd.it/Q'),
  )
  const requests: string[] = []
  page.on('request', (req) => {
    if (req.method() === 'POST') requests.push(req.postData() ?? '')
  })
  let calls = 0
  await page.route('**/api/letterboxd/match', (route) => (++calls === 1 ? route.abort() : route.continue()))
  await file.setInputFiles({
    name: 'letterboxd-test.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(await zip.close()),
  })
  await expect(tab.getByText('Choose what to import')).toBeVisible()
  await expect(tab.getByLabel(/Watchlist/)).not.toBeChecked()
  await tab.getByLabel(/Watchlist/).check()
  expect(calls).toBe(0)
  await button(page, 'Match movies').click()
  await button(page, 'Resume matching').click()
  await expect(tab.getByText('2 matched · 1 unmatched')).toBeVisible()
  expect(requests.join('')).not.toMatch(/score|watchedDate|2025-03|private-|boxd\.it/)
  await fits(page)
  await button(page, 'Find match').click()
  await tab.getByLabel('Search by movie title or IMDb ID').fill('tt0000003')
  await tab.getByRole('button', { name: 'Search', exact: true }).click()
  await tab.getByRole('button', { name: /The Copper Tides/ }).click()
  await expect(tab.getByText('3 matched · 0 unmatched')).toBeVisible()
  await button(page, 'Import to ReelFern').click()
  await expect(tab.getByRole('heading', { name: 'Letterboxd import complete' })).toBeVisible()
  await page.locator('.library-tools').getByLabel('Show').selectOption('letterboxd')
  await expect(page.locator('.library .record')).toHaveCount(2)
  await expect(
    page.locator('.library .record').filter({ hasText: 'Valley of Glass' }).locator('select'),
  ).toHaveValue('9')
  const data = await (await page.request.get('/api/export')).json()
  expect(data.history).toHaveLength(2)
  expect(data.history[0].watched_at).toBe(Date.parse('2025-03-01'))
  expect(data.letterboxdLists).toEqual([{ name: 'Watchlist', watchlist: true, ids: ['tt0000002'] }])
  expect(requests.join('')).not.toMatch(/private-|boxd\.it/)
  await fits(page)
  await remove(page)
})
