import type { Movie } from '../shared/types'
import { features, type Vector } from './scoring'

// Display vocabulary only. A tag can still influence ranking even when it
// cannot be placed grammatically in an English sentence.
const featureTags = new Map<string, string>()
for (const phrase of [
  'a journalist',
  'a reporter',
  'a detective',
  'a private detective',
  'a police officer',
  'a lawyer',
  'a doctor',
  'a teacher',
  'a writer',
  'a scientist',
  'a soldier',
  'a musician',
  'a pianist',
  'a spy',
  'a serial killer',
  'a missing person',
  'a missing child',
  'a murder investigation',
  'a police investigation',
  'a letter',
  'a bank robbery',
  'a kidnapping',
  'a heist',
  'a courtroom',
  'a road trip',
  'a ghost ship',
  'a haunted house',
  'a time loop',
  'a love triangle',
  'a polar expedition',
  'a piano',
  'a wedding',
  'an investigation',
  'an alien',
  'an astronaut',
  'an assassin',
  'an investigation into a murder',
  'an undercover agent',
  'an undercover cop',
  'an FBI agent',
  'the FBI',
  'the CIA',
  'the police',
]) {
  featureTags.set(phrase.replace(/^(a|an|the) /, '').toLowerCase(), phrase)
}
const themes = new Set([
  'addiction',
  'betrayal',
  'childhood',
  'corruption',
  'crime',
  'discrimination',
  'divorce',
  'faith',
  'family',
  'family relationships',
  'first love',
  'friendship',
  'grief',
  'guilt',
  'hiking',
  'identity',
  'isolation',
  'jealousy',
  'justice',
  'loneliness',
  'loss',
  'love',
  'marriage',
  'memory',
  'obsession',
  'parenthood',
  'police corruption',
  'power',
  'prejudice',
  'racism',
  'redemption',
  'revenge',
  'survival',
  'time travel',
  'trauma',
  'war',
])
const places = new Map(
  [
    'San Francisco, California',
    'Chicago, Illinois',
    'Boston, Massachusetts',
    'Washington, DC',
    'New York',
    'Brooklyn',
    'Manhattan',
    'Paris, France',
    'Rome, Italy',
    'Berlin, Germany',
    'Tokyo, Japan',
    'Seoul, South Korea',
    'Hong Kong',
    'Mexico City',
    'Mumbai, India',
    'Delhi, India',
    'Chennai, India',
    'Kerala, India',
    'Kochi',
    'Bengaluru',
    'Goa',
    'India',
  ].flatMap((place) => [place, place.split(',')[0]].map((s) => [s.toLowerCase(), s] as const)),
)

function person(value: string) {
  // Preserve mixed case, initials, diacritics and names in other scripts.
  return value === value.toLowerCase() ? value.replace(/(^|[\s-])\p{L}/gu, (s) => s.toUpperCase()) : value
}

function topic(key: string) {
  const value = key
    .slice(8)
    .trim()
    .toLowerCase()
    .replace(/^(?:a|an|the) /, '')
  const feature = featureTags.get(value)
  if (feature) return { verb: 'features', phrase: feature }
  if (themes.has(value)) return { verb: 'explores', phrase: value }
  const place = places.get(value)
  if (place) return { verb: 'has ties to', phrase: place }
}

function genre(key: string) {
  const value = key.slice(6)
  return value === 'TV Movie' ? 'TV movie' : value.toLowerCase()
}

function genreFilms(value: string) {
  if (value === 'comedy') return 'comedies'
  if (value === 'mystery') return 'mysteries'
  if (value === 'documentary') return 'documentaries'
  if (value === 'animation') return 'animated films'
  if (value === 'TV movie' || value === 'thriller' || value === 'drama' || value === 'western')
    return `${value}s`
  return `${value} films`
}

