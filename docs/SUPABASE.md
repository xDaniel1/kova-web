# Web / iOS / Tower data contract

Verified against the live project on November 11, 2026. Web changes only; no iOS or Tower repo edits.

Sources reviewed:
- iOS `ios/kova-ios-1.0`: `docs/INDOOR.md`, `supabase/schema.sql`, `supabase/imports/fdot_speed_limits.sql`, `Waypoint/Services/SpeedLimitService.swift`, `VenueDirectory.swift`, `Models/ServiceRegion.swift`.
- Tower: `docs/app-controls-contract.md`, `supabase/admin-v4.sql` and related policy migrations.

## Project and reads

Project: `https://fbumdslhguoytlhlrkyr.supabase.co`. `src/lib/config.ts` contains the public publishable key, which is safe to ship. Mapbox's public token comes from `VITE_MAPBOX_TOKEN` during the build. No service-role credentials are used by the browser.

| Resource | Columns used by web | Access / behavior |
|---|---|---|
| `venues` | `short_name,name` text; `latitude,longitude` float8; `radius_m` integer; `kind` text | Filter `enabled=eq.true`; remote entries override matching bundled names. Auth token when signed in, public key otherwise. Refresh launch/foreground at most once/minute. Empty success clears cached remote entries but keeps bundled defaults. Errors keep last good data. `sources` is import metadata, not geometry. |
| `speed_limit_segments` | `id` bigint; `mph` smallint (5–90); `road,source` text; `path` JSONB `[[lon,lat],...]` | Direct table read, no RPC. `south <= viewport.north AND north >= viewport.south AND west <= viewport.east AND east >= viewport.west`. Deterministic `order=id`, cap 500. Read-only viewport overlay at zoom >=14, opt-in. Cancels old requests. No implied nationwide availability and no nearest-road assignment to routes. |
| `app_config` | `key` text, `value` JSONB | Minimum version, latest, maintenance, features and announcement contract unchanged. Unknown keys ignored. Launch/foreground refresh; fail-safe cached/default controls. |
| `app_messages` | `id,title,body,level,url,created_at` | User/audience visibility is enforced by RLS. Empty is valid. |
| `sync_snapshots` | `user_id` UUID; `favorites,recents` JSONB; `updated_at` timestamptz | Signed-in user's own snapshot, using Supabase SDK session. Missing row is valid. |
| `traffic_reports` | `id,user_id` UUID; `kind` text; `latitude,longitude` float8; `created_at` timestamptz | Signed-in reads/writes per policies, bbox and two-hour window. Empty is valid. |
| `app_message_reads` | `message_id,user_id` UUID | Signed-in acknowledgements only. |
| `rpc/report_client` | `install_id,platform,app_version,build,os_version` | Existing Tower contract; automated browsers do not send install reports. Tested with intercepted requests, not production telemetry writes. |

New state imports can use the same speed table; the overlay does not hard-code Florida. Current observed source is `fdot-maxspeed`, state-road inventory, not every Florida street. `county`, `region`, `source_id` and timestamps are import/provenance metadata, not needed to render the path. An empty or missing table produces no limits, never a fabricated value. The tooltip explains zoom, coverage and the 500-segment cap.

## Indoor plans

`venues` is the venue directory, not floor-plan storage. Airports use `mapbox://mapbox.indoor-v3`; stations/malls use published `https://kovamaps.com/indoor/indoor_<row>_<column>.json`, cell size 0.006 degrees, raw Overpass `elements` shape. No `indoor_cells` table exists in the live schema cache. Web does not use the unreliable public Overpass fallback. Missing CDN cells draw nothing. Tower disabling indoor maps stops new venue/cell work and avoids initial indoor vector source setup.

## Live verification results

