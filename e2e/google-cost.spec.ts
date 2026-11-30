import { PIXEL, expect, mockDetails, mockList, test, type Page } from './fixtures'

// Each Google photo is a billed call, so these check that the web app only asks for photos it
// is about to show, and that list rows hide places closed for good.

const photoRequests = (page: Page) => {
  const urls: string[] = []
  page.on('request', (r) => { if (r.url().includes('/functions/v1/google/places/photo')) urls.push(r.url()) })
  return urls
}

// The photo-retry tests below drive the page clock and read request headers; they check client
// logic that is the same in every browser, and run in desktop Chrome (the deploy gate). WebKit
// and the phone/tablet layouts need their own versions (follow-up).
const desktopChromeOnly = () => test.skip(test.info().project.name !== 'chrome', 'photo-retry timing is checked in desktop Chrome')

async function placeWithPhotos(page: Page, count: number) {
  await page.route('**/functions/v1/google/places/search', (r) => {
    const { query, near } = r.request().postDataJSON()
    const place = mockDetails(query, near)
    place.photos = Array.from({ length: count }, (_, i) => ({ name: `places/${place.id}/photos/p${i}`, widthPx: 800, heightPx: 600, authorAttributions: [] }))
    return r.fulfill({ json: { places: [place] } })
  })
}

test('the photo grid asks for tiles only once they are on screen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 })
  await placeWithPhotos(page, 9)
  const photos = photoRequests(page)
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  await expect(page.locator('.hero img')).toBeVisible()
  await page.waitForTimeout(1500)
  const before = photos.length
  expect(before).toBeLessThan(10) // not the hero plus all nine tiles
  await page.locator('.photo-grid').scrollIntoViewIfNeeded()
  await expect.poll(() => photos.length, { timeout: 20_000 }).toBeGreaterThan(before)
  expect(new Set(photos).size).toBe(photos.length) // nothing fetched twice
})

test.describe('photo sorting', () => {
  test.use({ sortPhotos: true })
  test('reads only photos already loaded', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 600 })
    await placeWithPhotos(page, 9)
    const photos = photoRequests(page)
    await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
    await expect(page.locator('.hero img')).toBeVisible()
    // Leave time for the classifier to load and run on what is shown.
    await page.waitForTimeout(6000)
    const shown = await page.locator('.side-panel img[src*="/places/photo"]').count()
    expect(photos.length).toBe(shown)
  })
})

test('result thumbnails keep their size before they load', async ({ page }) => {
  await page.route('**/functions/v1/google/places/photo?**', () => { /* never answers */ })
  await page.goto('/')
  await page.getByRole('button', { name: 'Coffee' }).click()
  await expect(page.locator('.results .result-thumb')).toHaveCount(3, { timeout: 30_000 })
  // Once the panel has finished opening, every row's slot or image is the thumbnail's size.
  await expect.poll(() => page.locator('.results .result-thumb').evaluateAll((els) => els.map((e) => {
    const r = e.getBoundingClientRect()
    return `${Math.round(r.width)}x${Math.round(r.height)}`
  })), { timeout: 20_000 }).toEqual(['84x84', '84x84', '84x84'])
})

test('places closed for good are left out of results', async ({ page }) => {
  await page.route('**/functions/v1/google/places/list', (r) => {
    const rows = mockList('coffee', r.request().postDataJSON().center) as (ReturnType<typeof mockList>[number] & { businessStatus?: string })[]
    rows[1].businessStatus = 'CLOSED_PERMANENTLY'
    return r.fulfill({ json: { places: rows } })
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'Coffee' }).click()
  await expect(page.locator('.results li')).toHaveCount(2, { timeout: 30_000 })
  await expect(page.locator('.results')).not.toContainText('Coffee 2')
})

test('a hero that fails in CORS mode is loaded once more without it', async ({ page }) => {
  await placeWithPhotos(page, 1)
  const modes: string[] = []
  await page.route('**/functions/v1/google/places/photo?**', (r) => {
    // A CORS-mode image request carries an Origin header. Fail those, as a host without CORS
    // headers would, and serve the plain retry.
    const cors = !!r.request().headers()['origin']
    modes.push(cors ? 'cors' : 'plain')
    return cors ? r.fulfill({ status: 404, body: '' }) : r.fulfill({ contentType: 'image/png', body: PIXEL })
  })
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
  expect(modes).toEqual(['cors', 'plain'])
  await expect(page.locator('.photo-unavailable')).toHaveCount(0)
})

