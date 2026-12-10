# Changelog

## Unreleased

- **Hourly check-in (Tower usage chart, Phase 2):** the app now checks in when it opens and each time its tab comes back into view, at most once per UTC hour, shared by every tab. Before, it checked in once per page load.
  - It calls `report_client_hour` with the same fields as before plus the browser's UTC offset in minutes. The offset lets Tower chart local time; the time zone name and location are not sent.
  - Until Tower's migration 0028 is applied, the first answer is "function not found" (404 PGRST202), and the page falls back to `report_client` for the rest of the visit.
  - The hour is remembered only after Tower accepts the check-in, so a failed one is retried on the next return. Automated browsers still never check in.
  - A page that opens hidden (a background tab, a prerender) checks in only once it is shown. The schedule lives in `src/hooks/remoteRefresh.ts`, tested without a browser.
- **CI runs on Node 24**, as local development does. Node 22 has no `navigator.locks`, so the account-sync tests coming with #43 would fall back to memory-only storage there and leak into each other (#44).
- **Repo:** generated coverage reports and TypeScript build info are no longer tracked (both are ignored). The U.S. coverage baseline table and the audit's state fixture move to `docs/coverage/`; the November 11 JSON snapshots are removed and remain in Git history (linked from that README).
- **Security hardening (`sec/hardening`).**
  - **One rule for "the same place", shared with iOS Build 85** (`src/lib/placeIdentity.ts`). Web and iPhone sync one snapshot, so they now agree on when two saved places are one. Before this, the web treated anything within about 1 m as the same place whatever its name, so a sync, import or recent could drop a bank saved at a dentist's spot.
    - **Strict rule for anything that merges or drops data** (sync merges, the guest import, recents): the same id, or the same kind, title, subtitle and full address within 100 m. With no position on either side, names decide; with one only, never. An empty subtitle never equals a filled one. Copies merge only as whole groups in which every pair matches (union-find, then a pairwise check, split by id otherwise), so the input order never changes the result and a chain of copies 90 m apart keeps all three. The earliest copy is kept, with an empty name, emoji or colour filled from the others. A Home or Work moves over only if no other favorite holds it, and two different roles keep two entries.
    - **Star only:** the same title within 10 m whatever the subtitles, or within 100 m with equal subtitles (30 m when one is empty), nearest first. Another name only for an iOS-saved address within 10 m whose full addresses agree. Unsaving removes only the matched favorite.
    - **A reopened favorite lights its star.** Favorites reopen under their saved title (the custom name still shows), and iOS-saved addresses keep `isAddress` and `address`.
    - **Parity with iOS Build 85 round 13** (`integration/build-85` at `498fb361`):
      - **A favorite's map pin opens the favorite itself.** The pin opened the place under its custom name and without `isAddress` or `address`, so its star stayed dark and tapping it saved a duplicate. It now opens `reopenedPlace(f)` (saved title, address kind and full address), so the star is lit and unsaves that favorite.
      - **A guest import's skipped copies give their details and leave the guest list only when nothing is lost.** A guest copy skipped by id or by the strict rule now gives the account's copy any custom name, emoji or colour it lacks (`fillingDetails`; the account's own values win). After the import, only what the account really holds comes off the guest list (`kept`, iOS `SyncCoordinator.kept`): the exact place with the same details, or the same place by the strict rule when each detail the guest copy has is empty or equal to the account's. A guest "Mom's coffee" where the account says "Work coffee" stays, as does an address skipped as renamed at one spot. A guest recent comes off only when the account holds it exactly or holds a recent in its group by the recents merge's own grouping, so the far end of a 90 m chain that was pushed off the list stays. Before, every imported entry left the guest copy.
      - **One Home and one Work after a sync.** When two devices each made a different favorite Home, the merge kept both; after the collapse, the earliest favorite keeps each role and the others lose it (`oneFavoritePerRole`, iOS `SyncSnapshot.oneFavoritePerRole`). Every favorite stays.
      - **Distances on the WGS84 ellipsoid** (Vincenty), as iOS's `CLLocation.distance(from:)` measures them. The sphere was off by up to 0.5 %, enough for the two apps to disagree at the 100 m and 10 m limits. Agrees with CLLocation to about 7 mm at worst as measured (the 16 reference cases in `placeIdentity.test.ts` are within 1 mm).
      - **Titles, subtitles and addresses compare in Unicode NFC**, as Swift compares strings: an "é" typed as one character or as "e" plus an accent is one place.
      - **Mapbox addresses are saved as addresses.** A search result or map tap whose `feature_type` is `address` now carries `isAddress` and its full address, as iOS saves a building.
      - **Recents stay capped at 30 on the web** (iOS keeps 10). A merged snapshot written by the web can hold up to 30 recents; iOS trims to its newest ten on its next merge.
      - A seeded parity run (12,000 random cases, the web TypeScript against the iOS Swift at `498fb361`) found no differences in the collapse, guest merge, `kept`, recents and star.
    - **Review round (Opus 8.6 on `3fcd227`):**
      - **The star asks before unsaving Home, Work or a custom name** (iOS `unsavingNeedsConfirmation` / `toggleUnlessConfirming`). Tapping the star on such a favorite opens a confirmation in the app's message card (`ConfirmDialog`): "It's your Home. Removing it also clears your Home." or "The name you gave it is removed with it." Remove drops exactly that favorite by id. A plain favorite still unsaves at once.
      - **Addresses the web saved before `isAddress` existed light their star again.** A favorite with no `isAddress` is of unknown kind for the star only, and matches a result of either kind under the same title (never another name). The strict rule still reads it as not an address, as iOS does. When such a favorite is edited from the address result it was saved from (the same title and subtitle within 10 m; see the Opus 8.8 round below), the favorite gets `isAddress` and the full address (`backfillingAddress`), so the next sync's strict collapse, here and on iOS, merges it with any duplicate saved as an address meanwhile.
      - **A partial guest import no longer brings the banner straight back.** After an import, "Added. N kept on this device." says what stayed, and those exact entries aren't offered again this session (a place saved since, or a kept one that changes, is). Discard is no longer the only way out: when the account holds a kept guest favorite under another name, emoji or colour, one question asks about all of them, as iOS round 14's does ("1 favorite is already in your account under another name.", `conflicting`). **Keep account version** takes those guest copies off. **Use this browser's version** gives the account's first copy of each place the guest copy's name, emoji and colour (`takingGuestDetails`, iOS `FavoritesStore.takingDetails`; roles stay), then takes off the guest copies the account now holds (`kept`) once stored, or without Web Locks once the server holds them. **Not now** leaves both.
      - **Two copies of one place holding different roles each open their own.** A place opened from a favorite (its pin, Saved or the search card) carries that favorite's id, and the star and edits act on that id while it exists, then fall back to the star's rule.
      - `types.ts`: `isAddress` is written by the web for Mapbox addresses; the comment said it never was.
      - **A default tint is no colour of its own** (iOS round 14, `integration/build-85` at `c8981061`). iOS's edit sheet used to save a favorite's default tint, a system colour that is one hex in light mode and another in dark, so two copies of one untouched favorite conflicted over a colour nobody picked. `customColorHex` treats a stored colour that is only its title's default in either appearance as none (`categoryTint.ts`, a port of `PlaceCategoryIcon`'s title rules with UIKit's own light and dark hexes, measured on the current SDK), in `holdsDetails`, `fillingDetails` and "Use this browser's version". The prompt's wording follows iOS; its second button says "this browser" where iOS says "This Phone's".
    - **Review round (Opus 8.8 on `526ac07`):**
      - **Viewing an address result no longer turns a business favorite into an address.** Neither app writes `isAddress` for a business, so "unknown kind" covers every iPhone business, not only old web addresses. The backfill wrote `isAddress` and the address onto any favorite with the same title within 10 m whenever an address result was on screen, and that synced: an iPhone Work favorite "30 Rockefeller Plaza" ("Office building · Midtown") became an address because Mapbox's address result 6 m away was shown, its star went dark for the business on web and iPhone, and starring the business saved a duplicate. `backfillingAddress` now needs the same subtitle too (an old web address was saved from Mapbox's own result, so its subtitle is Mapbox's `place_formatted`), and it runs only when the person edits that favorite's name, emoji, colour or role from the address result's card, never on a passive view. A business named after its street line keeps its kind.
      - **Increase Contrast defaults are no colour either.** Each tint now knows four hexes, light and dark with normal and high contrast (UIKit's values on the iOS 27.2 SDK; Home and the pin don't change), as iOS's `defaultColorHexes` will, so a default saved on an iPhone with Increase Contrast (`#956D51` on "Joe's Coffee") counts as no colour in `customColorHex`, `holdsDetails`, `fillingDetails`, `kept`, the conflict question and "Use this browser's version".
      - **Escape on a confirmation no longer also closes the place card.** `ConfirmDialog` listens in the capture phase and stops Escape there, and App's own Escape skips while a confirmation is open.
      - **Whitespace trims as Swift trims** (`swiftTrim` in `format.ts`). JS `.trim()` strips U+FEFF and keeps U+0085, Swift's `.whitespacesAndNewlines` the opposite. The default-tint title rules and the unsave confirmation's "has a custom name" check now trim as iOS does.
    - **Parity with iOS Build 85 round 15** (`integration/build-85` at `0cbad91f`):
      - **A favorite is drawn the same everywhere, and the editor saves the colour picked.** Saved, the search card's favorites, the map pins and the editor now share iOS's look (`defaultSymbol`, `defaultTint`, `tint` in `categoryTint.ts`): a colour of the favorite's own (read as iOS `Color(hex:)` reads it), else blue for Home and Work, else the default tint and glyph for the name it is shown under (`displayTitle`). Before, the web drew every favorite without a colour in its brand teal with a star, so an iPhone coffee shop showed brown there and teal here, and the editor opened on teal. The tint follows light or dark mode and increased contrast through CSS variables, as a system colour does on iOS. The editor opens on a preview of that look; a swatch picked is saved exactly (`savedColorHex`), even a title's default, and any other edit leaves the stored colour as it is. Only the merge checks (`customColorHex` in `holdsDetails` and `fillingDetails`) treat a title's default as no colour. Three glyphs join the icon font subset (`fitness_center`, `movie`, `school`).
      - **A guest address renamed at one spot is asked about once, then ends.** An address the import skipped because the account holds it at the same spot under another name (`isSameAddressSpot`) stayed on this browser and was offered again every session. It now joins the conflict question (`conflicting`, worded "under another name" when the shown names differ). **Keep account version** takes it off. **Use this browser's version** gives the account's copy the guest copy's details and shown name (`takingDetailsAtSameSpot`, when no copy matches by the strict rule), after which `kept` takes it off (`holdsAtSameSpot`: same spot, same shown name, every detail held). The strict identity rule used by sync collapse, recents and imports doesn't change.
      - **A sync already running can't answer for a guest removal.** Without Web Locks, an import or "Use this browser's version" waits for the server to hold the change. Each sync pass now counts its reads of the record (`listReadCount`, iOS `listReads`), and the waiting removal notes the count once the change is stored. Only a pass that read the record afterwards answers (`passAnswers`), and an account change or sign-out clears the removal, as iOS clears it with the device copy. The web's own pass was already queued behind any running one, so this guards the rule rather than fixing a seen failure.
      - The tint table was checked against iOS's resolved hexes (light, light HC, dark, dark HC for all ten tints; one value each for Home and the pin): no differences.
      - Tests port `testTheEditSheetSavesThePickedColourExactly`, `testAFavoriteIsDrawnAndEditedInOneTint`, `testARenamedAddressAtTheSameSpotIsImportedOnce`, `testARenamedAddressAtOneSpotEndsWithEitherChoice`, `testUsingThePhonesVersionDuringASyncIsNotUndoneByThatSync` and the extended `testADefaultTintIsNoColourOfItsOwn`.
    - **Parity with iOS Build 85 round 16** (`integration/build-85` at `67d132f2`):
      - **"Use this browser's version" can no longer rename a neighbouring favorite.** A guest address with no full address agreed with every account address within 10 m, and the choice renamed the first one, so "102 Main St" seven metres from "100 Main St" could become "100 Main Street". One resolver now picks the account address for the import's skip, `kept`, `conflicting` and the choice (`sameSpotMatch` / `sameSpotMatchIndex` in `placeIdentity.ts`): of the addresses at the spot, the one with the guest copy's full address, then the one shown under its name, then the only one. Anything else is ambiguous, and the guest copy is added as its own favorite, as the strict rule does: nothing is renamed or offered, and it comes off the guest list.
      - **The prompt names the favorites it concerns** (`accountCopy`, `GuestConflict.accountNames`): "“100 Main Street” is already in your account as “100 Main St”.", "“Gym” is already in your account with another pin.", or with several, "2 favorites are already in your account under another name: “A” as “X”, “B”."
      - **A colour taken at one spot counts as held even when it is the account copy's own default tint** ("10 Parkway Dr" green, "10 Pkwy Dr" pink). The prompt used to come back and the choice changed nothing. Only `holdsAtSameSpot` compares the stored colour; `customColorHex` and the strict paths don't change.
      - **A guest address skipped at one spot gives the account's copy the full address it lacks** (`fillingAddress`). The choice fills it too, and the copy counts as held only once its full address is there. A second guest copy whose full address disagrees with the filled one is added as its own favorite.
      - **Two guest copies at one spot under two names no longer take turns.** The first renames the account's address; each later one is added as its own favorite (a new id if its id is taken, without a role the list already holds), so both come off the guest list.
      - `defaultColorHexes` is cached per title (cleared at 512 titles); it now returns a shared `ReadonlySet`.
      - Tests port `testAnAmbiguousGuestAddressRenamesNoNeighbour`, `testAColourTakenAtOneSpotIsHeldWhateverTheAccountsDefault`, `testASkippedGuestAddressGivesItsFullAddress`, `testTwoGuestNamesAtOneSpotBothEndWithTheChoice`, `testAnAmbiguousGuestAddressRenamesNoNeighbourThroughASync` (through `syncAccount` with a fake server) and the account names and messages in the existing conflict tests.
    - **Parity with iOS Build 85 round 17** (`integration/build-85` at `4c5dd468`):
      - **A plain guest import no longer gives an account favorite a neighbour's full address.** The account's "100 Main St" with no full address and a guest "102 Main St, Springfield, IL 62701" seven metres away were one candidate at one spot, so the import skipped the guest copy and wrote "102 Main St, Springfield…" into "100 Main St" before any question; "Keep account version" and "Not now" kept it and it synced. The import now fills a full address only into an account copy shown under the same name (`mergingFavorites`). Under another name it waits for the choice: "Use this browser's version" fills it with the name, the other two leave the account's copy as it was. `fillingAddress` fills only an unknown (null or absent) full address; an empty one already disagrees at the spot.
      - **The account address a guest copy was skipped for is recorded at the import** (`mergingFavoritesRecordingSpots`, `mergeImportRecordingSpots`, `SpotMatches`). `kept`, `conflicting`, the prompt's names and "Use this browser's version" resolve that copy to the recorded favorite (`sameSpotMatchRecorded`), not one picked again from a list the import added to: a guest "100 Main Street" and a guest Home ("Mom's door") three metres away no longer make each other ambiguous after the import. A recorded favorite that is gone or has moved matches nothing. The matches live only in the import call and in the question (`GuestConflict.spots`, which drops the unused `renamed`), so they are cleared with it on an account change or sign-out; an import that finishes after the account changed asks nothing.
      - **A shared custom name is not the same street** (iOS round 17 follow-up, `8223f07d`, Opus 9.1 L-1). The import fills a full address only when the account copy has the same shown name *and* the same underlying title; an account "100 Main St" and a guest "102 Main St" both named "Mom's" no longer pass on the neighbour's full address before the choice.
      - **The conflict prompt names at most three favorites, then "and N more"** (`CONFLICT_NAMES_SHOWN`, iOS `ProfileSheet.conflictNamesShown`).
      - Tests port `testAPlainImportGivesNoNeighbourItsFullAddress`, `testTheImportsSpotMatchSurvivesWhatTheImportAdds`, `testTheConflictPromptNamesAtMostThree` and `testANeighboursFullAddressWaitsForTheChoiceThroughASync`.
    - **Review round (Opus 8.9 on `b81da62`):**
      - **Names, emoji and addresses compare by canonical equivalence everywhere, as Swift's `==` does** (`sameText`: both in NFC). `identityOf` already normalised, but the same-spot resolver (full address, shown name), `holdsAtSameSpot`, `holdsDetails`, `isExactlyWithSameDetails`, the prompt's wording and "Use this browser's version" compared raw strings. A guest "Café" typed as "e" plus an accent against the account's "é" was a conflict where iOS saw none, or picked no account address at all and added a duplicate where iOS skipped it.
      - **U+200B ZERO WIDTH SPACE trims as whitespace** (`swiftTrim`), as Foundation's `.whitespacesAndNewlines` holds it: "\u200BHome" gets the Home glyph and tint, and a custom name of only U+200B needs no confirmation to unsave.
      - **A business the web saves is written `isAddress: false`** (`favoriteFrom`). The web saves a search result's subtitle as Mapbox's full address for businesses and addresses alike, so a POI named after its street line ("432 Park Avenue") was of unknown kind with the address's own subtitle, and an edit from the address card 10 m away turned it into the address (`backfillingAddress` needs the kind to be missing). iOS reads `false` exactly as it reads none: the strict rule, the star and the sync collapse all ask `isAddress == true`, and its only `isAddress == nil` check (`SyncBackend.keepingAddress`) restores an older build's dropped fields for a favorite the device holds as an address, which a web business never is. On the web a `false` favorite no longer lights an address result's star under the same title, as on iOS.
    - **Review round (Opus 9.2 on `e4628a3`, passed):**
      - **The guest import and the conflict choice act only on the account they read.** Both name the account (`ownerRef`) to `commit`, which drops the change if this render's account differs: in the moment after another tab's sign-in moved `ownerRef` but before React re-rendered, the import landed in the old account's copy while `kept` and the question read the new one's.
      - `favoriteFrom`'s comment now says exactly how iOS reads `isAddress: false` (its one `== nil` check skips it, harmlessly, since a web save is always a new id).
  - **Docs:** `docs/SUPABASE.md` warns that re-running Tower 0027 after the after-mobile migration brings back the `sync_snapshots_touch` clamp, and to re-apply after-mobile if it happens.
  - **Only a clock refusal is a clock error.** A 23514 is treated as a fast device clock only when it carries `server_time=`. Any other 23514 (Tower's snapshot size cap) is an ordinary sync error, not a "check your clock" message with a pointless retry. Matches iOS and Android.
  - **After-mobile sync migration drops Tower's `sync_snapshots_touch` clamp.** It ran after the newest-wins check and moved accepted timestamps, so a write could commit with a different time than the client validated and come back as a conflict. Matches the iOS schema.
  - **Google proxy for every app.** The `google` edge function now serves the iOS and Android apps too: Places autocomplete, text and nearby search, Details, photo media, Routes, and Gemini (signed-in only). Each request is rebuilt from an allowlist of fields with pinned field masks, so the apps can ship without Google or Gemini keys. The contract is `supabase/functions/google/README.md`.
  - **Proxy budgets** enforce signed-in user, anonymous install, network and global limits. Anonymous traffic stops at its share of the daily cap. Gemini reserves the model's full input cost and bounded generation cost before calling Google. Cached sessions use a separate quota from new Auth lookups.
  - **MTA Bus Time** now has a proxy route for iPhone builds that use the server-held key. Arrival responses are trimmed and cached for 30 seconds. Places search accepts masks that omit the place ID. Gemini returns 503 for upstream 404s so mobile clients can fall back.
  - **Proxy errors are generic.** Google's error bodies (which can name the project or key restrictions) are never passed on; a Google 429 is a 503 with `Retry-After`, and Auth being busy is a 503, not "invalid session". Android language tags with extensions (`en-US-u-mu-celsius`) are trimmed instead of refused.
  - **Signed-in web photos** carry a daily photo ticket, so they spend from the user's budget rather than the anonymous share. A photo keeps the URL it was first shown with, so a ticket that arrives later doesn't load (and bill) it twice; switching or signing out drops the previous account's photo URLs. The ticket renews every UTC midnight while the page stays open, and retries carry the current one.
  - **Web sign-in uses PKCE.** Saved places, recents and map position stay with their account. Legacy shared places are quarantined. Signing out ends the browser session and clears its account data, with a prompt before discarding unsynced edits. Signed-in navigation stays in tab memory and signed-in links are generated only when shared.
  - **First sync** waits for the account's server snapshot before sending local edits. The merged pending copy survives failed writes, and delayed pushes read the current pending copy.
  - **Content-Security-Policy** in `index.html`: scripts from this origin only (no inline scripts), fixed connect targets (Kova's own Supabase project only), images from named hosts only (Google's photo host, NYC DOT webcams, Kova and Mapbox), no frames or plugins. The page refuses to run inside another site's frame, in both `boot.js` and the app itself. Remote links must be https.
  - **Offline start** keeps icons and fonts: the service worker caches `/boot.js`.
  - Traffic reports keep only whether a report is yours, never other drivers' ids. `client_errors` has length caps, a fixed app list, and reports only as yourself.
  - **Review round 3 (Sol, 7/10 on `46936c3`):**
    - **A skipped sync write is never taken as synced.** Each push is a conditional write against the server copy this browser last reconciled (`updated_at` must still match; the first one only creates the row) and must echo back the row it wrote. A write the database skipped (another device wrote first, or the newest-wins trigger refused it) keeps the pending change, fetches the server copy again and applies only this browser's edits on top of it (three-way, against the last reconciled copy), so neither device's places are lost. Each change moves the snapshot time forward even with a clock behind the stored copy. The reconciled copy is kept per account and removed at sign-out.
    - **Queued pushes check sync is still on** when they start, including the ones sign-out sends.
    - **Spend carried over at rollout counts the old function's last calls.** `google_carry_legacy_spend()` adds only what the old version spent since its last run, so it can be run again after the deploy (Rollout step 3) without counting anything twice.
    - **No new Auth lookups until the caller-IP header is pinned** in production (503), so forged forwarding headers can't multiply the per-network lookup quota. The anonymous IP probe still works.
    - **MTA Bus Time no longer depends on the Google key or `GOOGLE_DISABLED`.**
    - **The signed-out map position has its own key** (`kova.camera.v2.guest`); the old shared `kova.camera.v1`, which could hold a previous account's location, is deleted unread.
    - **Photo tickets retry** after a failed fetch (5 s, 15 s, 1 min, then every 5 min, and on reconnect), and a lazy photo picks up the current ticket when it first comes on screen. A photo already loading keeps its URL.
    - **The service worker never stores the sign-in redirect** (`?code=`), and stores pages without the URL they were fetched from. Cache version `kova-v3` drops copies stored before.
  - **Review round 4 (Opus, 7/10 on `5b3b741`):**
    - **Two tabs of one account no longer undo each other's changes.** A tab reloads the account's places when another tab changes them, so its next change starts from the current copy. The server copy a pending change was made against is stored with that change (and kept while more edits from any tab add to it), instead of one shared base that a stale tab could rebase onto. Pushes from all tabs of an account take turns (`navigator.locks`).
    - **A sign-out the user didn't ask for** (session expired, signed out everywhere) no longer drops an unsent change: it is kept aside for 30 days and offered when the same account signs in again. A sign-out the user asked for (in any tab) still sends it first or asks before dropping it. Nothing of the account is shown while signed out.
    - **Gemini reserves from the request's size,** not the model's full 1M-token context: the request's bytes plus 4,096 framing tokens, and the output ceiling. A short prompt holds about $0.15 instead of $2.76, so a few overlapping calls can't fill the day's budget. A shared budget that is full while Gemini calls are in flight answers `Retry-After: 60`, not midnight.
    - **`sync_snapshots` refuses instead of skipping:** a stale write fails with SQLSTATE 40001 and a time more than 5 minutes ahead of the database clock with 23514 (rows already in the future are brought back to now). The web treats 40001 as a conflict (fetch, merge, push again). iOS and Android keep working; a stale upsert now fails instead of landing, and they should handle 40001 the same way.
    - **Photo tickets last 4 hours** (one per UTC window, plus 15 minutes), not a day.
    - **Photo retries:** a photo that needed the no-CORS fallback gets one timed retry instead of two, and the comment now says which failed loads are billed.
    - **MTA Bus Time has a daily allowance per network** (`GOOGLE_BUS_IP_DAILY`, 2,000).
    - **Website links on the place panel** are shown only for valid http(s) addresses (a malformed one no longer breaks the panel, and `javascript:` or `data:` links are never shown).
    - **Docs:** the legacy spend carry is coarse (only the global and per-network totals carry over), and `ALLOWED_ORIGINS` stops other websites' pages, not scripts or apps.
    - **CI:** the deploy workflow runs the SQL checks before building, so a deploy waits for them.
  - **Review round 5 (Sol 7.0, Opus 8.5 on `1909f12`):**
    - **Old and new proxy versions spend from one ledger.** The bucket functions keep the global and per-network spend in the rows the previous function reserves against (`day:` / `ipday:`), locked in the same order, so during a deploy both versions count toward one total and neither reopens spent budget. The one-time copy (`google_carry_legacy_spend`) is gone, and there is no post-deploy step. SQL tests run old and new callers at once (no deadlock, never over budget).
    - **Two tabs can't overwrite or resurrect each other's places.** An account's copy is one record holding the copy shown, the server copy it was reconciled with, and whether edits are unsent; every tab edits it inside a cross-tab lock, from the stored record rather than its own state. A push acknowledges only the edits it carried: an edit made while it was in flight stays unsent, now against what landed, and goes next. Earlier builds' keys are read into the record once and removed.
    - **Writes are conditional on a database-issued `version`** (+1 per change), not on the client's clock. An equal-time write with different data is refused (40001); the same write again is a no-op. A clock more than 5 minutes fast (23514) is corrected from the database time in the error and retried once; after that the account button says to check the device clock.
    - **Without a known server copy, unsent places only add to the account** (never overwrite or remove).
    - **A session that expires keeps only the unsent edits** (not the account's places) for 48 hours, offered once, in one tab, after the next sign-in's first sync, and added to whatever is unsent then before the held copy is dropped; Cancel then asks before discarding. Nothing is kept after a sign-out the user asked for (the marker names that session, not the account) or a session revoked by "sign out everywhere".
    - **Rollout:** the newest-wins migration waits for iOS and Android builds that handle 40001, 23514 and the stamping rule (`docs/google-cost.md`).
    - **Gemini reserves conservatively before the call and settles after:** the input bound is the request's bytes × 1.25 (tools and schemas) + 4,096 framing tokens, plus the output ceiling, + 10% for billable tokens a reply doesn't itemise. Unused spend comes back; usage reported above the reservation is charged to every bucket the call held, the global cap included.
    - **Retry-After is a minute only when it would help:** a shared budget answers 60 s only if this instance's in-flight Gemini reservations, given back, leave room for the refused call; otherwise it says when the budget resets.
    - **Photo tickets carry `secondsLeft`,** and the web schedules the renewal from it on its own monotonic clock, so a wrong device date doesn't delay or hurry it.
    - **MTA Bus Time has a global upstream allowance** (`GOOGLE_BUS_UPSTREAM_DAILY`, 20,000 calls a day; only cache misses count); over it the route answers 503 until midnight UTC.
    - **`client_errors` ingestion is capped in the database:** 120 reports a minute and 20,000 a day for everyone, 20 a minute per signed-in user; extra reports are dropped silently.
    - **Deploys run only from `main`.** The production channel and the deploy job both require `refs/heads/main`; Pages and OIDC write permissions belong to the deploy job only.
  - **Review round 6 (Sol 7.5, Opus 7.5 on `5959b81`):**
    - **Nothing recreates an account's places after sign-out.** Every write to the record names the session it was made in and is checked, inside the account's lock, against the session stored for this browser; a push answered after sign-out, or an edit queued for an ended session, writes nothing. Ending an account (hold, then remove) takes the same lock.
    - **The sync migration is split.** `20261205140000_sync_snapshots_version.sql` only adds the database-issued `version` (nothing refused) and goes in before the web build; refusing stale and future writes moved to `supabase/after-mobile/20261205150000_sync_snapshots_newest_wins.sql`, outside `supabase/migrations` so `db push` can't apply it before iOS and Android ship the contract.
    - **A session refused when the page opens** (expired or revoked while the browser was closed) is tied to the stored session's account, so that account's copy leaves the device too (its unsent edits held only if it merely expired). An Auth reply that says only "Refresh Token Not Found" counts as revoked.
    - **Held edits from the previous build are kept:** moved to the new format with their original time (and dropped once 48 hours old), the old key removed only after the new one is stored; a second expired session adds to edits already held.
    - **Without `navigator.locks`,** the held-edits offer is claimed through localStorage (2-minute lapse), so it still shows in one tab only.
    - **Retry-After 60 needs every bucket** the call uses to have room once in-flight reservations are given back, not just the one that refused.
    - **Identical Bus Time misses share one reservation:** the shared promise (reservation and call) is published before anything is awaited.
    - **A Gemini answer is returned even if settling its reservation fails** (logged as `GOOGLE_SPEND_ALERT`).
    - **The photo ticket is re-checked when the page is shown again,** so a tab that slept through its renewal catches up.
  - **Review round 7 (Sol 8.2 on `31cfc6f`):**
    - **Every write to an account's record is session-checked, the migration from the previous build included:** reading never writes; the earlier keys become the record (and are removed) on its next checked write. The session is re-read right before each write; without Web Locks that makes cross-tab safety best effort, as documented.
    - **Each expired session's held edits keep their own 48 hours:** they are stored as batches, pruned one by one, so a later expiry no longer keeps older edits alive.
    - **The held-edits offer is answered against what was offered:** restoring or discarding re-reads the held edits under the account lock and does nothing if they changed meanwhile. Without Web Locks, the one-tab claim uses a fresh token per acquisition (written, then read back) and refuses re-entry in the same tab.
    - **Tests:** the no-Web-Locks paths now run without Node's own `navigator.locks`; a browser test covers the photo-ticket check when a tab is shown again.
  - **Review round 8 (Sol 8.0 on `7322e9e`):**
    - **No Web Locks, no stored account data:** a browser without `navigator.locks` (older than Safari 15.4, Chrome 69, Firefox 96) keeps a signed-in account's places only in that tab's memory. There are no held edits and no cross-tab offer, unsent edits are lost at tab close, and a one-line notice says so. The localStorage claim and the cross-tab fallback are removed. Documented in `docs/SUPABASE.md`.
    - **The held-edits offer is a read-only snapshot:** adding re-checks, under one account lock, both the revision and each batch's 48-hour expiry, then applies and clears. Discarding re-checks the same way. Reading never prunes or migrates; the next hold does, under the lock.
    - **A full storage is reported:** a record or held-edits write that fails throws `StorageFailed`, and the keys it replaces (an earlier build's copy or held change, the held edits being restored) stay until the new write succeeds. An edit that can't be stored shows a "storage is full" notice. An expiry whose hold can't be stored still forgets the account. Unit tests cover quota failures.
  - **Review round 9 (Sol 8.0 on `fb2fc17`):**
    - **Unsent edits are never dropped silently at expiry:** if storage is full, the account's copy (being removed anyway) is freed and only the unsent edits are written again; if that also fails, a notice says they were lost. Importing signed-out places waits for the account's copy to be stored before clearing the signed-out copy.
    - **Restore and discard read the time once they hold the account lock**, so an offer that expired while queued is refused (tested).
    - **The held-edits offer is built from one read under the account lock**, released before the user is asked.
    - **A restore that fails on a full storage says so** and leaves the edits held, offered again next time.
  - **Before the Opus review (Sol 8.5 on `2ba9d71`):** importing (or discarding) signed-out places removes only what was shown, under a lock shared with every signed-out write, so a place another signed-out tab saved while the account write was pending stays and is offered again. Regression test with the account write queued while another tab updates the signed-out copy.
  - **Review round 10 (Opus 8.5 on `8ebbe36`):**
    - **Imported signed-out places are not lost without Web Locks:** the account's copy is then only in memory, so the signed-out copy stays until a sync returns a clean server copy holding every imported place (E2E).
    - **Expired held edits are swept at startup:** every account's expired batches are dropped and empty held keys removed, under each account's lock (with Web Locks); without them, held keys left on disk are removed.
    - **Signed-out edits are read-modify-write of the stored copy** under the `kova-guest` lock, and signed-out tabs follow each other's changes, so one tab no longer writes back its whole older copy. Without Web Locks that lock covers one tab only (documented).
    - **Future-stamped rows:** the after-mobile migration's cleanup also moves `version` on, and a refused time whose base copy is itself in the future refetches and rebases on the corrected clock.
    - **Dedicated bucket secret:** caller buckets and photo tickets are keyed with `GOOGLE_BUCKET_SECRET` (at least 32 characters), not the service-role key; Google routes refuse without it.
    - **One photo-ticket request at a time:** renewals that fire together (timer, coming online, a tab shown again) share one request instead of asking twice.
    - **Upgrade note:** places this browser kept in the old shared key (`kova.snapshot.v1`) from before this release are quarantined: no longer shown while signed out or signed in, only offered for removal, and dropped once a signed-in account's server copy holds all of them.
  - **Review round 11 (Opus 8.7 on `76574af`):**
    - **Signed-out edits survive blocked or full storage:** the signed-out copy is kept in memory as well, used whenever storage can't be read or the last write didn't reach it, so saving a second place no longer wipes the first (unit test with throwing storage).
    - **Held-edit wording:** expired held edits are removed the next time Kova is opened on this browser (they are never offered after 48 hours); docs and comments now say so.
    - **New migration `20261205160000_google_row_helpers_revoke.sql`:** revokes execute on `google_row` and `google_row_rank` from public, anon and authenticated, like the other bucket functions (SQL check added). Added to the production migration list.
  - **Review round 12 (Sol 8.3 / Opus 9.0 on `84340b6`):**
    - **The held-edits sweep keeps fresh batches:** it reads the time only once it holds the account's lock, so a batch another tab held while it waited survives; a stamp up to 5 minutes ahead counts as fresh (tests for both).
    - **Dropped error reports no longer use up the shared quota:** new migration `20261205170000_client_errors_count_accepted.sql` gives back counters taken for a report that is then dropped, so only accepted reports count toward the per-minute and daily totals (SQL checks). A new migration rather than an edit, so it is correct whether or not `20261205130000` is already applied.
    - **Unpinned proxy writes no caller-chosen rows:** until `GOOGLE_IP_HEADER` is set, the per-network minute counters aren't written (billed calls are refused then anyway); the rollout probe still works (test).
    - **Two signed-out tabs with storage full:** a tab whose edits are only in memory takes another tab's newer stored copy and re-applies its own unsaved changes by id instead of overwriting it (two-tab test).
  - **Review round 13 (Sol 8.2 on `4621ab2`):**
    - **Importing adds exactly what was offered:** the import uses the offer's snapshot (ids and content), not the signed-out copy as it is now; a place saved in another tab since is left there and offered again (E2E).
    - **Held batches keep add-only per entry:** combining a no-base batch with ordinary ones no longer lets its entries overwrite the account's (same id) or duplicate one at the same spot; a later ordinary edit of such an entry applies normally (tests).
    - **Signed-out memory merge on an empty start:** a tab that began with nothing stored re-applies its places by id; only the same id or the very same entry is skipped, not a different place at the same spot (tests).
    - **Quota SQL test is deterministic:** the client_errors counters are summed across minute rows and checked per minute, so a run crossing a UTC minute can't flake.
  - **Review round 14 (Sol 8.4 on `64a7300`):**
    - **Restored add-only entries keep their protection through a conflict rebase:** the record carries their ids while unsent, so a 40001 rebase still skips an existing id or spot; an entry the user edits becomes an ordinary edit (tests).
    - **Quota SQL test:** the daily-cap fill and the report run in one transaction, so a run across UTC midnight can't flake.
  - **Review round 15 (Sol 8.1 on `dfca1c2`):**
    - **The recently-pushed journal (round 14) is removed:** the client can't tell an old phone's stale overwrite from an intentional edit on a phone, so re-applying pushed changes could re-delete a place renamed on a phone or bring back one removed there. The overwrite window is handled by release order instead: the web build ships with the new iOS and Android builds, and the after-mobile migration follows as soon as they are live; until then an old phone's save can overwrite a web save (documented rollout limitation). Records saved with a journal drop it on their next write.
    - **A write the database clamps (Tower's touch trigger, versions-only phase) ends clean:** the reply's other time is a conflict once, the refetch has the same content, and the record ends clean with nothing lost and no loop, including an edit made while that write was in flight (test).
    - Kept from round 14: restored add-only entries stay add-only through a conflict rebase; the midnight-safe daily-cap SQL check.
  - **Before deploying:** see `docs/google-cost.md` → Rollout (migrations first, then the function, then the web and app builds; rotate the old keys).

- **Lower Google cost.**
  - **Place panel:** looks places up with a free id-only search and then one Details call. Before, it used an Atmosphere Text Search.
  - **Lists:** ask for Pro fields only, so results rows no longer show stars or hours. The place panel still does.
  - **Photos:** load only when on screen, and the photo sorter uses only photos already shown.
- **Edge function limits:** a per-IP rate limit, a daily cap and a kill switch; see `docs/google-cost.md`.
- **CI:** e2e mocks Google; one live check runs after each deploy of main.
- **CI:** e2e fakes both check-in calls (`report_client*`), so no test check-in reaches production now that `report_client_hour` exists there. The version test also asserts that only the hourly call is made, with a UTC offset. A shared fixture fakes the check-in in every browser context as a backstop.
- **Error reports:** automated browsers that identify themselves (`navigator.webdriver`, as Playwright does) no longer send error reports, the same rule as the check-in, so neither CI's e2e runs nor the live check after each deploy can add rows to production's `client_errors`. In the mocked e2e suite, the shared fixture also fakes `client_errors` inserts in every browser context. Fixes #49.

## 1.0.11 — 2026-11-24

Syncs with iPhone build 77.

- **Cameras and tolls on a drive, like iPhone.** A driving route lists and marks speed, red-light and average-speed cameras, toll gantries and plazas, in route order with the distance to each, and draws traffic lights and stop signs on the route. The data is OpenStreetMap only, read from the public Overpass servers: where OSM has nothing, nothing is shown. Each stretch is kept for a week (up to two months when the servers are busy).
- NYC DOT traffic cameras beside the route, with their live picture. These are drawn on the map, never warned about.
- When the map-data servers are down the panel says the route could not be checked instead of showing nothing. A server that never answers is skipped after 15 s, and after two stretches in a row fail the rest of the route uses only what is cached.

## 1.0.10 — 2026-11-22

Syncs with iPhone (waypoint-ios PR #34).

- **Photo tabs on the place page, like iPhone.** A place's photos get All / Menu / Food & drink / Atmosphere tabs, and photos of the menu get their own Menu row above them. Google doesn't label photos, so the browser sorts them itself with a small image classifier (MobileNet v2, 16-bit, 3.9 MB, served with the app and kept by the service worker after the first download). Nothing is uploaded. Tabs only appear for categories that have photos; a photo the sorter isn't sure about stays under All. Sorting is skipped on a Save-Data connection. iPhone reads menus from the text in the photo; the web uses the classifier's own menu class, set high enough that a tray of food laid out in a grid isn't taken for a menu.
- Indoor: Penn Station, Grand Central and other relation-mapped stations and terminals get their name on the map, inside the largest outline. A courtyard that shares part of the outer wall is cut out instead of dropped. A cell's snapshot time must be a real date. A cell that comes back as something else (a Wi-Fi sign-in page) is skipped for a minute instead of until reload.

## 1.0.9 — 2026-11-22

Syncs with iPhone build 76.

- Indoor maps: stations and terminals mapped as multipolygons (Penn Station, Grand Central and others) draw their outlines. A member with a blank role now counts as outline (Penn Station), as on iPhone. Outlines are the outer boundary of the relation's ways, found edge by edge, so member order doesn't matter: stray ways, links between outlines and chords across a shape are left out (where they share points with the outline; lines crossing without one are invalid data and may still draw oddly, but never twice), outlines touching at one point stay separate, outlines sharing a wall draw as their joint outline (even when the wall has extra points in one copy), inner members (courtyards, atriums) are cut out as holes of the innermost outline holding them (a hole crossing its outline is left out), and shapes with no area are skipped. A point OpenStreetMap couldn't place no longer drops the whole cell. A station or terminal near a cell edge, which every neighbouring cell carries, is drawn and listed once, taken whole from one cell so two versions never mix: the one most recently confirmed against OpenStreetMap (site 1.1.1 cells record it). Something deleted from OpenStreetMap can still show from a neighbouring cell until that cell next refreshes (normally within 14 days). A cell that isn't a valid cell is remembered as empty instead of fetched on every move; a download cut off midway is tried again. Checked on live cells: JFK Terminal 5, Penn Station, Times Square and O'Hare Terminals 1 and 3 all draw. Unlike iPhone, which drops a relation chain whose ends don't meet, the web keeps any complete outline inside it. Needs waypoint-site 1.1.1, whose nightly build now asks OpenStreetMap for relation members; they came back as tags only. Airports with Mapbox plans (JFK and the other ten) keep drawing Mapbox's plan, as on iPhone.

## 1.0.8 — 2026-11-14

- Trees are read from `tiles.kovamaps.com` (Cloudflare R2) first, as on iPhone, now that the `kova-tiles` bucket allows GET from app.kovamaps.com and kovamaps.com. This costs no database time. The database stays the fallback for tiles without a file, and for local and CI builds, whose origins the bucket does not allow.

## 1.0.7 — 2026-11-14

- **Kova's own 3D trees, as on iPhone (builds 19–20).** Mapbox only stands a tree where OpenStreetMap maps one, so woods and leafy streets drew as flat green. The web now reads `tree_cover_tiles` and plants trees around the middle of the map from zoom 15. Single trees stand at their measured spots and heights (1 m canopy height map); elsewhere trees are scattered over satellite tree cover. Each tree is a trunk, a six-sided crown and a cap. The planting hash matches iPhone bit for bit (checked against Swift), so both apps grow the same trees. Florida and New York today; the rest of the US answers "no trees" once per session.
- Trees honour Tower's `features.map_trees` switch (now in `config_keys`) and are off on satellite.
- Tiles are read from `tiles.kovamaps.com` first, like iPhone, and from the database when the file host is unavailable. The file host doesn't allow browser requests yet (no CORS header), so the web reads the database for now (`TREE_FILES_ENABLED` in `src/lib/trees.ts` turns the files on once Cloudflare allows it).

## 1.0.6 — 2026-11-14

Catches the web up with iPhone builds 11–20 and the new database tables.

- **The iPhone's map.** Mapbox Standard with the iPhone's settings (CarPlayMapStyle): 3D buildings, landmarks and trees, gold motorways and trunks, day or night light from the system appearance without reloading. Satellite uses Standard Satellite. A 2D/3D button tilts the map and is remembered, like the iPhone Map View setting.
- Routes in Kova teal. Our layers (routes, traffic, indoor plans, transit, speed limits) sit in Standard's slots under the map's names; clicking a place uses Standard's place data. Classic-style tweaks still apply if a classic style is ever loaded.
- **Transit from our database.** A Transit layer draws rail lines, stations and street-level bus stops for Florida's 23 agencies from `transit_lines` and `transit_stops`, asked for in fixed squares as iPhone's TransitNetwork does. Honours Tower's `transit` switch.
- **Speed limits like iPhone.** Posted limits come from `speed_limits_in_box` (state and city records first, then the federal highway inventory for the whole US). Federal estimates are drawn dashed and lighter.
- **Fewer photo sizes.** Photos are requested at iPhone's three widths (400, 800, 1600), so the same photo is cached at fewer sizes.

## 1.0.5 — 2026-11-12

- Kova's own look instead of a Google Maps layout, matching the iPhone app's Brand palette: teal accent, coral selection, rounded-square tiles instead of pills and circles.
- The dark side rail is gone. Saved, Recents and six categories sit under the search box; the side panel floats as a card.
- Kite-shaped pins (teal for results, coral for the selected place), matching the iPhone position marker.
- New visitors open on New York City instead of a world view. An empty search offers starting ideas (JFK Terminal 4, coffee, EV charging).
- Posted limits and the version label moved into the Layers menu; the unpaved-road key shows only when zoomed in on larger screens. The Layers menu stays open while the pointer crosses into it.

## 1.0.4 — 2026-11-12

- Display and edit Home/Work favorites using the iOS role contract. Assigning a role moves it from its previous holder; Other clears it. Saved lists Home and Work first and preserves existing customizations.


## 1.0.3 — 2026-11-12

- Level with iOS builds 7-10: venues with no floor plan (theme parks, malls, stations, districts and airports Mapbox does not map) get a Browse list and their places named on the map, from the map's own tiles. Rides and shows get a "Rides & Attractions" category. 66 of the 68 Florida venues now list places (was 10).
- At storefront zoom every street names its shops, cafés and attractions.
- Honour Tower's place_labels and rural_detail switches.
- Check-ins send channel (production only from the deploy-on-main build; test from CI; dev locally) and config_keys, per Tower's contract.

## 1.0.2 — 2026-11-11

- Honor Tower web platform overrides and extended speed, traffic, transit and voice switches; default missing switches on, gate provider work and test override precedence.

- Release compatibility audit: support iOS Speed Trap reports, use text-only report popups, revoke deferred sync on sign-out/control changes, and omit query/fragment from error URLs.

- Restore Apple web sign-in alongside Google after the provider configuration was repaired. Show sign-in startup errors inline and keep the version visible.
- Improve minor-road contrast, named local-road labels, small-town labels, terrain/water contrast and explicitly mapped unpaved surfaces without new tile sources.
- Make thin place details and failed photos usable; do not label unknown opening status as closed. Abort stale/stalled place detail requests.
- Preserve focused search suggestions during map load/resize instead of reissuing proximity requests.

- Keep the posted-speed control above Layers so it cannot block airport Browse buttons.
- Retry the posted-speed layer once the map becomes idle if tile/style loading delayed its initial request; no extra pan is required.

- Read published Supabase speed-limit segments in an opt-in, bounded viewport layer.
- Refresh venue metadata on foreground, clear stale remote rows after an empty success, use session auth, and stop indoor requests when Tower disables the feature.
- Document the shared data contract and live read/OAuth checks; restore Apple OAuth after upstream provider setup.

- Start new map sessions at a U.S. overview and remember the last map area instead of resetting to Manhattan.
- Add a repeatable 50-state plus D.C. audit for search, driving, walking and nearby places, with explicit untested rural/transit/indoor status.

- Bound map tile caches and indoor cell history; use shorter map effects on modest hardware and respect reduced motion. Coalesce pointer hit tests to one per animation frame and avoid them during map movement.

- Fix a blank map caused by the deferred Mapbox stylesheet overriding the map container position.
- Make search suggestions work with touch and keyboard activation, cancel outdated requests, and explain suggestion failures.
- Add Mapbox airport floor plans, floor selection and a searchable venue directory using the iPhone app's indoor data approach.
- Begin the Kova web styling refresh with teal navigation, a visible wordmark and revised search controls; show the build and commit beside the version.


Kova platforms share major.minor (currently 1.0); each platform maintains its own patch and increasing build counter. Web releases are tagged `web-vX.Y.Z`; the build number is the GitHub Actions run and the commit is shown next to it (Account menu, Saved, Recents and the rail).

## 1.0.1 — 2026-11-09
Speed and quality pass.
- First load is much lighter: the icon font is cut from 1,085 KB to 18 KB, the map engine loads on its own after the page shell, and the code is split so browsers cache React, Supabase and Mapbox separately
- The search bar and map background paint straight from the HTML; fonts no longer block the first paint
- A service worker caches the app's files, fonts and map glyphs, so repeat visits start fast
- The Layers tile uses a bundled thumbnail instead of a Mapbox image request
- Tests now also run in Firefox, Safari, tablet and phone sizes (`npm run e2e:all`)
- Fix: browsers without WebGL showed a blank page. The app now stays usable and explains why the map is missing
- Added robots.txt; the Layers button's accessible name now matches its label

## 1.0.0 — 2026-11-09
First public release of Kova Maps for the web, aligned with iPhone 1.0.0.
- Kova Tower remote controls: update required, maintenance mode, announcement banner, update nudge, per-user messages, and the sync / traffic reports / indoor maps switches. Fails safe to normal behaviour on any error. Reports its version to Tower (`platform: web`).
- Visible version and build in the app
- Kova branding: logo mark, brand gradient, Kova pin, app icons and install manifest
- Fixes: blank map when the colour scheme changed during load; leftover `#` after sign-in; indoor label font

## 0.3.0 — 2026-11-09 (pre-release)
- Rebuilt around Google Maps' web layout: icon rail (Saved, Recents, Get app), floating search card, category chips, full-height side panel, collapse tab, Layers tile, zoom and locate controls, bottom sheet on phones
- Map moved to Mapbox GL JS (Streets, Dark, Satellite) with a live Traffic layer and clickable map POIs
- Search uses Mapbox Search Box suggestions; category chips and Enter show Google-ranked results with photos, ratings, price and open hours
- Place panel with photo gallery, Overview / Reviews / About tabs and Directions, Save, Nearby, Send to phone, Share
- Directions use Mapbox (live traffic): mode times, route options coloured by congestion, Leave now / Depart at / Arrive by, lane arrows and speed limits in mph
- Replaced the public demo services (Photon, OSRM, OpenFreeMap, Overpass) with Mapbox

## 0.2.0 — 2026-11-09 (pre-release)
- Place details from Google: photos, rating, price, hours, phone, website, reviews and a summary
- Transit directions: subway, bus and ferry legs drawn in their line colours with stop names, times and fare
- Discover shelves: Great Coffee, Dinner Tonight, Parks & Outdoors, Nightlife, Arts & Culture
- Speed limit signs and lane arrows on driving steps, from OpenStreetMap
- Indoor maps for published venues (airports, malls, stations) with a floor picker at street zoom
- Browser error reporting to the Kova Tower database
- The Google key lives in a Supabase Edge Function (`supabase/functions/google`), never in the browser
- Directions between any two places, with "My location" as an option for either end
- Multi-stop routes: add, reorder and remove stops; per-leg step lists
- Alternative routes on two-point trips, selectable in the panel or by clicking the grey line
- Edit a favorite's name, icon and colour; synced to the iPhone app
- Traffic reports: signed-in users see recent Accident / Hazard / Road Closed / Slow Traffic reports in view, can file one by clicking the map, remove their own, and flag others'
- Shareable URLs for a place or a route, browser back/forward, copy-link buttons, Escape to close

## 0.1.0 — 2026-11-09
First deploy of Kova Maps for the web at app.kovamaps.com: map, search, dropped pins, place card, drive / walk / bike directions with a step list, favorites and recents synced with the iPhone app through Supabase sign-in.
