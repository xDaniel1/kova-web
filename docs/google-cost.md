# Google Places cost controls (web)

Every Google request the web app makes goes through the `google` edge function
(`supabase/functions/google`). This page explains what each request costs, the limits on it, and
how to roll changes out.

## What each route asks Google for

| Route | Google calls | SKU |
|---|---|---|
| `POST /places/search` (place panel) | Text Search with field mask `places.id`, then `GET places/{id}` | Text Search **IDs Only (free)** + Place Details Enterprise + Atmosphere |
| `POST /places/list` (category chips, results) | Text Search, Pro mask | Text Search **Pro** |
| `POST /places/nearby` (guide shelves) | Nearby Search, Pro mask | Nearby Search **Pro** |
| `GET /places/photo` | Place Photo media | Place Details Photos |
| `POST /transit` | Routes `computeRoutes` | Routes |

- **The Pro mask** for lists and shelves is: id, displayName, formattedAddress, shortFormattedAddress, location, photos, primaryTypeDisplayName and businessStatus.
  - Ratings, price and hours are Enterprise fields. The place panel shows them from its own Details call.
  - Lists keep Google's ranking: POPULARITY for shelves, relevance for lists.
- **Never** add a field to the search mask (`SEARCH_ID_FIELDS`). Any other field turns a free lookup into a paid one.
  - `policy.test.ts` checks the masks.

## Limits

These are edge function secrets:

| Secret | Default | Effect |
|---|---|---|
| `GOOGLE_DISABLED` | off | `1` or `true` makes every Google route return **503**. NYC cameras keep working. This is the kill switch. |
| `GOOGLE_DAILY_BUDGET_USD` | 20 | Google spend per UTC day, across all callers, at list price. Over it: **429** until UTC midnight. |
| `GOOGLE_IP_DAILY_BUDGET_USD` | 3 | The same, for **anonymous** callers from one IP (IPv6: one /64), so one script can't use up the whole anonymous share. Known limit: a caller with many /64s (a /48 from a tunnel broker has 65,536) can still reach the global cap. Spend never passes it, but Google features then return 429 for everyone until UTC midnight. Lower the global cap or set `GOOGLE_DISABLED` if that happens. |
| `GOOGLE_USER_DAILY_BUDGET_USD` | 3 | Google spend per UTC day for one signed-in user (JWT `sub`). Over it: **429** `limit: "user"`. Signed-in users don't use the anonymous per-IP, per-install or expensive-call buckets. |
| `GOOGLE_SIGNED_IN_IP_DAILY_BUDGET_USD` | 15 | Signed-in users from one IP together. A separate bucket from the anonymous one, so anonymous traffic on a shared network can't stop signed-in users there; it bounds many accounts behind one address. Over it: **429** `limit: "ip"`. |
| `GOOGLE_INSTALL_DAILY_BUDGET_USD` | 2 | The same for one anonymous install (`x-kova-install`). Install ids are chosen by the client, so this only stops a runaway honest client; the IP budget is the real bound. |
| `GOOGLE_ANON_EXPENSIVE_DAILY_USD` | 1 | Expensive calls (Enterprise/Atmosphere Places fields, traffic-aware routes, the web place panel, Gemini) by **anonymous** callers from one IP. About 40 place views. Signed-in users don't use this bucket. |
| `GOOGLE_SIGNED_IN_RESERVED_SHARE` | 0.4 | Share of `GOOGLE_DAILY_BUDGET_USD` that only signed-in users may spend. Anonymous callers together stop at the rest (429 `limit: "anon"`). 0–0.9. |
| `GOOGLE_USER_PER_MINUTE` | 120 | Requests per signed-in user per clock minute, on top of the per-IP cap. (Web photos of a signed-in user count here too.) |
| `MTA_BUS_TIME_API_KEY` | unset | MTA Bus Time key for `POST /mta/bus-arrivals` (free; register.developer.obanyc.com). Without it that route answers 503 and the apps keep scheduled bus times. Not Google spend: only the minute limits apply. |
| `GEMINI_API_KEY` | unset | Server-side Gemini key for `POST /gemini` (signed-in users only). Without it that route answers 500. |
| `GEMINI_MODELS` | `gemini-3.8-flash,gemini-3.5-flash,gemini-3.1-flash-lite` | Enable a subset of the models whose input ceiling and price the proxy knows. Other models return 400. |
| `GEMINI_MAX_OUTPUT_TOKENS` | 1024 | Larger `maxOutputTokens` requests are clamped to this (at most 8192). |
| `GEMINI_PRICES` | See `DEFAULT_GEMINI_MODELS` in `policy.ts` | Raise price ceilings using `model=in:out,…` in US dollars per million tokens. The defaults cover the published standard prices, including 3.8 Flash's announced January 2027 change. |
| `GEMINI_MAX_THINKING_TOKENS` | 8192 | Headroom added to the answer cap in the combined `maxOutputTokens` sent to Gemini. The reservation also covers the input, bounded by the request's size × 1.25 plus 4,096 framing tokens, and adds 10% for unitemised billable tokens. The proxy settles the reservation from reported usage, and charges any usage above it to every bucket the call held, the global cap included. |
| `KOVA_PUBLIC_KEYS` | unset | Extra public keys accepted as `apikey` / anonymous bearer, comma-separated (for example the legacy anon JWT a shipped app still sends). `SUPABASE_ANON_KEY` and `SUPABASE_PUBLISHABLE_KEY` are always accepted. |
| `GOOGLE_SIGNED_IN_IP_PER_MINUTE` | 600 | Requests per caller IP per clock minute that carry a user token or photo ticket. Counted apart from anonymous requests, so anonymous traffic on a shared network can't lock signed-in users out. Counted once the session is verified (or the photo ticket checked), so made-up tokens can't use it up. |
| `GOOGLE_IP_LOOKUPS_PER_MINUTE` | 60 | Auth lookups per IP per minute. The proxy reserves a slot before contacting Auth. Cached verified sessions bypass this quota and use the signed-in network and user quotas. |
| `GOOGLE_BUS_IP_DAILY` | 2000 | MTA Bus Time requests per network per UTC day (cached answers count). A separate allowance from Google spend; over it, `/mta/bus-arrivals` answers 429 with `limit: "bus"` until midnight UTC. |
| `GOOGLE_BUS_UPSTREAM_DAILY` | 20000 | MTA Bus Time calls the proxy makes upstream (cache misses only), all networks together, per UTC day, so many networks together can't use up the server key's MTA quota. Over it, `/mta/bus-arrivals` answers 503 until midnight UTC and the apps keep scheduled times. |
| `GOOGLE_IP_PER_MINUTE` | 120 | Anonymous requests per caller IP per clock minute. Over it: **429**, `Retry-After: 60`. The window is fixed, so up to twice this can pass across a minute boundary. |
| `GOOGLE_IP_HEADER` | unset | **Set this during rollout** (step 4) to the one header that carries the caller's IP and can't be forged. While it is unset, billed Google calls return **503**, because the fallback headers (`cf-connecting-ip`, then `x-real-ip`, then the **last** `x-forwarded-for` entry) might be forgeable. Unbilled replies, such as the 400s the rollout probe uses, still answer. |
| `GOOGLE_IP_UNPINNED_OK` | unset | Local `supabase functions serve` only: `1` allows billed calls with no pinned header. Never set it in production. |
| `ALLOWED_ORIGINS` | `https://app.kovamaps.com` | Comma-separated. Production has no localhost. For local `supabase functions serve`, set it in that env file only. Keeps other websites from using the proxy in their visitors' browsers; it does not stop scripts or apps, which can send any `Origin` (the spend limits do). |

**Spend is counted in dollars, not calls,** because a Details call costs more than three times as much as a photo. `COST_MILLS` in `policy.ts` lists the price of each billed call: list price per 1,000 calls, above the free tier.

| Call | $ per 1,000 |
|---|---|
| Place Details (Enterprise + Atmosphere) | 25 |
| Place photo | 7 |
| List (Text Search Pro) | 32 |
| Shelf (Nearby Search Pro) | 32 |
| Transit (Compute Routes with transit details, priced as Pro) | 10 |
| Id-only search | free, not counted |

- **Before** each billed call, its price is reserved from both the caller's budget and the global one. If either would go over, nothing is reserved and Google isn't called.
- Bad requests use nothing. A cached place id saves only the free id search; the Details call is still paid.
- **The free id search** is preceded by a read-only check (`google_fits`) that a Details call would still fit. Once a budget is used up, searches stop reaching Google too.
  - The check reserves nothing, so it never holds budget another call could use.
  - The Details call reserves its own cost when it runs.
- **Unbilled calls are given back:** Google bills only successful calls. When Google answers with an error, the reservation is released (`google_release`) to the UTC day it was taken from.
  - A call that never answers keeps its reservation, since Google may have billed it before the connection dropped.

