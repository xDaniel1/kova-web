import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NORMAL, allows, announcementLive, isVersionBelow, parseConfig, parseMessages, requiresUpdate, updateAvailable, webURL } from './remote'

describe('version rules', () => {
  it('compares dotted integers', () => {
    expect(isVersionBelow('1.9', '1.10')).toBe(true)
    expect(isVersionBelow('1.2', '1.2.0')).toBe(false)
    expect(isVersionBelow('1.0.0', '1.0.1')).toBe(true)
    expect(isVersionBelow('2.0', '1.9.9')).toBe(false)
  })
  it('never blocks on garbage', () => {
    expect(isVersionBelow('1.0.0', 'abc')).toBe(false)
    expect(isVersionBelow('1.0.0', '1.0-beta')).toBe(false)
    expect(isVersionBelow('1.0.0', '')).toBe(false)
  })
  it('applies minimum and latest for the web platform only', () => {
    const c = parseConfig([
      { key: 'min_version', value: { ios: '9.0', web: '1.0.0', message: 'm' } },
      { key: 'latest_version', value: { web: '1.1.0', store_urls: { web: 'https://app.kovamaps.com' } } },
    ])!
    expect(requiresUpdate(c, '1.0.0')).toBe(false)
    expect(updateAvailable(c, '1.0.0')).toBe(true)
    expect(requiresUpdate(c, '0.9')).toBe(true)
    expect(updateAvailable(c, '0.9')).toBe(false)
    expect(c.latestVersion.storeURL).toBe('https://app.kovamaps.com/')
  })
})

describe('fail-safe parsing', () => {
  it('returns null for non-arrays and defaults for empty', () => {
    expect(parseConfig({})).toBeNull()
    expect(parseConfig([])).toEqual(NORMAL)
  })
  it('ignores unknown keys and wrongly typed values', () => {
    const c = parseConfig([
      { key: 'mystery', value: { x: 1 } },
      { key: 'maintenance', value: { enabled: 'yes' } },
      { key: 'features', value: { sync: 'no', indoor_maps: false } },
      { key: 'announcement', value: { enabled: true, title: 'Hi', level: 'shouty', url: 'javascript:alert(1)' } },
      { key: 'min_version', value: 'oops' },
    ])!
    expect(c.maintenance.enabled).toBe(false)
    expect(c.features.sync).toBe(true)
    expect(c.features.indoorMaps).toBe(false)
    expect(c.announcement.level).toBe('info')
    expect(c.announcement.url).toBeNull()
    expect(c.minimumVersion.web).toBeNull()
  })
  it('maintenance turns every feature off', () => {
    const c = parseConfig([{ key: 'maintenance', value: { enabled: true, message: 'Back soon' } }])!
    expect(allows(c, 'sync')).toBe(false)
    expect(allows(NORMAL, 'sync')).toBe(true)
  })
})

describe('announcement window', () => {
  const base = { enabled: true, title: 'T', body: '', level: 'info' as const, url: null, startsAt: null, endsAt: null }
  it('respects starts_at and ends_at', () => {
    const now = Date.parse('2026-11-09T12:00:00Z')
    expect(announcementLive(base, now)).toBe(true)
    expect(announcementLive({ ...base, startsAt: '2026-11-10T00:00:00Z' }, now)).toBe(false)
    expect(announcementLive({ ...base, endsAt: '2026-11-09T12:00:00Z' }, now)).toBe(false)
    expect(announcementLive({ ...base, title: '' }, now)).toBe(false)
  })
})

describe('messages', () => {
  it('drops malformed rows and sorts oldest first', () => {
    const m = parseMessages([
      { id: 'b', title: 'B', body: 'x', created_at: '2026-11-09T02:00:00Z' },
      { id: 'a', title: 'A', body: 'y', created_at: '2026-11-09T01:00:00Z', url: 'ftp://nope' },
      { title: 'no id' },
    ])
    expect(m.map((x) => x.id)).toEqual(['a', 'b'])
    expect(m[0].url).toBeNull()
  })
  it('only accepts http(s) links', () => {
    expect(webURL('https://kovamaps.com')).toBe('https://kovamaps.com/')
    expect(webURL('mailto:x@y.z')).toBeNull()
    // https only, for announcement, message and store links
    expect(webURL('http://kovamaps.com')).toBeNull()
    expect(webURL('javascript:alert(1)')).toBeNull()
    expect(webURL('JaVaScRiPt:alert(1)')).toBeNull()
    expect(webURL('data:text/html,<script>alert(1)</script>')).toBeNull()
    expect(webURL('https://user:pw@evil.example/')).toBeNull()
    expect(webURL('//evil.example')).toBeNull()
    expect(webURL(`https://kovamaps.com/${'a'.repeat(3000)}`)).toBeNull()
  })
})

