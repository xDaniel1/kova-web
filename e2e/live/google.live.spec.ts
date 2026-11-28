import { expect, test } from '@playwright/test'

// The one test that calls the real Google proxy (billed): after each deploy of main, against the
// live site, Chrome only (deploy.yml → npm run e2e:live). Budget per run: one free id-only Text
// Search, one Place Details and one Place Photo. Every other Google request is refused here.
test('a place opens with live Google details and one photo', async ({ page }) => {
  const google: string[] = []
  let heroSent = false
  await page.route('**/functions/v1/google/**', (route) => {
    const url = new URL(route.request().url())
    const path = url.pathname.replace(/^.*\/functions\/v1\/google/, '')
    // The hero (800 px on desktop Chrome) is the one photo let through; grid tiles get a 404.
    const heroPhoto = path === '/places/photo' && url.searchParams.get('maxWidth') === '800' && !heroSent
    if (heroPhoto) heroSent = true
    const allowed = path === '/places/search' || heroPhoto
    if (route.request().method() !== 'OPTIONS') google.push(path)
    return allowed ? route.continue() : route.fulfill({ status: 404, body: '' })
  })
  await page.goto('/?place=40.748441,-73.985664&q=Empire%20State%20Building')
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Empire State Building', { timeout: 20_000 })
  // Only Place Details supplies a rating, so this proves the proxy, key and field mask all work.
  await expect(page.locator('.rating-line')).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => page.locator('.hero img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { timeout: 20_000 }).toBe(true)
  expect(google.filter((p) => p === '/places/search')).toHaveLength(1)
})
