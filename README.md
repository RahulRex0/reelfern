# ReelFern

[Set up ReelFern](https://reelfern.rahulrex551.workers.dev/configure) · [Stremio directory manifest](https://reelfern.rahulrex551.workers.dev/manifest.json) · [Ratings and watch history](docs/sources.md) · [How recommendations work](docs/engine.md) · [Free-plan measurements](docs/usage.md) · [Workers AI budget](docs/ai-budget.md)

ReelFern turns your movie ratings and optional watch history into personal catalogs for Stremio and Nuvio. Pick languages and countries, see why a film fits, and install one private link. Cloudflare updates the rows while your computer is off. Your existing providers handle playback.

This is a small, noncommercial, MIT-licensed project. The hosted instance uses a single server-side TMDB application token. Viewers need no API key, server or Trakt account.

## Set up your profile

1. Open [the setup page](https://reelfern.rahulrex551.workers.dev/configure) on a phone or computer. Choose **Create profile**. Save the recovery key in a password manager. You see the key once and need it to sign in again.
2. On IMDb, request [Your Ratings → Export](https://help.imdb.com/article/imdb/featured-content/ratings-faq/G67Y87TFYYP6TWAV). Save the downloaded CSV to Files on iPhone or to your computer.
3. In **Ratings → IMDb CSV**, choose the file or drop it on the page. Check the preview and confirm the import. **Manual** also accepts individual scores and watched flags. Undoing a manual override restores the imported score when available.
4. To include movies you’ve watched, open **Ratings → Nuvio** or **Ratings → Stremio**. Nuvio uses email/password directly to Nuvio; Stremio supports both direct sign-in and a Stremio pairing link (including Facebook-linked accounts). You can also sort and mark movies watched in your library; rated movies automatically count as watched.
5. Check **My rows** for a preview, semantic matching status, and personalized explanations. You can hide a film, change the exploration slider and choose the rows to show. Press **Save preferences** before leaving the page.
6. In **Install**, copy the full HTTPS **Manifest URL** ending in `manifest.json` (it stays displayed whenever you sign in). The public setup URL alone cannot install your profile.

A new profile starts in discovery mode. Every matched movie score from 1 through 10 contributes to ranking. ReelFern excludes rated, watched and hidden movies it can identify. The web preview and the first TV page aim for **20 movies per row**. A row can be shorter or empty if too few unseen films meet its criteria. **Account** shows the last successful refresh, next check and retries.

## Sync watched movies

Installing the add-on alone gives it no access to your history. Each connection needs your permission once. Use **Nuvio Sync** on your TV or mark movies watched in your Stremio account. ReelFern checks the selected profiles about every 12 hours, including when the setup page is closed. Use **Refresh** to check sooner. Go back to the source under **Ratings** to see the last sync, watched count and movies awaiting details.

Your IMDb ratings carry more weight than watch history. ReelFern uses up to 40 recent, matched, unrated watches for a small boost to similar movies. Watching the same movie in both apps counts once. A rating on that film replaces the watch signal. Older identifiable watches stay excluded. Partial plays, series and episodes do not shape movie picks. See [connection permissions and supported profiles](docs/sources.md#watch-history).

**Automatic IMDb sync unavailable.** Saving a profile ID records a reference only. Request a new export to pick up changes. Reimporting a file preserves manual edits and does not delete missing titles. [IMDb's conditions](https://www.imdb.com/conditions/) and [software rules](https://help.imdb.com/article/imdb/general-information/can-i-use-imdb-data-in-my-software/G5JTRESSHJBBHTGX) restrict automated collection. The optional read-only Trakt connector is disabled on this installation. See [source behavior and setup](docs/sources.md).

## Choose regional catalogs

Open **My rows → Regional catalogs**. Select up to four choices across both tabs. Each enabled selection gets its own TV row.

- **Original language** finds films made in a language, such as Malayalam, Tamil, Telugu or Hindi, across countries.
- **Country of origin** includes languages from the selected country. For example, choose India for a multilingual Indian catalog or South Korea for films originating there.

Search by name or two-letter code. Malayalam is the starting choice. To replace it, select another language or country first and then remove Malayalam. Under **TV row order**, uncheck any regional rows you want to hide, or move them with the arrows. At least one TV row must stay enabled. Select **Save preferences** and wait for the refresh. The same private link keeps working.

The six other rows are **For You**, **Because You Watched…**, **Hidden Gems**, **New Releases for You**, **From Your Favourite Directors** and **Outside Your Comfort Zone**. **Outside Your Comfort Zone** automatically excludes every film (and franchise collection) selected in **For You**. The Because row shows your recent watch's title on TV by default (you can uncheck it under **My rows**). Each recommendation in the named row connects to that one film. Other rows downrank movies already shown, especially among the first five posters.

ReelFern samples favourites across languages and themes and learns separate interests. When Workers AI is available, semantic matching uses up to 25% of the starting blend. Profiles with little evidence about dislikes rely more on ratings and metadata. The dashboard can use Granite to choose between evidence-backed captions. TV requests always read saved rows. See [how hybrid recommendations work](docs/engine.md) and [Workers AI budget controls](docs/ai-budget.md).

## Install on Android TV

Use the same account and profile on the web and on your TV.

| App | Where to paste your private manifest link |
| --- | --- |
| Stremio | In [Stremio Web](https://web.stremio.com), open **Addons → Add Addon**, paste the full link and select **Install**. |
| Nuvio | On [nuvio.tv](https://nuvio.tv), open **Account → Addons**, or in the app open **Settings → Content & Discovery → Addons**. Add the full link to your TV profile. |

Reopen the app on Android TV. Check that ReelFern appears, open a row, scroll to more films and open a poster. Mark a suggested film watched in ReelFern and refresh the TV home screen to check that it disappears. If your app caches the old row names or order, reload the add-on or reinstall the same link. Playback requires a separate provider.

## Privacy and recovery

- The browser parses the CSV locally. It sends validated IDs, personal scores, dates and title types in groups of up to 40. The raw file stays on the device. Use UTF-8 with the headers `Const`, `Your Rating`, `Date Rated` and `Title Type`. File limits are 10 MiB and 4,000 records. Split larger exports and repeat the headers.
- When linking history, the browser sends the password and any Stremio PIN directly to the provider. **Connect & sync** shares a session with ReelFern. That session can grant wider account access than reading watch history. Only connect to an operator you trust. ReelFern encrypts the session in D1 and only reads from the provider. **Ratings → Nuvio** or **Ratings → Stremio** lets you disconnect and remove that session and its watches from ReelFern.
- D1 stores profile data, saved rows and job state. Public movie metadata is shared across profiles. TMDB receives movie identifiers and discovery queries. Poster requests go to TMDB's image service. Cloudflare serves and processes requests. A digest of the connecting IP is used to throttle profile creation and sign-in.
- A secure, HttpOnly cookie authorizes settings. The separate TV link grants read access to your rows to anyone holding it, including the TV apps you install it in. Keep both the link and recovery key out of screenshots, logs and support tickets.
- The server stores a digest of your recovery key and keeps the active TV link so you can copy it again from setup. Recovering your profile leaves the installed link valid. **Install → Replace link** invalidates installed copies. Install the replacement everywhere. **Revoke link** stops access without issuing a new link.
- **Account → Export profile** downloads a personal JSON archive including synced watch records. It omits provider sessions. Keep the original IMDb CSV for reimport. There is no JSON restore screen. **Delete profile** removes the active profile, library, linked sessions, watch records, jobs, saved rows and access links. Historical backups can retain older data until they expire.

## Run locally on macOS

Use Node.js 22.13 or newer and npm. The verified clean checkout used the lockfile and project-local Wrangler. The configuration uses the Workers compatibility date `2026-12-01`. No Cloudflare login or provider credentials are required for fixture tests.

```sh
git clone https://github.com/RahulRex0/reelfern.git
cd reelfern
npm ci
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

These commands install pinned packages, migrate local D1, regenerate binding types, install the test browsers and verify the project. The dry run bundles locally. The shorter `npm run setup` combines the clean install, local migration, binding generation and Chromium installation. Install WebKit separately for iPhone emulation.

### Offline movie fixtures

Start the fixture server after browser tests have released port 8790.

```sh
npm run dev:fixture
```

Visit [local setup](http://127.0.0.1:8790/configure) in Chromium. The loopback-only server uses synthetic films and isolated D1 storage under `.wrangler/fixture`. It cannot install a live TV link. Try this sample CSV on the fixture server only.

```csv
Const,Your Rating,Date Rated,Title Type
tt0000001,10,2024-01-01,Movie
tt0000002,9,2024-01-02,Movie
tt0000003,1,2024-01-03,Movie
```

From a second terminal in the repository, run a disposable profile test and invoke the local hourly dispatcher.

```sh
npm run smoke
curl -fsS -X POST -H 'Content-Type: application/json' -d '{"cron":"0 * * * *"}' 'http://127.0.0.1:8790/cdn-cgi/local/explorer/api/local/scheduled?worker=reelfern'
```

The smoke test revokes its link and removes its profile. The dispatcher only starts work for due profiles. The [metered integration test](tests/tmdb-usage.test.ts) advances a controlled clock so a profile becomes due. Stop the dev server with Control-C.

### Local development with live metadata

Run `cp -n .dev.vars.example .dev.vars` once. Set `TMDB_READ_TOKEN` inside the ignored file to your own noncommercial TMDB API Read Access Token. Leave Trakt values blank. Then run the local Worker.

```sh
npm run dev
```

Open [local development](http://127.0.0.1:8787/configure). This uses local D1 and real TMDB calls. Some browsers require HTTPS for the secure session cookie even on loopback. The iPhone test uses WebKit over local HTTPS.

## Deploy your own Free instance

For operators only. The hosted setup page already works. Use a dedicated Workers Free account with a free `workers.dev` subdomain, available D1 and Workflows capacity, and an approved noncommercial [TMDB application](https://developer.themoviedb.org/docs/getting-started). Keep the deployment small and review [capacity and hard limits](docs/usage.md) before inviting users. Never accept a paid upgrade.

Authenticate and confirm the intended account in the output.

```sh
npx wrangler login --use-keyring --scopes account:read user:read workers:write workers_scripts:write d1:write
npx wrangler whoami
```

If several accounts appear, set `CLOUDFLARE_ACCOUNT_ID` to your chosen Free account ID first. On a **new installation only**, check that the Worker and database name `reelfern` and workflow name `reelfern-refresh` are unused.

```sh
npm run init:remote
npm run token:mac
npm run migrate:remote
npm run deploy
```

Initialization creates the dedicated D1 database and writes its ID to ignored `wrangler.live.jsonc`. Paste the TMDB **API Read Access Token** in the masked macOS dialog. It verifies the token with TMDB and stages it locally in `private/tmdb.json` for upload as a Worker secret. The migration command targets remote D1. Deployment also checks for pending migrations before publishing the Worker, assets, workflow and hourly schedule. The [deployment script](scripts/deploy.ts) stops if it cannot verify Workers Free or the expected bindings.

After successful upload, remove the temporary token file. Enter your new public origin at the prompt, including `https://` and excluding the private link. The smoke test creates a temporary profile with synthetic scores on public movie IDs and makes real TMDB calls.

```sh
rm -f private/tmdb.json
printf 'Public Worker origin: '
read -r WORKER_ORIGIN
npm run smoke -- "$WORKER_ORIGIN"
```

To offer optional Nuvio and Stremio sync, follow the [one-time history key setup](docs/sources.md#enable-history-sync-on-your-worker) after the first deployment. Both connectors stay off until you set the key. They use the existing D1 database, workflow and hourly schedule.

For future releases from this checkout, run `npm run deploy` (set `REELFERN_AI=off` if you ever need to disable the Workers AI binding while rolling out or rolling back). Existing secrets stay on the Worker. When moving to a fresh checkout, restore the trusted ignored live configuration or use `npx wrangler d1 list` to verify the existing database UUID and replace the placeholder in a private copy of `wrangler.jsonc` named `wrangler.live.jsonc`. Do not reinitialize the database. Keep credentials, personal exports and private links out of Git. Operators can inspect live AI neuron consumption, cache hit rates, fallback counts and checkpoint usage with `npx tsx scripts/admin.ts --remote`.

## Backup and rollback

For individual records use **Account → Export profile**. For a service backup, confirm the account, use an encrypted volume and restrict file permissions. The SQL export contains every user's private records. Save the D1 bookmark separately and protect any secret backups in a password manager.

```sh
npx wrangler whoami
umask 077
mkdir -p private
npx wrangler d1 export reelfern --remote --config wrangler.live.jsonc --output "private/reelfern-$(date -u +%Y%m%dT%H%M%SZ).sql"
npx wrangler d1 time-travel info reelfern --config wrangler.live.jsonc
npx wrangler deployments list --config wrangler.live.jsonc
```

For an application regression, choose a known-good Worker version compatible with the current D1 schema and workflow bindings. [Worker rollback](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/) leaves the database in place. Repeat the smoke test after rollback.

```sh
printf 'Known-good Worker version ID: '
read -r VERSION_ID
npx wrangler rollback "$VERSION_ID" --config wrangler.live.jsonc
```

Use [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) only for database recovery. The Free recovery window is seven days. Pause writes and background jobs first, take a fresh backup and verify the target bookmark. A restore rewinds the **entire database**, discards later changes and can revive deleted data or revoked links. Reconcile deletions and invalidate affected sessions and links before restoring access.

```sh
printf 'Verified D1 recovery bookmark: '
read -r BOOKMARK
npx wrangler d1 time-travel restore reelfern --bookmark="$BOOKMARK" --config wrangler.live.jsonc
```

## Code and operations

| Location | Responsibility |
| --- | --- |
| [src/ui](src/ui) and [src/shared](src/shared) | React and Vite setup, local CSV parsing, shared types and regional preferences |
| [src/worker.ts](src/worker.ts) and [src/server](src/server) | Fetch routes, sessions, manifest, saved pages, library sorting, semantic embeddings, AI explanations and refresh jobs |
| [src/providers](src/providers) | TMDB lookups, IMDb ID validation, Nuvio and Stremio history, Cloudflare Workers AI adapter, source reconciliation and optional Trakt OAuth |
| [src/engine](src/engine) | Numerical ranking, semantic taste calibration, diversity, explanations, synthetic films and offline evaluation |
| [migrations](migrations) and [wrangler.jsonc](wrangler.jsonc) | D1 schema (including shared embeddings, explanations and AI usage ledger), static assets, workflow and hourly UTC trigger |
| [tests](tests), [e2e](e2e) and [scripts](scripts) | Workers integration, browser checks, hybrid evaluation, capacity benchmarks, operator telemetry, deployment and smoke tests |

The stable add-on ID is `io.github.rahulrex0.reelfern`. The manifest follows the [Stremio](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/protocol.md) and [Nuvio](https://nuvio.tv/docs/addon-protocol) catalog protocols. The first regional row retains the ID `language`. Extra rows use IDs such as `lang-ta` and `country-KR`. A refresh considers up to 340 TMDB candidates and 40 more from cached embeddings. Each row saves up to 24 picks. TV reads use indexed saved rows, recheck exclusions and return up to 20 results per page.

The hourly UTC dispatcher checks up to ten due profiles. Profiles normally refresh daily, or every 12 hours for an authorized connected source. A manual refresh has a five-minute cooldown. Workflows save checkpoints in D1 and publish a complete new version atomically. An expired lease lets later runs resume interrupted work. A changed profile revision invalidates stale work.

Operator references include [Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/), [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/), [Static Assets routing](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/), [Workflows](https://developers.cloudflare.com/workflows/get-started/guide/) and [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/).

## License and credits

[MIT](LICENSE) covers the original code and artwork. This product uses the TMDB API but is not endorsed or certified by TMDB. The TMDB logo belongs to TMDB and is excluded from the MIT license. [Manrope](public/licenses/manrope.txt) and [Fraunces](public/licenses/fraunces.txt) are self-hosted under the SIL Open Font License.
