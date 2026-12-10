import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHandler, type Bucket, type Config, type Reservation, type Store } from './handler'
import { CACHE_TTL_SECONDS, COST_MILLS, DETAIL_FIELDS, LIST_FIELDS, SEARCH_ID_FIELDS } from './policy'

// Offline: Google is a fake fetch and Postgres is an in-memory store. Nothing here hits a network.

// A mocked clock or console never leaks into the next test, even when an assertion fails.
afterEach(() => vi.restoreAllMocks())

const ANON = 'sb_publishable_test'
const ORIGIN = 'https://app.kovamaps.com'
const PLACE_ID = 'ChIJOwg_06VPwokRYv534QaPC8g'
const NEW_ID = 'ChIJnewIdAfterGoogleMovedIt'

function config(over: Partial<Config['limits']> = {}): Config {
  return {
    googleKey: 'g', anonKeys: [ANON], bundleId: 'b', origins: [ORIGIN], ipKey: 'test-secret',
    limits: {
      disabled: false, perIpPerMinute: 5, signedInIpPerMinute: 100, ipLookupsPerMinute: 100, busIpDaily: 1000, busUpstreamDaily: 1000, perUserPerMinute: 100, dailyBudgetMills: 1000, ipDailyBudgetMills: 1000, signedInIpDailyBudgetMills: 1000,
      userDailyBudgetMills: 1000, installDailyBudgetMills: 1000, anonExpensiveDailyMills: 1000, signedInReservedShare: 0, ...over,
    },
  }
}

/** In-memory Postgres: daily spend per bucket key, minute counts per key. */
class MemoryStore implements Store {
  minute = new Map<string, number>()
  spend = new Map<string, number>()
  cache = new Map<string, unknown>()
  puts: { route: string; body: unknown; ttl: number }[] = []
  failLimits = false
  alerted = false
  day = '20261128'
  releases: string[] = []
  reserved: Bucket[][] = []
  checks = 0
  failBudgetCheck = false
  /** Global spend today. */
  get daily() { return this.spend.get('global') ?? 0 }
  /** Per-IP spend today, by bucket key. */
  get ipDaily() { return new Map([...this.spend].filter(([k]) => k.startsWith('ip:'))) }
  /** Per-IP minute counts. */
  get ip() { return new Map([...this.minute].filter(([k]) => k.startsWith('ip:'))) }

  async takeMinute(key: string, limit: number) {
    if (this.failLimits) throw new Error('db down')
    const n = (this.minute.get(key) ?? 0) + 1
    this.minute.set(key, n)
    return n <= limit
  }
  async reserve(buckets: Bucket[], mills: number, alertBudget: number): Promise<Reservation> {
    if (this.failLimits) throw new Error('db down')
    const over = buckets.findIndex((b) => (this.spend.get(b.key) ?? 0) + mills > b.budget)
    if (over >= 0) return { verdict: 'over', over, day: this.day }
    for (const b of buckets) this.spend.set(b.key, (this.spend.get(b.key) ?? 0) + mills)
    this.reserved.push(buckets)
    if (!this.alerted && this.daily * 2 >= alertBudget) {
      this.alerted = true
      return { verdict: 'half', day: this.day }
    }
    return { verdict: 'ok', day: this.day }
  }
  async fits(buckets: Bucket[], mills: number) {
    if (this.failLimits || this.failBudgetCheck) throw new Error('db down')
    this.checks++
    return buckets.findIndex((b) => (this.spend.get(b.key) ?? 0) + mills > b.budget)
  }
  async release(keys: string[], mills: number, day: string) {
    this.releases.push(day)
    for (const k of keys) this.spend.set(k, Math.max(0, (this.spend.get(k) ?? 0) - mills))
  }
  charges: number[] = []
  async charge(keys: string[], mills: number) {
    this.charges.push(mills)
    for (const k of keys) this.spend.set(k, (this.spend.get(k) ?? 0) + mills)
  }
  async cacheGet(key: string) { return this.cache.get(key) }
  async cachePut(key: string, route: string, body: unknown, ttl: number) {
    if (ttl <= 0) return
    this.puts.push({ route, body, ttl })
    this.cache.set(key, body)
  }
  async cacheDelete(key: string) { this.cache.delete(key) }
}

interface Call { url: string; mask: string | null }
function fakeGoogle(reply: (url: string) => { status?: number; body: unknown }) {
  const calls: Call[] = []
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, mask: new Headers(init?.headers).get('X-Goog-FieldMask') })
    const { status = 200, body } = reply(url)
    return new Response(JSON.stringify(body), { status })
  }) as typeof fetch
  return { f, calls }
}

const details = (id: string) => ({ id, displayName: { text: 'Empire State Building' }, location: { latitude: 40.7484, longitude: -73.9857 } })
const standardGoogle = () => fakeGoogle((url) => {
  if (url.endsWith('places:searchText')) return { body: { places: [{ id: PLACE_ID }] } }
  if (url.includes('/places/') && url.includes('/media')) return { body: { photoUri: 'https://lh3.googleusercontent.com/p/x' } }
  if (url.includes(`/places/${PLACE_ID}`)) return { body: details(PLACE_ID) }
  if (url.endsWith('places:searchNearby')) return { body: { places: [] } }
  return { status: 404, body: {} }
})

function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://x.supabase.co/google${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { apikey: ANON, origin: ORIGIN, 'x-real-ip': '203.0.113.7', 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  })
}
const search = (query = 'Empire State Building', headers?: Record<string, string>) =>
  request('/places/search', { query, near: { latitude: 40.7484, longitude: -73.9857 } }, headers)

