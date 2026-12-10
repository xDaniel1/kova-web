# Google proxy contract (web, iOS, Android)

Every Google Maps Platform and Gemini call from a Kova client goes through this `google` edge
function. No client ships a Google or Gemini key. This page is the contract the web, iOS and
Android clients build against (agreed with the iOS `sec/hardening` and Android
`sec/hardening-android` branches); `docs/google-cost.md` covers prices, limits and the rollout.

A change to a route's body, field allowlist, status codes or headers is a contract change: update
this file, `requests.ts` and its tests together, and tell the app teams before it ships.

**Contract version: 2026-12-05.**

Base URL: `{SUPABASE_URL}/functions/v1/google`

## Headers (every request)

| Header | Value |
|---|---|
| `apikey` | The project's anon / publishable key. Required (401 without it). |
| `Authorization` | `Bearer <user access token>` when signed in, otherwise `Bearer <anon key>` (or leave it out). |
| `x-kova-install` | A random UUID made once per install and kept (lower-case, `8-4-4-4-12` hex). Optional but expected; an invalid value is a 400. |
| `x-kova-platform` | `ios`, `android` or `web`. Optional; any other value is a 400. |
| `Content-Type` | `application/json` on POST. |

- A bearer token that is neither the anon key nor a valid, unexpired user token is a **401**
  `{"error":"invalid session"}`. Refresh the session and retry, or retry as anonymous. When the
  proxy can't check a token right now (Supabase Auth busy or down) it answers **503**, not 401:
  keep the session and retry later.
- Supabase anonymous-auth users count as anonymous.
- Browsers must come from an allowed origin (`ALLOWED_ORIGINS`). Mobile clients send no `Origin`.
  **This is not access control.** `Origin` only stops other websites' pages from using the proxy
  in their visitors' browsers (and CORS only governs what a browser lets a page read). A script,
  server or app can send any `Origin`, or none, and the publishable `apikey` is public. What limits
  such callers is the spend and rate limits below (per network, install, user and globally), the
  signed-in-only routes (Gemini), and the kill switch.
