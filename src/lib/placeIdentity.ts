import { isDefaultColor } from './categoryTint'
import { displayTitle, newUUID, type FavoritePlace, type RecentSearch } from './types'

// When two saved places are the same place: a port of iOS Waypoint/Models/FavoritePlace.swift
// (`PlaceIdentity`), SyncBackend.swift (`collapsingFavorites`), RecentSearchesStore.swift
// (`newestPerPlace`) and FavoritesStore.swift (`merging`, `favorite(matching:)`). Both apps read
// and write one snapshot, so they must agree on what is one place. Two rules, by what a mistake
// would cost:
//
// - Strict (`isSameNamedPlace`), for everything that drops or merges data: the sync collapse, the
//   recents merge and the guest import. The same kind, title, subtitle (an empty one never equals a
//   filled one) and full address, within 100 m with a position on both, or a position on neither.
//   The distance isn't transitive (three copies 90 m apart in a row: the ends are 180 m apart), so
//   a list is grouped whole (`places`), and only copies that all match one another are one place.
// - Loose (`starMatch`), for a place's star only, whose mistake is a lit star rather than a lost
//   entry. The nearest candidate wins.

export interface PlaceIdentity {
  title: string
  subtitle: string
  isAddress: boolean
  address: string | null
  latitude: number
  longitude: number
  /** A favorite saved with no `isAddress` at all (a web favorite from before it existed, or an iOS
   *  business: iOS never writes `false`, the web does since review round 17). The strict rule reads
   *  it as not an address, as iOS does; only a star (`starMatch`) lets it match an address under
   *  the same title. An explicit `false` is a known business, as on iOS. */
  kindUnknown?: boolean
}

export const SAME_ADDRESS_WITHIN = 100
/** A star's reach when either subtitle is empty (a map tap's): the POI's own position and its
 *  jitter, short of the next branch down the street. */
export const EMPTY_SUBTITLE_WITHIN = 30
/** Closer than this, two saved places are one spot whatever they're called. */
export const SAME_SPOT_WITHIN = 10

interface Placed {
  title?: string | null
  subtitle?: string | null
  latitude: number
  longitude: number
  isAddress?: boolean | null
  address?: string | null
}

/** Two saves of exactly this place (coordinates round-tripped through JSON and the server). */
export const EXACTLY_WITHIN = 1

/** A favorite, recent or shown place as a saved place. A recent keeps no address. Text is compared
 *  in Unicode NFC, as Swift's `==` compares strings by canonical equivalence: an "é" typed as one
 *  character on one device and as "e" plus an accent on another is one title. */
export function identityOf(p: Placed): PlaceIdentity {
  const isAddress = p.isAddress === true
  return {
    title: (p.title ?? '').normalize('NFC'), subtitle: (p.subtitle ?? '').normalize('NFC'), isAddress,
    address: typeof p.address === 'string' ? p.address.normalize('NFC') : null,
    latitude: p.latitude, longitude: p.longitude,
    ...(p.isAddress === undefined || p.isAddress === null ? { kindUnknown: true } : {}),
  }
}

/** Whether two strings are equal as Swift's `==` compares them, by canonical equivalence (an "é"
 *  as one character equals "e" plus a combining accent): both in Unicode NFC. Null and undefined
 *  are one value (Swift's nil) and never equal a string, even an empty one. For every comparison
 *  that mirrors a Swift `==` on a title, custom name, emoji, subtitle, full address or shown name
 *  outside `identityOf` (which already normalises). */
export function sameText(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null || b == null) return a == b
  return a === b || a.normalize('NFC') === b.normalize('NFC')
}

/** A real position: finite, on the globe, and not the 0,0 an empty one decodes as. */
export function hasCoordinate(p: PlaceIdentity): boolean {
  const { latitude: lat, longitude: lon } = p
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0)
}

const WGS84_A = 6_378_137
const WGS84_F = 1 / 298.257223563
const WGS84_B = WGS84_A * (1 - WGS84_F)