From requests carrying `Origin: https://app.kovamaps.com` and the public key:
- `venues` exact web projection: **200**, 25 enabled rows (includes MCO and additional airports).
- Orlando bbox on `speed_limit_segments`: **200**, 500 valid rows, capped as requested.
- `app_config` exact web projection: **200**, 6 rows.
- `app_messages` exact web projection: **200**, empty array (valid).
- Anonymous `sync_snapshots` lookup for a nonexistent user: **200**, empty array.
- Anonymous `traffic_reports` read: **200**, empty array. This alone cannot distinguish no data from policy filtering.
- CORS preflight: **200**; GET responses allow the production origin.
- Supabase Auth settings: Google and Apple enabled. Google `/authorize` starts with **302** to Google, requesting return to `https://app.kovamaps.com/` via Supabase's callback.
- Apple `/authorize`: **400**, `Unsupported provider: missing OAuth secret`. This was the earlier result. Control subsequently configured the provider: the live authorize endpoint now returns 302 to Apple using Services ID `com.danielguzman.waypoint.mapbox.web`, `response_type=code`, `response_mode=form_post`, and redirect URI `https://fbumdslhguoytlhlrkyr.supabase.co/auth/v1/callback`. A form-encoded cancellation POST with an issued state returned 302 to `https://app.kovamaps.com/` with an OAuth error, verifying the cancellation callback/return path without an Apple login. Apple is restored in the provider picker. Successful code exchange/session creation still requires a real Apple sign-in. Control owns secret rotation; no secret was accessed or changed by the web thread.

The iOS SQL explicitly allows anon and authenticated reads for venues and speed limits, and limits sync snapshots to the owning auth UUID. Full schema introspection is blocked with the publishable key; no attempt was made to bypass that. A later production check used a real authenticated Apple-backed session: own snapshot read 200/1 row; an unfiltered snapshot read returned only that session owner; the foreign-user lookup returned 200/0 rows; venues, speed limits and Tower config returned 200. A foreign-owner snapshot insert was denied with 403/42501 (row-level security), with no row created. This verifies the exercised ownership/read paths, not every possible RLS operation. The full Google OAuth callback and third-party consent approval remain unverified: Google reached its fresh-password challenge, and the secure credential request received no response. No production control switches, user data or policies were modified for this audit.

## Regression checks

Unit tests cover speed path/types, invalid/empty/missing data, bounded bbox queries, session headers and stale venue removal. Browser tests cover Tower maintenance/minimum/announcements, version reporting and feature gating, plus opt-in posted limits and failure-safe missing tables. CI also exercises Firefox/WebKit and phone/tablet projects. Keep the displayed version and build/commit identifiers.

## Platform overrides and extended feature switches

Web recognizes `features.speed_limits`, `traffic_coloring`, `transit`, `voice_guidance` (default on when absent). `platform_overrides.web.features` can disable but cannot re-enable a globally disabled feature. Web-only maintenance combines with global maintenance using OR, preferring the web message; a live web announcement takes precedence, otherwise the global announcement applies. Row order does not affect precedence. These shapes match current iOS `RemoteConfig.swift`.

Disabled speed limits hide signs and the viewport control, abort overlay work and omit Mapbox maxspeed annotations. Disabled traffic coloring removes the traffic vector source, requests no congestion annotations and draws plain routes. Disabled transit hides its tab, cancels active route results and suppresses both primary and background mode-time transit requests. A shared transit URL explains the pause rather than requesting transit. Voice guidance is not implemented on web; false cancels any active browser speech. CarPlay/Android Auto switches do not apply.

## Saved places on this browser (web)