// The public demo passes a small set of known shared traits through the same
// renderer. A stable movie ID varies wording without shuffling on each refresh.
export function connection(overlap: string[], name: string, id = 0): string {
  if (!overlap.length) return ''
  const alternate = id % 2 === 1
  const director = overlap.find((key) => key.startsWith('director:'))
  if (director) {
    const who = person(director.slice(9))
    return alternate ? `${who} also directed “${name}”.` : `${who} directed both this film and “${name}”.`
  }
  const details = overlap.filter((key) => key.startsWith('keyword:')).map(topic)
  const detail = details.find((item) => item && item.verb !== 'has ties to')
  const place = details.find((item) => item?.verb === 'has ties to')
  if (detail) {
    const pluralVerb = detail.verb === 'features' ? 'feature' : 'explore'
    const sentence = alternate
      ? `This film and “${name}” both ${pluralVerb} ${detail.phrase}`
      : `Like “${name}”, this film ${detail.verb} ${detail.phrase}`
    return place ? `${sentence} and ${alternate ? 'have' : 'has'} ties to ${place.phrase}.` : `${sentence}.`
  }
  const actor = overlap.find((key) => key.startsWith('cast:'))
  if (actor) {
    const who = person(actor.slice(5))
    return alternate
      ? `You’ll see ${who} here and in “${name}”.`
      : `${who} appears in this film and in “${name}”.`
  }
  if (place) return `This film and “${name}” both have ties to ${place.phrase}.`
  const [first, second] = overlap.filter((key) => key.startsWith('genre:')).map(genre)
  if (second) {
    const pair = [first, second]
    const other = pair.find((value) => value !== 'thriller')
    if (pair.includes('thriller') && other) {
      if (['crime', 'action', 'mystery', 'science fiction', 'horror'].includes(other))
        return `This film and “${name}” are both ${other} thrillers.`
      return `Like “${name}”, this is a thriller with elements of ${other}.`
    }
    return `Like “${name}”, this film blends ${first} and ${second}.`
  }
  if (first) {
    const films = genreFilms(first)
    return alternate
      ? `This film and “${name}” are both ${films}.`
      : `A looser match for “${name}”. Both are ${films}.`
  }
  // A keyword match still counts for selection. Do not print unknown tags,
  // turn them into claims about the plot, or discard the matching title.
  return `This film shares a theme with “${name}”.`
}

const connectionKey = /^(director|keyword|cast|genre):/

// Ranking tests for a connection, regardless of whether the tag is suitable
// for display. Only format sentences for references we actually show.
export function hasConnection(q: Vector, x: Vector): boolean {
  for (const key in q) if (x[key] && connectionKey.test(key)) return true
  return false
}

export function shared(q: Vector, x: Vector, name: string, id = 0): string {
  const overlap = Object.keys(q)
    .filter((k) => x[k] && connectionKey.test(k))
    .sort((a, b) => q[b] * x[b] - q[a] * x[a])
  return connection(overlap, name, id)
}

export function signalReason(key: string, watched: boolean) {
  const source = watched ? 'one of your recent watches' : 'a film you rated'
  if (key.startsWith('director:')) return `${person(key.slice(9))} also directed ${source}.`
  if (key.startsWith('cast:')) return `${person(key.slice(5))} also appears in ${source}.`
  if (key.startsWith('genre:')) return `This film and ${source} are both ${genreFilms(genre(key))}.`
  const detail = topic(key)
  if (detail) return `Like ${source}, this film ${detail.verb} ${detail.phrase}.`
  return `This film shares a theme with ${source}.`
}

export function withWatchDetail(reason: string, key?: string) {
  if (!key) return reason
  const phrase = key.startsWith('keyword:') ? topic(key)?.phrase : person(key.slice(key.indexOf(':') + 1))
  if (!phrase || reason.includes(phrase)) return reason
  return `${reason} ${signalReason(key, true)}`
}

export function directorReason(name: string, id: number) {
  return id % 2
    ? `You gave at least 7 out of 10 to two or more films by ${person(name)}.`
    : `You rated multiple films by ${person(name)} at least 7 out of 10.`
}

export function genreStretch(name: string) {
  const value = name === 'TV Movie' ? name : name.toLowerCase()
  const kind =
    value === 'animation'
      ? 'animated film'
      : /^(adventure|action|family|music|horror|crime|science fiction|war)$/.test(value)
        ? `${value} film`
        : value === 'history'
          ? 'historical film'
          : value
  return `Try ${/^[aeiou]/i.test(kind) ? 'an' : 'a'} ${kind} for a change.`
}

export function exploreReason(reason: string, stretch?: string) {
  return `${stretch ?? 'A stretch beyond your usual picks.'} ${reason}`
}

export const explorePrefix =
  /^(?:A stretch beyond your usual picks\. |Try a genre beyond your usual picks · [^.]+\. |Try an? [^.]+ for a change\. |A change from the languages of your favourites\. |Explore another decade with this \d{4} release\. )/