describe('reportClient', () => {
  type Call = { fn: string; body: Record<string, unknown> }
  const realFetch = globalThis.fetch
  let calls: Call[] = []
  let store: Map<string, string>
  const human = { webdriver: false, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0' }
  // Answers by function name; the default is 204, as PostgREST returns for a void function.
  const serve = (answer: (fn: string) => Response | Promise<Response> = () => new Response(null, { status: 204 })) => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const fn = String(url).split('/rpc/')[1] ?? ''
      calls.push({ fn, body: JSON.parse(String(init?.body ?? '{}')) })
      return answer(fn)
    }) as typeof fetch
  }
  const missing = () => new Response(JSON.stringify({ code: 'PGRST202', message: 'Could not find the function' }), { status: 404 })
  const at = (iso: string) => new Date(iso)

  beforeEach(async () => {
    const { resetCheckInForTests } = await import('./remote')
    resetCheckInForTests()
    calls = []
    store = new Map()
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } })
    Object.defineProperty(globalThis, 'navigator', { value: human, configurable: true })
  })
  afterEach(() => { globalThis.fetch = realFetch })

  it('does not report from automated browsers', async () => {
    const { reportClient } = await import('./remote')
    serve()
    Object.defineProperty(globalThis, 'navigator', { value: { webdriver: true, userAgent: 'HeadlessChrome' }, configurable: true })
    await reportClient()
    expect(calls).toHaveLength(0)
  })

  it('sends the report_client body plus the UTC offset, and nothing else', async () => {
    const { reportClient, CONFIG_KEYS, utcOffsetMinutes } = await import('./remote')
    serve()
    const now = at('2026-12-10T14:05:00Z')
    await reportClient(now)
    expect(calls).toHaveLength(1)
    expect(calls[0].fn).toBe('report_client_hour')
    expect(Object.keys(calls[0].body).sort()).toEqual(['app_version', 'build', 'channel', 'config_keys', 'install_id', 'os_version', 'platform', 'utc_offset_minutes'])
    expect(calls[0].body.platform).toBe('web')
    expect(['production', 'beta', 'test', 'dev']).toContain(calls[0].body.channel)
    expect(calls[0].body.config_keys).toEqual(CONFIG_KEYS)
    expect(calls[0].body.utc_offset_minutes).toBe(utcOffsetMinutes(now))
    for (const k of CONFIG_KEYS) expect(k).toMatch(/^[a-z0-9_.]+$/)
    expect(CONFIG_KEYS.length).toBeLessThanOrEqual(64)
  })

  it('gives the offset in minutes east of UTC, and null outside -12:00..+14:00', async () => {
    const { utcOffsetMinutes } = await import('./remote')
    const withOffset = (tzo: number) => { const d = new Date(); d.getTimezoneOffset = () => tzo; return d }
    expect(utcOffsetMinutes(withOffset(300))).toBe(-300) // New York in winter
    expect(utcOffsetMinutes(withOffset(-345))).toBe(345) // Nepal
    expect(utcOffsetMinutes(withOffset(-840))).toBe(840) // Kiribati
    expect(utcOffsetMinutes(withOffset(720))).toBe(-720)
    expect(Object.is(utcOffsetMinutes(withOffset(0)), 0)).toBe(true) // UTC: 0, not -0
    expect(utcOffsetMinutes(withOffset(-900))).toBeNull()
    expect(utcOffsetMinutes(withOffset(NaN))).toBeNull()
  })

  it('checks in once per UTC hour, across tabs through localStorage', async () => {
    const { reportClient, resetCheckInForTests } = await import('./remote')
    serve()
    await reportClient(at('2026-12-10T14:05:00Z'))
    await reportClient(at('2026-12-10T14:59:59Z'))
    expect(calls).toHaveLength(1)
    resetCheckInForTests() // another tab, or a reload: only localStorage remains
    await reportClient(at('2026-12-10T14:30:00Z'))
    expect(calls).toHaveLength(1)
    await reportClient(at('2026-12-10T15:00:00Z'))
    expect(calls).toHaveLength(2)
  })

  it('remembers the hour only after a 2xx, so a failure is tried again on the next return', async () => {
    const { reportClient } = await import('./remote')
    serve(() => new Response('{}', { status: 503 }))
    await reportClient(at('2026-12-10T14:05:00Z'))
    globalThis.fetch = (async () => { calls.push({ fn: 'offline', body: {} }); throw new TypeError('offline') }) as typeof fetch
    await expect(reportClient(at('2026-12-10T14:06:00Z'))).resolves.toBeUndefined()
    expect(store.size === 0 || ![...store.keys()].includes('kova.checkInHour')).toBe(true)
    serve()
    await reportClient(at('2026-12-10T14:07:00Z'))
    await reportClient(at('2026-12-10T14:08:00Z'))
    expect(calls.map((c) => c.fn)).toEqual(['report_client_hour', 'offline', 'report_client_hour'])
    expect(store.get('kova.checkInHour')).toBe('2026-12-10T14')
  })

  it('sends one request when the app opens and the tab returns at the same moment', async () => {
    const { reportClient } = await import('./remote')
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    serve(async () => { await gate; return new Response(null, { status: 204 }) })
    const now = at('2026-12-10T14:05:00Z')
    const all = Promise.all([reportClient(now), reportClient(now), reportClient(now)])
    release()
    await all
    expect(calls).toHaveLength(1)
  })

  it('falls back to report_client for the rest of the page when report_client_hour does not exist', async () => {
    const { reportClient } = await import('./remote')
    serve((fn) => (fn === 'report_client_hour' ? missing() : new Response(null, { status: 204 })))
    await reportClient(at('2026-12-10T14:05:00Z'))
    expect(calls.map((c) => c.fn)).toEqual(['report_client_hour', 'report_client'])
    expect(calls[1].body).not.toHaveProperty('utc_offset_minutes')
    expect(store.get('kova.checkInHour')).toBe('2026-12-10T14')
    await reportClient(at('2026-12-10T15:05:00Z'))
    expect(calls.map((c) => c.fn)).toEqual(['report_client_hour', 'report_client', 'report_client'])
  })

  it('treats any other 404 as a failure (no fallback, hour not remembered)', async () => {
    const { reportClient } = await import('./remote')
    serve(() => new Response(JSON.stringify({ code: 'PGRST116' }), { status: 404 }))
    await reportClient(at('2026-12-10T14:05:00Z'))
    serve()
    await reportClient(at('2026-12-10T14:06:00Z'))
    expect(calls.map((c) => c.fn)).toEqual(['report_client_hour', 'report_client_hour'])
  })

  it('keeps working when localStorage is blocked (once per hour per page)', async () => {
    const { reportClient } = await import('./remote')
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new DOMException('blocked', 'SecurityError') } })
    serve()
    await reportClient(at('2026-12-10T14:05:00Z'))
    await reportClient(at('2026-12-10T14:06:00Z'))
    expect(calls).toHaveLength(1)
  })
})

