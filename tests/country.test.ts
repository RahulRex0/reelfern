import { expect, it } from 'vitest'
import { emptyAggregate, rank, scoreBatch, selectSpecificRows } from '../src/engine'
import { matchesCountry } from '../src/engine/country'
import { fixtureMovie } from '../src/engine/fixtures'
import { prepareRankingPools } from '../src/engine/pools'
import { calibrate } from '../src/engine/semantic'
import { countryCodes, defaults, type Preferences } from '../src/shared/types'

const clock = {
  ...fixtureMovie(12),
  name: 'The House with a Clock in Its Walls',
  language: 'en',
  origins: ['CA', 'IN', 'US'],
  countries: ['IN', 'US'],
}

it('keeps language-only films out of sparse and empty country rows, including the primary row', () => {
  const prefs: Preferences = {
    ...defaults,
    regions: ['country-IN', 'lang-ml', 'country-CA'],
    rows: ['language', 'lang-ml', 'country-CA'],
  }
  const films = ['IN', 'IN', 'CA', 'IN', 'IN'].map((code, i) => ({
    ...fixtureMovie(i + 1),
    language: 'ml',
    origins: [code],
  }))
  const scored = scoreBatch(emptyAggregate(), films, [])
  scored.items.forEach((item, i) => {
    item.affinity = i === 4 ? -1 : 1
  })
  const ids = films.map((m) => m.tmdb)
  const pools = prepareRankingPools(
    scored.items,
    new Map([
      ['country-IN', { ids: [ids[0], ids[3], ids[4]], added: ids.slice(3) }],
      ['country-CA', { ids: [], added: [] }],
    ]),
  )
  const { rows } = selectSpecificRows(
    { ...pools, mode: 'personalized' },
    prefs,
    Date.UTC(2026, 11, 14),
    prefs.rows,
  )
  expect(rows.language?.map((m) => m.id).sort()).toEqual([films[0].id, films[3].id])
  expect(rows['lang-ml']?.map((m) => m.id).sort()).toEqual(films.slice(0, 3).map((m) => m.id))
  expect(rows['country-CA']).toEqual([])
})

it('calibrates a co-production independently in both countries and the shared pool', () => {
  const films = [['FR', 'CA'], ['FR'], ['CA'], ['IN']].map((origins, i) => ({
    ...fixtureMovie(i + 1),
    language: 'fr',
    origins,
    countries: origins,
  }))
  const raw = scoreBatch(emptyAggregate(), films, []).items.map((item, i) => ({
    ...item,
    affinity: 0.1 + i / 10,
    semantic: [0.5, 0.9, 0.1, 0.2][i],
    reliability: 1,
  }))
  const ids = films.map((m) => m.tmdb)
  const { items, countryItems, semantic } = prepareRankingPools(
    structuredClone(raw),
    new Map([
      ['country-FR', { ids: [ids[0], ids[1], ids[3]], added: [ids[1]] }],
      ['country-CA', { ids: [ids[0], ids[2]], added: [ids[2]] }],
    ]),
  )
  expect(semantic).toBe(true)
  for (const [index, group] of [
    [1, countryItems.get('country-FR')],
    [2, countryItems.get('country-CA')],
    [3, items],
  ] as const) {
    const expected = structuredClone([raw[0], raw[index]])
    calibrate(expected)
    expect(group).toEqual(expected)
  }
})

it('keeps the English-language co-production in the US row regardless of TMDB origin order', () => {
  for (const origins of [clock.origins, [...clock.origins].reverse()]) {
    const rows = rank(
      emptyAggregate(),
      [{ ...clock, origins }],
      [],
      {
        ...defaults,
        regions: ['country-IN', 'country-CA', 'country-US', 'lang-en'],
        rows: ['language', 'country-CA', 'country-US', 'lang-en', 'for-you'],
      },
      Date.UTC(2026, 11, 14),
    ).rows
    expect(rows.language).toEqual([])
    expect(rows['country-CA']).toEqual([])
    for (const row of ['country-US', 'lang-en', 'for-you'] as const)
      expect(rows[row].map((m) => m.id)).toEqual([clock.id])
  }
})

it('retains every single origin regardless of language and never adds a production-only country', () => {
  for (const code of countryCodes) {
    const other = code === 'US' ? 'KR' : 'US'
    const film = { origins: [code], countries: [other], language: '' }
    expect(matchesCountry(film, code)).toBe(true)
    expect(matchesCountry(film, other)).toBe(false)
    expect(matchesCountry({ ...film, origins: [code, other] }, code)).toBe(false)
  }
})

it('keeps local and shared languages in international productions across regions', () => {
  for (const [country, languages] of Object.entries({
    IN: 'ml ta hi te kn mr as ur bn pa gu',
    KR: 'ko',
    JP: 'ja',
    FR: 'fr',
    DE: 'de',
    BR: 'pt',
    MX: 'es',
    ES: 'es ca eu',
    BE: 'fr nl de',
    CH: 'de fr it rm',
    HK: 'zh cn',
    SG: 'zh ta ms',
    NG: 'yo ig',
    NO: 'no nb nn',
    NZ: 'mi',
    EG: 'ar',
    KE: 'sw',
    LK: 'ta si',
    PK: 'ur pa',
  })) {
    const origins = [country, 'US']
    for (const language of languages.split(' ')) {
      const film = { origins, countries: origins, language }
      expect(matchesCountry(film, country), `${country}/${language}`).toBe(true)
      expect(matchesCountry(film, 'US'), `US/${language}`).toBe(false)
    }
  }
  const origins = ['CA', 'FR']
  const french = { origins, language: 'fr', countries: origins }
  expect(matchesCountry(french, 'CA')).toBe(true)
  expect(matchesCountry(french, 'FR')).toBe(true)
})

it('rejects incidental origins even when the production credit lists them first', () => {
  for (const country of ['IN', 'DE', 'FR', 'MX', 'JP', 'KR', 'BR']) {
    const origins = [country, 'GB']
    const film = { origins, countries: origins, language: 'en' }
    expect(matchesCountry(film, country)).toBe(false)
    expect(matchesCountry(film, 'GB')).toBe(true)
  }
})

it('handles legacy snapshots, missing language, and a production list with no matching language', () => {
  expect(matchesCountry({ ...clock, origins: undefined }, 'IN')).toBe(false)
  expect(matchesCountry({ ...clock, origins: [] }, 'US')).toBe(false)
  expect(matchesCountry({ ...clock, language: 'xx' }, 'IN')).toBe(false)
  expect(matchesCountry({ ...clock, language: 'ml', countries: ['US'] }, 'IN')).toBe(true)
})
