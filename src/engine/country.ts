import type { Movie } from '../shared/types'

// Intl's likely subtags give one default language per territory and one default
// territory per language. Supplement both directions for shared and regional
// languages. These are film catalog choices, not a list of official languages.
const additionalLanguages: Record<string, string> = {
  AF: 'uz tk',
  AS: 'en',
  AW: 'es',
  AZ: 'ru',
  BA: 'hr sr',
  BE: 'fr de',
  BO: 'qu',
  BQ: 'nl',
  BW: 'tn',
  CA: 'fr',
  CF: 'fr',
  CH: 'fr it',
  CM: 'en',
  CN: 'cn mn',
  CW: 'nl',
  CY: 'tr',
  DJ: 'ar so aa',
  EC: 'qu',
  EE: 'ru',
  ER: 'ar',
  ES: 'oc',
  FI: 'sv se',
  FJ: 'hi',
  FR: 'eu ca',
  GB: 'ga',
  GH: 'en',
  GL: 'da',
  GQ: 'fr pt',
  HK: 'cn',
  HT: 'fr',
  ID: 'ms',
  IL: 'ar yi',
  IN: 'bn bo ne sd ur',
  IQ: 'ku',
  IR: 'az ku',
  IT: 'de fr sl',
  KE: 'en',
  KG: 'ru',
  KM: 'fr',
  LK: 'ta',
  LS: 'en',
  LU: 'de',
  LV: 'ru',
  MD: 'ru',
  ME: 'bs hr sq',
  MG: 'fr',
  MK: 'sq',
  MO: 'cn pt',
  MP: 'ch',
  MT: 'en',
  MU: 'en',
  MY: 'zh cn ta',
  NA: 'en',
  NE: 'fr',
  PE: 'ay',
  PG: 'en',
  PH: 'en',
  PK: 'pa ps',
  PW: 'en',
  PY: 'es',
  RS: 'hu',
  RW: 'en fr sw',
  SC: 'en',
  SE: 'fi se',
  SG: 'ms ta zh cn',
  SJ: 'no nn',
  SN: 'fr',
  SO: 'ar',
  SS: 'en',
  SZ: 'ss',
  TD: 'fr',
  TJ: 'ru',
  TK: 'en',
  TV: 'en',
  TW: 'cn',
  UA: 'ru',
  UG: 'en',
  VU: 'en fr',
  WS: 'en',
  ZW: 'en',
}
const defaultLanguages = new Map<string, string>()
const defaultCountries = new Map<string, string | undefined>()

function localLanguage(language: string, country: string) {
  if (!/^[a-z]{2}$/.test(language) || !/^[A-Z]{2}$/.test(country)) return false
  if (!defaultLanguages.has(country))
    defaultLanguages.set(country, new Intl.Locale(`und-${country}`).maximize().language)
  if (!defaultCountries.has(language))
    defaultCountries.set(language, new Intl.Locale(language).maximize().region)
  return (
    defaultLanguages.get(country) === language ||
    defaultCountries.get(language) === country ||
    additionalLanguages[country]?.split(' ').includes(language) === true
  )
}

export function matchesCountry(movie: Pick<Movie, 'origins' | 'countries' | 'language'>, country: string) {
  const { language } = movie
  const countries = movie.countries ?? []
  const origins = movie.origins ?? countries
  if (!origins.includes(country)) return false
  // A single origin is unambiguous, even for minority-language and silent films.
  if (origins.every((code) => code === country)) return true
  if (!localLanguage(language, country)) return false
  // TMDB's origin list is unordered. When several origins share the language,
  // prefer those also credited for production, if any.
  return (
    countries.includes(country) ||
    !origins.some((code) => countries.includes(code) && localLanguage(language, code))
  )
}
