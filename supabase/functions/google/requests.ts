// Request builders for the routes iOS and Android use (supabase/functions/google/README.md). Each takes the
// caller's JSON body, refuses anything outside the contract, and rebuilds the Google request from
// the allowed fields only, so a caller can never pick the upstream host, path, SKU-raising options
// or fields beyond the route's allowlist. Pure: no Deno or network APIs (requests.test.ts).

import { asObject, isLatLng, isPlaceId, isPlaceTypes, isTimestamp, type Sku } from './policy.ts'

export interface Built {
  ok: true
  target: string
  method: 'GET' | 'POST'
  body?: string
  fieldMask?: string
  /** What the call bills; null for the free id-only Text Search. */
  sku: Sku | null
  /** Key and app headers: 'maps' for Places/Routes, 'gemini' for the Gemini API. */
  api: 'maps' | 'gemini'
  /** Shape check for a successful reply. */
  list?: 'places' | 'routes'
  /** Gemini: the output cap sent upstream. */
  maxOutputTokens?: number
}
export interface Invalid { ok: false; error: string }
export type BuildResult = Built | Invalid

const bad = (error: string): Invalid => ({ ok: false, error })

/** Every key of `o` is in `allowed`. */
function onlyKeys(o: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) return k
  return null
}

const isBool = (v: unknown): v is boolean => typeof v === 'boolean'
const isInt = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max
/**
 * A BCP-47 tag as clients send it, reduced to what Google uses: language, script, region and
 * variants. Extensions and private use (`-u-…`, `-t-…`, `-x-…`, as Android's
 * `Locale.toLanguageTag()` adds for regional preferences) are dropped rather than refused, so
 * `en-US-u-mu-celsius` becomes `en-US`. Null when it isn't a language tag at all.
 */
export function languageTag(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 64 || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,15}$/.test(v)) return null
  const parts = v.split('-')
  const cut = parts.findIndex((p, i) => i > 0 && p.length === 1)
  const kept = cut === -1 ? parts : parts.slice(0, cut)
  return kept.join('-').slice(0, 35).replace(/-+$/, '')
}
export const isLanguageCode = (v: unknown): v is string => languageTag(v) !== null
export const isRegionCode = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z]{2}$/.test(v)
const isSessionToken = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v)

/** `{ circle: { center: LatLng, radius } }` with 0 < radius ≤ 50 km, rebuilt. */
function circle(v: unknown): { circle: { center: { latitude: number; longitude: number }; radius: number } } | null {
  const o = asObject(v)
  if (!o || onlyKeys(o, ['circle'])) return null
  const c = asObject(o.circle)
  if (!c || onlyKeys(c, ['center', 'radius'])) return null
  if (!isLatLng(c.center) || onlyKeys(c.center as unknown as Record<string, unknown>, ['latitude', 'longitude'])) return null
  if (typeof c.radius !== 'number' || !Number.isFinite(c.radius) || c.radius <= 0 || c.radius > 50_000) return null
  return { circle: { center: { latitude: c.center.latitude, longitude: c.center.longitude }, radius: c.radius } }
}

/** `{ location: { latLng: LatLng } }`, rebuilt. */
function waypoint(v: unknown): { location: { latLng: { latitude: number; longitude: number } } } | null {
  const o = asObject(v)
  if (!o || onlyKeys(o, ['location'])) return null
  const l = asObject(o.location)
  if (!l || onlyKeys(l, ['latLng'])) return null
  const p = l.latLng
  if (!isLatLng(p) || onlyKeys(p as unknown as Record<string, unknown>, ['latitude', 'longitude'])) return null
  return { location: { latLng: { latitude: p.latitude, longitude: p.longitude } } }
}

// ── Places field masks ────────────────────────────────────────────────────────────────────────

/**
 * Billing tier of each Places field (Places API New SKUs): 0 IDs only, 1 Essentials, 2 Pro,
 * 3 Enterprise, 4 Enterprise + Atmosphere. Only fields on a route's allowlist are listed.
 */
