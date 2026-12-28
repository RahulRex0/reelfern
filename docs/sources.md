# Ratings and watch history

[reelfern.me](https://reelfern.me/) · [Set up ReelFern](https://reelfern.me/configure) · [Install on TV](../README.md#install-on-android-tv)

## Letterboxd

1. In a desktop browser, open [Letterboxd → Settings → Data](https://letterboxd.com/settings/data/) and export your account. Keep the [ZIP](https://support.letterboxd.com/hc/en-us/articles/15179196880911-Can-I-get-a-copy-of-my-account-data) intact.
2. Open [ReelFern](https://reelfern.me/configure) and select **Ratings → Letterboxd → Choose ZIP**. Choose **Ratings**, **Watched without a rating** or both. Optionally select your watchlist or any custom lists you want on TV.
3. Select **Match movies** and keep the tab open. ReelFern looks for an exact title or original title and release year on TMDB. Check the results, search for a different movie if needed or skip uncertain matches. Only movies with an IMDb ID can be imported.
4. Select **Import to ReelFern**. Reimport a fresh ZIP for updates. ReelFern never needs your Letterboxd password. There’s no automatic sync.

**What changes your recommendations**

- `ratings.csv` supplies the current score. ReelFern doubles it, so 3½ stars become 7/10. A newer Letterboxd rating replaces an older one. If the dates tie, the saved rating wins. Manual ratings take priority, followed by IMDb CSV, an authorized IMDb feed if available, Trakt and finally Letterboxd. Each film counts once.
- `watched.csv` keeps seen titles out of recommendations. `diary.csv` provides actual viewing dates. If you watched a film several times without rating it, only the latest watch can influence your picks. Reimporting leaves missing titles alone. Remove individual Letterboxd entries under **Ratings → Your library**.
- A list alone never marks a movie watched or rated. Selected lists become separate rows in your private TV link, including the list names. Anyone with that link can see them. All lists skip hidden movies. The watchlist also skips watched and rated titles. Reimporting a list with the same name replaces its contents. Remove a row under **Ratings → Letterboxd**. If your TV caches the old rows, reload the add-on or reinstall the same private link.

**Privacy and limits**

Your browser opens the ZIP locally. The raw file, review text and notes stay on your device. Matching sends the selected titles and years to ReelFern in groups of up to eight. ReelFern checks its cache and sends missing titles and years to TMDB for matching. Confirming the import saves matched movie IDs, selected scores and dates, and any selected list names and ordered movie IDs.

The ZIP can be up to 25 MiB, with up to 16 MiB of relevant CSVs after extraction and 20,000 distinct films. ReelFern saves up to 4,000 library entries per batch. A profile can have up to 12 imported TV lists, including the watchlist, with up to 4,000 movies each.

## Watch history

Installing a ReelFern catalog lets a TV read recommendations. To share watched movies in the other direction, connect the account you actually watch with. You can connect one profile per service. For [Trakt watch history](#optional-trakt-sign-in), use the separate option under **Ratings → Trakt**.

### Connect Nuvio or Stremio

1. Open **Ratings** in your existing ReelFern profile. Choose **Nuvio** or **Stremio**.
2. Sign in with **Use Stremio Link** for Facebook or an existing Stremio sign-in. You can also use a Stremio or Nuvio email and password. Your browser sends credentials directly to the provider. The profile chooser expires after five minutes.
3. Choose your TV profile, read the session permissions and select **Connect & sync**. Repeat for the second service if you use both.
4. Check **Ratings** under the same service for its status, last successful sync, watched count and number without movie details. A first sync can take several pages. The TV link stays the same.

| Service | What to check on the TV | What ReelFern reads |
| --- | --- | --- |
| Nuvio | Enable **Nuvio Sync** and select the same unlocked profile. PIN-protected Nuvio profiles are unsupported. | The [Nuvio server API](https://nuvio.tv/docs/server-api) supplies profile details and watched items. ReelFern saves a change cursor before reading the initial history in pages of 100, then reads later changes including explicit deletions. |
| Stremio | Use a signed-in account. Choose **Main profile** if that is your only option. A profile PIN, when required, goes directly to Stremio. Locked profiles are unavailable. | ReelFern checks the [library modification index](https://github.com/Stremio/stremio-api-client/blob/c303559b9e314b691484cc6cfc07c141cef17767/apiStore.js) and reads changed records in groups of up to 80. It follows [Stremio’s watched flag](https://github.com/Stremio/stremio-core/blob/d3bb18ea5808e15cd8abf397817c5f32d31ef3f1/src/types/library/library_item.rs#L71-L75), `state.timesWatched > 0`. Setting it to zero clears that watch. Removing a library entry alone does not clear it. ReelFern uses the newest modification time for each ID. If duplicate records crowd an ID out of a page or disagree about its watch state, ReelFern requests only the unresolved IDs once more. Conflicting watch states need a newer revision to resolve them. When both versions confirm a watch, the latest explicit watch date wins. ReelFern pauses the sync and preserves saved watches if an item is missing, its newest record is older than the index, or the latest records disagree about its watch state. The connector accepts an index of up to 10,000 entries. |

The add-on cannot see activity kept only on a device. Bookmarks and partial playback alone do not count. Both connectors use movie records only. Series and episodes stay out of the model. ReelFern can exclude movies by IMDb ID, and by a TMDB movie ID once it maps to an IMDb ID. Other ID formats can remain unmatched. ReelFern converts Nuvio IDs outside the standard identifier format, including custom stream links, to profile-specific hashes. It never opens the links or saves their raw values. The same hash lets a later unwatch remove the correct entry. An IMDb ID can be excluded while the title still lacks details. Some older watches may never need a metadata lookup.

The [ranking model](engine.md#how-watch-history-influences-a-pick) uses up to 40 distinct recent matched watches without a rating or hidden flag. An explicit score always wins for that movie. When several sources report the same movie, only the latest watch counts in the model. Each service still includes the movie in its own count. Marking a movie watched manually excludes it without adding an inferred preference.

### Check saved add-ons

Connecting watch history never installs ReelFern. After installing your private TV link, you can check whether the linked service saved it. Open **Install → Check saved add-ons (optional)**, review the profile name and choose **Allow one Stremio check** or **Allow one Nuvio check**. This permission applies only to that lookup. You can skip it and still use recommendations and history sync.

The Worker uses the linked session to verify the selected profile. It compares the current link against the profile’s [Stremio collection](https://github.com/Stremio/stremio-core/blob/development/src/types/api/request.rs#L72-L76) or [Nuvio synced list](https://github.com/NuvioMedia/NuvioTV/blob/dev/app/src/main/java/com/nuvio/tv/core/sync/AddonSyncService.kt#L79-L117). These lists may contain private links. ReelFern discards the list without opening the links or editing any add-ons. It saves the latest result and timestamp per service for aggregate installation counts. The check does not generate a movie delivery or a TV link request.

- A match means this link was saved when you checked, even if the add-on was disabled. It cannot confirm playback or a particular device. A missing link can mean that the TV hasn’t synced yet.
- For a Nuvio profile sharing the main profile’s add-ons, check the main profile directly in Nuvio. ReelFern only reads the selected profile. If your session has expired, choose **Refresh**, let history sync finish and try again.
- A failed check leaves the previous result unchanged. Disconnect the service under **Ratings** to clear its result. Replacing or revoking the TV link clears both results. You can also export these results or delete your profile under **Account**.

### Facebook and Stremio Link

In **Ratings → Stremio**, choose **Use Stremio Link → Open Stremio**. Select **Login with Facebook** on [Stremio’s sign-in page](https://www.stremio.com/login) if prompted and approve the device link. Return to the original tab and select **Check Stremio sign-in**. Check the masked account hint if available, choose the right profile and press **Connect & sync**. Never type your Facebook password into ReelFern.

[Stremio’s device link protocol](https://github.com/Stremio/stremio-core/blob/d3bb18ea5808e15cd8abf397817c5f32d31ef3f1/src/types/api/request.rs#L430-L458) issues a private link directly to your browser. Keep it private. ReelFern’s pairing window closes after three minutes. If the link expires or the wrong account appears, cancel, check which account is signed in on Stremio and request a fresh link. Closing or cancelling the pairing screen discards local access. If you already approved the link, you can also manage the session in [Stremio’s account settings](https://stremio.zendesk.com/hc/en-us/articles/9622025235346-How-to-log-out-on-all-devices).

If pairing is unavailable, [Stremio explains how to set a separate password for a Facebook-created account](https://stremio.zendesk.com/hc/en-us/articles/9877172192786-How-to-use-Facebook-created-account-with-email-and-password). This retains your existing Stremio account and Facebook login.

### Sync timing and recovery

Connecting queues a first sync. Cloudflare checks for due work hourly. A successful history sync schedules the next one about 12 hours later. **Refresh** requests an earlier check when no refresh is running and the five-minute cooldown has passed. Provider throttling and daily Free limits can delay work.

Each page commits together with its progress. A temporary failure keeps saved watches and schedules a retry. When **Reconnect Nuvio** or **Reconnect Stremio** appears under **Ratings**, sign in to the original account, choose the same profile and confirm **Reconnect & sync**. ReelFern checks the account and profile before replacing the encrypted session. It keeps your saved watches and resumes from the last saved page. If a Nuvio profile is missing, check the original profile in Nuvio first. A new profile with the same name cannot take its place.

Use **Disconnect** only to remove the connection or switch to a different profile. Disconnecting removes that service’s session, pending pages and imported watches from ReelFern. The other service, manual flags and ratings remain intact. Disconnecting leaves the provider account and TV sign-in alone. A movie remains excluded while any source still marks it watched, rated or hidden.

If Nuvio reports a PIN, sync pauses and keeps the saved watches. Once the profile is unlocked, use **Refresh** to check again. ReelFern waits for temporary locks to expire and automatically rechecks unclear lock information. It verifies the original account and profile before reading any history. Older pauses may lack the exact lock reason.

For a failed Nuvio session check, the Worker records the last failed step with a [fixed diagnostic code](../src/shared/nuvio-diagnostics.json). It distinguishes a missing or replaced profile, a session that could not be read or refreshed, and a rejected history request. It recognizes specific [auth error codes](https://supabase.com/docs/guides/auth/debugging/error-codes) when available. Otherwise it records the HTTP status for common failures or a general response category. It never records raw error text, response bodies, tokens or account IDs in these diagnostics. The original `nuvio:credentials` code cannot identify the failed step. A successful retry clears the pause and keeps the earlier event in the daily count.

ReelFern reserves a Nuvio renewal before submitting a single-use refresh token. A change to ratings or settings can replace the sync job without taking over that renewal. The replacement session and its last confirmed save time are written together. A later PIN or history error leaves that save intact. Existing links have no confirmed save time until a tracked renewal succeeds.

If the database write fails, ReelFern retries the encrypted replacement and can stage it in D1 for the next sync. If both writes fail, the existing refresh Workflow checkpoints the encrypted session and a random renewal ID and retries the database write separately. A disconnected link cannot be restored by a delayed write. Workflow history may retain this encrypted checkpoint after disconnect. If recovery times out, ReelFern stops using the old token and asks you to reconnect. A lost response from Nuvio or a crash before any durable write may still require signing in again.

For failed Stremio connections and syncs, the Worker records the step and check that failed, such as a missing watch count or an HTTP 429 response. Diagnostic events use [fixed codes and descriptions](../src/shared/stremio-diagnostics.json) and daily counts. For HTTP failures the Worker keeps the exact numeric status, including uncommon codes such as `stremio:user:http_524`. For a profile check returning HTTP 403 or 540, the Worker examines at most 16 KiB and records only fixed response categories and bounded API codes. It distinguishes a Cloudflare challenge, recognizable block pages, explicit rate limits and Stremio session errors. A generic 403 leaves the reason unknown, including on older records. ReelFern preserves watches and checks again after at least 12 hours or a longer provider delay. A 403 alone does not prompt a reconnect. A profile check can also return an API error with HTTP 200. An explicit session rejection (numeric code 1 in an error-only response) prompts sign-in. Other unclassified errors keep the existing session and automatic retry. It keeps database errors separate from an [explicit Stremio session rejection](https://github.com/Stremio/stremio-core/blob/5cddc90aa0a4ad28184422963a2aad42b63fe72c/src/models/ctx/update_profile.rs#L655-L667). An unverified profile cannot trigger a library read. Older grouped events such as `stremio:user:http_5xx` retain their original labels. Events exclude account details, session keys, library IDs, response headers and raw responses. The current sync error clears when a page succeeds. Earlier events still count in the daily totals.

### Permissions and stored data

The browser holds the provider session in memory during profile selection. **Connect & sync** sends the session and selected profile reference to the ReelFern Worker over HTTPS. A Nuvio session can access the whole account. A Stremio session can grant permissions beyond history, too. Connect only if you trust the operator. ReelFern verifies the selected profile, reads history and refreshes the Nuvio session when needed. It never posts views, ratings or library edits to either service.

D1 holds the encrypted provider session, profile display name, movie identifiers, watch times, sync status and progress. For Stremio, progress includes supported library IDs and modification times, even for items that do not count as watches. Only the session is encrypted with the history key. **Account → Export profile** includes watch IDs, sources and timestamps. It excludes session credentials. Deleting the profile removes these records from the active database. Protect backups, which may retain old records.

### Enable history sync on your Worker

After the [initial Free deployment](../README.md#deploy-your-own-free-instance), confirm the Wrangler account, Worker name and existing secret names. A valid `HISTORY_ENCRYPTION_KEY` enables both connectors. Fixture mode always disables them.

```sh
npx wrangler whoami
npx wrangler secret list --config wrangler.live.jsonc
```

If the key is absent, run this **once**. It creates 32 random bytes and passes the 64 hexadecimal characters directly to Wrangler without printing them.

```sh
openssl rand -hex 32 | npx wrangler secret put HISTORY_ENCRYPTION_KEY --config wrangler.live.jsonc
```

If your backup plan requires recovering the key, generate and save the same format in a password manager and enter it at the hidden prompt from `npx wrangler secret put HISTORY_ENCRYPTION_KEY --config wrangler.live.jsonc` instead. Use an independent key for this purpose. Changing it makes existing connections unreadable and requires everyone to reconnect. The Worker encrypts sessions with AES-256-GCM, a fresh random nonce and authenticated data tied to the service and ReelFern profile.

The connectors use the [Nuvio public client configuration](https://nuvio.tv/docs/server-api#publishable-key) and [Stremio client requests](https://github.com/Stremio/stremio-core/blob/d3bb18ea5808e15cd8abf397817c5f32d31ef3f1/src/types/api/request.rs). They need no operator account with either provider. These interfaces can change. Run `npm test -- tests/nuvio-api.test.ts tests/stremio-api.test.ts tests/history-sync.test.ts tests/history-ranking.test.ts` to check simulated provider responses, database updates and scoring. A live profile still requires a separate sign-in.

## IMDb

Use [Your Ratings → Export](https://help.imdb.com/article/imdb/featured-content/ratings-faq/G67Y87TFYYP6TWAV) on IMDb. Request a fresh export whenever you want to import changes. Save the completed CSV in Files on iPhone or on your computer, then select it on the [ReelFern setup page](https://reelfern.me/configure). The browser parses the file locally and submits validated title IDs, personal ratings, dates and title types. It does not send the raw file or the audience average. The current limit is 4,000 records per file. Larger exports can be split into multiple files with the same header. Reimporting an older copy never deletes missing titles.

**Automatic IMDb sync unavailable.** Profile links and IDs are validated and normalized locally by the Worker. Saving one stores the ID and makes zero IMDb requests. Clear the field to remove the saved ID. Never enter an IMDb password, cookie or API token.

IMDb's [conditions of use](https://www.imdb.com/conditions/) require written consent to extract website data. Its [software rules](https://help.imdb.com/article/imdb/general-information/can-i-use-imdb-data-in-my-software/G5JTRESSHJBBHTGX) limit the data made available for noncommercial software. We found no documented, authorized free feed for public profiles' personal ratings. A profile being visible in a browser does not grant permission to scrape it. ReelFern uses the owner's export and gets movie metadata separately from TMDB.

## Optional Trakt sign-in

ReelFern uses Trakt but is not endorsed or certified by Trakt.

Save your recovery key and choose **I’ve saved my key** if prompted. Open **Ratings → Trakt** and choose **Connect Trakt** to sync your movie ratings. Sign in on Trakt and approve access. ReelFern never sends ratings, watch events or recommendations to Trakt.

Watch history is off by default, including for existing connections. Check **Include movie watch history** before connecting or choose **Enable watch history** later under **Ratings → Trakt**. ReelFern can then skip movies you’ve already watched and use recent unrated watches to [personalize your rows](engine.md#how-watch-history-influences-a-pick). Check the last sync and watched count on the same screen. To see matched movies, filter your library by **Trakt watches**.

After connecting, choose **Test Trakt connection** to check sign-in, the first page of movie ratings and, if enabled, the full watched movies response. You can test once a minute unless Trakt asks ReelFern to wait longer. The test leaves your library and sync times unchanged. A successful first page confirms access. The last ratings sync time advances only when ReelFern accepts all pages.

Ratings and history show their last successful sync separately. An empty history means Trakt returned no watched movies at that sync. Previously saved watches stay in ReelFern. An incomplete response leaves the previous count and time intact.

**Turn off watch history** removes Trakt watches from ReelFern and leaves ratings sync on. **Disconnect Trakt** stops both syncs and removes Trakt watches and local credentials. Either way, imported Trakt ratings and data from other sources stay in your library.

### Enable Trakt on your Worker

Apply [migration 0024](../migrations/0024_trakt_history.sql) with the other D1 migrations before deploying the updated Worker. Ratings and watch history use the same Trakt client ID and encryption key. If you already configured Trakt, keep those credentials. Trakt works independently of `HISTORY_ENCRYPTION_KEY`. Local fixture mode always disables Trakt.

Review the [API Use Policy](https://developer.trakt.tv/docs/api-use-policy) and [registration guide](https://developer.trakt.tv/docs/create-an-app). Start with a **Development** app for testing. Set the redirect URI to the exact HTTPS origin of your deployment followed by `/api/trakt/callback`. Use the same host when you open ReelFern. A second hostname requires its own registered callback.

For public sign-in, request **Production** access with user authentication, the project's privacy notice and attribution. Use the Production app’s separate client ID on the public Worker. Public-data-only access cannot sign users in. ReelFern uses PKCE and needs no client secret or Premium subscription.

From the checkout, verify the Wrangler account and Worker name before setting the operator credentials.

```sh
npx wrangler whoami
npx wrangler secret put TRAKT_CLIENT_ID --config wrangler.live.jsonc
openssl rand -hex 32 | npx wrangler secret put TRAKT_ENCRYPTION_KEY --config wrangler.live.jsonc
```

The second command prompts for the registered client ID. The third sends a randomly generated encryption key directly to Wrangler. Run it once. Changing that key requires every connected profile to reconnect. For disaster recovery, a 64-character hex secret generated and saved in a password manager can instead be entered at the hidden prompt from `npx wrangler secret put TRAKT_ENCRYPTION_KEY --config wrangler.live.jsonc`. Never put credentials in source, a shell command argument or a shared chat.

The [PKCE flow](https://developer.trakt.tv/docs/pkce) uses a fresh S256 challenge. OAuth state expires after ten minutes, belongs to the signed-in profile and can be consumed once. The verifier and tokens are encrypted with AES-256-GCM using per-record random nonces and profile-specific authenticated data. A D1 lease protects [single-use token rotation](https://developer.trakt.tv/docs/authentication-oauth). Revoked credentials require a new sign-in. Disconnect immediately clears local credentials and staged pages, then attempts server-side token revocation. If that fails, remove ReelFern in Trakt settings. Disconnect keeps previously imported personal ratings. Deleting the profile removes all local source data and credentials through D1 cascades. You may also remove the app in Trakt settings.

### Trakt sync behavior

Connecting queues a refresh. ReelFern checks ratings and any enabled watch history about every 12 hours. **Refresh** requests an earlier check with a five-minute cooldown.

**Watch history.** ReelFern reads the full [watched movies](https://github.com/trakt/trakt-api/blob/8c538f69119d338abfed8488bad092996db50424/projects/api/src/contracts/users/subroutes/watched.ts) response from `/users/me/watched/movies`, up to 10,000 entries and 4 MiB. For movies with a positive play count, it saves the latest watch time by IMDb ID, falling back to a TMDB movie ID. A movie can be watched without a rating. If a movie disappears from a later response, ReelFern keeps the earlier watch. To clear imported Trakt watches, turn off history.

**Ratings.** ReelFern requests 100 [movie ratings](https://github.com/trakt/trakt-api/blob/8c538f69119d338abfed8488bad092996db50424/projects/api/src/contracts/users/subroutes/ratings.ts) per page and checks the actual [pagination headers](https://developer.trakt.tv/docs/pagination). ReelFern accepts a complete snapshot of up to 4,000 ratings. An account with no ratings can still sync watch history. Oversize snapshots, missing IMDb IDs, invalid dates or scores, changed totals, duplicate titles, repeated cursors, empty results and private profiles leave previous ratings intact.

D1 records the page and next cursor together. The final transaction verifies the distinct title count before applying edits and additions. It stores missing IDs for review, in groups of up to 50. Only confirmed IDs whose previous score and date still match can be removed. Approval removes the missing source's rating only. The library counts one score per movie, preferring a manual override, then the IMDb CSV, an authorized IMDb feed if one becomes available, Trakt and finally Letterboxd.

[Provider throttling](https://developer.trakt.tv/docs/rate-limits) pauses requests for at least the supplied retry interval. The pause covers both Trakt ratings and watch history. If Nuvio or Stremio is linked, ReelFern continues their syncs and starts a fresh ratings snapshot on a later check. Otherwise a delayed ratings page can retry up to three times with exponential backoff and jitter. A profile edit or disconnect invalidates in-flight writes. Sync errors never include provider bodies or credentials.

The generic `RatingsProvider` interface is in `src/providers/reconcile.ts`. No live IMDb adapter is registered. Run `npm test -- tests/sources.test.ts tests/history-sync.test.ts` for local Workers/D1 checks using simulated provider responses. These tests do not verify an actual OAuth grant or contact the providers.