- `GET /places/photo` also accepts `apikey` and a photo ticket `t` as query parameters (an
  `<img>` can't set headers; see `POST /photo-ticket`). Mobile clients send their headers instead.

## Responses

- A successful Google route answers `200` with Google's own JSON (or a 302 for photos).
- **Google's error bodies are never passed on** (they can name the project or the key's
  restrictions). A Google error becomes:

  | Google | Proxy | Body |
  |---|---|---|
  | 400 | 400 | `{"error":"Google refused the request","code":"INVALID_ARGUMENT"}` (`code` is Google's status word, when it gives one) |
  | 404 | 404 | `{"error":"not found"}` (an unknown or retired place id or photo name) |
  | 429 | 503 + `Retry-After: 30` | `{"error":"Google is busy. Try again shortly."}` |
  | 401, 403, 5xx, other | 502 | `{"error":"Google error"}` |
  | no answer in 10 s (Gemini 30 s) | 504 | `{"error":"Google did not answer"}` |

  None of these is billed except the 504 (Google may have billed a call it never answered).
- `400` `{"error": "..."}`: the request failed validation. Nothing was billed.
- `401`: missing/wrong `apikey`, or a bad bearer token. `403`: origin not allowed, or the route
  needs a signed-in user (`{"error":"sign in required"}`).
- `429` with `Retry-After`: a rate limit or a daily budget. A daily budget's body also has
  `limit`: `global`, `anon`, `ip`, `user`, `install` or `anonx` (anonymous expensive calls; signing
  in lifts it). Show a "sign in for more" hint on `anon` and `anonx`.
- `413`: the body is over the route's size cap (16 KB; `/gemini` 128 KB).
- `502`: Google's reply couldn't be read, or Google refused (see above). `503` with
  `Retry-After`: Google features are switched off, Google is over its quota, or the limits or the
  session can't be checked. `500` `{"error":"internal error"}`: a bug; details are only in the log.
- Replies with Google content are `Cache-Control: private`. Clients may keep them on the device
  only as long as Google's terms allow (place ids indefinitely, coordinates 30 days, nothing else).

## Routes used by the web app (unchanged)

| Route | Body |
|---|---|
| `POST /places/search` | `{ query, near? }` → `{ places: [details] }` |
| `POST /places/list` | `{ query, center?, radius? }` |
| `POST /places/nearby` | `{ latitude, longitude, radius?, types }` |
| `POST /transit` | `{ origin, destination, departureTime?, arrivalTime? }` |
| `GET /places/photo` | see below |
| `POST /photo-ticket` | `{}` → `{ ticket, window, expiresAt, secondsLeft }` (signed in; see below) |
| `GET /nyc/cameras` | NYC DOT camera list (no Google spend) |

## Routes for iOS and Android

The bodies are a strict subset of the Google request bodies, so a client mostly swaps the URL and
the headers. The function **rebuilds** the Google request from the fields listed here; anything
else in the body is a 400 (unknown fields are refused, not ignored). The field mask goes in the
body as `fieldMask` (comma-separated, no spaces) and every field in it must be on that route's
allowlist; the function sends it as `X-Goog-FieldMask`.

Shared shapes:

- `LatLng`: `{ "latitude": -90…90, "longitude": -180…180 }` (numbers).
- `Circle`: `{ "circle": { "center": LatLng, "radius": 0 < r ≤ 50000 } }`.
- `Waypoint`: `{ "location": { "latLng": LatLng } }`.
- `languageCode`: a BCP-47 tag such as `en`, `en-US` or `zh-Hant-TW` (optional, at most 64
  characters). Extensions and private use are dropped before the call, so Android's
  `Locale.toLanguageTag()` (`en-US-u-mu-celsius`) is fine and reaches Google as `en-US`.
- `regionCode`: two letters (optional).

### `POST /places/autocomplete`

```json
{ "input": "1-200 chars", "locationBias?": Circle, "origin?": LatLng,
  "sessionToken?": "[A-Za-z0-9_-]{1,64}", "includedPrimaryTypes?": ["cafe"],
  "includedRegionCodes?": ["us"], "languageCode?": "en", "regionCode?": "us" }
```

- No `fieldMask`; the function always asks for
  `suggestions.placePrediction.placeId,suggestions.placePrediction.text,suggestions.placePrediction.structuredFormat,suggestions.placePrediction.types,suggestions.placePrediction.distanceMeters`.
- Reply: Google's `{ suggestions: [...] }`.
- Pass the same `sessionToken` to the `POST /places/details` call that ends the session.

### `POST /places/textsearch`

```json
{ "textQuery": "1-300 chars", "fieldMask": "places.id,places.displayName",
  "locationBias?": Circle, "maxResultCount?": 1-20, "pageSize?": 1-20,
  "languageCode?": "en", "regionCode?": "us", "rankPreference?": "RELEVANCE|DISTANCE" }
```

- `fieldMask` allowlist (each prefixed `places.`): `id`, `name`, `displayName`,
  `primaryTypeDisplayName`, `primaryType`, `types`, `formattedAddress`, `shortFormattedAddress`,
  `location`, `photos`, `businessStatus`, `rating`, `userRatingCount`, `priceLevel`,
  `currentOpeningHours`, `currentOpeningHours.openNow`, `currentOpeningHours.periods`, `googleMapsUri`.
- `fieldMask: "places.id"` alone is the free id-only search (still rate limited).
- Reply: Google's `{ places: [...] }`. A mask without `places.id` is fine (results then have no
  id); an id that is there must be a valid place id.

### `POST /places/nearbysearch`

```json
{ "includedTypes?": ["cafe"], "includedPrimaryTypes?": ["cafe"], "fieldMask": "places.id,…",
  "locationRestriction": Circle, "maxResultCount?": 1-20,
  "rankPreference?": "POPULARITY|DISTANCE", "languageCode?": "en", "regionCode?": "us" }
```

- Exactly one of `includedTypes` / `includedPrimaryTypes`, 1–10 types matching `[a-z_]{1,64}`.
- Same `fieldMask` allowlist as text search.

### `POST /places/details`

```json
{ "placeId": "ChIJ…", "fieldMask": "id,displayName,…", "languageCode?": "en", "sessionToken?": "…" }
```

- `fieldMask` allowlist (no prefix): `id`, `name`, `displayName`, `primaryTypeDisplayName`,
  `primaryType`, `types`, `formattedAddress`, `shortFormattedAddress`, `location`,
  `internationalPhoneNumber`, `nationalPhoneNumber`, `websiteUri`, `rating`, `userRatingCount`,
  `priceLevel`, `priceRange`, `businessStatus`, `currentOpeningHours`, `regularOpeningHours`,
  `photos`, `reviews`, `editorialSummary`, `googleMapsUri`, `paymentOptions`, `goodForChildren`,
  `restroom`, `outdoorSeating`, `servesVegetarianFood`, `takeout`, `delivery`, `dineIn`.
