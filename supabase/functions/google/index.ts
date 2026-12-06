// Google proxy for the web app. Holds the Google API key so it never ships to a browser.
//
//   POST /google/places/search   { query, near?: {latitude, longitude} }        → { places: [one place with full details] }
//   GET  /google/places/photo?name=places/…/photos/…&maxWidth=800               → 302 to the image
//   GET  /google/nyc/cameras                                                   → NYC DOT traffic cameras (online, https stills)
//   POST /google/places/list     { query, center, radius }                      → up to 20 places, Google-ranked
//   POST /google/places/nearby   { latitude, longitude, radius, types: [...] }  → places for the guides shelves
//   POST /google/transit         { origin, destination, departureTime?, arrivalTime? } → Routes API transit routes
//   iOS and Android: POST /places/autocomplete, /places/textsearch, /places/nearbysearch,
//   /places/details, /routes and /gemini (signed-in only). The contract is docs/google-proxy.md.
//
// Callers must send the project's publishable key in `apikey` (the same thing the Supabase client
// sends), and browsers must come from an allowed origin. Deployed with --no-verify-jwt because the
// publishable key is not a JWT; the apikey check is what keeps random callers out. A signed-in
// caller's access token (Authorization: Bearer) is checked here with Supabase Auth, and gives it
// its own per-user budget.
//
// Cost controls (docs/google-cost.md):
//   - /places/search is an id-only Text Search (free) and then one Place Details call.
//   - Lists and shelves ask for Pro fields only.
//   - Spend is reserved at list price right before each billed call, in every bucket that applies:
//     global, anonymous share, per IP, per user, per install, and anonymous expensive calls per IP
//     (docs/google-proxy.md). Per-minute caps per IP and per user. Over any limit: 429. If the
//     limits can't be checked, Google routes return 503 (fail closed).
//   - GOOGLE_DISABLED=1 turns every Google route off (503).
//   - Billed calls answer 503 until GOOGLE_IP_HEADER is pinned (GOOGLE_IP_UNPINNED_OK=1 for local serve only).
//   - Results are cached server-side only where Google's terms allow it (policy.ts).
//
// The handling itself is in handler.ts; this file wires it to Deno, Postgres and fetch.

import { createClient } from 'npm:@supabase/supabase-js@2.49.0'
import { createHandler, type Store, type VerifiedUser } from './handler.ts'
import { allowedOrigins, geminiFrom, limitsFrom, sha256 } from './policy.ts'
import { DEFAULT_GEMINI_MODELS } from './requests.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''

// Service role: the cache and counter tables have row-level security on and no policies.
function postgresStore(): Store | null {
  if (!SUPABASE_URL || !SERVICE_KEY) return null
  const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } })
  const rpc = async (fn: string, args: Record<string, unknown>): Promise<unknown> => {
    const { data, error } = await db.rpc(fn, args)
    if (error) throw new Error(`${fn}: ${error.message}`)
    return data
  }
  return {
    takeMinute: async (key, limit) => (await rpc('google_take_minute', { p_key: key, p_limit: limit })) === true,
    async reserve(buckets, mills, alertBudget) {
      // '<ok|half|overN>:<YYYYMMDD>'
      const reply = String(await rpc('google_reserve', {
        p_keys: buckets.map((b) => b.key), p_budgets: buckets.map((b) => b.budget), p_mills: mills, p_alert_budget: alertBudget,
      }))
      const m = /^(ok|half|over(\d+)):(\d{8})$/.exec(reply)
      if (!m) throw new Error('google_reserve: unexpected reply')
      if (m[2]) return { verdict: 'over', over: Number(m[2]) - 1, day: m[3] }
      return { verdict: m[1] as 'ok' | 'half', day: m[3] }
    },
    async fits(buckets, mills) {
      const n = await rpc('google_fits', { p_keys: buckets.map((b) => b.key), p_budgets: buckets.map((b) => b.budget), p_mills: mills })
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > buckets.length) throw new Error('google_fits: unexpected reply')
      return n - 1
    },
    async release(keys, mills, day) {
      const { error } = await db.rpc('google_release', { p_keys: keys, p_mills: mills, p_day: day })
      if (error) console.error('google_release failed', error.message)
    },
    async cacheGet(key) {
      const { data, error } = await db.from('google_cache').select('body').eq('key', key).gt('expires_at', new Date().toISOString()).maybeSingle()
      if (error) console.error('google_cache read failed', error.message)
      return data?.body ?? undefined
    },
    async cachePut(key, route, body, ttlSeconds) {
      if (ttlSeconds <= 0) return
      const { error } = await db.from('google_cache').upsert({ key, route, body, expires_at: new Date(Date.now() + ttlSeconds * 1000).toISOString() })
      if (error) console.error('google_cache write failed', error.message)
    },
    async cacheDelete(key) {
      const { error } = await db.from('google_cache').delete().eq('key', key)
      if (error) console.error('google_cache delete failed', error.message)
    },
  }
}

