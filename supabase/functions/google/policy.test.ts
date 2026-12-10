import { describe, expect, it, vi } from 'vitest'
import {
  CACHE_TTL_SECONDS, DEFAULT_ORIGINS, DETAIL_FIELDS, LIST_FIELDS, SEARCH_ID_FIELDS, allowedOrigins, clientIp,
  geminiFrom, geminiMaxMills, geminiUsedMills, hasEnterpriseFields, ipBucket, isInstallId, isPlaceId, isPlatform, isTimestamp, limitsFrom, safeEqual, searchCacheKey,
  secondsToUtcMidnight, bucketSecret,
} from './policy'

describe('field masks', () => {
  it('place lookups are an id-only Text Search', () => {
    expect(SEARCH_ID_FIELDS).toBe('places.id')
  })
  it('lists and shelves stay on Pro fields', () => {
    expect(hasEnterpriseFields(LIST_FIELDS)).toBe(false)
    expect(LIST_FIELDS.split(',').sort()).toEqual(
      ['businessStatus', 'displayName', 'formattedAddress', 'id', 'location', 'photos', 'primaryTypeDisplayName', 'shortFormattedAddress'].map((f) => `places.${f}`),
    )
  })
  it('the guard spots Enterprise and Atmosphere fields', () => {
    expect(hasEnterpriseFields('places.id,places.rating')).toBe(true)
    expect(hasEnterpriseFields('places.currentOpeningHours.openNow')).toBe(true)
    expect(hasEnterpriseFields('reviews')).toBe(true)
    expect(hasEnterpriseFields(DETAIL_FIELDS)).toBe(true) // details are expected to be Enterprise + Atmosphere
  })
  it('details are fetched per place, so no places. prefix', () => {
    expect(DETAIL_FIELDS).not.toContain('places.')
  })
})

describe('cache rules follow Google’s terms', () => {
  it('only the place id lookup is kept, for at most 30 days', () => {
    expect(CACHE_TTL_SECONDS.search).toBeLessThanOrEqual(30 * 86_400)
    expect(CACHE_TTL_SECONDS.photo).toBe(0)
    expect(CACHE_TTL_SECONDS.list).toBe(0)
    expect(CACHE_TTL_SECONDS.nearby).toBe(0)
    expect(CACHE_TTL_SECONDS.transit).toBe(0)
  })
  it('search keys ignore case, spacing and sub-11 m jitter', async () => {
    const a = await searchCacheKey('Joe’s  Pizza', { latitude: 40.730612, longitude: -73.98921 })
    const b = await searchCacheKey(' joe’s pizza ', { latitude: 40.730598, longitude: -73.989204 })
    const c = await searchCacheKey('Joe’s Pizza', { latitude: 40.7312, longitude: -73.98921 })
    const d = await searchCacheKey('Joe’s Pizza', null)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).not.toBe(d)
  })
})

