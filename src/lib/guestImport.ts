import { customColorHex, holdsAtSameSpot, holdsDetails, identityOf, isSameAddressSpot, isSameNamedPlace, kept } from './placeIdentity'
import type { Snapshot } from './sync'
import { displayTitle, type FavoritePlace } from './types'

// What a guest import leaves on this device, and the choice it offers when the account already
// holds a guest favorite another way (iOS SyncCoordinator `conflicting`, `keepAccountVersion`,
// `useGuestVersion`, FavoritesStore `takingDetails`; integration/build-85 at 0cbad91f).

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
const sameSpot = (a: FavoritePlace, b: FavoritePlace) => isSameAddressSpot(identityOf(a), identityOf(b))

/** Guest favorites the account already holds as the same place (the strict rule) under another
 *  name, emoji or colour, or as an address renamed at one spot, and whether any of them differs by
 *  name (for the wording). */
export interface GuestConflict { favorites: FavoritePlace[]; renamed: boolean }

/** The guest favorites `kept` leaves on the guest list only because the account's copy of that
 *  place has another name, emoji or colour of its own (iOS `SyncCoordinator.conflicting`): the same
 *  place by the strict rule whose details differ (`holdsDetails`), or an address the import skipped
 *  as renamed at one spot (`isSameAddressSpot`) that the account shows under another name
 *  (`holdsAtSameSpot`). A place the account doesn't hold at all isn't one. Left out, either would
 *  stay on the guest list and be offered at every sign-in. Null when there is none. */
export function conflicting(offered: FavoritePlace[], favorites: FavoritePlace[]): GuestConflict | null {
  const held = new Set(kept({ favorites: offered, recents: [] }, favorites, []).favorites)
  const conflicts = offered.filter((o) => !held.has(o) && favorites.some((f) => sameNamed(f, o) || sameSpot(f, o)))
  if (conflicts.length === 0) return null
  return { favorites: conflicts, renamed: conflicts.some((g) => isRenamed(g, favorites)) }
}

/** Whether the account's copy of `guest` has another custom name than the guest copy's, or (an
 *  address at one spot the strict rule doesn't match) shows another name (iOS `isRenamed`). */
function isRenamed(guest: FavoritePlace, favorites: FavoritePlace[]): boolean {
  if (!favorites.some((f) => sameNamed(f, guest))) {
    return favorites.some((f) => sameSpot(f, guest) && displayTitle(f) !== displayTitle(guest))
  }
  if (!guest.customTitle) return false
  return favorites.some((f) => sameNamed(f, guest) && f.customTitle !== guest.customTitle)
}

/** The prompt's message (iOS `ProfileSheet.guestConflictMessage`). */
export function conflictMessage(conflict: GuestConflict): string {
  const count = conflict.favorites.length
  const subject = count === 1 ? '1 favorite is' : `${count} favorites are`
  return `${subject} already in your account ${conflict.renamed ? 'under another name' : 'with another pin'}.`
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

/** `takingDetails` for `guest`, an address at `account`'s spot under another name
 *  (`isSameAddressSpot`): also takes the name `guest` is shown under, so afterwards it holds `guest`
 *  (`holdsAtSameSpot`; iOS `FavoritePlace.takingDetailsAtSameSpot`). Only when the person chose the
 *  guest copy's version. */
export function takingDetailsAtSameSpot(account: FavoritePlace, guest: FavoritePlace): FavoritePlace {
  const taken = takingDetails(account, guest)
  if (displayTitle(taken) !== displayTitle(guest)) taken.customTitle = displayTitle(guest)
  return taken
}

/** "Use this browser's version" (iOS `FavoritesStore.takingDetails`): the first copy of each guest
 *  favorite's place here takes that guest copy's details, unless a copy here already holds them all.
 *  With no such copy, an address here at the guest copy's spot under another name
 *  (`isSameAddressSpot`, which the import skipped) takes them and the guest copy's shown name
 *  (`takingDetailsAtSameSpot`), unless one already holds it (`holdsAtSameSpot`). Nothing is added or
 *  removed, and roles stay. */
export function takingGuestDetails(existing: FavoritePlace[], guest: FavoritePlace[]): FavoritePlace[] {
  const result = [...existing]
  for (const item of guest) {
    const named = result.findIndex((f) => sameNamed(f, item))
    if (named >= 0) {
      if (result.some((f) => sameNamed(f, item) && holdsDetails(f, item))) continue
      result[named] = takingDetails(result[named], item)
      continue
    }
    const spot = result.findIndex((f) => sameSpot(f, item))
    if (spot < 0 || result.some((f) => holdsAtSameSpot(f, item))) continue
    result[spot] = takingDetailsAtSameSpot(result[spot], item)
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