describe('place lookup', () => {
  it('is an id-only Text Search, then one Details call with the detail mask', async () => {
    const store = new MemoryStore()
    const g = standardGoogle()
    const res = await createHandler({ config: config(), store, fetch: g.f })(search())
    expect(res.status).toBe(200)
    expect((await res.json()).places[0].id).toBe(PLACE_ID)
    expect(g.calls.map((c) => c.mask)).toEqual([SEARCH_ID_FIELDS, DETAIL_FIELDS])
    expect(store.daily).toBe(COST_MILLS.details) // the id search is free, Details is billed
    expect(store.puts).toEqual([{ route: 'search', body: { id: PLACE_ID }, ttl: CACHE_TTL_SECONDS.search }])
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=3600')
  })

  it('a cached id skips the search', async () => {
    const store = new MemoryStore()
    const g = standardGoogle()
    const handle = createHandler({ config: config(), store, fetch: g.f })
    await handle(search())
    await handle(search())
    expect(g.calls.filter((c) => c.url.endsWith('places:searchText'))).toHaveLength(1)
    expect(store.daily).toBe(2 * COST_MILLS.details)
  })

  it('no match is not cached and bills nothing', async () => {
    const store = new MemoryStore()
    const g = fakeGoogle(() => ({ body: {} }))
    const res = await createHandler({ config: config(), store, fetch: g.f })(search('nowhere at all'))
    expect(await res.json()).toEqual({ places: [] })
    expect(store.cache.size).toBe(0)
    expect(store.daily).toBe(0)
  })

  it('with the daily budget used up, a new query never reaches Text Search', async () => {
    const store = new MemoryStore()
    const g = standardGoogle()
    const handle = createHandler({ config: config({ dailyBudgetMills: COST_MILLS.details, perIpPerMinute: 100 }), store, fetch: g.f })
    expect((await handle(search())).status).toBe(200)
    const calls = g.calls.length
    expect((await handle(search('another place'))).status).toBe(429)
    expect((await handle(search('one more place'))).status).toBe(429)
    expect(g.calls).toHaveLength(calls)
  })

  it('nothing is held while Text Search runs; Details reserves on the day it is made', async () => {
    const store = new MemoryStore()
    const held: number[] = []
    const g = fakeGoogle((url) => {
      if (url.endsWith('places:searchText')) {
        held.push(store.daily)
        store.day = '20261129' // the search answers after UTC midnight
        return { body: { places: [{ id: PLACE_ID }] } }
      }
      return { body: details(PLACE_ID) }
    })
    const res = await createHandler({ config: config(), store, fetch: g.f })(search())
    expect(res.status).toBe(200)
    expect(held).toEqual([0])
    expect(store.daily).toBe(COST_MILLS.details)
    expect(store.checks).toBe(1) // a read-only check before the search
    expect(store.releases).toEqual([]) // nothing reserved, so nothing to give back
  })

  it('at the budget edge, the check reserves nothing, so a call made during the search still fits', async () => {
    const store = new MemoryStore()
    // Room for exactly one Details call: if the search held that while it ran, a photo (7 mills)
    // made meanwhile would not fit and would get a 429.
    const budget = COST_MILLS.details
    let photoDuringSearch = 0
    let handle: (r: Request) => Promise<Response>
    const g = fakeGoogle((url) => {
      if (url.endsWith('places:searchText')) return { body: {} } // finds nothing
      return { body: { photoUri: 'https://lh3.googleusercontent.com/p/x' } }
    })
    const searchFirst = (async (u: RequestInfo | URL, i?: RequestInit) => {
      if (String(u).endsWith('places:searchText')) photoDuringSearch = (await handle(request('/places/photo?name=places/abc/photos/def'))).status
      return g.f(u, i)
    }) as typeof fetch
    handle = createHandler({ config: config({ dailyBudgetMills: budget, ipDailyBudgetMills: budget, perIpPerMinute: 100 }), store, fetch: searchFirst })
    expect(await (await handle(search('no such place'))).json()).toEqual({ places: [] })
    expect(photoDuringSearch).toBe(302)
    expect(store.daily).toBe(COST_MILLS.photo) // the search spent nothing
  })

  it('a search that fails costs nothing and reserves nothing', async () => {
    const store = new MemoryStore()
    const g = fakeGoogle(() => ({ status: 500, body: { error: { status: 'INTERNAL' } } }))
    const res = await createHandler({ config: config(), store, fetch: g.f })(search())
    expect(res.status).toBe(502)
    expect(store.daily).toBe(0)
    expect(store.releases).toEqual([])
  })

  it('a budget check that fails (database down after the minute limit) refuses the search: 503, no Google call', async () => {
    const store = new MemoryStore()
    store.failBudgetCheck = true
    const g = standardGoogle()
    const res = await createHandler({ config: config(), store, fetch: g.f })(search())
    expect(res.status).toBe(503)
    expect(g.calls).toHaveLength(0)
    expect(store.ip.size).toBe(1) // got past the per-minute limit first
  })

  it('a pinned header that goes missing is logged once, not on every request', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const handle = createHandler({ config: { ...config(), ipHeader: 'cf-connecting-ip' }, store: new MemoryStore(), fetch: standardGoogle().f })
    for (let i = 0; i < 3; i++) expect((await handle(search('x', { 'x-real-ip': '192.0.2.1' }))).status).toBe(503)
    expect(error.mock.calls.filter(([m]) => String(m).includes('is missing'))).toHaveLength(1)
  })

  it('a search that exactly fits the budget goes ahead (one Details call)', async () => {
    const store = new MemoryStore()
    const g = standardGoogle()
    const res = await createHandler({ config: config({ dailyBudgetMills: COST_MILLS.details, ipDailyBudgetMills: COST_MILLS.details }), store, fetch: g.f })(search())
    expect(res.status).toBe(200)
    expect(g.calls.map((c) => c.mask)).toEqual([SEARCH_ID_FIELDS, DETAIL_FIELDS])
    expect(store.daily).toBe(COST_MILLS.details)
  })

  it('an unpinned production function logs the missing header once, not on every request', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const handle = createHandler({ config: { ...config(), requirePinnedIp: true, ipHeader: undefined }, store: new MemoryStore(), fetch: standardGoogle().f })
    for (let i = 0; i < 3; i++) expect((await handle(search())).status).toBe(503)
    expect(error.mock.calls.filter(([m]) => String(m).includes('GOOGLE_IP_HEADER is not set'))).toHaveLength(1)
  })

  it('unpinned, a forged forwarding header writes no per-network minute row (the caller would pick it)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store = new MemoryStore()
    const handle = createHandler({ config: { ...config(), requirePinnedIp: true, ipHeader: undefined }, store, fetch: standardGoogle().f })
    for (const ip of ['192.0.2.1', '192.0.2.2', '192.0.2.3']) expect((await handle(search('x', { 'x-real-ip': ip }))).status).toBe(503)
    expect([...store.minute.keys()].filter((k) => /^(ip|ipu):/.test(k))).toEqual([])
    // Pinned, the same request is counted on its network.
    const pinned = new MemoryStore()
    await createHandler({ config: { ...config(), requirePinnedIp: true, ipHeader: 'x-real-ip' }, store: pinned, fetch: standardGoogle().f })(search('x', { 'x-real-ip': '192.0.2.1' }))
    expect([...pinned.minute.keys()].filter((k) => k.startsWith('ip:'))).toHaveLength(1)
  })

  it('a search is refused (429) once a Details call wouldn’t fit, before reaching Google', async () => {
    const store = new MemoryStore()
    const g = standardGoogle()
    const res = await createHandler({ config: config({ dailyBudgetMills: COST_MILLS.details - 1 }), store, fetch: g.f })(search())
    expect(res.status).toBe(429)
    expect(g.calls).toHaveLength(0)
  })

  it('a retired cached id is dropped and looked up again once', async () => {
    const store = new MemoryStore()
    let moved = false
    const g = fakeGoogle((url) => {
      if (url.endsWith('places:searchText')) return { body: { places: [{ id: moved ? NEW_ID : PLACE_ID }] } }
      if (url.includes(`/places/${PLACE_ID}`)) return moved ? { status: 404, body: { error: { status: 'NOT_FOUND' } } } : { body: details(PLACE_ID) }
      if (url.includes(`/places/${NEW_ID}`)) return { body: details(NEW_ID) }
      return { status: 404, body: {} }
    })
    const handle = createHandler({ config: config(), store, fetch: g.f })
    await handle(search())
    moved = true
    const res = await handle(search())
    expect((await res.json()).places[0].id).toBe(NEW_ID)
    expect([...store.cache.values()]).toEqual([{ id: NEW_ID }])
  })

  it('a search that still returns the dead id gives up after one Details call', async () => {
    const store = new MemoryStore()
    let dead = false
    const g = fakeGoogle((url) => {
      if (url.endsWith('places:searchText')) return { body: { places: [{ id: PLACE_ID }] } }
      if (url.includes(`/places/${PLACE_ID}`)) return dead ? { status: 404, body: {} } : { body: details(PLACE_ID) }
      return { status: 404, body: {} }
    })
    const handle = createHandler({ config: config(), store, fetch: g.f })
    await handle(search())
    dead = true
    const spent = store.daily
    const res = await handle(search())
    expect(await res.json()).toEqual({ places: [] })
    expect(store.daily - spent).toBe(0) // one Details call, not two, and Google doesn't bill the 404
    expect(g.calls.filter((c) => c.mask === DETAIL_FIELDS)).toHaveLength(2) // first view, then the 404 only
    expect(store.cache.size).toBe(0) // the dead id isn't put back
  })

  it('an unreadable Details reply is a 502 and caches nothing', async () => {
    const store = new MemoryStore()
    const g = fakeGoogle((url) => (url.endsWith('places:searchText') ? { body: { places: [{ id: PLACE_ID }] } } : { body: 'not a place' }))
    const res = await createHandler({ config: config(), store, fetch: g.f })(search())
    expect(res.status).toBe(502)
    expect(store.cache.size).toBe(0)
  })

  it('a 200 with the wrong shape is a no-store 502, not a cacheable empty result', async () => {
    const cases: [string, unknown, Request][] = [
      ['search: places not a list', { places: null }, search()],
      ['search: an entry without an id', { places: [{}] }, search()],
      ['list: a null entry', { places: [null] }, request('/places/list', { query: 'cafe' })],
      ['list: an entry with a bad id', { places: [{ id: '../x' }] }, request('/places/list', { query: 'cafe' })],
      ['nearby: a string entry', { places: ['x'] }, request('/places/nearby', { latitude: 40, longitude: -73, types: ['cafe'] })],
      ['transit: a null route', { routes: [null] }, request('/transit', { origin: { latitude: 40, longitude: -73 }, destination: { latitude: 41, longitude: -73 } })],
      ['list: places not a list', { places: { id: 'x' } }, request('/places/list', { query: 'cafe' })],
      ['nearby: places not a list', { places: 'none' }, request('/places/nearby', { latitude: 40, longitude: -73, types: ['cafe'] })],
      ['photo: bare https://', { photoUri: 'https://' }, request('/places/photo?name=places/abc/photos/def')],
      ['photo: not https', { photoUri: 'http://lh3.googleusercontent.com/p' }, request('/places/photo?name=places/abc/photos/def')],
      ['photo: credentials in URL', { photoUri: 'https://user:pw@evil.example/p' }, request('/places/photo?name=places/abc/photos/def')],
      ['photo: non-Google host', { photoUri: 'https://images.example/p' }, request('/places/photo?name=places/abc/photos/def')],
      ['transit: routes not a list', { routes: {} }, request('/transit', { origin: { latitude: 40, longitude: -73 }, destination: { latitude: 41, longitude: -73 } })],
    ]
    for (const [name, body, req] of cases) {
      const store = new MemoryStore()
      const f = (async () => new Response(JSON.stringify(body))) as typeof fetch
      const res = await createHandler({ config: config(), store, fetch: f })(req)
      expect(res.status, name).toBe(502)
      expect(res.headers.get('Cache-Control'), name).toBe('no-store')
      expect(store.cache.size, name).toBe(0)
    }
  })

  it('no results (Google leaves the list out) is still an ordinary empty result', async () => {
    const f = (async () => new Response('{}')) as typeof fetch
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: f })
    const list = await handle(request('/places/list', { query: 'cafe' }))
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual({})
    expect(await (await handle(search())).json()).toEqual({ places: [] })
  })

  it('a 200 whose body can’t be read is a 502 nothing caches, and keeps its reservation', async () => {
    for (const route of ['search', 'list', 'nearby', 'photo'] as const) {
      const store = new MemoryStore()
      const f = (async (url: RequestInfo | URL) => (String(url).endsWith('places:searchText') && route === 'search'
        ? new Response(JSON.stringify({ places: [{ id: PLACE_ID }] }))
        : new Response('{"places": [', { status: 200 }))) as typeof fetch
      const handle = createHandler({ config: config(), store, fetch: f })
      const res = await handle(
        route === 'search' ? search()
          : route === 'list' ? request('/places/list', { query: 'cafe' })
            : route === 'nearby' ? request('/places/nearby', { latitude: 40, longitude: -73, types: ['cafe'] })
              : request('/places/photo?name=places/abc/photos/def'),
      )
      expect(res.status, route).toBe(502)
      expect(res.headers.get('Cache-Control'), route).toBe('no-store')
      expect(store.cache.size, route).toBe(0)
      expect(store.daily, route).toBeGreaterThan(0)
    }
  })

  it('an id is cached only once Details accepts it', async () => {
    const store = new MemoryStore()
    const g = fakeGoogle((url) => (url.endsWith('places:searchText') ? { body: { places: [{ id: PLACE_ID }] } } : { status: 404, body: {} }))
    await createHandler({ config: config(), store, fetch: g.f })(search())
    expect(store.cache.size).toBe(0)
  })

  it('bad requests are refused before any spend is reserved', async () => {
    const store = new MemoryStore()
    const g = standardGoogle()
    const handle = createHandler({ config: config({ perIpPerMinute: 100 }), store, fetch: g.f })
    const bad = [
      request('/places/search', { query: '  ' }),
      request('/places/search', 'not json'),
      request('/places/search', 'null'),
      request('/places/search', '[1,2]'),
      request('/places/search', { query: 'x'.repeat(301) }),
      request('/places/search', { query: 'cafe', near: { latitude: 999, longitude: 0 } }),
      request('/places/list', { query: 'cafe', center: { latitude: 'x', longitude: 0 } }),
      request('/places/nearby', { latitude: 'x' }),
      request('/places/nearby', { latitude: 91, longitude: 0, types: ['cafe'] }),
      request('/places/nearby', { latitude: 40, longitude: -73, types: [] }),
      request('/places/nearby', { latitude: 40, longitude: -73, types: [1] }),
      request('/places/nearby', { latitude: 40, longitude: -73, types: Array(11).fill('cafe') }),
      request('/transit', { origin: { latitude: 40, longitude: -73 }, destination: null }),
      request('/transit', { origin: { latitude: 40, longitude: -73 }, destination: { latitude: 41, longitude: -73 }, departureTime: 'soon' }),
      request('/transit', { origin: { latitude: 40, longitude: -73 }, destination: { latitude: 41, longitude: -73 }, departureTime: '2026-11-28' }),
      request('/places/photo?name=../../etc'),
      request('/places/photo?name=places/abc/photos/def/media%3FmaxWidthPx%3D4800'),
      request('/places/photo?name=places/abc/photos/def%26key%3Dx'),
      request('/places/photo?name=places/abc:searchText/photos/def'),
    ]
    for (const r of bad) expect((await handle(r)).status, r.url).toBe(400)
    expect(store.daily).toBe(0)
    expect(g.calls).toHaveLength(0)
  })

  it('photo URLs are built from validated segments', async () => {
    const g = standardGoogle()
    await createHandler({ config: config(), store: new MemoryStore(), fetch: g.f })(request('/places/photo?name=places/ChIJabc_-1/photos/AUc7t-xyz_9&maxWidth=400.7'))
    expect(g.calls[0].url).toBe('https://places.googleapis.com/v1/places/ChIJabc_-1/photos/AUc7t-xyz_9/media?maxWidthPx=401&skipHttpRedirect=true')
  })
})

