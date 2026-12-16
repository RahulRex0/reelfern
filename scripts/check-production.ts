// Public GETs only. Do not create profiles or trigger recommendation jobs.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

const origin = 'https://reelfern.me'
async function read(path: string, contentType: string) {
  const response = await fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(15000) })
  assert.equal(response.status, 200, `${path} returned HTTP ${response.status}`)
  assert(response.headers.get('content-type')?.includes(contentType), `Wrong content type for ${path}`)
  return response.text()
}

async function check() {
  const home = await read('/', 'text/html')
  assert(home.includes('<title>ReelFern') && home.includes('/configure'), 'Unexpected homepage')
  const configure = await read('/configure', 'text/html')
  const script = configure.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
  assert(configure.includes('id="root"') && script, 'Missing configuration app')
  assert((await read(script, 'javascript')).length > 0, 'Empty configuration script')
  const manifest = JSON.parse(await read('/manifest.json', 'application/json'))
  assert.equal(manifest.id, 'io.github.rahulrex0.reelfern')
  assert.equal(manifest.behaviorHints?.configurable, true)
  assert.deepEqual(manifest.catalogs, [])
  console.log('ReelFern homepage, configuration app and public manifest passed.')
}

for (let attempt = 1; ; attempt++) {
  try {
    await check()
    break
  } catch (error) {
    if (attempt === 4) throw error
    await delay(5000)
  }
}
