import { dot, features, meaningful } from '../engine/scoring'
import type { ScoredBatch } from '../engine'
import { aiEnabled, EXPLAIN_MODEL, explain, recordCache } from '../providers/ai'
import type { Movie, SavedPick } from '../shared/types'
import { day, sql, type Job } from './common'

export const EXPLAIN_PROMPT_VERSION = '1'
const BATCH_SIZE = 4
const MAX_BATCHES_PER_STEP = 5
const MAX_WORDS = 60
const MIN_WORDS = 10

type Role = 'match' | 'because' | 'explore' | 'directors'
type RefMovie = { id: string; title: string; score?: number; x: Record<string, number>; directors: string[] }
type EvidenceItem = {
  key: string
  id: string
  evidence: string
  role: Role
  movie?: Movie
  pick: SavedPick
  refs: { id: string; title: string; score?: number }[]
  shared: string[]
  semantic: boolean
}

const responseSchema = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['id', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['items'],
  additionalProperties: false,
}

function roleForRow(row: string): Role {
  if (row === 'because') return 'because'
  if (row === 'explore') return 'explore'
  if (row === 'directors') return 'directors'
  return 'match'
}

function traitLabel(key: string): string {
  const index = key.indexOf(':')
  const field = key.slice(0, index)
  const value = key.slice(index + 1)
  if (field === 'director') return `director ${value}`
  if (field === 'cast') return `actor ${value}`
  return value
}