describe('limits', () => {
  it('production refuses billed calls until GOOGLE_IP_HEADER is pinned, and works once it is', async () => {
    const g = standardGoogle()
    const unpinned = createHandler({ config: { ...config(), requirePinnedIp: true }, store: new MemoryStore(), fetch: g.f })
    expect((await unpinned(search())).status).toBe(503)
    expect((await unpinned(request('/places/photo?name=../../etc'))).status).toBe(400) // the free rollout probe still answers
    expect(g.calls).toHaveLength(0)
    const pinned = createHandler({ config: { ...config(), requirePinnedIp: true, ipHeader: 'x-real-ip' }, store: new MemoryStore(), fetch: g.f })
    expect((await pinned(search())).status).toBe(200)
  })

  it('the daily budget returns 429 until UTC midnight and stops calling Google', async () => {
    const store = new MemoryStore()
    const g = standardGoogle()
    const handle = createHandler({ config: config({ dailyBudgetMills: 2 * COST_MILLS.nearby, perIpPerMinute: 100 }), store, fetch: g.f })
    const responses = []
    for (let i = 0; i < 4; i++) responses.push(await handle(request('/places/nearby', { latitude: 40, longitude: -73, types: ['cafe'] })))
    expect(responses.map((r) => r.status)).toEqual([200, 200, 429, 429])
    expect(Number(responses[2].headers.get('Retry-After'))).toBeGreaterThan(0)
    expect(Number(responses[2].headers.get('Retry-After'))).toBeLessThanOrEqual(86_400)
    expect(g.calls).toHaveLength(2)
  })

  it('one IP can spend only its daily share; others still get through', async () => {
    const store = new MemoryStore()
    const g = standardGoogle()
    const handle = createHandler({ config: config({ ipDailyBudgetMills: 3 * COST_MILLS.photo, dailyBudgetMills: 1000, perIpPerMinute: 100 }), store, fetch: g.f })
    const photo = (ip: string) => handle(request('/places/photo?name=places/abc/photos/def', undefined, { 'x-real-ip': ip }))
    const statuses = []
    for (let i = 0; i < 4; i++) statuses.push((await photo('203.0.113.50')).status)
    expect(statuses).toEqual([302, 302, 302, 429])
    expect((await photo('198.51.100.60')).status).toBe(302)
  })

  it('the per-IP limit returns 429; other IPs are unaffected', async () => {
    const store = new MemoryStore()
    const g = standardGoogle()
    const handle = createHandler({ config: config({ perIpPerMinute: 2 }), store, fetch: g.f })
    const statuses = []
    for (let i = 0; i < 3; i++) statuses.push((await handle(search())).status)
    expect(statuses).toEqual([200, 200, 429])
    expect((await handle(search('Empire State Building', { 'x-real-ip': '198.51.100.1' }))).status).toBe(200)
  })

  it('fails closed when the limits can’t be checked', async () => {
    const g = standardGoogle()
    const store = new MemoryStore()
    store.failLimits = true
    expect((await createHandler({ config: config(), store, fetch: g.f })(search())).status).toBe(503)
    expect((await createHandler({ config: config(), store: null, fetch: g.f })(search())).status).toBe(503)
    expect(g.calls).toHaveLength(0)
  })

  it('the kill switch turns Google routes off but not the cameras', async () => {
    const g = fakeGoogle(() => ({ body: [] }))
    const handle = createHandler({ config: config({ disabled: true }), store: new MemoryStore(), fetch: g.f })
    expect((await handle(search())).status).toBe(503)
    expect((await handle(request('/nyc/cameras'))).status).toBe(200)
    expect(g.calls.map((c) => c.url)).toEqual(['https://webcams.nyctmc.org/api/cameras'])
  })

  it('refuses other origins and a missing key', async () => {
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: standardGoogle().f })
    expect((await handle(search('x', { origin: 'http://localhost:5173' }))).status).toBe(403)
    expect((await handle(search('x', { apikey: 'wrong' }))).status).toBe(401)
  })
})

describe('spend Google doesn’t bill is given back', () => {
  it('on an error reply, to the day it was reserved on; a call that never answers keeps it', async () => {
    const store = new MemoryStore()
    let mode: 'error' | 'throw' | 'ok' = 'error'
    const f = (async () => {
      if (mode === 'throw') throw new Error('network down')
      // The reply arrives after UTC midnight: the refund must still go to the reservation's day.
      store.day = '20261129'
      return new Response(JSON.stringify(mode === 'ok' ? { places: [] } : { error: {} }), { status: mode === 'ok' ? 200 : 500 })
    }) as typeof fetch
    const handle = createHandler({ config: config({ perIpPerMinute: 100 }), store, fetch: f })
    const nearby = () => handle(request('/places/nearby', { latitude: 40, longitude: -73, types: ['cafe'] }))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await nearby()).status).toBe(502)
    expect(store.releases).toEqual(['20261128'])
    expect(store.daily).toBe(0)
    expect([...store.ipDaily.values()]).toEqual([0])
    mode = 'throw'
    const thrown = await nearby()
    expect(thrown.status).toBe(500)
    expect(await thrown.json()).toEqual({ error: 'internal error' }) // the error's own message stays in the log
    expect(store.daily).toBe(COST_MILLS.nearby) // outcome unknown: Google may have billed it
    expect(store.releases).toHaveLength(1)
  })

  it('a pinned IP header that is missing refuses (503) rather than pooling every caller', async () => {
    const g = standardGoogle()
    const handle = createHandler({ config: { ...config(), ipHeader: 'cf-connecting-ip' }, store: new MemoryStore(), fetch: g.f })
    expect((await handle(search('x', { 'x-real-ip': '192.0.2.1' }))).status).toBe(503)
    expect(g.calls).toHaveLength(0)
  })

  it('caller buckets are keyed with the secret, so they can’t be recomputed from an address', async () => {
    const tag = async (ipKey: string) => (await createHandler({ config: { ...config(), ipKey }, store: new MemoryStore(), fetch: standardGoogle().f })(search('x', { 'x-real-ip': '192.0.2.1' }))).headers.get('X-Kova-Ip-Bucket')
    const { sha256 } = await import('./policy')
    expect(await tag('one')).not.toBe(await tag('two'))
    expect(await tag('one')).not.toBe((await sha256('kova-google-rate:192.0.2.1')).slice(0, 12))
    expect((await createHandler({ config: { ...config(), ipKey: '' }, store: new MemoryStore(), fetch: standardGoogle().f })(search())).status).toBe(503)
  })

  it('the NYC camera list is fetched at most once a minute, once for requests that arrive together', async () => {
    const g = fakeGoogle(() => ({ body: [] }))
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: g.f })
    const together = await Promise.all([1, 2, 3].map(() => handle(request('/nyc/cameras'))))
    expect(together.map((r) => r.status)).toEqual([200, 200, 200])
    expect((await handle(request('/nyc/cameras'))).status).toBe(200)
    expect(g.calls).toHaveLength(1)
  })

  it('a failed camera refresh serves the last list', async () => {
    let up = true
    const f = (async () => (up ? new Response(JSON.stringify([{ id: 'c1', isOnline: 'true', imageUrl: 'https://x/c1.jpg', latitude: 40.7, longitude: -74 }])) : new Response('', { status: 500 }))) as typeof fetch
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValue(1_000_000)
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: f })
    expect((await (await handle(request('/nyc/cameras'))).json())).toHaveLength(1)
    up = false
    now.mockReturnValue(1_000_000 + 120_000)
    const stale = await handle(request('/nyc/cameras'))
    expect(stale.status).toBe(200)
    expect(await stale.json()).toHaveLength(1)
    // ...and backs off: the next 30 s are served from memory without waiting on NYC DOT.
    let calls = 0
    const counting = (async (...a: Parameters<typeof fetch>) => { calls++; return f(...a) }) as typeof fetch
    const handle2 = createHandler({ config: config(), store: new MemoryStore(), fetch: counting })
    up = true
    now.mockReturnValue(2_000_000)
    await handle2(request('/nyc/cameras'))
    up = false
    now.mockReturnValue(2_000_000 + 61_000)
    await handle2(request('/nyc/cameras')) // refresh fails, last list served
    now.mockReturnValue(2_000_000 + 61_000 + 20_000)
    expect((await handle2(request('/nyc/cameras'))).status).toBe(200)
    expect(calls).toBe(2) // no third fetch within 30 s of the failed one
    now.mockReturnValue(2_000_000 + 61_000 + 31_000)
    await handle2(request('/nyc/cameras'))
    expect(calls).toBe(3)
    now.mockRestore()
  })

  it('with no list yet and NYC DOT down, camera requests get a 502 at once for 30 s', async () => {
    let calls = 0
    const f = (async () => { calls++; return new Response('', { status: 503 }) }) as typeof fetch
    const now = vi.spyOn(Date, 'now').mockReturnValue(5_000_000)
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: f })
    expect((await handle(request('/nyc/cameras'))).status).toBe(502)
    now.mockReturnValue(5_000_000 + 20_000)
    expect((await handle(request('/nyc/cameras'))).status).toBe(502)
    expect(calls).toBe(1) // answered without trying NYC DOT again
    now.mockReturnValue(5_000_000 + 31_000)
    await handle(request('/nyc/cameras'))
    expect(calls).toBe(2)
  })

  it('a camera list that isn’t a list is a 502 and isn’t kept', async () => {
    const g = fakeGoogle(() => ({ body: { cameras: [] } }))
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: g.f })
    const res = await handle(request('/nyc/cameras'))
    expect(res.status).toBe(502)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect((await handle(request('/nyc/cameras'))).status).toBe(502)
    expect(g.calls).toHaveLength(1) // not kept, and the next try waits 30 s (see the test above)
  })

  it('every Google call has a timeout', async () => {
    const signals: (AbortSignal | null | undefined)[] = []
    const f = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init?.signal)
      return new Response(JSON.stringify({ places: [] }))
    }) as typeof fetch
    await createHandler({ config: config(), store: new MemoryStore(), fetch: f })(request('/places/nearby', { latitude: 40, longitude: -73, types: ['cafe'] }))
    expect(signals).toHaveLength(1)
    expect(signals[0]).toBeInstanceOf(AbortSignal)
  })

  it('tags each reply with the header and bucket used for the caller (no address)', async () => {
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: standardGoogle().f })
    const a = await handle(search('x', { 'x-real-ip': '192.0.2.1' }))
    const b = await handle(search('x', { 'x-real-ip': '192.0.2.2' }))
    expect(a.headers.get('X-Kova-Ip-Source')).toBe('x-real-ip')
    expect(a.headers.get('X-Kova-Ip-Bucket')).toMatch(/^[0-9a-f]{12}$/)
    expect(a.headers.get('X-Kova-Ip-Bucket')).not.toBe(b.headers.get('X-Kova-Ip-Bucket'))
    expect([...a.headers.values()].join(' ')).not.toContain('192.0.2.1')
    const pinned = createHandler({ config: { ...config(), ipHeader: 'cf-connecting-ip' }, store: new MemoryStore(), fetch: standardGoogle().f })
    const c = await pinned(search('x', { 'cf-connecting-ip': '198.51.100.1', 'x-real-ip': '192.0.2.1' }))
    const d = await pinned(search('x', { 'cf-connecting-ip': '198.51.100.1', 'x-real-ip': '192.0.2.2' }))
    expect(c.headers.get('X-Kova-Ip-Source')).toBe('cf-connecting-ip')
    expect(c.headers.get('X-Kova-Ip-Bucket')).toBe(d.headers.get('X-Kova-Ip-Bucket'))
  })

  it('crossing half the daily budget logs an alert once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const handle = createHandler({ config: config({ dailyBudgetMills: 4 * COST_MILLS.photo, perIpPerMinute: 100 }), store: new MemoryStore(), fetch: standardGoogle().f })
    for (let i = 0; i < 4; i++) await handle(request('/places/photo?name=places/abc/photos/def'))
    expect(warn.mock.calls.filter(([m]) => String(m).startsWith('GOOGLE_SPEND_ALERT'))).toHaveLength(1)
    warn.mockRestore()
  })
})

