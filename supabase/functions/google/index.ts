// Google proxy for the web app. Holds the Google API key so it never ships to a browser.
//
//   POST /google/places/search   { query, near?: {latitude, longitude} }        → { places: [one place with full details] }
//   GET  /google/places/photo?name=places/…/photos/…&maxWidth=800               → 302 to the image
//   GET  /google/nyc/cameras                                                   → NYC DOT traffic cameras (online, https stills)
//   POST /google/places/list     { query, center, radius }                      → up to 20 places, Google-ranked
//   POST /google/places/nearby   { latitude, longitude, radius, types: [...] }  → places for the guides shelves
//   POST /google/transit         { origin, destination, departureTime?, arrivalTime? } → Routes API transit routes
//
// Callers must send the project's publishable key in `apikey` (the same thing the Supabase client
// sends), and browsers must come from an allowed origin. Deployed with --no-verify-jwt because the
// publishable key is not a JWT; the apikey check is what keeps random callers out.
//
// Cost controls (docs/google-cost.md):
//   - /places/search is an id-only Text Search (free) and then one Place Details call.
//   - Lists and shelves ask for Pro fields only.
//   - Each caller IP gets GOOGLE_IP_PER_MINUTE requests a minute and GOOGLE_IP_DAILY_BUDGET_USD of
//     Google spend a UTC day; all callers together get GOOGLE_DAILY_BUDGET_USD a day. Spend is
//     reserved at list price right before each billed call. Over any limit: 429. If the limits
//     can't be checked, Google routes return 503 (fail closed).
//   - GOOGLE_DISABLED=1 turns every Google route off (503).
//   - Billed calls answer 503 until GOOGLE_IP_HEADER is pinned (GOOGLE_IP_UNPINNED_OK=1 for local serve only).
//   - Results are cached server-side only where Google's terms allow it (policy.ts).
//
// The handling itself is in handler.ts; this file wires it to Deno, Postgres and fetch.

import { createClient } from 'npm:@supabase/supabase-js@2.49.0'
import { createHandler, type Reservation, type Store } from './handler.ts'
import { allowedOrigins, limitsFrom } from './policy.ts'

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
    takeIp: async (ipHash, limit) => (await rpc('google_take_ip', { p_ip_hash: ipHash, p_limit: limit })) === true,
    async reserveDaily(ipHash, mills, ipBudget, budget) {
      // '<verdict>:<YYYYMMDD>'
      const m = /^(ok|half|ip|daily):(\d{8})$/.exec(String(await rpc('google_reserve_daily', { p_ip_hash: ipHash, p_mills: mills, p_ip_budget: ipBudget, p_budget: budget })))
      if (!m) throw new Error('google_reserve_daily: unexpected reply')
      return { verdict: m[1] as Reservation['verdict'], day: m[2] }
    },
    async budgetFits(ipHash, mills, ipBudget, budget) {
      const verdict = await rpc('google_budget_fits', { p_ip_hash: ipHash, p_mills: mills, p_ip_budget: ipBudget, p_budget: budget })
      if (verdict !== 'ok' && verdict !== 'ip' && verdict !== 'daily') throw new Error('google_budget_fits: unexpected reply')
      return verdict
    },
    async releaseDaily(ipHash, mills, day) {
      const { error } = await db.rpc('google_release_daily', { p_ip_hash: ipHash, p_mills: mills, p_day: day })
      if (error) console.error('google_release_daily failed', error.message)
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

Deno.serve(createHandler({
  config: {
    googleKey: Deno.env.get('GOOGLE_API_KEY') ?? '',
    anonKey: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    bundleId: Deno.env.get('IOS_BUNDLE_ID') ?? 'com.danielguzman.waypoint',
    origins: allowedOrigins(Deno.env.get('ALLOWED_ORIGINS')),
    limits: limitsFrom((n) => Deno.env.get(n)),
    ipHeader: Deno.env.get('GOOGLE_IP_HEADER')?.trim().toLowerCase() || undefined,
    requirePinnedIp: Deno.env.get('GOOGLE_IP_UNPINNED_OK') !== '1',
    // Keys the caller-IP buckets. Always set where the store is (no store: Google routes refuse).
    ipKey: SERVICE_KEY,
  },
  store: postgresStore(),
  fetch,
}))
