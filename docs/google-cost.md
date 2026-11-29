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
| `GOOGLE_IP_DAILY_BUDGET_USD` | 3 | The same, for one caller IP (IPv6: one /64), so one script can't use up the whole day. |
| `GOOGLE_IP_PER_MINUTE` | 120 | Requests per caller IP per minute. Over it: **429**, `Retry-After: 60`. |
| `GOOGLE_IP_HEADER` | unset | The one header that carries the caller's IP, once confirmed (see Rollout). Unset: `cf-connecting-ip`, then `x-real-ip`, then the **last** `x-forwarded-for` entry. |
| `ALLOWED_ORIGINS` | `https://app.kovamaps.com` | Comma-separated. Production has no localhost. For local `supabase functions serve`, set it in that env file only. |

**Spend is counted in dollars, not calls,** because a Details call costs more than three times as much as a photo. `COST_MILLS` in `policy.ts` lists the price of each billed call: list price per 1,000 calls, above the free tier.

| Call | $ per 1,000 |
|---|---|
| Place Details (Enterprise + Atmosphere) | 25 |
| Place photo | 7 |
| List (Text Search Pro) | 32 |
| Shelf (Nearby Search Pro) | 32 |
| Transit (Compute Routes) | 5 |
| Id-only search | free, not counted |

- **Before** each billed call, its price is reserved from both the caller's budget and the global one. If either would go over, nothing is reserved and Google isn't called.
- Bad requests use nothing. A cached place id saves only the free id search; the Details call is still paid.
- **Unbilled calls are given back:** Google bills only successful calls. When Google answers with an error, or doesn't answer, the reservation is released (`google_release_daily`).

**What $20 a day buys:** a place view is one Details call ($0.025) plus the hero and the tiles on screen (about 2 × $0.007), so about $0.04 per view. That's about 500 place views a day.
- That's enough for current traffic, with plenty of room.
- It's below the ~2,900 views a day of the 1,000-user model in `docs/photo-cache.md`. At that scale, raise it to about $120 a day.
- **What $3 per IP buys:** about 75 quick place views, or about 30 places opened and scrolled through (hero plus 9 tiles is about $0.09). A phone carrier or office that puts many users behind one address shares that, so raise it if 429s show up from shared networks.
- Watch the counter with `select count / 1000.0 as usd from google_counters where bucket like 'day:%' order by bucket desc limit 7;`.

- **Counting:** the counters live in Postgres, in `google_counters`, through `google_take_ip()` and `google_reserve_daily()`.
  - IPs are stored only as SHA-256 hashes.
  - Minute buckets expire after 2 minutes; daily buckets after 2 days.
- **Fails closed:** if the counters can't be checked (no migration, database down, service-role settings missing), Google routes return **503**.
- **Caller IP:** the first `x-forwarded-for` entry is never used, because a caller can write it. They can only prepend; the last entry is the one the nearest proxy added.
  - If the ingress lets a caller set the header that's used, that caller gets more per-IP buckets. The global budget still bounds the spend.
  - If no header is present, callers share one "unknown" bucket and the function logs a warning.
  - Rollout step 5 confirms which header to pin.
- **Bad input costs nothing:** request bodies, coordinates, place types, times and photo names are checked before any spend is reserved.
  - Photo URLs sent to Google are built from validated path segments.
- **Secrets aren't instant:** changing one, `GOOGLE_DISABLED` included, takes effect as function instances restart, usually within a minute or two. Budgets are read on every request, but only from the instance's environment.
- **What users see:** when a route is refused (429 or 503), the place panel shows its "limited details" state, and lists show "Couldn't search right now".
- **Alert:** the call that takes the day past half the global budget logs one line starting `GOOGLE_SPEND_ALERT`. Point a log alert at it (Supabase → Logs → Edge Functions, or a log drain).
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
  - Those images load with CORS so their pixels can be read. If that load fails, the photo is loaded once more without CORS and shown unsorted.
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
- `bash scripts/test-google-limits-sql.sh`: applies the migration to a throwaway local Postgres. It checks the limits, concurrent reservations and the grants.

## Rollout

Apply the migration **before** deploying the function. The new function fails closed: without the migration, every Google route returns 503.

1. `supabase db push`, or run `supabase/migrations/20261128120000_google_proxy_cache_and_limits.sql` in the SQL editor.
   - Check: `select public.google_take_ip('rollout-check', 120);` returns `true`.
   - Then `delete from google_counters where bucket like 'ip:rollout-check:%';`.
2. Optional: set the limits, for example `supabase secrets set GOOGLE_DAILY_BUDGET_USD=20 GOOGLE_IP_DAILY_BUDGET_USD=1`. The defaults apply without this.
3. `supabase functions deploy google --no-verify-jwt`
4. Check:
   - Open a place on https://app.kovamaps.com. Its panel should show a rating.
   - `select bucket, count from google_counters where bucket like 'day:%';` shows the spend counted (25 for one Details call), which proves the deployed function reaches the limiter.
5. Confirm the caller-IP header can't be forged. The function logs once per instance which header supplied the caller's IP (`google: caller IP from …`), never the IP itself.
   - Send two requests from the same machine with made-up headers. A bad name is refused (400) before any spend, so these cost nothing:
     ```sh
     for fake in 192.0.2.1 192.0.2.2; do
       curl -s -o /dev/null -w '%{http_code}\n' "https://fbumdslhguoytlhlrkyr.supabase.co/functions/v1/google/places/photo?name=bad" \
         -H "apikey: <publishable key>" -H "cf-connecting-ip: $fake" -H "x-real-ip: $fake" -H "x-forwarded-for: $fake"
     done
     ```
   - Then run `select bucket from google_counters where bucket like 'ip:%' order by bucket desc limit 5;`.
     - **One new minute bucket:** the faked headers were ignored. Good.
     - **Two:** the header in use can be set by the caller. Find the header the platform overwrites: compare the log line with a request sent without the fake headers. Then `supabase secrets set GOOGLE_IP_HEADER=<that header>` and repeat this check.
   - Open a place from two different networks, for example home Wi-Fi and a phone on cellular. `select bucket from google_counters where bucket like 'ipday:%';` should show two rows.
     - **One row:** the header is the proxy's own address. Pin the right one the same way.
6. Merge the PR. The first `live-google` job confirms the live path.

**To roll back:** redeploy the previous function. The tables can stay.
**Emergency stop:** `supabase secrets set GOOGLE_DISABLED=1`. Unset it to resume.
