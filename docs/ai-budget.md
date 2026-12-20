# Workers AI budget and fallbacks

[reelfern.me](https://reelfern.me/) · [Set up ReelFern](https://reelfern.me/configure) · [Install on TV](../README.md#install-on-android-tv)

## Models and published rates

Checked on 20 December 2026. [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) includes 10,000 Neurons per account per UTC day. On Workers Free, exceeding that allowance stops requests until the daily reset. On Workers Paid, Cloudflare bills additional usage at $0.011 per 1,000 Neurons. ReelFern never purchases credits or upgrades a plan.

| Model | Input Neurons per million tokens | Output Neurons per million tokens | Published dollar rates per million tokens |
| --- | ---: | ---: | --- |
| [Qwen3 Embedding 0.6B](https://developers.cloudflare.com/workers-ai/models/qwen3-embedding-0.6b/) | 1,075 | — | $0.0118 input |
| [IBM Granite 4.0 H Micro](https://developers.cloudflare.com/workers-ai/models/granite-4.0-h-micro/) | 1,542 | 10,158 | $0.017 input and $0.112 output |

Both model pages describe Cloudflare-hosted models with zero data retention and no paid-plan requirement. [Workers AI limits](https://developers.cloudflare.com/workers-ai/platform/limits/) list default rates of 3,000 text embedding requests and 300 text generation requests per minute. Actual availability, latency and limits can change. Check pricing again before changing model IDs.

- `@cf/qwen/qwen3-embedding-0.6b` receives an array of public movie descriptions in [`text`](https://developers.cloudflare.com/workers-ai/models/qwen3-embedding-0.6b/schema-input.json). Rated films and candidates use the same format without query instructions. The adapter expects one [1,024-dimensional vector](https://developers.cloudflare.com/ai-search/configuration/models/supported-models/#embedding) per film in `data` and checks `shape` when present. It rejects nonfinite or zero-length vectors before normalization. ReelFern limits batches to 32 descriptions, 4,096 UTF-8 bytes per film and 65,536 bytes combined.
- `@cf/ibm-granite/granite-4.0-h-micro` accepts a [prompt and JSON response schema](https://developers.cloudflare.com/workers-ai/models/granite-4.0-h-micro/sync-input.json). Input text plus schema is limited to 16,384 UTF-8 bytes with at most 2,048 generated tokens per batch. The adapter accepts an object or JSON-encoded object in the response. [JSON mode](https://developers.cloudflare.com/workers-ai/features/json-mode/) can fail. The publisher must also validate the evidence behind each explanation before saving it.

Inference runs through the Worker's AI binding. The adapter has no HTTP fallback, external model server or API key. Local fixtures and deployments without the binding skip inference. Explanations may involve movie titles and preference evidence. Do not include session credentials, user identifiers, access links or raw rating exports in model requests.

## Switching embedding models

Qwen uses about seven times as many Neurons per input token as the previous model. The daily budget stays the same. The [refresh workflow](../src/server/semantic.ts) rebuilds the shared cache as it encounters movies, prioritizing rated films. Vectors from the previous model cannot count toward Qwen coverage. Larger libraries may need several refreshes before at least 60% of rated films have matching vectors. In the meantime, ReelFern can still rank films using ratings, watch history and metadata.

## Reservation and recovery

The [adapter](../src/providers/ai.ts) shares a [D1 ledger](../migrations/0007_ai_budget.sql) across all ReelFern profiles, both models and all workflows. All instances in an account must use the same ledger for this control to apply. It cannot observe other Workers or interactive playground use. Leave headroom and review the account-wide Cloudflare dashboard.

The app allows at most 9,500 estimated Neurons per UTC day. Every attempt, including a later retry, must win a conditional D1 write before calling the model. The sum of reservations and reconciled usage includes calls still in flight. If D1 cannot confirm a reservation, inference is skipped. No profile gets a separate allowance.

The estimate uses one input token per UTF-8 byte of serialized JSON plus 128 tokens per embedding document or 256 per explanation batch. It includes the output cap at the full completion rate. Integer accounting uses millionths of a Neuron. For example, a reported 1,000 Granite input tokens and 250 output tokens consume an estimated 4.0815 Neurons. This assumes no cached-input discount.

A valid usage report replaces only that call’s estimate. The [Qwen response schema](https://developers.cloudflare.com/workers-ai/models/qwen3-embedding-0.6b/schema-output.json) does not promise token counts. Missing or inconsistent token reports, interruptions and timeouts retain the full estimate. An overestimate can temporarily reduce available capacity. An unexpectedly higher provider report debits the excess and pauses that model for the rest of the day. The ledger is an estimate, and Cloudflare enforces the actual account limit.

New inference pauses in the final 30 seconds before UTC midnight. A model error pauses that model for a minute. There is a 20-second request timeout and no immediate retry loop. A later refresh can retry missing results. Failed requests leave ordinary ranking and deterministic explanations available. The catalog read path never calls either model.

## Operator report

From a trusted checkout, run `npx tsx scripts/admin.ts --remote` to read today's aggregate counters from the database configured in `wrangler.live.jsonc`. This requires the operator's existing Wrangler permissions. For a migrated local D1 database use `npx tsx scripts/admin.ts --local`. No administration route or additional shared secret is exposed.

- `refreshedLast24h` counts non-fixture profiles with a completed refresh during that period. It includes automatic updates. It cannot measure audience size or playback.
- `reservations` compares estimated usage with ReelFern’s admission limits. Checkpoints include admitted processing steps. Cloudflare also accounts for other work such as workflow handoffs.
- `requests` counts admitted model requests. `reconciled` counts those with a valid provider token report. `tokens` separates confirmed counts from the remaining conservative estimates.
- Each cache hit rate is measured over recorded item lookups. Unknown rates are null. Fallbacks are counts of batches skipped or rejected. Caches and fallback metrics are best effort. A crash or D1 outage can leave counters incomplete.

The report prints no profile IDs, rating history, titles, prompts or provider messages. The ledger stores only daily aggregates. Use the [usage report](usage.md) for workload assumptions. Run `npm test -- tests/ai-budget.test.ts` for simulated concurrent reservations, model errors, quota exhaustion, usage reconciliation and rollover tests.