- Reply: Google's place object.
- Enterprise and Atmosphere fields (ratings, hours, phone, reviews, the dining fields) make this an
  **expensive** call: anonymous callers get only a small daily allowance of those (see Limits).

### `GET /places/photo?name=places/{id}/photos/{ref}&maxWidth=400|800|1600[&t=ticket]`

This is the Places Photos media call for every client.

- 302 to Google's short-lived image URL (follow the redirect; the image host needs no key).
  The redirect is restricted to Google image hosts, omits the referrer and may be cached privately for a day.
- `maxWidth` is clamped to 100–1600. Use a few fixed widths: each width is a separately billed photo.
- **Mobile:** send the usual headers (`apikey`, `Authorization`, `x-kova-install`,
  `x-kova-platform`), so a signed-in user's photos spend from their own budget.
- **Web:** an `<img>` can't send headers, so it passes `apikey` and, when signed in, the day's
  photo ticket as `t`. A missing, stale or bad ticket is treated as anonymous, never refused.

### `POST /photo-ticket` (signed-in users only)

- Body `{}`. Answers `{ "ticket": "<YYYYMMDDHH>.<64 hex>.<32 hex>", "window": "YYYYMMDDHH",
  "expiresAt": "<ISO time>", "secondsLeft": <n> }`, or 403 for anonymous callers. No Google call
  and no spend.
- The ticket is valid for its 4-hour UTC window (00, 04, … 20 h) and 15 minutes after, and only for
  photos, so one copied out of a URL or log is useful for a few hours at most. It holds a keyed hash
  of the user, never the user id. Fetch one at sign-in and again just after the window ends:
  `secondsLeft` from now on the client's own monotonic clock (the web uses `performance.now()`),
  so a device whose date is wrong still renews on time. One per window keeps photo URLs stable for
  the browser cache within it; they change six times a day.

### `POST /routes`

```json
{ "origin": Waypoint, "destination": Waypoint, "intermediates?": [Waypoint ×0-10],
  "travelMode": "DRIVE|WALK|BICYCLE|TRANSIT", "fieldMask": "routes.duration,…",
  "computeAlternativeRoutes?": bool, "polylineQuality?": "HIGH_QUALITY|OVERVIEW",
  "languageCode?": "en-US", "units?": "METRIC|IMPERIAL",
  "routingPreference?": "TRAFFIC_UNAWARE|TRAFFIC_AWARE|TRAFFIC_AWARE_OPTIMAL",
  "extraComputations?": ["TRAFFIC_ON_POLYLINE"],
  "routeModifiers?": { "avoidTolls?": bool, "avoidHighways?": bool, "avoidFerries?": bool },
  "departureTime?": "RFC 3339", "arrivalTime?": "RFC 3339",
  "transitPreferences?": { "routingPreference?": "LESS_WALKING|FEWER_TRANSFERS",
                           "allowedTravelModes?": ["BUS","SUBWAY","TRAIN","LIGHT_RAIL","RAIL"] } }
```

- `routingPreference`, `extraComputations` and `routeModifiers` only with `DRIVE`;
  `transitPreferences` and `arrivalTime` only with `TRANSIT`; not both times.
- `fieldMask` allowlist: `routes.duration`, `routes.staticDuration`, `routes.distanceMeters`,
  `routes.description`, `routes.routeLabels`, `routes.warnings`, `routes.polyline.encodedPolyline`,
  `routes.legs.duration`, `routes.legs.distanceMeters`, `routes.legs.polyline.encodedPolyline`,
  `routes.legs.steps.distanceMeters`, `routes.legs.steps.staticDuration`,
  `routes.legs.steps.polyline.encodedPolyline`, `routes.legs.steps.navigationInstruction`,
  `routes.legs.steps.travelMode`, `routes.legs.steps.transitDetails`,
  `routes.travelAdvisory.speedReadingIntervals`, `routes.travelAdvisory.transitFare`.
- Reply: Google's `{ routes: [...] }`.
- Billing tier, worked out by the proxy: Essentials by default; **Pro** for `TRAFFIC_AWARE`,
  any `routeModifiers` set to true, and every `TRANSIT` route (transit details); **Enterprise**
  for `TRAFFIC_AWARE_OPTIMAL` or `TRAFFIC_ON_POLYLINE`. Pro and Enterprise are **expensive**
  calls (anonymous allowance applies). Android: prefer `TRAFFIC_AWARE` over
  `TRAFFIC_AWARE_OPTIMAL` unless the optimal route is needed; it is a third cheaper.

