import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers'
import { advance, continueJob, scheduled, type Payload } from './server/jobs'
import { DeferredNuvioSave, recoverNuvioSave } from './server/nuvio-save'
import { api } from './server/api'
import { tv } from './server/catalog'
import { ApiError, fixture, local } from './server/common'
import { recordError, routePhase } from './server/errors'

export class RefreshWorkflow extends WorkflowEntrypoint<Env, Payload> {
  async run(event: WorkflowEvent<Payload>, step: WorkflowStep) {
    // Six calls per checkpoint, plus up to three additional regional queries
    // once per job. Hand off at 45 calls or fewer, below the 50-call
    // instance ceiling. Durable state is in D1, never a multi-megabyte payload.
    for (let i = 0; i < 7; i++) {
      const more = await step.do(`checkpoint ${i}`, { retries: { limit: 0, delay: '1 second' } }, async () => {
        try {
          return await advance(this.env, event.payload)
        } catch (error) {
          if (error instanceof DeferredNuvioSave) return error.recovery
          throw error
        }
      })
      if (typeof more === 'object') {
        // The preceding checkpoint holds only ciphertext and an opaque ID.
        // Never repeat a provider refresh to recover from a database outage.
        await step.do(
          `save renewed session ${i}`,
          { retries: { limit: 12, delay: '2 seconds', backoff: 'exponential' } },
          () => recoverNuvioSave(this.env, more),
        )
      }
      if (!more) return
    }
    await step.do('continue', () => continueJob(this.env, event.payload))
  }
}
async function fetchWorker(request: Request, env: Env, ctx?: Pick<ExecutionContext, 'waitUntil'>) {
  const url = new URL(request.url)
  const addon = url.pathname.startsWith('/a/') || url.pathname === '/manifest.json'
  let response: Response
  try {
    if (fixture(env) && !local(url)) throw new ApiError('Local fixtures only.', 403)
    if (addon) response = await tv(request, env, url, ctx)
    else if (url.pathname.startsWith('/api/')) response = await api(request, env, url)
    else if (url.pathname === '/configure' || url.pathname === '/configure.html')
      response = await env.ASSETS.fetch(new Request(new URL('/configure', url)))
    else response = await env.ASSETS.fetch(request)
  } catch (error) {
    if (fixture(env) && !(error instanceof ApiError))
      console.warn('Local request failed', error instanceof Error ? error.message : 'unknown')
    if (!(error instanceof ApiError)) {
      const pending = recordError(env, 'http', routePhase(url), error)
      if (ctx) ctx.waitUntil(pending)
      else await pending
    }
    response =
      error instanceof ApiError
        ? Response.json({ error: error.message }, { status: error.status })
        : Response.json({ error: 'Service temporarily unavailable. Try again shortly.' }, { status: 503 })
  }
  const result = new Response(response.body, response)
  // Keep setup HTML free of injected analytics scripts. Its CSP allows only our own code.
  const setup = url.pathname === '/configure' || url.pathname === '/configure.html'
  result.headers.set('Cache-Control', setup ? 'private, no-store, no-transform' : 'private, no-store')
  result.headers.set('X-Content-Type-Options', 'nosniff')
  result.headers.set('Referrer-Policy', 'no-referrer')
  if (addon || url.pathname.startsWith('/api/') || setup)
    result.headers.set('X-Robots-Tag', 'noindex, nofollow')
  if (addon) {
    result.headers.set('Access-Control-Allow-Origin', '*')
    result.headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS')
  } else {
    result.headers.set(
      'Content-Security-Policy',
      "default-src 'self'; connect-src 'self' https://api.nuvio.tv https://api.strem.io https://link.stremio.com; form-action 'self'; img-src 'self' https://image.tmdb.org; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    )
  }
  return result
}
export default {
  fetch: fetchWorker,
  async scheduled(_controller: ScheduledController, env: Env) {
    try {
      await scheduled(env)
    } catch (error) {
      await recordError(env, 'cron', 'scheduled', error)
    }
  },
} satisfies ExportedHandler<Env>
