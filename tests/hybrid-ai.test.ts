import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { evaluateHybrid, syntheticHistory } from '../scripts/evaluate-hybrid'
import { emptyAggregate, rank, update } from '../src/engine'
import { fixtureMovie } from '../src/engine/fixtures'
import {
  calibrate,
  emptyTaste,
  includeRating,
  movieSignature,
  movieText,
  pack,
  semanticAffinity,
  unpack,
} from '../src/engine/semantic'
import {
  AI_DAILY_NEURONS,
  EMBED_DIMENSIONS,
  EMBED_MODEL,
  EXPLAIN_MODEL,
  embed,
} from '../src/providers/ai'
import { day, digest, sql, type Job } from '../src/server/common'
import {
  buildEvidenceKey,
  explainShelves,
  explanationOptions,
  validateExplanation,
} from '../src/server/explanations'
import { embeddings, modelKey, tastePage } from '../src/server/semantic'
import { defaults, type Movie, type SavedPick } from '../src/shared/types'
import worker, { RefreshWorkflow } from '../src/worker'
import { advance, type Payload } from '../src/server/jobs'

const now = Date.UTC(2026, 11, 14, 12)
const utc = Math.floor(now / day)

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function movieWithPlot(n: number, overview: string, extra?: Partial<Movie>): Movie {
  return { ...fixtureMovie(n), overview, ...extra }
}

it('calibrates only watchable films using the same release cutoff across publish checkpoints', async () => {
  const midnight = Date.UTC(2026, 11, 15)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(midnight - 1000)
  const bindings = { ...env, FIXTURES: undefined, AI: undefined, TMDB_READ_TOKEN: 'unused' }
  const prefs = {
    ...defaults,
    regions: ['lang-ml'],
    rows: ['for-you', 'because', 'directors', 'explore', 'language'],
  }
  const profile = 'release-calibration'
  const payload = { job: 'publish-release', owner: 'worker' }
  // These 20 weak matches are almost identical. The extra 20 strong plot
  // matches only become available tomorrow and would skew today's scores.
  const items = Array.from({ length: 40 }, (_, i) => ({
    movie: {
      ...fixtureMovie(i + 1),
      language: 'ml',
      release: '2024-01-01',
      homeRelease: i < 20 ? '2024-02-01' : '2026-12-15',
    },
    affinity: 0.004,
    semantic: i < 20 ? 0.5 + 0.001 * i : 0.65,
    novelty: 0.3,
    because: 0,
    becauseReason: '',
    linked: false,
    reason: '',
  }))
  const expected = items.slice(0, 20).map((item) => ({ ...item }))
  expect(calibrate(expected)).toBe(true)
  const ids = expected.filter((item) => item.affinity > 0).map((item) => item.movie.id).sort()
  expect(ids).toHaveLength(14)
  await env.DB.batch([
    sql(
      env,
      'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
      profile, profile, JSON.stringify(prefs),
    ),
    sql(
      env,
      "INSERT INTO jobs(id,profile,revision,phase,owner,lease) VALUES(?,?,0,'publish',?,?)",
      payload.job, profile, payload.owner, now + day,
    ),
    sql(
      env,
      "INSERT INTO shelves VALUES(?,?,'_0',?)",
      profile, payload.job, JSON.stringify({ mode: 'personalized', items }),
    ),
  ])
  async function picks(row: string) {
    const saved = await sql(env, 'SELECT picks FROM shelves WHERE profile=? AND row=?', profile, row)
      .first<string>('picks')
    return (JSON.parse(saved ?? '[]') as SavedPick[]).map((pick) => pick.id).sort()
  }
  expect(await advance(bindings, payload)).toBe(true)
  expect(await picks('for-you')).toEqual(ids)
  clock.mockReturnValue(midnight + 1000)
  await advance(bindings, payload)
  expect(await picks('language')).toEqual(ids)
})