/** Distance in metres on the WGS84 ellipsoid (Vincenty's inverse formula), as iOS's
 *  `CLLocation.distance(from:)` measures it: a sphere is off by up to 0.5 %, which at the 100 m
 *  and 10 m limits would make the two apps disagree about one place. Nearly antipodal points,
 *  where the iteration doesn't converge, fall back to the sphere (no limit here reaches them). */
export function distanceMeters(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const rad = Math.PI / 180
  let dLon = (b.longitude - a.longitude) % 360
  if (dLon > 180) dLon -= 360
  else if (dLon < -180) dLon += 360
  const L = dLon * rad
  const U1 = Math.atan((1 - WGS84_F) * Math.tan(a.latitude * rad))
  const U2 = Math.atan((1 - WGS84_F) * Math.tan(b.latitude * rad))
  const sinU1 = Math.sin(U1), cosU1 = Math.cos(U1), sinU2 = Math.sin(U2), cosU2 = Math.cos(U2)
  let lambda = L
  for (let iteration = 0; iteration < 200; iteration++) {
    const sinLambda = Math.sin(lambda), cosLambda = Math.cos(lambda)
    const sinSigma = Math.hypot(cosU2 * sinLambda, cosU1 * sinU2 - sinU1 * cosU2 * cosLambda)
    if (sinSigma === 0) return 0
    const cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosLambda
    const sigma = Math.atan2(sinSigma, cosSigma)
    const sinAlpha = (cosU1 * cosU2 * sinLambda) / sinSigma
    const cosSqAlpha = 1 - sinAlpha * sinAlpha
    // On the equator (cosSqAlpha 0) the term is 0.
    const cos2SigmaM = cosSqAlpha === 0 ? 0 : cosSigma - (2 * sinU1 * sinU2) / cosSqAlpha
    const C = (WGS84_F / 16) * cosSqAlpha * (4 + WGS84_F * (4 - 3 * cosSqAlpha))
    const previous = lambda
    lambda = L + (1 - C) * WGS84_F * sinAlpha
      * (sigma + C * sinSigma * (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)))
    if (Math.abs(lambda - previous) > 1e-12) continue
    const uSq = (cosSqAlpha * (WGS84_A * WGS84_A - WGS84_B * WGS84_B)) / (WGS84_B * WGS84_B)
    const A = 1 + (uSq / 16384) * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)))
    const B = (uSq / 1024) * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)))
    const deltaSigma = B * sinSigma * (cos2SigmaM + (B / 4) * (cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)
      - (B / 6) * cos2SigmaM * (-3 + 4 * sinSigma * sinSigma) * (-3 + 4 * cos2SigmaM * cos2SigmaM)))
    return WGS84_B * A * (sigma - deltaSigma)
  }
  const dLat = (b.latitude - a.latitude) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(L / 2) ** 2
  return 2 * 6_371_008.8 * Math.asin(Math.min(1, Math.sqrt(h)))
}

/** Full addresses don't disagree: equal, or one of them unknown. */
const addressesAgree = (a: PlaceIdentity, b: PlaceIdentity) => a.address === null || b.address === null || a.address === b.address

/** The strict rule: the same kind, title, subtitle and full address, within 100 m with a position
 *  on both, or with a position on neither. Never two titles however close, and never an empty
 *  subtitle for a filled one. */
export function isSameNamedPlace(a: PlaceIdentity, b: PlaceIdentity): boolean {
  if (a.isAddress !== b.isAddress || a.title !== b.title || a.subtitle !== b.subtitle || a.address !== b.address) return false
  const placed = hasCoordinate(a)
  if (placed !== hasCoordinate(b)) return false
  return !placed || distanceMeters(a, b) <= SAME_ADDRESS_WITHIN
}

/** This exact place: the same name, subtitle, kind, full address and position (within 1 m). A
 *  nearby or renamed copy isn't enough to clear a guest's own entry. */
export function isExactly(a: PlaceIdentity, b: PlaceIdentity): boolean {
  if (a.title !== b.title || a.subtitle !== b.subtitle || a.isAddress !== b.isAddress || a.address !== b.address) return false
  const placed = hasCoordinate(a)
  if (placed !== hasCoordinate(b)) return false
  return !placed || distanceMeters(a, b) <= EXACTLY_WITHIN
}

