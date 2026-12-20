import { day, fixture, sql } from '../server/common'

declare global {
  interface Env {
    AI?: Ai
  }
}

export const EMBED_MODEL = '@cf/qwen/qwen3-embedding-0.6b'
export const EXPLAIN_MODEL = '@cf/ibm-granite/granite-4.0-h-micro'
export const EMBED_DIMENSIONS = 1024
export const AI_DAILY_NEURONS = 9500
const ceiling = AI_DAILY_NEURONS * 1_000_000
// Cloudflare lists Neurons per million tokens, equivalent to integer
// micro-Neurons per token. Count all prompt tokens at the uncached rate.
const price = {
  embed: { input: 1075, output: 0 },
  explain: { input: 1542, output: 10158 },
}
type Kind = keyof typeof price
type Tokens = { input: number; output: number }
const charge = (kind: Kind, { input, output }: Tokens) =>
  price[kind].input * input + price[kind].output * output
const date = () => Math.floor(Date.now() / day)
const encoder = new TextEncoder()
const bytes = (s: string) => encoder.encode(s).length
const object = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

export function aiEnabled(env: Env) {
  return !fixture(env) && typeof env.AI?.run === 'function'
}

// Only the closed union of internal model names is used for column selection.
// Never block publication for telemetry, including during a migration or D1 outage.
export async function recordCache(env: Env, kind: Kind, hits: number, misses: number) {
  if (!aiEnabled(env) || (!hits && !misses) || !Object.hasOwn(price, kind)) return
  if (![hits, misses].every((x) => Number.isSafeInteger(x) && x >= 0)) return
  try {
    await sql(
      env,
      `INSERT INTO ai_usage(utc_day,${kind}_hits,${kind}_misses) VALUES (?,?,?)
      ON CONFLICT(utc_day) DO UPDATE SET
      ${kind}_hits=${kind}_hits+excluded.${kind}_hits,
      ${kind}_misses=${kind}_misses+excluded.${kind}_misses`,
      date(),
      hits,
      misses,
    ).run()
  } catch {
    /* Metrics are optional. */
  }
}

export async function recordFallback(env: Env, kind: Kind, utc = date(), pause = 0) {
  if (!aiEnabled(env) || !Object.hasOwn(price, kind)) return
  try {
    await sql(
      env,
      `INSERT INTO ai_usage(utc_day,${kind}_fallbacks,${kind}_pause) VALUES (?,1,?)
      ON CONFLICT(utc_day) DO UPDATE SET ${kind}_fallbacks=${kind}_fallbacks+1,
      ${kind}_pause=max(${kind}_pause,excluded.${kind}_pause)`,
      utc,
      pause,
    ).run()
  } catch {
    /* Metrics are optional. */
  }
}

// Authorize every call with one atomic write, before inference. Outstanding
// calls share the same ceiling. An interrupted call keeps its full reservation.
async function reserve(env: Env, kind: Kind, utc: number, estimate: Tokens) {
  const cost = charge(kind, estimate)
  if (cost <= 0 || cost > ceiling) return false
  const row = await sql(
    env,
    `INSERT INTO ai_usage(utc_day,charged_micro,estimated_input,estimated_output,${kind}_requests)
    VALUES(?,?,?,?,1)
    ON CONFLICT(utc_day) DO UPDATE SET
      charged_micro=charged_micro+excluded.charged_micro,
      estimated_input=estimated_input+excluded.estimated_input,
      estimated_output=estimated_output+excluded.estimated_output,
      ${kind}_requests=${kind}_requests+1
    WHERE charged_micro+excluded.charged_micro<=? AND ${kind}_pause<=? RETURNING utc_day`,
    utc,
    cost,
    estimate.input,
    estimate.output,
    ceiling,
    Date.now(),
  ).first<number>('utc_day')
  return row === utc
}

function reported(kind: Kind, raw: unknown): Tokens | null {
  if (!object(raw) || !object(raw.usage)) return null
  const { prompt_tokens: input, completion_tokens: completion, total_tokens: total } = raw.usage
  const output = kind === 'embed' ? 0 : completion
  // Missing or inconsistent telemetry cannot safely release a reservation.
  if (
    typeof input !== 'number' ||
    !Number.isSafeInteger(input) ||
    input < 1 ||
    typeof output !== 'number' ||
    !Number.isSafeInteger(output) ||
    output < 0 ||
    (kind === 'embed' && completion !== undefined && completion !== 0) ||
    (kind === 'explain' && output === 0) ||
    (total !== undefined && total !== input + output)
  )
    return null
  return { input, output }
}

async function reconcile(env: Env, kind: Kind, utc: number, estimate: Tokens, actual: Tokens) {
  const delta = charge(kind, actual) - charge(kind, estimate)
  try {
    // If provider accounting ever exceeds the conservative envelope, bill the
    // full reported amount locally and pause this model for the rest of the day.
    await sql(
      env,
      `UPDATE ai_usage SET charged_micro=charged_micro+?,
      estimated_input=estimated_input-?,estimated_output=estimated_output-?,
      reported_input=reported_input+?,reported_output=reported_output+?,reconciled=reconciled+1,
      ${kind}_pause=max(${kind}_pause,?) WHERE utc_day=?`,
      delta,
      estimate.input,
      estimate.output,
      actual.input,
      actual.output,
      delta > 0 ? (utc + 1) * day : 0,
      utc,
    ).run()
  } catch {
    /* Never retry a refund. The original estimate is already debited. */
  }
}