it('builds positive and negative semantic taste profiles and rejects incomplete vectors', async () => {
  const liked = Array.from({ length: EMBED_DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0))
  const disliked = Array.from({ length: EMBED_DIMENSIONS }, (_, i) => (i === 1 ? 1 : 0))
  const neutral = Array.from({ length: EMBED_DIMENSIONS }, (_, i) => (i === 2 ? 1 : 0))

  const packed = pack(liked)
  expect(unpack(packed)[0]).toBeCloseTo(1, 2)

  const taste = emptyTaste()
  includeRating(taste, liked, 10, 6)
  includeRating(taste, disliked, 1, 6)
  expect(semanticAffinity(taste, liked)).toBeGreaterThan(0)
  expect(semanticAffinity(taste, disliked)).toBeLessThan(0)
  expect(Math.abs(semanticAffinity(taste, neutral) ?? 1)).toBeLessThan(0.05)

  const partial = emptyTaste()
  includeRating(partial, liked, 10, 6)
  includeRating(partial, [], 9, 6)
  expect(semanticAffinity(partial, liked)).toBeUndefined()

  const items = [
    { affinity: 0.4, semantic: 0.8 },
    { affinity: 0.3, semantic: -0.6 },
  ]
  expect(calibrate(items, 0.4)).toBe(true)
  expect(items[0].affinity).toBeGreaterThan(items[1].affinity)
})

it('improves holdout NDCG and hit rate over metadata-only and semantic-only across taste reversals', () => {
  for (const reverseDirectors of [false, true]) {
    for (const reversePlots of [false, true]) {
      const result = evaluateHybrid(syntheticHistory(reverseDirectors, reversePlots))
      expect(result.calibrated).toBe(true)
      expect(result.sparse).toBe(false)
      expect(result.hybrid.hits).toBeGreaterThan(result.metadata.hits)
      expect(result.hybrid.hits).toBeGreaterThan(result.semantic?.hits ?? 0)
      expect(result.hybrid.ndcg ?? 0).toBeGreaterThan(result.metadata.ndcg ?? 0)
      expect(result.hybrid.ndcg ?? 0).toBeGreaterThan(result.semantic?.ndcg ?? 0)
      expect(result.forYou.hybrid.ndcg ?? 0).toBeGreaterThan(result.forYou.metadata.ndcg ?? 0)
    }
  }
})

