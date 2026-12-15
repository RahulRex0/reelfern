import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { day, sql } from '../src/server/common'
import { recordError, routePhase, sanitizeReason } from '../src/server/errors'
import { advance, continueJob, scheduled } from '../src/server/jobs'
import worker from '../src/worker'

afterEach(() => {
  vi.restoreAllMocks()
})

it('sanitizes private identifiers, URLs, emails and tokens before storing errors', () => {
  const secret = 'a'.repeat(43)
  const out = sanitizeReason(
    `Failed fetching https://api.strem.io/api/get?key=123 for user@example.com /a/${secret}/catalog 123e4567-e89b-12d3-a456-426614174000 tt1234567 token=${secret}`,
  )
  expect(out).not.toContain('user@example.com')
  expect(out).not.toContain(secret)
  expect(out).not.toContain('api.strem.io')
  expect(out).not.toContain('123e4567')
  expect(out).not.toContain('tt1234567')
  expect(out).toContain('[url]')
  expect(out).toContain('[email]')
  expect(out).toContain('/a/[redacted]')
  expect(out).toContain('[id]')
  expect(out).toContain('[title]')
})

it('redacts private tokens in route phase labels', () => {
  const token = 'A'.repeat(43)
  expect(routePhase(new URL(`https://reelfern.me/a/${token}/catalog/movie/for-you.json`))).toBe(
    'addon:catalog',
  )
  expect(routePhase(new URL(`https://reelfern.me/a/${token}/manifest.json`))).toBe('addon:manifest')
  expect(routePhase(new URL('https://reelfern.me/api/stremio/connect'))).toBe('/api/stremio/connect')
})

it('aggregates duplicate error events and prunes records older than 14 days', async () => {
  const now = Date.UTC(2026, 11, 15, 10, 0, 0)
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const bindings = { ...env, FIXTURES: 'local' } as unknown as Env
  await recordError(bindings, 'workflow', 'score', new Error('D1_ERROR: database is locked'))
  await recordError(bindings, 'workflow', 'score', new Error('D1_ERROR: database is locked'))
  const oldDay = Math.floor(now / day) - 20
  await sql(
    env,
    "INSERT INTO error_events VALUES(?, 'http', '/api/status', 'Error', 'old error', 1, ?)",
    oldDay,
    now - 20 * day,
  ).run()

  const before = await sql(env, 'SELECT * FROM error_events ORDER BY utc_day').all<{
    utc_day: number
    code: string
    count: number
  }>()
  expect(before.results).toHaveLength(2)
  expect(before.results[1]).toMatchObject({ code: 'D1_ERROR', count: 2 })

  await scheduled(bindings)
  const after = await sql(env, 'SELECT * FROM error_events').all()
  expect(after.results).toHaveLength(1)
})

it('catches transient failures in advance(), continueJob() and HTTP fetch without unhandled crashes', async () => {
  const now = Date.UTC(2026, 11, 15, 10, 0, 0)
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const brokenDb = {
    prepare() {
      throw new Error('D1_ERROR: transient disconnect')
    },
  }
  const failingWorkflow = {
    async create() {
      throw new Error('Workflow service unavailable')
    },
  }
  // advance() catches D1 init errors and returns false cleanly
  const okAdvance = await advance({ ...env, FIXTURES: 'local', DB: brokenDb } as unknown as Env, {
    job: 'j1',
    owner: 'o1',
  })
  expect(okAdvance).toBe(false)

  // continueJob() logs error_events and rethrows so Workflows retries idempotently
  await sql(
    env,
    "INSERT INTO profiles(id,recovery,preferences,fixture,next_due) VALUES('p1','r1','{}',1,0)",
  ).run()
  await sql(
    env,
    "INSERT INTO jobs(id,profile,revision,phase,owner,lease) VALUES('j1','p1',0,'score','o1',?)",
    now + 60_000,
  ).run()
  await expect(
    continueJob({ ...env, FIXTURES: 'local', REFRESH_WORKFLOW: failingWorkflow } as unknown as Env, {
      job: 'j1',
      owner: 'o1',
    }),
  ).rejects.toThrow(/Workflow service unavailable/)
  const logged = await sql(
    env,
    "SELECT source,phase,reason FROM error_events WHERE phase='continue'",
  ).first<{ source: string; phase: string; reason: string }>()
  expect(logged).toEqual({
    source: 'workflow',
    phase: 'continue',
    reason: 'Workflow service unavailable',
  })

  // HTTP 503 error records without leaking the secret token
  const secret = 'Z'.repeat(43)
  const res = await worker.fetch(
    new Request(`http://localhost/a/${secret}/catalog/movie/for-you.json`),
    { ...env, FIXTURES: 'local', DB: brokenDb } as unknown as Env,
  )
  expect(res.status).toBe(503)
})
