import type { ScoredBatch } from './index'
import { matchesCountry } from './country'
import { calibrate } from './semantic'

// ids includes overlaps. Only added IDs entered the work queue exclusively
// through country discovery and must be removed from the general pool.
export type CountrySnapshot = { ids: number[]; added: number[] }

export function prepareRankingPools(
  all: ScoredBatch['items'],
  countries: ReadonlyMap<string, CountrySnapshot>,
) {
  const countryItems = new Map<string, ScoredBatch['items']>()
  if (!countries.size) return { items: all, countryItems, semantic: calibrate(all) }

  const byId = new Map(all.map((item) => [item.movie.tmdb, item]))
  const added = new Set<number>()
  let semantic = false
  for (const [region, snapshot] of countries) {
    for (const id of snapshot.added) added.add(id)
    const code = region.slice('country-'.length)
    // Calibration mutates affinities. Each country needs its own copy of a
    // co-production, even when it also belongs to the general pool.
    const group = snapshot.ids.flatMap((id) => {
      const item = byId.get(id)
      return item && matchesCountry(item.movie, code) ? [{ ...item }] : []
    })
    if (calibrate(group)) semantic = true
    countryItems.set(region, group)
  }
  const items = all.filter(({ movie }) => !added.has(movie.tmdb))
  if (calibrate(items)) semantic = true
  return { items, countryItems, semantic }
}
