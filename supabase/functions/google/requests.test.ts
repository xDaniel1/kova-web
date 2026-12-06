import { describe, expect, it } from 'vitest'
import { DETAILS_MASK_ALLOW, ROUTES_MASK_ALLOW, SEARCH_MASK_ALLOW, buildDetails, buildGemini, buildRoutes, parseMask, placesSku } from './requests'

// The masks the shipped apps use today (iOS GooglePlacesService / GoogleTransitService /
// GoogleBicycleService, Android PlacesService / RoutesService). Moving them behind the proxy must
// not need a mask change.
const IOS_DETAILS = 'id,displayName,primaryTypeDisplayName,formattedAddress,internationalPhoneNumber,websiteUri,rating,userRatingCount,businessStatus,currentOpeningHours,photos,location,priceLevel,priceRange,googleMapsUri,paymentOptions,goodForChildren,restroom,outdoorSeating,servesVegetarianFood,takeout,delivery,dineIn,reviews,editorialSummary'
const IOS_REVIEWS = 'id,reviews,editorialSummary'
const IOS_NEARBY = 'places.id,places.displayName,places.primaryTypeDisplayName,places.primaryType,places.rating,places.userRatingCount,places.photos,places.formattedAddress,places.location,places.priceLevel,places.currentOpeningHours.openNow,places.currentOpeningHours.periods'
const IOS_TRANSIT = 'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.description,routes.legs.steps.transitDetails,routes.legs.steps.travelMode,routes.legs.steps.staticDuration,routes.legs.steps.polyline.encodedPolyline,routes.travelAdvisory.transitFare'
const IOS_BIKE = 'routes.duration,routes.distanceMeters,routes.description,routes.polyline.encodedPolyline,routes.legs.steps.navigationInstruction,routes.legs.steps.distanceMeters,routes.legs.steps.polyline.encodedPolyline,routes.legs.steps.travelMode'
const ANDROID_LIST = 'places.id,places.displayName,places.primaryTypeDisplayName,places.primaryType,places.types,places.rating,places.userRatingCount,places.photos,places.formattedAddress,places.shortFormattedAddress,places.location,places.priceLevel,places.currentOpeningHours.openNow,places.currentOpeningHours.periods'
const ANDROID_DETAILS = 'id,displayName,primaryTypeDisplayName,primaryType,types,formattedAddress,shortFormattedAddress,internationalPhoneNumber,nationalPhoneNumber,websiteUri,rating,userRatingCount,businessStatus,currentOpeningHours,photos,reviews,editorialSummary,location,priceLevel,googleMapsUri,paymentOptions,goodForChildren,restroom,outdoorSeating,servesVegetarianFood,takeout,delivery,dineIn'
const ANDROID_ROUTES = 'routes.duration,routes.staticDuration,routes.distanceMeters,routes.description,routes.routeLabels,routes.warnings,routes.polyline.encodedPolyline,routes.legs.duration,routes.legs.distanceMeters,routes.legs.polyline.encodedPolyline,routes.legs.steps.distanceMeters,routes.legs.steps.staticDuration,routes.legs.steps.polyline.encodedPolyline,routes.legs.steps.navigationInstruction,routes.legs.steps.travelMode,routes.legs.steps.transitDetails,routes.travelAdvisory.speedReadingIntervals,routes.travelAdvisory.transitFare'

describe('field-mask allowlists', () => {
  it('cover the masks the apps ship today', () => {
    for (const m of [IOS_DETAILS, IOS_REVIEWS, ANDROID_DETAILS]) expect(parseMask(m, DETAILS_MASK_ALLOW), m).not.toBeNull()
    for (const m of [IOS_NEARBY, ANDROID_LIST, 'places.id']) expect(parseMask(m, SEARCH_MASK_ALLOW, 'places.'), m).not.toBeNull()
    for (const m of [IOS_TRANSIT, IOS_BIKE, ANDROID_ROUTES]) expect(parseMask(m, ROUTES_MASK_ALLOW), m).not.toBeNull()
  })
  it('refuse wildcards, duplicates, spaces, missing prefixes and unknown fields', () => {
    expect(parseMask('*', DETAILS_MASK_ALLOW)).toBeNull()
    expect(parseMask('id,id', DETAILS_MASK_ALLOW)).toBeNull()
    expect(parseMask('id, displayName', DETAILS_MASK_ALLOW)).toBeNull()
    expect(parseMask('id', SEARCH_MASK_ALLOW, 'places.')).toBeNull()
    expect(parseMask('places.generativeSummary', SEARCH_MASK_ALLOW, 'places.')).toBeNull()
    expect(parseMask('', DETAILS_MASK_ALLOW)).toBeNull()
    expect(parseMask(['id'], DETAILS_MASK_ALLOW)).toBeNull()
  })
  it('price by the highest tier asked for', () => {
    expect(placesSku('text', ['id'])).toBeNull()
    expect(placesSku('text', ['id', 'name'])).toBeNull()
    expect(placesSku('text', ['id', 'photos'])).toBe('textPro')
    expect(placesSku('nearby', ['id'])).toBe('nearbyPro')
    expect(placesSku('nearby', ['id', 'currentOpeningHours.openNow'])).toBe('nearbyEnterprise')
    expect(placesSku('details', ['id', 'photos'])).toBe('detailsEssentials')
    expect(placesSku('details', ['displayName'])).toBe('detailsPro')
    expect(placesSku('details', IOS_DETAILS.split(','))).toBe('detailsAtmosphere')
  })
})