describe('lists, shelves and photos', () => {
  it('lists and shelves use the Pro mask', async () => {
    const g = standardGoogle()
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: g.f })
    await handle(request('/places/list', { query: 'coffee', center: { latitude: 40, longitude: -73 }, radius: 1000 }))
    await handle(request('/places/nearby', { latitude: 40, longitude: -73, types: ['cafe'] }))
    expect(g.calls.map((c) => c.mask)).toEqual([LIST_FIELDS, LIST_FIELDS])
  })

  it('a photo redirect may be kept by the browser only, names the allowed origin, and isn’t varied by Origin', async () => {
    const res = await createHandler({ config: config(), store: new MemoryStore(), fetch: standardGoogle().f })(request('/places/photo?name=places/abc/photos/def&maxWidth=400'))
    expect(res.status).toBe(302)
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=86400')
    // Never `*`: only the web app's origin may read the redirect.
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
    // One cached redirect serves a CORS load and a plain retry alike, so a retry costs nothing.
    expect(res.headers.get('Vary')).toBeNull()
    const plain = await createHandler({ config: config(), store: new MemoryStore(), fetch: standardGoogle().f })(request('/places/photo?name=places/abc/photos/def', undefined, { origin: '' }))
    expect(plain.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN)
  })

  it('with several allowed origins, the photo redirect echoes the caller’s and varies by Origin', async () => {
    const other = 'https://beta.kovamaps.com'
    const res = await createHandler({ config: { ...config(), origins: [ORIGIN, other] }, store: new MemoryStore(), fetch: standardGoogle().f })(request('/places/photo?name=places/abc/photos/def', undefined, { origin: other }))
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(other)
    expect(res.headers.get('Vary')).toBe('Origin')
  })
})

// ── iOS and Android routes, sessions and per-caller budgets (supabase/functions/google/README.md) ──────────────

const USER_TOKEN = 'user-token'
const ANON_USER_TOKEN = 'anonymous-user-token'
const INSTALL = '3f2b8c1e-9d4a-4b6f-8e2d-1a2b3c4d5e6f'
const verifyUser = async (token: string) =>
  token === USER_TOKEN ? { id: 'user-1', anonymous: false }
    : token === 'user-2' ? { id: 'user-2', anonymous: false }
      : token === ANON_USER_TOKEN ? { id: 'anon-1', anonymous: true }
        : null
const signedIn = (token = USER_TOKEN) => ({ authorization: `Bearer ${token}` })
const mobile = (headers: Record<string, string> = {}) => ({ origin: '', 'x-kova-platform': 'ios', 'x-kova-install': INSTALL, ...headers })

