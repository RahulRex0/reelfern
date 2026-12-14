# Free-plan usage check

## Local results

Run `npm test -- tests/tmdb-usage.test.ts --reporter=verbose`. The test calls the Worker and its workflow code with a local D1 database. It substitutes synthetic TMDB responses, in-process workflow dispatch and step callbacks, and a controlled clock. The counts below come from that test. They do not measure a deployed Cloudflare account or represent a capacity guarantee.

| Scenario | HTTP calls | Cron calls | Workflow instances | Steps | External calls | D1 reads | D1 writes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| First import, cold caches | 2 | 0 | 7 | 53 | 190 | 3,926 | 1,316 |
| Same export again | 2 | 0 | 2 | 10 | 0 | ~2,139 | 110 |
| One day with one due profile | 0 | 24 | 2 | 11 | 6 | 2,147 | 110 |
| One For You page, 12 films | 1 | 0 | 0 | 0 | 0 | 51 | 0 |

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
