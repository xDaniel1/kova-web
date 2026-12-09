import { afterEach, describe, expect, it, vi } from 'vitest'
import { retrieve, reverseGeocode, suggest } from './mapbox'

const respond = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }))
afterEach(() => vi.unstubAllGlobals())

describe('Mapbox addresses open and save as addresses', () => {
  it('a search result with feature_type address carries isAddress and its full address', async () => {
    vi.stubGlobal('fetch', respond({ suggestions: [
      { mapbox_id: 'addr', name: '100 Main St', full_address: '100 Main St, Springfield, IL 62701, United States', place_formatted: 'Springfield, IL', feature_type: 'address' },
      { mapbox_id: 'poi', name: 'Joe’s Coffee', full_address: '5 Elm St, Springfield', feature_type: 'poi', poi_category: ['cafe'] },
    ] }))
    const [address, business] = await suggest('100 main')
    vi.stubGlobal('fetch', respond({ features: [{ geometry: { coordinates: [-89.65, 39.8] } }] }))
    expect(await retrieve(address)).toEqual({
      title: '100 Main St', subtitle: '100 Main St, Springfield, IL 62701, United States', latitude: 39.8, longitude: -89.65,
      kind: undefined, isAddress: true, address: '100 Main St, Springfield, IL 62701, United States',
    })
    vi.stubGlobal('fetch', respond({ features: [{ geometry: { coordinates: [-89.6, 39.7] } }] }))
    const place = await retrieve(business)
    expect(place.isAddress).toBeUndefined()
    expect(place.address).toBeUndefined()
  })
  it('a map tap on a building (reverse lookup, feature_type address) is an address; a street isn’t', async () => {
    vi.stubGlobal('fetch', respond({ features: [{ properties: { name: '100 Main St', full_address: '100 Main St, Springfield, IL 62701', place_formatted: 'Springfield, IL 62701', feature_type: 'address' } }] }))
    expect(await reverseGeocode(39.8, -89.65)).toEqual({
      title: '100 Main St', subtitle: 'Springfield, IL 62701', latitude: 39.8, longitude: -89.65,
      isAddress: true, address: '100 Main St, Springfield, IL 62701',
    })
    vi.stubGlobal('fetch', respond({ features: [{ properties: { name: 'Main St', place_formatted: 'Springfield, IL', feature_type: 'street' } }] }))
    const street = await reverseGeocode(39.8, -89.65)
    expect(street.isAddress).toBeUndefined()
  })
})
