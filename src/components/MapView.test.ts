import { describe, expect, it, vi } from 'vitest'
vi.mock('mapbox-gl', () => ({ default: {} }))
import { favoritePinPlace } from './MapView'
import { favoriteMatching } from '../lib/placeIdentity'
import type { FavoritePlace } from '../lib/types'

describe('a favorite’s pin on the map', () => {
  it('opens the favorite under its saved title, with its address, so its star finds it', () => {
    const address: FavoritePlace = {
      id: 'A', title: '100 Main St', subtitle: '', latitude: 40.7536, longitude: -73.9838,
      customTitle: 'Mom’s place', isAddress: true, address: '100 Main St, Springfield, NJ',
    }
    const business: FavoritePlace = { id: 'B', title: 'Joe’s Coffee', subtitle: 'Coffee shop', latitude: 40.75, longitude: -73.98, customTitle: 'Work coffee' }
    const opened = favoritePinPlace(address)
    expect(opened).toEqual({ title: '100 Main St', subtitle: '', latitude: 40.7536, longitude: -73.9838, isAddress: true, address: '100 Main St, Springfield, NJ' })
    expect(favoritePinPlace(business)).toEqual({ title: 'Joe’s Coffee', subtitle: 'Coffee shop', latitude: 40.75, longitude: -73.98 })
    // The star is lit, so tapping it unsaves this favorite instead of saving a duplicate.
    const saved = [business, address]
    expect(favoriteMatching(saved, opened)?.id).toBe('A')
    expect(favoriteMatching(saved, favoritePinPlace(business))?.id).toBe('B')
    // What the pin opened before: the custom name and no address kind matched nothing.
    expect(favoriteMatching(saved, { title: 'Mom’s place', subtitle: '', latitude: 40.7536, longitude: -73.9838 })).toBeUndefined()
  })
})
