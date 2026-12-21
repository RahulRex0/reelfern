# Why a movie appears

[reelfern.me](https://reelfern.me/) · [Set up ReelFern](https://reelfern.me/configure) · [Install on TV](../README.md#install-on-android-tv)

ReelFern uses every matched movie rating. Completed movies from Nuvio, Stremio or [Trakt](sources.md#optional-trakt-sign-in) and dated watches from a [Letterboxd import](sources.md#letterboxd) add a weaker, separate signal. Letterboxd watches without a diary date only exclude the movie from recommendations. A dated manual watch can also anchor the recent-watch row. Rated, watched and hidden IDs stay excluded even when a movie is waiting for metadata.

## Model

The version 2 vocabulary has one nonnegative coordinate per observed feature. Each film contributes each coordinate at most once. The weights are heuristic. A shared director or distinctive keyword should matter more than a shared runtime.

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

Every matched watch is excluded, including ones outside the scoring window. A movie with any personal rating uses that rating alone. Hidden titles and unresolved movies cannot contribute viewing evidence. If several sources record the same film or supply different IDs that map to it, the most recent watch counts once. Removing a watch from one source keeps the movie excluded while another source still lists it. An IMDb rating of 1 stays negative even when the film is also in the watch history.

The [scoring query](../src/server/aggregate.ts) selects up to 40 recent, distinct, matched movies from the combined history without ratings or hidden flags. For each, build a unit vector from director, keywords, cast, genre and original language. Skip empty vectors. Use weight `2^(-days / 60) / (1 + i / 10)` at zero-based position `i`. An unavailable timestamp leaves the age factor at one. Divide the weighted sum by total weight or one, whichever is larger, to form `W`. This keeps the signal bounded as the history grows.

For a candidate `q`, let `r` be the explicit affinity above and `s = 0.03 × sqrt(dot(q, W))`. When no watch evidence is available, `s = 0`.

| Evidence from explicit ratings | Affinity used for ranking |
| --- | --- |
| No shared features | `s` |
| Shared features and positive affinity | `r + min(s, r / 4)` |
| Only runtime or decade overlaps, affinity is neutral or negative and a watch matches | `s` |
| Other shared features and neutral or negative affinity | `r` |

History can add at most 0.03 to a score. Where a candidate has a positive match from ratings, those ratings supply at least 80% of the combined affinity. The separate exploration and diversity adjustments still apply. The weights are design choices. Watches never create scores, alter the rating baseline or qualify a film as a favorite. A profile with only watch history can get personalized picks. The private preview identifies an actual shared feature when a watch contributed.

## Finding films

The [reference query](../src/server/references.ts) takes up to 64 positive ratings in rounds across languages. Deterministic tie breaks avoid favouring the earliest IMDb numbers. [Representative selection](../src/engine/interests.ts) then chooses up to 12 examples. High scores help, while a repeated franchise and close resemblance to a previous choice reduce priority. This smaller sample gives less common interests a chance without discarding the full rating history.

The latest eligible completed or manually marked watch anchors the recent row. A positive rating date stands in when no matching watch is available. Low scores and hidden titles cannot anchor the row. One related-film request goes to that film and the other rotates daily among different favourites when available. Lists for regions, recent releases, directors, popularity and high community scores feed a base pool of up to 340 films.

For each enabled language, [discovery](../src/providers/tmdb.ts) aims for 200 distinct movie IDs before personal exclusions and full detail checks. Each source contributes up to two 20-film pages.

- Popular films reuse the first two pages from the base pool.
- Highly rated films need at least 200 TMDB votes for English and 20 for other languages.
- Recent films come from the last 180 days, ordered by popularity.
- Genre searches use the top two genres among the profile’s favourites in that language.
- Related films come from up to two favourites in that language. ReelFern checks the original language of each result.

[Language preferences](../src/server/language-taste.ts) use all visible movies rated 7–10 in that language. Each genre receives one point for a 7, up to four for a 10. The two highest-rated films guide related searches, with recency and variety breaking ties. A single genre or favourite supplies two pages. Missing sources, duplicate IDs and filtered results leave space for more popular films, up to page 20 or the end of the catalog.

Each enabled country has an independent target of 300 distinct movie IDs before personal exclusions and full detail checks. ReelFern asks TMDB for that origin with `with_origin_country`, sorted by popularity, across all original languages. It reuses the first two popular pages from the base pass and stops at 300 IDs, the end of the catalog or page 20. The five extra pages allow for duplicates and filtered results. Smaller catalogs can yield shorter rows.

The refresh saves each country's ID list with the job. It fetches details and scores overlapping candidates once, in scoring batches of 180. A country row considers only its own IDs that also pass [country matching](../src/engine/country.ts). Each country calibrates semantic scores separately. Movies found only through a language, a general feed or cached similarity cannot fill a country row. The general and language rows keep their original sources, including the first two popular country pages. A co-production can qualify independently in multiple countries.

ReelFern caches each public TMDB page in D1 until midnight UTC. People with different tastes can reuse any matching query. The profile’s selection of genres and favourites, exclusions and final order stay private. See [country request measurements](usage.md#country-discovery).

[Qwen3 Embedding 0.6B](../src/providers/ai.ts) converts each film’s [public title, overview, genres and themes](../src/engine/semantic.ts) into a 1,024-dimensional vector. ReelFern uses the same description format for rated films and candidates. Ratings and watch times stay out of the embedding request.

The [shared cache](../src/server/semantic.ts) reuses vectors when the movie, model, dimensions and metadata signature match. Rated films take priority over new candidates. A rotating window of 512 movie records supplies up to 192 eligible cached vectors. English films need at least 200 TMDB votes to enter through this similarity search. Each interest nominates nearby unseen titles in turn, up to 40 additional films. These require no new TMDB lookups or inference.

## Ranking

All rows in one refresh use the same release cutoff. ReelFern excludes unavailable movies before calculating the average and spread of semantic scores. A TMDB movie detail lookup that returns HTTP 404 removes the film from recommendations and saved previews until a successful lookup restores it. Ratings and watch history stay intact.

ReelFern [filters recordings](../src/engine/performances.ts) before ranking and rechecks saved recommendations against cached details before paging. Concert recordings, music videos and filmed live performances are excluded when the available tags, title or synopsis identify the format. Musicals, music dramas and biographies stay eligible. A Music genre alone never removes a film. Incomplete or incorrect metadata can cause missed or mistaken matches.

These are initial heuristic weights. The signals have different scales and each row can adjust them.

| Signal | Starting weight | How it works |
| --- | ---: | --- |
| Explicit preference | 35% | Full-history rating affinity |
| Semantic similarity | Up to 25% | Signed rating vector and closest of up to six representative clusters |
| Individual interests | 15% | Strongest creative match among groups of directors, cast, themes and genres |
| Completed watches | Up to 10% | Bounded bonus with age decay |
| Quality | 10% | Community average shrunk toward 6.5 with 100 prior votes |
| Exploration | Up to 5% | Distance from familiar examples, scaled by the slider |

For a positive semantic match, the signed profile supplies three quarters of the similarity and the nearest cluster supplies one quarter. The semantic channel is standardized against the eligible batch and clipped at three standard deviations. Its weight shrinks with incomplete vectors, fewer than 16 embedded candidates, and limited evidence of preferences. Take the smaller count of ratings at 1–4 and 7–10, divide by ten and clamp to 0.2–1. With two or fewer on either side the semantic weight is at most 5%. Unused semantic weight returns to rating affinity. Below 60% rating vector coverage or with flat embeddings, use the nonsemantic score.

The [selector](../src/engine/index.ts) uses 0.30 as the scale for auxiliary signals. A cached movie without a community average receives neutral quality until metadata refreshes. Rated, watched, hidden and unreleased films stay out. A negative personalized match cannot become positive through semantic blending. For You can add neutral discoveries after running out of positive matches. In exploratory mode strong negative matches below −0.05 and high average overlap with poor ratings are removed.

## Rows and captions

Each row aims for 20 eligible movies and can retain four alternates. Strict filters can leave a shorter row. For You is scored first even when the user places another row first on TV. Other rows discount titles selected earlier, especially in their first five slots. The saved order of catalogs stays unchanged. Resume checkpoints carry the prior selections forward.

ReelFern tracks each row for 30 days. During publication, `recommendation_history` records each film shown in the first 20 positions once per UTC day. If a row changes several times that day, `recommendation_rows` keeps the final page of up to 20 IDs as the starting point for the next day. Reading the TV catalog leaves this history unchanged.

Rotation starts after a 7-day grace period. The top five get 14 days of protection. At most one movie per row rotates every 3 days. The repetition penalty is capped at 0.045 and fades over 30 days. New ratings and changes in availability can still change a row independently of rotation. The Exploration slider remains independent.

- **For You** requires at least 200 TMDB votes for every film whose original language is English, including alternates and neutral picks. The preview and TV catalog recheck saved picks before pagination. Other languages keep their existing rules.
- **Because You Watched** requires the named film's director, actor, meaningful keyword or two genres. Prefer similarity of at least 0.10. Broaden to 0.03 with the same evidence rule if needed.
- **Outside Your Comfort Zone** excludes all For You films and their collections, including alternates. It rewards novelty with a familiar creative connection and highlights a change in genre, decade or language when supported.
- **Hidden Gems** uses below-median vote counts and rewards quality. Films with zero votes remain eligible and receive no obscurity bonus. The bonus grows up to 20 votes and then tapers off.
- **New Releases** favours recency within 365 days. **Directors** requires at least two ratings of 7 or higher for that director.
- Regional rows filter by original language or country of origin. Each of up to four choices has its own catalog. Regional overlap is allowed when eligible choices are scarce.

[Country matching](../src/engine/country.ts) uses TMDB's country of origin list. Only legacy records without that field fall back to production countries. A sole origin qualifies in any language. For multiple origins, the original language must match the country through `Intl.Locale` likely subtags or the extra regional languages listed in the matcher. Where several origins share the language, only those with production credits qualify if at least one of them has that credit. For example, an English-language film with Canadian, Indian and US origins and Indian and US production credits qualifies for the US row.

This rule can omit international films in less common or unrecorded languages. Language rows still use the exact original language across borders. Both the preview and the TV catalog recheck saved country picks against cached metadata before pagination, so eligible alternates can fill gaps immediately.

After ranking, [caption matching](../src/engine/captions.ts) considers every matched, unhidden movie rated at least 7/10 for each pick with positive rating evidence. This applies to every original language, including films in mixed and country rows. The 12 representatives still guide ranking. Caption choices leave the films, their order and their scores intact.

A shared director, actor or meaningful keyword takes priority over genre overlap alone. Two or more shared genres take priority over a single one. Within the strongest group, the rating times feature similarity determines match strength. Among matches within 10% of the strongest, ReelFern favours the least repeated example in that row, then the same original language, then the stronger match. Newer rating dates break ties before the IMDb ID. A clear cross-language match can win, and a sole good example can repeat. Language, country, decade and duration alone cannot justify naming a film.

**Because You Watched** keeps its watch or rating anchor. **From Your Favourite Directors** keeps its director evidence. Watch-only, discovery and exploratory explanations remain available, and **Outside Your Comfort Zone** keeps its introduction.

A complete snapshot publishes with captions based directly on each selection. For the first five cards per row, [Granite](../src/server/explanations.ts) may choose one of two equivalent phrasings. The cache key includes the profile, movie, role, proof and model version. Unrecognized wording or missing AI leaves the original reason intact. TV requests never run a model or receive the private explanations.

## Testing quality

Run `npm test` for the scoring, exclusions, partial-coverage, cache, evidence and workflow regressions. `npx tsx scripts/evaluate-hybrid.ts` exercises a synthetic director and plot grid. The generated embeddings and ratings encode related patterns, so performance on that grid cannot establish real recommendation accuracy.

[Chronological evaluation](../scripts/evaluate-chronological.ts) accepts matched ratings, a cached candidate set and completed watches in memory. It trains on earlier UTC dates, filters watch times at each cutoff and measures later favourite retrieval, low-rated intrusions and rank quality at 10 and 20. It distinguishes eligible titles from those in the candidate set. Unrated titles remain unjudged. The current cache may include films added because of later ratings. Historical retrieval would require archived candidate pools. Keep real inputs out of version control.
