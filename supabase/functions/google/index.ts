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
// Cost controls (see docs/google-cost.md):
//   - /places/search is an id-only Text Search (free) and then one Place Details call.
//   - Lists and shelves ask for Pro fields only.
//   - Every caller IP gets GOOGLE_IP_PER_MINUTE requests a minute, and all callers together get
//     GOOGLE_DAILY_CAP billed Google calls a UTC day (Postgres: google_take). Over either: 429.
//   - GOOGLE_DISABLED=1 turns every Google route off (503) without a redeploy of the web app.
//   - Results are cached server-side only where Google's terms allow it (policy.ts).

import { createClient } from 'npm:@supabase/supabase-js@2.49.0'
import {
  BILLED_CALLS, CACHE_TTL_SECONDS, DETAIL_FIELDS, LIST_FIELDS, SEARCH_ID_FIELDS, allowedOrigins, clientIp, isPlaceId,
  limitsFrom, searchCacheKey, sha256, type Route,
} from './policy.ts'

const GOOGLE_KEY = Deno.env.get('GOOGLE_API_KEY') ?? ''
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? ''
const BUNDLE_ID = Deno.env.get('IOS_BUNDLE_ID') ?? 'com.danielguzman.waypoint'
const ALLOWED_ORIGINS = allowedOrigins(Deno.env.get('ALLOWED_ORIGINS'))
const LIMITS = limitsFrom((n) => Deno.env.get(n))

// Service role: the cache and counter tables have row-level security on and no policies.
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const db = SUPABASE_URL && SERVICE_KEY ? createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } }) : null

const TRANSIT_FIELDS = [
  'routes.duration', 'routes.distanceMeters', 'routes.polyline.encodedPolyline', 'routes.description',
  'routes.legs.steps.transitDetails', 'routes.legs.steps.travelMode', 'routes.legs.steps.staticDuration',
  'routes.legs.steps.polyline.encodedPolyline', 'routes.legs.steps.navigationInstruction',
  'routes.legs.steps.distanceMeters', 'routes.travelAdvisory.transitFare',
].join(',')

function cors(origin: string | null): HeadersInit {
  const allowed = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Headers': 'apikey, authorization, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Vary': 'Origin',
  }
}

function json(body: unknown, status: number, headers: HeadersInit, cacheSeconds = 0, extra: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, ...extra, 'Content-Type': 'application/json', ...(cacheSeconds ? { 'Cache-Control': `public, max-age=${cacheSeconds}` } : {}) },
  })
}

async function google(url: string, init: RequestInit & { fieldMask?: string }): Promise<Response> {
  const headers: Record<string, string> = {
    'X-Goog-Api-Key': GOOGLE_KEY,
    'X-Ios-Bundle-Identifier': BUNDLE_ID,
    'Content-Type': 'application/json',
  }
  if (init.fieldMask) headers['X-Goog-FieldMask'] = init.fieldMask
  return fetch(url, { ...init, headers })
}

/**
 * Counts this request against the caller's per-minute limit and, when it will bill Google,
 * against the global daily cap. Fails open (logged) if the database can't be reached, so a
 * Postgres hiccup doesn't take place pages down; Google's own Console quotas are the backstop.
 */
async function take(req: Request, billed: number): Promise<'ok' | 'ip' | 'daily'> {
  if (!db) return 'ok'
  const { data, error } = await db.rpc('google_take', {
    p_ip_hash: await sha256(`kova-google-rate:${clientIp(req.headers)}`),
    p_ip_limit: LIMITS.perIpPerMinute,
    p_billed: billed,
    p_daily_cap: LIMITS.dailyCap,
  })
  if (error) {
    console.error('google_take failed', error.message)
    return 'ok'
  }
  return data === 'ip' || data === 'daily' ? data : 'ok'
}

async function cacheGet<T>(key: string): Promise<T | undefined> {
  if (!db) return undefined
  const { data, error } = await db.from('google_cache').select('body').eq('key', key).gt('expires_at', new Date().toISOString()).maybeSingle()
  if (error) console.error('google_cache read failed', error.message)
  return (data?.body as T | undefined) ?? undefined
}

