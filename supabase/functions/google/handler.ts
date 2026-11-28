// The Google proxy's request handling, with its database and network passed in so Vitest can
// run it offline (handler.test.ts). index.ts wires it to Deno, Supabase and the real fetch.

import {
  CACHE_TTL_SECONDS, COST_MILLS, DETAIL_FIELDS, LIST_FIELDS, SEARCH_ID_FIELDS, clientIp, isPlaceId, searchCacheKey,
  secondsToUtcMidnight, sha256, type Limits, type Route, type Sku,
} from './policy.ts'

/** Postgres side: limits and cache. Limit calls throw when the database can't answer. */
export interface Store {
  /** Counts one request for this IP this minute; false when over `limit`. */
  takeIp(ipHash: string, limit: number): Promise<boolean>
  /** Reserves `mills` of today's spend for this IP and for everyone. Nothing is reserved when
   *  either budget would be passed: 'ip' or 'daily' says which. */
  reserveDaily(ipHash: string, mills: number, ipBudget: number, budget: number): Promise<'ok' | 'ip' | 'daily'>
  cacheGet(key: string): Promise<unknown | undefined>
  cachePut(key: string, route: Route, body: unknown, ttlSeconds: number): Promise<void>
  cacheDelete(key: string): Promise<void>
}

export interface Config {
  googleKey: string
  anonKey: string
  bundleId: string
  origins: string[]
  limits: Limits
}

export interface Deps {
  config: Config
  /** null when the service-role settings are missing: Google routes then refuse (fail closed). */
  store: Store | null
  fetch: typeof fetch
}

const TRANSIT_FIELDS = [
  'routes.duration', 'routes.distanceMeters', 'routes.polyline.encodedPolyline', 'routes.description',
  'routes.legs.steps.transitDetails', 'routes.legs.steps.travelMode', 'routes.legs.steps.staticDuration',
  'routes.legs.steps.polyline.encodedPolyline', 'routes.legs.steps.navigationInstruction',
  'routes.legs.steps.distanceMeters', 'routes.travelAdvisory.transitFare',
].join(',')

const ROUTES: Record<string, Route> = {
  'POST /places/search': 'search',
  'GET /places/photo': 'photo',
  'POST /places/list': 'list',
  'POST /places/nearby': 'nearby',
  'POST /transit': 'transit',
}

// Google content may only be kept on the user's own device, so every cacheable reply is
// `private`: browsers may keep it, shared caches and CDNs may not.
function json(body: unknown, status: number, headers: HeadersInit, cacheSeconds = 0, extra: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, ...extra, 'Content-Type': 'application/json', 'Cache-Control': cacheSeconds ? `private, max-age=${cacheSeconds}` : 'no-store' },
  })
}

class Refused extends Error {
  constructor(readonly response: Response) {
    super('refused')
  }
}