const anyGoogle = () => fakeGoogle((url) => {
  if (url.includes('places:autocomplete')) return { body: { suggestions: [] } }
  if (url.includes('places:searchText') || url.includes('places:searchNearby')) return { body: { places: [{ id: PLACE_ID }] } }
  if (url.includes('routes.googleapis.com')) return { body: { routes: [{ duration: '60s' }] } }
  if (url.includes('generativelanguage.googleapis.com')) return { body: { candidates: [{ content: { parts: [{ text: 'hi' }] } }] } }
  if (url.includes(`/places/${PLACE_ID}`)) return { body: details(PLACE_ID) }
  return { status: 404, body: {} }
})
const gemini = { model: 'gemini-3.8-flash', contents: [{ role: 'user', parts: [{ text: 'coffee near me?' }] }] }
const geminiConfig = (over: Partial<Config['limits']> = {}): Config => ({ ...config({ perIpPerMinute: 100, ...over }), geminiKey: 'gk', gemini: { models: ['gemini-3.8-flash'], maxOutputTokens: 1024, maxThinkingTokens: 8192, pricing: { 'gemini-3.8-flash': { inPerM: 0.5, outPerM: 3, inputTokens: 65_536 } } } })
const placeDetails = (fieldMask = 'id,displayName,rating,reviews') => ({ placeId: PLACE_ID, fieldMask })
const drive = { origin: { location: { latLng: { latitude: 40, longitude: -73 } } }, destination: { location: { latLng: { latitude: 40.1, longitude: -73 } } }, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE_OPTIMAL', fieldMask: 'routes.duration,routes.polyline.encodedPolyline' }

describe('mobile routes', () => {
  it('each route reaches only its fixed Google host, with the caller’s allowed mask', async () => {
    const g = anyGoogle()
    const handle = createHandler({ config: geminiConfig(), store: new MemoryStore(), fetch: g.f, verifyUser })
    const cases: [string, unknown, string, string | null][] = [
      ['/places/autocomplete', { input: 'cof', sessionToken: 'abc' }, 'https://places.googleapis.com/v1/places:autocomplete', 'suggestions.placePrediction.placeId,suggestions.placePrediction.text,suggestions.placePrediction.structuredFormat,suggestions.placePrediction.types,suggestions.placePrediction.distanceMeters'],
      ['/places/textsearch', { textQuery: 'coffee', fieldMask: 'places.id,places.displayName' }, 'https://places.googleapis.com/v1/places:searchText', 'places.id,places.displayName'],
      ['/places/nearbysearch', { includedTypes: ['cafe'], fieldMask: 'places.id,places.rating', locationRestriction: { circle: { center: { latitude: 40, longitude: -73 }, radius: 2000 } } }, 'https://places.googleapis.com/v1/places:searchNearby', 'places.id,places.rating'],
      ['/places/details', placeDetails(), `https://places.googleapis.com/v1/places/${PLACE_ID}`, 'id,displayName,rating,reviews'],
      ['/routes', drive, 'https://routes.googleapis.com/directions/v2:computeRoutes', 'routes.duration,routes.polyline.encodedPolyline'],
      ['/gemini', gemini, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', null],
    ]
    for (const [path, body, url, mask] of cases) {
      const res = await handle(request(path, body, mobile(signedIn())))
      expect(res.status, path).toBe(200)
      const call = g.calls.at(-1)!
      expect(call.url, path).toBe(url)
      expect(call.mask, path).toBe(mask)
    }
  })

  it('bills by the field mask and options asked for', async () => {
    const store = new MemoryStore()
    const handle = createHandler({ config: geminiConfig(), store, fetch: anyGoogle().f, verifyUser })
    const spent = async (path: string, body: unknown) => {
      const before = store.daily
      expect((await handle(request(path, body, mobile(signedIn())))).status, path).toBe(200)
      return store.daily - before
    }
    expect(await spent('/places/textsearch', { textQuery: 'coffee', fieldMask: 'places.id' })).toBe(0) // free id-only search
    expect(await spent('/places/textsearch', { textQuery: 'coffee', fieldMask: 'places.id,places.location' })).toBe(COST_MILLS.textPro)
    expect(await spent('/places/textsearch', { textQuery: 'coffee', fieldMask: 'places.id,places.rating' })).toBe(COST_MILLS.textEnterprise)
    expect(await spent('/places/details', placeDetails('id,displayName'))).toBe(COST_MILLS.detailsPro)
    expect(await spent('/places/details', placeDetails('id,rating'))).toBe(COST_MILLS.detailsEnterprise)
    expect(await spent('/places/details', placeDetails())).toBe(COST_MILLS.detailsAtmosphere)
    expect(await spent('/routes', { ...drive, routingPreference: undefined })).toBe(COST_MILLS.routesEssentials)
    expect(await spent('/routes', { ...drive, routingPreference: 'TRAFFIC_AWARE' })).toBe(COST_MILLS.routesPro)
    expect(await spent('/routes', drive)).toBe(COST_MILLS.routesEnterprise)
    expect(await spent('/routes', { ...drive, routingPreference: undefined, extraComputations: ['TRAFFIC_ON_POLYLINE'] })).toBe(COST_MILLS.routesEnterprise)
    const transit = { ...drive, travelMode: 'TRANSIT', routingPreference: undefined, fieldMask: 'routes.legs.steps.transitDetails' }
    expect(await spent('/routes', transit)).toBe(COST_MILLS.routesPro)
    expect(await spent('/places/autocomplete', { input: 'x' })).toBe(COST_MILLS.autocomplete)
    // The fake reply has no usageMetadata, so the whole upper bound stays reserved.
    // Sized from the request (bytes × 1.25 + framing, + 10%), never the model's full context.
    expect(await spent('/gemini', gemini)).toBe(33)
  })

  it('refuses masks, fields and values outside the contract before any spend or Google call', async () => {
    const store = new MemoryStore()
    const g = anyGoogle()
    const handle = createHandler({ config: geminiConfig(), store, fetch: g.f, verifyUser })
    const bad: [string, unknown][] = [
      ['/places/textsearch', { textQuery: 'coffee', fieldMask: 'places.*' }],
      ['/places/textsearch', { textQuery: 'coffee', fieldMask: 'places.id,places.reviews' }],
      ['/places/textsearch', { textQuery: 'coffee', fieldMask: 'id' }],
      ['/places/textsearch', { textQuery: 'coffee', fieldMask: 'places.id', key: 'x' }],
      ['/places/textsearch', { textQuery: 'coffee', fieldMask: 'places.id', maxResultCount: 50 }],
      ['/places/details', { placeId: '../../x', fieldMask: 'id' }],
      ['/places/details', { placeId: PLACE_ID, fieldMask: 'id,generativeSummary' }],
      ['/places/details', { placeId: PLACE_ID }],
      ['/places/nearbysearch', { includedTypes: ['cafe'], includedPrimaryTypes: ['cafe'], fieldMask: 'places.id', locationRestriction: { circle: { center: { latitude: 40, longitude: -73 }, radius: 10 } } }],
      ['/places/nearbysearch', { includedTypes: ['cafe'], fieldMask: 'places.id', locationRestriction: { circle: { center: { latitude: 40, longitude: -73 }, radius: 90_000 } } }],
      ['/places/autocomplete', { input: '' }],
      ['/places/autocomplete', { input: 'x', sessionToken: 'a b' }],
      ['/routes', { ...drive, travelMode: 'TWO_WHEELER' }],
      ['/routes', { ...drive, fieldMask: 'routes.*' }],
      ['/routes', { ...drive, travelMode: 'WALK' }], // routingPreference is DRIVE-only
      ['/routes', { ...drive, intermediates: Array(11).fill(drive.origin) }],
      ['/routes', { ...drive, origin: { address: 'x' } }],
      ['/gemini', { ...gemini, model: 'gemini-ultra' }],
      ['/gemini', { ...gemini, tools: [{ googleSearch: {} }] }],
      ['/gemini', { ...gemini, contents: [{ role: 'user', parts: [{ fileData: { fileUri: 'gs://x' } }] }] }],
      ['/gemini', { ...gemini, contents: [{ role: 'system', parts: [{ text: 'x' }] }] }],
      ['/gemini', { ...gemini, safetySettings: [] }],
    ]
    for (const [path, body] of bad) expect((await handle(request(path, body, mobile(signedIn())))).status, `${path} ${JSON.stringify(body)}`).toBe(400)
    expect(store.daily).toBe(0)
    expect(g.calls).toHaveLength(0)
  })

  it('Gemini: signed-in only, output tokens clamped, upstream body rebuilt', async () => {
    const bodies: unknown[] = []
    const f = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)))
      expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('gk')
      return new Response(JSON.stringify({ candidates: [] }))
    }) as typeof fetch
    const handle = createHandler({ config: geminiConfig(), store: new MemoryStore(), fetch: f, verifyUser })
    expect((await handle(request('/gemini', gemini, mobile()))).status).toBe(403)
    expect((await handle(request('/gemini', gemini, mobile(signedIn(ANON_USER_TOKEN))))).status).toBe(403)
    expect(bodies).toHaveLength(0)
    const res = await handle(request('/gemini', { ...gemini, systemInstruction: { parts: [{ text: 'be brief' }] }, generationConfig: { temperature: 0.4, maxOutputTokens: 50_000 } }, mobile(signedIn())))
    expect(res.status).toBe(200)
    expect(bodies[0]).toEqual({ system_instruction: { parts: [{ text: 'be brief' }] }, contents: gemini.contents, generationConfig: { maxOutputTokens: 1024 + 8192, temperature: 0.4, thinkingConfig: { thinkingLevel: 'LOW' } } })
  })

  it('Gemini reserves its upper bound, then gives back what the reply’s usage shows unspent', async () => {
    const store = new MemoryStore()
    const usage = { promptTokenCount: 1000, candidatesTokenCount: 200, thoughtsTokenCount: 300 }
    const f = (async () => new Response(JSON.stringify({ candidates: [], usageMetadata: usage }))) as typeof fetch
    const handle = createHandler({ config: geminiConfig(), store, fetch: f, verifyUser })
    expect((await handle(request('/gemini', gemini, mobile(signedIn())))).status).toBe(200)
    expect(store.daily).toBe(Math.ceil((1000 * 0.5 + 500 * 3) / 1e6 * 1000)) // 2 mills
    expect(store.reserved[0]).toBeDefined()
  })

  it('Gemini requires room for its request’s input bound and the output ceiling', async () => {
    const store = new MemoryStore()
    const handle = createHandler({ config: geminiConfig({ userDailyBudgetMills: 32 }), store, fetch: anyGoogle().f, verifyUser })
    const res = await handle(request('/gemini', gemini, mobile(signedIn())))
    expect(res.status).toBe(429) // (bytes × 1.25 + 4096) input and 9216 output tokens, + 10%: 33 mills
    expect((await res.json()).limit).toBe('user')
    // Nothing in flight to come back: the budget won't have room before the reset.
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(60)
  })

  it('Retry-After is a minute only when the call would fit once in-flight Gemini reservations come back', async () => {
    const store = new MemoryStore()
    // Room for one call's reservation (33 mills), not two; the first never answers.
    const handle = createHandler({ config: geminiConfig({ userDailyBudgetMills: 40 }), store, fetch: (async () => new Promise<Response>(() => {})) as typeof fetch, verifyUser })
    void handle(request('/gemini', gemini, mobile(signedIn())))
    await vi.waitFor(() => expect(store.daily).toBe(33))
    const res = await handle(request('/gemini', gemini, mobile(signedIn())))
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('60')
    // Real spend fills it too (8 mills charged): even with the reservation back it can't fit.
    await store.charge([...store.spend.keys()].filter((k) => k.startsWith('user:')), 8)
    const later = await handle(request('/gemini', gemini, mobile(signedIn())))
    expect(Number(later.headers.get('Retry-After'))).toBeGreaterThan(60)
  })

  it('a Gemini answer is returned even when settling its reservation fails', async () => {
    const store = new MemoryStore()
    store.release = async () => { throw new Error('db down') }
    store.charge = async () => { throw new Error('db down') }
    const usage = { promptTokenCount: 10, candidatesTokenCount: 5 }
    const f = (async () => new Response(JSON.stringify({ candidates: [], usageMetadata: usage }), { status: 200 })) as typeof fetch
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await createHandler({ config: geminiConfig(), store, fetch: f, verifyUser })(request('/gemini', gemini, mobile(signedIn())))
    expect(res.status).toBe(200)
    expect(errors.mock.calls.some((c) => String(c[0]).startsWith('GOOGLE_SPEND_ALERT'))).toBe(true)
    errors.mockRestore()
  })

  it('a minute needs every bucket the call uses to have room once reservations are back, not just the one that refused', async () => {
    const store = new MemoryStore()
    // The global budget refuses (full of the first call's reservation), but the user's own budget is
    // full of real spend: given back, the reservation frees global only, so the reset it is.
    const handle = createHandler({ config: geminiConfig({ dailyBudgetMills: 40, userDailyBudgetMills: 40 }), store, fetch: (async () => new Promise<Response>(() => {})) as typeof fetch, verifyUser })
    void handle(request('/gemini', gemini, mobile(signedIn())))
    await vi.waitFor(() => expect(store.daily).toBe(33))
    await store.charge([...store.spend.keys()].filter((k) => k.startsWith('user:')), 8)
    const res = await handle(request('/gemini', gemini, mobile(signedIn())))
    expect((await res.json()).limit).toBe('global')
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(60)
  })

  it('a long conversation reserves more than a short one, and never more than the model’s context', async () => {
    const long = { ...gemini, contents: [{ role: 'user', parts: [{ text: 'x'.repeat(100_000) }] }] }
    const store = new MemoryStore()
    const handle = createHandler({ config: geminiConfig(), store, fetch: (async () => new Promise<Response>(() => {})) as typeof fetch, verifyUser })
    void handle(request('/gemini', long, mobile(signedIn())))
    await vi.waitFor(() => expect(store.daily).toBeGreaterThan(0))
    expect(store.daily).toBe(Math.ceil((65_536 * 0.5 + (1024 + 8192) * 3) / 1e6 * 1.1 * 1000)) // capped at 65,536 tokens
  })

  it('eight overlapping Gemini calls hold only a small part of the day’s budget', async () => {
    const store = new MemoryStore()
    const cfg = { ...geminiConfig({ dailyBudgetMills: 20_000, userDailyBudgetMills: 3_000, signedInIpDailyBudgetMills: 20_000 }), gemini: { models: ['gemini-3.5-flash'], maxOutputTokens: 1024, maxThinkingTokens: 8192, pricing: { 'gemini-3.5-flash': { inPerM: 2.5, outPerM: 15, inputTokens: 1_048_576 } } } }
    const handle = createHandler({ config: cfg, store, fetch: (async () => new Promise<Response>(() => {})) as typeof fetch, verifyUser })
    for (let i = 0; i < 8; i++) void handle(request('/gemini', { ...gemini, model: 'gemini-3.5-flash' }, mobile(signedIn())))
    await vi.waitFor(() => expect(store.reserved).toHaveLength(8))
    expect(store.daily).toBeLessThan(2_000) // was 8 × $2.76 = $22: the whole $20 day
  })

  it('a global budget full of in-flight Gemini reservations says “in a minute”; a spent one says “tomorrow”', async () => {
    const store = new MemoryStore()
    const handle = createHandler({ config: geminiConfig({ dailyBudgetMills: 40 }), store, fetch: (async () => new Promise<Response>(() => {})) as typeof fetch, verifyUser })
    void handle(request('/gemini', gemini, mobile(signedIn())))
    await vi.waitFor(() => expect(store.reserved).toHaveLength(1))
    const busy = await handle(request('/places/details', placeDetails(), mobile(signedIn())))
    expect(busy.status).toBe(429)
    expect(busy.headers.get('Retry-After')).toBe('60')
    const spent = createHandler({ config: config({ dailyBudgetMills: 1 }), store: new MemoryStore(), fetch: anyGoogle().f, verifyUser })
    expect(Number((await spent(request('/places/details', placeDetails(), mobile()))).headers.get('Retry-After'))).toBeGreaterThan(60)
  })

  it('a streamed body over the cap is refused without reading it all', async () => {
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: anyGoogle().f, verifyUser })
    let pulled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++
        if (pulled > 100) return c.close()
        c.enqueue(new Uint8Array(4096).fill(32))
      },
    })
    const req = new Request('https://x.supabase.co/google/places/textsearch', { method: 'POST', body: stream, headers: { apikey: ANON, 'x-real-ip': '203.0.113.7' }, duplex: 'half' } as RequestInit)
    expect((await handle(req)).status).toBe(413)
    expect(pulled).toBeLessThan(10)
  })

  it('Gemini without a key is a 500 for that route only; an oversized body is a 413', async () => {
    const handle = createHandler({ config: { ...geminiConfig(), geminiKey: '' }, store: new MemoryStore(), fetch: anyGoogle().f, verifyUser })
    expect((await handle(request('/gemini', gemini, mobile(signedIn())))).status).toBe(500)
    expect((await handle(request('/places/details', placeDetails(), mobile(signedIn())))).status).toBe(200)
    const huge = { ...gemini, contents: [{ role: 'user', parts: [{ text: 'x'.repeat(130 * 1024) }] }] }
    expect((await handle(request('/gemini', huge, mobile(signedIn())))).status).toBe(413)
    expect((await handle(request('/places/textsearch', { textQuery: 'x', fieldMask: 'places.id', pad: 'y'.repeat(20_000) }, mobile()))).status).toBe(413)
  })

  it('Google redirects are never followed by the proxy', async () => {
    const inits: (RequestInit | undefined)[] = []
    const f = (async (_u: RequestInfo | URL, init?: RequestInit) => { inits.push(init); return new Response('{"places":[]}') }) as typeof fetch
    await createHandler({ config: config(), store: new MemoryStore(), fetch: f, verifyUser })(request('/places/textsearch', { textQuery: 'x', fieldMask: 'places.id,places.location' }, mobile()))
    expect(inits[0]?.redirect).toBe('manual')
  })
})