**What $20 a day buys:** a place view is one Details call ($0.025) plus the hero and the tiles on screen (about 2 × $0.007), so about $0.04 per view. That's about 500 place views a day.
- That's enough for current traffic, with plenty of room.
- It's below the ~2,900 views a day of the 1,000-user model in `docs/photo-cache.md`. At that scale, raise it to about $120 a day.
- **Shared addresses:** a mobile carrier (carrier-grade NAT), office or campus can put many users behind one IPv4 address. Anonymous users there share its $3; signed-in users there share a separate $15 and each keeps their own $3.
  - If the function logs show 429s with "Too many Google requests from this network today", raise `GOOGLE_IP_DAILY_BUDGET_USD` (anonymous) or `GOOGLE_SIGNED_IN_IP_DAILY_BUDGET_USD`.
  - The global budget still caps the total. This is a Kova proxy cap at configured Google prices. Use server-only keys to keep use of retired client keys outside the project.
- **Anonymous callers can't use up the day:** together they stop at the anonymous share ($12 of $20 by default). Seven busy networks used to be enough to spend the whole $20; now signed-in users always keep at least $8, each up to their own $3.
- **What $3 per IP buys:** about 75 quick place views, or about 30 places opened and scrolled through (hero plus 9 tiles is about $0.09). A phone carrier or office that puts many users behind one address shares that, so raise it if 429s show up from shared networks.
- Watch the counter with `select count / 1000.0 as usd from google_counters where bucket like 'day:%' order by bucket desc limit 7;`.

- **Counting:** the counters live in Postgres, in `google_counters`, through `google_take_minute()` and `google_reserve()`.
  - IPs are stored only as HMAC-SHA256 values keyed with `GOOGLE_BUCKET_SECRET` (a dedicated secret, not the service-role key; Google routes refuse without it). Without that secret, a bucket (or the `X-Kova-Ip-Bucket` tag) can't be matched to an address by hashing every IPv4 address.
  - Minute buckets expire after 2 minutes; daily buckets after 2 days.
- **Fails closed:** if the counters can't be checked (no migration, database down, service-role settings missing), Google routes return **503**.
- **Caller IP:** the first `x-forwarded-for` entry is never used, because a caller can write it. They can only prepend; the last entry is the one the nearest proxy added.
  - If the ingress lets a caller set the header that's used, that caller gets more per-IP buckets. The global budget still bounds the spend.
  - In production, a request with no usable IP header gets **503** on billed calls (nothing pinned, or the pinned header is missing). Only local serve with `GOOGLE_IP_UNPINNED_OK=1` puts such callers in one shared "unknown" bucket, with a logged warning.
  - Rollout step 4 (`scripts/check-ip-header.sh`) finds the header to pin.
- **Replies that don't look right are errors:** a Google reply that can't be read, or has the wrong shape, returns a 502 that nothing caches.
  - Examples: `places` present but not a list, or a photo URI that isn't a full `https` URL.
  - Its reservation is kept, because Google answered 200 and billed the call.
  - A reply with no `places` at all is Google's empty result and stays an ordinary empty result.
- **Bad input costs nothing:** request bodies, coordinates, place types, times and photo names are checked before any spend is reserved.
  - Photo URLs sent to Google are built from validated path segments.
- **A pinned header that goes missing:** if `GOOGLE_IP_HEADER` is set but a request arrives without that header, Google routes return **503** and log `pinned caller IP header … is missing`. Putting every caller in one bucket would give the whole site one caller's limits. Re-run step 4 if this appears.
- **Timeouts:** the proxy times out Places and Routes after 10 s and Gemini after 30 s. It keeps the reservation if no usable reply arrives.
- **Secrets aren't instant:** changing one, `GOOGLE_DISABLED` included, takes effect as function instances restart, usually within a minute or two. Budgets are read on every request, but only from the instance's environment.
- **What users see:** when a route is refused (429 or 503), the place panel shows its "limited details" state, and lists show "Couldn't search right now".
- **Alert:** once a day, the call that takes the day past half the global budget logs one line starting `GOOGLE_SPEND_ALERT`. Postgres keeps the flag, so a refund and a second crossing don't repeat it. Point a log alert at it (Supabase → Logs → Edge Functions, or a log drain).
- **Backstop:** keep Google Cloud Console per-method daily quotas in place too, plus budget alerts at $25, $50 and $100 a month.

## Server cache: only what Google allows