it('replaces legacy embeddings on demand and shares Qwen results until the metadata changes', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const m1 = movieWithPlot(1, 'A quiet sailor repairs an old lighthouse on a stormy island.')
  const m2 = movieWithPlot(2, 'Two detectives trace coded letters across rainy coastal towns.')
  m1.semanticKey = await movieSignature(m1)
  m2.semanticKey = await movieSignature(m2)

  for (const id of ['p1', 'p2']) {
    await sql(
      env,
      'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
      id,
      id,
      JSON.stringify(defaults),
    ).run()
  }
  await sql(
    env,
    'INSERT INTO movies(id,tmdb,data,expires) SELECT value->>"$.id",value->>"$.tmdb",value,? FROM json_each(?)',
    now + day,
    JSON.stringify([m1, m2]),
  ).run()
  await sql(
    env,
    'INSERT INTO contributions(profile,id,score,movie) VALUES(?,?,?,?),(?,?,?,?)',
    'p1',
    m1.id,
    10,
    JSON.stringify(m1),
    'p2',
    m1.id,
    9,
    JSON.stringify(m1),
  ).run()

  const oldKey = '@cf/google/embeddinggemma-2:128:1'
  await sql(
    env,
    'INSERT INTO movie_embeddings VALUES(?,?,?,?)',
    m1.id, oldKey, m1.semanticKey, pack(Array(128).fill(1)),
  ).run()
  const cached = () => sql(env, 'SELECT model,vector FROM movie_embeddings WHERE id=?', m1.id)
    .first<{ model: string; vector: string }>()
  const requests: string[][] = []
  const aiEnv: Env = {
    ...env,
    FIXTURES: undefined,
    AI: {
      run: async (model: string, body: { text: string[] }) => {
        expect(model).toBe(EMBED_MODEL)
        requests.push(body.text)
        return {
          shape: [body.text.length, EMBED_DIMENSIONS],
          data: body.text.map((_, index) =>
            Array.from({ length: EMBED_DIMENSIONS }, (__, d) => (d === index ? 1 : 0.1)),
          ),
          usage: { prompt_tokens: 40, total_tokens: 40 },
        }
      },
    } as unknown as Ai,
  }

  const job1 = {
    id: 'job-1',
    profile: 'p1',
    revision: 0,
    phase: 'embed',
    cursor: '0',
    candidates: JSON.stringify([m2.tmdb]),
    owner: 'o1',
    steps: 0,
    attempt: 0,
    lease: now + day,
  } as Job

  const failed = await embeddings({
    ...aiEnv,
    AI: { run: async () => ({ data: [Array(128).fill(1), Array(128).fill(1)] }) } as unknown as Ai,
  }, job1)
  expect(failed.writes).toBeUndefined()
  expect((await cached())?.model).toBe(oldKey)
  const res1 = await embeddings(aiEnv, job1)
  expect(res1.phase).toBe('taste')
  expect(res1.writes?.length).toBeGreaterThan(0)
  await env.DB.batch(res1.writes ?? [])
  expect(requests).toEqual([[movieText(m1), movieText(m2)]])
  const replaced = await cached()
  expect(replaced?.model).toBe('@cf/qwen/qwen3-embedding-0.6b:1024:1')
  const vector = unpack(replaced?.vector ?? '')
  expect(vector).toHaveLength(1024)
  expect(Math.hypot(...vector)).toBeCloseTo(1, 10)

  const job2 = { ...job1, id: 'job-2', profile: 'p2' }
  const res2 = await embeddings(aiEnv, job2)
  expect(res2.phase).toBe('taste')
  expect(res2.writes).toBeUndefined()
  expect(requests).toHaveLength(1)

  const updatedM2 = { ...m2, overview: 'Completely rewritten thriller plot in an alpine observatory.' }
  updatedM2.semanticKey = await movieSignature(updatedM2)
  await sql(env, 'UPDATE movies SET data=? WHERE id=?', JSON.stringify(updatedM2), m2.id).run()
  await sql(
    env,
    'INSERT INTO jobs(id,profile,revision,phase,cursor,candidates,owner,steps,attempt,lease) VALUES(?,?,?,?,?,?,?,?,?,?)',
    job2.id,
    'p2',
    0,
    'taste',
    '',
    job2.candidates,
    'o2',
    0,
    0,
    now + day,
  ).run()

  const res3 = await embeddings(aiEnv, job2)
  expect(requests[1]).toEqual([movieText(updatedM2)])
  await env.DB.batch(res3.writes ?? [])
  const rowCount = await sql(env, 'SELECT count(*) n FROM movie_embeddings').first<number>('n')
  expect(rowCount).toBe(2)

  const tasteRes = await tastePage(aiEnv, job2)
  expect(tasteRes.phase).toBe('score')
  await env.DB.batch(tasteRes.writes ?? [])
  const savedTaste = await sql(env, 'SELECT taste FROM jobs WHERE id=?', job2.id).first<string>('taste')
  expect(savedTaste).toBeTruthy()
  expect(JSON.parse(savedTaste ?? '{}').sum).toHaveLength(1024)
  expect(modelKey).toContain(EMBED_MODEL)
})