/** Two addresses within 10 m whatever they're called, whose full addresses don't disagree: one
 *  building whose street line the geocoder wrote another way. Never two businesses. */
export function isSameAddressSpot(a: PlaceIdentity, b: PlaceIdentity): boolean {
  return a.isAddress && b.isAddress && hasCoordinate(a) && hasCoordinate(b) && addressesAgree(a, b)
    && distanceMeters(a, b) <= SAME_SPOT_WITHIN
}

/** A star candidate's rank: the same name before another name, then a known distance before none,
 *  then the nearest. */
export interface StarMatch { sameName: boolean; distance: number | null }
export function compareStarMatch(a: StarMatch, b: StarMatch): number {
  if (a.sameName !== b.sameName) return a.sameName ? -1 : 1
  if (a.distance !== null && b.distance !== null) return a.distance - b.distance
  if (a.distance !== null) return -1
  if (b.distance !== null) return 1
  return 0
}

/** How the saved place `saved` matches `shown`, the place a star is shown for; null when it isn't
 *  that place. Under the same title: within 10 m whatever the subtitles (the web and iOS write one
 *  place's subtitle differently), equal subtitles within 100 m, either subtitle empty (a map tap's)
 *  within 30 m. An address's full addresses must not disagree. Without a position on either side, a
 *  business's subtitles must be equal. Another name counts only for two addresses within 10 m whose
 *  full addresses don't disagree. A saved place of unknown kind (`kindUnknown`: an address the web
 *  saved before `isAddress` existed) is taken as the shown place's kind, under the same title only. */
export function starMatch(saved: PlaceIdentity, shown: PlaceIdentity): StarMatch | null {
  const isAddress = saved.kindUnknown ? shown.isAddress : saved.isAddress
  if (isAddress !== shown.isAddress) return null
  const apart = hasCoordinate(saved) && hasCoordinate(shown) ? distanceMeters(saved, shown) : null
  if (saved.title === shown.title && addressesAgree(saved, shown)) {
    if (apart !== null) {
      const reach = isAddress ? SAME_ADDRESS_WITHIN
        : saved.subtitle === '' || shown.subtitle === '' ? EMPTY_SUBTITLE_WITHIN
        : saved.subtitle === shown.subtitle ? SAME_ADDRESS_WITHIN
        : SAME_SPOT_WITHIN
      if (apart <= reach) return { sameName: true, distance: apart }
    } else if (isAddress || saved.subtitle === shown.subtitle) {
      return { sameName: true, distance: null }
    }
  }
  // Another name: only an address saved as one (`isSameAddressSpot`), never one of unknown kind.
  if (apart === null || !isSameAddressSpot(saved, shown)) return null
  return { sameName: false, distance: apart }
}

/** The saved favorite `shown` is, if any: the best star candidate. */
export function favoriteMatching(favorites: FavoritePlace[], shown: Placed): FavoritePlace | undefined {
  const target = identityOf(shown)
  let best: { favorite: FavoritePlace; match: StarMatch } | undefined
  for (const favorite of favorites) {
    const match = starMatch(identityOf(favorite), target)
    if (match && (!best || compareStarMatch(match, best.match) < 0)) best = { favorite, match }
  }
  return best?.favorite
}

/**
 * `favorites` with `shown`'s address kind and full address written on the favorite `favoriteId`,
 * the one the person just acted on from `shown`'s card (an edit to its name, emoji, colour or role),
 * when it is an address the web saved from that very result before `isAddress` existed: of unknown
 * kind, with no address, the same title and the same subtitle (the web saved Mapbox's own
 * `place_formatted` as the subtitle), within 10 m. It then lights its star by the usual rule, and the
 * strict rule (here and iOS's `PlaceIdentity.isSameNamedPlace`, which reads `isAddress` and
 * `address` as written) sees it as the address it is, so the next sync's collapse merges it with a
 * copy saved since as an address.
 *
 * Never on a passive view, and never under another subtitle: iOS writes no `isAddress` for a
 * business, so "unknown kind" covers an iPhone business too, and one named after its street line
 * ("30 Rockefeller Plaza", "Office building · Midtown") must not turn into Mapbox's address result
 * 6 m away. Never on a favorite saved with `isAddress: false` (every non-address the web saves now,
 * favorites.favoriteFrom): a web business whose subtitle is Mapbox's full address, like the
 * address's own, under its street line ("432 Park Avenue") would pass every other test here.
 * Null when nothing changes.
 */
