import { expect, test } from '@playwright/test'

// The one test that calls the real Google proxy (billed): after each deploy of main, against the
// live site, Chrome only (deploy.yml → npm run e2e:live). Budget per run, enforced as requests are
// made: one place lookup (a free id-only Text Search plus one Place Details) and the hero photo,
// which may take two Place Photo calls if the photo host refuses the CORS load and the app
// retries without it. Every other Google request is answered here with a 404 and never sent.
//
// Belt and braces: playwright.config.ts already leaves e2e/live/ out of every other run, and this
// file also refuses to run unless npm run e2e:live set E2E_LIVE and a deployed E2E_BASE_URL.
test.skip(!process.env.E2E_LIVE || !process.env.E2E_BASE_URL, 'live Google check: only via npm run e2e:live with E2E_BASE_URL')
test.describe.configure({ retries: 0 })

test('a place opens with live Google details and one photo', async ({ page }) => {
  const sent: string[] = []
  const refused: string[] = []
  await page.route('**/functions/v1/google/**', (route) => {
    const url = new URL(route.request().url())
    const path = url.pathname.replace(/^.*\/functions\/v1\/google/, '')
    const firstSearch = path === '/places/search' && !sent.includes(path)
    // The hero is the 800 px photo on desktop Chrome; tiles and thumbnails round up to 400 (photoWidth).
    const hero = path === '/places/photo' && url.searchParams.get('maxWidth') === '800' && sent.filter((p) => p === path).length < 2
    if (firstSearch || hero) {
      sent.push(path)
      return route.continue()
    }
    refused.push(`${path}${url.search}`)
    return route.fulfill({ status: 404, body: '' })
  })
  await page.goto('/?place=40.748441,-73.985664&q=Empire%20State%20Building')
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Empire State Building', { timeout: 20_000 })
  // Only Place Details supplies a rating, so this proves the proxy, key and field mask all work.
  await expect(page.locator('.rating-line')).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 20_000 }).toBe(true)
  expect(sent.filter((p) => p === '/places/search')).toHaveLength(1)
  expect(sent.filter((p) => p === '/places/photo').length).toBeGreaterThanOrEqual(1)
})