// Signed-in callers: their access token is checked with Supabase Auth (getUser), and the answer is
// kept for a minute (keyed by a hash of the token) so a burst of calls costs one check.
const sessions = new Map<string, { at: number; user: VerifiedUser | null }>()
async function verifyUser(token: string): Promise<VerifiedUser | null> {
  // A public anon JWT (role "anon", no user) is anonymous. Trusting the unverified payload here is
  // safe: claiming to be anonymous only ever lowers what a caller may do.
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))
    if (payload?.role === 'anon' && !payload?.sub) return { id: '', anonymous: true }
  } catch {
    // not a JWT: Auth decides below
  }
  if (!SUPABASE_URL || !SERVICE_KEY) throw new Error('auth not configured')
  const key = await sha256(token)
  const hit = sessions.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.user
  const auth = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } }).auth
  const { data, error } = await auth.getUser(token)
  if (error) {
    // 401/403 (and 400 for a malformed token) mean the token is no good; anything else is Auth
    // being unreachable, which fails closed in the handler.
    const status = (error as { status?: number }).status ?? 0
    if (status < 400 || status >= 500) throw new Error(`auth: ${error.message}`)
  }
  const user = data?.user ? { id: data.user.id, anonymous: data.user.is_anonymous === true } : null
  if (sessions.size > 5000) sessions.clear()
  sessions.set(key, { at: Date.now(), user })
  return user
}

const env = (n: string) => Deno.env.get(n)

Deno.serve(createHandler({
  config: {
    googleKey: env('GOOGLE_API_KEY') ?? '',
    geminiKey: env('GEMINI_API_KEY') ?? '',
    gemini: geminiFrom(env, DEFAULT_GEMINI_MODELS),
    // The project's public keys: the anon JWT and/or the publishable key, plus any listed in
    // KOVA_PUBLIC_KEYS (comma-separated), e.g. the key a shipped app version still sends.
    anonKeys: [env('SUPABASE_ANON_KEY'), env('SUPABASE_PUBLISHABLE_KEY'), ...(env('KOVA_PUBLIC_KEYS') ?? '').split(',')]
      .map((k) => k?.trim() ?? '').filter(Boolean),
    bundleId: env('IOS_BUNDLE_ID') ?? 'com.danielguzman.waypoint',
    origins: allowedOrigins(env('ALLOWED_ORIGINS')),
    limits: limitsFrom(env),
    ipHeader: env('GOOGLE_IP_HEADER')?.trim().toLowerCase() || undefined,
    // Exactly "1" turns the pin requirement off (local serve only); anything else keeps it on.
    requirePinnedIp: env('GOOGLE_IP_UNPINNED_OK') !== '1',
    // Keys the caller buckets. Always set where the store is (no store: Google routes refuse).
    ipKey: SERVICE_KEY,
  },
  store: postgresStore(),
  fetch,
  verifyUser,
}))