test('during a photo-host CORS outage, photos shown later load once, without CORS', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 })
  await placeWithPhotos(page, 9)
  const modes: { cors: boolean; at: number }[] = []
  await page.route('**/functions/v1/google/places/photo?**', (r) => {
    const cors = !!r.request().headers()['origin']
    modes.push({ cors, at: Date.now() })
    // The host has stopped sending CORS headers: CORS loads fail, plain loads work.
    return cors ? r.fulfill({ status: 404, body: '' }) : r.fulfill({ contentType: 'image/png', body: PIXEL })
  })
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 20_000 }).toBe(true)
  const found = Date.now()
  await page.locator('.photo-grid').scrollIntoViewIfNeeded()
  await expect.poll(() => page.locator('.photo-grid img').count(), { timeout: 20_000 }).toBeGreaterThan(0)
  await page.waitForTimeout(1000)
  const later = modes.filter((m) => m.at > found)
  expect(later.length).toBeGreaterThan(0)
  expect(later.filter((m) => m.cors)).toHaveLength(0) // no CORS attempt (and second call) once the outage is known
})

test('a hero that fails for a moment (503) comes back, asking the proxy afresh', async ({ page }) => {
  desktopChromeOnly()
  await page.clock.install()
  await placeWithPhotos(page, 1)
  let down = true
  const calls: string[] = []
  await page.route('**/functions/v1/google/places/photo?**', (r) => {
    calls.push(r.request().url())
    return down ? r.fulfill({ status: 503, body: '' }) : r.fulfill({ contentType: 'image/png', body: PIXEL, headers: { 'Access-Control-Allow-Origin': '*' } }) // a working host: only the 503 is under test
  })
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  await expect(page.locator('.photo-unavailable')).toBeVisible({ timeout: 20_000 })
  down = false
  await page.clock.fastForward('00:41') // the retry comes 30–40 s later
  await expect(page.locator('.photo-unavailable')).toHaveCount(0, { timeout: 10_000 })
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
  // The same photo each time, but the timed retry asks the proxy for a fresh redirect (&retry=<token>)
  // instead of following a cached one whose image URL may have expired.
  const names = new Set(calls.map((u) => new URL(u).searchParams.get('name')))
  expect(names.size).toBe(1)
  expect(new URL(calls.at(-1)!).searchParams.get('retry')).toMatch(/^[0-9a-z]{6,}$/) // a unique token per retry
  expect(calls.filter((u) => !new URL(u).searchParams.has('retry')).length).toBeGreaterThan(0)
})

test('after a passing 503 on both hero loads, the timed retry uses CORS and the session stays in CORS mode', async ({ page }) => {
  desktopChromeOnly()
  await page.clock.install()
  await placeWithPhotos(page, 2)
  let down = true
  await page.route('**/functions/v1/google/places/photo?**', (r) =>
    down ? r.fulfill({ status: 503, body: '' }) : r.fulfill({ contentType: 'image/png', body: PIXEL, headers: { 'Access-Control-Allow-Origin': '*' } }))
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  await expect(page.locator('.photo-unavailable')).toBeVisible({ timeout: 20_000 }) // CORS and plain both failed
  down = false
  await page.clock.fastForward('00:41')
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 10_000 }).toBe(true)
  await expect(page.locator('.hero img')).toHaveAttribute('crossorigin', 'anonymous')
  // The next photo still starts with CORS: the passing 503 didn't switch the session to plain.
  await page.getByRole('button', { name: 'Next photo' }).click()
  await expect(page.locator('.hero img')).toHaveAttribute('crossorigin', 'anonymous')
})

test('a hero retry uses the photo mode of the moment it starts, not of its first load', async ({ page }) => {
  desktopChromeOnly()
  await page.clock.install()
  await placeWithPhotos(page, 2)
  let corsUp = false
  let secondUp = false
  await page.route('**/functions/v1/google/places/photo?**', (r) => {
    const url = new URL(r.request().url())
    const cors = !!r.request().headers()['origin']
    const second = url.searchParams.get('name')!.endsWith('/p1')
    if (cors && !corsUp) return r.fulfill({ status: 404, body: '' }) // the photo host refuses CORS for now
    if (second && !secondUp) return r.fulfill({ status: 503, body: '' })
    return r.fulfill({ contentType: 'image/png', body: PIXEL, headers: { 'Access-Control-Allow-Origin': '*' } })
  })
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  // First photo: CORS fails, plain works, so the session goes plain for 10 minutes.
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 20_000 }).toBe(true)
  await expect(page.locator('.hero img')).not.toHaveAttribute('crossorigin', /.*/)
  // Just before plain mode expires, the second photo starts plain and fails for a moment.
  await page.clock.fastForward('09:50')
  await page.getByRole('button', { name: 'Next photo' }).click()
  await expect(page.locator('.photo-unavailable')).toBeVisible({ timeout: 20_000 })
  corsUp = true
  secondUp = true
  // The timed retry starts after plain mode has expired, so it loads with CORS (and can be sorted).
  await page.clock.fastForward('00:41')
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 10_000 }).toBe(true)
  await expect(page.locator('.hero img')).toHaveAttribute('crossorigin', 'anonymous')
})