- Each account's places are one record in localStorage (`kova.sync.v3.user.<id>`): the copy shown, the
  server copy it was last reconciled with (with its database `version`), and whether it holds edits not
  yet sent. Every tab edits it inside a `navigator.locks` lock, from the stored record, and every write
  checks, right before it is made, that the session it was made in is still the one stored (so nothing
  is written back after a sign-out in any tab). A write that fails (storage full) is reported, and the
  keys it replaces (an earlier build's copy, held edits) are only removed after the new write succeeded.
  If a session expires with storage full, the account's own copy (being removed anyway) is freed and the
  unsent edits written again on their own; if even that fails the user is told the edits were lost.
  Places imported from this browser's signed-out copy are removed from it only once the account's copy
  holding them is stored, and only those places: the clear and every signed-out write share one lock
  (`kova-guest`), so a place another signed-out tab saved meanwhile stays and is offered again. A
  signed-out edit is applied to the stored copy inside that lock (never written back from a tab's
  older in-memory copy), and signed-out tabs pick up each other's changes. Without Web Locks the
  `kova-guest` lock covers one tab only, so across signed-out tabs this is best effort there; and
  since the account's copy is then only in memory, imported places leave the signed-out copy only
  once a sync returns a clean server copy holding all of them.
- Held edits are never offered after their 48 hours. Expired ones are removed from disk the next time
  Kova is opened on this browser (a sweep at every page start, for every account on the browser, each
  under its account lock, reading the time only once that lock is held, so a batch another tab holds
  meanwhile is kept), whether or not that account signs in again. A batch stamped up to 5 minutes
  ahead still counts; further ahead it is invalid.
- The signed-out copy survives blocked or full storage within the tab: edits carry on in memory (and
  are lost when the tab closes) instead of one edit replacing another. If another signed-out tab
  saves while this tab's edits are only in memory, this tab takes that copy and re-applies its own
  unsaved changes by id (when nothing was stored as this tab started, each of its places is added
  unless that id or the very same entry is already there), so neither tab's places are lost.
- Importing signed-out places adds exactly what the offer showed (ids and content); a place saved in
  another tab after the offer stays in the signed-out copy and is offered again.
- Held edits from several expired sessions are combined per entry: entries from a session that had no
  server copy yet may only add (never replacing the account's entry with that id, nor duplicating one
  at the same spot), whatever the other sessions' edits were.
- **Rollout limitation (until `after-mobile` is applied):** today's phone apps save the whole copy
  unconditionally, and the versions-only migration refuses nothing. So until the after-mobile
  enforcement is live, a phone save made from an older copy can overwrite what the web saved (a
  place added on the web can disappear, one removed can come back). The client can't tell such a
  save from an intentional edit on the phone, so this is handled by release order, not by the web:
  the web build ships together with the new iOS and Android builds (which follow the version
  contract), and `supabase/after-mobile/20261205150000_sync_snapshots_newest_wins.sql` is applied as
  soon as those builds are live. Keep that window short.
- **Don't re-run Tower 0027 after `after-mobile`.** The after-mobile migration drops Tower's
  `sync_snapshots_touch` clamp (it ran after newest-wins and moved accepted times). Tower 0027 is
  rerunnable and recreates that trigger; if it is ever re-run, apply the after-mobile migration again
  right after it. The web copes with the clamp (one conflict per write, then clean), but phones
  would see needless conflicts.
- Old data: places this browser kept in the old shared key (`kova.snapshot.v1`) from before this
  release are quarantined at the first load: never shown or imported, only offered for removal, and
  dropped once a signed-in account's server copy holds all of them.
- Entries restored from held edits that had no server copy stay add-only while unsent (`addOnly` in
  the record), so a conflict rebase still never replaces the account's entry with that id or
  duplicates a place at the same spot. Editing such an entry makes it an ordinary edit.
- **Browsers without Web Locks** (older than Safari 15.4, Chrome 69, Firefox 96) never store a signed-in
  account's places in localStorage: they live only in that tab's memory. There are no held edits and no
  cross-tab offer; edits not yet sent when the tab closes are lost, and the app says so once when the
  account loads. This replaces any cross-tab fallback: without a shared lock, the shared copy is not kept.
- Signing out removes it. If the session **expires** on its own with edits unsent, only those edits (the
  places added, changed or removed, not the rest of the account's places) are kept, under
  `kova.held.v3.user.<id>`, for **48 hours** (each expired session's edits are a batch with its own
  48 hours; a later one doesn't extend an earlier one), and offered once (in one tab) when the same account signs in
  again. The offer is a read-only snapshot, built from one read under the account lock (released before
  the user is asked): adding or discarding re-checks, under one account lock and at the time that lock is
  taken, that the held edits are unchanged and unexpired, then applies and clears them. If adding fails
  because storage is full, nothing changes and the edits stay held (offered again next time); expired batches are pruned
  only by the next hold, under the same lock. Nothing is kept after a sign-out the user asked for or a session revoked by "sign out everywhere".
  The privacy policy (kova-privacy) should say so.
- Photo URLs carry a photo ticket that changes every 4 hours (6 times a day), so the browser's HTTP cache
  holds a photo for at most that window.