it('restarts a legacy score checkpoint and resumes Qwen across embedding and taste pages', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const profile = 'qwen-checkpoint'
  const payload = { job: 'swap', owner: 'owner' }
  const films = Array.from({ length: 162 }, (_, i) => ({ ...fixtureMovie(i + 1), semanticKey: String(i) }))
  const candidate = films.pop() as Movie
  const ids = JSON.stringify([candidate.tmdb])
  const oldTaste = JSON.stringify({ ...emptyTaste(), sum: Array(128).fill(1), total: 1, count: 1, mass: 1 })
  await env.DB.batch([
    sql(env, 'INSERT INTO profiles(id,recovery,preferences,next_due,active) VALUES(?,?,?,0,?)',
      profile, profile, JSON.stringify(defaults), 'published'),
    sql(env, `INSERT INTO movies(id,tmdb,data,expires)
      SELECT value->>'$.id',value->>'$.tmdb',value,? FROM json_each(?)`, now + day,
      JSON.stringify([...films, candidate])),
    sql(env, `INSERT INTO contributions(profile,id,score,movie)
      SELECT ?,value->>'$.id',9,value FROM json_each(?)`, profile, JSON.stringify(films)),
    sql(env, `INSERT INTO jobs(id,profile,revision,phase,owner,lease,taste,cursor,candidates)
      VALUES(?,?,0,'score',?,?,?,'180',?)`, payload.job, profile, payload.owner, now + day, oldTaste, ids),
  ])
  const calls: number[] = []
  const bindings = {
    ...env, FIXTURES: undefined, TMDB_READ_TOKEN: 'unused',
    AI: {
      run: async (_: string, { text }: { text: string[] }) => {
        calls.push(text.length)
        return { data: text.map(() => Array(EMBED_DIMENSIONS).fill(0.01)) }
      },
    } as unknown as Ai,
  }
  const checkpoint = () => sql(env, 'SELECT phase,cursor,taste,candidates FROM jobs WHERE id=?', payload.job)
    .first<Job>()
  expect(await advance(bindings, payload)).toBe(true)
  expect(await checkpoint()).toMatchObject({ phase: 'embed', cursor: '', taste: null, candidates: ids })
  for (let i = 0; i < 9; i++) expect(await advance(bindings, payload)).toBe(true)
  expect(calls).toEqual([24, 24, 24, 24, 24, 24, 18])
  const ready = await checkpoint()
  expect(ready?.phase).toBe('score')
  expect(JSON.parse(ready?.taste ?? '{}')).toMatchObject({ model: modelKey, count: 161, total: 161 })
  expect(await advance(bindings, payload)).toBe(true)
  const batch = await sql(env, "SELECT picks FROM shelves WHERE profile=? AND version=? AND row='_0'",
    profile, payload.job).first<string>('picks')
  expect(JSON.parse(batch ?? '{}').items[0].semantic).toBeCloseTo(1)
  expect(await sql(env, 'SELECT active FROM profiles WHERE id=?', profile).first('active')).toBe('published')
})

it('rejects invented facts, unquoted claims and missing stretch qualifiers', async () => {
  const proof =
    'A stretch beyond your usual picks. Like “The Copper Tides”, this film explores ghost ships and lost letters.'
  const options = explanationOptions(proof)
  expect(options).toHaveLength(2)
  expect(validateExplanation(proof, options)).toBe(proof)
  expect(validateExplanation(options[1], options)).toContain('“The Copper Tides”')
  expect(
    validateExplanation(options[1].replace('A stretch beyond your usual picks. ', ''), options),
  ).toBeNull()
  expect(
    validateExplanation(
      'You enjoyed Invented Film, so the same director returns with another thrilling love story.',
      options,
    ),
  ).toBeNull()
  expect(
    validateExplanation(
      'You enjoyed “The Copper Tides”, so you will love this similar courtroom drama.',
      options,
    ),
  ).toBeNull()
  expect(
    validateExplanation('Like “Invented Movie”, this film explores ghost ships and lost letters.', options),
  ).toBeNull()
  expect(explanationOptions('Exploratory pick outside your strongest matches.')).toEqual([])
  expect(explanationOptions('Like “<a>”, this film explores a murder.')).toEqual([])
  expect(await buildEvidenceKey('match', proof)).not.toBe(await buildEvidenceKey('because', proof))
  expect(await buildEvidenceKey('because', proof)).not.toBe(
    await buildEvidenceKey('because', proof.replace('Tides', 'Isles')),
  )
})

