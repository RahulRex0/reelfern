export const reasonKinds = [
  'director',
  'cast',
  'topic',
  'genre',
  'history',
  'discovery',
  'exploration',
  'other',
] as const

export type FeedbackCount = 'skip' | 'rate' | `${'show' | 'hide'}_${(typeof reasonKinds)[number]}`