export function backfillingAddress(favorites: FavoritePlace[], shown: Placed, favoriteId: string): FavoritePlace[] | null {
  const target = identityOf(shown)
  if (shown.isAddress !== true || !hasCoordinate(target)) return null
  const index = favorites.findIndex((f) => f.id === favoriteId)
  if (index < 0) return null
  const saved = identityOf(favorites[index])
  if (!saved.kindUnknown || saved.address !== null || saved.title !== target.title || saved.subtitle !== target.subtitle) return null
  if (!hasCoordinate(saved) || distanceMeters(saved, target) > SAME_SPOT_WITHIN) return null
  const result = [...favorites]
  result[index] = { ...favorites[index], isAddress: true, address: shown.address ?? null }
  return result
}

/**
 * The places among `items`, whatever their order: groups of indices, each ascending, ordered by
 * their first entry. Two entries are linked when they share an id or `isSame` holds. Every run of
 * linked entries is found over the whole list (union-find), and it is one place only when every
 * entry in it is linked to every other. A run that isn't (a chain reaching past 100 m) is never
 * collapsed: each entry stays its own place, except entries sharing an id. Callers keep the
 * earliest entry of each group, filled from the rest.
 */
export function places<T>(items: T[], id: (item: T) => string, isSame: (a: T, b: T) => boolean): number[][] {
  const count = items.length
  const linked = Array.from({ length: count }, () => new Array<boolean>(count).fill(false))
  const parent = Array.from({ length: count }, (_, i) => i)
  const root = (i: number) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]]
      i = parent[i]
    }
    return i
  }
  for (let i = 0; i < count; i++) {
    linked[i][i] = true
    for (let j = i + 1; j < count; j++) {
      if (id(items[i]) !== id(items[j]) && !isSame(items[i], items[j])) continue
      linked[i][j] = linked[j][i] = true
      const a = root(i), b = root(j)
      if (a !== b) parent[b] = a
    }
  }
  const runs = new Map<number, number[]>()
  for (let i = 0; i < count; i++) {
    const r = root(i)
    runs.set(r, [...(runs.get(r) ?? []), i])
  }
  const groups: number[][] = []
  for (const members of runs.values()) {
    if (members.every((i) => members.every((j) => linked[i][j]))) {
      groups.push(members)
      continue
    }
    const byID = new Map<string, number[]>()
    for (const i of members) byID.set(id(items[i]), [...(byID.get(id(items[i])) ?? []), i])
    groups.push(...byID.values())
  }
  return groups.sort((a, b) => a[0] - b[0])
}

const sameFavorite = (a: FavoritePlace, b: FavoritePlace) => isSameNamedPlace(identityOf(a), identityOf(b))
const recentIdentity = (r: RecentSearch) => identityOf({ ...r, isAddress: false, address: null })
const sameRecent = (a: RecentSearch, b: RecentSearch) => isSameNamedPlace(recentIdentity(a), recentIdentity(b))
const missing = (v: string | null | undefined) => !v
type Role = NonNullable<FavoritePlace['role']>
const roleOf = (f: FavoritePlace): Role | null => f.role || null

/** The colour the person chose (iOS `FavoritePlace.customColorHex`): null when there is none, or
 *  when it is only the default tint its title gets anyway, in light or dark mode
 *  (categoryTint.isDefaultColor). Otherwise the stored value as is. */
export function customColorHex(f: FavoritePlace): string | null {
  return f.colorHex && !isDefaultColor(f.colorHex, f.title) ? f.colorHex : null
}

/** `kept` with any custom name, emoji or colour it lacks taken from `dropped`, a copy of the same
 *  place. Its own values always win, and a colour that is only `dropped`'s default isn't given. */
