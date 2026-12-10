import { test as base, expect, type BrowserContext, type Route } from '@playwright/test'

// Every spec imports `test` from here, so no test reaches the real Google proxy
// (supabase/functions/google): each call is a billed Google request. The one deliberate real
// check lives in e2e/live/ and runs only after a deploy of main (npm run e2e:live).

const NYC = { latitude: 40.7484, longitude: -73.9857 }

// 1×1 PNG, served for every photo.
export const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const CORS = { 'Access-Control-Allow-Origin': '*' }

const photo = (id: string, n: number) => ({ name: `places/${id}/photos/mock-${n}`, widthPx: 800, heightPx: 600, authorAttributions: [{ displayName: 'Kova test' }] })

/** A place panel's details, placed exactly where the app asked so its 400 m check passes. */
export function mockDetails(query: string, near: { latitude: number; longitude: number } = NYC) {
  const title = query.split(',')[0].trim() || 'Place'
  const id = `mock-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
  return {
    id,
    displayName: { text: title },
    primaryTypeDisplayName: { text: 'Point of interest' },
    formattedAddress: query.includes(',') ? query.split(',').slice(1).join(',').trim() : '1 Test Street, New York, NY',
    location: near,
    rating: 4.6,
    userRatingCount: 1234,
    businessStatus: 'OPERATIONAL',
    currentOpeningHours: { openNow: true, weekdayDescriptions: ['Monday: 9 AM – 5 PM', 'Tuesday: 9 AM – 5 PM', 'Wednesday: 9 AM – 5 PM', 'Thursday: 9 AM – 5 PM', 'Friday: 9 AM – 5 PM', 'Saturday: Closed', 'Sunday: Closed'] },
    photos: [photo(id, 1), photo(id, 2), photo(id, 3)],
    reviews: [{ rating: 5, relativePublishTimeDescription: 'a week ago', text: { text: 'Great test place.' }, authorAttribution: { displayName: 'Tester' } }],
    editorialSummary: { text: 'A place made up for tests.' },
    googleMapsUri: 'https://maps.google.com/?cid=1',
  }
}

/** Pro-field rows, as /places/list and /places/nearby return them. */
export function mockList(query: string, center: { latitude: number; longitude: number } = NYC) {
  const word = query.charAt(0).toUpperCase() + query.slice(1)
  return Array.from({ length: 3 }, (_, i) => {
    const id = `mock-${query.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${i + 1}`
    return {
      id,
      displayName: { text: `${word} ${i + 1}` },
      formattedAddress: `${i + 1} Test Street, New York, NY`,
      shortFormattedAddress: `${i + 1} Test Street`,
      location: { latitude: center.latitude + 0.002 * (i + 1), longitude: center.longitude + 0.002 * (i + 1) },
      photos: [photo(id, 1)],
      primaryTypeDisplayName: { text: word },
    }
  })
}

async function fulfill(route: Route) {
  const req = route.request()
  const path = new URL(req.url()).pathname.replace(/^.*\/functions\/v1\/google/, '')
  const body = (() => { try { return req.postDataJSON() ?? {} } catch { return {} } })()
  if (path === '/places/search') return route.fulfill({ json: { places: [mockDetails(String(body.query ?? ''), body.near)] }, headers: CORS })
  if (path === '/places/list') return route.fulfill({ json: { places: mockList(String(body.query ?? 'place'), body.center) }, headers: CORS })
  if (path === '/places/nearby') return route.fulfill({ json: { places: mockList('place', body.latitude !== undefined ? body : NYC) }, headers: CORS })
  if (path === '/places/photo') return route.fulfill({ body: PIXEL, contentType: 'image/png', headers: CORS })
  if (path === '/transit') return route.fulfill({ json: { routes: [] }, headers: CORS })
  if (path === '/nyc/cameras') return route.fulfill({ json: [], headers: CORS })
  if (path === '/photo-ticket') {
    // Like the proxy: signed-in callers only.
    const bearer = req.headers()['authorization'] ?? ''
    const signedIn = /^Bearer\s+\S+\.\S+\.\S+$/.test(bearer)
    return signedIn
      ? route.fulfill({ json: { ticket: `2026120508.${'a'.repeat(64)}.${'b'.repeat(32)}`, window: '2026120508', secondsLeft: 3600 }, headers: CORS })
      : route.fulfill({ status: 403, json: { error: 'sign in required' }, headers: CORS })
  }
  // Anything new must get a mock here rather than reach Google.
  return route.fulfill({ status: 404, json: { error: `no e2e mock for ${path}` }, headers: CORS })
}

/** Answers every Google proxy call in this context from fixtures. Tests can add page.route()s
 *  for the same URLs to override a reply; page routes win over context routes. */
export async function mockGoogle(context: BrowserContext, { sortPhotos = false } = {}): Promise<void> {
  await context.route('**/functions/v1/google/**', fulfill)
  // Mocked photos arrive instantly, so the photo sorter's TensorFlow WebGL setup would start in
  // the same moment as Mapbox's and, on CI's software GPU, delay the map by up to 30 s. Unless a
  // spec opts in with test.use({ sortPhotos: true }), present a Save-Data connection, which the
  // app already treats as "don't sort" (canSortPhotos).
  if (!sortPhotos) await context.addInitScript(() => Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } }))
}

/** Backstop: no e2e write may reach Tower's real database. Check-ins would record a fake install and error
 *  reports would land in client_errors. The app skips both in automated browsers; a spec that turns that off
 *  must mock what it expects, and its page.route() wins over these context routes. Covers report_client_hour,
 *  its fallback report_client, and inserts into client_errors. */
async function mockTowerWrites(context: BrowserContext): Promise<void> {
  await context.route('**/rest/v1/rpc/report_client*', (route) => route.fulfill({ status: 204, body: '' }))
  await context.route('**/rest/v1/client_errors*', (route) => route.fulfill({ status: 201, body: '' }))
}

export const test = base.extend<{ sortPhotos: boolean; googleMock: void; cspGuard: void }>({
  sortPhotos: [false, { option: true }],
  // The built page carries a Content-Security-Policy (scripts/csp.ts). Anything it blocks is
  // reported by the browser and fails the test, so a new host or inline script is caught here.
  cspGuard: [async ({ page }, use) => {
    const violations: string[] = []
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`))
    })
    page.on('console', (m) => {
      if (/CSP violation|Content Security Policy/.test(m.text())) violations.push(m.text())
    })
    await use()
    expect(violations, 'Content-Security-Policy violations').toEqual([])
  }, { auto: true }],
  googleMock: [async ({ context, browser, sortPhotos }, use) => {
    await mockGoogle(context, { sortPhotos })
    await mockTowerWrites(context)
    // Contexts a test opens itself (browser.newContext) are mocked too.
    const newContext = browser.newContext
    browser.newContext = async function (this: typeof browser, ...args: Parameters<typeof newContext>) {
      const created = await newContext.apply(this, args)
      await mockGoogle(created, { sortPhotos })
      await mockTowerWrites(created)
      return created
    } as typeof newContext
    try {
      await use()
    } finally {
      browser.newContext = newContext
    }
  }, { auto: true }],
})

export { expect }
export type { Page } from '@playwright/test'
