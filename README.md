<h1 align="center">
  <a href="https://reelfern.me/"><img src="docs/images/reelfern.webp" width="1100" alt="ReelFern — Your ratings. Your next film."></a>
</h1>

<p align="center">
  <strong>ReelFern • Movie Recommendation Rows</strong><br>
  Get picks for Stremio and Nuvio from your Letterboxd, IMDb or Trakt ratings and watch history. When you have both, your ratings take priority.
</p>

<p align="center">
  <a href="https://reelfern.me/">reelfern.me</a> &nbsp;·&nbsp;
  <a href="https://reelfern.me/configure"><strong>Try ReelFern →</strong></a> &nbsp;·&nbsp;
  <a href="#install-on-android-tv">Install on TV</a> &nbsp;·&nbsp;
  <a href="#run-locally">Run locally</a>
</p>

## Your 2/10 matters, too

Say you gave *Zodiac* and *Se7en* **9/10** each. You finished a third thriller just to find out who did it. That one got **2/10**.

Your watch history shows three finished thrillers. Your ratings tell ReelFern which two you’d like more of. The **2/10** counts against similar picks, and ReelFern won’t build a **Because You Watched…** row around that film. [How ratings shape your picks](docs/engine.md#how-watch-history-influences-a-pick)

In the [interactive sample](https://reelfern.me/configure), **For You** suggests *Prisoners* and explains why. Switch to **Outside Your Comfort Zone** for a change of pace with *Past Lives*.

<p>
<img width="49%"  alt="image" src="https://github.com/user-attachments/assets/08756669-578e-423d-8e61-7433a198e732" />
<img width="49%"  alt="02-Because-You-Watched" src="https://github.com/user-attachments/assets/7dd121ce-cd58-4283-bec1-3ae272286aa3" />
<img width="49%" alt="07-New-Releases-for-You" src="https://github.com/user-attachments/assets/00c21a61-533f-492a-be92-d55c293b83ea" />
<img width="49%" alt="05-Movies-from-India" src="https://github.com/user-attachments/assets/a6aeacf7-bebc-452d-9a03-0246df74dcf6" />

</p>

ReelFern adds movie recommendations to your TV home screen. Your existing providers handle playback. You can try the sample before creating a profile.

## Set up your rows

**Already using ReelFern?** Your existing TV link and dashboard still work. To open the same profile at [reelfern.me](https://reelfern.me/configure), select **Recover profile** and enter your recovery key. You can leave the add-on installed as it is.

1. **[Create a profile](https://reelfern.me/configure).** It’s free and requires no email or API key. Save your recovery key in a password manager. You’ll see it only once, and it’s the only way to sign back in.
2. **Add ratings.** Under **Ratings**, choose **Letterboxd** for a [Letterboxd ZIP](docs/sources.md#letterboxd) or **IMDb CSV** for an [IMDb ratings export](https://help.imdb.com/article/imdb/featured-content/ratings-faq/G67Y87TFYYP6TWAV). Review the matches and confirm. You can also **Rate popular movies** or search for a title under **Manual**.
3. **Open My rows.** Hide movies, add up to four language or country rows and adjust **Exploration** for more variety. Reorder the rows with the arrows and select **Save preferences**.

**Rate popular movies** starts with TMDB’s daily and weekly trends and mixes in popular films and older favorites. Your queue shuffles at midnight UTC (5:30 AM in India). Reloading keeps the day’s order. Movies you’ve rated, watched or hidden stay out once ReelFern matches them.

**Use Letterboxd?** On a desktop browser, [export your account](https://letterboxd.com/settings/data/) and choose the ZIP in **Ratings → Letterboxd**. Select ratings, unrated watches or both. You can also add your watchlist and selected lists as TV rows. Select **Match movies**, review the results and import. Repeat with a fresh ZIP for updates.

**Use Trakt?** If your server supports it, open **Ratings → Trakt** and choose **Connect Trakt** to sync movie ratings. You can include watched movies when you connect or turn on history later. **Test Trakt connection** checks sign-in, ratings access and any enabled history without changing your library. [How Trakt sync works](docs/sources.md#optional-trakt-sign-in)

**Prefer watch history?** You can skip ratings. Under **Ratings**, choose **Stremio** or **Nuvio**, sign in and select your TV profile. **Connect & sync** shares a session that can grant access beyond watch history. [Review permissions](docs/sources.md#watch-history) and only connect to an operator you trust.

<details>
<summary><strong>Choose regional catalogs and change the row order</strong></summary>

In **My rows → Regional catalogs**, you can mix languages and countries. Each of your four possible selections gets its own row.

- **Original language** follows the language across borders. Choose Malayalam for films originally made in Malayalam.
- **Country of origin** keeps films in any language when TMDB lists just one origin. For international co-productions, ReelFern checks whether the original language is local to the country. For example, the India row can include Malayalam, Hindi, Telugu and Tamil films together.

Each enabled country row looks for up to **300 distinct films** from that country, ordered by TMDB popularity. Adding a language row leaves the country's candidate list unchanged. Each enabled language row looks for up to **200 distinct films** across popular titles, highly rated films, recent releases, genres you like and movies related to your favourites in that language.

These are targets before filtering. Smaller catalogs may return fewer films. ReelFern shares public movie data across users and applies your ratings, watch history and hidden titles separately.

New profiles start with no regional catalogs. ReelFern only adds a language or country when you select it. You can remove all regional catalogs as long as another TV row stays enabled. Uncheck a row under **TV row order** to hide it without removing the selection.

![Regional settings with Malayalam, Tamil and South Korea selected alongside the TV row order controls.](docs/images/regional-catalogs.webp)

</details>

## Install on Android TV

Open **Install** in your [ReelFern dashboard](https://reelfern.me/configure). While ReelFern prepares your first row, the Install tab shows a spinner. Your TV link, QR code and app buttons appear once an enabled row has movies. You can keep using an existing link during a refresh. If you have the app on your device, select **Open in Stremio** or **Open in Nuvio**. Otherwise, use **Copy link** to get your private **Manifest URL** ending in `manifest.json`, or scan the QR code with your phone.

| App | Where to paste the link |
| --- | --- |
| [Stremio Web](https://web.stremio.com) | **Addons → Add Addon**. Paste the URL and select **Install**. |
| [Nuvio](https://nuvio.tv) | **Account → Addons** on the web, or **Settings → Content & Discovery → Addons** in the app. |

Reopen the app on your TV with the same account and profile. Return to **Install** to see delivery progress. **TV link opened** means a client fetched the private manifest. A preview can trigger this step. **Movies delivered** means ReelFern served at least one movie through the current link. Any device using that link can trigger it, even through an automatic load. You can select **Check again** to wait for a fresh delivery. If you're still waiting after a minute, follow the troubleshooting steps in Install.

If you linked Stremio or Nuvio, **Install → Check saved add-ons (optional)** lets you [verify the current TV link](docs/sources.md#check-saved-add-ons) in that service’s synced add-on list. Each check needs your permission. Connecting watch history alone never installs ReelFern or checks that list.

Your rows refresh automatically through the same link, even when your computer is off.

> [!IMPORTANT]
> Keep your **TV link and QR code** private. Anyone with either can see your rows, including the title in **Because You Watched…** and the names and movies of any Letterboxd lists you add. To hide that title, uncheck it under **My rows → Personalize** and save. Explanations stay in your dashboard.

<details>
<summary><strong>Missing rows, old ratings or a shared link?</strong></summary>

- **No rows appeared.** Check that you copied the link from **Install**. The [public directory manifest](https://reelfern.me/manifest.json) points to setup and contains no personal catalogs. For cached row names or order, reload the add-on or reinstall the same private link. A new profile can show **Discover Movies** or **Exploratory Picks** before **For You** appears.
- **A row is short or empty.** Each first page holds up to 20 movies. A director, language or other filter may leave fewer matches. Check **Account → Refresh schedule** for progress or a retry.
- **Your IMDb scores changed.** Import a fresh export. Saving an IMDb profile URL only stores a reference. Reimporting keeps manual edits and titles missing from the new file. Undo a manual score to restore the imported one.
- **A watched film is still there.** Installing the add-on gives ReelFern no access to watch history. Connect the right profile under **Ratings** and check its last sync. Enable **Nuvio Sync** on Nuvio or mark the film watched in Stremio. You can also mark it watched manually in ReelFern.
- **Your link was shared.** Use **Install → Replace link** and reinstall the new link everywhere. **Revoke link** disables access without issuing a replacement. Signing back in with your recovery key leaves installed links working.

To check an installation, open a row, scroll to more films and open a poster. Mark one suggested film watched in ReelFern, then refresh the TV home screen and check that it disappears.

</details>

## How it works

ReelFern skips films it recognizes as rated, watched or hidden when making recommendations. It looks for different interests in your ratings, so even a handful of favorite Malayalam dramas can influence your picks alongside a long list of Hollywood thrillers.

| Row | What you’ll find |
| --- | --- |
| **For You** | Picks across your interests, based on ratings and recent watches. |
| **Because You Watched…** | Films that share a director, actor, theme or two genres with one recent watch. |
| **Hidden Gems** | Matches with fewer audience votes than most other candidates. |
| **New Releases for You** | Films from the past year that fit your taste. |
| **From Your Favourite Directors** | More work by directors with at least two films you rated 7/10 or higher. |
| **Regional catalogs** | Optional. Choose up to four languages or countries, each with its own row. |
| **Outside Your Comfort Zone** | A change of pace that skips films and franchises in **For You**. |
| **Letterboxd lists** | Optional TV rows in your list order. Hidden titles stay out. The watchlist also skips watched or rated movies. |

<details>
<summary><strong>How ratings, watch history and AI shape a pick</strong></summary>

Every matched movie rating counts. ReelFern compares directors, cast, keywords, genres, language and other details across films. It tracks different interests separately, so a love of thrillers can sit alongside a taste for quiet dramas.

Up to 40 recent, matched, unrated watches from connected services and your imported Letterboxd diary give similar films a small boost. Each film counts once. Older watches stay excluded. Partial plays, series and episodes don’t shape movie picks. When there’s no eligible watch, **Because You Watched…** can use a film you recently rated 7 or higher.

During a refresh, ReelFern uses Qwen3 Embedding 0.6B on Cloudflare Workers AI to compare plots and themes across films. Qwen receives only public movie details. A separate model, IBM Granite, can choose between two explanations supported by the same evidence. Rating and metadata matching still work without AI. Your TV reads saved rows directly, so opening a catalog never waits for a model.

Rows normally refresh daily. Connected history is checked about every 12 hours. **Refresh** requests an earlier check, with a five-minute cooldown. Provider limits can delay updates.

[Ranking and evaluation](docs/engine.md) · [Ratings and watch history](docs/sources.md) · [AI budget and fallbacks](docs/ai-budget.md)

</details>

<details>
<summary><strong>Privacy, profile export and deletion</strong></summary>

- **Letterboxd** · The ZIP and your review text stay on your device. Matching sends selected movie titles and years to ReelFern for TMDB lookups. Importing saves the chosen ratings, watches and lists. [Details and limits](docs/sources.md#letterboxd)
- **IMDb files** · Your browser reads the CSV locally and sends validated title IDs, personal scores, dates and title types in batches of up to 40. The raw file stays on your device. Use UTF-8 and keep the `Const`, `Your Rating`, `Date Rated` and `Title Type` headers. Split exports over 10 MiB or 4,000 records and repeat the header in each file.
- **Trakt** · You sign in on Trakt. ReelFern encrypts the access and refresh tokens in D1 and reads movie ratings and any watch history you opt into. Turning off history clears imported Trakt watches. Disconnecting also removes the tokens. Imported ratings stay in your library.
- **Stremio and Nuvio** · Your browser sends passwords and any Stremio PIN directly to the provider. **Connect & sync** gives ReelFern a session, which it encrypts in D1. ReelFern reads history without posting changes back. Under **Ratings**, disconnect a service to remove its session and imported watches. [Supported profiles and Stremio Link](docs/sources.md#watch-history)
- **Storage** · Cloudflare hosts the app. D1 stores profile data, saved rows, job progress and the active TV link. ReelFern stores a hash of your recovery key and uses a secure, HttpOnly cookie for settings. A hash of your IP helps limit repeated sign-in and profile creation attempts. TMDB receives movie IDs and discovery queries and serves poster images.
- **Setup** · ReelFern records the first time you register, open Install, copy the link, use each Open in app button, request a private manifest and receive a nonempty movie row. It also remembers the first time you left or hid Install while the link was loading. Older profiles can lack these timestamps. A hidden page may simply mean you switched apps.
- **Recommendation activity** · New profiles record when they first reach one and five distinct rated movies. ReelFern also records the first observed preview build, departure while waiting (including switching apps), and personalized preview, plus whether an install signal preceded it. Popular skips and saved ratings are counted separately. Visible preview cards and successful hides are counted by explanation category. These totals contain no movie IDs or titles. Departures and visibility signals are best-effort.
- **Delivery** · ReelFern counts each profile once per UTC day across devices. It records up to 31 days ending on the latest delivery and the last return after 14 full inactive days. Automatic loads count. It keeps the first observed opening-page result and which outcomes occurred (preparing, empty, failed or served). Starting a new TV link check, replacing the link or revoking it resets the current check’s manifest, request and delivery times without erasing earlier profile counts.
- **Optional verification** · If you approve a saved add-on check, ReelFern keeps the latest successful lookup’s time and whether the service listed this link. Replacing or revoking the link clears both services’ results. Disconnecting a service clears its own result. The operator sees aggregate counts. Usage details appear in your export and are deleted with your profile. These counts exclude movie titles, IP addresses and device IDs.
- **Ratings in ReelFern** · Each saved score includes the screen where you last rated the movie (Popular movies, My rows, Manual or Your library). This lets the operator compare aggregate usage. Editing a score replaces its source, and undoing it removes that source. Older scores can have no recorded source. Skipping a movie doesn’t save a score.
- **Your data** · Under **Account**, **Export profile** downloads JSON including watch records and excluding provider sessions. Keep your original Letterboxd ZIP or IMDb CSV for reimport because the app can’t restore JSON. **Delete profile** removes the active profile, ratings, history, connections, jobs, rows and access links. Older backups can retain records until they expire.

</details>

## Run locally

With **Node.js 22.13+** and npm, try ReelFern using fictional films and a local D1 database. No Cloudflare login or TMDB token is required.

```sh
git clone https://github.com/RahulRex0/reelfern.git
cd reelfern
npm ci
npm run dev:fixture
```

Open [local setup](http://127.0.0.1:8790/configure) in Chromium. TV installation requires a live HTTPS address.

<details>
<summary><strong>Sample ratings, smoke test and browser checks</strong></summary>

Save these lines as `ratings.csv` and import them in the local demo only.

```csv
Const,Your Rating,Date Rated,Title Type
tt0000001,10,2024-01-01,Movie
tt0000002,9,2024-01-02,Movie
tt0000003,1,2024-01-03,Movie
```

With the demo running, open a second terminal in the repository. This checks a disposable profile, the catalogs, paging, exclusions and refreshes. It then revokes the test link and deletes the profile.

```sh
npm run smoke -- http://127.0.0.1:8790
```

Stop the demo with Control-C so the Chromium tests can use port 8790. The following commands prepare local D1, generate Worker types, install both test browsers and run the checks. The dry run bundles the Worker locally.

```sh
npm run migrate:local
npm run types
npx playwright install chromium webkit
npm run typecheck
npm run lint
npm test
npm run test:browser
npm run test:iphone
npm run build
npm run deploy:dry
```

For a fresh development checkout, `npm run setup` combines `npm ci`, local migration, type generation and Chromium installation. Install WebKit separately for iPhone emulation.

</details>

<details>
<summary><strong>Use live TMDB metadata or test the hourly refresh</strong></summary>

For real movies, run these commands from a checkout with dependencies installed.

```sh
npm run migrate:local
cp -n .dev.vars.example .dev.vars
```

Set `TMDB_READ_TOKEN` in the ignored `.dev.vars` file to your own TMDB API Read Access Token. Leave the other values blank. Run `npm run dev` and open [local development](http://127.0.0.1:8787/configure). This uses local D1 and makes real requests to TMDB. Some browsers require HTTPS for the session cookie even on loopback.

To exercise the hourly dispatcher with **fictional films**, run the following from a second terminal while `npm run dev:fixture` is running. Only profiles due for an update will refresh. The [metered integration test](tests/tmdb-usage.test.ts) advances a controlled clock to make a profile due.

```sh
curl -fsS -X POST -H 'Content-Type: application/json' -d '{"cron":"0 * * * *"}' \
  'http://127.0.0.1:8790/cdn-cgi/local/explorer/api/local/scheduled?worker=reelfern'
```

</details>

## Development and hosting

A [Cloudflare workflow](src/server/jobs.ts) builds the rows in advance. Your TV reads the latest complete set from D1 through the [catalog endpoint](src/server/catalog.ts), which rechecks exclusions on each request.

[Recommendation engine](docs/engine.md) · [Free-plan measurements](docs/usage.md) · [Workers AI budget](docs/ai-budget.md)

<details>
<summary><strong>Code, catalog protocol and refresh jobs</strong></summary>

The [React setup page](src/ui) and [Cloudflare Worker](src/worker.ts) share [types and input validation](src/shared). [Providers](src/providers) supply movie details and authorized history to the [ranking engine](src/engine). [Migrations](migrations) define the D1 schema.

ReelFern uses the [Stremio](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/protocol.md) and [Nuvio](https://nuvio.tv/docs/addon-protocol) catalog protocols. The add-on ID is `io.github.rahulrex0.reelfern`. The first regional row keeps the ID `language`. Additional rows use IDs such as `lang-ta` and `country-KR`.

The [Stremio Addons listing](https://stremio-addons.net/addons/reelfern) reads the [public manifest](https://reelfern.me/manifest.json) daily. The [workers.dev manifest](https://reelfern.rahulrex551.workers.dev/manifest.json) and private Stremio and Nuvio installs share the same [add-on name and version](src/server/catalog.ts). When renaming the add-on, also update the [homepage and social preview](index.html), [setup page](configure.html), README and GitHub About description.

A refresh expands the initial pool of up to 340 TMDB candidates with [language discovery](docs/engine.md#finding-films) and up to 40 films from cached embeddings. [Country discovery](docs/usage.md#country-discovery) runs separately for each enabled country. Each recommendation row saves up to 24 picks and returns at most 20 per page. The [hourly trigger](wrangler.jsonc) checks up to 50 due profiles per run. Workflows save checkpoints to D1, resume interrupted jobs and discard stale work when a profile changes.

See the [integration tests](tests), [browser tests](e2e) and [evaluation and deployment scripts](scripts).

</details>

<details>
<summary><strong>Automatic releases from main</strong></summary>

The [production workflow](.github/workflows/production.yml) runs on pushes to `main`, including merges. [GitHub Actions](https://github.com/RahulRex0/reelfern/actions/workflows/production.yml) queues releases so only one runs at a time. Keep Workers Builds triggers disabled to avoid a second publisher.

| Step | Command |
| --- | --- |
| Install on Node.js 24 | `npm ci` |
| Check | `npm run lint` and `npm test -- --maxWorkers=2` |
| Type-check and build | `npm run build` runs `npm run typecheck` and then Vite |
| Verify bindings, package, migrate and publish | `npm run deploy:ci` |
| Check public pages and manifest | `node scripts/check-production.ts` |

The deploy script checks the latest GitHub `main` commit immediately before migrations and again before publishing. A stale checkout, a failed check or a mismatch in the D1 migration history stops the release. Append new numbered SQL files and keep them compatible with the previous Worker. Successful migrations stay applied if a later step fails.

GitHub's `production` environment accepts only the `main` branch. Store `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` as environment secrets. The account token needs Editor on the existing `reelfern` Worker, D1 write for migrations and Account Settings read for the plan check. Keep `TMDB_READ_TOKEN` and `HISTORY_ENCRYPTION_KEY` on the Worker.

After publishing, the workflow checks that the Worker serving 100% of traffic has the full commit SHA in its version message. A failure during this verification or the public site checks occurs after publication. Inspect the active version before retrying or rolling back.

</details>

<details>
<summary><strong>Deploy your own instance on Cloudflare Workers Free</strong></summary>

### Deploy your own Free instance

To run a separate noncommercial instance, start with a dedicated Workers Free account, its default Workers subdomain, D1 and Workflows capacity, and an approved [TMDB application](https://developer.themoviedb.org/docs/getting-started). The [deployment script](scripts/deploy.ts) verifies the existing Workers plan and database bindings. It accepts both Free and Paid accounts and leaves the plan unchanged. The default [processing budgets](src/server/common.ts) exceed Free capacity. Review [capacity limits](docs/usage.md) and lower those budgets before inviting users on Free.

From a checkout with dependencies installed on macOS, sign in and verify the intended account. If several accounts appear, set `CLOUDFLARE_ACCOUNT_ID` to the chosen Free account ID before continuing.

```sh
npx wrangler login --use-keyring --scopes account:read user:read workers:write workers_scripts:write d1:write
npx wrangler whoami
```

**First deployment only.** Confirm the Worker and database name `reelfern` and workflow name `reelfern-refresh` are unused. Initialization creates the remote D1 database and saves its ID in the ignored `wrangler.live.jsonc`. In the masked macOS dialog, paste your TMDB **API Read Access Token**. The helper verifies it and stages it in `private/tmdb.json`.

```sh
npm run init:remote
npm run token:mac
npm run migrate:remote
npm run deploy
```

These last two commands apply remote migrations and publish the Worker, assets, workflow and schedule. **After a successful upload**, remove the temporary token file. At the prompt enter only your public HTTPS origin. The smoke test creates a disposable profile with synthetic scores and makes live TMDB calls.

```sh
rm -f private/tmdb.json
printf 'Public Worker origin > '
read -r WORKER_ORIGIN
npm run smoke -- "$WORKER_ORIGIN"
```

- **Stremio and Nuvio history** stays off until you [set the history encryption key](docs/sources.md#enable-history-sync-on-your-worker). [Trakt ratings and watch history](docs/sources.md#enable-trakt-on-your-worker) share a separate client ID and encryption key.
- **Later releases** use `npm run deploy`. Existing Worker secrets remain in place. Use `REELFERN_AI=off npm run deploy` to deploy without the AI binding. Inspect aggregate counters with `npx tsx scripts/admin.ts --remote`.
- **Fresh checkout of an existing instance.** Restore the trusted `wrangler.live.jsonc`, or verify the existing UUID with `npx wrangler d1 list` and replace the database placeholder in a private copy of `wrangler.jsonc` named `wrangler.live.jsonc`. Never reinitialize an existing database. Keep live configuration, tokens, links and exports out of Git.

</details>

<details>
<summary><strong>Back up D1 or roll back a deployment</strong></summary>

### Backup and rollback

Use **Account → Export profile** for a single viewer. A D1 dump contains **every user’s private records**. Confirm the account, work on an encrypted volume and restrict file permissions. Protect bookmarks and secret backups separately.

```sh
npx wrangler whoami
umask 077
mkdir -p private
npx wrangler d1 export reelfern --remote --config wrangler.live.jsonc \
  --output "private/reelfern-$(date -u +%Y%m%dT%H%M%SZ).sql"
npx wrangler d1 time-travel info reelfern --config wrangler.live.jsonc
npx wrangler deployments list --config wrangler.live.jsonc
```

For an application regression, select a known-good version compatible with the current schema and workflow bindings. A [Worker rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) leaves D1 in place. Repeat the smoke test afterward.

```sh
printf 'Known-good Worker version ID > '
read -r VERSION_ID
npx wrangler rollback "$VERSION_ID" --config wrangler.live.jsonc
```

**Database recovery only.** [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) rewinds the entire database. It discards later changes and can bring back deleted records or revoked links. Pause writes and jobs, take a fresh backup and verify the target bookmark first. Reconcile deletions and invalidate affected sessions and links before reopening access.

```sh
printf 'Verified D1 recovery bookmark > '
read -r BOOKMARK
npx wrangler d1 time-travel restore reelfern --bookmark="$BOOKMARK" --config wrangler.live.jsonc
```

</details>

## License and credits

ReelFern is a noncommercial project. The [MIT license](LICENSE) covers the original code and artwork. [Manrope](public/licenses/manrope.txt) and [Fraunces](public/licenses/fraunces.txt) use the SIL Open Font License.

<a href="https://www.themoviedb.org/"><img src="public/tmdb.svg" alt="TMDB" width="88"></a>

This product uses the TMDB API but is not endorsed or certified by TMDB. The TMDB logo belongs to TMDB and is excluded from the MIT license.