export function fillingDetails(kept: FavoritePlace, dropped: FavoritePlace): FavoritePlace {
  const filled = { ...kept }
  if (missing(filled.customTitle) && !missing(dropped.customTitle)) filled.customTitle = dropped.customTitle
  if (missing(filled.emoji) && !missing(dropped.emoji)) filled.emoji = dropped.emoji
  const colour = customColorHex(dropped)
  if (missing(filled.colorHex) && colour) filled.colorHex = colour
  return filled
}

/**
 * One favorite per id or per place by the strict rule, grouped over the whole list (`places`), so
 * the result never depends on the order of `items`. Of each place the earliest copy is kept, with
 * a name, emoji or colour it lacks taken from the others. A Home or Work on a collapsed copy moves
 * to the kept one when it has none and no kept favorite holds that role; two copies holding
 * different roles both stay, so no role is lost.
 */
export function collapsingFavorites(items: FavoritePlace[]): FavoritePlace[] {
  type Copy = { index: number; place: FavoritePlace; pending: Role | null }
  const kept: Copy[] = []
  for (const group of places(items, (f) => f.id, sameFavorite)) {
    const copies: Copy[] = []
    for (const index of group) {
      const item = items[index]
      const k = copies.findIndex((c) => {
        const role = roleOf(c.place) ?? c.pending
        return role === null || roleOf(item) === null || role === roleOf(item)
      })
      if (k < 0) {
        copies.push({ index, place: item, pending: null })
        continue
      }
      const role = roleOf(item)
      if (roleOf(copies[k].place) === null && role) copies[k].pending = role
      copies[k].place = fillingDetails(copies[k].place, item)
    }
    kept.push(...copies)
  }
  kept.sort((a, b) => a.index - b.index)
  const result = kept.map((c) => c.place)
  kept.forEach((c, k) => {
    if (c.pending && !result.some((f) => roleOf(f) === c.pending)) result[k] = { ...result[k], role: c.pending }
  })
  return result
}

/** Newest first, one per id or place by the strict rule, grouped over the whole list, so the order
 *  the lists come in never changes which recents stay. Each place keeps its newest visit. */
export function newestPerPlace(items: RecentSearch[], max: number): RecentSearch[] {
  const newestFirst = [...items].sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
  return places(newestFirst, (r) => r.id, sameRecent).map((g) => newestFirst[g[0]]).slice(0, max)
}

/**
 * Guest favorites added to an account's list (iOS `FavoritesStore.merging`, a guest import). An
 * incoming favorite is skipped only when the list holds its id or the same place by the strict
 * rule, applied to both lists as one (`places`), so neither list's order changes what is kept. An
 * address the list holds renamed at one spot is skipped too (`sameSpotMatchIndex`: the one address
 * here it can be; an ambiguous one is added), never a business under another name. That copy's
 * name, emoji, colour and full address aren't given to another name: only a copy here shown under
 * the same name, with the same underlying title, takes a full address it lacks (`fillingAddress`). Under another name it waits for
 * the person's choice (`conflicting`, "Use this browser's version").
 * The account's version wins, but a copy skipped by id or by the strict rule gives the copy here any
 * custom name, emoji or colour it lacks (`fillingDetails`). A Home or Work nothing here holds moves from a skipped copy to the
 * copy here only when that has no role; a copy holding a role that would otherwise be lost is
 * added instead (under a new id when its id is already here). A role this list holds stays put.
 */
export function mergingFavorites(existing: FavoritePlace[], incoming: FavoritePlace[]): FavoritePlace[] {
  return mergingFavoritesRecordingSpots(existing, incoming).favorites
}

/** `mergingFavorites`, also returning which entry here (its id) each incoming copy skipped at one
 *  spot was matched to (iOS `FavoritesStore.mergingRecordingSpots`): resolved against `existing`,
 *  before this import added anything, so the copies it adds (a guest's Home at the same door) never
 *  make the match ambiguous afterwards (`kept`, `conflicting`, and "Use this browser's version"). */
