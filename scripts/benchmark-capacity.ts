import { performance } from 'node:perf_hooks'
import { emptyAggregate, scoreBatch, selectSpecificRows, update, type Rated } from '../src/engine'
import { fixtureMovie } from '../src/engine/fixtures'
import { calibrate, emptyTaste, includeRating, pack, semanticAffinity, unpack } from '../src/engine/semantic'
import { AI_DAILY_NEURONS, EMBED_DIMENSIONS, EMBED_MODEL, EXPLAIN_MODEL } from '../src/providers/ai'
import { defaults, type Movie, type SavedPick } from '../src/shared/types'

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

function p95(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0
}

function measure<T>(iterations: number, warmups: number, fn: () => T) {
  for (let i = 0; i < warmups; i++) fn()
  const times: number[] = []
  let last!: T
  for (let i = 0; i < iterations; i++) {
    const start = performance.now()
    last = fn()
    times.push(performance.now() - start)
  }
  return { medianMs: Number(median(times).toFixed(3)), p95Ms: Number(p95(times).toFixed(3)), last }
}

const now = Date.UTC(2026, 11, 14)
const history: Rated[] = Array.from({ length: 62 }, (_, i) => ({
  movie: {
    ...fixtureMovie(i + 1),
    overview: 'A detailed plot summary exploring family bonds, moral choices, and quiet redemption.',
  },
  score: [10, 9, 8, 5, 3, 1][i % 6],
}))
const candidates: Movie[] = Array.from({ length: 340 }, (_, i) => ({
  ...fixtureMovie(2001 + i),
  overview: 'A character-driven drama set against shifting loyalties and atmospheric coastal towns.',
}))
const watches = Array.from({ length: 20 }, (_, i) => fixtureMovie(900 + i))

const agg = emptyAggregate()
for (const { movie, score } of history) update(agg, movie, score)
const exemplars = history.filter((r) => r.score >= 7).slice(0, 12)

const sampleVec = Array.from({ length: EMBED_DIMENSIONS }, (_, i) => Math.sin(i + 1))
const packedVec = pack(sampleVec)
const candidateVecs = new Map(candidates.map((m) => [m.id, packedVec]))

const taste = emptyTaste()
for (const { score } of history) includeRating(taste, unpack(packedVec), score, 6.0)

const score90 = measure(120, 15, () => {
  const batch = scoreBatch(agg, candidates.slice(0, 90), exemplars, undefined, watches, watches.slice(0, 5))
  for (const item of batch.items) {
    const raw = candidateVecs.get(item.movie.id)
    if (raw) item.semantic = semanticAffinity(taste, unpack(raw))
  }
  return batch
})

const fullScored = scoreBatch(agg, candidates, exemplars, undefined, watches, watches.slice(0, 5))
for (const item of fullScored.items) {
  const raw = candidateVecs.get(item.movie.id)
  if (raw) item.semantic = semanticAffinity(taste, unpack(raw))
}

const publish4 = measure(120, 15, () => {
  const items = fullScored.items.map((x) => ({ ...x }))
  calibrate(items)
  return selectSpecificRows({ ...fullScored, items }, defaults, now, defaults.rows.slice(0, 4))
})

const serializedRows = Object.values(publish4.last.rows).map((picks) => {
  const saved: SavedPick[] = (picks ?? []).map(({ id, name, poster, release, genres, reason }) => ({
    id,
    name,
    poster,
    release,
    genres,
    reason,
  }))
  return JSON.stringify(saved)
})
const avgShelfBytes = Math.round(serializedRows.reduce((s, r) => s + r.length, 0) / serializedRows.length)
const packedVecBytes = packedVec.length
const movieRecordBytes = JSON.stringify(candidates[0]).length

// Exact neuron pricing verified in docs/ai-budget.md:
// EmbeddingGemma 2: 154 microNeurons/input token (batch 24, ~140 tokens/film -> ~3,360 input tokens/batch = 0.517 Neurons/batch, ~0.0216 Neurons/film)
// Granite 4.0 H Micro: 1,542 microNeurons/input token + 10,158 microNeurons/output token
// Batch of 6 explanations: ~580 input tokens + ~300 output tokens -> ~3.94 Neurons/batch (~0.657 Neurons/film)
const EMBED_TOKENS_PER_FILM = 140
const EMBED_NEURONS_PER_FILM = (EMBED_TOKENS_PER_FILM * 154) / 1e6
const EXPLAIN_INPUT_TOKENS_PER_BATCH = 580
const EXPLAIN_OUTPUT_TOKENS_PER_BATCH = 300
const EXPLAIN_NEURONS_PER_FILM =
  (EXPLAIN_INPUT_TOKENS_PER_BATCH * 1542 + EXPLAIN_OUTPUT_TOKENS_PER_BATCH * 10158) / 1e6 / 6

