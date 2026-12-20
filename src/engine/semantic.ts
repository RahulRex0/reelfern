import type { Movie } from '../shared/types'
import { meaningful } from './scoring'

const utf8Encoder = new TextEncoder()
function sliceUtf8(text: string, maxBytes: number): string {
  const clipped = text.slice(0, 1300)
  if (utf8Encoder.encode(clipped).byteLength <= maxBytes) return clipped
  let lo = 0
  let hi = clipped.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (utf8Encoder.encode(clipped.slice(0, mid)).byteLength <= maxBytes) lo = mid
    else hi = mid - 1
  }
  if (lo > 0 && clipped.charCodeAt(lo - 1) >= 0xd800 && clipped.charCodeAt(lo - 1) <= 0xdbff) lo--
  return clipped.slice(0, lo)
}

// The text contains public film metadata only. The rating, watch times and
// membership in any particular profile never enter the embedding request.
export function movieText(m: Movie) {
  return sliceUtf8(
    `title: ${m.name} | text: ${m.overview ?? ''} Genres: ${m.genres.join(', ')}. Themes: ${m.keywords.filter(meaningful).join(', ')}.`,
    2400,
  )
}
export async function movieSignature(m: Movie) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(movieText(m)))
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
}
export function unit(x: number[]) {
  const length = Math.hypot(...x)
  return length > 0 && Number.isFinite(length) ? x.map((v) => v / length) : []
}
// D1 returns blobs as arrays of numbers. Base64 keeps the JSON transport
// compact and a second normalization on read corrects quantization drift.
export function pack(x: number[]) {
  const v = unit(x)
  if (!v.length || v.length > 1024) throw new Error('Invalid movie embedding')
  return btoa(String.fromCharCode(...v.map((n) => Math.round(n * 127) + 128)))
}
export function unpack(value: string) {
  try {
    // A scoring page can contain 180 Qwen vectors. Decode and normalize
    // in one buffer instead of copying each 1,024-element array twice.
    const bytes = atob(value)
    if (bytes.length > 1024) return []
    const vector = new Array<number>(bytes.length)
    let squares = 0
    for (let i = 0; i < bytes.length; i++) {
      const n = bytes.charCodeAt(i) - 128
      vector[i] = n
      squares += n * n
    }
    if (!squares) return []
    const length = Math.sqrt(squares)
    for (let i = 0; i < vector.length; i++) vector[i] /= length
    return vector
  } catch {
    return []
  }
}
type Center = { vector: number[]; weight: number }
export type Taste = { sum: number[]; mass: number; count: number; total: number; centers?: Center[] }
export const emptyTaste = (): Taste => ({ sum: [], mass: 0, count: 0, total: 0 })
export function includeRating(t: Taste, x: number[], rating: number, base: number) {
  t.total++
  if (!x.length || (t.sum.length && x.length !== t.sum.length)) return
  if (!t.sum.length) t.sum = Array(x.length).fill(0)
  const weight = rating - base
  t.mass += Math.abs(weight)
  t.count++
  for (let i = 0; i < x.length; i++) t.sum[i] += x[i] * weight
}
// Build a bounded set of spherical clusters from balanced representatives,
// independently of D1 page order. Every matched rating already participates
// in the signed sum, including films outside this representative sample.
export function centerTaste(t: Taste, examples: { score: number; embedding: number[] }[]) {
  const centers: Center[] = []
  for (const { score, embedding } of examples) {
    if (score < 7 || !embedding.length || embedding.length !== t.sum.length) continue
    const x = unit(embedding)
    if (!x.length) continue
    const weight = score - 6
    let best = centers[0],
      near = -Infinity
    for (const center of centers) {
      const sim = similarity(center.vector, x)
      if (sim > near) {
        best = center
        near = sim
      }
    }
    if (near < 0.93 && centers.length < 6) centers.push({ vector: x, weight })
    else if (best && near > 0.35) {
      best.vector = unit(best.vector.map((v, i) => v * best.weight + x[i] * weight))
      best.weight += weight
    }
  }
  t.centers = centers
}
export function similarity(a: number[], b: number[]) {
  if (a.length !== b.length) return 0
  let value = 0
  for (let i = 0; i < a.length; i++) value += a[i] * b[i]
  return value
}
export const DEFAULT_SEMANTIC_WEIGHT = 0.25
export function semanticAffinity(t: Taste, x: number[]) {
  if (!t.mass || !x.length || t.sum.length !== x.length || !t.total || t.count / t.total < 0.6)
    return undefined
  const signed = similarity(t.sum, x) / t.mass
  if (signed <= 0 || !t.centers?.length) return signed
  const local = Math.max(...t.centers.map((c) => similarity(c.vector, x)))
  return 0.75 * signed + 0.25 * local
}
// Center the semantic channel against this exact candidate set. This removes
// the offset that even unrelated plots can share. Match the metadata spread
// before mixing, with shrinkage for very small or flat samples.
export function calibrate(
  items: {
    affinity: number
    semantic?: number
    coverage?: number
    reliability?: number
    semanticLift?: number
  }[],
  weight = DEFAULT_SEMANTIC_WEIGHT,
) {
  const values = items.filter((i) => Number.isFinite(i.affinity) && Number.isFinite(i.semantic))
  const eligible = values.filter((i) => i.affinity >= 0)
  if (eligible.length < 2 || values.length < 2 || !Number.isFinite(weight) || weight <= 0) return false
  const stats = (x: number[]) => {
    const mean = x.reduce((a, b) => a + b, 0) / x.length
    return { mean, sd: Math.sqrt(x.reduce((a, b) => a + (b - mean) ** 2, 0) / x.length) }
  }
  const meta = stats(eligible.map((i) => i.affinity)),
    semantic = stats(values.map((i) => i.semantic ?? 0))
  if (semantic.sd < 1e-7) return false
  let applied = false
  for (const item of values) {
    const z = Math.max(-3, Math.min(3, ((item.semantic ?? 0) - semantic.mean) / Math.max(0.005, semantic.sd)))
    const calibrated = meta.mean + z * Math.max(0.025, meta.sd)
    const confidence = (Math.min(1, values.length / 16) * values.length) / items.length
    const w =
      Math.min(1, weight) *
      Math.min(1, Math.max(0, item.coverage ?? 1)) *
      confidence *
      (item.reliability ?? 1)
    if (!w) continue
    const combined = (1 - w) * item.affinity + w * calibrated
    // A disliked candidate must remain ineligible after every blend.
    const before = item.affinity
    if (before >= 0) {
      item.affinity = combined
      item.semanticLift = combined - before
      applied = true
    }
  }
  return applied
}