test('after a hero recovers on a timed retry, the next photo starts fresh: its base URL, the current mode', async ({ page }) => {
  desktopChromeOnly()
  await page.clock.install()
  await placeWithPhotos(page, 2)
  let down = true
  const heroCalls: { url: URL; cors: boolean }[] = []
  await page.route('**/functions/v1/google/places/photo?**', (r) => {
    const url = new URL(r.request().url())
    if (url.searchParams.get('maxWidth') === '800') heroCalls.push({ url, cors: !!r.request().headers()['origin'] })
    return down ? r.fulfill({ status: 503, body: '' }) : r.fulfill({ contentType: 'image/png', body: PIXEL, headers: { 'Access-Control-Allow-Origin': '*' } })
  })
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  await expect(page.locator('.photo-unavailable')).toBeVisible({ timeout: 20_000 })
  down = false
  await page.clock.fastForward('00:41')
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 10_000 }).toBe(true)
  const before = heroCalls.length
  await page.getByRole('button', { name: 'Next photo' }).click()
  await expect.poll(() => heroCalls.length).toBeGreaterThan(before)
  // Let B finish loading (and any late re-render happen) before counting its requests.
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 10_000 }).toBe(true)
  await page.waitForTimeout(500)
  const next = heroCalls.slice(before)
  expect(next).toHaveLength(1) // one request for the new photo, not a retry-URL load and then another
  expect(next[0].url.searchParams.get('name')).toMatch(/\/p1$/)
  expect(next[0].url.searchParams.has('retry')).toBe(false)
  expect(next[0].cors).toBe(true)
})

test('returning to a photo that once fell back to plain does not renew plain mode after it expired', async ({ page }) => {
  desktopChromeOnly()
  await page.clock.install()
  await placeWithPhotos(page, 2)
  let corsUp = false
  await page.route('**/functions/v1/google/places/photo?**', (r) => {
    const cors = !!r.request().headers()['origin']
    if (cors && !corsUp) return r.fulfill({ status: 404, body: '' }) // the photo host refuses CORS for now
    return r.fulfill({ contentType: 'image/png', body: PIXEL, headers: { 'Access-Control-Allow-Origin': '*' } })
  })
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  // Photo A: CORS fails, plain works, so the session goes plain for 10 minutes.
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 20_000 }).toBe(true)
  await expect(page.locator('.hero img')).not.toHaveAttribute('crossorigin', /.*/)
  await page.getByRole('button', { name: 'Next photo' }).click()
  // The host recovers and plain mode runs out; then the user goes back to A.
  corsUp = true
  await page.clock.fastForward('10:30')
  await page.getByRole('button', { name: 'Previous photo' }).click()
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 10_000 }).toBe(true)
  await expect(page.locator('.hero img')).toHaveAttribute('crossorigin', 'anonymous') // A starts over in CORS
  await page.getByRole('button', { name: 'Next photo' }).click()
  await expect(page.locator('.hero img')).toHaveAttribute('crossorigin', 'anonymous') // and the session stays in CORS
})