export const PLACE_FIELD_TIER: Record<string, number> = {
  id: 0, name: 0, photos: 0,
  formattedAddress: 1, shortFormattedAddress: 1, location: 1, types: 1,
  displayName: 2, primaryType: 2, primaryTypeDisplayName: 2, businessStatus: 2, googleMapsUri: 2,
  currentOpeningHours: 3, 'currentOpeningHours.openNow': 3, 'currentOpeningHours.periods': 3, regularOpeningHours: 3,
  internationalPhoneNumber: 3, nationalPhoneNumber: 3, priceLevel: 3, priceRange: 3, rating: 3, userRatingCount: 3, websiteUri: 3,
  reviews: 4, editorialSummary: 4, paymentOptions: 4, goodForChildren: 4, restroom: 4, outdoorSeating: 4,
  servesVegetarianFood: 4, takeout: 4, delivery: 4, dineIn: 4,
}

/** Fields Text Search and Nearby Search may ask for (sent with the `places.` prefix). */
export const SEARCH_MASK_ALLOW = [
  'id', 'name', 'displayName', 'primaryTypeDisplayName', 'primaryType', 'types', 'formattedAddress', 'shortFormattedAddress',
  'location', 'photos', 'businessStatus', 'rating', 'userRatingCount', 'priceLevel', 'currentOpeningHours',
  'currentOpeningHours.openNow', 'currentOpeningHours.periods', 'googleMapsUri',
] as const

/** Fields Place Details may ask for (no prefix). */
export const DETAILS_MASK_ALLOW = [
  'id', 'name', 'displayName', 'primaryTypeDisplayName', 'primaryType', 'types', 'formattedAddress', 'shortFormattedAddress',
  'location', 'internationalPhoneNumber', 'nationalPhoneNumber', 'websiteUri', 'rating', 'userRatingCount', 'priceLevel',
  'priceRange', 'businessStatus', 'currentOpeningHours', 'regularOpeningHours', 'photos', 'reviews', 'editorialSummary',
  'googleMapsUri', 'paymentOptions', 'goodForChildren', 'restroom', 'outdoorSeating', 'servesVegetarianFood', 'takeout',
  'delivery', 'dineIn',
] as const

export const ROUTES_MASK_ALLOW = [
  'routes.duration', 'routes.staticDuration', 'routes.distanceMeters', 'routes.description', 'routes.routeLabels',
  'routes.warnings', 'routes.polyline.encodedPolyline', 'routes.legs.duration', 'routes.legs.distanceMeters',
  'routes.legs.polyline.encodedPolyline', 'routes.legs.steps.distanceMeters', 'routes.legs.steps.staticDuration',
  'routes.legs.steps.polyline.encodedPolyline', 'routes.legs.steps.navigationInstruction', 'routes.legs.steps.travelMode',
  'routes.legs.steps.transitDetails', 'routes.travelAdvisory.speedReadingIntervals', 'routes.travelAdvisory.transitFare',
] as const

/**
 * A comma-separated field mask whose every field is in `allow` (after removing `prefix`), with no
 * wildcards or duplicates. Returns the bare field names, or null.
 */
export function parseMask(mask: unknown, allow: readonly string[], prefix = ''): string[] | null {
  if (typeof mask !== 'string' || mask.length === 0 || mask.length > 2000) return null
  const fields = mask.split(',')
  if (fields.length > 40 || new Set(fields).size !== fields.length) return null
  const bare: string[] = []
  for (const f of fields) {
    if (prefix && !f.startsWith(prefix)) return null
    const name = f.slice(prefix.length)
    if (!allow.includes(name)) return null
    bare.push(name)
  }
  return bare
}

const tierOf = (fields: string[]) => Math.max(0, ...fields.map((f) => PLACE_FIELD_TIER[f] ?? 4))

/** The SKU a Text Search / Nearby Search / Details call with these fields bills. */
export function placesSku(kind: 'text' | 'nearby' | 'details', fields: string[]): Sku | null {
  const tier = tierOf(fields)
  if (kind === 'details') return (['detailsEssentials', 'detailsEssentials', 'detailsPro', 'detailsEnterprise', 'detailsAtmosphere'] as const)[tier]
  // Text Search with ids (and resource names) only is the free "IDs Only" SKU; anything else is Pro or above.
  if (kind === 'text' && fields.every((f) => f === 'id' || f === 'name')) return null
  const t = Math.max(2, tier)
  return kind === 'text'
    ? (['textPro', 'textPro', 'textPro', 'textEnterprise', 'textAtmosphere'] as const)[t]
    : (['nearbyPro', 'nearbyPro', 'nearbyPro', 'nearbyEnterprise', 'nearbyAtmosphere'] as const)[t]
}