it('isolates each watch anchor, reuses identical evidence across rows and falls back under quota exhaustion', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const profile = 'explain-profile'
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
    profile,
    profile,
    JSON.stringify(defaults),
  ).run()

  const ex = movieWithPlot(10, 'A poignant character study about mentorship and second chances.')
  const cand1 = movieWithPlot(2001, 'A reflective drama exploring mentorship and quiet redemption.', {
    directors: ex.directors,
    genres: ex.genres,
  })
  const cand2 = movieWithPlot(2002, 'A sharp sci-fi puzzle stretching outside usual period dramas.')
  await sql(
    env,
    'INSERT INTO movies(id,tmdb,data,expires) SELECT value->>"$.id",value->>"$.tmdb",value,? FROM json_each(?)',
    now + day,
    JSON.stringify([ex, cand1, cand2]),
  ).run()
  await sql(
    env,
    'INSERT INTO contributions(profile,id,score,movie) VALUES(?,?,?,?)',
    profile,
    ex.id,
    10,
    JSON.stringify(ex),
  ).run()

  const pick1: SavedPick = {
    id: cand1.id,
    name: cand1.name,
    poster: cand1.poster,
    release: cand1.release,
    genres: cand1.genres,
    reason: `The same director as “${ex.name}”, ${ex.directors[0]}, returns here.`,
  }
  const pick2: SavedPick = {
    id: cand2.id,
    name: cand2.name,
    poster: cand2.poster,
    release: cand2.release,
    genres: cand2.genres,
    reason: 'A stretch beyond your usual picks. Like “Silver Frequency”, this film explores radio silence.',
  }
  const recent = { ...pick1, reason: 'Like “A Moon in Transit”, this film explores a lunar voyage.' }
  const jobId = 'explain-job'
  await env.DB.batch([
    sql(env, 'INSERT INTO shelves VALUES(?,?,?,?)', profile, jobId, 'for-you', JSON.stringify([pick1])),
    sql(env, 'INSERT INTO shelves VALUES(?,?,?,?)', profile, jobId, 'hidden-gems', JSON.stringify([pick1])),
    sql(env, 'INSERT INTO shelves VALUES(?,?,?,?)', profile, jobId, 'explore', JSON.stringify([pick2])),
    sql(env, 'INSERT INTO shelves VALUES(?,?,?,?)', profile, jobId, 'because', JSON.stringify([recent])),
    sql(
      env,
      'INSERT INTO shelves VALUES(?,?,?,?)',
      profile,
      jobId,
      '_0',
      JSON.stringify({
        mode: 'personalized',
        items: [
          { movie: cand1, semantic: 0.7 },
          { movie: cand2, semantic: 0.2 },
        ],
      }),
    ),
  ])

  const prompts: string[] = []
  const explainEnv: Env = {
    ...env,
    FIXTURES: undefined,
    AI: {
      run: async (
        model: string,
        body: { prompt?: string; messages?: { role: string; content: string }[] },
      ) => {
        expect(model).toBe(EXPLAIN_MODEL)
        prompts.push(body.messages?.[1]?.content ?? body.prompt ?? '')
        const cards = JSON.parse(prompts.at(-1) ?? '[]') as { id: string; role: string }[]
        return {
          response: JSON.stringify({
            items: cards
              .reverse()
              .map(({ id, role }) =>
                role === 'explore'
                  ? { id, choice: 1, reason: 'You loved Invented Movie.' }
                  : { id, choice: 1 },
              ),
          }),
          usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
        }
      },
    } as unknown as Ai,
  }

  const job = { id: jobId, profile } as Job
  const step1 = await explainShelves(explainEnv, job)
  expect(step1.done).toBe(true)
  expect(prompts).toHaveLength(1)
  // Two cards with the same movie and proof share one request. Because
  // uses a different anchor for that same film, with its own response id.
  const cards = JSON.parse(prompts[0]) as { id: string; role: string; options: string[] }[]
  expect(cards.map((x) => x.role).sort()).toEqual(['because', 'explore', 'match'])
  expect(new Set(cards.map((x) => x.id)).size).toBe(3)
  expect(
    cards.find((x) => x.role === 'because')?.options.every((text) => text.includes('A Moon in Transit')),
  ).toBe(true)
  expect(prompts[0]).not.toContain(ex.overview)
  await env.DB.batch(step1.writes)

  const forYou = JSON.parse(
    (await sql(
      env,
      "SELECT picks FROM shelves WHERE profile=? AND version=? AND row='for-you'",
      profile,
      jobId,
    ).first<string>('picks')) ?? '[]',
  ) as SavedPick[]
  const hiddenGems = JSON.parse(
    (await sql(
      env,
      "SELECT picks FROM shelves WHERE profile=? AND version=? AND row='hidden-gems'",
      profile,
      jobId,
    ).first<string>('picks')) ?? '[]',
  ) as SavedPick[]
  expect(forYou[0].reason).toBe(explanationOptions(pick1.reason)[1])
  const reasons = async (row: string) =>
    sql(
      env,
      "SELECT picks->>'$[0].reason' reason FROM shelves WHERE profile=? AND version=? AND row=?",
      profile,
      jobId,
      row,
    ).first<string>('reason')
  expect(await reasons('because')).toBe(explanationOptions(recent.reason)[1])
  expect(await reasons('explore')).toBe(pick2.reason)
  expect(hiddenGems[0].reason).toBe(forYou[0].reason)

  // Adding an unrelated rating must not invalidate cached explanations when evidence for cand1/cand2 is unchanged
  const unrelated: Movie = {
    ...movieWithPlot(99, 'An unrelated slapstick animation.'),
    genres: ['Animation'],
    directors: ['Someone Completely Different'],
    keywords: ['slapstick'],
    cast: ['Unrelated Actor'],
    language: 'zz',
    countries: [],
  }
  await sql(
    env,
    'INSERT INTO contributions(profile,id,score,movie) VALUES(?,?,?,?)',
    profile,
    unrelated.id,
    7,
    JSON.stringify(unrelated),
  ).run()
  // Replay a fresh publish of two unchanged reasons. The malformed
  // Explore reply previously fell back, so leave it out of this cache hit.
  const secondJob = { ...job, id: 'job-2' }
  await env.DB.batch([
    sql(
      env,
      'INSERT INTO shelves VALUES(?,?,?,?)',
      profile,
      secondJob.id,
      'for-you',
      JSON.stringify([pick1]),
    ),
    sql(
      env,
      'INSERT INTO shelves VALUES(?,?,?,?)',
      profile,
      secondJob.id,
      'because',
      JSON.stringify([recent]),
    ),
  ])
  const step2 = await explainShelves(explainEnv, secondJob)
  expect(prompts).toHaveLength(1)
  expect(step2.done).toBe(true)
  await env.DB.batch(step2.writes)
  expect(
    await sql(
      env,
      "SELECT picks->>'$[0].reason' reason FROM shelves WHERE profile=? AND version=? AND row='because'",
      profile,
      secondJob.id,
    ).first<string>('reason'),
  ).toBe(explanationOptions(recent.reason)[1])

  // Exhaust AI quota and confirm workflow still completes with deterministic fallback and TV endpoint makes 0 AI calls
  await sql(
    env,
    'INSERT OR REPLACE INTO ai_usage(utc_day,charged_micro) VALUES(?,?)',
    utc,
    AI_DAILY_NEURONS * 1e6,
  ).run()
  const tvToken = 'c'.repeat(43)
  await sql(
    env,
    'UPDATE profiles SET active=?,token=?,semantic=1 WHERE id=?',
    jobId,
    await digest(tvToken),
    profile,
  ).run()

  expect(await embed(explainEnv, ['test'])).toBeNull()
  const fallback = await explainShelves(explainEnv, job)
  expect(fallback.done).toBe(true)
  if (fallback.writes.length) await env.DB.batch(fallback.writes)
  expect(await reasons('explore')).toBe(pick2.reason)
  expect(prompts).toHaveLength(1)
  const tvCallsBefore = prompts.length
  const catalogRes = await worker.fetch(
    new Request(`https://example.test/a/${tvToken}/catalog/movie/for-you.json`),
    explainEnv,
  )
  expect(catalogRes.status).toBe(200)
  expect(((await catalogRes.json()) as { metas: unknown[] }).metas).toHaveLength(1)
  expect(prompts).toHaveLength(tvCallsBefore)
})

