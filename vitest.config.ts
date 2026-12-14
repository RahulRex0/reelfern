import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'
export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations')
  return {
    plugins: [
      cloudflareTest({
        main: './src/worker.ts',
        config: false,
        miniflare: {
          compatibilityDate: '2026-12-01',
          d1Databases: ['DB'],
          workflows: { REFRESH_WORKFLOW: { name: 'reelfern-refresh', className: 'RefreshWorkflow' } },
          bindings: { TEST_MIGRATIONS: migrations, FIXTURES: 'local' },
        },
      }),
    ],
    test: { include: ['tests/**/*.test.ts'], setupFiles: ['./tests/setup.ts'], testTimeout: 30000 },
  }
})