// ── Places ─────────────────────────────────────────────────────────────────────────────────────

const PLACES = 'https://places.googleapis.com/v1'

export const AUTOCOMPLETE_FIELDS = ['placeId', 'text', 'structuredFormat', 'types', 'distanceMeters']
  .map((f) => `suggestions.placePrediction.${f}`).join(',')

export function buildAutocomplete(b: Record<string, unknown>): BuildResult {
  const extra = onlyKeys(b, ['input', 'locationBias', 'origin', 'sessionToken', 'includedPrimaryTypes', 'includedRegionCodes', 'languageCode', 'regionCode'])
  if (extra) return bad(`unknown field ${extra}`)
  if (typeof b.input !== 'string' || !b.input.trim() || b.input.length > 200) return bad('input must be 1-200 characters')
  const out: Record<string, unknown> = { input: b.input }
  if (b.locationBias !== undefined) {
    const c = circle(b.locationBias)
    if (!c) return bad('locationBias must be a circle')
    out.locationBias = c
  }
  if (b.origin !== undefined) {
    if (!isLatLng(b.origin) || onlyKeys(b.origin as unknown as Record<string, unknown>, ['latitude', 'longitude'])) return bad('origin must be a latitude/longitude')
    out.origin = { latitude: b.origin.latitude, longitude: b.origin.longitude }
  }
  if (b.sessionToken !== undefined) {
    if (!isSessionToken(b.sessionToken)) return bad('bad sessionToken')
    out.sessionToken = b.sessionToken
  }
  if (b.includedPrimaryTypes !== undefined) {
    if (!isPlaceTypes(b.includedPrimaryTypes) || b.includedPrimaryTypes.length > 5) return bad('includedPrimaryTypes: 1-5 place types')
    out.includedPrimaryTypes = b.includedPrimaryTypes
  }
  if (b.includedRegionCodes !== undefined) {
    const r = b.includedRegionCodes
    if (!Array.isArray(r) || r.length === 0 || r.length > 15 || !r.every(isRegionCode)) return bad('includedRegionCodes: 1-15 region codes')
    out.includedRegionCodes = r
  }
  if (b.languageCode !== undefined) {
    if (!isLanguageCode(b.languageCode)) return bad('bad languageCode')
    out.languageCode = languageTag(b.languageCode)
  }
  if (b.regionCode !== undefined) {
    if (!isRegionCode(b.regionCode)) return bad('bad regionCode')
    out.regionCode = b.regionCode
  }
  return { ok: true, target: `${PLACES}/places:autocomplete`, method: 'POST', body: JSON.stringify(out), fieldMask: AUTOCOMPLETE_FIELDS, sku: 'autocomplete', api: 'maps' }
}

export function buildTextSearch(b: Record<string, unknown>): BuildResult {
  const extra = onlyKeys(b, ['textQuery', 'fieldMask', 'locationBias', 'maxResultCount', 'pageSize', 'languageCode', 'regionCode', 'rankPreference'])
  if (extra) return bad(`unknown field ${extra}`)
  if (typeof b.textQuery !== 'string' || !b.textQuery.trim() || b.textQuery.length > 300) return bad('textQuery must be 1-300 characters')
  const fields = parseMask(b.fieldMask, SEARCH_MASK_ALLOW, 'places.')
  if (!fields) return bad('fieldMask has a field this route does not allow')
  const out: Record<string, unknown> = { textQuery: b.textQuery }
  if (b.locationBias !== undefined) {
    const c = circle(b.locationBias)
    if (!c) return bad('locationBias must be a circle')
    out.locationBias = c
  }
  for (const k of ['maxResultCount', 'pageSize'] as const) {
    if (b[k] === undefined) continue
    if (!isInt(b[k], 1, 20)) return bad(`${k} must be 1-20`)
    out[k] = b[k]
  }
  if (b.languageCode !== undefined) {
    if (!isLanguageCode(b.languageCode)) return bad('bad languageCode')
    out.languageCode = languageTag(b.languageCode)
  }
  if (b.regionCode !== undefined) {
    if (!isRegionCode(b.regionCode)) return bad('bad regionCode')
    out.regionCode = b.regionCode
  }
  if (b.rankPreference !== undefined) {
    if (b.rankPreference !== 'RELEVANCE' && b.rankPreference !== 'DISTANCE') return bad('bad rankPreference')
    out.rankPreference = b.rankPreference
  }
  return { ok: true, target: `${PLACES}/places:searchText`, method: 'POST', body: JSON.stringify(out), fieldMask: fields.map((f) => `places.${f}`).join(','), sku: placesSku('text', fields), api: 'maps', list: 'places' }
}

