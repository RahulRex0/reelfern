import { performance } from 'node:perf_hooks'
import {
  baseline,
  emptyAggregate,
  publishingOrder,
  scoreBatch,
  selectSpecificRows,
  update,
  type PriorRows,
  type Rated,
  type ScoredBatch,
} from '../src/engine'
import { fixtureMovie } from '../src/engine/fixtures'
import { representatives } from '../src/engine/interests'
import {
  calibrate,
  centerTaste,
  emptyTaste,
  includeRating,
  pack,
  semanticAffinity,
  unpack,
} from '../src/engine/semantic'
import { AI_DAILY_NEURONS, EMBED_DIMENSIONS } from '../src/providers/ai'
import { day, mutationBudget, stepBudget } from '../src/server/common'
import { defaults, rowOptions, type Movie, type Preferences, type SavedPick } from '../src/shared/types'

// Offline workload probe. No network, inference, D1, personal data or writes.
const now = Date.UTC(2026, 11, 14)
const scoreSize = 180
const publishSize = 4
const languages = [
  ['ml', 'IN'],
  ['en', 'CA'],
  ['ta', 'IN'],
  ['fr', 'FR'],
] as const
const settings: Preferences = {
  ...defaults,
  regions: languages.map(([language]) => `lang-${language}` as const),
}
settings.rows = rowOptions(settings)
const order = publishingOrder(settings.rows)

function measure(fn: () => unknown) {
  for (let i = 0; i < 8; i++) fn()
  const times = Array.from({ length: 60 }, () => {
    const start = performance.now()
    fn()
    return performance.now() - start
  }).sort((a, b) => a - b)
  const percentile = (p: number) => Number(times[Math.ceil(times.length * p) - 1].toFixed(3))
  return { medianMs: percentile(0.5), p95Ms: percentile(0.95) }
}

function movie(n: number): Movie {
  const m = fixtureMovie(n)
  return {
    ...m,
    overview: 'A character-driven drama set against shifting loyalties and atmospheric coastal towns.',
    keywords: [...m.keywords, 'loyalty', `theme ${n % 12}`, `town ${n % 43}`],
    cast: [...m.cast, `Player ${n % 39}`, `Player ${n % 85}`],
    voteAverage: 5 + ((n * 17) % 40) / 10,
  }
}

// Correlated theme vectors plus independent title variation exercise both
// multiple taste centers and the calibration spread. No rating enters the vector.
function packed(movie: Movie) {
  const theme = (movie.tmdb - 8000000) % 6
  let state = movie.tmdb
  return pack(
    Array.from({ length: EMBED_DIMENSIONS }, (_, i) => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0
      return 0.6 * Math.cos(i + 1) + Math.sin((theme + 1) * (i + 1) * 0.53) + 1.2 * (state / 2 ** 32 - 0.5)
    }),
  )
}

const history: Rated[] = Array.from({ length: 62 }, (_, i) => ({
  movie: movie(i + 1),
  score: [10, 9, 8, 7, 9, 8, 5, 3, 1, 10, 7][i % 11],
}))
// Model full, distinct discovery pages. Each language's first two popular
// pages are already counted in the base pass. Other sources can overlap too.
const perLanguage = 200
const baseOther = 340 - languages.length * 2 * 20
const neighbors = 40
const candidateCount = baseOther + languages.length * perLanguage + neighbors
const candidates = Array.from({ length: candidateCount }, (_, i) => {
  const film = movie(2001 + i)
  if (i < baseOther || i >= candidateCount - neighbors) return film
  const [language, country] = languages[Math.floor((i - baseOther) / perLanguage)]
  return { ...film, language, origins: [country], countries: [country] }
})
const watches = Array.from({ length: 20 }, (_, i) => ({ ...movie(900 + i), watchedAt: now - i * day }))
const vectors = new Map(candidates.map((m) => [m.id, packed(m)]))
const agg = emptyAggregate()
for (const { movie, score } of history) update(agg, movie, score)
const taste = emptyTaste()
const base = baseline(agg)
for (const { movie, score } of history) includeRating(taste, unpack(packed(movie)), score, base)
centerTaste(
  taste,
  representatives(history).map(({ movie, score }) => ({ score, embedding: unpack(packed(movie)) })),
)
if (!taste.centers?.length) throw Error('Missing synthetic taste centers.')

function scorePage(start: number) {
  const batch = scoreBatch(
    agg,
    candidates.slice(start, start + scoreSize),
    representatives(history),
    undefined,
    watches,
    watches.slice(0, 5),
    now,
  )
  for (const item of batch.items) {
    item.semantic = semanticAffinity(taste, unpack(vectors.get(item.movie.id) ?? ''))
    item.coverage = taste.count / taste.total
    item.movie = {
      ...item.movie,
      cast: [],
      keywords: [],
      directorIds: undefined,
      overview: undefined,
      semanticKey: undefined,
    }
  }
  return JSON.stringify(batch)
}

