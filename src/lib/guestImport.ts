import { customColorHex, holdsDetails, identityOf, isSameNamedPlace, kept } from './placeIdentity'
import type { Snapshot } from './sync'
import type { FavoritePlace } from './types'

// What a guest import leaves on this device, and the choice it offers when the account already
// holds a guest favorite another way (iOS SyncCoordinator `conflicting`, `keepAccountVersion`,
// `useGuestVersion`, FavoritesStore `takingDetails`; integration/build-85 at c8981061).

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
 *  name, emoji or colour, and whether any of them differs by name (for the wording). */
export interface GuestConflict { favorites: FavoritePlace[]; renamed: boolean }

/** The guest favorites `kept` leaves on the guest list only because the account's copy of that
 *  place has another name, emoji or colour of its own (iOS `SyncCoordinator.conflicting`). A place
 *  the account doesn't hold at all isn't one. Null when there is none. */
export function conflicting(offered: FavoritePlace[], favorites: FavoritePlace[]): GuestConflict | null {
  const held = new Set(kept({ favorites: offered, recents: [] }, favorites, []).favorites)
  const conflicts = offered.filter((o) => !held.has(o) && favorites.some((f) => sameNamed(f, o)))
  if (conflicts.length === 0) return null
  const renamed = conflicts.some((g) => !!g.customTitle && favorites.some((f) => sameNamed(f, g) && f.customTitle !== g.customTitle))
  return { favorites: conflicts, renamed }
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

/** "Use this browser's version" (iOS `FavoritesStore.takingDetails`): the first copy of each guest
 *  favorite's place here takes that guest copy's details, unless a copy here already holds them all.
 *  Nothing is added or removed, and roles stay. */
export function takingGuestDetails(existing: FavoritePlace[], guest: FavoritePlace[]): FavoritePlace[] {
  const result = [...existing]
  for (const item of guest) {
    if (result.some((f) => sameNamed(f, item) && holdsDetails(f, item))) continue
    const index = result.findIndex((f) => sameNamed(f, item))
    if (index >= 0) result[index] = takingDetails(result[index], item)
  }
  return result
}
