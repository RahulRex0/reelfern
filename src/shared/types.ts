export const ROWS = {
  'for-you': 'For You',
  because: 'Because You Watched…',
  'hidden-gems': 'Hidden Gems',
  'new-releases': 'New Releases for You',
  directors: 'From Your Favourite Directors',
  language: 'Regional Movies',
  explore: 'Outside Your Comfort Zone',
} as const
export type RegionId = `lang-${string}` | `country-${string}`
export type RowId = keyof typeof ROWS | RegionId
export interface Movie {
  id: string
  tmdb: number
  name: string
  poster: string
  release: string
  genres: string[]
  keywords: string[]
  directors: string[]
  cast: string[]
  language: string
  countries: string[]
  origins?: string[]
  runtime: number
  popularity: number
  votes: number
  voteAverage?: number
  watchedAt?: number
  directorIds?: number[]
  collection?: string
  overview?: string
  semanticKey?: string
  status?: string
  homeRelease?: string
  theatricalRelease?: string
  premiereOnly?: boolean
  performanceRecording?: boolean
}
export interface Preferences {
  regions?: RegionId[]
  // Profiles saved before regional catalogs stored a single language instead.
  language?: string
  exploration: number
  exposeFavorite: boolean
  rows: RowId[]
}
export const defaults: Preferences = {
  regions: [],
  exploration: 30,
  exposeFavorite: true,
  rows: (Object.keys(ROWS) as RowId[]).filter((row) => row !== 'directors' && row !== 'language'),
}
export interface PickMovie extends Movie {
  reason: string
  affinity: number
}
export type SavedPick = Pick<PickMovie, 'id' | 'name' | 'poster' | 'release' | 'genres' | 'reason'>
export interface SearchResult {
  tmdb: number
  id?: string
  name: string
  poster: string
  release: string
  language: string
  overview: string
}
export interface PopularResponse {
  movies: SearchResult[]
  refreshAt: number
  nextCursor: number
  hasMore: boolean
  excluded: number[]
}
export type Kind = 'movie' | 'series' | 'episode' | 'other'
export interface Rating {
  id: string
  score: number
  date: string
  kind: Kind
}
export interface LibraryItem {
  id: string
  score: number | null
  date: string | null
  kind: Kind
  source: string | null
  nuvio?: boolean
  stremio?: boolean
  trakt?: boolean
  letterboxd?: boolean
  diaryAt?: number | null
  /** Includes ratings and imported or synced history. Only manualWatched is editable. */
  watched: boolean
  manualWatched?: boolean
  watchedAt?: number | null
  hidden: boolean
  name?: string | null
  pending: boolean
}
export interface HistoryStatus {
  canReconnect?: boolean
  enabled: boolean
  name: string | null
  lastSync: number | null
  retryAt: number | null
  error: string | null
  watched: number
  pending: number
  syncing: boolean
}
export type CatalogOutcome = 'preparing' | 'empty' | 'failed' | 'served'

export interface InstallStatus {
  linkFingerprint: string | null
  startedAt: number | null
  manifestAt: number | null
  attemptAt: number | null
  outcome: CatalogOutcome | null
  rowAt: number | null
  now: number
}

export type TraktCheckResult =
  | 'ok'
  | 'empty'
  | 'off'
  | 'skipped'
  | 'incomplete'
  | 'inaccessible'
  | 'tooLarge'
  | 'busy'
  | 'reconnect'
  | 'unavailable'

export interface TraktCheck {
  signIn: 'ok' | 'reconnect' | 'unknown'
  ratings: TraktCheckResult
  history: TraktCheckResult
  checkedAt: number
  retryAt: number
}

export interface Status {
  verifyRevision?: number
  install: InstallStatus
  csrf: string
  fixture: boolean
  tmdb: boolean
  preferences: Preferences
  lastUpdate: number | null
  nextDue: number
  buildingRecommendations?: boolean
  progress: string
  error: string | null
  retryAt: number | null
  counts: {
    movies: number
    scored: number
    unresolved: number
    series: number
    episode: number
    other: number
  }
  preview: Partial<Record<RowId, SavedPick[]>>
  semantic?: boolean
  mode: string
  favorite?: string
  imdb: string | null
  nuvio: HistoryStatus
  stremio: HistoryStatus
  traktEnabled: boolean
  traktConnected: boolean
  traktRatings: { lastSync: number | null; total: number | null; syncing: boolean }
  traktHistory: Omit<HistoryStatus, 'name' | 'retryAt'> & { total?: number | null }
  removals: string[]
  sourceError?: string
  hasLink: boolean
  linkFingerprint: string | null
  manifest?: string
}

// Language and country are independent dimensions. Use the original language
// for regional industries spanning countries, or a country across languages.
export const languageCodes =
  'aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu'.split(
    ' ',
  )
export const countryCodes =
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(
    ' ',
  )
export function isRegionId(value: unknown): value is RegionId {
  return (
    typeof value === 'string' &&
    (value.startsWith('lang-')
      ? languageCodes.includes(value.slice(5))
      : value.startsWith('country-') && countryCodes.includes(value.slice(8)))
  )
}
export function getRegions(p: Preferences): RegionId[] {
  // An explicit empty list must stay empty even if an older client sent a language.
  return p.regions ?? (p.language ? [`lang-${p.language}`] : [])
}
export function rowOptions(p: Preferences): RowId[] {
  const regions = getRegions(p)
  const rows = (Object.keys(ROWS) as RowId[]).filter((row) => row !== 'language' || regions.length > 0)
  return [...rows, ...regions.slice(1)]
}
export function regionOf(row: RowId, p: Preferences): RegionId | undefined {
  if (row === 'language') return getRegions(p)[0]
  return isRegionId(row) ? row : undefined
}
const names: Partial<Record<'language' | 'region', Intl.DisplayNames>> = {}
export function regionLabel(id: RegionId) {
  const code = id.split('-')[1]
  const type = id.startsWith('lang-') ? 'language' : 'region'
  names[type] ??= new Intl.DisplayNames(['en'], { type })
  return names[type].of(code) ?? code
}
export function rowLabel(row: RowId, p: Preferences) {
  const area = regionOf(row, p)
  if (area)
    return area.startsWith('country-')
      ? `Movies from ${regionLabel(area)}`
      : `${regionLabel(area)} Movies for You`
  return ROWS[row as keyof typeof ROWS]
}

// The first regional catalog keeps the original manifest ID. Its stored page
// is scoped to the selection so a newly labeled shelf never serves old films.
export function shelfKey(id: RowId, p: Preferences): string {
  const area = regionOf(id, p)
  if (id === 'language' && area && area !== 'lang-ml') return `language.${area}`
  return id
}
