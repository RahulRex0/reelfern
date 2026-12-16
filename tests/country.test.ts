import { expect, it } from 'vitest'
import { emptyAggregate, rank } from '../src/engine'
import { matchesCountry } from '../src/engine/country'
import { fixtureMovie } from '../src/engine/fixtures'
import { countryCodes, defaults } from '../src/shared/types'

const clock = {
  ...fixtureMovie(12),
  name: 'The House with a Clock in Its Walls',
  language: 'en',
  origins: ['CA', 'IN', 'US'],
  countries: ['IN', 'US'],
}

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