describe('sessions and client headers', () => {
  it('a bad or expired user token is a 401; the public key as bearer is anonymous', async () => {
    const g = anyGoogle()
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: g.f, verifyUser })
    expect((await handle(request('/places/details', placeDetails(), mobile({ authorization: 'Bearer expired' })))).status).toBe(401)
    expect((await handle(request('/places/details', placeDetails(), mobile({ authorization: `Bearer ${ANON}` })))).status).toBe(200)
    expect(g.calls).toHaveLength(1)
  })

  it('rejected tokens are limited per network before any further session lookup', async () => {
    let lookups = 0
    const handle = createHandler({ config: config({ ipLookupsPerMinute: 2 }), store: new MemoryStore(), fetch: anyGoogle().f, verifyUser: async () => { lookups++; return null } })
    const statuses = []
    for (let i = 0; i < 5; i++) statuses.push((await handle(request('/places/details', placeDetails(), mobile({ authorization: `Bearer made-up-${i}` })))).status)
    expect(statuses).toEqual([401, 401, 429, 429, 429])
    expect(lookups).toBe(2)
  })

  it('fails closed (503) when the session can’t be checked', async () => {
    const g = anyGoogle()
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: g.f, verifyUser: async () => { throw new Error('auth down') } })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await handle(request('/places/details', placeDetails(), mobile(signedIn())))).status).toBe(503)
    expect(g.calls).toHaveLength(0)
  })

  it('bad x-kova-install or x-kova-platform values are refused', async () => {
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: anyGoogle().f, verifyUser })
    expect((await handle(request('/places/details', placeDetails(), mobile({ 'x-kova-install': 'ABC' })))).status).toBe(400)
    expect((await handle(request('/places/details', placeDetails(), mobile({ 'x-kova-platform': 'windows' })))).status).toBe(400)
  })

  it('any configured public key is accepted as apikey; others are not', async () => {
    const handle = createHandler({ config: { ...config(), anonKeys: ['legacy-anon-jwt', ANON] }, store: new MemoryStore(), fetch: anyGoogle().f, verifyUser })
    expect((await handle(request('/places/details', placeDetails(), mobile({ apikey: 'legacy-anon-jwt' })))).status).toBe(200)
    expect((await handle(request('/places/details', placeDetails(), mobile({ apikey: ANON })))).status).toBe(200)
    expect((await handle(request('/places/details', placeDetails(), mobile({ apikey: `${ANON}x` })))).status).toBe(401)
    expect((await createHandler({ config: { ...config(), anonKeys: [''] }, store: new MemoryStore(), fetch: anyGoogle().f })(request('/places/details', placeDetails(), mobile({ apikey: '' })))).status).toBe(401)
  })

  it('CORS allows the client headers', async () => {
    const res = await createHandler({ config: config(), store: new MemoryStore(), fetch: anyGoogle().f })(new Request('https://x.supabase.co/google/places/details', { method: 'OPTIONS', headers: { origin: ORIGIN } }))
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('x-kova-install')
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('x-kova-platform')
  })
})

describe('per-caller budgets', () => {
  const nearby = (headers: Record<string, string>) => request('/places/nearbysearch', { includedTypes: ['cafe'], fieldMask: 'places.id', locationRestriction: { circle: { center: { latitude: 40, longitude: -73 }, radius: 2000 } } }, mobile(headers))

  it('one signed-in user spends only their own budget; another user still gets through', async () => {
    const store = new MemoryStore()
    const handle = createHandler({ config: config({ userDailyBudgetMills: 2 * COST_MILLS.nearbyPro, perIpPerMinute: 100 }), store, fetch: anyGoogle().f, verifyUser })
    const statuses = []
    for (let i = 0; i < 3; i++) statuses.push((await handle(nearby({ ...signedIn(), 'x-kova-install': INSTALL }))).status)
    expect(statuses).toEqual([200, 200, 429])
    const res = await handle(nearby({ ...signedIn(), 'x-kova-install': INSTALL }))
    expect((await res.json()).limit).toBe('user')
    expect((await handle(nearby({ ...signedIn('user-2'), 'x-kova-install': 'aaaaaaaa-9d4a-4b6f-8e2d-1a2b3c4d5e6f' }))).status).toBe(200)
  })

  it('one install spends only its own budget', async () => {
    const handle = createHandler({ config: config({ installDailyBudgetMills: COST_MILLS.nearbyPro, perIpPerMinute: 100 }), store: new MemoryStore(), fetch: anyGoogle().f, verifyUser })
    expect((await handle(nearby({}))).status).toBe(200)
    const res = await handle(nearby({}))
    expect(res.status).toBe(429)
    expect((await res.json()).limit).toBe('install')
    expect((await handle(nearby({ 'x-kova-install': 'bbbbbbbb-9d4a-4b6f-8e2d-1a2b3c4d5e6f' }))).status).toBe(200)
  })

  it('anonymous callers can’t use the share kept for signed-in users', async () => {
    const store = new MemoryStore()
    // Global $0.064 with half reserved: anonymous callers together get one Pro search.
    const handle = createHandler({ config: config({ dailyBudgetMills: 2 * COST_MILLS.nearbyPro, signedInReservedShare: 0.5, perIpPerMinute: 100 }), store, fetch: anyGoogle().f, verifyUser })
    expect((await handle(nearby({}))).status).toBe(200)
    const anon = await handle(nearby({ 'x-real-ip': '198.51.100.9', 'x-kova-install': 'cccccccc-9d4a-4b6f-8e2d-1a2b3c4d5e6f' }))
    expect(anon.status).toBe(429)
    expect((await anon.json()).limit).toBe('anon')
    expect((await handle(nearby(signedIn()))).status).toBe(200)
  })

  it('anonymous callers get a small allowance of expensive calls per network; signed-in users don’t use it', async () => {
    const store = new MemoryStore()
    const handle = createHandler({ config: config({ anonExpensiveDailyMills: COST_MILLS.detailsAtmosphere, perIpPerMinute: 100 }), store, fetch: anyGoogle().f, verifyUser })
    expect((await handle(request('/places/details', placeDetails(), mobile()))).status).toBe(200)
    const second = await handle(request('/places/details', placeDetails(), mobile({ 'x-kova-install': 'dddddddd-9d4a-4b6f-8e2d-1a2b3c4d5e6f' })))
    expect(second.status).toBe(429)
    expect((await second.json()).limit).toBe('anonx')
    // Cheap calls still work for that network, and a signed-in user there isn't held to it.
    expect((await handle(request('/places/details', placeDetails('id,displayName'), mobile()))).status).toBe(200)
    expect((await handle(request('/places/details', placeDetails(), mobile(signedIn())))).status).toBe(200)
    // The web place panel (Enterprise + Atmosphere details) is expensive too.
    const web = await handle(search('Empire State Building'))
    expect(web.status).toBe(429)
  })

  it('a signed-in user has a per-minute cap of their own', async () => {
    const handle = createHandler({ config: config({ perUserPerMinute: 1, perIpPerMinute: 100 }), store: new MemoryStore(), fetch: anyGoogle().f, verifyUser })
    expect((await handle(nearby(signedIn()))).status).toBe(200)
    expect((await handle(nearby({ ...signedIn(), 'x-real-ip': '198.51.100.3' }))).status).toBe(429)
  })

  it('an error reply gives the reservation back to every bucket it was taken from', async () => {
    const store = new MemoryStore()
    const f = (async () => new Response('{"error":{}}', { status: 500 })) as typeof fetch
    const handle = createHandler({ config: config({ perIpPerMinute: 100 }), store, fetch: f, verifyUser })
    expect((await handle(request('/places/details', placeDetails(), mobile()))).status).toBe(502)
    expect(store.reserved[0].map((b) => b.kind)).toEqual(['global', 'anon', 'ip', 'install', 'anonx'])
    expect([...store.spend.values()].every((v) => v === 0)).toBe(true)
  })

  it('buckets are keyed by HMACs, never raw ids', async () => {
    const store = new MemoryStore()
    await createHandler({ config: config(), store, fetch: anyGoogle().f, verifyUser })(nearby(signedIn()))
    for (const key of store.spend.keys()) expect(key).toMatch(/^(global|anon|(ip|ipu|user|install|anonx):[0-9a-f]{64})$/)
    expect([...store.spend.keys()].join(' ')).not.toContain('user-1')
    expect([...store.spend.keys()].join(' ')).not.toContain(INSTALL)
  })
})

