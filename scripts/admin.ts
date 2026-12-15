// Read-only operator report. No HTTP endpoint or profile credentials are involved.
import { execFileSync } from 'node:child_process'
import { AI_DAILY_NEURONS } from '../src/providers/ai'
import { day, importBudget, mutationBudget, signupBudget, stepBudget } from '../src/server/common'

const args = process.argv.slice(2)
if (args.length > 1 || !['--local', '--remote'].includes(args[0]))
  throw Error('Choose --local for development or --remote for a Wrangler-authenticated D1 read.')
const remote = args[0] === '--remote'
const now = Date.now()
const utc = Math.floor(now / day)
// Keep aligned with the checkpoint admission limit in server/common.ts.
const checkpointLimit = stepBudget
const query = `SELECT
  (SELECT count(*) FROM profiles WHERE fixture=0) AS profiles,
  (SELECT count(*) FROM profiles WHERE fixture=0 AND last_update>=${now - day}) AS active,
  (SELECT count(*) FROM profiles WHERE fixture=0 AND next_due<=${now}) AS due,
  (SELECT count(*) FROM jobs) AS jobs,
  (SELECT amount FROM counters WHERE key='steps:${utc}') AS checkpoints,
  (SELECT amount FROM counters WHERE key='mutations:${utc}') AS mutations,
  (SELECT amount FROM counters WHERE key='signups:${utc}') AS signups,
  (SELECT amount FROM counters WHERE key='imports:${utc}') AS imports,
  charged_micro, estimated_input, estimated_output, reported_input, reported_output,
  reconciled, embed_requests, explain_requests, embed_hits, embed_misses, explain_hits,
  explain_misses, embed_fallbacks, explain_fallbacks, embed_pause, explain_pause
FROM (SELECT 1) LEFT JOIN ai_usage ON utc_day=${utc}`

function readOnlyReport(): Record<string, number> {
  try {
    const rows = JSON.parse(
      execFileSync(
        './node_modules/.bin/wrangler',
        [
          'd1',
          'execute',
          'reelfern',
          remote ? '--remote' : '--local',
          '--config',
          remote ? 'wrangler.live.jsonc' : 'wrangler.jsonc',
          '--command',
          query,
          '--json',
        ],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
        },
      ),
    )
    const row = rows[0]?.results?.[0]
    if (!row || !Number.isSafeInteger(row.profiles)) throw Error()
    return Object.fromEntries(Object.entries(row).map(([k, n]) => [k, Number(n ?? 0)]))
  } catch {
    throw Error('Could not read ReelFern metrics. Check Wrangler access, database binding and migrations.')
  }
}
const r = readOnlyReport()
const neurons = r.charged_micro / 1e6
const cache = (hits: number, misses: number) => ({
  hits,
  misses,
  hitPercent: hits + misses ? Number(((100 * hits) / (hits + misses)).toFixed(2)) : null,
})
const quota = (used: number, limit: number) => ({
  used,
  limit,
  remaining: Number(Math.max(0, limit - used).toFixed(6)),
})
console.log(
  JSON.stringify(
    {
      target: remote ? 'remote' : 'local',
      utcDay: new Date(now).toISOString().slice(0, 10),
      profiles: {
        nonFixture: r.profiles,
        refreshedLast24h: r.active,
        due: r.due,
        queuedOrRunningJobs: r.jobs,
      },
      reservations: {
        estimatedNeurons: quota(neurons, AI_DAILY_NEURONS),
        checkpoints: quota(r.checkpoints, checkpointLimit),
        mutations: quota(r.mutations, mutationBudget),
        signups: quota(r.signups, signupBudget),
        imports: quota(r.imports, importBudget),
      },
      requests: { embed: r.embed_requests, explain: r.explain_requests, reconciled: r.reconciled },
      tokens: {
        reportedInput: r.reported_input,
        reportedOutput: r.reported_output,
        unconfirmedInput: r.estimated_input,
        unconfirmedOutput: r.estimated_output,
      },
      cache: { embed: cache(r.embed_hits, r.embed_misses), explain: cache(r.explain_hits, r.explain_misses) },
      fallbacks: { embed: r.embed_fallbacks, explain: r.explain_fallbacks },
      paused: { embed: r.embed_pause > now, explain: r.explain_pause > now },
    },
    null,
    2,
  ),
)