async function infer<T>(
  env: Env,
  kind: Kind,
  estimate: Tokens,
  run: (ai: Ai) => Promise<unknown>,
  parse: (raw: unknown) => T | null,
): Promise<T | null> {
  const ai = env.AI
  if (!ai || !aiEnabled(env)) return null
  const utc = date()
  try {
    // Keep the 20 s timeout clear of the provider's UTC reset boundary.
    if (
      (utc + 1) * day - Date.now() < 30000 ||
      !(await reserve(env, kind, utc, estimate)) ||
      (utc + 1) * day - Date.now() < 25000
    ) {
      await recordFallback(env, kind, utc)
      return null
    }
  } catch {
    return null
  } // No durable authorization, no inference.
  let raw: unknown
  try {
    raw = await run(ai)
  } catch {
    // No automatic retries, timeout refunds or provider body logging.
    await recordFallback(env, kind, utc, Date.now() + 60_000)
    return null
  }
  const actual = reported(kind, raw)
  if (actual) await reconcile(env, kind, utc, estimate, actual)
  try {
    const value = parse(raw)
    if (value !== null) return value
  } catch {
    /* Invalid model output is a cache miss. */
  }
  await recordFallback(env, kind, utc)
  return null
}

export async function embed(env: Env, texts: string[]): Promise<number[][] | null> {
  if (!aiEnabled(env) || texts.length === 0) return null
  if (texts.length > 32 || texts.some((t) => !t.trim() || bytes(t) > 4096) || bytes(texts.join('')) > 65536) {
    await recordFallback(env, 'embed')
    return null
  }
  // Qwen's text field is an alias for documents. Embed both rated films and
  // candidates the same way, without the search instruction applied to queries.
  const request = { text: texts }
  const estimate = { input: bytes(JSON.stringify(request)) + 128 * texts.length, output: 0 }
  return infer(
    env,
    'embed',
    estimate,
    (ai) => ai.run(EMBED_MODEL, request, { signal: AbortSignal.timeout(20_000) }),
    (raw) => {
      if (!object(raw) || raw.error || !Array.isArray(raw.data) || raw.data.length !== texts.length) return null
      // Workers AI returns a matrix in input order, with no per-row indices.
      // Check the optional shape as well as the actual dimensions of every row.
      const shape = raw.shape
      if (
        shape !== undefined &&
        (!Array.isArray(shape) || shape.length !== 2 || shape[0] !== texts.length || shape[1] !== EMBED_DIMENSIONS)
      )
        return null
      const vectors: number[][] = []
      for (const vector of raw.data) {
        if (
          !Array.isArray(vector) ||
          vector.length !== EMBED_DIMENSIONS ||
          !vector.every((x) => typeof x === 'number' && Number.isFinite(x))
        )
          return null
        const length = Math.hypot(...vector)
        if (!Number.isFinite(length) || length < 1e-10) return null
        vectors.push(vector.map((x) => x / length))
      }
      return vectors
    },
  )
}

function extractJson(text: string): unknown {
  const trimmed = text.trim()
  try {
    return JSON.parse(trimmed)
  } catch {
    for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)) {
      try {
        return JSON.parse(match[1])
      } catch {
        /* Try next block or balanced JSON object below. */
      }
    }
    let depth = 0
    let start = -1
    let inString = false
    let escaped = false
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') {
        if (depth === 0) start = i
        depth++
      } else if (ch === '}' && depth > 0) {
        depth--
        if (depth === 0 && start >= 0) {
          try {
            return JSON.parse(trimmed.slice(start, i + 1))
          } catch {
            start = -1
          }
        }
      }
    }
    throw new SyntaxError('Invalid JSON response')
  }
}

// Return a decoded object for the publisher's domain-specific schema and
// evidence checks. JSON mode alone provides no factual guarantees.
export async function explain(
  env: Env,
  prompt: string,
  schema: Record<string, unknown>,
  maxTokens: number,
  system?: string,
): Promise<unknown | null> {
  if (!aiEnabled(env)) return null
  const request = {
    ...(system
      ? {
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt },
          ],
        }
      : { prompt }),
    max_tokens: maxTokens,
    temperature: 0,
    response_format: { type: 'json_schema', json_schema: schema },
  }
  if (
    !prompt.trim() ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 1 ||
    maxTokens > 2048 ||
    bytes(prompt) + bytes(system ?? '') + bytes(JSON.stringify(schema)) > 16384
  ) {
    await recordFallback(env, 'explain')
    return null
  }
  const estimate = { input: bytes(JSON.stringify(request)) + 256, output: maxTokens }
  return infer(
    env,
    'explain',
    estimate,
    (ai) => ai.run(EXPLAIN_MODEL, request, { signal: AbortSignal.timeout(20_000) }),
    (raw) => {
      if (!object(raw) || raw.error || (Array.isArray(raw.tool_calls) && raw.tool_calls.length)) return null
      const first = Array.isArray(raw.choices) && object(raw.choices[0]) ? raw.choices[0] : undefined
      const choice =
        first && object(first.message)
          ? first.message.content
          : first && typeof first.text === 'string'
            ? first.text
            : undefined
      const payload =
        raw.response !== undefined && raw.response !== null && raw.response !== '' ? raw.response : choice
      const result: unknown = typeof payload === 'string' ? extractJson(payload) : payload
      return object(result) ? result : null
    },
  )
}
