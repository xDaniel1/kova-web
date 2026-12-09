import { newUUID, type FavoritePlace, type RecentSearch } from './types'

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

/** A favorite, recent or shown place as a saved place. A recent keeps no address. */
export function identityOf(p: Placed): PlaceIdentity {
  const isAddress = p.isAddress === true
  return {
    title: p.title ?? '', subtitle: p.subtitle ?? '', isAddress,
    address: typeof p.address === 'string' ? p.address : null,
    latitude: p.latitude, longitude: p.longitude,
  }
}

/** A real position: finite, on the globe, and not the 0,0 an empty one decodes as. */
export function hasCoordinate(p: PlaceIdentity): boolean {
  const { latitude: lat, longitude: lon } = p
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0)
}

/** Great-circle distance in metres. */
export function distanceMeters(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const rad = Math.PI / 180
  const dLat = (b.latitude - a.latitude) * rad
  const dLon = (b.longitude - a.longitude) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLon / 2) ** 2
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
 *  full addresses don't disagree. */
export function starMatch(saved: PlaceIdentity, shown: PlaceIdentity): StarMatch | null {
  if (saved.isAddress !== shown.isAddress) return null
  const apart = hasCoordinate(saved) && hasCoordinate(shown) ? distanceMeters(saved, shown) : null
  if (saved.title === shown.title && addressesAgree(saved, shown)) {
    if (apart !== null) {
      const reach = saved.isAddress ? SAME_ADDRESS_WITHIN
        : saved.subtitle === '' || shown.subtitle === '' ? EMPTY_SUBTITLE_WITHIN
        : saved.subtitle === shown.subtitle ? SAME_ADDRESS_WITHIN
        : SAME_SPOT_WITHIN
      if (apart <= reach) return { sameName: true, distance: apart }
    } else if (saved.isAddress || saved.subtitle === shown.subtitle) {
      return { sameName: true, distance: null }
    }
  }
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
const sameRecent = (a: RecentSearch, b: RecentSearch) => isSameNamedPlace(identityOf({ ...a, isAddress: false, address: null }), identityOf({ ...b, isAddress: false, address: null }))
const missing = (v: string | null | undefined) => !v
type Role = NonNullable<FavoritePlace['role']>
const roleOf = (f: FavoritePlace): Role | null => f.role || null

/** `kept` with any custom name, emoji or colour it lacks taken from `dropped`, a copy of the same
 *  place. Its own values always win. */
export function fillingDetails(kept: FavoritePlace, dropped: FavoritePlace): FavoritePlace {
  const filled = { ...kept }
  if (missing(filled.customTitle) && !missing(dropped.customTitle)) filled.customTitle = dropped.customTitle
  if (missing(filled.emoji) && !missing(dropped.emoji)) filled.emoji = dropped.emoji
  if (missing(filled.colorHex) && !missing(dropped.colorHex)) filled.colorHex = dropped.colorHex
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
 * address the list holds renamed at one spot is skipped too, never a business under another name.
 * The account's version wins. A Home or Work nothing here holds moves from a skipped copy to the
 * copy here only when that has no role; a copy holding a role that would otherwise be lost is
 * added instead (under a new id when its id is already here). A role this list holds stays put.
 */
export function mergingFavorites(existing: FavoritePlace[], incoming: FavoritePlace[]): FavoritePlace[] {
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
    const byID = result.findIndex((f) => f.id === item.id)
    if (byID >= 0) {
      if (takesRole(result[byID])) {
        if (role) result[byID] = { ...result[byID], role }
      } else {
        result.push({ ...item, id: newUUID() })
        resultPlace.push(place)
      }
      return
    }
    const same = result.findIndex((f, i) => resultPlace[i] === place && takesRole(f))
    if (same >= 0) {
      if (role) result[same] = { ...result[same], role }
      return
    }
    // An address renamed at one spot, with no role to carry; only this list's own entries count.
    if (role === null && existing.some((f) => isSameAddressSpot(identityOf(f), identityOf(item)))) return
    result.push(item)
    resultPlace.push(place)
  })
  return result
}