it('keeps ranker evidence stable over checkpoints and bounds explanation work per row', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const profile = 'explain-paged'
  const job = { id: 'version', profile } as Job
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,preferences,next_due) VALUES(?,?,?,0)',
    profile,
    profile,
    JSON.stringify(defaults),
  ).run()
  const rows = Array.from({ length: 6 }, (_, row) =>
    Array.from({ length: 8 }, (_, i) => ({
      ...fixtureMovie(2001 + row * 8 + i),
      reason: 'Like “Silver Frequency”, this film explores radio silence.',
    })),
  )
  await env.DB.batch(
    rows.map((picks, i) =>
      sql(env, 'INSERT INTO shelves VALUES(?,?,?,?)', profile, job.id, String(i), JSON.stringify(picks)),
    ),
  )
  await sql(
    env,
    `INSERT INTO explanations(profile,id,evidence,reason,created)
      SELECT ?,value,'old','old',? FROM json_each(?)`,
    profile,
    now - 31 * day,
    JSON.stringify(Array.from({ length: 60 }, (_, i) => String(i))),
  ).run()
  const calls: number[] = []
  const e: Env = {
    ...env,
    FIXTURES: undefined,
    AI: {
      run: async (_: string, body: { messages: { content: string }[] }) => {
        const cards = JSON.parse(body.messages[1].content) as { id: string }[]
        calls.push(cards.length)
        const items = cards.map(({ id }) => ({ id, choice: 1 }))
        // Duplicate responses cannot override a caption.
        if (calls.length === 1) items.push({ id: '0', choice: 0 })
        return { response: { items } }
      },
    } as unknown as Ai,
  }
  const first = await explainShelves(e, job)
  expect(first.done).toBe(false)
  expect(calls).toEqual([8, 8, 8])
  await env.DB.batch(first.writes)
  const page = async (row: string) =>
    JSON.parse(
      (await sql(
        env,
        'SELECT picks FROM shelves WHERE profile=? AND version=? AND row=?',
        profile,
        job.id,
        row,
      ).first<string>('picks')) ?? '[]',
    ) as SavedPick[]
  expect((await page('0'))[1].reason).toBe(rows[0][1].reason)
  const last = await explainShelves(e, job, first.nextOffset)
  expect(last.done).toBe(true)
  expect(calls).toEqual([8, 8, 8, 6])
  await env.DB.batch(last.writes)
  const picks = await page('0')
  expect(picks[0].reason).toBe(rows[0][0].reason)
  expect(picks[1].reason).toBe(explanationOptions(rows[0][1].reason)[1])
  expect(picks[5].reason).toBe(rows[0][5].reason)
  expect((await page('5'))[4].reason).toBe(explanationOptions(rows[5][4].reason)[1])
  expect(
    await sql(
      env,
      "SELECT count(*) n FROM explanations WHERE profile=? AND evidence='old'",
      profile,
    ).first<number>('n'),
  ).toBe(10)
})