const LIMITS = {
  aiNeuronsDaily: 10_000,
  aiBudgetDaily: AI_DAILY_NEURONS,
  workflowStepsDaily: 3_000,
  workflowBudgetDaily: 2_200,
  d1ReadsDaily: 5_000_000,
  d1WritesDaily: 100_000,
  d1StorageBytes: 500 * 1024 * 1024,
}

type Scenario = {
  profiles: number
  scenario: 'cold-onboarding' | 'daily-refresh'
  embedCacheHitRate: number
  explainCacheHitRate: number
  aiNeurons: number
  workflowSteps: number
  d1Reads: number
  d1Writes: number
  storageMb: number
  fitsFreePlan: boolean
}

function project(profiles: number, scenario: 'cold-onboarding' | 'daily-refresh'): Scenario {
  // Cold onboarding: 62 rated movies + up to 340 candidate movies; shared movie catalog yields ~75% embedding reuse across profiles after first few users,
  // while 1st-time explanations cover ~75 unique published films across 7 rows (0% explanation cache hit on day 1).
  // Daily refresh: shared candidate pool overlaps heavily across profiles (~95% embedding cache hit rate across profiles, ~88% explanation cache hit rate across stable picks/catalogs).
  const isCold = scenario === 'cold-onboarding'
  const embedCacheHitRate = isCold ? (profiles <= 10 ? 0.25 : 0.75) : 0.95
  const explainCacheHitRate = isCold ? 0 : 0.88
  const uniqueMoviesCheckedPerProfile = isCold ? 402 : 340
  const uncachedEmbedsPerProfile = uniqueMoviesCheckedPerProfile * (1 - embedCacheHitRate)
  const uniquePublishedPerProfile = 75
  const uncachedExplainsPerProfile = uniquePublishedPerProfile * (1 - explainCacheHitRate)

  const aiNeurons = Number(
    (
      profiles *
      (uncachedEmbedsPerProfile * EMBED_NEURONS_PER_FILM + uncachedExplainsPerProfile * EXPLAIN_NEURONS_PER_FILM)
    ).toFixed(1),
  )
  // Workflow steps with score=90 and publish=4 (measured in tests/tmdb-usage.test.ts: 12 warm steps non-AI -> ~15 steps with embed/taste/explain; 60 cold steps with 62 TMDB lookups -> ~40-63 steps):
  const workflowSteps = profiles * (isCold ? 42 : 15)
  // D1 reads/writes anchored to metered tests/tmdb-usage.test.ts (7,441 reads / 1,539 writes cold; 4,131 reads / 122 writes warm) + semantic/explanation table reads
  const d1Reads = profiles * (isCold ? 8_100 : 4_600)
  const d1Writes = profiles * (isCold ? 1_620 : 155)
  // Storage: shared movies (~4,000 films * (movieRecordBytes + packedVecBytes)) + per-profile (~180 KB for contributions, vectors, shelves, explanations)
  const sharedBytes = Math.min(25_000, 1_500 + profiles * (isCold ? 40 : 10)) * (movieRecordBytes + packedVecBytes)
  const perProfileBytes = profiles * (avgShelfBytes * 7 + 120 * 1024)
  const storageMb = Number(((sharedBytes + perProfileBytes) / (1024 * 1024)).toFixed(2))

  const fitsFreePlan =
    aiNeurons <= LIMITS.aiNeuronsDaily &&
    workflowSteps <= LIMITS.workflowStepsDaily &&
    d1Reads <= LIMITS.d1ReadsDaily &&
    d1Writes <= LIMITS.d1WritesDaily &&
    storageMb * 1024 * 1024 <= LIMITS.d1StorageBytes

  return {
    profiles,
    scenario,
    embedCacheHitRate,
    explainCacheHitRate,
    aiNeurons,
    workflowSteps,
    d1Reads,
    d1Writes,
    storageMb,
    fitsFreePlan,
  }
}

const report = {
  measuredLocal: {
    models: { embed: EMBED_MODEL, explain: EXPLAIN_MODEL, dimensions: EMBED_DIMENSIONS },
    scoreBatch90WithSemantic: { medianMs: score90.medianMs, p95Ms: score90.p95Ms },
    calibrateAndPublish4Rows: { medianMs: publish4.medianMs, p95Ms: publish4.p95Ms },
    packedEmbeddingBytes: packedVecBytes,
    sampleMovieRecordBytes: movieRecordBytes,
    avgPublishedShelfBytes: avgShelfBytes,
  },
  projectedWorkloads: [100, 250, 500, 1000].flatMap((n) => [
    project(n, 'cold-onboarding'),
    project(n, 'daily-refresh'),
  ]),
  freePlanLimits: LIMITS,
}

console.log(JSON.stringify(report, null, 2))