export function buildNearbySearch(b: Record<string, unknown>): BuildResult {
  const extra = onlyKeys(b, ['includedTypes', 'includedPrimaryTypes', 'fieldMask', 'locationRestriction', 'maxResultCount', 'rankPreference', 'languageCode', 'regionCode'])
  if (extra) return bad(`unknown field ${extra}`)
  const hasTypes = b.includedTypes !== undefined
  const hasPrimary = b.includedPrimaryTypes !== undefined
  if (hasTypes === hasPrimary) return bad('exactly one of includedTypes or includedPrimaryTypes')
  const types = hasTypes ? b.includedTypes : b.includedPrimaryTypes
  if (!isPlaceTypes(types)) return bad('1-10 place types required')
  const fields = parseMask(b.fieldMask, SEARCH_MASK_ALLOW, 'places.')
  if (!fields) return bad('fieldMask has a field this route does not allow')
  const area = circle(b.locationRestriction)
  if (!area) return bad('locationRestriction must be a circle')
  const out: Record<string, unknown> = { [hasTypes ? 'includedTypes' : 'includedPrimaryTypes']: types, locationRestriction: area }
  if (b.maxResultCount !== undefined) {
    if (!isInt(b.maxResultCount, 1, 20)) return bad('maxResultCount must be 1-20')
    out.maxResultCount = b.maxResultCount
  }
  if (b.rankPreference !== undefined) {
    if (b.rankPreference !== 'POPULARITY' && b.rankPreference !== 'DISTANCE') return bad('bad rankPreference')
    out.rankPreference = b.rankPreference
  }
  if (b.languageCode !== undefined) {
    if (!isLanguageCode(b.languageCode)) return bad('bad languageCode')
    out.languageCode = languageTag(b.languageCode)
  }
  if (b.regionCode !== undefined) {
    if (!isRegionCode(b.regionCode)) return bad('bad regionCode')
    out.regionCode = b.regionCode
  }
  return { ok: true, target: `${PLACES}/places:searchNearby`, method: 'POST', body: JSON.stringify(out), fieldMask: fields.map((f) => `places.${f}`).join(','), sku: placesSku('nearby', fields), api: 'maps', list: 'places' }
}

export function buildDetails(b: Record<string, unknown>): BuildResult {
  const extra = onlyKeys(b, ['placeId', 'fieldMask', 'languageCode', 'regionCode', 'sessionToken'])
  if (extra) return bad(`unknown field ${extra}`)
  if (!isPlaceId(b.placeId)) return bad('bad placeId')
  const fields = parseMask(b.fieldMask, DETAILS_MASK_ALLOW)
  if (!fields) return bad('fieldMask has a field this route does not allow')
  const query = new URLSearchParams()
  if (b.languageCode !== undefined) {
    if (!isLanguageCode(b.languageCode)) return bad('bad languageCode')
    query.set('languageCode', languageTag(b.languageCode)!)
  }
  if (b.regionCode !== undefined) {
    if (!isRegionCode(b.regionCode)) return bad('bad regionCode')
    query.set('regionCode', b.regionCode)
  }
  if (b.sessionToken !== undefined) {
    if (!isSessionToken(b.sessionToken)) return bad('bad sessionToken')
    query.set('sessionToken', b.sessionToken)
  }
  const qs = query.toString()
  return { ok: true, target: `${PLACES}/places/${encodeURIComponent(b.placeId)}${qs ? `?${qs}` : ''}`, method: 'GET', fieldMask: fields.join(','), sku: placesSku('details', fields), api: 'maps' }
}

// ── Routes ─────────────────────────────────────────────────────────────────────────────────────

const TRAVEL_MODES = ['DRIVE', 'WALK', 'BICYCLE', 'TRANSIT']
const TRANSIT_MODES = ['BUS', 'SUBWAY', 'TRAIN', 'LIGHT_RAIL', 'RAIL']

