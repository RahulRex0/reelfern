# Free-plan usage check

[reelfern.me](https://reelfern.me/) · [Set up ReelFern](https://reelfern.me/configure) · [Install on TV](../README.md#install-on-android-tv)

## Local D1 measurements without AI or connected history

Run `npm test -- tests/tmdb-usage.test.ts --reporter=verbose`. The test calls the Worker and its workflow code with a local D1 database. It substitutes synthetic TMDB responses, in-process workflow dispatch and step callbacks, and a controlled clock. The counts below come from that test. They do not measure a deployed Cloudflare account or represent a capacity guarantee.

| Scenario | HTTP calls | Cron calls | Workflow instances | Steps | External calls | D1 reads | D1 writes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| First import, cold caches | 2 | 0 | 8 | 59 | 256 | 8,413 | 1,531 |
| Same export again | 2 | 0 | 1 | 4 | 0 | 4,922 | 75 |
| One day with one due profile | 0 | 24 | 1 | 7 | 12 | 4,983 | 99 |
| First nonempty For You page that UTC day, 20 films | 1 | 0 | 0 | 0 | 0 | 52 | 1 |
| Same page again that day | 1 | 0 | 0 | 0 | 0 | 51 | 0 |

The first import starts from an existing empty profile with no cached metadata. A signed-in client posts 40 then 22 ratings. The workflow makes 62 IMDb-ID lookups against TMDB, 62 details requests for those ratings, 12 list and credit requests and 120 candidate detail requests. It publishes all seven rows. The busiest instance makes 42 external calls. The busiest measured step makes 14 D1 calls, counting a SQL batch once. The first import executes 1,055 SQL statements in 417 D1 calls across the HTTP requests and workflows.

The repeat sends the same ratings under a different import ID. The day includes 24 manual invocations of the hourly dispatcher, with one scheduled refresh after the daily list cache expires. The TMDB responses return the same candidates. A TV page uses two D1 reads. The first nonempty response per profile each UTC day schedules a conditional update. Concurrent requests can issue multiple attempts but change one row at most. These counts exclude poster requests. Registration, the initial discovery refresh, setup polling, Trakt, and other TV activity are outside this sample.

[The D1 meter](../tests/meter.ts) sums `meta.rows_read` and `meta.rows_written` for each result, including each statement in batches. This incorporates index maintenance reported by local D1. Reads may vary slightly with generated keys. [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) explains how index changes count. [The engine notes](engine.md) record local computation timings. No per-invocation Cloudflare CPU measurements or production workflow storage figures are available from this harness.

## Historical checks on 14 December 2026

These live checks and the release verification below predate the hybrid ranker. Use them only as a baseline for the named versions.

The original regional build (`b8beacb`) ran at 100% on Workers Free. [Cloudflare GraphQL Analytics](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/) returned the following `workersInvocationsAdaptive` observations for ReelFern from 04:40:18 to 07:31:03 UTC. These aggregate measurements include browser and API verification traffic with synthetic profiles. The API reports CPU in microseconds, converted here to milliseconds.

| Event | Requests | Errors | Subrequests | CPU p50 | CPU p95 | CPU p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| HTTP fetch | 77 | 0 | 7 | 3.375 ms | 9.267 ms | 13.696 ms |
| Scheduled trigger | 3 | 0 | 0 | 3.069 ms | 3.944 ms | 3.944 ms |
| RPC | 11 | 0 | 94 | 42.134 ms | 76.340 ms | 76.340 ms |

The next revision ([`d8dd934`](https://github.com/RahulRex0/reelfern/commit/d8dd9346fef33158b925af020e2ac7a462fc17ff)) batched preview queries with progress and counts. The [regression test](../tests/worker.test.ts) verifies three D1 calls for the full authenticated status response with ten enabled previews, down from thirteen. Cloudflare served 100% of traffic on version `4cde0ff4-ad78-4fb1-a991-c5117e189ef6` at the time of the second sample, from 07:34:35 to 07:36:17 UTC.

| Event | Requests | Errors | Subrequests | CPU p50 | CPU p95 | CPU p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| HTTP fetch | 69 | 0 | 7 | 2.407 ms | 8.144 ms | 13.218 ms |
| RPC | 9 | 0 | 16 | 27.356 ms | 49.863 ms | 49.863 ms |

Traffic and cache state varied between the two small samples. The RPC figures cover invocations and cannot establish CPU used by an individual workflow step. HTTP p99 exceeded the 10 ms target in both samples. Cloudflare [allows occasional spikes](https://developers.cloudflare.com/workers/platform/limits/#cpu-time). Repeated overruns can terminate requests. Monitor CPU and invocation errors before expanding access.

The live hourly trigger ran successfully three times. A due profile was separately exercised with the local scheduled event and produced seven published rows. The live end-to-end refresh used a manual request. We did not observe a scheduled refresh for a real viewer.

### Earlier release verification

A clean checkout passed 60 Vitest checks in eight suites, four Chromium tests and three WebKit tests using iPhone 14 emulation. The local migrations, generated types, TypeScript checks, lint, build, dry run and fixture smoke test passed. No physical TV was used. See the [Android TV checklist](../README.md#install-on-android-tv).

Using a disposable profile on the live site, Chromium imported a CSV containing five synthetic scores and dates on public movie IDs. All five matched through TMDB. The original TV link and its saved data survived redeployment. Replacing Malayalam with four regional catalogs produced the following verified results in the same profile.

| Catalog | Films on first page |
| --- | ---: |
| Tamil | 7 |
| Hindi | 8 |
| South Korea | 8 |
| India | 12 |

Each dashboard preview matched the first eight TV results or all films on shorter pages. A separate live smoke test checked all seven default catalogs, paging, a poster, manual refresh, rating edits, immediate exclusion and recomputation. Rotation disabled the old link. The tests revoked the active links and deleted the disposable profiles. Live IMDb profile sync and Trakt were disabled.

## What changes the totals

- A new profile starts with discovery even before the CSV arrives. Users share cached film details and public list responses. Movie details normally expire after seven days. Failed matches are retried after one day. A new or stale title may require two external calls. New candidates require a details call each.
- The default sample includes one language. Four active regional rows can require three more list requests, for at most nine in the list step. TMDB can contribute up to 340 candidates. Each workflow instance runs up to seven processing checkpoints before handing off.
- More unique cast, director and keyword names mean more sparse features and more writes. Edits, removals and metadata corrections reverse prior contributions. New snapshots require temporary storage until publication.
- The hourly trigger is shared. Adding users increases the due work, while the number of hourly triggers stays fixed. The dispatcher selects up to ten due profiles per hour. Connected Nuvio, Stremio or Trakt profiles can refresh twice per day. Retries also compete for dispatch slots.
- Failed steps, deferrals and retries cost resources. The test also simulates HTTP 429 and an exhausted work budget. Both preserve the last published rows. The hourly dispatcher can resume eligible jobs. Cloudflare hard limits can prevent even a status response or catalog lookup until capacity returns.

## Operating envelope

Keep this a small noncommercial service on the Workers Free plan. Review the account-wide dashboards before inviting more users. Daily activity from existing profiles, retries and any unrelated services also consume capacity. The application uses conservative work reservations but cannot see every billed resource in the account.

| Resource | Free limits to review |
| --- | --- |
| [Workers](https://developers.cloudflare.com/workers/platform/limits/) | 100,000 requests per day shared with workflow invocations, 10 ms CPU per HTTP or scheduled invocation, 128 MB memory, 50 external subrequests |
| [D1](https://developers.cloudflare.com/d1/platform/limits/) and [pricing](https://developers.cloudflare.com/d1/platform/pricing/) | 500 MB per database, 5 GB shared, 5 million rows read and 100,000 rows written per day, 50 calls per invocation, 100 bound values per SQL statement |
| [Workflows](https://developers.cloudflare.com/workflows/reference/limits/) and [pricing](https://developers.cloudflare.com/workflows/reference/pricing/) | 10 ms CPU per step, 1,024 steps per instance, 3,000 steps per day, 1 GB-month storage, 50 external requests per instance |

The dispatcher uses eight-minute leases and selects up to 50 due profiles per hourly cron. Daily reservations are sized to stay inside Cloudflare Workers Paid ($5/month) included allowances (500k Workflows steps/mo, 50M D1 rows written/mo, 25B D1 rows read/mo, 10M requests/mo) with no overage charges: stopping new processing at 14,500 checkpoints (up to ~16,571 Workflows steps/day including handoffs) or 1,500,000 estimated mutation writes per UTC day, and 9,500 Workers AI Neurons/day (staying inside the 10,000/day free AI allowance). Once a budget is reached, the dispatcher defers due profiles to midnight UTC before creating new Workflow instances.

The service limits new profiles to 2,500 per day and import chunks to 10,000 per day across users (imports also draw from the daily mutation budget). A chunk holds at most 40 records. A profile can submit 120 import chunks or 30 edits and preference changes per minute. Creation and recovery share a limit of 12 attempts per IP every ten minutes.

Allow headroom for all account traffic. If usage approaches a hard limit, pause onboarding, reduce work or wait for the quota reset. Never upgrade the plan automatically.

## Hybrid ranking and linked refreshes

Run `npx tsx scripts/benchmark-capacity.ts` locally with the project dependencies installed. The script uses 62 synthetic ratings, 20 timestamped watches, 380 candidates and nine rows. Distinct 128-dimensional synthetic vectors exercise multiple taste centers. The script fails if calibration leaves every affinity unchanged. Earlier runs used identical vectors and could skip the blend.

The script times scoring and serializing 90 candidates, then loading all five scoring checkpoints, recalibrating and publishing three rows at a time with prior exposures. Timings are local Node wall time. They exclude D1, network and inference. They cannot establish edge CPU headroom. Serialized byte counts exclude database and index overhead.

### Where the work goes

- [Embedding and neighbor lookup](../src/server/semantic.ts) gives rated titles priority. A job admits at most 18 batches of 24 missing vectors and processes ratings in pages of 160. Semantic ranking needs at least 60% rating coverage. A rotating window of up to 512 cached movies supplies up to 192 eligible vectors for comparison. At most 40 additional movies join the TMDB pool, for a combined ceiling of 380.
- [Wording selection](../src/server/explanations.ts) considers the first five cards per row. An explanation checkpoint handles up to three batches of eight choices. Cached choices, repeated evidence and movies without an eligible alternative reduce demand. Deterministic text remains available when inference stops. The [shared AI ledger](ai-budget.md) reserves up to 9,500 estimated Neurons per UTC day.
- [Refresh processing](../src/server/jobs.ts) reserves a checkpoint and estimated mutations before each phase. A [workflow handoff](../src/worker.ts) adds one step after every seven processing checkpoints if work remains. The hourly dispatcher limit describes dispatch attempts. It cannot predict completed refreshes.

### Daily demand for one profile

The following arithmetic assumes warm movie metadata and embeddings, one page per source, no retries and the full nine-row sample. The last scenario assumes 45 distinct eligible wording choices per run, each successfully saved. Mutation reservations include phase costs and those fresh choices only. Updates to existing shelves, history changes, cleanup and other work can increase usage.

| Scenario | Runs per day | Processing checkpoints per day | Steps including handoffs | Minimum mutation reservations |
| --- | ---: | ---: | ---: | ---: |
| Unlinked, cached wording | 1 | 9 | 10 | 154 |
| One linked history service, cached wording | 2 | 20 | 22 | 332 |
| One linked history service, 45 fresh choices per run | 2 | 22 | 24 | 454 |

At 100 linked profiles the cached scenario requests 2,000 checkpoints (2,200 Workflows steps including handoffs) and at least 33,200 mutation reservations a day — both within ReelFern’s Free-plan budgets. Cold metadata, fresh AI wording, or retries can still trigger deferrals. The benchmark reports demand before deferrals. It does not estimate monthly users, AI token volume, storage growth or actual D1 row counts for linked accounts. Use the [operator report](ai-budget.md#operator-report) and account dashboards before increasing access.
