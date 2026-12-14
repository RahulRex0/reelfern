# Why a movie appears

ReelFern uses every matched movie rating. A watch without a score contributes no weight. Rated, watched and hidden IDs stay excluded even when a movie is waiting for metadata.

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

## Rows and explanations

The seven row rules are implemented in [the selector](../src/engine/index.ts). Each row holds up to 24 films. Hidden Gems uses a vote count below the pool median. New Releases looks back 365 days. A favorite director must have at least two ratings of 7 or higher. Exploration requires a positive feature link beyond country, era or runtime and some distance from the closest favorite. The Because row requires meaningful overlap with one specific favorite.

Each profile can choose up to four regional catalogs, including a combination of languages and countries. For each enabled choice, the [TMDB adapter](../src/providers/tmdb.ts) requests [Discover](https://developer.themoviedb.org/reference/discover-movie) with `with_original_language` or `with_origin_country`. The selector checks each movie's original language or list of origin countries against the selected code. A country can include multiple languages, and a language can span countries. In personalized mode, regional films must have positive affinity. A small or empty row is possible when few eligible titles are left.

All active sources take turns adding candidates to the same pool of up to 60 live movies. This bounds detail lookups and gives each regional query a chance to contribute. The first regional row keeps the manifest ID `language`, with its stored results keyed by the actual choice so a new label cannot expose a different region's previous results.

For You begins with affinity. The slider increases a novelty bonus and a penalty for nearby repeats of a franchise, director, genre or language. IMDb IDs resolve ties. An empty history gets a labeled discovery row seeded by popularity. With no rating above 5, the engine excludes high average similarity and labels exploratory choices.

The explanation search uses a small set of positive examples. It takes the strongest contributing example and the strongest actual shared coordinate. When none applies, it can use aggregate feature evidence or describe the pick as exploratory. The examples never limit which scores enter the aggregate. The TV response should omit private explanations.

## Reproducible checks

Run `npm test -- tests/engine.test.ts tests/engine-d1.test.ts tests/engine-holdout.test.ts` from the repository root. The tests compare the optimized result with direct summation using absolute error below `1e-9` for double-precision fixtures. They cover random and uniform histories, sparse metadata, edits, deletions, score monotonicity, competing tastes, all seven rows and 988 matches with 12 pending titles.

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