export function buildRoutes(b: Record<string, unknown>): BuildResult {
  const extra = onlyKeys(b, [
    'origin', 'destination', 'intermediates', 'travelMode', 'fieldMask', 'computeAlternativeRoutes', 'polylineQuality',
    'languageCode', 'units', 'routingPreference', 'extraComputations', 'routeModifiers', 'departureTime', 'arrivalTime',
    'transitPreferences',
  ])
  if (extra) return bad(`unknown field ${extra}`)
  const origin = waypoint(b.origin)
  const destination = waypoint(b.destination)
  if (!origin || !destination) return bad('origin and destination must be { location: { latLng } }')
  if (typeof b.travelMode !== 'string' || !TRAVEL_MODES.includes(b.travelMode)) return bad('bad travelMode')
  const mode = b.travelMode
  const mask = parseMask(b.fieldMask, ROUTES_MASK_ALLOW)
  if (!mask) return bad('fieldMask has a field this route does not allow')
  const out: Record<string, unknown> = { origin, destination, travelMode: mode }
  let tier = 0 // 0 Essentials, 1 Pro, 2 Enterprise

  if (b.intermediates !== undefined) {
    if (!Array.isArray(b.intermediates) || b.intermediates.length > 10) return bad('intermediates: at most 10')
    const stops = b.intermediates.map(waypoint)
    if (stops.some((s) => !s)) return bad('intermediates must be { location: { latLng } }')
    if (stops.length) out.intermediates = stops
  }
  if (b.computeAlternativeRoutes !== undefined) {
    if (!isBool(b.computeAlternativeRoutes)) return bad('computeAlternativeRoutes must be true or false')
    out.computeAlternativeRoutes = b.computeAlternativeRoutes
  }
  if (b.polylineQuality !== undefined) {
    if (b.polylineQuality !== 'HIGH_QUALITY' && b.polylineQuality !== 'OVERVIEW') return bad('bad polylineQuality')
    out.polylineQuality = b.polylineQuality
  }
  if (b.languageCode !== undefined) {
    if (!isLanguageCode(b.languageCode)) return bad('bad languageCode')
    out.languageCode = languageTag(b.languageCode)
  }
  if (b.units !== undefined) {
    if (b.units !== 'METRIC' && b.units !== 'IMPERIAL') return bad('bad units')
    out.units = b.units
  }
  const driveOnly = ['routingPreference', 'extraComputations', 'routeModifiers'] as const
  for (const k of driveOnly) if (b[k] !== undefined && mode !== 'DRIVE') return bad(`${k} is for DRIVE only`)
  if (b.routingPreference !== undefined) {
    if (!['TRAFFIC_UNAWARE', 'TRAFFIC_AWARE', 'TRAFFIC_AWARE_OPTIMAL'].includes(b.routingPreference as string)) return bad('bad routingPreference')
    out.routingPreference = b.routingPreference
    if (b.routingPreference === 'TRAFFIC_AWARE') tier = Math.max(tier, 1)
    if (b.routingPreference === 'TRAFFIC_AWARE_OPTIMAL') tier = 2
  }
  if (b.extraComputations !== undefined) {
    const e = b.extraComputations
    if (!Array.isArray(e) || e.length > 1 || !e.every((x) => x === 'TRAFFIC_ON_POLYLINE')) return bad('extraComputations: only TRAFFIC_ON_POLYLINE')
    if (e.length) {
      out.extraComputations = e
      tier = 2 // traffic on polyline: priced as Enterprise (the higher where uncertain)
    }
  }
  if (b.routeModifiers !== undefined) {
    const m = asObject(b.routeModifiers)
    if (!m || onlyKeys(m, ['avoidTolls', 'avoidHighways', 'avoidFerries']) || !Object.values(m).every(isBool)) return bad('bad routeModifiers')
    out.routeModifiers = { ...m }
    if (Object.values(m).some(Boolean)) tier = Math.max(tier, 1)
  }
  if (b.arrivalTime !== undefined && mode !== 'TRANSIT') return bad('arrivalTime is for TRANSIT only')
  if (b.transitPreferences !== undefined && mode !== 'TRANSIT') return bad('transitPreferences is for TRANSIT only')
  if (b.departureTime !== undefined && b.arrivalTime !== undefined) return bad('not both departureTime and arrivalTime')
  for (const k of ['departureTime', 'arrivalTime'] as const) {
    if (b[k] === undefined) continue
    if (!isTimestamp(b[k])) return bad('times must be RFC 3339 timestamps')
    out[k] = b[k]
  }
  if (b.transitPreferences !== undefined) {
    const p = asObject(b.transitPreferences)
    if (!p || onlyKeys(p, ['routingPreference', 'allowedTravelModes'])) return bad('bad transitPreferences')
    const tp: Record<string, unknown> = {}
    if (p.routingPreference !== undefined) {
      if (p.routingPreference !== 'LESS_WALKING' && p.routingPreference !== 'FEWER_TRANSFERS') return bad('bad transit routingPreference')
      tp.routingPreference = p.routingPreference
    }
    if (p.allowedTravelModes !== undefined) {
      const a = p.allowedTravelModes
      if (!Array.isArray(a) || a.length === 0 || a.length > 5 || !a.every((x) => TRANSIT_MODES.includes(x as string))) return bad('bad allowedTravelModes')
      tp.allowedTravelModes = a
    }
    out.transitPreferences = tp
  }
  // Transit routes carry transit details, which Google may bill above Essentials: reserve Pro.
  if (mode === 'TRANSIT') tier = Math.max(tier, 1)
  const sku = (['routesEssentials', 'routesPro', 'routesEnterprise'] as const)[tier]
  return { ok: true, target: 'https://routes.googleapis.com/directions/v2:computeRoutes', method: 'POST', body: JSON.stringify(out), fieldMask: mask.join(','), sku, api: 'maps', list: 'routes' }
}