describe('secrets and client headers', () => {
  it('safeEqual compares whole strings', () => {
    expect(safeEqual('abc', 'abc')).toBe(true)
    expect(safeEqual('abc', 'abd')).toBe(false)
    expect(safeEqual('abc', 'abcd')).toBe(false)
    expect(safeEqual('', '')).toBe(true)
    expect(safeEqual(null, 'abc')).toBe(false)
    expect(safeEqual('abc', undefined)).toBe(false)
  })
  it('install ids are lower-case UUIDs; platforms are ios, android or web', () => {
    expect(isInstallId('3f2b8c1e-9d4a-4b6f-8e2d-1a2b3c4d5e6f')).toBe(true)
    expect(isInstallId('3F2B8C1E-9D4A-4B6F-8E2D-1A2B3C4D5E6F')).toBe(false)
    expect(isInstallId('not-a-uuid')).toBe(false)
    expect(isPlatform('ios')).toBe(true)
    expect(isPlatform('windows')).toBe(false)
  })
  it('Gemini uses validated models and price floors at their documented token ceilings', () => {
    const env = (vars: Record<string, string>) => (n: string) => vars[n]
    const defaults = geminiFrom(env({}))
    expect(defaults.models).toEqual(['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.1-flash-lite'])
    expect(defaults.pricing['gemini-3.8-flash']).toEqual({ inputTokens: 1_048_576, inPerM: 1.5, outPerM: 7.5 })
    const g = geminiFrom(env({
      GEMINI_MODELS: 'gemini-3.8-flash,gemini-3.1-flash-lite, unknown-model',
      GEMINI_MAX_OUTPUT_TOKENS: '99999',
      GEMINI_PRICES: 'gemini-3.8-flash=0.1:8,junk',
    }))
    expect(g.models).toEqual(['gemini-3.8-flash', 'gemini-3.1-flash-lite'])
    expect(g.maxOutputTokens).toBe(8192)
    expect(g.pricing['gemini-3.8-flash']).toEqual({ inputTokens: 1_048_576, inPerM: 1.5, outPerM: 8 })
    expect(geminiFrom(env({ GEMINI_MODELS: 'unknown-model' })).models).toEqual([])
  })
  it('Gemini reservations bound the input from the request size, with a margin, and never truncate prices', () => {
    const price = { inPerM: 0.5, outPerM: 3 }
    const mills = (input: number, output: number, p = price) => Math.ceil((input * p.inPerM + output * p.outPerM) / 1e6 * 1.1 * 1000)
    expect(geminiMaxMills({ ...price, inputTokens: 10_000 }, 9216)).toBe(mills(10_000, 9216))
    expect(geminiMaxMills({ inPerM: 1000, outPerM: 1000, inputTokens: 1_000_000 }, 16_384)).toBe(mills(1_000_000, 16_384, { inPerM: 1000, outPerM: 1000 }))
    // bytes × 1.25 (tools and schemas render larger) + 4096 framing tokens, capped at the context.
    expect(geminiMaxMills({ ...price, inputTokens: 10_000 }, 9216, 1000)).toBe(mills(1250 + 4096, 9216))
    expect(geminiMaxMills({ ...price, inputTokens: 10_000 }, 9216, 1_000_000)).toBe(geminiMaxMills({ ...price, inputTokens: 10_000 }, 9216))
    // A reply that used every input token the bound allows and the whole output ceiling fits.
    expect(geminiUsedMills(price, { promptTokenCount: 1250 + 4096, candidatesTokenCount: 1216, thoughtsTokenCount: 8000 })).toBeLessThanOrEqual(geminiMaxMills({ ...price, inputTokens: 10_000 }, 9216, 1000))
    expect(geminiUsedMills(price, { promptTokenCount: 2000, candidatesTokenCount: 100, thoughtsTokenCount: 900 })).toBe(Math.ceil((2000 * 0.5 + 1000 * 3) / 1e6 * 1000))
    expect(geminiUsedMills(price, undefined)).toBeNull()
    expect(geminiUsedMills(price, { candidatesTokenCount: 5 })).toBeNull()
  })
})