export function mergingFavoritesRecordingSpots(existing: FavoritePlace[], incoming: FavoritePlace[]): { favorites: FavoritePlace[]; spots: SpotMatches } {
  const spots: [guestId: string, accountId: string][] = []
  const placeOf = new Array<number>(existing.length + incoming.length).fill(0)
  places([...existing, ...incoming], (f) => f.id, sameFavorite).forEach((members, place) => {
    for (const i of members) placeOf[i] = place
  })
  const result = [...existing]
  const resultPlace = placeOf.slice(0, existing.length)
  incoming.forEach((original, offset) => {
    const place = placeOf[existing.length + offset]
    let item = original
    if (roleOf(item) && result.some((f) => roleOf(f) === roleOf(item))) item = { ...item, role: null }
    // From here a role `item` still holds is one nothing in `result` holds.
    const role = roleOf(item)
    const takesRole = (kept: FavoritePlace) => roleOf(kept) === null || role === null
    // A skipped copy's details go to the kept one, so the guest copy can come off the guest list
    // (`kept`) without losing them. This list's own values win.
    const byID = result.findIndex((f) => f.id === item.id)
    if (byID >= 0) {
      if (takesRole(result[byID])) {
        result[byID] = fillingDetails(role ? { ...result[byID], role } : result[byID], item)
      } else {
        result.push({ ...item, id: newUUID() })
        resultPlace.push(place)
      }
      return
    }
    const same = result.findIndex((f, i) => resultPlace[i] === place && takesRole(f))
    if (same >= 0) {
      result[same] = fillingDetails(role ? { ...result[same], role } : result[same], item)
      return
    }
    // An address renamed at one spot, with no role to carry, and only for the one entry here it can
    // be (`sameSpotMatchIndex`: an ambiguous copy is added as its own, by the strict rule). Its name,
    // emoji and colour stay on its guest copy (`kept`), never given to another name, and so does its
    // full address: only an entry here shown under the same name, with the same underlying title,
    // takes one it lacks (`fillingAddress`), so taking that guest copy off loses nothing. Otherwise
    // (a shared custom name over two streets, say, iOS 8223f07d) it may be
    // the next house ("102 Main St" seven metres from "100 Main St"), and the entry here changes only
    // by the person's choice. Only this list's own entries pick the match, recorded for what follows
    // the import. A second guest copy whose full address no longer agrees with one filled is another
    // building: it is added.
    if (role === null) {
      const spot = sameSpotMatchIndex(item, existing)
      if (spot !== null && isSameAddressSpot(identityOf(result[spot]), identityOf(item))) {
        if (sameText(displayTitle(result[spot]), displayTitle(item)) && sameText(result[spot].title, item.title)) {
          result[spot] = fillingAddress(result[spot], item)
        }
        spots.push([item.id, result[spot].id])
        return
      }
    }
    result.push(item)
    resultPlace.push(place)
  })
  return { favorites: result, spots: Object.fromEntries(spots) }
}

/** At most one favorite per role (iOS `SyncSnapshot.oneFavoritePerRole`): two devices can each make
 *  a different favorite Home, and the merge keeps both edits. The earliest in list order keeps the
 *  role and the others lose it; every favorite stays. */
export function oneFavoritePerRole(items: FavoritePlace[]): FavoritePlace[] {
  const held = new Set<Role>()
  return items.map((f) => {
    const role = roleOf(f)
    if (!role) return f
    if (!held.has(role)) {
      held.add(role)
      return f
    }
    return { ...f, role: null }
  })
}

/** This exact place with the same custom name, emoji and colour (iOS
 *  `FavoritePlace.isExactlyWithSameDetails`). Home and Work aren't compared. */
export function isExactlyWithSameDetails(a: FavoritePlace, b: FavoritePlace): boolean {
  return isExactly(identityOf(a), identityOf(b)) && sameText(a.customTitle, b.customTitle)
    && sameText(a.emoji, b.emoji) && sameText(a.colorHex, b.colorHex)
}

/** Whether `mine` carries every custom name, emoji and colour `theirs` has: each of `theirs` is empty
 *  or equal to `mine`'s (iOS `FavoritePlace.holdsDetails`). A colour that is only the title's
 *  default (`customColorHex`) counts as none, on either side. */
export function holdsDetails(mine: FavoritePlace, theirs: FavoritePlace): boolean {
  const holds = (m: string | null | undefined, t: string | null | undefined) => missing(t) || sameText(m, t)
  return holds(mine.customTitle, theirs.customTitle) && holds(mine.emoji, theirs.emoji)
    && holds(customColorHex(mine), customColorHex(theirs))
}