// ── Gemini ─────────────────────────────────────────────────────────────────────────────────────

export const DEFAULT_GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.1-flash-lite']
export const GEMINI_MAX_BODY_BYTES = 128 * 1024
const FN_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/

function part(v: unknown): Record<string, unknown> | null {
  const p = asObject(v)
  if (!p || onlyKeys(p, ['text', 'functionCall', 'functionResponse', 'thoughtSignature', 'thought'])) return null
  if (p.thoughtSignature !== undefined && (typeof p.thoughtSignature !== 'string' || p.thoughtSignature.length > 32_768)) return null
  if (p.thought !== undefined && !isBool(p.thought)) return null
  const kinds = ['text', 'functionCall', 'functionResponse'].filter((k) => p[k] !== undefined)
  if (kinds.length !== 1) return null
  const out: Record<string, unknown> = {}
  if (p.text !== undefined) {
    if (typeof p.text !== 'string') return null
    out.text = p.text
  }
  if (p.functionCall !== undefined) {
    const c = asObject(p.functionCall)
    if (!c || onlyKeys(c, ['name', 'args', 'id']) || typeof c.name !== 'string' || !FN_NAME.test(c.name)) return null
    if (c.args !== undefined && !asObject(c.args)) return null
    if (c.id !== undefined && (typeof c.id !== 'string' || c.id.length > 128)) return null
    out.functionCall = { name: c.name, args: c.args ?? {}, ...(c.id !== undefined ? { id: c.id } : {}) }
  }
  if (p.functionResponse !== undefined) {
    const r = asObject(p.functionResponse)
    if (!r || onlyKeys(r, ['name', 'response', 'id']) || typeof r.name !== 'string' || !FN_NAME.test(r.name) || !asObject(r.response)) return null
    if (r.id !== undefined && (typeof r.id !== 'string' || r.id.length > 128)) return null
    out.functionResponse = { name: r.name, response: r.response, ...(r.id !== undefined ? { id: r.id } : {}) }
  }
  if (p.thoughtSignature !== undefined) out.thoughtSignature = p.thoughtSignature
  if (p.thought !== undefined) out.thought = p.thought
  return out
}

/** `{ parts: [{ text }] }` for a system instruction: text parts only. */
function systemInstruction(v: unknown): Record<string, unknown> | null {
  const o = asObject(v)
  if (!o || onlyKeys(o, ['parts', 'role'])) return null
  if (!Array.isArray(o.parts) || o.parts.length < 1 || o.parts.length > 10) return null
  const parts = o.parts.map((x) => {
    const p = asObject(x)
    return p && !onlyKeys(p, ['text']) && typeof p.text === 'string' ? { text: p.text } : null
  })
  return parts.every(Boolean) ? { parts } : null
}

