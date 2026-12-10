import { customColorHex, fillingAddress, holdsAtSameSpot, holdsDetails, identityOf, isExactlyWithSameDetails, isSameNamedPlace, kept, sameSpotMatchIndexRecorded, sameSpotMatchRecorded, sameText, type SpotMatches } from './placeIdentity'
import type { Snapshot } from './sync'
import { displayTitle, newUUID, type FavoritePlace } from './types'

// What a guest import leaves on this device, and the choice it offers when the account already
// holds a guest favorite another way (iOS SyncCoordinator `conflicting`, `keepAccountVersion`,
// `useGuestVersion`, `accountCopy`, FavoritesStore `takingDetails`, ProfileSheet
// `guestConflictMessage`; integration/build-85 at 4c5dd468).

/** One guest entry exactly as stored: what clearImportable matches, so a key names that entry only
 *  until it changes. */
const keyOf = (entry: object) => JSON.stringify(entry)

/** `offer` (importable()) without the entries in `setAside`: the ones an import this session kept on
 *  this device. They aren't offered again until the next session or until they change; places
 *  saved since are. Null when nothing is left to offer. */
export function withoutSetAside(offer: Snapshot | null, setAside: ReadonlySet<string>): Snapshot | null {
  if (!offer) return null
  const favorites = offer.favorites.filter((f) => !setAside.has(keyOf(f)))
  const recents = offer.recents.filter((r) => !setAside.has(keyOf(r)))
  return favorites.length || recents.length ? { ...offer, favorites, recents } : null
}

/** The entries of `offered` that didn't leave the guest copy (not in `cleared`): kept on this device. */
export function leftOnDevice(offered: Snapshot, cleared: Pick<Snapshot, 'favorites' | 'recents'>): Snapshot {
  const gone = new Set([...cleared.favorites, ...cleared.recents].map(keyOf))
  return {
    ...offered,
    favorites: offered.favorites.filter((f) => !gone.has(keyOf(f))),
    recents: offered.recents.filter((r) => !gone.has(keyOf(r))),
  }
}

/** Keys of every entry of `snap`, to set aside (`withoutSetAside`). */
export const entryKeys = (snap: Pick<Snapshot, 'favorites' | 'recents'>): string[] => [...snap.favorites, ...snap.recents].map(keyOf)

const sameNamed = (a: FavoritePlace, b: FavoritePlace) => isSameNamedPlace(identityOf(a), identityOf(b))

/** Guest favorites the account already holds as the same place (the strict rule) under another
 *  name, emoji or colour, or as an address renamed at one spot. `accountNames[i]` is the name the
 *  account shows its copy of `favorites[i]` under (`accountCopy`), so the prompt says which favorite
 *  each choice changes. `spots`: the account favorite the import matched each of them it skipped at
 *  one spot to (`mergingFavoritesRecordingSpots`), so "Use this browser's version" changes that one.
 *  It belongs to the account it was imported into, and goes with the question (cleared with it on an
 *  account change or sign-out). */
export interface GuestConflict { favorites: FavoritePlace[]; accountNames: string[]; spots: SpotMatches }

/** The guest favorites `kept` leaves on the guest list only because the account's copy of that
 *  place has another name, emoji or colour of its own (iOS `SyncCoordinator.conflicting`): the same
 *  place by the strict rule whose details differ (`holdsDetails`), or an address the import skipped
 *  as renamed at one spot, the one account address it can be (`sameSpotMatch`), that the account
 *  shows under another name or with other details (`holdsAtSameSpot`). A place the account doesn't
 *  hold at all isn't one, nor is an ambiguous copy (the import added it as its own). Left out,
 *  either would stay on the guest list and be offered at every sign-in. `spots`: the matches the
 *  import recorded (`sameSpotMatchRecorded`); the conflict keeps only those of the copies it offers.
 *  Null when there is none. */
export function conflicting(offered: FavoritePlace[], favorites: FavoritePlace[], spots: SpotMatches = {}): GuestConflict | null {
  const held = new Set(kept({ favorites: offered, recents: [] }, favorites, [], spots).favorites)
  const conflicts = offered.filter((o) => !held.has(o) && accountCopy(o, favorites, spots) !== null)
  if (conflicts.length === 0) return null
  const ids = new Set(conflicts.map((g) => g.id))
  return {
    favorites: conflicts,
    accountNames: conflicts.map((g) => displayTitle(accountCopy(g, favorites, spots) ?? g)),
    spots: Object.fromEntries(Object.entries(spots).filter(([guest]) => ids.has(guest))),
  }
}

/** The account's copy of `guest` that a conflict choice concerns and "Use this browser's version"
 *  changes (`takingGuestDetails`; iOS `SyncCoordinator.accountCopy`): the first of the same place by
 *  the strict rule, else the one address at its spot (`sameSpotMatchRecorded`, the one the import
 *  recorded when it recorded one); null when neither. */
export function accountCopy(guest: FavoritePlace, favorites: FavoritePlace[], spots: SpotMatches = {}): FavoritePlace | null {
  return favorites.find((f) => sameNamed(f, guest)) ?? sameSpotMatchRecorded(guest, favorites, spots)
}

/** How many favorites the conflict prompt names before "and N more" (iOS
 *  `ProfileSheet.conflictNamesShown`). */
export const CONFLICT_NAMES_SHOWN = 3

/** The prompt's message (iOS `ProfileSheet.guestConflictMessage`): names each favorite the choice
 *  concerns and, when the account shows it under another name, the name it is saved as there, so
 *  the person knows which favorite "Use this browser's version" changes: "“100 Main Street” is
 *  already in your account as “102 Main St”." At most `CONFLICT_NAMES_SHOWN` are named, then "and N
 *  more", so a long list keeps the dialog readable. */