test('a photo that only loaded on a retry is shown from the URL that worked when revisited', async ({ page }) => {
  desktopChromeOnly()
  await page.clock.install()
  await placeWithPhotos(page, 2)
  const heroCalls: URL[] = []
  await page.route('**/functions/v1/google/places/photo?**', (r) => {
    const url = new URL(r.request().url())
    if (url.searchParams.get('maxWidth') === '800') heroCalls.push(url)
    // Photo A's base URL stands for a day-cached redirect to an image that has expired: it
    // always fails. A retry URL (a fresh redirect) works, as does photo B.
    const isA = url.searchParams.get('name')!.endsWith('/p0')
    if (isA && !url.searchParams.has('retry')) return r.fulfill({ status: 404, body: '' })
    return r.fulfill({ contentType: 'image/png', body: PIXEL, headers: { 'Access-Control-Allow-Origin': '*' } })
  })
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  await expect(page.locator('.photo-unavailable')).toBeVisible({ timeout: 20_000 })
  await page.clock.fastForward('00:41') // A recovers on its timed retry
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 10_000 }).toBe(true)
  await page.getByRole('button', { name: 'Next photo' }).click()
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 10_000 }).toBe(true)
  // The retry URL that worked for A, before leaving it.
  const working = heroCalls.filter((u) => u.searchParams.get('name')!.endsWith('/p0') && u.searchParams.has('retry')).at(-1)!.href
  const before = heroCalls.length
  await page.getByRole('button', { name: 'Previous photo' }).click()
  // Back on A: shown at once from the retry URL that worked, without failing or waiting again.
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 10_000 }).toBe(true)
  await expect(page.locator('.photo-unavailable')).toHaveCount(0)
  // Exactly the URL that worked: no new token, no dead base URL. (Chromium may serve it from its
  // in-memory image cache without any request; any request that is made must be that URL.)
  expect(await page.locator('.hero img').getAttribute('src')).toBe(working)
  await page.waitForTimeout(500)
  // Every hero request after going back (for any photo) must be that URL: nothing else is fetched.
  expect(heroCalls.slice(before).map((u) => u.href).filter((h) => h !== working)).toEqual([])
})

test('a failed tile that has scrolled off screen waits to be seen again before its retry', async ({ page }) => {
  desktopChromeOnly()
  await page.clock.install()
  await page.setViewportSize({ width: 1280, height: 600 })
  await placeWithPhotos(page, 9)
  let down = true
  const tileCalls: URL[] = []
  await page.route('**/functions/v1/google/places/photo?**', (r) => {
    const url = new URL(r.request().url())
    if (url.searchParams.get('maxWidth') === '400') tileCalls.push(url)
    return down ? r.fulfill({ status: 503, body: '' }) : r.fulfill({ contentType: 'image/png', body: PIXEL, headers: { 'Access-Control-Allow-Origin': '*' } })
  })
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  await page.locator('.photo-grid').scrollIntoViewIfNeeded()
  await expect.poll(() => tileCalls.length, { timeout: 20_000 }).toBeGreaterThan(0)
  await page.waitForTimeout(500)
  // The tiles have failed; scroll back up so the grid is off screen, and let their retries come due.
  await page.locator('.side-panel').evaluate((el) => el.scrollTo({ top: 0 }))
  await expect(page.locator('.photo-grid')).not.toBeInViewport({ timeout: 15_000 })
  await page.waitForTimeout(500) // let the observers report that the tiles are off screen
  down = false
  const before = tileCalls.length
  await page.clock.fastForward('00:41')
  await page.waitForTimeout(500)
  expect(tileCalls.length).toBe(before) // nothing fetched for tiles nobody can see
  await page.locator('.photo-grid').scrollIntoViewIfNeeded()
  await expect.poll(() => tileCalls.length, { timeout: 10_000 }).toBeGreaterThan(before) // retried once seen
})

test('photos still failing on a panel open 30+ minutes fetch fresh photo names once', async ({ page }) => {
  desktopChromeOnly()
  await page.clock.install()
  let lookups = 0
  await page.route('**/functions/v1/google/places/search', (r) => {
    lookups++
    const { query, near } = r.request().postDataJSON()
    const place = mockDetails(query, near)
    place.photos = [{ name: `places/${place.id}/photos/v${lookups}`, widthPx: 800, heightPx: 600, authorAttributions: [] }]
    return r.fulfill({ json: { places: [place] } })
  })
  await page.route('**/functions/v1/google/places/photo?**', (r) => {
    // The first lookup's photo name has expired: every load of it fails. The fresh name works.
    const expired = new URL(r.request().url()).searchParams.get('name')!.endsWith('/v1')
    return expired ? r.fulfill({ status: 400, body: '' }) : r.fulfill({ contentType: 'image/png', body: PIXEL, headers: { 'Access-Control-Allow-Origin': '*' } })
  })
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  await expect(page.locator('.photo-unavailable')).toBeVisible({ timeout: 20_000 })
  expect(lookups).toBe(1)
  // Well past 30 minutes the hero's two timed retries fail too; then the names are refreshed once.
  // Each step needs a moment of real time for the retry's load to fail before the next timer.
  await page.clock.fastForward('31:00')
  await page.waitForTimeout(1500)
  await page.clock.fastForward('00:41')
  await page.waitForTimeout(1500)
  await page.clock.fastForward('00:41')
  await page.waitForTimeout(1500)
  await expect.poll(() => lookups, { timeout: 10_000 }).toBe(2)
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 10_000 }).toBe(true)
  // Bounded: no further lookups for this opening of the place.
  await page.clock.fastForward('05:00')
  expect(lookups).toBe(2)
})