describe('limits and origins', () => {
  const env = (vars: Record<string, string>) => (n: string) => vars[n]
  it('defaults', () => {
    expect(limitsFrom(env({}))).toEqual({
      disabled: false, perIpPerMinute: 120, signedInIpPerMinute: 600, ipLookupsPerMinute: 60, busIpDaily: 2000, busUpstreamDaily: 20_000, perUserPerMinute: 120, signedInIpDailyBudgetMills: 15_000, dailyBudgetMills: 20_000, ipDailyBudgetMills: 3_000,
      userDailyBudgetMills: 3_000, installDailyBudgetMills: 2_000, anonExpensiveDailyMills: 1_000, signedInReservedShare: 0.4,
    })
  })
  it('kill switch and overrides', () => {
    expect(limitsFrom(env({ GOOGLE_DISABLED: 'true', GOOGLE_IP_PER_MINUTE: '30', GOOGLE_DAILY_BUDGET_USD: '7.5', GOOGLE_IP_DAILY_BUDGET_USD: '0.25' })))
      .toMatchObject({ disabled: true, perIpPerMinute: 30, dailyBudgetMills: 7_500, ipDailyBudgetMills: 250 })
    expect(limitsFrom(env({
      GOOGLE_USER_PER_MINUTE: '10', GOOGLE_USER_DAILY_BUDGET_USD: '1', GOOGLE_INSTALL_DAILY_BUDGET_USD: '0.5',
      GOOGLE_ANON_EXPENSIVE_DAILY_USD: '0.2', GOOGLE_SIGNED_IN_RESERVED_SHARE: '0',
    }))).toMatchObject({ perUserPerMinute: 10, userDailyBudgetMills: 1_000, installDailyBudgetMills: 500, anonExpensiveDailyMills: 200, signedInReservedShare: 0 })
    // A share outside 0–0.9 falls back to the default rather than locking anonymous callers out.
    expect(limitsFrom(env({ GOOGLE_SIGNED_IN_RESERVED_SHARE: '1' })).signedInReservedShare).toBe(0.4)
    expect(limitsFrom(env({ GOOGLE_SIGNED_IN_RESERVED_SHARE: 'x' })).signedInReservedShare).toBe(0.4)
    expect(limitsFrom(env({ GOOGLE_DISABLED: '1' })).disabled).toBe(true)
    expect(limitsFrom(env({ GOOGLE_DISABLED: '0' })).disabled).toBe(false)
    expect(limitsFrom(env({ GOOGLE_DAILY_BUDGET_USD: '-5', GOOGLE_IP_PER_MINUTE: 'lots' }))).toMatchObject({ perIpPerMinute: 120, dailyBudgetMills: 20_000 })
  })
  it('Retry-After for a daily limit runs to UTC midnight', () => {
    expect(secondsToUtcMidnight(new Date('2026-11-28T23:00:00Z'))).toBe(3600)
    expect(secondsToUtcMidnight(new Date('2026-11-28T00:00:00Z'))).toBe(86_400)
  })
  it('production allows only the web app; localhost needs an explicit override', () => {
    expect(allowedOrigins(undefined)).toEqual(DEFAULT_ORIGINS)
    expect(DEFAULT_ORIGINS.some((o) => o.includes('localhost'))).toBe(false)
    expect(allowedOrigins('http://localhost:5173, https://app.kovamaps.com')).toEqual(['http://localhost:5173', 'https://app.kovamaps.com'])
    expect(allowedOrigins('not a url')).toEqual(DEFAULT_ORIGINS)
  })
  it('prefers proxy-set IP headers, and never trusts the caller-supplied start of a forwarded chain', () => {
    // A caller can only prepend to X-Forwarded-For; the last entry is the nearest proxy's.
    expect(clientIp(new Headers({ 'x-forwarded-for': 'spoofed, 203.0.113.9' }))).toEqual({ ip: '203.0.113.9', source: 'x-forwarded-for (last)' })
    expect(clientIp(new Headers({ 'x-forwarded-for': 'spoofed, 203.0.113.9', 'x-real-ip': '198.51.100.4' }), 'x-forwarded-for').ip).toBe('203.0.113.9')
    expect(clientIp(new Headers({ 'cf-connecting-ip': '198.51.100.2' }), 'x-real-ip')).toEqual({ ip: 'unknown', source: 'none' }) // pinned: nothing else counts
    expect(clientIp(new Headers({ 'cf-connecting-ip': '198.51.100.2', 'x-forwarded-for': '1.2.3.4' })).ip).toBe('198.51.100.2')
    expect(clientIp(new Headers({ 'x-real-ip': '198.51.100.3', 'x-forwarded-for': '1.2.3.4' })).ip).toBe('198.51.100.3')
    expect(clientIp(new Headers()).ip).toBe('unknown')
  })
  it('buckets IPv6 by /64, IPv4 by address', () => {
    expect(ipBucket('203.0.113.9')).toBe('203.0.113.9')
    expect(ipBucket('2001:db8:85a3:12:aaaa:bbbb:cccc:1')).toBe('2001:db8:85a3:12::/64')
    expect(ipBucket('2001:DB8:85A3:0012:ffff::2')).toBe('2001:db8:85a3:12::/64')
    expect(ipBucket('2001:db8::1')).toBe('2001:db8:0:0::/64')
    expect(ipBucket('[2001:db8:1:2::9]')).toBe('2001:db8:1:2::/64')
    // A port added by a proxy is not part of the address.
    expect(ipBucket('203.0.113.9:51234')).toBe('203.0.113.9')
    expect(ipBucket('203.0.113.9:443')).toBe(ipBucket('203.0.113.9:51234'))
    expect(ipBucket('[2001:db8:1:2::9]:443')).toBe('2001:db8:1:2::/64')
    expect(ipBucket('::ffff:198.51.100.7')).toBe('198.51.100.7')
    expect(clientIp(new Headers({ 'x-real-ip': '2001:db8:1:2:3:4:5:6' })).ip).toBe('2001:db8:1:2::/64')
  })
  it('transit times are real RFC 3339 timestamps', () => {
    for (const ok of ['2026-11-28T09:00:00Z', '2026-11-28T09:00:00.000Z', '2028-02-29T23:59:59-05:00', '2026-12-31T00:00:00+14:00']) expect(isTimestamp(ok), ok).toBe(true)
    for (const bad of ['2026-02-30T09:00:00Z', '2027-02-29T09:00:00Z', '2026-13-01T09:00:00Z', '2026-11-28T24:00:00Z', '2026-11-28T09:60:00Z',
      '2026-11-28', '2026-11-28T09:00:00', '2026-11-28T09:00:00+25:00', 'soon', 1764320400000]) expect(isTimestamp(bad), String(bad)).toBe(false)
  })
  it('accepts only real-looking place ids in URLs', () => {
    expect(isPlaceId('ChIJOwg_06VPwokRYv534QaPC8g')).toBe(true)
    expect(isPlaceId('../../v1/places:searchText')).toBe(false)
    expect(isPlaceId(undefined)).toBe(false)
  })
})

