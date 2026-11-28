// Pure pieces of the Google proxy: field masks, cache rules, limits and request parsing.
// No Deno or network APIs here, so Vitest can check them (policy.test.ts).

// Place Details for the place panel. Details is a separate SKU from Text Search; reviews and
// editorialSummary make it Enterprise + Atmosphere, which the panel's Reviews tab needs.
export const DETAIL_FIELDS = [
  'id', 'displayName', 'primaryTypeDisplayName', 'formattedAddress', 'location',
  'internationalPhoneNumber', 'websiteUri', 'rating', 'userRatingCount', 'priceLevel',
  'businessStatus', 'currentOpeningHours', 'photos', 'reviews', 'editorialSummary', 'googleMapsUri',
].join(',')

// Text Search that returns place ids only: the free "IDs Only" SKU. Never add fields here; any
// other field moves every place lookup to a paid Text Search SKU.
export const SEARCH_ID_FIELDS = 'places.id'

// Lists and guide shelves: Pro fields only (no rating, price or hours, which are Enterprise).
export const LIST_FIELDS = ['id', 'displayName', 'formattedAddress', 'shortFormattedAddress', 'location', 'photos', 'primaryTypeDisplayName']
  .map((f) => `places.${f}`).join(',')

const ENTERPRISE_OR_ATMOSPHERE = ['rating', 'userRatingCount', 'priceLevel', 'currentOpeningHours', 'regularOpeningHours', 'reviews', 'editorialSummary', 'websiteUri', 'internationalPhoneNumber']
/** Whether a field mask asks for anything above the Pro tier (used by tests to keep masks honest). */
export function hasEnterpriseFields(mask: string): boolean {
  return mask.split(',').some((f) => ENTERPRISE_OR_ATMOSPHERE.some((e) => f === e || f === `places.${e}` || f.startsWith(`${e}.`) || f.startsWith(`places.${e}.`)))
}

export type Route = 'search' | 'list' | 'nearby' | 'photo' | 'transit'

const DAY = 86_400
/**
 * How long the server may keep each route's result, in seconds. Google's terms (Maps Platform
 * Terms 3.2.3, Places policies) allow caching place ids indefinitely and coordinates for up to
 * 30 days, and nothing else: names, addresses, photos and photo URIs have no caching allowance.
 * So only the query → place id step of /places/search is cached; the rest is 0 (never stored).
 * Raise a value only if Google's terms change to allow it.
 */
export const CACHE_TTL_SECONDS: Record<Route, number> = {
  search: 30 * DAY, // the place id only (exempt); details are fetched fresh
  list: 0,
  nearby: 0,
  photo: 0,
  transit: 0,
}

/** Billed Google calls each route makes (the id-only Text Search is free and not counted). */
export const BILLED_CALLS: Record<Route, number> = { search: 1, list: 1, nearby: 1, photo: 1, transit: 1 }

export interface Limits {
  disabled: boolean
  perIpPerMinute: number
  dailyCap: number
}

function positiveInt(v: string | undefined, fallback: number): number {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/** Limits from the environment. GOOGLE_DISABLED=1 (or true) is the kill switch. */
export function limitsFrom(env: (name: string) => string | undefined): Limits {
  return {
    disabled: /^(1|true|yes|on)$/i.test(env('GOOGLE_DISABLED')?.trim() ?? ''),
    perIpPerMinute: positiveInt(env('GOOGLE_IP_PER_MINUTE'), 120),
    dailyCap: positiveInt(env('GOOGLE_DAILY_CAP'), 1500),
  }
}

/** Production allows only the web app. Local `supabase functions serve` can set ALLOWED_ORIGINS. */
export const DEFAULT_ORIGINS = ['https://app.kovamaps.com']
export function allowedOrigins(value: string | undefined): string[] {
  const list = (value ?? '').split(',').map((s) => s.trim()).filter((s) => /^https?:\/\/[^/\s]+$/.test(s))
  return list.length ? list : DEFAULT_ORIGINS
}

/** The caller's IP as Supabase's edge forwards it. Only used hashed, as a rate-limit bucket. */
export function clientIp(headers: Headers): string {
  const forwarded = headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  return forwarded || headers.get('cf-connecting-ip')?.trim() || headers.get('x-real-ip')?.trim() || 'unknown'
}

export async function sha256(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Cache key for a place lookup: the trimmed query and the bias point to ~11 m. */
export function searchCacheKey(query: string, near?: { latitude: number; longitude: number } | null): Promise<string> {
  const point = near && Number.isFinite(near.latitude) && Number.isFinite(near.longitude)
    ? [Number(near.latitude.toFixed(4)), Number(near.longitude.toFixed(4))]
    : null
  return sha256(JSON.stringify(['search', query.trim().replace(/\s+/g, ' ').toLowerCase(), point]))
}

/** A Google place id as returned by Text Search; anything else is not used in a URL. */
export function isPlaceId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{10,300}$/.test(id)
}
