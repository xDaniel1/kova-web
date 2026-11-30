# Shared photo cache: terms check and contract

Status: **not built.** Google's terms don't allow it today. The contract below is ready if Google
gives written permission or changes the terms.

## What the terms say (checked 2026-11-28)

Sources: the Google Maps Platform Service Specific Terms
(https://cloud.google.com/maps-platform/terms/maps-service-terms) and the Places API policies
(https://developers.google.com/maps/documentation/places/web-service/policies).

- **Maps Platform Terms §3.2.3:** no caching or storing Google Maps Content, except as the Service Specific Terms expressly allow.
- **Service Specific Terms §15.3 (Places API, Legacy and New):** "Customer may temporarily cache latitude and longitude values from the Places API for up to 30 consecutive calendar days, after which Customer must delete the cached latitude and longitude values."
- **Place IDs are exempt.** The same page says "Customer may cache (a) place_id from Places API…", and the policies page says ids may be stored indefinitely.
- **Nothing allows caching photos, photo names or `photoUri`.** The policies page also says not to copy and save business names, addresses or reviews.

So the allowed storage time for a Places photo is **zero**. That rules out a server copy shared by many users (Supabase Storage or R2), whether it stores the image bytes or the short-lived `photoUri`. "≤30 days" applies only to coordinates.

**Also checked, already true today:** §15.2 says "Customer must not use Google Maps Content from the Places API in conjunction with a non-Google map". Kova shows Places content beside Mapbox (web, Android) and Apple or Mapbox maps (iOS). That is a bigger exposure than caching and needs a separate decision.

## What each app can do now (allowed)

- **Lower photo calls per screen:**
  - Request photos only for cards and rows on screen.
  - Show one photo per card.
  - Load a place's full gallery only when the user opens it.
- **Round widths to a few sizes** (400, 800, 1600), so the device's own HTTP cache reuses them.
  - The web already does this: `photoWidth` rounds every request up to 400, 800 or 1600.
  - The proxy's photo redirect isn't varied by `Origin`, so a CORS load and a plain load of the same URL may share one cached redirect. Not verified: the browser may still keep the two apart, because a plain image request sends credentials and a CORS one doesn't. The client is written not to rely on it. On one place page, the grid tiles and the menu shelf share the browser's 400 px copy.
  - The web proxy's photo redirect is sent with `Cache-Control: private, max-age=86400`, so only the user's own browser keeps it, for up to a day. If Google expires a `photoUri` sooner, the load (and its plain fallback, which follows the same cached redirect) fails. The tile or hero then recovers on a timed retry 30–40 s later: at most two, each asking the proxy for a fresh redirect (`&retry=<token>`). The retry URL that worked is remembered for the session, so going back to that photo reuses it. If both retries fail on a panel open 30 minutes or more, the photo names themselves may have expired, so the panel looks the place up once more for fresh names (one Details call, once per opening). So there's no need to shorten `max-age`, which would cost more photo calls.
  - A results-list thumbnail and the same photo on the place page may still be two calls. The list and Details replies can name the same photo differently, and photo names expire.
  - This is the same user's device keeping what it fetched, like Google's own SDKs do with `NSURLCache`.
- **Never prefetch photos** for places the user hasn't seen.

## Contract, if permission is granted

`GET /functions/v1/google/places/photo-cached?place=<placeId>&w=<400|800>`

Headers: `apikey: <publishable key>`. Browsers must come from an allowed origin.

| | |
|---|---|
| `place` | Google place id, `[A-Za-z0-9_-]{10,300}` |
| `w` | `400` (cards, thumbnails) or `800` (hero). Anything else: 400. |
| 200 | `image/jpeg` bytes, `Cache-Control: public, max-age=<seconds left before expiry>`, `X-Kova-Photo-Expires: <ISO time>`, and `X-Kova-Photo-Attribution` (URL-encoded author name) |
| 302 | Alternative: redirect to a signed Storage URL with the same max-age |
| 404 | The place has no photos (cached as "none" for the same period) |
| 429 / 503 | Daily cap or kill switch. Show the placeholder; retry after `Retry-After`. |

**Server behaviour:**
- Store at most one hero photo per place and width.
- Each row holds `place_id`, `width`, `storage_path`, `author_attributions`, `fetched_at` and `expires_at = fetched_at + allowed period`.
- **On a hit before `expires_at`:** serve it. This makes no Google call and doesn't count toward the cap.
- **On a miss or after expiry:**
  1. Call Place Details with field mask `photos`.
  2. Call the media endpoint once at the requested width.
  3. Store the image, then serve it.
  - Only misses count against the daily budgets (`GOOGLE_DAILY_BUDGET_USD`, `GOOGLE_IP_DAILY_BUDGET_USD`) and obey `GOOGLE_DISABLED`.
- A nightly job deletes rows and objects past `expires_at`.
- Author attribution must be shown with the photo (Places policies).

**Clients (iOS, Android, web):**
- Use this endpoint for card and hero photos instead of the photo-name URL.
- Keep a device cache that respects `Cache-Control`.
- Don't call it for cards that aren't on screen.

## Expected photo cost per 1,000 users

**Assumptions:**
- 20 distinct places viewed per user per week, so about 86,600 place views a month.
- Place Details Photos costs $7 per 1,000 at list price, after 1,000 free a month. Volume tiers above 100,000 a month lower this.

| Setup | Photos per view | Photo calls / month | Cost / month |
|---|---|---|---|
| Before this change (sorter downloaded the whole gallery) | ~11 | ~950,000 | ~$6,600 |
| **Now:** hero + tiles on screen, no server cache | ~2–3 | ~170,000–260,000 | ~$1,200–1,800 |
| Hero only (gallery loads when opened) | ~1.2 | ~104,000 | ~$720 |
| Shared server cache, *if permitted*: heavy overlap in one city, ~25% of views are a place nobody in the city opened in the last 30 days | hero misses only | ~22,000–30,000 | ~$150–200 |

**The bigger cost is Place Details, not photos.**
- The panel's Details call is Enterprise + Atmosphere (it asks for reviews and editorialSummary), at $25 per 1,000. That's about $2,150 a month per 1,000 users at this usage.
- Moving reviews and the summary to a call made only when the Reviews tab opens would bring most views down to Enterprise, at $20 per 1,000.