it('preserves existing pre-hybrid profile state, excludes rated+watched titles, and finishes full refresh when AI fails', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const profile = 'legacy-profile'
  const tvToken = 'd'.repeat(43)
  await sql(
    env,
    'INSERT INTO profiles(id,recovery,token,preferences,next_due,semantic) VALUES(?,?,?,?,0,0)',
    profile,
    'legacy-rec',
    await digest(tvToken),
    JSON.stringify({ ...defaults, exposeFavorite: false }),
  ).run()

  const queue: Payload[] = []
  const m1 = movieWithPlot(1, 'A classic drama.')
  await sql(
    env,
    'INSERT INTO ratings(profile,id,source,score,date,kind) VALUES(?,?,?,?,?,?)',
    profile,
    m1.id,
    'csv',
    10,
    '2025-01-01',
    'movie',
  ).run()

  const failingAiEnv = {
    ...env,
    FIXTURES: 'local',
    REFRESH_WORKFLOW: { create: async ({ params }: { params: Payload }) => queue.push(params) },
  } as unknown as Env

  const agg = emptyAggregate()
  update(agg, m1, 10)
  const localRank = rank(agg, [m1, fixtureMovie(2001)], [{ movie: m1, score: 10 }], defaults, now)
  expect(localRank.rows['for-you'].some((x) => x.id === m1.id)).toBe(false)

  // Dispatch and run workflow checkpoints in fixture mode to verify full compatibility and preserved TV link
  const job = crypto.randomUUID()
  const owner = crypto.randomUUID()
  await sql(env, 'INSERT INTO jobs(id,profile,revision,phase,owner) VALUES(?,?,?,?,?)', job, profile, 0, 'match', owner).run()
  await sql(env, 'UPDATE profiles SET fixture=1 WHERE id=?', profile).run()
  queue.push({ job, owner })
  while (queue.length) {
    const payload = queue.shift()
    if (!payload) break
    await Reflect.apply(RefreshWorkflow.prototype.run, { env: failingAiEnv }, [
      { payload },
      { do: async (_name: string, ...args: unknown[]) => (args.at(-1) as () => Promise<unknown>)() },
    ])
  }
  const doneProfile = await sql(env, 'SELECT active,semantic,error FROM profiles WHERE id=?', profile).first<{
    active: string | null
    semantic: number
    error: string | null
  }>()
  expect(doneProfile?.active).toBeTruthy()
  expect(doneProfile?.semantic).toBe(0)
  expect(doneProfile?.error).toBeNull()
})
