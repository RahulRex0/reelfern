# Ratings sources

## IMDb

Use [Your Ratings → Export](https://help.imdb.com/article/imdb/featured-content/ratings-faq/G67Y87TFYYP6TWAV) on IMDb. Request a fresh export whenever you want to import changes. Save the completed CSV in Files on iPhone or on your computer, then select it on the ReelFern setup page. The browser parses the file locally and submits validated title IDs, personal ratings, dates and title types. It does not send the raw file or the audience average. The current limit is 4,000 records per file. Larger exports can be split into multiple files with the same header. Reimporting an older copy never deletes missing titles.

**Automatic IMDb sync unavailable.** Profile links and IDs are validated and normalized locally by the Worker. Saving one stores the ID and makes zero IMDb requests. Clear the field to remove the saved ID. Never enter an IMDb password, cookie or API token.

IMDb's [conditions of use](https://www.imdb.com/conditions/) require written consent to extract website data. Its [software rules](https://help.imdb.com/article/imdb/general-information/can-i-use-imdb-data-in-my-software/G5JTRESSHJBBHTGX) limit the data made available for noncommercial software. We found no documented, authorized free feed for public profiles' personal ratings. A profile being visible in a browser does not grant permission to scrape it. ReelFern uses the owner's export and gets movie metadata separately from TMDB.

## Optional Trakt sign-in

ReelFern uses Trakt but is not endorsed or certified by Trakt.

The connector is off unless both operator credentials are present. Local fixture mode always disables it. Core setup, personal exports, manual ratings and catalogs work without Trakt. The connector requests the signed-in user's movie ratings using [Trakt's authenticated user ratings endpoint](https://github.com/trakt/trakt-api/blob/8c538f69119d338abfed8488bad092996db50424/projects/api/src/contracts/users/subroutes/ratings.ts). It never sends ratings, watch events or recommendations to Trakt.

To enable this on an existing, verified Free deployment, first review the [API Use Policy](https://developer.trakt.tv/docs/api-use-policy) and [registration guide](https://developer.trakt.tv/docs/create-an-app). Register a **Standard** application for user sign-in. Use the public site origin followed by `/api/trakt/callback` as its exact HTTPS redirect URI, for example `https://reelfern.example.workers.dev/api/trakt/callback`. Provide the project's privacy notice and attribution. The operator should obtain production sign-in access before inviting other users. Never select Premium.

From the checkout, verify the Wrangler account and Worker name before setting the operator credentials.

```sh
npx wrangler whoami
npx wrangler secret put TRAKT_CLIENT_ID
openssl rand -hex 32 | npx wrangler secret put TRAKT_ENCRYPTION_KEY
```

The second command prompts for the registered client ID. The third sends a randomly generated encryption key directly to Wrangler. Run it once. Changing that key requires every connected profile to reconnect. For disaster recovery, a 64-character hex secret generated and saved in a password manager can instead be entered at the hidden prompt from `npx wrangler secret put TRAKT_ENCRYPTION_KEY`. Never put credentials in source, a shell command argument or a shared chat.

The [PKCE flow](https://developer.trakt.tv/docs/pkce) uses a fresh S256 challenge. OAuth state expires after ten minutes, belongs to the signed-in profile and can be consumed once. The verifier and tokens are encrypted with AES-256-GCM using per-record random nonces and profile-specific authenticated data. A D1 lease protects [single-use token rotation](https://developer.trakt.tv/docs/authentication-oauth). Revoked credentials require a new sign-in. Disconnect immediately clears local credentials and staged pages, then attempts server-side token revocation. If that fails, remove ReelFern in Trakt settings. Disconnect keeps previously imported personal ratings. Deleting the profile removes all local source data and credentials through D1 cascades. You may also remove the app in Trakt settings.

## Sync behavior

Connection queues a refresh. The scheduler checks connected profiles every 12 hours by default. A manual refresh is rate limited. The source adapter reads one page at a time, requesting 100 movie ratings and checking the actual [pagination headers](https://developer.trakt.tv/docs/pagination). The free deployment currently accepts a complete snapshot of up to 4,000 ratings. Oversize snapshots, missing IMDb IDs, invalid dates or scores, changed totals, duplicate titles, repeated cursors, empty results and private profiles leave the previous library intact.

D1 records the page and next cursor together. The final transaction verifies the distinct title count before applying edits and additions. It stores missing IDs for review, in groups of up to 50. Only confirmed IDs whose previous score and date still match can be removed. Approval removes the missing source's rating only. The library counts one score per movie, preferring a manual override, then the IMDb CSV, an authorized IMDb feed if one becomes available, and finally Trakt.

[Provider throttling](https://developer.trakt.tv/docs/rate-limits) pauses requests for at least the supplied retry interval. Network errors and missing retry headers use exponential backoff with jitter and at most three retries per page. A profile edit or disconnect invalidates in-flight writes. Sync errors never include provider bodies or credentials.

The generic `RatingsProvider` interface is in `src/providers/reconcile.ts`. No live IMDb adapter is registered. Run `npm test -- tests/sources.test.ts` for local Workers/D1 checks using simulated IMDb and Trakt responses. These tests do not verify an actual OAuth grant or contact either provider.
