import { readStremioText, type StremioDiagnostic } from '../shared/stremio'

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

// Return fixed labels only. Driver errors can contain account IDs and index values.
// No database operation is attempted by ReelFern here.
function databaseFailure(message: unknown, code: unknown) {
  if (typeof message !== 'string') return null
  if (code === 11000 || /\bE11000\b|duplicate key/i.test(message)) return 'duplicate_key'
  if (!/database|mongoerror|mongoservererror/i.test(message)) return null
  if (/^database error[.!]?$/i.test(message.trim())) return 'database_error'
  const numbered = /^database error\s*#\s*([0-9]{1,3})[.!]?$/i.exec(message.trim())
  if (numbered) return `database_error_${Number(numbered[1])}`
  if (/^internal database error[.!]?$/i.test(message.trim())) return 'internal_database_error'
  if (/^database failure[.!]?$/i.test(message.trim())) return 'database_failure'
  if (/^database problem[.!]?$/i.test(message.trim())) return 'database_problem'
  if (/^database error[: ]+user not found[.!]?$/i.test(message.trim())) return 'database_user_not_found'
  if (/not found|does not exist|no such|no document/i.test(message)) return 'missing_record'
  if (/connection|connect to|topology|primary|not connected|network/i.test(message))
    return 'database_connection'
  if (/timeout|timed out|deadline/i.test(message)) return 'database_timeout'
  if (/validation|malformed|invalid|cast to|badvalue/i.test(message)) return 'database_validation'
  if (/exceed|too large|too big|size limit/i.test(message)) return 'database_limit'
  if (/write concern|conflict|transaction|deadlock/i.test(message)) return 'database_conflict'
  if (/write|update|insert|save/i.test(message)) return 'database_write'
  if (/query|read|look ?up|fetch|find/i.test(message)) return 'database_read'
  if (/mongoerror|mongoservererror/i.test(message)) return 'database_driver'
  return 'other_database'
}

// Only these documented Cloudflare codes can enter a diagnostic.
// https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/
function blockCode(code: string | null | undefined) {
  if (code === '1020') return 'cf_1020' as const
  if (code === '1009') return 'cf_region' as const
  if (code === '1010') return 'cf_browser' as const
  if (code && ['1006', '1007', '1008', '1106'].includes(code)) return 'cf_ip' as const
  if (code === '1015') return 'limited' as const
}

// Require a known code or a recognizable block page. An ordinary response
// can also pass through Cloudflare and have Server and CF-Ray headers.
function blockPage(text: string, html: boolean) {
  const cloudflare = /cloudflare|cf-error-details|cf-error-code/i.test(text)
  const code =
    /^\s*error code:\s*(\d{4})\s*$/i.exec(text)?.[1] ??
    (html && cloudflare
      ? /(?:\berror(?: code)?[: ]+|cf-error-code["']>\s*)(\d{4})\b/i.exec(text)?.[1]
      : undefined)
  const reason = blockCode(code)
  if (reason) return reason
  if (!html) return
  if (cloudflare && /\/cdn-cgi\/challenge-platform\/.*?orchestrate|window\._cf_chl_opt\s*=/i.test(text))
    return 'challenge' as const
  if (cloudflare && /you have been blocked|access denied|cf-error-details.*?blocked/i.test(text))
    return 'blocked' as const
  if (/generated by cloudfront/i.test(text) && /request blocked/i.test(text)) return 'cloudfront' as const
}

// For nonstandard 540 responses and 403 refusals collect only bounded, non-identifying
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
    return {
      format: html ? 'html' : 'text',
      messageKind: messageKind(text),
      length: text.length,
      block: response.status === 403 ? blockPage(text, html) : undefined,
    }
  }
  if (!isRecord(data)) return { format: 'json_value', messageKind: messageKind(data) }
  const envelope = isRecord(data.error)
  const item = isRecord(data.error) ? data.error : data
  const code = item.code
  const message = item.message ?? item.description ?? (typeof data.error === 'string' ? data.error : null)
  return {
    format: envelope ? 'api_error' : 'json_object',
    block:
      response.status === 403 &&
      typeof data.error_code === 'number' &&
      typeof data.type === 'string' &&
      data.type.startsWith('https://developers.cloudflare.com/')
        ? blockCode(String(data.error_code))
        : undefined,
    onlyError: envelope && Object.keys(data).length === 1,
    hasResult: Object.hasOwn(data, 'result'),
    apiCode: typeof code === 'number' && Number.isInteger(code) && code >= 0 && code < 10000 ? code : null,
    codeType: code == null ? 'absent' : typeof code,
    databaseFailure: databaseFailure(message, code),
    messageKind: messageKind(message),
    hasMessage: typeof item.message === 'string',
    messageOnly: envelope && typeof item.message === 'string' && Object.keys(item).length === 1,
  }
}

export async function inspectStremioProfileFailure(
  response: Response,
): Promise<StremioDiagnostic | undefined> {
  const detail = await describe(response)
  const headers = response.headers
  const challenge = headers.get('cf-mitigated') === 'challenge'
  const block = blockCode(headers.get('cf-error-type')) ?? detail.block
  console.warn(
    JSON.stringify({
      event: 'stremio_profile_response',
      status: response.status,
      ...detail,
      jsonContentType: response.headers.get('content-type')?.split(';')[0].trim() === 'application/json',
      retryAfterPresent: response.headers.has('retry-after'),
      challenge,
      block,
      ...(response.status === 403 && {
        viaCloudflare: headers.has('cf-ray') || headers.get('server') === 'cloudflare',
        viaCloudFront: headers.has('x-amz-cf-id'),
        nginxServer: headers.get('server') === 'nginx',
        cfError: headers.has('cf-error-type'),
        authChallenge: headers.has('www-authenticate'),
      }),
    }),
  )
  // Stremio Core expires sessions on API error 1 for GetUser, not on HTTP status alone.
  // https://github.com/Stremio/stremio-core/blob/5cddc90aa0a4ad28184422963a2aad42b63fe72c/src/models/ctx/update_profile.rs#L655-L667
  if (response.status === 403) {
    if (challenge) return 'stremio:user:http_403_challenge'
    if (block) return `stremio:user:http_403_${block}`
    if (detail.onlyError && detail.hasMessage && detail.apiCode === 1) return 'stremio:user:http_403_session'
    if ((detail.onlyError && detail.apiCode === 429) || detail.messageKind === 'too_many_requests')
      return 'stremio:user:http_403_limited'
    if (detail.format === 'empty') return 'stremio:user:http_403_empty'
    if (detail.format === 'unreadable_or_large') return 'stremio:user:http_403_unreadable'
    if (detail.format === 'text') return 'stremio:user:http_403_text'
    if (detail.format === 'html') return 'stremio:user:http_403_html'
    return 'stremio:user:http_403_json'
  }
  if (!detail.onlyError || !detail.hasMessage) return
  if (detail.apiCode === 1) return 'stremio:user:http_540_session'
  if (detail.databaseFailure === 'duplicate_key') return 'stremio:user:http_540_duplicate'
  if (detail.databaseFailure) return 'stremio:user:http_540_database'
}