/** Whether `mine` is `theirs`, an address at one spot the strict rule doesn't match
 *  (`isSameAddressSpot`), shown under `theirs`'s name with every detail it has: what lets a guest
 *  import clear such a copy (`kept`; iOS `FavoritePlace.holdsAtSameSpot`). Callers ask it only of
 *  `theirs`'s `sameSpotMatch`. The full address `theirs` has must be `mine`'s, so a copy whose address
 *  the account lacks isn't cleared before the account has it (`fillingAddress`). The colour is
 *  compared as stored: the two copies' titles differ, so each one's default tint does too ("10
 *  Parkway Dr" green, "10 Pkwy Dr" pink), and judging the colour taken from `theirs` by `mine`'s
 *  title (`customColorHex`) would count it as none and never hold it. */
export function holdsAtSameSpot(mine: FavoritePlace, theirs: FavoritePlace): boolean {
  const holds = (m: string | null | undefined, t: string | null | undefined) => missing(t) || sameText(m, t)
  return isSameAddressSpot(identityOf(mine), identityOf(theirs)) && sameText(displayTitle(mine), displayTitle(theirs))
    && holds(mine.address, theirs.address) && holds(mine.customTitle, theirs.customTitle) && holds(mine.emoji, theirs.emoji)
    && holds(mine.colorHex, customColorHex(theirs))
}

/** The index of the one entry of `favorites` `guest` is at the same spot as (`isSameAddressSpot`),
 *  or null when there is none or more than one could be meant (iOS
 *  `FavoritePlace.sameSpotMatchIndex`). The only way the guest import's same-spot path (its skip,
 *  `kept`, `conflicting` and "Use this browser's version") picks a favorite, so all of them pick the
 *  same one. Among the entries at the spot: the one whose full address equals `guest`'s (when it has
 *  one), then the one shown under `guest`'s name, then the only one. Anything else is ambiguous: an
 *  unknown full address agrees with "100 Main St" and "102 Main St" seven metres apart, and renaming
 *  the wrong one would change a favorite nobody picked. An ambiguous copy falls back to the strict
 *  rule: the import adds it as its own favorite. */
export function sameSpotMatchIndex(guest: FavoritePlace, favorites: FavoritePlace[]): number | null {
  const at = identityOf(guest)
  let candidates = favorites.flatMap((f, i) => (isSameAddressSpot(identityOf(f), at) ? [i] : []))
  if (guest.address) {
    const sameAddress = candidates.filter((i) => sameText(favorites[i].address, guest.address))
    if (sameAddress.length) candidates = sameAddress
  }
  const sameName = candidates.filter((i) => sameText(displayTitle(favorites[i]), displayTitle(guest)))
  if (sameName.length) candidates = sameName
  return candidates.length === 1 ? candidates[0] : null
}

/** The favorite `sameSpotMatchIndex` picks (iOS `FavoritePlace.sameSpotMatch`). */
export function sameSpotMatch(guest: FavoritePlace, favorites: FavoritePlace[]): FavoritePlace | null {
  const index = sameSpotMatchIndex(guest, favorites)
  return index === null ? null : favorites[index]
}

/** Which account favorite (by id) each guest copy (by id) a guest import skipped at one spot was
 *  matched to (iOS `FavoritePlace.SpotMatches`, `mergingFavoritesRecordingSpots`). The import
 *  resolves the match against the account's list before it, so a guest copy it adds beside it (a
 *  Home at the same door) can't make the match ambiguous afterwards. Built with
 *  `Object.fromEntries` and read with `recordedSpot`, so no id is ever taken for an inherited key. */
export type SpotMatches = Readonly<Record<string, string>>

/** The account favorite's id `spots` records for `guestId`, if any. */
export function recordedSpot(spots: SpotMatches, guestId: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(spots, guestId) ? spots[guestId] : undefined
}

/** `sameSpotMatchIndex`, but for a guest copy the import recorded a match for (`spots`): that
 *  favorite while it is still at `guest`'s spot (`isSameAddressSpot`), else null, never another
 *  one, so nothing the import didn't pick is named or renamed. Without a recorded match, as
 *  `sameSpotMatchIndex` (iOS `FavoritePlace.sameSpotMatchIndex(in:recorded:)`). */
