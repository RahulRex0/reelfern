# Why a movie appears

ReelFern uses every matched movie rating. Completed movies from Nuvio or Stremio add a weaker, separate signal. The manual Watched flag only excludes a film. Rated, watched and hidden IDs stay excluded even when a movie is waiting for metadata.

## Model

The version 1 vocabulary has one nonnegative coordinate per observed feature. Each film contributes each coordinate at most once. The weights are heuristic. A shared director or distinctive keyword should matter more than a shared runtime.

| Feature | Weight before normalization |
| --- | ---: |
| Director | 3.2 |
| Keyword, first 12 | 2.4 |
| Actor, first 6 | 1.9 |
| Genre | 1.35 |
| Original language | 1.2 |
| Country | 0.8 |
| Release decade | 0.65 |
| Half-hour runtime band | 0.5 |

Divide by Euclidean length. A film with no usable features has zero overlap. It still contributes its score to the baseline. Increment the feature version and rebuild the aggregate whenever vocabulary or weights change.

For rated vectors `xᵢ`, scores `rᵢ` and candidate `q`, maintain `A = Σxᵢ` and `B = Σrᵢxᵢ`. Adding a title updates both sums. Removing it subtracts its saved inputs. An edit removes the prior inputs before adding the new ones. The baseline is `b = clamp((Σrᵢ + 110) / (n + 20), 4.5, 6.5)`.

Linearity gives the equivalence directly.

```text
Σ dot(q, xᵢ) = dot(q, A)
Σ dot(q, xᵢ) (rᵢ - b) = dot(q, B) - b dot(q, A)
affinity = [dot(q, B) - b dot(q, A)] / [5.5 (2 + dot(q, A))]
```

Only the candidate's coordinates need to be read. A shift in the baseline never requires reweighting old entries. With 56 tens, a 9, a 7, a 2 and three 1s, the mean is 9.37 and the baseline is 6.5. A 9 adds evidence in favor of a match. A 1 does the opposite.

## How watch history influences a pick

Every matched watch is excluded, including ones outside the scoring window. A movie with any personal rating uses that rating alone. Hidden titles and unresolved movies cannot contribute viewing evidence. If both services record the same film or supply different IDs that map to it, the most recent watch counts once. Removing a watch from one source keeps the movie excluded while the other still lists it. An IMDb rating of 1 stays negative even when the film is also in the watch history.

The [scoring query](../src/server/aggregate.ts) selects up to 40 recent, distinct, matched movies from the combined history without ratings or hidden flags. For each, build a unit vector from director, keywords, cast, genre and original language. Skip empty vectors. Use the starting weight 1 for the newest movie and weight `1 / (1 + i / 10)` for each subsequent movie at zero-based position `i`. Their weighted average is `W`. This keeps the signal bounded as the history grows.

For a candidate `q`, let `r` be the explicit affinity above and `s = 0.03 × dot(q, W)`. When no watch evidence is available, `s = 0`.

| Evidence from explicit ratings | Affinity used for ranking |
| --- | --- |
| No shared features | `s` |
| Shared features and positive affinity | `r + min(s, r / 4)` |
| Shared features and neutral or negative affinity | `r` |

History can add at most 0.03 to a score. Where a candidate has a positive match from ratings, those ratings supply at least 80% of the combined affinity. The separate exploration and diversity adjustments still apply. The weights are design choices. Watches never create scores, alter the rating baseline or qualify a film as a favorite. A profile with only watch history can get personalized picks. The private preview identifies an actual shared feature when a watch contributed.

## Rows and explanations

The [selector](../src/engine/index.ts) aims for at least 20 eligible unseen films per row and retains up to 24. Some rows will be shorter. Hidden Gems requires a vote count below the pool median. New Releases looks back 365 days. A favorite director must have at least two ratings of 7 or higher. With no qualifying director, that row stays empty.

Two rows can broaden their criteria when fewer than 20 movies qualify. Stronger matches are selected first. Both rows require positive affinity.

- **Because You Watched…** uses your most recently watched movies first (falling back to positive ratings when no watch timestamps exist). It first uses films with similarity of at least 0.10 to those recent anchors, then adds films with similarity down to 0.03 when they share a director, actor, keyword or genre. The explanation identifies the shared feature.
- **Outside Your Comfort Zone** excludes every film (and franchise collection) selected for **For You** when enabled, requires a shared meaningful feature beyond country, era, runtime or weak adaptation/sequel tags, and prioritizes novelty above 0.15 before filling to 20 above 0.05. Near-identical titles stay out.

The selector can process one or more rows per call. With an identical candidate snapshot, preferences and reference time, a separately computed row matches the same row in a full selection.

