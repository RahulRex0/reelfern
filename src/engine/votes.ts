import type { Movie } from '../shared/types'

export const ENGLISH_MIN_VOTES = 200

export function eligibleForYou({ language, votes }: Pick<Movie, 'language' | 'votes'>) {
  return language !== 'en' || votes >= ENGLISH_MIN_VOTES
}