export function createHandler({ config, store, fetch: fetchImpl }: Deps): (req: Request) => Promise<Response> {
  const cors = (origin: string | null): HeadersInit => ({
    'Access-Control-Allow-Origin': origin && config.origins.includes(origin) ? origin : config.origins[0],
    'Access-Control-Allow-Headers': 'apikey, authorization, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Vary': 'Origin',
  })

  return async (req) => {
    const origin = req.headers.get('origin')
    const h = cors(origin)
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h })

    const url = new URL(req.url)
    const apikey = req.headers.get('apikey') ?? url.searchParams.get('apikey')
    if (!config.anonKey || apikey !== config.anonKey) return json({ error: 'unauthorized' }, 401, h)
    if (origin && !config.origins.includes(origin)) return json({ error: 'origin not allowed' }, 403, h)

    // Path after the function name, e.g. /google/places/search → /places/search
    const path = url.pathname.replace(/^\/google/, '')
    const route = ROUTES[`${req.method} ${path}`]

    const unavailable = () => json({ error: 'Google features are unavailable right now' }, 503, h, 0, { 'Retry-After': '60' })

    let ipHash = ''
    /** Reserves one billed call's cost right before it's made. Fails closed. */
    const reserve = async (sku: Sku) => {
      let verdict: 'ok' | 'ip' | 'daily'
      try {
        verdict = await store!.reserveDaily(ipHash, COST_MILLS[sku], config.limits.ipDailyBudgetMills, config.limits.dailyBudgetMills)
      } catch (e) {
        console.error('google daily reserve failed', (e as Error).message)
        throw new Refused(unavailable())
      }
      if (verdict !== 'ok') {
        const message = verdict === 'ip' ? 'Too many Google requests from this network today' : 'Google features are paused for today'
        throw new Refused(json({ error: message }, 429, h, 0, { 'Retry-After': String(secondsToUtcMidnight()) }))
      }
    }

    /** One Google call. `sku` is what it bills; null for the free id-only search. */
    const google = async (target: string, init: RequestInit & { fieldMask?: string }, sku: Sku | null): Promise<Response> => {
      if (sku) await reserve(sku)
      const headers: Record<string, string> = {
        'X-Goog-Api-Key': config.googleKey,
        'X-Ios-Bundle-Identifier': config.bundleId,
        'Content-Type': 'application/json',
      }
      if (init.fieldMask) headers['X-Goog-FieldMask'] = init.fieldMask
      return fetchImpl(target, { ...init, headers })
    }

    if (route) {
      if (config.limits.disabled) return json({ error: 'Google features are paused' }, 503, h, 0, { 'Retry-After': '3600' })
      if (!config.googleKey) return json({ error: 'GOOGLE_API_KEY not configured' }, 500, h)
      if (!store) {
        console.error('google limits unavailable: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY missing')
        return unavailable()
      }
      try {
        ipHash = await sha256(`kova-google-rate:${clientIp(req.headers)}`)
        const allowed = await store.takeIp(ipHash, config.limits.perIpPerMinute)
        if (!allowed) return json({ error: 'Too many requests. Try again in a minute.' }, 429, h, 0, { 'Retry-After': '60' })
      } catch (e) {
        console.error('google rate limit failed', (e as Error).message)
        return unavailable()
      }
    }

    try {
      if (route === 'search') {
        const { query, near } = await req.json().catch(() => ({}))
        if (typeof query !== 'string' || !query.trim()) return json({ error: 'query required' }, 400, h)
        const key = await searchCacheKey(query, near)

        // Step 1: query → place id, with the free id-only Text Search. Ids are exempt from
        // Google's caching limits, so a found id is kept (a miss is cheap to repeat).
        const findId = async (): Promise<string | null> => {
          const body: Record<string, unknown> = { textQuery: query, pageSize: 1, languageCode: 'en' }
          if (near && Number.isFinite(near.latitude) && Number.isFinite(near.longitude)) {
            body.locationBias = { circle: { center: { latitude: near.latitude, longitude: near.longitude }, radius: 500 } }
          }
          const r = await google('https://places.googleapis.com/v1/places:searchText', { method: 'POST', body: JSON.stringify(body), fieldMask: SEARCH_ID_FIELDS }, null)
          const data = await r.json().catch(() => ({}))
          if (!r.ok) throw new Refused(json(data, r.status, h))
          const id = data.places?.[0]?.id
          if (!isPlaceId(id)) return null
          await store!.cachePut(key, 'search', { id }, CACHE_TTL_SECONDS.search)
          return id
        }
        // Step 2: details for that one place, fetched fresh (billed).
        const details = (id: string) =>
          google(`https://places.googleapis.com/v1/places/${encodeURIComponent(id)}?languageCode=en`, { method: 'GET', fieldMask: DETAIL_FIELDS }, 'details')

        const hit = (await store!.cacheGet(key)) as { id?: unknown } | undefined
        const cachedId = isPlaceId(hit?.id) ? hit.id : null
        let id = cachedId ?? (await findId())
        if (!id) return json({ places: [] }, 200, h, 3600)
        let r = await details(id)
        if (r.status === 404 && cachedId) {
          // Google retired or moved the cached id: forget it and look the place up again once.
          await store!.cacheDelete(key)
          id = await findId()
          if (!id) return json({ places: [] }, 200, h, 3600)
          r = await details(id)
        }
        const place = await r.json().catch(() => ({}))
        if (!r.ok) return json(place, r.status, h)
        return json({ places: [place] }, 200, h, 3600)
      }

      // NYC DOT's traffic cameras (public, keyless). Proxied because the list has no CORS headers;
      // nothing about the caller is sent on. Online cameras with an https picture only.
      if (req.method === 'GET' && path === '/nyc/cameras') {
        const r = await fetchImpl('https://webcams.nyctmc.org/api/cameras', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) }).catch(() => null)
        if (!r || !r.ok) return json({ error: 'camera list unavailable' }, 502, h)
        const list = await r.json().catch(() => null)
        if (!list) return json({ error: 'camera list unavailable' }, 502, h)
        const cameras = (Array.isArray(list) ? list : [])
          .filter((c) => c && String(c.isOnline).toLowerCase() === 'true' && typeof c.imageUrl === 'string' && c.imageUrl.startsWith('https://')
            && Number.isFinite(c.latitude) && Number.isFinite(c.longitude) && typeof c.id === 'string')
          .map((c) => ({ id: c.id, name: typeof c.name === 'string' ? c.name : undefined, latitude: c.latitude, longitude: c.longitude, isOnline: 'true', imageUrl: c.imageUrl }))
        return new Response(JSON.stringify(cameras), { status: 200, headers: { ...h, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' } })
      }

      if (route === 'photo') {
        const name = url.searchParams.get('name') ?? ''
        const maxWidth = Math.min(1600, Math.max(100, Number(url.searchParams.get('maxWidth') ?? 800) || 800))
        if (!/^places\/[^/]+\/photos\/[^/]+$/.test(name)) return json({ error: 'bad photo name' }, 400, h)
        const r = await google(`https://places.googleapis.com/v1/${name}/media?maxWidthPx=${maxWidth}&skipHttpRedirect=true`, { method: 'GET' }, 'photo')
        const data = await r.json().catch(() => ({}))
        if (!r.ok || !data.photoUri) return json(data, r.status === 200 ? 502 : r.status, h)
        return new Response(null, { status: 302, headers: { ...h, Location: data.photoUri, 'Cache-Control': 'private, max-age=86400' } })
      }

      if (route === 'list') {
        const { query, center, radius } = await req.json().catch(() => ({}))
        if (typeof query !== 'string' || !query.trim()) return json({ error: 'query required' }, 400, h)
        const body: Record<string, unknown> = { textQuery: query, pageSize: 20, languageCode: 'en' }
        if (center && Number.isFinite(center.latitude) && Number.isFinite(center.longitude)) {
          body.locationBias = { circle: { center: { latitude: center.latitude, longitude: center.longitude }, radius: Math.min(50000, Math.max(200, Number(radius) || 3000)) } }
        }
        const r = await google('https://places.googleapis.com/v1/places:searchText', { method: 'POST', body: JSON.stringify(body), fieldMask: LIST_FIELDS }, 'list')
        return json(await r.json().catch(() => ({})), r.status, h, r.ok ? 900 : 0)
      }

      if (route === 'nearby') {
        const { latitude, longitude, radius, types } = await req.json().catch(() => ({}))
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !Array.isArray(types)) return json({ error: 'latitude, longitude, types required' }, 400, h)
        const body = {
          includedPrimaryTypes: types.slice(0, 10),
          maxResultCount: 12,
          rankPreference: 'POPULARITY',
          languageCode: 'en',
          locationRestriction: { circle: { center: { latitude, longitude }, radius: Math.min(50000, Math.max(100, Number(radius) || 3000)) } },
        }
        const r = await google('https://places.googleapis.com/v1/places:searchNearby', { method: 'POST', body: JSON.stringify(body), fieldMask: LIST_FIELDS }, 'nearby')
        return json(await r.json().catch(() => ({})), r.status, h, r.ok ? 1800 : 0)
      }

      if (route === 'transit') {
        const { origin: o, destination: d, departureTime, arrivalTime } = await req.json().catch(() => ({}))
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
        const r = await google('https://routes.googleapis.com/directions/v2:computeRoutes', { method: 'POST', body: JSON.stringify(body), fieldMask: TRANSIT_FIELDS }, 'transit')
        return json(await r.json().catch(() => ({})), r.status, h)
      }

      return json({ error: 'not found' }, 404, h)
    } catch (e) {
      if (e instanceof Refused) return e.response
      return json({ error: (e as Error).message }, 500, h)
    }
  }
}
