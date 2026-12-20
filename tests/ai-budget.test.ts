import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { day, sql } from '../src/server/common'
import {
  AI_DAILY_NEURONS,
  aiEnabled,
  EMBED_DIMENSIONS,
  EMBED_MODEL,
  EXPLAIN_MODEL,
  embed,
  explain,
  recordCache,
} from '../src/providers/ai'

const now = Date.UTC(2026, 11, 14, 10)
const utc = Math.floor(now / day)
const cap = AI_DAILY_NEURONS * 1e6
const schema = { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] }
const vector = [3, 4, ...Array(EMBED_DIMENSIONS - 2).fill(0)]
const response = { shape: [1, EMBED_DIMENSIONS], data: [vector] }
const meter = async (d = utc) =>
  (await sql(env, 'SELECT * FROM ai_usage WHERE utc_day=?', d).first<Record<string, number>>()) ?? {}
function service(run: (model: string, body: Record<string, unknown>) => Promise<unknown>): Env {
  return { ...env, FIXTURES: undefined, AI: { run } as unknown as Ai }
}
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
})
afterEach(() => {
  vi.restoreAllMocks()
})

it('never calls a model without an explicit binding or in fixture mode', async () => {
  const run = vi.fn(async () => response)
  const unavailable = { ...env, AI: undefined, FIXTURES: undefined }
  const local = { ...service(run), FIXTURES: 'local' }
  for (const e of [unavailable, local]) {
    expect(aiEnabled(e)).toBe(false)
    expect(await embed(e, ['film'])).toBeNull()
    expect(await explain(e, 'text', schema, 200)).toBeNull()
  }
  expect(run).not.toHaveBeenCalled()
  expect(await meter()).toEqual({})
})

it('sends the supported schemas, unit normalizes batches and reconciles input and output independently', async () => {
  const answer = { reason: 'synthetic' }
  const run = vi.fn(async (model: string, body: Record<string, unknown>) => {
    if (model === EMBED_MODEL) {
      expect(model).toBe('@cf/qwen/qwen3-embedding-0.6b')
      expect(body).toEqual({ text: ['a', 'b'] })
      return {
        shape: [2, 1024],
        data: [vector, [-4, 3, ...Array(1022).fill(0)]],
        usage: { prompt_tokens: 32, total_tokens: 32 },
      }
    }
    expect(model).toBe(EXPLAIN_MODEL)
    expect(body).toMatchObject({
      prompt: 'evidence',
      max_tokens: 100,
      response_format: { type: 'json_schema', json_schema: schema },
    })
    return {
      response: JSON.stringify(answer),
      usage: { prompt_tokens: 44, completion_tokens: 25, total_tokens: 69 },
    }
  })
  const e = service(run)
  const vectors = await embed(e, ['a', 'b'])
  expect(vectors?.map((v) => v.slice(0, 2))).toEqual([
    [0.6, 0.8],
    [-0.8, 0.6],
  ])
  expect(await explain(e, 'evidence', schema, 100)).toEqual(answer)
  expect(await meter()).toMatchObject({
    estimated_input: 0,
    estimated_output: 0,
    reported_input: 76,
    reported_output: 25,
    reconciled: 2,
    charged_micro: 32 * 1075 + 44 * 1542 + 25 * 10158,
    embed_requests: 1,
    explain_requests: 1,
  })
  expect(run).toHaveBeenCalledTimes(2)
})

it('keeps the full Qwen reservation when usage is missing or inconsistent', async () => {
  const text = ['ഒരു സിനിമ', 'Second film']
  const estimate = new TextEncoder().encode(JSON.stringify({ text })).length + 128 * text.length
  const data = [vector, vector]
  const e = service(async () => ({ data }))
  expect(await embed(e, text)).toHaveLength(2)
  const inconsistent = service(async () => ({ data, usage: { prompt_tokens: 1, completion_tokens: 3 } }))
  expect(await embed(inconsistent, text)).toHaveLength(2)
  expect(await meter()).toMatchObject({
    estimated_input: 2 * estimate,
    charged_micro: 2 * estimate * 1075,
    reconciled: 0,
    embed_requests: 2,
    embed_fallbacks: 0,
  })
})

it('shares one atomic reservation ceiling between concurrent jobs and both models until UTC midnight', async () => {
  const input = ['a']
  const reserve = 1075 * (JSON.stringify({ text: input }).length + 128)
  await sql(env, 'INSERT INTO ai_usage(utc_day,charged_micro) VALUES(?,?)', utc, cap - reserve).run()
  const run = vi.fn(async () => response)
  const workers = Array.from({ length: 8 }, () => service(run))
  const result = await Promise.all(workers.flatMap((e) => [embed(e, input), explain(e, 'film', schema, 100)]))
  expect(result.filter(Boolean)).toHaveLength(1)
  expect(run).toHaveBeenCalledTimes(1)
  expect(await meter()).toMatchObject({
    charged_micro: cap,
    embed_requests: 1,
    explain_requests: 0,
    embed_fallbacks: 7,
    explain_fallbacks: 8,
  })
  vi.mocked(Date.now).mockReturnValue((utc + 1) * day)
  expect(await embed(workers[0], input)).toHaveLength(1)
  expect((await meter(utc + 1)).charged_micro).toBe(reserve)
  expect((await meter()).charged_micro).toBe(cap)
})