async function cachePut(key: string, route: Route, body: unknown): Promise<void> {
  const ttl = CACHE_TTL_SECONDS[route]
  if (!db || ttl <= 0) return
  const expires = new Date(Date.now() + ttl * 1000).toISOString()
  const { error } = await db.from('google_cache').upsert({ key, route, body, expires_at: expires })
  if (error) console.error('google_cache write failed', error.message)
}

const ROUTES: Record<string, Route> = {
  'POST /places/search': 'search',
  'GET /places/photo': 'photo',
  'POST /places/list': 'list',
  'POST /places/nearby': 'nearby',
  'POST /transit': 'transit',
}

Deno.serve(async (req) => {
  const origin = req.headers.get('origin')
  const h = cors(origin)
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h })

  const url = new URL(req.url)
  const apikey = req.headers.get('apikey') ?? url.searchParams.get('apikey')
  if (!ANON_KEY || apikey !== ANON_KEY) return json({ error: 'unauthorized' }, 401, h)
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: 'origin not allowed' }, 403, h)

  // Path after the function name, e.g. /google/places/search → /places/search
  const path = url.pathname.replace(/^\/google/, '')
  const route = ROUTES[`${req.method} ${path}`]

  if (route) {
    if (LIMITS.disabled) return json({ error: 'Google features are paused' }, 503, h, 0, { 'Retry-After': '3600' })
    if (!GOOGLE_KEY) return json({ error: 'GOOGLE_API_KEY not configured' }, 500, h)
    const verdict = await take(req, BILLED_CALLS[route])
    if (verdict === 'ip') return json({ error: 'Too many requests. Try again in a minute.' }, 429, h, 0, { 'Retry-After': '60' })
    if (verdict === 'daily') return json({ error: 'Google features are paused for today' }, 429, h, 0, { 'Retry-After': '3600' })
  }

  try {
    if (route === 'search') {
      const { query, near } = await req.json()
      if (typeof query !== 'string' || !query.trim()) return json({ error: 'query required' }, 400, h)
      // Step 1: query → place id. Ids are exempt from Google's caching limits, so this is cached.
      const key = await searchCacheKey(query, near)
      let cached = await cacheGet<{ id: string | null }>(key)
      if (!cached) {
        const body: Record<string, unknown> = { textQuery: query, pageSize: 1, languageCode: 'en' }
        if (near && Number.isFinite(near.latitude) && Number.isFinite(near.longitude)) {
          body.locationBias = { circle: { center: { latitude: near.latitude, longitude: near.longitude }, radius: 500 } }
        }
        const r = await google('https://places.googleapis.com/v1/places:searchText', { method: 'POST', body: JSON.stringify(body), fieldMask: SEARCH_ID_FIELDS })
        const data = await r.json().catch(() => ({}))
        if (!r.ok) return json(data, r.status, h)
        const id = data.places?.[0]?.id
        cached = { id: isPlaceId(id) ? id : null }
        // Only a found id is kept: a miss costs nothing to repeat, and a new place shouldn't stay unfound for 30 days.
        if (cached.id) await cachePut(key, 'search', cached)
      }
      if (!cached.id) return json({ places: [] }, 200, h, 3600)
      // Step 2: details for that one place, fetched fresh.
      const r = await google(`https://places.googleapis.com/v1/places/${encodeURIComponent(cached.id)}?languageCode=en`, { method: 'GET', fieldMask: DETAIL_FIELDS })
      const place = await r.json().catch(() => ({}))
      if (!r.ok) return json(place, r.status, h)
      return json({ places: [place] }, 200, h, 3600)
    }

    // NYC DOT's traffic cameras (public, keyless). Proxied because the list has no CORS headers;
    // nothing about the caller is sent on. Online cameras with an https picture only.
    if (req.method === 'GET' && path === '/nyc/cameras') {
      const r = await fetch('https://webcams.nyctmc.org/api/cameras', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) }).catch(() => null)
      if (!r || !r.ok) return json({ error: 'camera list unavailable' }, 502, h)
      const list = await r.json().catch(() => null)
      if (!list) return json({ error: 'camera list unavailable' }, 502, h)
      const cameras = (Array.isArray(list) ? list : [])
        .filter((c) => c && String(c.isOnline).toLowerCase() === 'true' && typeof c.imageUrl === 'string' && c.imageUrl.startsWith('https://')
          && Number.isFinite(c.latitude) && Number.isFinite(c.longitude) && typeof c.id === 'string')
        .map((c) => ({ id: c.id, name: typeof c.name === 'string' ? c.name : undefined, latitude: c.latitude, longitude: c.longitude, isOnline: 'true', imageUrl: c.imageUrl }))
      return json(cameras, 200, h, 3600)
    }

    if (route === 'photo') {
      const name = url.searchParams.get('name') ?? ''
      const maxWidth = Math.min(1600, Math.max(100, Number(url.searchParams.get('maxWidth') ?? 800)))
      if (!/^places\/[^/]+\/photos\/[^/]+$/.test(name)) return json({ error: 'bad photo name' }, 400, h)
      const r = await google(`https://places.googleapis.com/v1/${name}/media?maxWidthPx=${maxWidth}&skipHttpRedirect=true`, { method: 'GET' })
      const data = await r.json().catch(() => ({}))
      if (!r.ok || !data.photoUri) return json(data, r.status === 200 ? 502 : r.status, h)
      return new Response(null, { status: 302, headers: { ...h, Location: data.photoUri, 'Cache-Control': 'public, max-age=86400' } })
    }

    if (route === 'list') {
      const { query, center, radius } = await req.json()
      if (typeof query !== 'string' || !query.trim()) return json({ error: 'query required' }, 400, h)
      const body: Record<string, unknown> = { textQuery: query, pageSize: 20, languageCode: 'en' }
      if (center && Number.isFinite(center.latitude) && Number.isFinite(center.longitude)) {
        body.locationBias = { circle: { center: { latitude: center.latitude, longitude: center.longitude }, radius: Math.min(50000, Math.max(200, Number(radius) || 3000)) } }
      }
      const r = await google('https://places.googleapis.com/v1/places:searchText', { method: 'POST', body: JSON.stringify(body), fieldMask: LIST_FIELDS })
      return json(await r.json(), r.status, h, r.ok ? 900 : 0)
    }

    if (route === 'nearby') {
      const { latitude, longitude, radius, types } = await req.json()
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !Array.isArray(types)) return json({ error: 'latitude, longitude, types required' }, 400, h)
      const body = {
        includedPrimaryTypes: types.slice(0, 10),
        maxResultCount: 12,
        rankPreference: 'POPULARITY',
        languageCode: 'en',
        locationRestriction: { circle: { center: { latitude, longitude }, radius: Math.min(50000, Math.max(100, Number(radius) || 3000)) } },
      }
      const r = await google('https://places.googleapis.com/v1/places:searchNearby', { method: 'POST', body: JSON.stringify(body), fieldMask: LIST_FIELDS })
      return json(await r.json(), r.status, h, r.ok ? 1800 : 0)
    }

    if (route === 'transit') {
      const { origin: o, destination: d, departureTime, arrivalTime } = await req.json()
      for (const p of [o, d]) if (!p || !Number.isFinite(p.latitude) || !Number.isFinite(p.longitude)) return json({ error: 'origin and destination required' }, 400, h)
      const body: Record<string, unknown> = {
        origin: { location: { latLng: { latitude: o.latitude, longitude: o.longitude } } },
        destination: { location: { latLng: { latitude: d.latitude, longitude: d.longitude } } },
        travelMode: 'TRANSIT',
        computeAlternativeRoutes: true,
        languageCode: 'en-US',
      }
      if (arrivalTime) body.arrivalTime = arrivalTime
      else if (departureTime) body.departureTime = departureTime
      const r = await google('https://routes.googleapis.com/directions/v2:computeRoutes', { method: 'POST', body: JSON.stringify(body), fieldMask: TRANSIT_FIELDS })
      return json(await r.json(), r.status, h)
    }

    return json({ error: 'not found' }, 404, h)
  } catch (e) {
    return json({ error: (e as Error).message }, 500, h)
  }
})
