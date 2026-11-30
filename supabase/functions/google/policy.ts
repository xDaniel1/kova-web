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
export const LIST_FIELDS = ['id', 'displayName', 'formattedAddress', 'shortFormattedAddress', 'location', 'photos', 'primaryTypeDisplayName', 'businessStatus']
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

/**
 * What one Google call on each route costs, in mills (thousandths of a US dollar), which is the
 * list price per 1,000 calls above the free tier. Spend limits are counted in these units, so the
 * daily budget is in dollars rather than a call count that means different money per SKU.
 */
export const COST_MILLS = {
  details: 25, // Place Details Enterprise + Atmosphere (reviews, editorialSummary)
  photo: 7, // Place Details Photos
  list: 32, // Text Search Pro
  nearby: 32, // Nearby Search Pro
  transit: 5, // Routes: Compute Routes Essentials
} as const
export type Sku = keyof typeof COST_MILLS

export interface Limits {
  disabled: boolean
  perIpPerMinute: number
  /** All callers together, per UTC day, in mills. */
  dailyBudgetMills: number
  /** One caller IP, per UTC day, in mills: so one script can't spend the whole day's budget. */
  ipDailyBudgetMills: number
}

function positive(v: string | undefined, fallback: number): number {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** Limits from the environment. GOOGLE_DISABLED=1 (or true) is the kill switch. */
export function limitsFrom(env: (name: string) => string | undefined): Limits {
  return {
    disabled: /^(1|true|yes|on)$/i.test(env('GOOGLE_DISABLED')?.trim() ?? ''),
    perIpPerMinute: Math.floor(positive(env('GOOGLE_IP_PER_MINUTE'), 120)),
    dailyBudgetMills: Math.round(positive(env('GOOGLE_DAILY_BUDGET_USD'), 20) * 1000),
    ipDailyBudgetMills: Math.round(positive(env('GOOGLE_IP_DAILY_BUDGET_USD'), 3) * 1000),
  }
}

/** Seconds until the daily budgets reset (UTC midnight), for Retry-After. */
export function secondsToUtcMidnight(now = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000))
}

/** Production allows only the web app. Local `supabase functions serve` can set ALLOWED_ORIGINS. */
export const DEFAULT_ORIGINS = ['https://app.kovamaps.com']
export function allowedOrigins(value: string | undefined): string[] {
  const list = (value ?? '').split(',').map((s) => s.trim()).filter((s) => /^https?:\/\/[^/\s]+$/.test(s))
  return list.length ? list : DEFAULT_ORIGINS
}

/**
 * The caller's IP, only ever used hashed as a rate-limit bucket. With GOOGLE_IP_HEADER set, only
 * that header is used (pin it to the one the deployed ingress overwrites; see docs). Otherwise:
 * cf-connecting-ip, then x-real-ip, then the LAST x-forwarded-for entry, the one the nearest
 * proxy appended (a caller can only prepend entries, so the first one is never trusted).
 */
export function clientIp(headers: Headers, trusted?: string): { ip: string; source: string } {
  const last = (v: string | null) => v?.split(',').map((s) => s.trim()).filter(Boolean).pop()
  const sources: [string, string | undefined][] = trusted
    ? [[trusted, last(headers.get(trusted))]]
    : [['cf-connecting-ip', headers.get('cf-connecting-ip')?.trim()], ['x-real-ip', headers.get('x-real-ip')?.trim()], ['x-forwarded-for (last)', last(headers.get('x-forwarded-for'))]]
  for (const [source, ip] of sources) if (ip) return { ip: ipBucket(ip), source }
  return { ip: 'unknown', source: 'none' }
}

/**
 * The rate-limit bucket for an address. An IPv6 client normally owns a whole /64 and can pick a
 * new address per request, so IPv6 is bucketed by its /64 prefix; IPv4 by the address.
 */
export function ipBucket(raw: string): string {
  // Some proxies add the client's port: "203.0.113.9:51234", "[2001:db8::1]:443".
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/.exec(raw)
  if (v4) return v4[1]
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(raw)
  const ip = bracketed ? bracketed[1] : raw
  if (!ip.includes(':')) return ip
  const plain = ip.split('%')[0].toLowerCase()
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/.test(plain)) return plain.slice(7) // IPv4-mapped
  const [head, tail = ''] = plain.split('::')
  const left = head ? head.split(':') : []
  const right = plain.includes('::') ? (tail ? tail.split(':') : []) : []
  const groups = plain.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left
  return `${groups.slice(0, 4).map((g) => (parseInt(g || '0', 16) || 0).toString(16)).join(':')}::/64`
}

/** HMAC-SHA256 as hex. Caller IPs are bucketed with a secret key, so a stored bucket (or the
 *  X-Kova-Ip-Bucket tag) can't be turned back into an address by hashing every IPv4 address. */
export async function hmacHex(key: string, text: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(text)))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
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

/** A JSON request body that is an object (not null, an array or a primitive). */
export function asObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

export interface LatLng { latitude: number; longitude: number }
export function isLatLng(p: unknown): p is LatLng {
  const o = asObject(p)
  return !!o && typeof o.latitude === 'number' && typeof o.longitude === 'number'
    && Math.abs(o.latitude) <= 90 && Math.abs(o.longitude) <= 180
}

/** A text query worth sending: non-empty, at most 300 characters. */
export function isQuery(q: unknown): q is string {
  return typeof q === 'string' && q.trim().length > 0 && q.length <= 300
}

/** Google place types (e.g. "cafe", "tourist_attraction"): 1–10 of them. */
export function isPlaceTypes(t: unknown): t is string[] {
  return Array.isArray(t) && t.length > 0 && t.length <= 10 && t.every((x) => typeof x === 'string' && /^[a-z_]{1,64}$/.test(x))
}

/** The media URL for a photo resource name `places/{place}/photos/{photo}`, built from
 *  validated path segments so a name can't change the path or query sent to Google. */
export function photoMediaUrl(name: string, maxWidth: number): string | null {
  const m = /^places\/([A-Za-z0-9_-]{1,300})\/photos\/([A-Za-z0-9_-]{1,2000})$/.exec(name)
  if (!m) return null
  const query = new URLSearchParams({ maxWidthPx: String(maxWidth), skipHttpRedirect: 'true' })
  return `https://places.googleapis.com/v1/places/${encodeURIComponent(m[1])}/photos/${encodeURIComponent(m[2])}/media?${query}`
}

/** An absolute https URL with a host (a photo redirect target). */
export function isHttpsUrl(u: unknown): u is string {
  if (typeof u !== 'string') return false
  try {
    const url = new URL(u)
    return url.protocol === 'https:' && url.hostname.length > 0 && !url.username && !url.password
  } catch {
    return false
  }
}

/** An RFC 3339 timestamp with a time and zone, as Routes requires ("2026-11-28T09:00:00Z"),
 *  naming a real calendar date and time (no 30 February, no 25:00). */
export function isTimestamp(t: unknown): t is string {
  if (typeof t !== 'string') return false
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/.exec(t)
  if (!m) return false
  const [y, mo, d, hh, mm, ss] = m.slice(1, 7).map(Number)
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate() // day 0 of the next month
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth || hh > 23 || mm > 59 || ss > 59) return false
  return m[10] === undefined || (Number(m[10]) <= 23 && Number(m[11]) <= 59)
}

/** A Google place id as returned by Text Search; anything else is not used in a URL. */
export function isPlaceId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{10,300}$/.test(id)
}