export function sameSpotMatchIndexRecorded(guest: FavoritePlace, favorites: FavoritePlace[], spots: SpotMatches): number | null {
  const id = recordedSpot(spots, guest.id)
  if (id === undefined) return sameSpotMatchIndex(guest, favorites)
  const at = identityOf(guest)
  const index = favorites.findIndex((f) => f.id === id && isSameAddressSpot(identityOf(f), at))
  return index < 0 ? null : index
}

/** The favorite `sameSpotMatchIndexRecorded` picks (iOS `FavoritePlace.sameSpotMatch(in:recorded:)`). */
export function sameSpotMatchRecorded(guest: FavoritePlace, favorites: FavoritePlace[], spots: SpotMatches): FavoritePlace | null {
  const index = sameSpotMatchIndexRecorded(guest, favorites, spots)
  return index === null ? null : favorites[index]
}

/** `account` with the full address `guest` has when its own is unknown (null or absent: Swift's
 *  nil; iOS `FavoritePlace.fillingAddress`): what a guest import gives the account's copy of a guest
 *  address it skipped at one spot under the same shown name (`mergingFavorites`), so taking the
 *  guest copy off loses nothing, and what "Use this browser's version" gives one under another name
 *  (`takingDetailsAtSameSpot`). Only an address whose full address is unknown takes one: two that
 *  differ (an empty one included, as `isSameAddressSpot` reads it) aren't one spot. */
export function fillingAddress(account: FavoritePlace, guest: FavoritePlace): FavoritePlace {
  return account.address == null && !missing(guest.address) ? { ...account, address: guest.address } : account
}

/**
 * The part of a guest import an account's lists now hold (iOS `SyncCoordinator.kept`): only these
 * come off the guest list. A guest favorite counts when the account holds it exactly with the same
 * details, whatever its id, or holds the same place by the strict rule with every detail the guest
 * copy has (`holdsDetails`): a copy the import skipped and filled the account's copy from. One whose
 * own name, emoji or colour differs from the account's stays, or that detail would be lost. A guest
 * recent counts when the account holds it exactly, or holds its place: grouped with the account's
 * recents by the recents merge's own rule (`places`), its group also holds one of the account's, so
 * a visit at one end of a chain reaching past 100 m that the merge pushed off the list stays. A
 * matching id alone isn't enough. An address the import skipped as renamed at one spot (whose
 * details aren't given to another name) counts only once the one account address it can be
 * (`sameSpotMatch`) shows it under the guest copy's name with its full address and all its details
 * (`holdsAtSameSpot`, what "Use this browser's version" gives it). That address is the one the import
 * recorded (`spots`, `sameSpotMatchRecorded`), not one resolved again against a list the import
 * itself added to; until then it stays and is offered as a choice (`conflicting`). An ambiguous
 * copy has no such match.
 */
export function kept(
  offered: { favorites: FavoritePlace[]; recents: RecentSearch[] },
  favorites: FavoritePlace[],
  recents: RecentSearch[],
  spots: SpotMatches = {},
): { favorites: FavoritePlace[]; recents: RecentSearch[] } {
  const keptFavorites = offered.favorites.filter((o) => {
    if (favorites.some((f) => isExactlyWithSameDetails(f, o) || (sameFavorite(f, o) && holdsDetails(f, o)))) return true
    const match = sameSpotMatchRecorded(o, favorites, spots)
    return match !== null && holdsAtSameSpot(match, o)
  })
  const all = [...recents, ...offered.recents]
  const groupOf = new Array<number>(all.length).fill(0)
  places(all, (r) => r.id, sameRecent).forEach((members, group) => {
    for (const i of members) groupOf[i] = group
  })
  const keptRecents = offered.recents.filter((o, offset) => {
    const group = groupOf[recents.length + offset]
    return recents.some((r, i) => isExactly(recentIdentity(r), recentIdentity(o)) || (groupOf[i] === group && sameRecent(r, o)))
  })
  return { favorites: keptFavorites, recents: keptRecents }
}