// Keep the analytics vocabulary bounded. Only a category leaves the client,
// never a caption, a person's name or the title of a matched favourite.
export function reasonKind(reason: string) {
  const body = reason.replace(explorePrefix, '').replace(/“[^”]*”/g, '“”')
  if (/^Discovery/.test(body)) return 'discovery'
  if (/^Exploratory/.test(body)) return 'exploration'
  const lead = body.split(
    /\. (?:Like one of |This film shares |[^“”]+? also (?:appears in|directed) one of )/,
  )[0]
  if (/your recent watches|^Matches your recent/.test(lead)) return 'history'
  if (/directed |director |films by /.test(lead)) return 'director'
  if (/appears in |^You’ll see |favor actor /.test(lead)) return 'cast'
  if (
    /blends |both blend |are both |this is a thriller |^A looser match|brings together |^This film combines /.test(
      lead,
    )
  )
    return 'genre'
  if (
    /features |explores |both (feature|explore|have ties to) |shares a theme |has ties to |^Your higher scores favor /.test(
      lead,
    )
  )
    return 'topic'
  return 'other'
}

type Match = {
  movie: Movie
  vector: Vector
  value: number
  date: string
}

// A row can use at most one reference per card. Keep that many alternatives
// for each language preference so a large library cannot crowd out local ties.
function retain(best: Match[], match: Match, limit: number) {
  let i = best.length
  while (i > 0) {
    const prev = best[i - 1]
    if (prev.value > match.value) break
    if (prev.value === match.value) {
      if (prev.date > match.date || (prev.date === match.date && prev.movie.id <= match.movie.id)) break
    }
    i--
  }
  if (i >= limit) return
  best.splice(i, 0, match)
  if (best.length > limit) best.pop()
}

// Index only the selected cards. Stream favourites through this index so even
// a large library needs no persistent per-user index or per-card SQL queries.
export function captionMatcher(movies: Movie[], rowSize: number) {
  const targets = movies.map((movie) => ({
    movie,
    vector: features(movie),
    tier: 0,
    sameLanguage: [] as Match[],
    other: [] as Match[],
  }))
  const byId = new Map(targets.map((t, i) => [t.movie.id, i]))
  const index = new Map<string, [number, number][]>()
  for (const [i, target] of targets.entries()) {
    for (const [key, weight] of Object.entries(target.vector)) {
      const entries = index.get(key) ?? []
      entries.push([i, weight])
      index.set(key, entries)
    }
  }
  const similarity = new Float64Array(targets.length)
  const evidence = new Uint8Array(targets.length)

  function consider(movie: Movie, score: number, date: string) {
    if (score < 7) return
    const vector = features(movie)
    similarity.fill(0)
    evidence.fill(0)
    for (const key in vector) {
      const entries = index.get(key)
      if (!entries) continue
      // A specific link beats two genres, which beat a single broad genre.
      // Language, country, era and runtime refine only supported comparisons.
      const direct = /^(director|cast|keyword):/.test(key)
      const genre = key.startsWith('genre:')
      for (const [i, weight] of entries) {
        similarity[i] += weight * vector[key]
        if (direct) evidence[i] = 3
        else if (genre && evidence[i] < 2) evidence[i]++
      }
    }
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]
      if (!evidence[i] || evidence[i] < target.tier) continue
      if (movie.id === target.movie.id || movie.tmdb === target.movie.tmdb) continue
      if (evidence[i] > target.tier) {
        target.tier = evidence[i]
        target.sameLanguage.length = target.other.length = 0
      }
      const local = movie.language && target.movie.language === movie.language
      retain(
        local ? target.sameLanguage : target.other,
        { movie, vector, value: similarity[i] * score, date },
        rowSize,
      )
    }
  }

  function reason(id: string, uses: Map<number, number>) {
    const i = byId.get(id)
    if (i === undefined) return
    const { vector, sameLanguage, other } = targets[i]
    const strongest = Math.max(sameLanguage[0]?.value ?? 0, other[0]?.value ?? 0)
    if (!strongest) return
    // Only use language and variety to break close calls. A clearly stronger
    // cross-language connection or the sole good example can always win.
    const minimum = strongest * 0.9
    const close = [...sameLanguage, ...other].filter((m) => m.value >= minimum)
    const count = (m: Match) => uses.get(m.movie.tmdb) ?? 0
    const match = close.reduce((a, b) => (count(b) < count(a) ? b : a))
    uses.set(match.movie.tmdb, count(match) + 1)
    return shared(vector, match.vector, match.movie.name, targets[i].movie.tmdb)
  }
  return { consider, reason }
}