describe('request builders', () => {
  it('details puts only validated values in the URL', () => {
    const r = buildDetails({ placeId: 'ChIJOwg_06VPwokRYv534QaPC8g', fieldMask: 'id', languageCode: 'en-US', sessionToken: 'tok_1' })
    expect(r.ok && r.target).toBe('https://places.googleapis.com/v1/places/ChIJOwg_06VPwokRYv534QaPC8g?languageCode=en-US&sessionToken=tok_1')
    expect(buildDetails({ placeId: 'ChIJOwg_06VPwokRYv534QaPC8g', fieldMask: 'id', languageCode: 'en&key=x' }).ok).toBe(false)
  })
  it('routes keep Android’s drive and transit options and iOS’s bike options', () => {
    const at = (o: Record<string, unknown>) => ({ origin: { location: { latLng: { latitude: 1, longitude: 2 } } }, destination: { location: { latLng: { latitude: 1.1, longitude: 2 } } }, fieldMask: 'routes.duration', ...o })
    expect(buildRoutes(at({ travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE_OPTIMAL', extraComputations: ['TRAFFIC_ON_POLYLINE'], routeModifiers: { avoidTolls: true, avoidHighways: false, avoidFerries: false }, languageCode: 'en-US', units: 'IMPERIAL', computeAlternativeRoutes: true, departureTime: '2026-12-05T10:00:00Z' })).ok).toBe(true)
    expect(buildRoutes(at({ travelMode: 'TRANSIT', arrivalTime: '2026-12-05T10:00:00Z', transitPreferences: { routingPreference: 'FEWER_TRANSFERS' } })).ok).toBe(true)
    expect(buildRoutes(at({ travelMode: 'BICYCLE', polylineQuality: 'HIGH_QUALITY', computeAlternativeRoutes: false, intermediates: [{ location: { latLng: { latitude: 1.05, longitude: 2 } } }] })).ok).toBe(true)
    expect(buildRoutes(at({ travelMode: 'TRANSIT', departureTime: '2026-12-05T10:00:00Z', arrivalTime: '2026-12-05T11:00:00Z' })).ok).toBe(false)
    expect(buildRoutes(at({ travelMode: 'BICYCLE', arrivalTime: '2026-12-05T10:00:00Z' })).ok).toBe(false)
  })
  it('gemini keeps Android’s function-calling turns, thought signatures included', () => {
    const body = {
      model: 'm-1',
      system_instruction: { parts: [{ text: 'You are Kova.' }] },
      contents: [
        { role: 'user', parts: [{ text: 'coffee?' }] },
        { role: 'model', parts: [{ functionCall: { name: 'search_places', args: { query: 'coffee' } }, thoughtSignature: 'sig' }] },
        { role: 'user', parts: [{ functionResponse: { name: 'search_places', response: { places: [] } } }] },
      ],
      tools: [{ functionDeclarations: [{ name: 'search_places', description: 'Find places', parameters: { type: 'OBJECT', properties: {} } }] }],
      generationConfig: { temperature: 0.4, maxOutputTokens: 1024 },
    }
    const r = buildGemini(body, ['m-1'], 1024)
    expect(r.ok).toBe(true)
    if (r.ok) expect(JSON.parse(r.body!)).toEqual({ ...body, model: undefined, generationConfig: { ...body.generationConfig, maxOutputTokens: 1024 + 8192, thinkingConfig: { thinkingLevel: 'LOW' } } })
  })
})

describe('language tags', () => {
  it('keep language, script, region and variants; drop extensions and private use', async () => {
    const { languageTag } = await import('./requests')
    expect(languageTag('en')).toBe('en')
    expect(languageTag('en-US')).toBe('en-US')
    expect(languageTag('zh-Hant-TW')).toBe('zh-Hant-TW')
    expect(languageTag('en-US-u-mu-celsius')).toBe('en-US')
    expect(languageTag('ar-EG-u-nu-latn')).toBe('ar-EG')
    expect(languageTag('de-DE-u-fw-mon-x-private')).toBe('de-DE')
    expect(languageTag('sl-rozaj-biske')).toBe('sl-rozaj-biske')
    for (const bad of ['', 'e', 'english!', 'x-private', '../en', 'en_US', 'en--US', 'a'.repeat(70), 7, null]) expect(languageTag(bad), String(bad)).toBeNull()
  })

  it('an Android tag with regional preferences reaches Google trimmed, not refused', () => {
    const drive = { origin: { location: { latLng: { latitude: 40, longitude: -73 } } }, destination: { location: { latLng: { latitude: 40.1, longitude: -73 } } }, travelMode: 'DRIVE', fieldMask: 'routes.duration', languageCode: 'en-US-u-fw-mon' }
    const built = buildRoutes(drive)
    expect(built.ok).toBe(true)
    if (built.ok) expect(JSON.parse(built.body!).languageCode).toBe('en-US')
    const details = buildDetails({ placeId: 'ChIJOwg_06VPwokRYv534QaPC8g', fieldMask: 'id', languageCode: 'es-419-u-ca-gregory' })
    expect(details.ok && details.target).toContain('languageCode=es-419')
  })
})