describe('web platform controls', () => {
  it('defaults new switches on and ignores malformed values and other platforms', () => {
    const c = parseConfig([{ key: 'features', value: { speed_limits: 'false', transit: null } },
      { key: 'platform_overrides', value: { ios: { features: { transit: false } }, web: 'bad' } }])!
    for (const feature of ['speedLimits', 'trafficColoring', 'transit', 'voiceGuidance'] as const) expect(allows(c, feature)).toBe(true)
  })
  it('applies global AND web switches regardless of row order', () => {
    const rows = [{ key: 'features', value: { speed_limits: false, traffic_coloring: true, transit: true, voice_guidance: false } },
      { key: 'platform_overrides', value: { web: { features: { speed_limits: true, traffic_coloring: false, transit: false, voice_guidance: true } } } }]
    for (const data of [rows, [...rows].reverse()]) {
      const c = parseConfig(data)!
      for (const feature of ['speedLimits', 'trafficColoring', 'transit', 'voiceGuidance'] as const) expect(allows(c, feature)).toBe(false)
    }
  })
  it('cannot override global maintenance off, and uses the web message when enabled', () => {
    const global = { key: 'maintenance', value: { enabled: true, message: 'Global' } }
    expect(parseConfig([global, { key: 'platform_overrides', value: { web: { maintenance: { enabled: false } } } }])!.maintenance.enabled).toBe(true)
    expect(parseConfig([global, { key: 'platform_overrides', value: { web: { maintenance: { enabled: true, message: 'Web' } } } }])!.maintenance.message).toBe('Web')
  })
  it('uses a live web announcement with global fallback outside its window', async () => {
    const { effectiveAnnouncement } = await import('./remote')
    const c = parseConfig([{ key: 'announcement', value: { enabled: true, title: 'Global' } },
      { key: 'platform_overrides', value: { web: { announcement: { enabled: true, title: 'Web', starts_at: '2026-11-11T10:00:00Z', ends_at: '2026-11-11T11:00:00Z' } } } }])!
    expect(effectiveAnnouncement(c, Date.parse('2026-11-11T10:30:00Z')).title).toBe('Web')
    expect(effectiveAnnouncement(c, Date.parse('2026-11-11T11:00:00Z')).title).toBe('Global')
  })
})