describe('photo tickets', () => {
  it('are valid on their day and the first hour after, and only with the right key', async () => {
    const { photoTicket, checkPhotoTicket } = await import('./policy')
    const user = 'a'.repeat(64)
    const t = await photoTicket('k', user, '2026120508') // 08:00–12:00 UTC
    expect(await checkPhotoTicket('k', t, new Date('2026-12-05T08:00:00Z'))).toBe(user)
    expect(await checkPhotoTicket('k', t, new Date('2026-12-05T11:59:00Z'))).toBe(user)
    expect(await checkPhotoTicket('k', t, new Date('2026-12-05T12:10:00Z'))).toBe(user) // 15 min grace
    expect(await checkPhotoTicket('k', t, new Date('2026-12-05T12:20:00Z'))).toBeNull()
    expect(await checkPhotoTicket('k', t, new Date('2026-12-05T07:59:00Z'))).toBeNull()
    expect(await checkPhotoTicket('other', t, new Date('2026-12-05T09:00:00Z'))).toBeNull()
    expect(await checkPhotoTicket('k', t.replace(user, 'b'.repeat(64)), new Date('2026-12-05T09:00:00Z'))).toBeNull()
    expect(await checkPhotoTicket('k', `20261205.${user}.${'0'.repeat(32)}`, new Date('2026-12-05T09:00:00Z'))).toBeNull() // old day format
    const { ticketWindow } = await import('./policy')
    expect(ticketWindow(new Date('2026-12-05T23:30:00Z'))).toEqual({ window: '2026120520', endsAt: new Date('2026-12-06T00:00:00Z') })
    expect(await checkPhotoTicket('k', null)).toBeNull()
    expect(await checkPhotoTicket('k', 'junk')).toBeNull()
  })
})

describe('the bucket secret', () => {
  it('is a dedicated secret of at least 32 characters, and refuses (empty) otherwise', () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(bucketSecret(undefined)).toBe('')
    expect(bucketSecret('short')).toBe('')
    expect(bucketSecret('  ' + 'x'.repeat(31) + '  ')).toBe('')
    expect(bucketSecret('a'.repeat(64))).toBe('a'.repeat(64))
    quiet.mockRestore()
  })
})