export function conflictMessage(conflict: GuestConflict): string {
  const quoted = (name: string) => `\u201C${name}\u201D`
  const count = Math.min(conflict.favorites.length, conflict.accountNames.length) // Swift's zip
  const pairs = conflict.favorites.slice(0, count).map((f, i) => ({ guest: displayTitle(f), account: conflict.accountNames[i] }))
  if (pairs.length === 1) {
    const [pair] = pairs
    return `${quoted(pair.guest)} is already in your account ${sameText(pair.guest, pair.account) ? 'with another pin' : `as ${quoted(pair.account)}`}.`
  }
  const how = pairs.some((p) => !sameText(p.guest, p.account)) ? 'under another name' : 'with another pin'
  const list = pairs.slice(0, CONFLICT_NAMES_SHOWN)
    .map((p) => (sameText(p.guest, p.account) ? quoted(p.guest) : `${quoted(p.guest)} as ${quoted(p.account)}`))
  const more = pairs.length - list.length
  if (more > 0) list.push(`and ${more} more`)
  return `${pairs.length} favorites are already in your account ${how}: ${list.join(', ')}.`
}

/** `account` with each custom name, emoji or colour `guest` has (not empty, and a colour other than
 *  its default) in place of its own (iOS `FavoritePlace.takingDetails`). Its id, place and role stay.
 *  Afterwards it holds them all (`holdsDetails`). */
export function takingDetails(account: FavoritePlace, guest: FavoritePlace): FavoritePlace {
  const taken = { ...account }
  if (guest.customTitle) taken.customTitle = guest.customTitle
  if (guest.emoji) taken.emoji = guest.emoji
  const colour = customColorHex(guest)
  if (colour) taken.colorHex = colour
  return taken
}

/** `takingDetails` for `guest`, an address at `account`'s spot under another name (its
 *  `sameSpotMatch`): also takes the name `guest` is shown under and a full address `account` lacks,
 *  so afterwards it holds `guest` (`holdsAtSameSpot`; iOS `FavoritePlace.takingDetailsAtSameSpot`).
 *  Only when the person chose the guest copy's version. Its colour is judged by `guest`'s own title
 *  (`customColorHex`). */
export function takingDetailsAtSameSpot(account: FavoritePlace, guest: FavoritePlace): FavoritePlace {
  const taken = { ...fillingAddress(takingDetails(account, guest), guest) }
  if (!sameText(displayTitle(taken), displayTitle(guest))) taken.customTitle = displayTitle(guest)
  return taken
}

/** "Use this browser's version" (iOS `FavoritesStore.takingDetails`): the first copy of each guest
 *  favorite's place here takes that guest copy's details, unless a copy here already holds them all.
 *  With no such copy, the one address here the guest copy is at the spot of (`sameSpotMatchIndex`,
 *  which the import skipped) takes them, the guest copy's shown name and a full address it lacks
 *  (`takingDetailsAtSameSpot`), unless it already holds them (`holdsAtSameSpot`). An ambiguous guest
 *  copy (more than one address here could be meant) changes nothing. The match is resolved against
 *  `existing`, so the guest list's order never picks another one, and a match the import recorded
 *  (`spots`, `sameSpotMatchIndexRecorded`) is the one it picks. Two guest copies at one spot under
 *  two shown names can't both be the one address here: the first in guest order renames it, and
 *  each later one is added as its own favorite (without a role this list already holds), so neither
 *  stays on the guest list to be offered again and nothing is lost. Otherwise nothing is added or
 *  removed, and roles stay. */
export function takingGuestDetails(existing: FavoritePlace[], guest: FavoritePlace[], spots: SpotMatches = {}): FavoritePlace[] {
  const result = [...existing]
  const renamedAtSpot = new Set<number>()
  for (const item of guest) {
    const named = result.findIndex((f) => sameNamed(f, item))
    if (named >= 0) {
      if (result.some((f) => sameNamed(f, item) && holdsDetails(f, item))) continue
      result[named] = takingDetails(result[named], item)
      continue
    }
    const spot = sameSpotMatchIndexRecorded(item, existing, spots)
    if (spot === null) continue
    if (renamedAtSpot.has(spot) && !sameText(displayTitle(result[spot]), displayTitle(item))) {
      if (result.some((f) => isExactlyWithSameDetails(f, item))) continue
      let added = result.some((f) => f.id === item.id) ? { ...item, id: newUUID() } : item
      if (added.role && result.some((f) => (f.role || null) === added.role)) added = { ...added, role: null }
      result.push(added)
      continue
    }
    if (holdsAtSameSpot(result[spot], item)) continue
    result[spot] = takingDetailsAtSameSpot(result[spot], item)
    renamedAtSpot.add(spot)
  }
  return result
}

/** Guest places imported, or a conflict answered with this browser's version, waiting for the server
 *  to hold them (iOS `pendingGuestRemoval`): the account, and the sync read count (sync.listReadCount)
 *  once the change was stored. */
export interface PendingRemoval { readonly accountID: string; readonly afterRead: number }

/** Whether `pass`, a finished sync of `pending`'s account, answers for it (iOS `finishGuestRemoval`'s
 *  guard): it is still the removal waiting (`current`; an account change or sign-out clears it), the
 *  account is still the one shown (`owner`), and the pass read the record after the change was
 *  stored (`read > afterRead`). A pass already running read it before, so what it agrees on lacks
 *  the change; taking that as the answer would leave the guest copies and ask again. */
export function passAnswers(pending: PendingRemoval, current: PendingRemoval | null, owner: string | null, pass: { read: number } | null): boolean {
  return !!pass && current === pending && owner === pending.accountID && pass.read > pending.afterRead
}
