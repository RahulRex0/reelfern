// Abort rather than assume an unknown account, pricing plan or existing Worker is safe.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const wrangler = './node_modules/.bin/wrangler'
const opts: { env: NodeJS.ProcessEnv } = { env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' } }
const read = (...args: string[]) =>
  execFileSync(wrangler, args, { ...opts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
const run = (...args: string[]) => execFileSync(wrangler, args, { ...opts, stdio: 'inherit' })
const live = 'wrangler.live.jsonc'
const secrets = 'private/tmdb.json'
const accounts = JSON.parse(read('whoami', '--json')).accounts as { id: string }[] | undefined
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? (accounts?.length === 1 ? accounts[0].id : undefined)
if (!account || !accounts?.some((a) => a.id === account))
  throw Error('Log in and select your Cloudflare account with CLOUDFLARE_ACCOUNT_ID.')
opts.env = { ...opts.env, CLOUDFLARE_ACCOUNT_ID: account }
const token = read('auth', 'token')
async function cloud<T>(path: string): Promise<T> {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!r.ok) throw Error(`Could not verify Cloudflare ${path} (${r.status}).`)
  return ((await r.json()) as { result: T }).result
}
const plan = await cloud<{ enabled?: boolean; free_tier?: boolean }>('/workers/settings')
if (plan?.enabled !== true || typeof plan.free_tier !== 'boolean')
  throw Error('Could not verify the Workers plan on this account. Nothing deployed.')
const tier = plan.free_tier ? 'Workers Free' : 'Workers Paid'
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'))
const name = config.name
const databases = await cloud<{ name: string; uuid: string }[]>('/d1/database')
const db = databases.find((x) => x.name === name)
if (process.argv.includes('--init')) {
  if (db || existsSync(live))
    throw Error('A database or local binding already exists. Verify ownership before binding it.')
  run('d1', 'create', name, '--update-config=false')
  const created = (await cloud<typeof databases>('/d1/database')).find((x) => x.name === name)
  if (!created) throw Error('Database creation could not be verified.')
  config.d1_databases[0].database_id = created.uuid
  writeFileSync(live, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' })
  console.log('Created D1 and bound it in the ignored live configuration.')
} else {
  if (
    !db ||
    !existsSync(live) ||
    JSON.parse(readFileSync(live, 'utf8')).d1_databases[0].database_id !== db.uuid
  )
    throw Error('Create and bind a dedicated D1 database first.')
  config.d1_databases[0].database_id = db.uuid
  // No remote inference in local dev. Only bind after verifying the Workers plan.
  if (process.env.REELFERN_AI !== 'off') config.ai = { binding: 'AI' }
  writeFileSync(live, `${JSON.stringify(config, null, 2)}\n`)
  const workers = await cloud<{ id: string }[]>('/workers/scripts')
  const existing = workers.some((x) => x.id === name)
  if (existing) {
    const settings = await cloud<{ bindings: { name: string; id?: string; type: string }[] }>(
      `/workers/scripts/${name}/settings`,
    )
    if (
      !settings.bindings.some((b) => b.name === 'DB' && b.id === db.uuid) ||
      !settings.bindings.some((b) => b.name === 'REFRESH_WORKFLOW')
    )
      throw Error('Refusing to replace an unrelated Worker.')
    if (
      !existsSync(secrets) &&
      !settings.bindings.some((b) => b.name === 'TMDB_READ_TOKEN' && b.type === 'secret_text')
    )
      throw Error('Missing TMDB secret.')
  } else {
    const workflows = await cloud<{ name: string }[]>('/workflows')
    if (workflows.some((w) => w.name === config.workflows[0].name))
      throw Error('Workflow name is already in use.')
    if (!existsSync(secrets)) throw Error('Add your TMDB token to private/tmdb.json.')
  }
  if (existsSync(secrets)) {
    const contents = JSON.parse(readFileSync(secrets, 'utf8'))
    if (!contents.TMDB_READ_TOKEN || Object.keys(contents).length !== 1)
      throw Error('Expected one TMDB_READ_TOKEN in the secrets file.')
  }
  console.log(`Verified ${tier} and ReelFern database binding.`)
  run('d1', 'migrations', 'apply', name, '--remote', '--config', live)
  if (!process.argv.includes('--migrate'))
    run('deploy', '--config', live, ...(existsSync(secrets) ? ['--secrets-file', secrets] : []))
}
