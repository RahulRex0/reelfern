import { nuvioAddons, NuvioError } from '../providers/nuvio'
import { stremioAddons } from '../providers/stremio'
import { ApiError, check, digest, fixture, spend, sql, type Profile } from './common'

type Source = 'stremio' | 'nuvio'
const publicOrigins = new Set(['https://reelfern.me', 'https://reelfern.rahulrex551.workers.dev'])

// Compare locally. Never follow a provider-supplied URL, query an add-on,
// or disclose the private link to a provider as part of checking its list.
async function containsLink(entries: unknown[], origin: string, tokenHash: string, source: Source) {
  const allowed = publicOrigins.has(origin) ? publicOrigins : new Set([origin])
  let found = false
  for (const entry of entries) {
    if (typeof entry !== 'string' || !URL.canParse(entry)) throw new Error('Invalid entry')
    // Nuvio may store just the add-on base URL. Stremio stores the manifest.
    const match = /^(https:\/\/[^/]+)\/a\/([A-Za-z0-9_-]{43})(\/manifest\.json)?(\/?)$/.exec(entry.trim())
    if (!match || !allowed.has(match[1].toLowerCase())) continue
    if (source === 'stremio' && (!match[3] || match[4])) continue
    if ((await digest(match[2])) === tokenHash) found = true
  }
  return found
}

export async function verifyAddon(env: Env, p: Profile, body: Record<string, unknown>, url: URL) {
  const { source, consent, linkFingerprint, revision } = body
  check(url.protocol === 'https:' && !fixture(env) && !p.fixture, 'Use the live HTTPS setup page.', 403)
  check(source === 'stremio' || source === 'nuvio', 'Choose a connected service.')
  check(consent === true, 'Allow this one-time check first.', 403)
  const changed = 'Your link or profile changed. Refresh and try again.'
  check(p.token && linkFingerprint === p.token.slice(0, 16) && revision === p.revision, changed, 409)
  const now = Date.now()
  const sealed = await sql(
    env,
    `SELECT a.sealed FROM history_accounts a JOIN profiles p ON p.id=a.profile
     WHERE p.id=? AND a.source=? AND p.token=? AND p.revision=? AND a.retry_at<=?
       AND a.nuvio_rotation IS NULL AND a.nuvio_pending_sealed IS NULL`,
    p.id,
    source,
    p.token,
    revision,
    now,
  ).first<string>('sealed')
  check(sealed, 'Check your connection in Ratings and retry when sync is available.', 409)
  check(await spend(env, `verify-addon:${p.id}`, 6, 600_000), 'Please wait before checking again.', 429)
  let saved: boolean
  try {
    const list =
      source === 'stremio' ? await stremioAddons(env, p.id, sealed) : await nuvioAddons(env, p.id, sealed)
    if (list === null)
      throw new ApiError(
        'This Nuvio profile may share the main profile’s add-ons. Check the main profile directly in Nuvio.',
        422,
      )
    saved = await containsLink(list, url.origin, p.token, source)
  } catch (error) {
    // URL lists can include other services' credentials. Never log or echo
    // upstream responses or error text. Preserve the last successful check.
    if (error instanceof ApiError) throw error
    if (error instanceof NuvioError && error.reason === 'credentials')
      throw new ApiError(
        'Use Refresh to sync your Nuvio session. After sync finishes, try this check again.',
        422,
      )
    throw new ApiError(
      'Couldn’t verify the saved add-ons. Check your connection in Ratings and try again later.',
      503,
    )
  }
  const field = source === 'stremio' ? 'verified_stremio' : 'verified_nuvio'
  // Discard stale results after a new check, unlink/relink, token renewal or
  // TV link replacement. A verified list does not set any delivery signals.
  const result = await sql(
    env,
    `UPDATE profiles SET ${field}=? WHERE id=? AND token=? AND fixture=0
     AND abs(coalesce(${field},0))<? AND EXISTS (
       SELECT 1 FROM history_accounts WHERE profile=profiles.id AND source=? AND sealed=?
     )`,
    saved ? now : -now,
    p.id,
    p.token,
    now,
    source,
    sealed,
  ).run()
  check(result.meta.changes === 1, changed, 409)
  return Response.json({ saved, checkedAt: now })
}
