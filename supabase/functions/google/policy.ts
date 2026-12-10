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
  | 'autocomplete' | 'textsearch' | 'nearbysearch' | 'details' | 'routes' | 'gemini' | 'ticket' | 'bus'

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
  autocomplete: 0,
  textsearch: 0,
  nearbysearch: 0,
  details: 0,
  routes: 0,
  gemini: 0,
  ticket: 0,
  bus: 0, // not Google; shared in memory for 30 s (bustime.ts)
}

/**
 * What one Google call on each route costs, in mills (thousandths of a US dollar), which is the
 * list price per 1,000 calls above the free tier. Spend limits are counted in these units, so the
 * daily budget is in dollars rather than a call count that means different money per SKU.
 * Where a SKU's price isn't certain the higher one is used: overcounting only tightens a budget.
 */
export const COST_MILLS = {
  details: 25, // web place panel: Place Details Enterprise + Atmosphere (reviews, editorialSummary)
  photo: 7, // Place Details Photos
  list: 32, // Text Search Pro
  nearby: 32, // Nearby Search Pro
  transit: 10, // Routes: Compute Routes with transit details, priced as Pro (the higher of the two)
  // Mobile routes (requests.ts): priced by the field mask or options asked for.
  autocomplete: 3, // Autocomplete Requests (per request; sessions that end in Details are cheaper)
  detailsEssentials: 5,
  detailsPro: 17,
  detailsEnterprise: 20,
  detailsAtmosphere: 25,
  textPro: 32,
  textEnterprise: 35,
  textAtmosphere: 40,
  nearbyPro: 32,
  nearbyEnterprise: 35,
  nearbyAtmosphere: 40,
  routesEssentials: 5,
  routesPro: 10, // traffic-aware, route modifiers, transit (transit details)
  routesEnterprise: 15, // TRAFFIC_AWARE_OPTIMAL, traffic on polyline
  // Gemini: a nominal floor only. Each call reserves its own upper bound from the model's prices
  // and its token ceilings (geminiMaxMills), and gives back unused spend from the reply's usage.
  gemini: 10,
} as const
export type Sku = keyof typeof COST_MILLS

/**
 * Calls that cost the most: an anonymous caller gets only a small daily allowance of these per
 * network (GOOGLE_ANON_EXPENSIVE_DAILY_USD); signed-in users spend from their own budget.
 */
export const EXPENSIVE_SKUS: ReadonlySet<Sku> = new Set<Sku>([
  'details', 'detailsEnterprise', 'detailsAtmosphere', 'textEnterprise', 'textAtmosphere',
  'nearbyEnterprise', 'nearbyAtmosphere', 'routesPro', 'routesEnterprise', 'gemini',
])

/** Routes only signed-in (non-anonymous) users may call. */
export const SIGNED_IN_ONLY_SKUS: ReadonlySet<Sku> = new Set<Sku>(['gemini'])

export interface Limits {
  disabled: boolean
  perIpPerMinute: number
  /** Requests per IP per minute that carry a user session or photo ticket (a separate bucket from
   *  anonymous requests, so anonymous traffic can't lock signed-in users on that network out). */
  signedInIpPerMinute: number
  /** Auth lookups per IP per minute for tokens the proxy hasn't verified yet (new or made-up). */
  ipLookupsPerMinute: number
  /** MTA Bus Time requests per network per UTC day (GOOGLE_BUS_IP_DAILY), cached answers included. */
  busIpDaily: number
  /** MTA Bus Time calls the proxy makes upstream (cache misses), all networks together, per UTC day
   *  (GOOGLE_BUS_UPSTREAM_DAILY): many networks together can't spend the server key's MTA quota. */
  busUpstreamDaily: number
  /** One signed-in user, requests per minute. */
  perUserPerMinute: number
  /** All callers together, per UTC day, in mills. */
  dailyBudgetMills: number
  /** Anonymous callers from one IP, per UTC day, in mills: so one script can't spend the whole
   *  anonymous share. */
  ipDailyBudgetMills: number
  /** Signed-in users from one IP together, per UTC day, in mills. Separate from the anonymous
   *  per-IP bucket, so anonymous traffic on a shared network (carrier NAT, office Wi-Fi) can't use
   *  up signed-in users' spend there; it bounds a farm of accounts behind one address. */
  signedInIpDailyBudgetMills: number
  /** One signed-in user (JWT sub), per UTC day, in mills. */
  userDailyBudgetMills: number
  /** One install (x-kova-install) of an anonymous caller, per UTC day, in mills. Signed-in users
   *  are bounded by their user budget instead. */
  installDailyBudgetMills: number
  /** Expensive calls (EXPENSIVE_SKUS) by anonymous callers from one IP, per UTC day, in mills. */
  anonExpensiveDailyMills: number
  /** Share of the global budget only signed-in users may use (0–0.9). */
  signedInReservedShare: number
}