### `POST /gemini` (signed-in users only)

```json
{ "model": "gemini-3.8-flash",
  "system_instruction?": { "parts": [{ "text": "…" }] },
  "contents": [{ "role": "user|model", "parts": [Part, …] }],
  "tools?": [{ "functionDeclarations": [{ "name": "…", "description": "…", "parameters": {…} }] }],
  "generationConfig?": { "temperature?": 0-2, "maxOutputTokens?": 1-1024 } }
```

- `systemInstruction` is accepted as a synonym for `system_instruction`.
- `model` must be on the allowlist (`GEMINI_MODELS`, default `gemini-3.8-flash`,
  `gemini-3.5-flash`, `gemini-3.1-flash-lite`). Anything else is a 400.
- Before generation, the proxy reserves an upper bound on the call's cost at the configured price
  ceilings: input tokens bounded by the request's UTF-8 size × 1.25 plus 4,096 tokens of framing
  (the proxy forwards text and function-declaration parts only, so the body is the whole prompt; a
  text token is at least one byte, and the extra 25% covers how tools and schemas are rendered;
  capped at the model's context), and the output limit it sends to Google, all + 10% for billable
  tokens a reply doesn't itemise. It releases unused spend using the reply's `usageMetadata`; usage
  reported above the reservation is charged to every bucket the call held, the global one included.
  The caller must have room for the whole reservation (about $0.17 for a short prompt on
  `gemini-3.5-flash`).
- A 429 for a shared budget (`global`, `anon`, `user`) has `Retry-After: 60` only when this
  instance's in-flight Gemini reservations, once given back, would leave room for the refused call;
  otherwise (spend has filled it, or the reservations are another instance's) it says when the
  budget resets (UTC midnight), as other daily-budget 429s do.
- A `Part` is one of `{ "text" }`, `{ "functionCall": { "name", "args" } }` or
  `{ "functionResponse": { "name", "response" } }`, each optionally with `thoughtSignature`. No
  files, inline data, URLs, code execution or Google Search tools.
- Limits: 1–40 contents, 1–20 parts each, 1–32 function declarations, whole body ≤ 128 KB.
  `maxOutputTokens` above `GEMINI_MAX_OUTPUT_TOKENS` (default 1024) is clamped, not refused.
- Anonymous callers get **403** `{"error":"sign in required"}`.
- Reply: Gemini's `generateContent` JSON on success; errors as in the table above. A Gemini 429
  **or 404** (the free tier sheds load with an empty 404) is a 503 with `Retry-After`, so the app
  moves on to its next model.
- The proxy sends `maxOutputTokens` as the answer cap plus `GEMINI_MAX_THINKING_TOKENS` (8192).
  Google applies that limit to the combined answer and thinking tokens. The proxy also sets
  `thinkingLevel: "LOW"` on the Gemini 3 models.
- Clients keep their own model fallback: on a 429/5xx for one model, try the next allowed one.

### `POST /mta/bus-arrivals` (MTA Bus Time, not Google)

Live bus arrivals at one stop for one route, so the apps need no MTA key (the server holds
`MTA_BUS_TIME_API_KEY`). No Google call and no spend budget, but the per-network and per-user
minute limits apply, and answers are shared between callers for 30 s.

```json
{ "line": "M15+", "stopId": "308209", "operator?": "MTA NYCT|MTABC", "maxVisits?": 1-10 }
```

- `line`: a bus route as Bus Time names it (`M15`, `M15+`, `Bx12+`, `Q44+`, `SIM1C`).
- `stopId`: the Bus Time stop code, digits only (`MTA_308209` is accepted too).
- `operator`: `MTA NYCT` (default; the proxy sends `LineRef` = `MTA NYCT_M15+`) or `MTABC` for
  MTA Bus Company routes. `maxVisits` defaults to 4. Unknown fields are a 400.
- Reply **200**, cacheable 30 s: Bus Time's SIRI stop-monitoring JSON cut down to the arrival
  times, in the same nesting, so an existing SIRI parser keeps working:

```json
{ "Siri": { "ServiceDelivery": { "StopMonitoringDelivery": [ { "MonitoredStopVisit": [
  { "MonitoredVehicleJourney": { "MonitoredCall": {
      "ExpectedArrivalTime?": "2026-12-06T10:00:00.000-05:00",
      "AimedArrivalTime?": "2026-12-06T09:59:00.000-05:00",
      "Extensions?": { "Distances": { "StopsFromCall": 2 } } } } } ] } ] } } }
```

  Visits with neither time are dropped; a stop with no buses due is an empty list.
- **502** when Bus Time is down or answers with something that isn't SIRI; **503** when the server
  has no MTA key, or when the caller limits can't be checked (also before `GOOGLE_IP_HEADER` is
  pinned in production). Either way the app keeps its scheduled times, as it does today without a key.
- Bus Time doesn't depend on Google: `GOOGLE_DISABLED` and a missing `GOOGLE_API_KEY` don't stop it.
- Each network also has a daily allowance of Bus Time requests (`GOOGLE_BUS_IP_DAILY`, 2,000;
  cached answers count). Over it: **429** `limit: "bus"` with `Retry-After` until UTC midnight.
- All networks together have a daily allowance of calls upstream to MTA (`GOOGLE_BUS_UPSTREAM_DAILY`,
  20,000; only cache misses count). Over it: **503** with `Retry-After` until UTC midnight.

## Limits (summary)

Spend is reserved at list price before each billed call and released when Google answers with an
error. Each call must fit **every** bucket that applies to it, per UTC day. Signed-in users and
anonymous callers spend from separate buckets, so neither can use up the other's:

| Bucket | Applies to | Default |
|---|---|---|
| Global (hard cap) | everyone | `GOOGLE_DAILY_BUDGET_USD` = 20 |
| Per user (JWT `sub`) | signed-in | `GOOGLE_USER_DAILY_BUDGET_USD` = 3 |
| Signed-in users per network (pinned IP header, IPv6 /64) | signed-in | `GOOGLE_SIGNED_IN_IP_DAILY_BUDGET_USD` = 15 |
| Anonymous share of the global budget | anonymous | global × (1 − `GOOGLE_SIGNED_IN_RESERVED_SHARE`), share default 0.4, so $12 |
| Anonymous callers per network | anonymous | `GOOGLE_IP_DAILY_BUDGET_USD` = 3 |
| Per install (`x-kova-install`) | anonymous callers sending it | `GOOGLE_INSTALL_DAILY_BUDGET_USD` = 2 (an honest-client cap: a caller can change its id; the network bucket is the hard bound) |
| Anonymous expensive calls per network | anonymous, expensive calls | `GOOGLE_ANON_EXPENSIVE_DAILY_USD` = 1 |

- **Anonymous callers can't exhaust the day.** Before, seven busy networks at $3 each could spend
  the whole $20. Now anonymous traffic stops at its share ($12), and the rest is kept for
  signed-in users, each of whom has a budget of their own.
- **Shared networks.** Anonymous traffic on a carrier NAT or office network can't stop signed-in
  users there: they spend from a separate per-network bucket. That bucket ($15) bounds a farm of
  accounts behind one address.
- A 429's `limit` is `global`, `anon`, `ip` (either network bucket), `user`, `install` or `anonx`.
  Show a "sign in for more" hint on `anon`, `ip` (when anonymous) and `anonx`.
- Verified signed-in sessions and valid photo tickets use `GOOGLE_SIGNED_IN_IP_PER_MINUTE` (600).
  Anonymous requests use `GOOGLE_IP_PER_MINUTE` (120). A bearer token that needs a new lookup
  also takes a slot from `GOOGLE_IP_LOOKUPS_PER_MINUTE` (60) before calling Auth. Cached verified
  sessions bypass that lookup quota. Each signed-in user also has `GOOGLE_USER_PER_MINUTE` (120).
  New sessions on a busy network may see 429 until its lookup quota resets. Until `GOOGLE_IP_HEADER`
  is pinned in production, a new lookup is refused with 503 (the network can't be trusted yet).
- **The global cap is checked before every billed call.** Gemini reserves a bound on its input
  (from the request's size) and the provider-enforced output ceiling before it can generate. If Google reports
  usage beyond those limits, the proxy logs an alert and records the discrepancy as spend.

## Shipping order

The function must be deployed (with its migration) **before** any client that uses these routes or
headers: the version deployed today doesn't allow the `x-kova-install` / `x-kova-platform` headers
in CORS, so a web build sent first would break every Google call. Apps that drop their Google keys
must also wait for it. See `docs/google-cost.md` → Rollout.
