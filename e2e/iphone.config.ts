import { fileURLToPath } from 'node:url'
import { defineConfig, devices } from '@playwright/test'

// WebKit rejects Secure cookies over ordinary HTTP, including on localhost.
// Wrangler generates an ephemeral local certificate. Only tests trust it.
const baseURL = 'https://localhost:8793'
// Keep auth counters independent of prior test runs and local development.
const fixture = `.wrangler/iphone-fixture-${process.pid}`
export default defineConfig({
  testDir: '.',
  outputDir: '../.wrangler/iphone-results',
  testMatch: ['setup.spec.ts', 'install.spec.ts', 'rows.spec.ts', 'trakt.spec.ts'],
  grep: /phone-sized|blocked sign-in cookie/,
  workers: 1,
  timeout: 60_000,
  use: {
    ...devices['iPhone 14'],
    browserName: 'webkit',
    baseURL,
    ignoreHTTPSErrors: true,
  },
  webServer: {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    command: [
      'vite build --outDir .wrangler/iphone-dist',
      `wrangler d1 migrations apply reelfern --local --persist-to ${fixture}`,
      `wrangler dev --assets .wrangler/iphone-dist --local-protocol https --port 8793 --persist-to ${fixture} --var FIXTURES:local --log-level warn`,
    ].join(' && '),
    url: `${baseURL}/configure`,
    timeout: 90_000,
    ignoreHTTPSErrors: true,
    reuseExistingServer: false,
  },
})