const checkpoints = Array.from({ length: Math.ceil(candidates.length / scoreSize) }, (_, i) =>
  scorePage(i * scoreSize),
)
function publish(start: number, previous: Map<string, string>) {
  const batches = checkpoints.map((json) => JSON.parse(json) as ScoredBatch)
  const items = batches.flatMap((b) => b.items)
  const prior: PriorRows = {}
  for (const row of order.slice(0, start)) prior[row] = JSON.parse(previous.get(row) ?? '[]')
  if (!calibrate(items)) throw Error('Synthetic vectors failed to exercise the semantic blend.')
  const requested = order.slice(start, start + publishSize)
  const { rows } = selectSpecificRows({ ...batches[0], items }, settings, now, requested, prior)
  const saved = new Map<string, string>()
  for (const row of requested) {
    const picks: SavedPick[] = (rows[row] ?? []).map(({ id, name, poster, release, genres, reason }) => ({
      id,
      name,
      poster,
      release,
      genres,
      reason,
    }))
    saved.set(row, JSON.stringify(picks))
  }
  return { saved, adjusted: items.filter((item) => item.semanticLift).length }
}

const staged = new Map<string, string>()
const publishGroups: Array<ReturnType<typeof measure> & { rows: string[]; adjusted: number }> = []
for (let start = 0; start < order.length; start += publishSize) {
  const { saved, adjusted } = publish(start, staged)
  if (!adjusted) throw Error('Calibration did not change any affinity.')
  publishGroups.push({ rows: [...saved.keys()], adjusted, ...measure(() => publish(start, staged)) })
  for (const [key, json] of saved) staged.set(key, json)
}

// Lower bounds for the specific warm scenario below. Mirror nextStage and
// advance, including explicit checkpoints for cache checks. Handoffs consume
// workflow steps but do not spend the application's checkpoint reservations.
const appLimits = {
  checkpoints: stepBudget,
  mutationReservations: mutationBudget,
  aiNeurons: AI_DAILY_NEURONS,
}
function warmDay(profiles: number, linked: boolean, freshChoices = 0) {
  const runsPerProfile = linked ? 2 : 1
  const phases = [
    ...(linked ? ['nuvio'] : []),
    // Match chains through the first language. Repeating the regional
    // phase ends the checkpoint. The last language chains through details,
    // optional history resolution, cached embeddings and taste.
    'match',
    ...languages.slice(1, -1).map(() => 'regional'),
    'details',
    ...checkpoints.map(() => 'score'),
    ...publishGroups.map(() => 'publish'),
    ...Array.from({ length: Math.max(1, Math.ceil(freshChoices / 24)) }, () => 'explain'),
  ]
  const mutations = phases.reduce(
    (sum, phase) =>
      sum +
      (phase === 'publish'
        ? 28
        : phase === 'explain'
          ? 16
          : ['match', 'regional', 'details'].includes(phase)
            ? 24
            : phase === 'score'
              ? 10
              : 12),
    freshChoices,
  )
  const handoffs = Math.floor((phases.length - 1) / 7)
  const runs = profiles * runsPerProfile
  return {
    profiles,
    linked,
    runsPerProfile,
    freshChoicesPerRun: freshChoices,
    checkpointsPerRun: phases.length,
    requestedCheckpoints: runs * phases.length,
    requestedWorkflowSteps: runs * (phases.length + handoffs),
    minimumMutationReservations: runs * mutations,
    exceedsCheckpointBudget: runs * phases.length > appLimits.checkpoints,
    exceedsMutationBudget: runs * mutations > appLimits.mutationReservations,
  }
}

console.log(
  JSON.stringify(
    {
      measuredLocal: {
        node: process.version,
        ratings: history.length,
        watches: watches.length,
        candidates: candidates.length,
        discovery: { baseOther, languages: languages.map(([code]) => code), perLanguage, neighbors },
        dimensions: EMBED_DIMENSIONS,
        tasteCenters: taste.centers?.length,
        scoreBatchSize: scoreSize,
        scoreAndSerialize: measure(() => scorePage(0)),
        publishGroups,
        packedEmbeddingBytes: Buffer.byteLength(packed(candidates[0])),
        scoredCheckpointBytes: checkpoints.map((v) => Buffer.byteLength(v)),
        stagedPickCounts: [...staged.values()].map((v) => JSON.parse(v).length),
        publishedShelfBytes: [...staged.values()].map((v) => Buffer.byteLength(v)),
      },
      appDailyLimits: appLimits,
      warmDayAssumptions:
        'Cached discovery pages, metadata and embeddings. One page per linked history source, no retries or rating changes. Linked means one history source. Fresh choices model validated wording writes. Further write costs, AI consumption, storage and D1 row usage are unmodeled.',
      warmDayDemand: [1, 100].flatMap((n) => [
        warmDay(n, false),
        warmDay(n, true),
        warmDay(n, true, 5 * order.length),
      ]),
    },
    null,
    2,
  ),
)