describe('signed-in users behind a shared network', () => {
  const nearby = (headers: Record<string, string>) => request('/places/nearbysearch', { includedTypes: ['cafe'], fieldMask: 'places.id,places.displayName', locationRestriction: { circle: { center: { latitude: 40, longitude: -73 }, radius: 2000 } } }, mobile(headers))

  it('anonymous traffic that fills the network’s bucket doesn’t stop signed-in users there', async () => {
    const store = new MemoryStore()
    const handle = createHandler({ config: config({ ipDailyBudgetMills: COST_MILLS.nearbyPro, perIpPerMinute: 100 }), store, fetch: anyGoogle().f, verifyUser })
    expect((await handle(nearby({}))).status).toBe(200)
    const anon = await handle(nearby({ 'x-kova-install': 'eeeeeeee-9d4a-4b6f-8e2d-1a2b3c4d5e6f' }))
    expect(anon.status).toBe(429)
    expect((await anon.json()).limit).toBe('ip')
    expect((await handle(nearby(signedIn()))).status).toBe(200)
    expect((await handle(nearby(signedIn('user-2')))).status).toBe(200)
  })

  it('signed-in users spend from their own budget and the network’s signed-in bucket only (no anonymous share, install or anonx)', async () => {
    const store = new MemoryStore()
    await createHandler({ config: config({ perIpPerMinute: 100 }), store, fetch: anyGoogle().f, verifyUser })(request('/places/details', placeDetails(), mobile(signedIn())))
    expect(store.reserved[0].map((b) => b.key.split(':')[0])).toEqual(['global', 'ipu', 'user'])
  })

  it('the signed-in network bucket bounds many accounts on one address', async () => {
    const store = new MemoryStore()
    const handle = createHandler({ config: config({ signedInIpDailyBudgetMills: COST_MILLS.nearbyPro, perIpPerMinute: 100 }), store, fetch: anyGoogle().f, verifyUser })
    expect((await handle(nearby(signedIn()))).status).toBe(200)
    const second = await handle(nearby(signedIn('user-2')))
    expect(second.status).toBe(429)
    expect((await second.json()).limit).toBe('ip')
    // Another network is unaffected.
    expect((await handle(nearby({ ...signedIn('user-2'), 'x-real-ip': '198.51.100.20' }))).status).toBe(200)
  })

  it('seven busy anonymous networks can use only the anonymous share; signed-in users keep the rest', async () => {
    // $20 a day, 40% kept for signed-in users, $3 per network: seven networks used to be enough to
    // spend the whole day. Now they stop at the anonymous share ($12) and signed-in users still get through.
    const store = new MemoryStore()
    const limits = { dailyBudgetMills: 20_000, signedInReservedShare: 0.4, ipDailyBudgetMills: 3_000, anonExpensiveDailyMills: 20_000, perIpPerMinute: 10_000, installDailyBudgetMills: 20_000 }
    const handle = createHandler({ config: config(limits), store, fetch: anyGoogle().f, verifyUser })
    let refused = 0
    for (let net = 1; net <= 7; net++) {
      for (let i = 0; i < 100; i++) {
        const res = await handle(nearby({ 'x-real-ip': `198.51.100.${net}` }))
        if (res.status === 429) { refused++; break }
      }
    }
    expect(refused).toBe(7)
    expect(store.spend.get('anon')).toBeLessThanOrEqual(12_000)
    expect(store.daily).toBeLessThanOrEqual(12_000)
    expect((await handle(nearby({ ...signedIn(), 'x-real-ip': '198.51.100.1' }))).status).toBe(200)
  })
})

describe('Google errors reach clients as short, generic errors', () => {
  const leak = { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Requests from this iOS client application <empty> are blocked. Project 123456789.' } }
  const withStatus = (status: number, body: unknown = leak) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch

  it('maps Google statuses and never echoes Google’s body', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const cases: [number, number][] = [[400, 400], [401, 502], [403, 502], [404, 404], [429, 503], [500, 502], [503, 502]]
    for (const [google, ours] of cases) {
      const store = new MemoryStore()
      const handle = createHandler({ config: config({ perIpPerMinute: 100 }), store, fetch: withStatus(google), verifyUser })
      for (const req of [request('/places/details', placeDetails(), mobile()), request('/places/list', { query: 'cafe' }), request('/places/photo?name=places/abc/photos/def')]) {
        const res = await handle(req)
        expect(res.status, `${google}`).toBe(ours)
        const text = await res.text()
        expect(text, `${google}`).not.toContain('Project')
        expect(text, `${google}`).not.toContain('iOS client')
      }
      expect(store.daily, `${google}: not billed`).toBe(0)
    }
  })

  it('a Google 429 is a 503 with Retry-After; a 400 keeps Google’s status word only', async () => {
    const busy = await createHandler({ config: config(), store: new MemoryStore(), fetch: withStatus(429), verifyUser })(request('/places/details', placeDetails(), mobile()))
    expect(busy.headers.get('Retry-After')).toBe('30')
    const bad = await createHandler({ config: config(), store: new MemoryStore(), fetch: withStatus(400, { error: { status: 'INVALID_ARGUMENT', message: 'secret detail' } }), verifyUser })(request('/places/details', placeDetails(), mobile()))
    expect(await bad.json()).toEqual({ error: 'Google refused the request', code: 'INVALID_ARGUMENT' })
  })

  it('a Google call that times out is a 504 and keeps its reservation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = new MemoryStore()
    const f = (async () => { throw new DOMException('timed out', 'TimeoutError') }) as typeof fetch
    const res = await createHandler({ config: config(), store, fetch: f, verifyUser })(request('/places/details', placeDetails(), mobile()))
    expect(res.status).toBe(504)
    expect(store.daily).toBeGreaterThan(0)
  })
})

describe('Gemini settles on real usage', () => {
  it('a reply that used more than its reservation is charged the difference', async () => {
    const store = new MemoryStore()
    // 40k thinking tokens at $3/M is $0.12: past the 8,192-token thinking allowance in the reservation.
    const usage = { promptTokenCount: 100, candidatesTokenCount: 1000, thoughtsTokenCount: 40_000 }
    const f = (async () => new Response(JSON.stringify({ candidates: [], usageMetadata: usage }))) as typeof fetch
    const handle = createHandler({ config: geminiConfig(), store, fetch: f, verifyUser })
    expect((await handle(request('/gemini', gemini, mobile(signedIn())))).status).toBe(200)
    const used = Math.ceil((100 * 0.5 + 41_000 * 3) / 1e6 * 1000)
    expect(store.daily).toBe(used)
    expect(store.charges).toHaveLength(1)
  })
  it('an overrun is recorded as real spend: the cap then refuses every later call, and no release hides it', async () => {
    const store = new MemoryStore()
    const usage = { promptTokenCount: 100, candidatesTokenCount: 1000, thoughtsTokenCount: 40_000 }
    const f = (async () => new Response(JSON.stringify({ candidates: [], usageMetadata: usage }))) as typeof fetch
    // An $0.08 cap fits the reservation and refuses more spend after a provider discrepancy.
    const handle = createHandler({ config: geminiConfig({ dailyBudgetMills: 80 }), store, fetch: f, verifyUser })
    expect((await handle(request('/gemini', gemini, mobile(signedIn())))).status).toBe(200)
    const used = Math.ceil((100 * 0.5 + 41_000 * 3) / 1e6 * 1000)
    expect(store.daily).toBe(used)
    // Another call's unused reservation coming back can't bring the count under the cap.
    await store.release(['global'], 30, store.day)
    expect(store.daily).toBeGreaterThan(80)
    expect((await handle(request('/gemini', gemini, mobile(signedIn())))).status).toBe(429)
  })
  it('the limit sent to Gemini (answer + thinking) is what the reservation covers', async () => {
    const store = new MemoryStore()
    let sent: Record<string, unknown> = {}
    let bytes = 0
    const f = (async (_: RequestInfo | URL, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body))
      bytes = new TextEncoder().encode(String(init?.body)).length
      return new Response(JSON.stringify({ candidates: [] }))
    }) as typeof fetch
    await createHandler({ config: geminiConfig(), store, fetch: f, verifyUser })(request('/gemini', gemini, mobile(signedIn())))
    const gen = sent.generationConfig as { maxOutputTokens: number; thinkingConfig: { thinkingLevel: string } }
    expect(gen.maxOutputTokens).toBe(1024 + 8192)
    expect(gen.thinkingConfig.thinkingLevel).toBe('LOW')
    // No usage in the reply: the whole reservation is kept, and it covers every billable token.
    expect(store.daily).toBe(Math.ceil(((Math.ceil(bytes * 1.25) + 4096) * 0.5 + gen.maxOutputTokens * 3) / 1e6 * 1.1 * 1000))
  })
})

describe('photo tickets (web photos spend from the signed-in user’s budget)', () => {
  it('only a signed-in user gets a ticket', async () => {
    const handle = createHandler({ config: config(), store: new MemoryStore(), fetch: anyGoogle().f, verifyUser })
    expect((await handle(request('/photo-ticket', {}))).status).toBe(403)
    expect((await handle(request('/photo-ticket', {}, signedIn(ANON_USER_TOKEN)))).status).toBe(403)
    const res = await handle(request('/photo-ticket', {}, signedIn()))
    expect(res.status).toBe(200)
    const { ticket, window, expiresAt, secondsLeft } = await res.json()
    expect(ticket).toMatch(/^\d{10}\.[0-9a-f]{64}\.[0-9a-f]{32}$/)
    expect(ticket).not.toContain('user-1')
    expect(ticket.startsWith(`${window}.`)).toBe(true)
    const left = Date.parse(expiresAt) - Date.now()
    expect(left).toBeGreaterThan(0)
    expect(left).toBeLessThanOrEqual(4 * 3_600_000)
    expect(Math.abs(secondsLeft * 1000 - left)).toBeLessThan(2_000)
  })

  it('a photo with a valid ticket spends from that user’s buckets; a bad ticket is just anonymous', async () => {
    const store = new MemoryStore()
    const handle = createHandler({ config: config({ perIpPerMinute: 100 }), store, fetch: standardGoogle().f, verifyUser })
    const { ticket } = await (await handle(request('/photo-ticket', {}, signedIn()))).json()
    const photo = (t: string) => request(`/places/photo?name=places/abc/photos/def&maxWidth=800&t=${encodeURIComponent(t)}`)
    expect((await handle(photo(ticket))).status).toBe(302)
    expect(store.reserved[0].map((b) => b.key.split(':')[0])).toEqual(['global', 'ipu', 'user'])
    const forged = ticket.slice(0, -1) + (ticket.endsWith('0') ? '1' : '0')
    expect((await handle(photo(forged))).status).toBe(302)
    expect(store.reserved[1].map((b) => b.key.split(':')[0])).toEqual(['global', 'anon', 'ip'])
    const otherKey = await (await createHandler({ config: { ...config(), ipKey: 'other' }, store: new MemoryStore(), fetch: standardGoogle().f, verifyUser })(request('/photo-ticket', {}, signedIn()))).json()
    expect((await handle(photo(otherKey.ticket))).status).toBe(302)
    expect(store.reserved[2].map((b) => b.key.split(':')[0])).toEqual(['global', 'anon', 'ip'])
  })
})