- Google Maps Platform Terms §3.2.3 forbids caching Google Maps Content except where the Service Specific Terms allow it.
- For the Places API, those terms allow exactly two things:
  - **Place IDs, indefinitely.**
  - **Latitude and longitude, for up to 30 days** (§15.3).
- Names, addresses, details, photos, photo names and photo URIs have **no** caching allowance.
- So `google_cache` keeps only the query → place id step of `/places/search`, for 30 days. Every other route's TTL is 0 (`CACHE_TTL_SECONDS` in `policy.ts`).
  - The id lookup is free, so this cache saves latency, not money.
  - The money is saved by the masks, the caps and the client changes below.
- Replies with Google content are `Cache-Control: private` (search 1 h, lists 15 min, shelves 30 min, photo redirect 24 h). Only the user's own browser may keep them, never a shared cache or CDN. Everything else is `no-store`.
- See `docs/photo-cache.md` for photos.

## Client side

- **Results list thumbnails and place panel grid tiles** load only once on screen (`VisiblePhoto`). Chrome's `loading="lazy"` starts 1,250–2,500 px early, which loaded every tile at once.
- **The photo sorter** classifies only images the page has already shown: the hero and visible tiles. Before, it downloaded every photo of a place, which was about 10 billed photos per panel.
  - Those images load with CORS so their pixels can be read. How a failed CORS load is handled is decided once per session (`src/lib/photoMode.ts`):
    - Once a photo has loaded with CORS, a failure is treated as real and not retried, since a retry is another billed call.
    - If a photo fails with CORS but loads without it, the photo host seems to have stopped sending CORS headers. For the next 10 minutes every photo loads without CORS straight away: one call each, unsorted. Then CORS is tried again, so a passing 503 or 429 turns sorting off for at most 10 minutes.
    - So a CORS outage costs a second call only for photos that were already loading when it was found, and again at most once per 10 minutes while it lasts.
    - In a tab left open, three CORS failures in a row (with no CORS success between them) allow the plain retry again, in case the photo host stopped sending CORS headers after the tab opened.
    - The live check fails if the hero needed the retry, so the outage gets noticed.
  - A photo (hero or tile) that still fails, for example on a passing 429 or 503 from the proxy, tries again after 30–40 s (spread out so tiles don't retry together), at most twice. Each retry asks the proxy for a fresh redirect (`&retry=<token>`, unique per retry), because a cached one may point at an image URL that has expired, and uses the session's photo mode at the moment it starts. Failed photo calls aren't billed; a retry that works is one more call.
    - A tile's retry that comes due while it is off screen waits until it is seen again.
    - The retry URL that worked is remembered for the session, so going back to that photo reuses it instead of the dead first redirect.
    - Google's photo names expire. If a photo still fails after both retries on a panel open 30 minutes or more, the panel looks the place up once more for fresh names: one Details call, at most once per opening of the place.
- **Lists and shelves** leave out places Google marks `CLOSED_PERMANENTLY`. `businessStatus` is a Pro field. Shelves no longer filter by rating count, since ratings are Enterprise, and keep Google's POPULARITY order.

## CI

- **Every Playwright spec imports `test` from `e2e/fixtures.ts`.**
  - It answers every `**/functions/v1/google/**` call from fixtures, including in contexts a test opens itself.
  - An unmocked path gets a 404. It never reaches the network.
- **`browsers.yml`** (pull requests, 6 browser setups) runs mocked tests only.
- **`deploy.yml`:**
  - Its build job runs the mocked Chrome suite on every push and pull request.
  - Then `live-google` runs the one real Google test (`e2e/live/google.live.spec.ts`).
    - It runs against https://app.kovamaps.com, Chrome only, after a deploy of `main`.
    - It never runs on pull requests and is not retried.
    - It runs after the deploy, so it reports a broken edge function, key or mask; it doesn't block the release. The function is deployed by hand anyway. A failed run fails the workflow, so GitHub emails the pusher.
    - Each run makes one free id search, one Place Details call and the hero photo. The hero is two photo calls at most, if the app has to retry it without CORS.

## Testing without Google

- `npm test`: unit tests, including the edge function's handler (`handler.test.ts`), with Google and Postgres faked.
- `npm run e2e`: browser tests, with every Google route mocked.
- CI (`browsers.yml`, every pull request) runs the SQL script below on a throwaway Postgres.
- `npm test` also checks e2e test discovery: the live Google spec is never in `npm run e2e` or `npm run e2e:all`.
- `bash scripts/test-google-limits-sql.sh`: applies the migration to a throwaway local Postgres. It checks the limits, the once-a-day alert, refunds across UTC midnight, concurrent reservations and refunds, and the grants (roles as on Supabase, with no default privileges).

## Rollout

**Order:** migrations, then the function, then (once it is live and the IP header is pinned) the
web app and the app builds without Google keys. The deployed function's CORS doesn't allow the new
`x-kova-install` / `x-kova-platform` headers, so a web deploy first would break every Google call.

Apply the migration **before** deploying the function. The new function fails closed: without the migration, every Google route returns 503.

1. `supabase db push`, or run `supabase/migrations/20261128120000_google_proxy_cache_and_limits.sql` and then `supabase/migrations/20261205120000_google_proxy_buckets.sql` in the SQL editor.
   - Then `20261205130000_client_errors_hardening.sql`. It also caps report ingestion (120 a minute and 20,000 a day for everyone, 20 a minute per signed-in user; extra reports are dropped silently), counted in `google_counters`, so it needs the bucket migration first.
   - Then `20261205170000_client_errors_count_accepted.sql` (after `20261205130000`): a dropped error report no longer counts toward the shared minute and day quotas.
   - Then `20261205160000_google_row_helpers_revoke.sql` (any time after the buckets migration: it only revokes execute on two internal helpers from API roles).
   - Then `20261205140000_sync_snapshots_version.sql`, **before the web build from this branch** (it reads the column). It only adds a database-issued `version` (+1 per change); no write is refused, so today's iOS and Android builds keep working.
   - **Release order for saved places:** ship the web build from this branch together with the new iOS and Android builds, then apply the after-mobile migration (below) as soon as those builds are live. Until it is applied, an old phone's whole-copy save can overwrite a web save (a known rollout limitation; see `docs/SUPABASE.md`), so keep that window short.
   - **Later, once iOS and Android follow the contract below:** `supabase/after-mobile/20261205150000_sync_snapshots_newest_wins.sql`. It is outside `supabase/migrations` so `supabase db push` can't apply it early; move it in (or run it in the SQL editor) then. It refuses a stale write (40001), a write more than 5 minutes ahead of the database clock (23514), and an equal-time write with different data (40001). Applied before the apps handle these, their saves fail. The contract:
     - 40001: fetch the server copy, apply this device's unsent edits to it, push again (never just retry the same write).
     - Stamp each push with max(now, the server copy's `updated_at` + 1 ms). The web does the same, and that stays inside the 5-minute bound because the server copy's time is inside it.
     - 23514: the error's DETAIL is `server_time=<ISO time>`; retry once stamped max(server_time, server copy + 1 ms), then keep the change and tell the user to check the device clock.
     - Reading `version` and writing `where version = <reconciled version>` is optional for the apps (the web does).
   - **One spend ledger across versions.** The new bucket functions keep the global and per-network spend in the same counter rows the old function uses (`day:<date>` and `ipday:<network>:<date>`), so while old and new instances both serve during the deploy, they reserve against one total: neither can reopen budget the other already spent, and there is nothing to copy over. Both versions lock the network row before the day row, so they can't deadlock each other (`scripts/test-google-buckets-sql.sh` runs mixed old/new callers at once). The new per-user, per-install, signed-in-network, anonymous-share and expensive-call buckets are new rows that start the day at zero, so on cutover day a user, install or the anonymous share can spend up to its full allowance, but never past the shared global cap.
   - **Billed traffic must drain.** Old instances finish their in-flight Google calls after step 3; their spend lands in the shared rows, so nothing needs to be run afterwards. Rolling back to the old function also keeps the shared global and per-network totals (the old version reads the same rows); only the new per-user buckets go unused.
   - The second migration adds the bucket functions (`google_reserve`, `google_release`, `google_fits`, `google_take_minute`, `google_charge`) that the function has used since the mobile routes were added. It drops `google_carry_legacy_spend()` if an earlier draft created it.
   - Check: `select public.google_take_minute('ip:' || repeat('0', 64), 120);` returns `true`; then `delete from google_counters where bucket like 'min:ip:0000%';`.
   - Check: `select public.google_take_ip('rollout-check', 120);` returns `true`.
   - Then `delete from google_counters where bucket like 'ip:rollout-check:%';`.
2. **Required:** set the bucket secret: `supabase secrets set GOOGLE_BUCKET_SECRET=$(openssl rand -hex 32)` (at least 32 characters; keep it only in Supabase secrets). Without it every Google route answers 503. It keys the caller buckets and photo tickets, so changing it later starts new per-network/user/install rows for the rest of that day (the global cap is unaffected) and makes open pages fetch a new photo ticket.
   - On cutover day, old instances hash with the service-role key and new ones with this secret, so a network's old and new rows are separate until the day ends; the shared global cap still holds.
   Optional: set the limits, for example `supabase secrets set GOOGLE_DAILY_BUDGET_USD=20 GOOGLE_IP_DAILY_BUDGET_USD=3`. The defaults apply without this.
   - Set `MTA_BUS_TIME_API_KEY` (the key the iPhone app carries today) before an app build that asks the proxy for bus times ships; without it `/mta/bus-arrivals` answers 503 and buses keep scheduled times.
3. `supabase functions deploy google --no-verify-jwt`
   - Old instances drain on their own (their spend is already in the shared ledger). To stop the old version spending at all during the switch, set `GOOGLE_DISABLED=1` before step 1 and unset it once the deploy has finished; Google features are off in between.
   - **This starts a short outage:** billed Google features (place details, photos, lists) answer 503 from this deploy until step 4 pins the header and the secret reaches every instance (a minute or two). Deploy at a quiet hour. If the header is already known from an earlier probe, set `GOOGLE_IP_HEADER` before this step and re-run the check after.
4. **Required:** pin the caller-IP header. Until `GOOGLE_IP_HEADER` is set, every billed Google call answers **503**, and so does any signed-in request whose session the function hasn't already verified (a new Auth lookup is charged to the caller's network, which forged headers could otherwise multiply). The free probes below are anonymous and still work, so do this right after the deploy.
   - Run `bash scripts/check-ip-header.sh <publishable key>`. It costs nothing: each probe asks for a bad photo name, which is refused (400) before any spend.
     - For each of `cf-connecting-ip`, `x-real-ip`, `x-forwarded-for`, and the header the function says it is using (a custom pinned one, for example), it sends two made-up values. A forged value must not change which header is used, or the bucket. It then compares the `X-Kova-Ip-Bucket` tags the function returns. The tag is a prefix of a keyed hash (HMAC), so it can't be turned back into an address. Probes use IPv4 (`IP_FAMILY=6` for IPv6), so a dual-stack network can't cause a false alarm.
     - **PASS:** it prints the `supabase secrets set GOOGLE_IP_HEADER=…` line to run.
     - **FAIL:** it names the headers a caller can forge, or reports that no IP header reaches the function at all. Pin one it didn't list, then run it again.
     - **ERROR:** a probe didn't get the expected tagged 400. Wrong key, old deploy, or a pinned header that is missing (503).
   - Run it again from a second network, for example a phone hotspot. The two baseline bucket tags must differ.
     - If they're the same, the pinned header holds the platform's own address. Pin a different one.
   - The script was checked against a local server running the real handler. With an ingress that overwrites only `x-real-ip`, it flags `cf-connecting-ip` as forgeable when nothing is pinned, and passes once `GOOGLE_IP_HEADER=x-real-ip` is set.
5. Check, once the header is pinned:
   - Open a place on https://app.kovamaps.com. Its panel should show a rating.
   - `select bucket, count from google_counters where bucket like 'day:%';` shows the spend counted (one place view is 25 for Details plus 7 per photo, so 32 or more), which proves the deployed function reaches the limiter.
6. Release the web build after the function checks pass. The first `live-google` job confirms the live path. GitHub Pages serves the meta CSP and the frame guards. An HTTP `Content-Security-Policy: frame-ancestors 'none'` requires a host or ingress that can set response headers.

7. **Rotate the Google and Gemini keys** once the function serves every client. Taking a key out of
   the apps doesn't revoke it: anyone who pulled it from a shipped build can still call Google
   directly, outside every budget here.
   - Create a server-only Maps key restricted by API (Places API (New), Routes API) and not by app
     bundle ID or referrer, and set it as `GOOGLE_API_KEY`. Create a new Gemini key for
     `GEMINI_API_KEY`. Request a new MTA Bus Time key for
     `MTA_BUS_TIME_API_KEY` once the app builds that carry the old one are retired.
   - Delete the old app-embedded keys once the last app version that sends them directly is
     retired (watch Google Cloud's per-key metrics drop to zero first).
   - `IOS_BUNDLE_ID` is sent as `X-Ios-Bundle-Identifier` only for an iOS-restricted key; with a
     server-only key it is ignored.

**To roll back:** redeploy the previous function. The tables can stay.
**Emergency stop:** `supabase secrets set GOOGLE_DISABLED=1`. Unset it to resume.