function positive(v: string | undefined, fallback: number): number {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function share(v: string | undefined, fallback: number): number {
  const n = Number(v)
  return v !== undefined && v.trim() !== '' && Number.isFinite(n) && n >= 0 && n <= 0.9 ? n : fallback
}

/** Limits from the environment. GOOGLE_DISABLED=1 (or true) is the kill switch. */
export function limitsFrom(env: (name: string) => string | undefined): Limits {
  const usd = (name: string, fallback: number) => Math.round(positive(env(name), fallback) * 1000)
  return {
    disabled: /^(1|true|yes|on)$/i.test(env('GOOGLE_DISABLED')?.trim() ?? ''),
    perIpPerMinute: Math.floor(positive(env('GOOGLE_IP_PER_MINUTE'), 120)),
    perUserPerMinute: Math.floor(positive(env('GOOGLE_USER_PER_MINUTE'), 120)),
    signedInIpPerMinute: Math.floor(positive(env('GOOGLE_SIGNED_IN_IP_PER_MINUTE'), 600)),
    ipLookupsPerMinute: Math.floor(positive(env('GOOGLE_IP_LOOKUPS_PER_MINUTE'), 60)),
    busIpDaily: Math.floor(positive(env('GOOGLE_BUS_IP_DAILY'), 2000)),
    busUpstreamDaily: Math.floor(positive(env('GOOGLE_BUS_UPSTREAM_DAILY'), 20_000)),
    dailyBudgetMills: usd('GOOGLE_DAILY_BUDGET_USD', 20),
    ipDailyBudgetMills: usd('GOOGLE_IP_DAILY_BUDGET_USD', 3),
    signedInIpDailyBudgetMills: usd('GOOGLE_SIGNED_IN_IP_DAILY_BUDGET_USD', 15),
    userDailyBudgetMills: usd('GOOGLE_USER_DAILY_BUDGET_USD', 3),
    installDailyBudgetMills: usd('GOOGLE_INSTALL_DAILY_BUDGET_USD', 2),
    anonExpensiveDailyMills: usd('GOOGLE_ANON_EXPENSIVE_DAILY_USD', 1),
    signedInReservedShare: share(env('GOOGLE_SIGNED_IN_RESERVED_SHARE'), 0.4),
  }
}

/** Per-model Gemini prices in USD per million tokens and the upstream input token ceiling. */
export interface GeminiPrice { inPerM: number; outPerM: number }
export interface GeminiModel extends GeminiPrice { inputTokens: number }
export interface GeminiSettings {
  models: string[]
  maxOutputTokens: number
  /** Headroom for reasoning within the combined output limit sent upstream. */
  maxThinkingTokens: number
  pricing: Record<string, GeminiModel>
}

// Standard-tier list price ceilings, including the announced January 2027 change for 3.8 Flash.
// https://aistudio.google.com/docs/pricing
const DEFAULT_GEMINI_MODELS: Record<string, GeminiModel> = {
  'gemini-3.8-flash': { inPerM: 1.5, outPerM: 7.5, inputTokens: 1_048_576 },
  'gemini-3.5-flash': { inPerM: 2.5, outPerM: 15, inputTokens: 1_048_576 },
  'gemini-3.1-flash-lite': { inPerM: 0.25, outPerM: 1.5, inputTokens: 1_048_576 },
}

/** The SQL limit for a single reservation or settlement. Never truncate a price to fit it. */
export const MAX_RESERVATION_MILLS = 100_000

export function geminiFrom(env: (name: string) => string | undefined): GeminiSettings {
  const listed = env('GEMINI_MODELS')?.split(',').map((s) => s.trim()) ?? Object.keys(DEFAULT_GEMINI_MODELS)
  const max = Math.floor(positive(env('GEMINI_MAX_OUTPUT_TOKENS'), 1024))
  const thinking = Math.floor(positive(env('GEMINI_MAX_THINKING_TOKENS'), 8192))
  const pricing: Record<string, GeminiModel> = Object.create(null)
  const overrides = new Map<string, GeminiPrice>()
  for (const entry of (env('GEMINI_PRICES') ?? '').split(',')) {
    const m = /^\s*([a-z0-9.-]{1,64})=(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)\s*$/.exec(entry)
    if (m && [Number(m[2]), Number(m[3])].every((n) => Number.isFinite(n) && n > 0)) {
      overrides.set(m[1], { inPerM: Number(m[2]), outPerM: Number(m[3]) })
    }
  }
  for (const model of listed) {
    if (!Object.hasOwn(DEFAULT_GEMINI_MODELS, model)) continue
    const limits = DEFAULT_GEMINI_MODELS[model]
    const given = overrides.get(model)
    pricing[model] = {
      inputTokens: limits.inputTokens,
      inPerM: Math.max(limits.inPerM, given?.inPerM ?? 0),
      outPerM: Math.max(limits.outPerM, given?.outPerM ?? 0),
    }
  }
  return { models: Object.keys(pricing), maxOutputTokens: Math.min(max, 8192), maxThinkingTokens: Math.min(thinking, 32_768), pricing }
}

const toMills = (usd: number) => Math.ceil(usd * 1000)

/** Prompt tokens Gemini may add around a request's own text (role and turn markers, the tool
 *  declarations rendered as a prompt). Generous: an unused part is refunded from the reply's usage. */
export const GEMINI_FRAMING_TOKENS = 4096
/** Prompt tokens per request byte, at most: a text token is never shorter than one byte, and the
 *  extra 25% covers how Google renders function declarations and their schemas into the prompt. */
export const GEMINI_INPUT_PER_BYTE = 1.25
/** Headroom on the whole estimate for billable tokens a reply doesn't itemise. */
export const GEMINI_MARGIN = 1.1

/** The most a Gemini call is reserved for, before it is made: an input bound from the request's
 *  size (the proxy forwards text and function-declaration parts only, so the body is the whole
 *  prompt, tools and schemas included): bytes × GEMINI_INPUT_PER_BYTE + GEMINI_FRAMING_TOKENS,
 *  capped at the model's context; plus the exact output ceiling sent upstream (answer and
 *  reasoning); all × GEMINI_MARGIN. Sizing from the body, not the full 1M-token context, keeps a
 *  handful of overlapping calls from holding the whole day's budget. Afterwards the reply's usage
 *  settles it: unused spend is given back, and anything Google reports beyond the reservation is
 *  still charged to every bucket the call held, the global one included (google_charge). */
export function geminiMaxMills(model: GeminiModel, outputTokens: number, bodyBytes?: number): number {
  const input = bodyBytes === undefined
    ? model.inputTokens
    : Math.min(model.inputTokens, Math.ceil(bodyBytes * GEMINI_INPUT_PER_BYTE) + GEMINI_FRAMING_TOKENS)
  return Math.max(1, toMills(((input * model.inPerM + outputTokens * model.outPerM) / 1e6) * GEMINI_MARGIN))
}

export function geminiUsedMills(price: GeminiPrice, usage: unknown): number | null {
  const u = asObject(usage)
  if (!u) return null
  const n = (k: string) => (Number.isFinite(u[k]) && (u[k] as number) >= 0 ? (u[k] as number) : 0)
  if (!Number.isFinite(u.promptTokenCount)) return null
  const input = n('promptTokenCount') + n('toolUsePromptTokenCount')
  const output = n('candidatesTokenCount') + n('thoughtsTokenCount')
  return Math.max(1, toMills((input * price.inPerM + output * price.outPerM) / 1e6))
}

/** How long a photo ticket is issued for: one of six UTC windows a day (00, 04, … 20 h). */
export const TICKET_HOURS = 4
/** Grace after a window ends: a photo URL made just before the boundary still loads. */
const TICKET_GRACE_MS = 15 * 60_000

/** The ticket window `now` falls in, as YYYYMMDDHH (HH = 00, 04, … 20), and when it ends. */
export function ticketWindow(now = new Date()): { window: string; endsAt: Date } {
  const span = TICKET_HOURS * 3_600_000
  const start = Math.floor(now.getTime() / span) * span
  const iso = new Date(start).toISOString()
  return { window: iso.slice(0, 10).replace(/-/g, '') + iso.slice(11, 13), endsAt: new Date(start + span) }
}

/**
 * A photo ticket lets a signed-in web user's `<img>` photo requests (which can't send a token)
 * spend from that user's budget rather than the anonymous share. It is
 * `<YYYYMMDDHH>.<user bucket hash>.<signature>`, signed with the bucket key, and valid for the
 * 4-hour UTC window it names plus 15 minutes, so a ticket copied out of a URL or log is useful
 * for a few hours at most. The user part is already a keyed hash, so a ticket reveals no user id.
 * One ticket per user per window keeps photo URLs stable for the browser's cache within it.
 */
export async function photoTicket(key: string, userHash: string, window: string): Promise<string> {
  const sig = (await hmacHex(key, `kova-photo-ticket:${window}:${userHash}`)).slice(0, 32)
  return `${window}.${userHash}.${sig}`
}

/** The user bucket hash a ticket was issued for, or null when it is forged, malformed or stale. */
export async function checkPhotoTicket(key: string, ticket: string | null, now = new Date()): Promise<string | null> {
  const m = /^(\d{10})\.([0-9a-f]{64})\.([0-9a-f]{32})$/.exec(ticket ?? '')
  if (!m) return null
  const [, window, userHash, sig] = m
  if (window !== ticketWindow(now).window && window !== ticketWindow(new Date(now.getTime() - TICKET_GRACE_MS)).window) return null
  const want = (await hmacHex(key, `kova-photo-ticket:${window}:${userHash}`)).slice(0, 32)
  return safeEqual(sig, want) ? userHash : null
}

/** The UTC day as YYYYMMDD. */
export function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10).replace(/-/g, '')
}

/** Compares two secrets in time that doesn't depend on where they first differ. */
export function safeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  // Always walk the longer input so the time doesn't reveal the expected length's prefix match.
  const n = Math.max(x.length, y.length)
  let diff = x.length ^ y.length
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

/** An install id: a lower-case UUID (x-kova-install). */
export function isInstallId(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)
}

export const PLATFORMS = ['ios', 'android', 'web'] as const
export function isPlatform(v: unknown): v is (typeof PLATFORMS)[number] {
  return typeof v === 'string' && (PLATFORMS as readonly string[]).includes(v)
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

/** A keyless photo redirect is allowed only to the image hosts used by Places. */
export function isGooglePhotoUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && (url.hostname.endsWith('.googleusercontent.com') || url.hostname.endsWith('.ggpht.com'))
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

/** The bucket/ticket HMAC secret, or '' (refused) when unset or too short to be a secret. */
export function bucketSecret(v: string | undefined): string {
  const s = (v ?? '').trim()
  if (s.length >= 32) return s
  console.error('GOOGLE_BUCKET_SECRET missing or shorter than 32 characters: Google routes refuse')
  return ''
}
