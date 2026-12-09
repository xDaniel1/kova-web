import { newUUID, type FavoritePlace, type Place } from './types'

export type FavoritePatch = Partial<Pick<FavoritePlace, 'customTitle' | 'emoji' | 'colorHex' | 'role'>>
export const roleLabel = (role: unknown): string | null => role === 'home' ? 'Home' : role === 'work' ? 'Work' : null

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
 *  favorite) and with its address, so its star finds it again (placeIdentity.starMatch). */
export function reopenedPlace(f: FavoritePlace): Place {
  return {
    title: f.title, subtitle: f.subtitle, latitude: f.latitude, longitude: f.longitude,
    ...(f.isAddress === true ? { isAddress: true, address: f.address ?? null } : {}),
  }
}

/** `place` saved as a new favorite (iOS FavoritesStore.toggle). */
export function favoriteFrom(place: Place, id = newUUID()): FavoritePlace {
  return {
    id, title: place.title, subtitle: place.subtitle, latitude: place.latitude, longitude: place.longitude,
    ...(place.isAddress ? { isAddress: true, address: place.address ?? null } : {}),
  }
}
