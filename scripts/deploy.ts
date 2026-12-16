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
const ci = process.argv.includes('--ci')
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'))
const name = config.name
const commit = process.env.WORKERS_CI_COMMIT_SHA
function credentials() {
  const id = process.env.CLOUDFLARE_ACCOUNT_ID
  if (ci) {
    const token = process.env.CLOUDFLARE_API_TOKEN
    const override = process.env.WRANGLER_CI_OVERRIDE_NAME
    if (
      process.env.WORKERS_CI_BRANCH !== 'main' ||
      !commit ||
      name !== 'reelfern' ||
      (override && override !== name) ||
      process.argv.includes('--init')
    )
      throw Error('Only the ReelFern main branch can deploy to the existing production Worker.')
    if (!id || !token) throw Error('Missing Cloudflare build credentials.')
    if (!existsSync('dist/index.html')) throw Error('Build the production assets before deploying.')
    return { account: id, token }
  }
  const accounts = JSON.parse(read('whoami', '--json')).accounts as { id: string }[] | undefined
  const account = id ?? (accounts?.length === 1 ? accounts[0].id : undefined)
  if (!account || !accounts?.some((a) => a.id === account))
    throw Error('Log in and select your Cloudflare account with CLOUDFLARE_ACCOUNT_ID.')
  return { account, token: read('auth', 'token') }
}
const { account, token } = credentials()
opts.env = { ...opts.env, CLOUDFLARE_ACCOUNT_ID: account }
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
const databases = await cloud<{ name: string; uuid: string }[]>(
  `/d1/database?name=${encodeURIComponent(name)}`,
)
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
  // A clean Workers Builds checkout uses the live Worker's binding as its second check.
  if (
    !db?.uuid ||
    (!ci &&
      (!existsSync(live) || JSON.parse(readFileSync(live, 'utf8')).d1_databases[0].database_id !== db.uuid))
  )
    throw Error('Create and bind a dedicated D1 database first.')
  const useSecretsFile = !ci && existsSync(secrets)
  const existing = ci || (await cloud<{ id: string }[]>('/workers/scripts')).some((x) => x.id === name)
  if (existing) {
    type Binding = { name: string; id?: string; type: string; workflow_name?: string; class_name?: string }
    const { bindings } = await cloud<{ bindings: Binding[] }>(`/workers/scripts/${name}/settings`)
    const workflow = config.workflows[0]
    if (
      !bindings.some((b) => b.name === 'DB' && b.type === 'd1' && b.id === db.uuid) ||
      !bindings.some(
        (b) =>
          b.name === 'REFRESH_WORKFLOW' &&
          b.type === 'workflow' &&
          b.workflow_name === workflow.name &&
          b.class_name === workflow.class_name,
      )
    )
      throw Error('Refusing to replace an unrelated Worker.')
    const hasSecret = (key: string) => bindings.some((b) => b.name === key && b.type === 'secret_text')
    if (!useSecretsFile && !hasSecret('TMDB_READ_TOKEN')) throw Error('Missing TMDB secret.')
    if (ci && !hasSecret('HISTORY_ENCRYPTION_KEY')) throw Error('Missing production history key.')
  } else {
    const workflows = await cloud<{ name: string }[]>('/workflows')
    if (workflows.some((w) => w.name === config.workflows[0].name))
      throw Error('Workflow name is already in use.')
    if (!existsSync(secrets)) throw Error('Add your TMDB token to private/tmdb.json.')
  }
  if (useSecretsFile) {
    const contents = JSON.parse(readFileSync(secrets, 'utf8'))
    if (!contents.TMDB_READ_TOKEN || Object.keys(contents).length !== 1)
      throw Error('Expected one TMDB_READ_TOKEN in the secrets file.')
  }
  config.d1_databases[0].database_id = db.uuid
  // No remote inference in local dev. Only bind after verifying the Workers plan.
  if (process.env.REELFERN_AI !== 'off') config.ai = { binding: 'AI' }
  writeFileSync(live, `${JSON.stringify(config, null, 2)}\n`)
  console.log(`Verified ${tier} and ReelFern database binding.`)
  run('d1', 'migrations', 'apply', name, '--remote', '--config', live)
  if (!process.argv.includes('--migrate'))
    run(
      'deploy',
      '--config',
      live,
      ...(ci ? ['--keep-vars', '--message', `ReelFern main ${commit}`] : []),
      ...(useSecretsFile ? ['--secrets-file', secrets] : []),
    )
}