Each profile can choose up to four regional catalogs, including a combination of languages and countries. For each enabled choice, the [TMDB adapter](../src/providers/tmdb.ts) requests [Discover](https://developer.themoviedb.org/reference/discover-movie) with `with_original_language` or `with_origin_country`. The selector checks each movie's original language or list of origin countries against the selected code. A country can include multiple languages, and a language can span countries. In personalized mode, regional films must have positive affinity. A small or empty row is possible when few eligible titles are left.

TMDB discovery, regional queries and suggestions from favorites feed the same bounded candidate pool. This limits detail lookups while allowing each regional query to contribute. The first regional row keeps the manifest ID `language`, with its stored results keyed by the actual choice so a new label cannot expose a different region's previous results.

For You begins with affinity. The slider increases a novelty bonus and a penalty for nearby repeats of a franchise, director, genre or language. IMDb IDs resolve ties. An empty history gets a labeled discovery row seeded by popularity. With no rating above 5, the engine excludes high average similarity and labels exploratory choices.

The explanation search uses a small set of positive examples. It takes the strongest contributing example and the strongest actual shared coordinate. When none applies, it can use aggregate feature evidence or describe the pick as exploratory. The examples never limit which scores enter the aggregate. The TV response should omit private explanations.

## Reproducible checks

Run `npm test -- tests/engine.test.ts tests/engine-d1.test.ts tests/engine-holdout.test.ts tests/history-ranking.test.ts` from the repository root. The tests compare the optimized result with direct summation using absolute error below `1e-9` for double-precision fixtures. They cover random and uniform histories, sparse metadata, edits, deletions, score monotonicity, competing tastes, all seven rows and 988 matches with 12 pending titles.

[The evaluation](../src/engine/evaluate.ts) splits by rating date. Supply one record per movie and only metadata available at the cutoff, including the popularity snapshot. The oldest 80% supply every training input. Both rankers receive the same eligible candidates, and only withheld labels count toward the metrics. An unjudged choice counts as neither a hit nor an intrusion. Tied split dates, tiny samples and missing score extremes flag sparse results.

In the deterministic 200-film fixture, the first 160 ratings trained the model and the newest 40 formed the candidate pool. Flipping all 40 held-out scores preserves both rankings. The synthetic fixture deliberately repeats preferences, so these counts check the implementation and cannot predict real viewing outcomes.

| Ranker | Judged in top 20 | Hits at 8–10 | Intrusions at 1–3 |
| --- | ---: | ---: | ---: |
| ReelFern | 20 | 20 | 0 |
| Popularity | 20 | 10 | 7 |

Local Node 22.22.2 timings below measure wall time for the pure in-memory functions, with 80 fixture candidates, 12 examples and 190 iterations after 10 warmups. They omit D1, JSON, networking and workflow overhead. See the [usage report](usage.md) for Cloudflare CPU samples.

| Matched films | Median aggregate rebuild | Median ranking | 95th percentile ranking |
| ---: | ---: | ---: | ---: |
| 62 | 0.12 ms | 0.87 ms | 1.03 ms |
| 1,000 | 1.73 ms | 0.95 ms | 1.13 ms |

The fixture reuses a small vocabulary. A separate stress run with unique names and keywords needed roughly 1.9 MB to serialize a whole 1,000-film aggregate and about 9 ms to parse it locally. Persisting sparse coordinates separately and reading only matching coordinates avoids that cost.

## Hybrid AI scoring and personalized explanations

When Cloudflare Workers AI (`env.AI`) is bound outside fixture mode, ReelFern upgrades the ranking and preview without replacing the mathematical engine above:

1. **Semantic embeddings (`@cf/google/embeddinggemma-2`, 128 dimensions):** [src/server/semantic.ts](../src/server/semantic.ts) builds one shared embedding per public movie (`movieText` of title, overview, genres and meaningful keywords) and stores it in `movie_embeddings` keyed by `(id, model, signature)`. Embeddings are shared across all profiles and regenerated only when the movie's metadata signature or model key changes.
2. **Full-history semantic taste profile:** For each profile, `tastePage` combines **every** matched rating (both positive and negative, weighted by `score - baseline`) into a normalized taste vector. During `publish`, `calibrate` z-normalizes semantic similarity over the candidate pool and blends **60% metadata affinity + 40% semantic affinity** (`DEFAULT_SEMANTIC_WEIGHT = 0.4`). If any rating lacks an embedding or the AI budget is exhausted, the job safely falls back to 100% metadata affinity.
3. **Personalized explanations (`@cf/ibm-granite/granite-4.0-h-micro`):** [src/server/explanations.ts](../src/server/explanations.ts) runs only after publication rows are selected and deduplicates `(movieId, evidence)` pairs across all enabled catalogs (e.g. a film appearing in both *For You* and *Hidden Gems* is generated once). Each entry in `explanations` is keyed by `(profile, id, evidence)` where `evidence` hashes model version, prompt version, row role (`match`, `because`, `explore`, `directors`), semantic state and supporting reference titles/traits — so adding an unrelated rating never invalidates cached explanations.
4. **Grounded validation & zero-AI TV reads:** Granite responses use strict JSON schema mode and pass `validateExplanation` (word count bounds, no HTML/URLs, no weak sequel clichés, quoted-title verification against supplied facts, and required exploratory framing for `explore` rows). Any failed or uncached item retains its deterministic explanation. Stremio/Nuvio catalog endpoints (`/a/:token/...`) read precomputed `shelves` from D1 and never invoke AI.

### Measured hybrid holdout evaluation

Running `npx tsx scripts/evaluate-hybrid.ts` on the 500-movie synthetic holdout suite (400 train / 100 held-out, across all four combinations of reversed director and plot preferences) produced:

| Approach | Hits in top 20 (≥ 8/10) | Intrusions (≤ 3/10) | Mean score | NDCG@20 |
| --- | ---: | ---: | ---: | ---: |
| Original (`a11ad6d` tags) | 10–13 | 0 | 7.45–7.95 | 0.830–0.907 |
| Metadata-only (v2 meaningful filter) | 11 | 0 | 7.70 | 0.850–0.912 |
| Semantic-only (plot embeddings) | 9 | 0 | 7.30 | 0.818–0.858 |
| **Hybrid (60% metadata + 40% semantic)** | **18** | **0** | **8.40** | **0.990–0.9999** |
| **For You row (hybrid + diversity)** | **18** | **0** | **8.40** | **0.986–0.9999** |
