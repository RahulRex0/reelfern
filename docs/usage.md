# Free-plan usage check

## Local results

Run `npm test -- tests/tmdb-usage.test.ts --reporter=verbose`. The test calls the Worker and its workflow code with a local D1 database. It substitutes synthetic TMDB responses, in-process workflow dispatch and step callbacks, and a controlled clock. The counts below come from that test. They do not measure a deployed Cloudflare account or represent a capacity guarantee.

| Scenario | HTTP calls | Cron calls | Workflow instances | Steps | External calls | D1 reads | D1 writes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| First import, cold caches | 2 | 0 | 7 | 53 | 190 | 4,686 | 1,242 |
| Same export again | 2 | 0 | 2 | 10 | 0 | ~2,906 | 108 |
| One day with one due profile | 0 | 24 | 2 | 11 | 6 | 3,039 | 104 |
| One For You page, 12 films | 1 | 0 | 0 | 0 | 0 | 51 | 0 |

The first import starts from an existing empty profile with no cached metadata. A signed-in client posts 40 then 22 ratings. The workflow makes 62 IMDb-ID lookups against TMDB, 62 details requests for those ratings, six candidate-list requests and 60 candidate detail requests. It publishes all seven rows. The busiest instance makes 42 external calls. The busiest measured step makes 13 D1 calls, counting a SQL batch once. The first import executes 819 SQL statements across the HTTP requests and workflows.

The repeat sends the same ratings under a different import ID. The day includes 24 manual invocations of the hourly dispatcher, with one scheduled refresh after the daily list cache expires. The TMDB responses return the same candidates. The TV measurement is a single HTTP GET for the first page and excludes calls from the client to poster hosts. Registration, the initial discovery refresh, setup polling, Trakt, and other TV activity are outside this sample.

[The D1 meter](../tests/meter.ts) sums `meta.rows_read` and `meta.rows_written` for each result, including each statement in batches. This incorporates index maintenance reported by local D1. Reads may vary slightly with generated keys. [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) explains how index changes count. [The engine notes](engine.md) record local computation timings. No per-invocation Cloudflare CPU measurements or production workflow storage figures are available from this harness.

## What changes the totals

- A new profile starts with discovery even before the CSV arrives. Users share cached film details and public list responses. Movie details normally expire after seven days. Failed matches are retried after one day. A new or stale title may require two external calls. New candidates require a details call each.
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

Allow headroom for all account traffic. If usage approaches a hard limit, pause onboarding, reduce work or wait for the quota reset. Never upgrade the plan automatically.