test('a refreshed photo name that also fails does not trigger another lookup', async ({ page }) => {
  desktopChromeOnly()
  await page.clock.install()
  let lookups = 0
  await page.route('**/functions/v1/google/places/search', (r) => {
    lookups++
    const { query, near } = r.request().postDataJSON()
    const place = mockDetails(query, near)
    place.photos = [{ name: `places/${place.id}/photos/v${lookups}`, widthPx: 800, heightPx: 600, authorAttributions: [] }]
    return r.fulfill({ json: { places: [place] } })
  })
  await page.route('**/functions/v1/google/places/photo?**', (r) => r.fulfill({ status: 400, body: '' })) // every name fails
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  await expect(page.locator('.photo-unavailable')).toBeVisible({ timeout: 20_000 })
  for (const step of ['31:00', '00:41', '00:41']) {
    await page.clock.fastForward(step)
    await page.waitForTimeout(1500)
  }
  await expect.poll(() => lookups, { timeout: 10_000 }).toBe(2) // one refresh
  // The fresh name fails through both its retries too; still no third lookup this opening.
  for (const step of ['00:41', '00:41', '31:00', '00:41', '00:41']) {
    await page.clock.fastForward(step)
    await page.waitForTimeout(1500)
  }
  expect(lookups).toBe(2)
  await expect(page.locator('.photo-unavailable')).toBeVisible()
})

test('a failed hero scrolled off screen waits to be seen again before its retry', async ({ page }) => {
  desktopChromeOnly()
  await page.clock.install()
  await page.setViewportSize({ width: 1280, height: 500 })
  await placeWithPhotos(page, 1)
  let down = true
  const heroCalls: string[] = []
  await page.route('**/functions/v1/google/places/photo?**', (r) => {
    if (new URL(r.request().url()).searchParams.get('maxWidth') === '800') heroCalls.push(r.request().url())
    return down ? r.fulfill({ status: 503, body: '' }) : r.fulfill({ contentType: 'image/png', body: PIXEL, headers: { 'Access-Control-Allow-Origin': '*' } })
  })
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  await expect(page.locator('.photo-unavailable')).toBeVisible({ timeout: 20_000 })
  // Scroll the panel down so the hero is off screen, then let its retry come due.
  await page.locator('.side-panel').evaluate((el) => el.scrollTo({ top: el.scrollHeight }))
  await expect(page.locator('.photo-unavailable')).not.toBeInViewport()
  down = false
  await page.waitForTimeout(500)
  const before = heroCalls.length
  await page.clock.fastForward('00:41')
  await page.waitForTimeout(500)
  expect(heroCalls.length).toBe(before) // not fetched while nobody can see it
  await page.locator('.side-panel').evaluate((el) => el.scrollTo({ top: 0 }))
  await expect.poll(() => heroCalls.length, { timeout: 10_000 }).toBeGreaterThan(before) // retried once seen
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 10_000 }).toBe(true)
})

test('a photo that gives up on a panel open less than 30 minutes makes no second lookup', async ({ page }) => {
  desktopChromeOnly()
  await page.clock.install()
  let lookups = 0
  await page.route('**/functions/v1/google/places/search', (r) => {
    lookups++
    const { query, near } = r.request().postDataJSON()
    const place = mockDetails(query, near)
    place.photos = [{ name: `places/${place.id}/photos/v${lookups}`, widthPx: 800, heightPx: 600, authorAttributions: [] }]
    return r.fulfill({ json: { places: [place] } })
  })
  await page.route('**/functions/v1/google/places/photo?**', (r) => r.fulfill({ status: 400, body: '' }))
  await page.goto('/?place=40.7484,-73.9857&q=Test%20Cafe')
  await expect(page.locator('.photo-unavailable')).toBeVisible({ timeout: 20_000 })
  // Both retries fail within about two minutes: the names are fresh, so no refresh (the age gate).
  for (const step of ['00:41', '00:41', '00:41']) {
    await page.clock.fastForward(step)
    await page.waitForTimeout(1500)
  }
  expect(lookups).toBe(1)
})
