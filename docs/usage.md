# Free-plan usage check

## Local results

Run `npm test -- tests/tmdb-usage.test.ts --reporter=verbose`. The test calls the Worker and its workflow code with a local D1 database. It substitutes synthetic TMDB responses, in-process workflow dispatch and step callbacks, and a controlled clock. The counts below come from that test. They do not measure a deployed Cloudflare account or represent a capacity guarantee.

| Scenario | HTTP calls | Cron calls | Workflow instances | Steps | External calls | D1 reads | D1 writes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| First import, cold caches | 2 | 0 | 8 | 60 | 256 | 7,441 | 1,539 |
| Same export again | 2 | 0 | 2 | 11 | 0 | 4,117 | 109 |
| One day with one due profile | 0 | 24 | 2 | 12 | 12 | 4,131 | 122 |
| One For You page, 20 films | 1 | 0 | 0 | 0 | 0 | 51 | 0 |

The first import starts from an existing empty profile with no cached metadata. A signed-in client posts 40 then 22 ratings. The workflow makes 62 IMDb-ID lookups against TMDB, 62 details requests for those ratings, six candidate-list requests and 60 candidate detail requests. It publishes all seven rows. The busiest instance makes 42 external calls. The busiest measured step makes 14 D1 calls, counting a SQL batch once. The first import executes 863 SQL statements in 367 D1 calls across the HTTP requests and workflows.

The repeat sends the same ratings under a different import ID. The day includes 24 manual invocations of the hourly dispatcher, with one scheduled refresh after the daily list cache expires. The TMDB responses return the same candidates. The TV measurement uses two D1 calls for a single HTTP GET for the first page and excludes calls from the client to poster hosts. Registration, the initial discovery refresh, setup polling, Trakt, and other TV activity are outside this sample.

[The D1 meter](../tests/meter.ts) sums `meta.rows_read` and `meta.rows_written` for each result, including each statement in batches. This incorporates index maintenance reported by local D1. Reads may vary slightly with generated keys. [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) explains how index changes count. [The engine notes](engine.md) record local computation timings. No per-invocation Cloudflare CPU measurements or production workflow storage figures are available from this harness.

## Live release checks on 14 December 2026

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

## Release verification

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
- The default sample includes one language. Four active regional rows can require three more list requests, for at most nine in the list step. The live candidate pool still contains at most 60 films. Each workflow instance runs up to seven processing checkpoints before handing off, allowing up to 45 provider requests per instance under the normal batch sizes.
- More unique cast, director and keyword names mean more sparse features and more writes. Edits, removals and metadata corrections reverse prior contributions. New snapshots require temporary storage until publication.
- The hourly trigger is shared. Adding users increases the due work, while the number of hourly triggers stays fixed. More than five due profiles spill into later checks. Connected Trakt accounts can refresh twice per day.
- Failed steps, deferrals and retries cost resources. The test also simulates HTTP 429 and an exhausted work budget. Both preserve the last published rows. The hourly dispatcher can resume eligible jobs. Cloudflare hard limits can prevent even a status response or catalog lookup until capacity returns.

## Operating envelope

Keep this a small noncommercial service on the Workers Free plan. Review the account-wide dashboards before inviting more users. With short synthetic histories, 53 steps per cold import alone uses about 1.8% of the 3,000-step daily allowance. Daily activity from existing profiles, retries and any unrelated services also consume capacity. The application uses conservative work reservations but cannot see every billed resource in the account.