describe('round 2', () => {
  it('anonymous traffic that fills a network’s minute limit doesn’t lock signed-in users there out', async () => {
    const handle = createHandler({ config: config({ perIpPerMinute: 2, signedInIpPerMinute: 10 }), store: new MemoryStore(), fetch: anyGoogle().f, verifyUser })
    const anon = []
    for (let i = 0; i < 3; i++) anon.push((await handle(request('/places/details', placeDetails('id'), mobile()))).status)
    expect(anon).toEqual([200, 200, 429])
    expect((await handle(request('/places/details', placeDetails('id'), mobile(signedIn())))).status).toBe(200)
  })

  it('made-up tokens are still limited per network before any session lookup', async () => {
    let lookups = 0
    const handle = createHandler({ config: config({ ipLookupsPerMinute: 2 }), store: new MemoryStore(), fetch: anyGoogle().f, verifyUser: async () => { lookups++; return null } })
    for (let i = 0; i < 5; i++) await handle(request('/places/details', placeDetails(), mobile({ authorization: `Bearer junk-${i}` })))
    expect(lookups).toBe(2)
  })

  it('Auth lookups have an atomic quota independent of established sessions', async () => {
    const store = new MemoryStore()
    const good = async (token: string) => (token === USER_TOKEN ? { id: 'u1', anonymous: false } : null)
    const handle = createHandler({ config: config({ ipLookupsPerMinute: 3, signedInIpPerMinute: 3 }), store, fetch: anyGoogle().f, verifyUser: good })
    for (let i = 0; i < 10; i++) expect((await handle(request('/places/details', placeDetails(), mobile({ authorization: `Bearer junk-${i}` })))).status).not.toBe(200)
    expect([...store.minute].filter(([k]) => k.startsWith('ipu:'))).toEqual([])
    // A signed-in user whose token is already verified (cached) isn't held up by the rejected flood.
    const cached = Object.assign(good, { known: async (t: string) => (t === USER_TOKEN ? { id: 'u1', anonymous: false } : undefined) })
    const handle2 = createHandler({ config: config({ ipLookupsPerMinute: 3, signedInIpPerMinute: 3 }), store, fetch: anyGoogle().f, verifyUser: cached })
    expect((await handle2(request('/places/details', placeDetails(), mobile(signedIn())))).status).toBe(200)
    // Concurrent cold requests share the same quota before any request reaches Auth.
    const fresh = new MemoryStore()
    const lookup = vi.fn((token: string) => good(token))
    const handle3 = createHandler({ config: config({ ipLookupsPerMinute: 1 }), store: fresh, fetch: anyGoogle().f, verifyUser: lookup })
    const replies = await Promise.all(Array.from({ length: 3 }, () => handle3(request('/places/details', placeDetails(), mobile(signedIn())))))
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 429, 429])
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('a text search whose mask leaves out places.id is a normal reply, not a 502', async () => {
    const f = (async () => new Response(JSON.stringify({ places: [{ displayName: { text: 'Cafe' } }] }))) as typeof fetch
    const res = await createHandler({ config: config(), store: new MemoryStore(), fetch: f, verifyUser })(request('/places/textsearch', { textQuery: 'cafe', fieldMask: 'places.displayName' }, mobile()))
    expect(res.status).toBe(200)
    const bad = (async () => new Response(JSON.stringify({ places: [{ id: '../x' }] }))) as typeof fetch
    expect((await createHandler({ config: config(), store: new MemoryStore(), fetch: bad, verifyUser })(request('/places/textsearch', { textQuery: 'cafe', fieldMask: 'places.id' }, mobile()))).status).toBe(502)
  })

  it('a Gemini 404 (load shedding) is a 503, so the app tries its next model', async () => {
    const f = (async () => new Response('', { status: 404 })) as typeof fetch
    const res = await createHandler({ config: geminiConfig(), store: new MemoryStore(), fetch: f, verifyUser })(request('/gemini', gemini, mobile(signedIn())))
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('30')
  })

  it('Gemini uses the model’s supported thinking control', async () => {
    const bodies: Record<string, unknown>[] = []
    const f = (async (_u: RequestInfo | URL, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return new Response('{"candidates":[]}') }) as typeof fetch
    await createHandler({ config: geminiConfig(), store: new MemoryStore(), fetch: f, verifyUser })(request('/gemini', gemini, mobile(signedIn())))
    expect((bodies[0].generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingLevel: 'LOW' })
  })
})

describe('MTA Bus Time (POST /mta/bus-arrivals)', () => {
  const siri = { Siri: { ServiceDelivery: { StopMonitoringDelivery: [{ MonitoredStopVisit: [{ MonitoredVehicleJourney: { MonitoredCall: { ExpectedArrivalTime: '2026-12-06T10:00:00-05:00' } } }] }] } } }
  const busGoogle = () => {
    const urls: string[] = []
    const f = (async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return new Response(JSON.stringify(siri))
    }) as typeof fetch
    return { f, urls }
  }
  const busConfig = (): Config => ({ ...config({ perIpPerMinute: 100 }), busTimeKey: 'mta-secret' })
  const ask = (body: unknown, headers: Record<string, string> = {}) => request('/mta/bus-arrivals', body, mobile(headers))

  it('answers from Bus Time with the server’s key, never the caller’s, and spends no Google budget', async () => {
    const g = busGoogle()
    const store = new MemoryStore()
    const res = await createHandler({ config: busConfig(), store, fetch: g.f, verifyUser })(ask({ line: 'M15+', stopId: '308209' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(siri)
    expect(g.urls).toHaveLength(1)
    expect(new URL(g.urls[0]).host).toBe('bustime.mta.info')
    expect(new URL(g.urls[0]).searchParams.get('key')).toBe('mta-secret')
    expect(store.daily).toBe(0)
  })
  it('callers asking for the same stop within 30 s share one Bus Time call', async () => {
    const g = busGoogle()
    const handle = createHandler({ config: busConfig(), store: new MemoryStore(), fetch: g.f, verifyUser })
    await Promise.all([handle(ask({ line: 'M15+', stopId: '308209' })), handle(ask({ line: 'M15+', stopId: '308209' }))])
    expect((await handle(ask({ line: 'M15+', stopId: '308209' }))).status).toBe(200)
    expect(g.urls).toHaveLength(1)
  })
  it('counts against the per-IP minute limit', async () => {
    const handle = createHandler({ config: { ...config({ perIpPerMinute: 2 }), busTimeKey: 'k' }, store: new MemoryStore(), fetch: busGoogle().f, verifyUser })
    const statuses = []
    for (let i = 0; i < 3; i++) statuses.push((await handle(ask({ line: 'M15+', stopId: String(100 + i) }))).status)
    expect(statuses).toEqual([200, 200, 429])
  })
  it('a bad request, a missing key, and a Bus Time failure', async () => {
    const g = busGoogle()
    expect((await createHandler({ config: busConfig(), store: new MemoryStore(), fetch: g.f, verifyUser })(ask({ line: 'M15', stopId: '1&key=x' }))).status).toBe(400)
    expect((await createHandler({ config: config(), store: new MemoryStore(), fetch: g.f, verifyUser })(ask({ line: 'M15', stopId: '1' }))).status).toBe(503)
    expect(g.urls).toHaveLength(0)
    const down = (async () => new Response('<html>', { status: 200 })) as typeof fetch
    const res = await createHandler({ config: busConfig(), store: new MemoryStore(), fetch: down, verifyUser })(ask({ line: 'M15', stopId: '1' }))
    expect(res.status).toBe(502)
    expect(JSON.stringify(await res.json())).not.toContain('mta-secret')
  })
  it('has a daily allowance per network (cached answers count too), separate from Google spend', async () => {
    const store = new MemoryStore()
    const handle = createHandler({ config: { ...config({ perIpPerMinute: 100, busIpDaily: 2 }), busTimeKey: 'k' }, store, fetch: busGoogle().f, verifyUser })
    const statuses = []
    for (let i = 0; i < 3; i++) statuses.push((await handle(ask({ line: 'M15+', stopId: '308209' }))).status)
    expect(statuses).toEqual([200, 200, 429])
    const refused = await handle(ask({ line: 'M15+', stopId: '308209' }))
    expect((await refused.json()).limit).toBe('bus')
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(60)
    expect(store.daily).toBe(0)
  })
  it('has a global allowance of upstream calls: only cache misses count, and over it buses are unavailable until the reset', async () => {
    const store = new MemoryStore()
    const g = busGoogle()
    const handle = createHandler({ config: { ...config({ perIpPerMinute: 100, busUpstreamDaily: 2 }), busTimeKey: 'k' }, store, fetch: g.f, verifyUser })
    const statuses = []
    for (const stopId of ['308209', '308209', '308210', '308211']) statuses.push((await handle(ask({ line: 'M15+', stopId }))).status)
    expect(statuses).toEqual([200, 200, 200, 503]) // the repeat is a cached answer
    expect(g.urls).toHaveLength(2)
    expect(store.spend.get('busup')).toBe(2)
    const refused = await handle(ask({ line: 'M15+', stopId: '308212' }))
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(60)
    expect(store.daily).toBe(0)
  })
  it('identical requests that miss the cache at once share one upstream call and one reservation', async () => {
    const store = new MemoryStore()
    const g = busGoogle()
    const handle = createHandler({ config: { ...config({ perIpPerMinute: 100 }), busTimeKey: 'k' }, store, fetch: g.f, verifyUser })
    const replies = await Promise.all(Array.from({ length: 5 }, () => handle(ask({ line: 'M15+', stopId: '308209' }))))
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200, 200])
    expect(g.urls).toHaveLength(1)
    expect(store.spend.get('busup')).toBe(1)
  })
  it('does not depend on the Google key or the Google kill switch', async () => {
    const g = busGoogle()
    const cfg = { ...config({ perIpPerMinute: 100, disabled: true }), googleKey: '', busTimeKey: 'mta-secret' }
    const handle = createHandler({ config: cfg, store: new MemoryStore(), fetch: g.f, verifyUser })
    expect((await handle(ask({ line: 'M15+', stopId: '308209' }))).status).toBe(200)
    expect((await handle(request('/places/details', placeDetails(), mobile()))).status).toBe(503)
    expect(g.urls).toHaveLength(1)
  })
})

describe('Auth lookups need the pinned IP header', () => {
  it('an unpinned production function makes no cold session lookup, but the anonymous IP probe still answers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let lookups = 0
    const handle = createHandler({
      config: { ...config(), requirePinnedIp: true, ipHeader: undefined }, store: new MemoryStore(), fetch: anyGoogle().f,
      verifyUser: async (t: string) => { lookups++; return verifyUser(t) },
    })
    const res = await handle(request('/places/details', placeDetails(), mobile({ ...signedIn(), 'x-forwarded-for': '203.0.113.9' })))
    expect(res.status).toBe(503)
    expect(lookups).toBe(0)
    const probe = await handle(request('/places/details', placeDetails(), mobile({ 'x-forwarded-for': '203.0.113.9' })))
    expect(probe.headers.get('X-Kova-Ip-Source')).toBeTruthy()
    expect(probe.headers.get('X-Kova-Ip-Bucket')).toMatch(/^[0-9a-f]{12}$/)
  })
  it('once pinned, cold lookups go ahead', async () => {
    let lookups = 0
    const handle = createHandler({
      config: { ...config(), requirePinnedIp: true, ipHeader: 'x-real-ip' }, store: new MemoryStore(), fetch: anyGoogle().f,
      verifyUser: async (t: string) => { lookups++; return verifyUser(t) },
    })
    expect((await handle(request('/places/details', placeDetails(), mobile({ ...signedIn(), 'x-real-ip': '203.0.113.9' })))).status).toBe(200)
    expect(lookups).toBe(1)
  })
})