it('keeps reservations on an outage and backs off the affected model without sharing error details', async () => {
  const run = vi.fn(async (model: string) => {
    if (model === EXPLAIN_MODEL) throw Error('private request and response')
    return response
  })
  const e = service(run)
  expect(await explain(e, 'private input', schema, 150)).toBeNull()
  const saved = await meter()
  expect(saved.estimated_output).toBe(150)
  expect(saved.charged_micro).toBeGreaterThan(150 * 10158)
  expect(JSON.stringify(saved)).not.toContain('private')
  expect(await explain(e, 'private input', schema, 150)).toBeNull()
  expect(run).toHaveBeenCalledTimes(1)
  expect(await embed(e, ['a'])).toHaveLength(1)
  vi.mocked(Date.now).mockReturnValue(now + 60001)
  expect(await explain(e, 'private input', schema, 150)).toBeNull()
  expect(run).toHaveBeenCalledTimes(3)
  expect((await meter()).estimated_output).toBe(300)
})

it('rejects the full embedding batch on errors, legacy rows, inconsistent shapes or invalid values', async () => {
  const bad = [
    { error: 'unavailable', data: [vector, vector] },
    { data: [vector] },
    { data: [{ index: 0, embedding: vector }, { index: 1, embedding: vector }] },
    { shape: [1, 1024], data: [vector, vector] },
    { shape: [2, 128], data: [vector, vector] },
    { shape: [2, 1024], data: [vector, vector.slice(0, 128)] },
    { data: [vector, vector.map(() => 0)] },
    { data: [vector, vector.map(() => Number.NaN)] },
  ]
  for (const batch of bad) {
    expect(await embed(service(async () => batch), ['a', 'b'])).toBeNull()
  }
  expect((await meter()).embed_fallbacks).toBe(bad.length)
})

it('rejects non-JSON generations and invalid usage refunds', async () => {
  const bad = [
    { response: '<html>' },
    { response: [] },
    { response: 'null' },
    { response: { reason: 'ok' }, usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 999 } },
    { response: '```json\n{"reason":"fenced"}\n```', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    { choices: [{ message: { content: '{"reason":"openai"}' } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    { choices: [{ text: '{"reason":"completion"}' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
  ]
  const e = service(async () => bad.shift())
  for (let i = 0; i < 3; i++) expect(await explain(e, 'a', schema, 15)).toBeNull()
  expect(await explain(e, 'a', schema, 15)).toEqual({ reason: 'ok' })
  expect(await explain(e, 'a', schema, 15)).toEqual({ reason: 'fenced' })
  expect(await explain(e, 'a', schema, 15)).toEqual({ reason: 'openai' })
  expect(await explain(e, 'a', schema, 15)).toEqual({ reason: 'completion' })
  expect(await meter()).toMatchObject({
    embed_fallbacks: 0,
    explain_fallbacks: 3,
    estimated_output: 60,
    reconciled: 3,
  })
})

it('refuses overlarge payloads and ignores an unavailable ledger, even with a working AI binding', async () => {
  const run = vi.fn(async () => response)
  const e = service(run)
  expect(await embed(e, Array(33).fill('title'))).toBeNull()
  expect(await embed(e, ['🎞'.repeat(1025)])).toBeNull()
  expect(await explain(e, 'text', schema, 2049)).toBeNull()
  expect(await explain(e, 'x'.repeat(16384), schema, 200)).toBeNull()
  vi.mocked(Date.now).mockReturnValue((utc + 1) * day - 5000)
  expect(await embed(e, ['a'])).toBeNull()
  vi.mocked(Date.now).mockReturnValue(now)
  const failed = {
    ...e,
    DB: {
      prepare() {
        throw Error('no quota')
      },
    } as unknown as D1Database,
  }
  expect(await embed(failed, ['test'])).toBeNull()
  expect(run).not.toHaveBeenCalled()
})

it('records aggregate cache counters independently without consuming inference credits', async () => {
  const run = vi.fn(async () => response)
  const e = service(run)
  await recordCache(e, 'embed', 8, 4)
  await recordCache(e, 'embed', 3, 1)
  await recordCache(e, 'explain', 7, 2)
  expect(await meter()).toMatchObject({
    embed_hits: 11,
    embed_misses: 5,
    explain_hits: 7,
    explain_misses: 2,
    charged_micro: 0,
  })
  expect(run).not.toHaveBeenCalled()
})