async function hashText(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

export async function buildEvidenceKey(input: {
  role: Role
  semantic: boolean
  refs: { id: string; score?: number }[]
  shared: string[]
  directors?: string[]
}) {
  return hashText(
    JSON.stringify({
      model: EXPLAIN_MODEL,
      prompt: EXPLAIN_PROMPT_VERSION,
      ...input,
    }),
  )
}

export function validateExplanation(
  raw: unknown,
  item: {
    role: Role
    title: string
    refs: { title: string }[]
    directors: string[]
    genres: string[]
    shared: string[]
  },
): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.replace(/\s+/g, ' ').trim()
  if (text.length < 30 || text.length > 420) return null
  if (/[<>]|https?:\/\/|```|\bas an ai\b/i.test(text)) return null
  if (/\b(?:both are|shares?) (?:sequels?|prequels?|remakes?|reboots?)\b/i.test(text)) return null
  const words = text.split(/\s+/).filter(Boolean)
  if (words.length < MIN_WORDS || words.length > MAX_WORDS) return null
  if (
    item.role === 'explore' &&
    !/\b(?:stretch|explor\w*|beyond|comfort zone|different|change of pace|branch\w*|unusual|outside)\b/i.test(
      text,
    )
  )
    return null
  const allowed = [
    item.title,
    ...item.refs.map((r) => r.title),
    ...item.directors,
    ...item.genres,
    ...item.shared,
  ]
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  for (const match of text.matchAll(/["“]([^"”]{2,80})["”]/g)) {
    const quoted = match[1].trim().toLowerCase()
    if (!allowed.some((entry) => entry === quoted || entry.includes(quoted) || quoted.includes(entry)))
      return null
  }
  return text
}

const EXPLAIN_SYSTEM =
  'Write one concise 20-40 word movie recommendation explanation per item using ONLY the JSON facts provided. Reference provided refs when present, highlight meaningful thematic, narrative or stylistic fit, and avoid spoilers, invented titles, or weak sequel/generic genre filler. For role "exploratory", clearly frame it as an exploratory stretch beyond the viewer’s usual picks. Return JSON {"items":[{"id":"...","reason":"..."}]} with exact matching ids.'

function buildPrompt(batch: EvidenceItem[]): string {
  const payload = batch.map((item) => ({
    id: item.id,
    title: item.movie?.name ?? item.pick.name,
    year: (item.movie?.release ?? item.pick.release).slice(0, 4),
    role:
      item.role === 'explore'
        ? 'exploratory'
        : item.role === 'because'
          ? 'because_watched'
          : item.role === 'directors'
            ? 'director_match'
            : 'strong_match',
    genres: (item.movie?.genres ?? item.pick.genres).slice(0, 3),
    themes: (item.movie?.keywords ?? []).filter(meaningful).slice(0, 4),
    directors: (item.movie?.directors ?? []).slice(0, 2),
    overview: (item.movie?.overview ?? '').slice(0, 220),
    refs: item.refs.map((r) => (r.score ? `${r.title} (${r.score}/10)` : r.title)),
    shared: item.shared,
    fallback: item.pick.reason,
  }))
  return JSON.stringify(payload)
}

function selectSupport(
  movie: Movie | undefined,
  pick: SavedPick,
  role: Role,
  exemplars: RefMovie[],
  watches: RefMovie[],
) {
  if (!movie) return { refs: [] as { id: string; title: string; score?: number }[], shared: [] as string[] }
  const q = features(movie)
  const scorePool = (pool: RefMovie[]) =>
    pool
      .map((ref) => {
        const sim = dot(q, ref.x)
        const overlap = Object.keys(q).filter(
          (k) => ref.x[k] && /^(director|keyword|cast|genre):/.test(k),
        )
        return { ref, weight: (ref.score ? ref.score - 5 : 2) * sim, overlap }
      })
      .filter((entry) => entry.overlap.length > 0 && entry.weight > 0)
      .sort((a, b) => b.weight - a.weight || a.ref.id.localeCompare(b.ref.id))

  const matchedExemplars = scorePool(exemplars)
  const matchedWatches = scorePool(watches)
  const primary =
    role === 'because'
      ? matchedWatches.length
        ? matchedWatches
        : matchedExemplars
      : role === 'directors'
        ? matchedExemplars.filter((e) => e.ref.directors.some((d) => movie.directors.includes(d)))
        : matchedExemplars.length
          ? matchedExemplars
          : matchedWatches

  const refs = primary.slice(0, 2).map((e) => ({
    id: e.ref.id,
    title: e.ref.title,
    ...(e.ref.score ? { score: e.ref.score } : {}),
  }))
  if (role === 'match' && pick.reason.includes('recent watches') && matchedWatches[0]) {
    const watch = matchedWatches[0].ref
    if (!refs.some((r) => r.id === watch.id)) refs.push({ id: watch.id, title: watch.title })
  }
  const sharedKeys = new Set<string>()
  for (const entry of primary.slice(0, 2)) {
    for (const k of entry.overlap) {
      if (sharedKeys.size >= 4) break
      sharedKeys.add(traitLabel(k))
    }
  }
  return { refs, shared: [...sharedKeys] }
}

export async function explainShelves(
  env: Env,
  j: Job,
  offset = 0,
): Promise<{ done: boolean; nextOffset?: number; writes: D1PreparedStatement[]; writeCost: number }> {
  if (!aiEnabled(env)) return { done: true, writes: [], writeCost: 0 }
  const [shelfRes, batchRes, exemplarRes, watchRes] = await env.DB.batch([
    sql(
      env,
      "SELECT row,picks FROM shelves WHERE profile=? AND version=? AND substr(row,1,1)<>'_' ORDER BY row",
      j.profile,
      j.id,
    ),
    sql(
      env,
      "SELECT picks FROM shelves WHERE profile=? AND version=? AND substr(row,1,1)='_' ORDER BY CAST(substr(row,2) AS INTEGER)",
      j.profile,
      j.id,
    ),
    sql(
      env,
      'SELECT movie,score FROM contributions WHERE profile=? AND score>=7 ORDER BY score DESC,id LIMIT 12',
      j.profile,
    ),
    sql(
      env,
      `SELECT m.data FROM history_watches w JOIN movies m ON m.id=w.id
       WHERE w.profile=? AND w.id IS NOT NULL AND m.data IS NOT NULL
       ORDER BY w.watched_at DESC,w.id LIMIT 5`,
      j.profile,
    ),
  ])
  const shelves = (shelfRes.results as { row: string; picks: string }[]).map((r) => ({
    row: r.row,
    picks: JSON.parse(r.picks) as SavedPick[],
  }))
  const movieIds = [...new Set(shelves.flatMap((s) => s.picks.map((p) => p.id)))]
  if (!movieIds.length) return { done: true, writes: [], writeCost: 0 }

  const [movieRes, cachedRes] = await env.DB.batch([
    sql(env, 'SELECT id,data FROM movies WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(movieIds)),
    sql(
      env,
      'SELECT id,evidence,reason FROM explanations WHERE profile=? AND id IN (SELECT value FROM json_each(?))',
      j.profile,
      JSON.stringify(movieIds),
    ),
  ])
  const movieById = new Map(
    (movieRes.results as { id: string; data: string | null }[])
      .filter((r) => r.data)
      .map((r) => [r.id, JSON.parse(r.data as string) as Movie]),
  )
  const semanticById = new Map<string, boolean>()
  for (const b of batchRes.results as { picks: string }[]) {
    for (const item of (JSON.parse(b.picks) as ScoredBatch).items)
      semanticById.set(item.movie.id, item.semantic !== undefined)
  }
  const toRef = (movie: Movie, score?: number): RefMovie => ({
    id: movie.id,
    title: movie.name,
    score,
    x: features(movie),
    directors: movie.directors,
  })
  const exemplars = (exemplarRes.results as { movie: string; score: number }[]).map((r) =>
    toRef(JSON.parse(r.movie) as Movie, r.score),
  )
  const watches = (watchRes.results as { data: string }[]).map((r) => toRef(JSON.parse(r.data) as Movie))

  const cachedMap = new Map<string, string>()
  for (const r of cachedRes.results as { id: string; evidence: string; reason: string }[])
    cachedMap.set(`${r.id}:${r.evidence}`, r.reason)

  const unique = new Map<string, EvidenceItem>()
  const slotKeys = new Map<string, string>()
  for (const shelf of shelves) {
    const role = roleForRow(shelf.row)
    for (const pick of shelf.picks) {
      const movie = movieById.get(pick.id)
      const semantic = semanticById.get(pick.id) ?? false
      const { refs, shared } = selectSupport(movie, pick, role, exemplars, watches)
      const evidence = await buildEvidenceKey({
        role,
        semantic,
        refs: refs.map(({ id, score }) => (score ? { id, score } : { id })),
        shared,
        ...(role === 'directors' ? { directors: movie?.directors ?? [] } : {}),
      })
      const key = `${pick.id}:${evidence}`
      slotKeys.set(`${shelf.row}:${pick.id}`, key)
      if (!unique.has(key))
        unique.set(key, { key, id: pick.id, evidence, role, movie, pick, refs, shared, semantic })
    }
  }

  const allItems = [...unique.values()].sort((a, b) => a.key.localeCompare(b.key))
  const uncached = allItems.filter((item) => !cachedMap.has(item.key))
  if (offset === 0) await recordCache(env, 'explain', allItems.length - uncached.length, uncached.length)

  const window = allItems.slice(offset).filter((item) => !cachedMap.has(item.key))
  const target = window.slice(0, BATCH_SIZE * MAX_BATCHES_PER_STEP)
  const newReasons = new Map<string, string>()
  let stopped = false

  for (let i = 0; i < target.length; i += BATCH_SIZE) {
    const batch = target.slice(i, i + BATCH_SIZE)
    const maxTokens = Math.min(2048, batch.length * 90 + 80)
    const result = await explain(env, buildPrompt(batch), responseSchema, maxTokens, EXPLAIN_SYSTEM)
    if (!result) {
      stopped = true
      break
    }
    const items = Array.isArray((result as { items?: unknown }).items)
      ? ((result as { items: { id?: unknown; reason?: unknown }[] }).items)
      : []
    const byId = new Map<string, string>()
    for (const entry of items) {
      if (typeof entry?.id === 'string' && typeof entry?.reason === 'string' && !byId.has(entry.id))
        byId.set(entry.id, entry.reason)
    }
    for (const item of batch) {
      const valid = validateExplanation(byId.get(item.id), {
        role: item.role,
        title: item.movie?.name ?? item.pick.name,
        refs: item.refs,
        directors: item.movie?.directors ?? [],
        genres: item.movie?.genres ?? item.pick.genres,
        shared: item.shared,
      })
      if (valid) {
        newReasons.set(item.key, valid)
        cachedMap.set(item.key, valid)
      }
    }
  }

  const writes: D1PreparedStatement[] = []
  let writeCost = 0
  const now = Date.now()
  for (const [key, reason] of newReasons) {
    const item = unique.get(key)
    if (!item) continue
    writes.push(
      sql(
        env,
        'INSERT OR REPLACE INTO explanations(profile,id,evidence,reason,created) VALUES(?,?,?,?,?)',
        j.profile,
        item.id,
        item.evidence,
        reason,
        now,
      ),
    )
    writeCost++
  }
  for (const shelf of shelves) {
    let changed = false
    const updated = shelf.picks.map((pick) => {
      const key = slotKeys.get(`${shelf.row}:${pick.id}`)
      const reason = key ? cachedMap.get(key) : undefined
      if (reason && reason !== pick.reason) {
        changed = true
        return { ...pick, reason }
      }
      return pick
    })
    if (changed) {
      writes.push(
        sql(
          env,
          'INSERT OR REPLACE INTO shelves VALUES(?,?,?,?)',
          j.profile,
          j.id,
          shelf.row,
          JSON.stringify(updated),
        ),
      )
      writeCost++
    }
  }

  const lastProcessed = target.at(-1)
  const nextOffset =
    !stopped && lastProcessed ? allItems.findIndex((item) => item.key === lastProcessed.key) + 1 : allItems.length
  const done = stopped || nextOffset >= allItems.length || !window.slice(target.length).length
  if (done) {
    writes.push(sql(env, 'DELETE FROM explanations WHERE profile=? AND created<?', j.profile, now - 30 * day))
    writeCost++
  }
  return { done, nextOffset: done ? undefined : nextOffset, writes, writeCost }
}
