import type { Movie } from '../shared/types'

// Exact format tags describe the work itself. Broader tags, like "concert", can also
// describe a scene in a drama or a subject in a documentary.
const recordingTags = new Set([
  'concert film',
  'concert movie',
  'concert recording',
  'concert video',
  'concert special',
  'live concert film',
  'music videos',
  'music video collection',
  'music video compilation',
  'filmed theater',
  'filmed theatre',
  'filmed play',
  'filmed concert',
  'filmed performance',
  'recorded performance',
  'live stage performance',
  'stage recording',
  'live recording',
  'filmed live',
  'recorded live',
  'stand-up comedy special',
  'stand-up special',
])

type RecordingEvidence = Pick<
  Movie,
  'name' | 'genres' | 'keywords' | 'runtime' | 'overview' | 'performanceRecording'
>

// Recheck legacy movie details, which predate performanceRecording, with the same rule.
export function isPerformanceRecording(movie: RecordingEvidence): boolean {
  if (movie.performanceRecording) return true
  const music = movie.genres.includes('Music')
  const narrative = movie.genres.some((g) => g !== 'Music' && g !== 'Documentary' && g !== 'TV Movie')
  for (const keyword of movie.keywords) {
    const tag = keyword.trim().toLowerCase()
    if (recordingTags.has(tag)) return true
    if (tag === 'music video' && (!narrative || (movie.runtime > 0 && movie.runtime <= 20))) return true
    if (!narrative && (tag === 'live performance' || tag === 'live concert')) return true
    if (!narrative && music && /^(?:rock |pop )?concert$/.test(tag)) return true
  }

  const title = movie.name
  if (/^national theatre live\s*:/i.test(title) || /\bconcert (?:film|recording|video)\b/i.test(title))
    return true
  if (!narrative || /[:(–—-]/.test(title)) {
    if (/\b(?:in concert|live at|live from|live performance|music videos?)\b/i.test(title)) return true
    if (/\bstand-up (?:comedy )?special\b/i.test(title)) return true
    if (music && /\blive (?:in|on)\b|[:–—-] live!?$|\bofficial video\b/i.test(title)) return true
  }

  // Only use format introductions. Mentions later in a plot synopsis are ambiguous.
  const intro = (movie.overview ?? '').trimStart().replace(/^(?:a|an|the|this) /i, '')
  return (
    /^(?:live )?concert (?:film|recording|video|special)\b/i.test(intro) ||
    /^(?:official )?music video(?:s| collection)? (?:by|for|of|from|directed by|featuring)\b/i.test(intro) ||
    /^(?:filmed|recorded|captured) live\b/i.test(intro) ||
    /^(?:stand-up (?:comedy )?special|live recording|recording of (?:a |the )?live performance)\b/i.test(
      intro,
    ) ||
    (!narrative && /^(?:concert event|live (?:performance|concert))\b/i.test(intro))
  )
}
