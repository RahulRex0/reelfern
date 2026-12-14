// A local masked prompt for the initial operator secret. No token in argv, terminal history or git.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'

if (process.platform !== 'darwin') throw Error('This prompt requires macOS.')
try {
  const value = execFileSync(
    '/usr/bin/osascript',
    [
      '-e',
      'text returned of (display dialog "Paste the TMDB API Read Access Token for this noncommercial deployment. ReelFern will verify it with TMDB and stage it in private/tmdb.json." default answer "" with hidden answer buttons {"Cancel","Save token"} default button 2 cancel button 1 with title "ReelFern setup")',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim()
  const response = await fetch('https://api.themoviedb.org/3/authentication', {
    headers: { Authorization: `Bearer ${value}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok || !((await response.json()) as { success?: boolean }).success) throw Error()
  mkdirSync('private', { recursive: true, mode: 0o700 })
  writeFileSync('private/tmdb.json', JSON.stringify({ TMDB_READ_TOKEN: value }), { mode: 0o600, flag: 'wx' })
  console.log('Token verified. The next deployment can upload the secret.')
} catch {
  console.error(
    'Token not staged. Check for an existing private/tmdb.json, network errors or a canceled prompt.',
  )
  process.exitCode = 1
}
