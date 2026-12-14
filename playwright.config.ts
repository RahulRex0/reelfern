import { defineConfig } from '@playwright/test'
const state = `.wrangler/browser-${process.pid}`
export default defineConfig({
  testDir: './e2e',
  workers: 1,
  timeout: 60000,
  use: { baseURL: 'http://localhost:8790' },
  webServer: {
    command: [
      'vite build',
      `wrangler d1 migrations apply reelfern --local --persist-to ${state}`,
      `wrangler dev --test-scheduled --port 8790 --persist-to ${state} --var FIXTURES:local --log-level warn`,
    ].join(' && '),
    url: 'http://localhost:8790/configure',
    timeout: 90000,
    reuseExistingServer: false,
  },
})