export function buildGemini(b: Record<string, unknown>, models: readonly string[], maxOutputTokens: number, maxThinkingTokens = 8192): BuildResult {
  const extra = onlyKeys(b, ['model', 'system_instruction', 'systemInstruction', 'contents', 'tools', 'generationConfig'])
  if (extra) return bad(`unknown field ${extra}`)
  if (typeof b.model !== 'string' || !models.includes(b.model) || !/^[a-z0-9.-]{1,64}$/.test(b.model)) return bad('model not allowed')
  const out: Record<string, unknown> = {}
  if (b.system_instruction !== undefined && b.systemInstruction !== undefined) return bad('one system instruction')
  const sys = b.system_instruction ?? b.systemInstruction
  if (sys !== undefined) {
    const s = systemInstruction(sys)
    if (!s) return bad('bad system instruction')
    out.system_instruction = s
  }
  if (!Array.isArray(b.contents) || b.contents.length < 1 || b.contents.length > 40) return bad('contents: 1-40 entries')
  const contents = []
  for (const c of b.contents) {
    const o = asObject(c)
    if (!o || onlyKeys(o, ['role', 'parts']) || (o.role !== 'user' && o.role !== 'model')) return bad('bad content role')
    if (!Array.isArray(o.parts) || o.parts.length < 1 || o.parts.length > 20) return bad('parts: 1-20 per content')
    const parts = o.parts.map(part)
    if (parts.some((p) => !p)) return bad('a part must be text, functionCall or functionResponse')
    contents.push({ role: o.role, parts })
  }
  out.contents = contents
  if (b.tools !== undefined) {
    if (!Array.isArray(b.tools) || b.tools.length > 1) return bad('tools: at most one functionDeclarations entry')
    if (b.tools.length) {
      const t = asObject(b.tools[0])
      if (!t || onlyKeys(t, ['functionDeclarations']) || !Array.isArray(t.functionDeclarations)) return bad('only functionDeclarations tools')
      const decls = t.functionDeclarations
      if (decls.length < 1 || decls.length > 32) return bad('1-32 function declarations')
      const clean = []
      for (const d of decls) {
        const o = asObject(d)
        if (!o || onlyKeys(o, ['name', 'description', 'parameters']) || typeof o.name !== 'string' || !FN_NAME.test(o.name)) return bad('bad function declaration')
        if (o.description !== undefined && (typeof o.description !== 'string' || o.description.length > 2000)) return bad('bad function description')
        if (o.parameters !== undefined && !asObject(o.parameters)) return bad('bad function parameters')
        clean.push({ name: o.name, ...(o.description !== undefined ? { description: o.description } : {}), ...(o.parameters !== undefined ? { parameters: o.parameters } : {}) })
      }
      out.tools = [{ functionDeclarations: clean }]
    }
  }
  const gen: Record<string, unknown> = { maxOutputTokens }
  if (b.generationConfig !== undefined) {
    const g = asObject(b.generationConfig)
    if (!g || onlyKeys(g, ['temperature', 'maxOutputTokens'])) return bad('generationConfig: temperature and maxOutputTokens only')
    if (g.temperature !== undefined) {
      if (typeof g.temperature !== 'number' || !(g.temperature >= 0 && g.temperature <= 2)) return bad('temperature must be 0-2')
      gen.temperature = g.temperature
    }
    if (g.maxOutputTokens !== undefined) {
      if (!isInt(g.maxOutputTokens, 1, 1_000_000)) return bad('bad maxOutputTokens')
      gen.maxOutputTokens = Math.min(g.maxOutputTokens as number, maxOutputTokens)
    }
  }
  // Thinking is capped explicitly, so the reservation (input + output cap + this allowance) is a
  // real upper bound on what the call can bill.
  gen.thinkingConfig = { thinkingBudget: maxThinkingTokens }
  out.generationConfig = gen
  return {
    ok: true,
    target: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(b.model)}:generateContent`,
    method: 'POST',
    body: JSON.stringify(out),
    sku: 'gemini',
    api: 'gemini',
    maxOutputTokens: gen.maxOutputTokens as number,
  }
}
