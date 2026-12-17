import { readStremioText } from '../shared/stremio'

// Match complete, known error messages without ever logging provider text,
// which could include the session key, the profile, an email or a request URL.
const knownMessages = {
  'session does not exist': 'missing_session',
  'session expired': 'expired_session',
  'invalid session': 'invalid_session',
  'invalid authkey': 'invalid_key',
  'invalid auth key': 'invalid_key',
  'user not found': 'unknown_user',
  'user does not exist': 'missing_user',
  'not logged in': 'not_logged_in',
  'not authenticated': 'not_authenticated',
  'internal server error': 'server_error',
  'too many requests': 'too_many_requests',
  'access denied': 'access_denied',
  forbidden: 'forbidden',
  unauthorized: 'unauthorized',
  'bad gateway': 'bad_gateway',
  'service unavailable': 'unavailable',
}
function messageKind(value: unknown) {
  if (typeof value !== 'string') return 'absent'
  const key = value.trim().toLowerCase().replace(/[.!]$/, '')
  if (Object.hasOwn(knownMessages, key)) return knownMessages[key as keyof typeof knownMessages]
  if (/session (?:has |is )?(?:not found|expired|invalid|revoked)|invalid (?:auth ?key|session)/i.test(key))
    return 'session_error'
  if (/too many requests|rate limit|try again later/i.test(key)) return 'request_limit'
  if (/timed? ?out|timeout/i.test(key)) return 'timeout'
  if (/blocked|forbidden|access denied|access restricted/i.test(key)) return 'denied'
  if (/internal (?:server )?error|server error/i.test(key)) return 'server_error'
  if (/cannot read propert|typeerror|referenceerror|syntaxerror/i.test(key)) return 'application_exception'
  if (/cloudflare|cf-error-details/i.test(key)) return 'edge_page'
  if (/database|mongoerror|mongoservererror|duplicate key/i.test(key)) return 'datastore_error'
  if (/user (?:not found|does not exist)|no such user/i.test(key)) return 'user_lookup'
  if (/profile (?:not found|does not exist)|no such profile/i.test(key)) return 'profile_lookup'
  if (/account (?:has been |is )?(?:suspended|deleted|disabled|banned)/i.test(key))
    return 'account_unavailable'
  if (/authkey|auth key|session|log(?:ged)? in|sign in|authentication/i.test(key)) return 'auth_related'
  if (/maintenance|temporarily unavailable/i.test(key)) return 'maintenance'
  return 'unrecognized'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// 540 has no standardized meaning. Collect only bounded, non-identifying
// evidence. A malformed body must never replace the original HTTP status.
async function describe(response: Response) {
  let text: string
  try {
    text = await readStremioText(response, 16 * 1024, 'user')
  } catch {
    return { format: response.body ? 'unreadable_or_large' : 'empty' }
  }
  if (!text.trim()) return { format: 'empty' }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    const html = /^\s*<(?:!doctype|html|head|body|title|h1|pre)\b/i.test(text)
    return { format: html ? 'html' : 'text', messageKind: messageKind(text), length: text.length }
  }
  if (!isRecord(data)) return { format: 'json_value', messageKind: messageKind(data) }
  const envelope = isRecord(data.error)
  const item = isRecord(data.error) ? data.error : data
  const code = item.code
  const message = item.message ?? item.description ?? (typeof data.error === 'string' ? data.error : null)
  return {
    format: envelope ? 'api_error' : 'json_object',
    onlyError: envelope && Object.keys(data).length === 1,
    hasResult: Object.hasOwn(data, 'result'),
    apiCode: typeof code === 'number' && Number.isInteger(code) && code >= 0 && code < 10000 ? code : null,
    messageKind: messageKind(message),
    hasMessage: typeof item.message === 'string',
  }
}

export async function inspectStremio540(response: Response) {
  const detail = await describe(response)
  console.warn(
    JSON.stringify({
      event: 'stremio_profile_response',
      status: 540,
      ...detail,
      jsonContentType: response.headers.get('content-type')?.split(';')[0].trim() === 'application/json',
      retryAfterPresent: response.headers.has('retry-after'),
      challenge: response.headers.get('cf-mitigated') === 'challenge',
    }),
  )
}
