import { describe, expect, it, vi } from 'vitest'
vi.mock('mapbox-gl', () => ({ default: {} }))
import { favoritePinPlace } from './MapView'
import { favoriteMatching } from '../lib/placeIdentity'
import { favoriteFor, removingFavorite, starTap, updateFavorite } from '../lib/favorites'
import type { FavoritePlace } from '../lib/types'

describe('a favorite’s pin on the map', () => {
  it('opens the favorite under its saved title, with its address, so its star finds it', () => {
    const address: FavoritePlace = {
      id: 'A', title: '100 Main St', subtitle: '', latitude: 40.7536, longitude: -73.9838,
      customTitle: 'Mom’s place', isAddress: true, address: '100 Main St, Springfield, NJ',
    }
    const business: FavoritePlace = { id: 'B', title: 'Joe’s Coffee', subtitle: 'Coffee shop', latitude: 40.75, longitude: -73.98, customTitle: 'Work coffee' }
    const opened = favoritePinPlace(address)
    expect(opened).toEqual({ title: '100 Main St', subtitle: '', latitude: 40.7536, longitude: -73.9838, isAddress: true, address: '100 Main St, Springfield, NJ', favoriteId: 'A' })
    expect(favoritePinPlace(business)).toEqual({ title: 'Joe’s Coffee', subtitle: 'Coffee shop', latitude: 40.75, longitude: -73.98, favoriteId: 'B' })
    // The star is lit, so tapping it unsaves this favorite instead of saving a duplicate.
    const saved = [business, address]
    expect(favoriteMatching(saved, opened)?.id).toBe('A')
    expect(favoriteMatching(saved, favoritePinPlace(business))?.id).toBe('B')
    // What the pin opened before: the custom name and no address kind matched nothing.
    expect(favoriteMatching(saved, { title: 'Mom’s place', subtitle: '', latitude: 40.7536, longitude: -73.9838 })).toBeUndefined()
  })
})

describe('two copies of one place holding different roles', () => {
  // A sync can keep two copies of one place when each holds a role (placeIdentity.collapsingFavorites).
  const home: FavoritePlace = { id: 'H', title: 'Maple Apartments', subtitle: '12 Maple Ave', latitude: 40.7, longitude: -73.9, role: 'home' }
  const work: FavoritePlace = { ...home, id: 'W', role: 'work', customTitle: 'Studio' }
  const saved = [home, work]

  it('each pin opens its own copy, and the star and edits act on that id', () => {
    expect(favoriteFor(saved, favoritePinPlace(home))?.id).toBe('H')
    expect(favoriteFor(saved, favoritePinPlace(work))?.id).toBe('W')
    // The star's rule alone would open whichever is first for both pins.
    expect(favoriteMatching(saved, favoritePinPlace(work))?.id).toBe('H')
    const tap = starTap(favoriteFor(saved, favoritePinPlace(work)))
    expect(tap).toMatchObject({ kind: 'confirm', favorite: { id: 'W' } })
    if (tap.kind !== 'confirm') throw new Error('expected a confirmation')
    expect(removingFavorite(saved, tap.favorite.id)).toEqual([home])
    const edited = updateFavorite(saved, favoriteFor(saved, favoritePinPlace(work))!.id, { emoji: '🎨' })
    expect(edited.map((f) => f.emoji ?? null)).toEqual([null, '🎨'])
  })

  it('falls back to the star’s rule once its own copy is gone', () => {
    expect(favoriteFor([home], favoritePinPlace(work))?.id).toBe('H')
    expect(favoriteFor([], favoritePinPlace(work))).toBeUndefined()
  })
})