| Resource | Free limits to review |
| --- | --- |
| [Workers](https://developers.cloudflare.com/workers/platform/limits/) | 100,000 requests per day shared with workflow invocations, 10 ms CPU per HTTP or scheduled invocation, 128 MB memory, 50 external subrequests |
| [D1](https://developers.cloudflare.com/d1/platform/limits/) and [pricing](https://developers.cloudflare.com/d1/platform/pricing/) | 500 MB per database, 5 GB shared, 5 million rows read and 100,000 rows written per day, 50 calls per invocation, 100 bound values per SQL statement |
| [Workflows](https://developers.cloudflare.com/workflows/reference/limits/) and [pricing](https://developers.cloudflare.com/workflows/reference/pricing/) | 10 ms CPU per step, 1,024 steps per instance, 3,000 steps per day, 1 GB-month storage, 50 external requests per instance |

The dispatcher uses eight-minute leases. Daily reservations stop new processing at 2,200 checkpoints or an estimated 66,000 mutation writes. Continuations, counters, session activity, retries and other work can still add usage. Budget-limited refreshes retain the published rows and become eligible after midnight UTC. Import requests can be retried after the reset.

The service limits new profiles to 60 per day and import chunks to 320 per day across users. A chunk holds at most 40 records. A profile can submit 120 import chunks or 30 edits and preference changes per minute. Creation and recovery share a limit of 12 attempts per IP every ten minutes. These controls limit spikes and do not guarantee enough daily capacity to process the maximum for every account.

Allow headroom for all account traffic. If usage approaches a hard limit, pause onboarding, reduce work or wait for the quota reset. Never upgrade the plan automatically.

## Hybrid AI workload benchmarks (100 – 1,000 profiles)

Run `npx tsx scripts/benchmark-capacity.ts` to reproduce both the **measured local primitives** and the **projected daily scaling** below. See [Workers AI budget controls](ai-budget.md) for the verified free-tier limits (`10,000` Neurons/day account limit; `8,000` Neuron local ceiling; `154` microNeurons/token for `embeddinggemma-2` and `1,542` input / `10,158` output microNeurons/token for `granite-4.0-h-micro`).

### Measured local values (Node 26, single profile)

- `scoreBatch(90)` with 128-dim semantic scoring: **1.209 ms** median, **1.421 ms** p95 CPU wall time (safely below Cloudflare's 10 ms step CPU budget).
- `calibrate` + `selectSpecificRows` (4 rows): **0.967 ms** median, **1.922 ms** p95.
- Storage footprint: **172 bytes** per packed embedding (`movie_embeddings`), **473 bytes** per sample movie JSON, **7,004 bytes** average per published 24-pick shelf.
- Scheduler optimization: batching `score` at 90 candidates, `publish` at 4 rows, and `scheduled` cron dispatch at `LIMIT 10` cuts a warm daily refresh to ~12–15 workflow steps (~240 refreshes/day cron throughput).

### Projected daily workloads (theoretical estimates from measured unit costs)

| Active profiles | Scenario | Embed cache hit | Explain cache hit | AI Neurons / day | Workflow steps / day | D1 reads / day | D1 writes / day | D1 storage | Fits Workers Free? |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 100 | Cold onboarding (same day) | 75% | 0% | 5,144 | 4,200 | 810,000 | 162,000 | 19.8 MB | No (steps & D1 writes) |
| **100** | **Steady daily refresh** | **95%** | **88%** | **628** | **1,500** | **460,000** | **15,500** | **17.9 MB** | **Yes (~3,000 monthly active)** |
| 250 | Cold onboarding | 75% | 0% | 12,860 | 10,500 | 2,025,000 | 405,000 | 48.1 MB | No |
| 250 | Steady daily refresh | 95% | 88% | 1,570 | 3,750 | 1,150,000 | 38,750 | 43.5 MB | No (Workflow steps > 3,000) |
| 500 | Cold onboarding | 75% | 0% | 25,719 | 21,000 | 4,050,000 | 810,000 | 95.2 MB | No |
| 500 | Steady daily refresh | 95% | 88% | 3,140 | 7,500 | 2,300,000 | 77,500 | 86.0 MB | No (Workflow steps > 3,000) |
| 1,000 | Cold onboarding | 75% | 0% | 51,439 | 42,000 | 8,100,000 | 1,620,000 | 179.3 MB | No |
| 1,000 | Steady daily refresh | 95% | 88% | 6,279 | 15,000 | 4,600,000 | 155,000 | 171.0 MB | No (Workflow steps & D1 writes) |

**Realistic Free-plan capacity & remaining limitations:**
- **Daily & monthly capacity:** On Workers Free, **~100–140 steady-state daily-refreshing profiles** fit comfortably within all limits (~628 AI Neurons/day = 6.3% of the 10,000 Neuron cap, ~1,500 Workflow steps/day = 50% of the 3,000 step cap, ~15,500 D1 writes/day = 15.5% of the 100k cap). Staggering onboarding across days supports **~1,500–3,000 monthly active users** (assuming periodic rather than daily refreshes for casual viewers); pushing **250+ profiles all refreshing on the exact same day** hits Cloudflare's 3,000 Workflow steps/day ceiling before hitting the AI Neuron or D1 storage ceilings.
- **Remaining limitations:** Onboarding 100 profiles simultaneously in a single 24-hour window exceeds the 3,000 Workflow steps/day limit (`spend('steps', 2200, day)` defers excess jobs cleanly until UTC midnight without losing saved rows). Obscure/non-English films lacking TMDB `overview` text rely on genres/keywords/credits for embeddings and deterministic explanations. Local benchmarks measure Node 26 wall time and local D1 counts rather than live Cloudflare edge CPU microseconds.
