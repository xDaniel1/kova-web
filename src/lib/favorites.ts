import { swiftTrim } from './format'
import { favoriteMatching } from './placeIdentity'
import { newUUID, type FavoritePlace, type Place } from './types'

export type FavoritePatch = Partial<Pick<FavoritePlace, 'customTitle' | 'emoji' | 'colorHex' | 'role'>>
export const roleLabel = (role: unknown): string | null => role === 'home' ? 'Home' : role === 'work' ? 'Work' : null

/** The colour the editor saves (iOS `EditFavoriteSheet.savedColorHex`): exactly the one picked, even
 *  one that is some title's default (Home and Work are drawn blue and the rest by their shown name,
 *  so stripping it would change what the person sees), else the one the favorite already had,
 *  unchanged. Only the sync merge reads a title's default as no colour (placeIdentity.customColorHex). */
export function savedColorHex(picked: string | null, favorite: Pick<FavoritePlace, 'colorHex'>): string | null {
  return picked ?? favorite.colorHex ?? null
}

/** Like iOS FavoritesStore.update: assigning a role removes it from its previous holder. */
export function updateFavorite(favorites: FavoritePlace[], id: string, patch: FavoritePatch): FavoritePlace[] {
  if (!favorites.some((f) => f.id === id)) return favorites
  return favorites.map((f) => f.id === id ? { ...f, ...patch }
    : patch.role && f.role === patch.role ? { ...f, role: null } : f)
}

export function sortedFavorites(favorites: FavoritePlace[]): FavoritePlace[] {
  const rank = (f: FavoritePlace) => f.role === 'home' ? 0 : f.role === 'work' ? 1 : 2
  return [...favorites].sort((a, b) => rank(a) - rank(b))
}

/** A saved favorite reopened as a place: under its saved title (its custom name is shown from the
 *  favorite), with its address, and naming the favorite (`favoriteId`), so its star and edits act
 *  on this copy even when another copy of the place holds a different role. */
export function reopenedPlace(f: FavoritePlace): Place {
  return {
    title: f.title, subtitle: f.subtitle, latitude: f.latitude, longitude: f.longitude,
    ...(f.isAddress === true ? { isAddress: true, address: f.address ?? null } : {}),
    favoriteId: f.id,
  }
}

/** The favorite `place` is shown as: the one it was opened from while that still exists, else the
 *  nearest by the star's rule (placeIdentity.starMatch). */
export function favoriteFor(favorites: FavoritePlace[], place: Place): FavoritePlace | undefined {
  const own = place.favoriteId ? favorites.find((f) => f.id === place.favoriteId) : undefined
  return own ?? favoriteMatching(favorites, place)
}

/** Whether a star's unsave must be confirmed first (iOS `FavoritesStore.unsavingNeedsConfirmation`):
 *  the favorite holds Home or Work, or a name the person gave it (not only whitespace, as Swift trims
 *  it), which the unsave would lose. A plain favorite unsaves at once. */
export function unsavingNeedsConfirmation(f: FavoritePlace): boolean {
  return roleLabel(f.role) !== null || swiftTrim(f.customTitle ?? '') !== ''
}

/** What a tap on a star does (iOS `FavoritesStore.toggleUnlessConfirming`): saves the place when no
 *  favorite is shown, unsaves a plain one at once, or asks first about one that needs it. */
export type StarTap = { kind: 'save' } | { kind: 'unsave'; favorite: FavoritePlace } | { kind: 'confirm'; favorite: FavoritePlace }
export function starTap(shown: FavoritePlace | undefined): StarTap {
  if (!shown) return { kind: 'save' }
  return unsavingNeedsConfirmation(shown) ? { kind: 'confirm', favorite: shown } : { kind: 'unsave', favorite: shown }
}

/** The confirmation's title and message (iOS `UnsaveFavoriteConfirmation`). */
export function unsaveQuestion(f: FavoritePlace): { title: string; message: string } {
  const name = f.customTitle || f.title
  const role = roleLabel(f.role)
  return {
    title: `Remove ${name} from Saved?`,
    message: role ? `It's your ${role}. Removing it also clears your ${role}.` : 'The name you gave it is removed with it.',
  }
}

/** A favorite's list without the one with `id`: an unsave acts on exactly that favorite. */
export const removingFavorite = (favorites: FavoritePlace[], id: string) => favorites.filter((f) => f.id !== id)

/** `place` saved as a new favorite (iOS FavoritesStore.toggle). Its kind is always written: an
 *  address with its full address, anything else `isAddress: false`. iOS decides with
 *  `isAddress == true` everywhere; its one `== nil` check (`SyncBackend.keepingAddress`, restoring an
 *  older build's dropped address fields) skips a `false`, which is harmless because this always makes
 *  a new id, so a `false` never lands on a favorite iOS holds as an address. Here a missing kind is an address
 *  saved before `isAddress` existed (`identityOf`'s `kindUnknown`), which an edit from that
 *  address's card can backfill (`backfillingAddress`). A business saved here under its street line
 *  ("432 Park Avenue", whose subtitle is Mapbox's full address) must never become that address. */
export function favoriteFrom(place: Place, id = newUUID()): FavoritePlace {
  return {
    id, title: place.title, subtitle: place.subtitle, latitude: place.latitude, longitude: place.longitude,
    ...(place.isAddress ? { isAddress: true, address: place.address ?? null } : { isAddress: false }),
  }
}
