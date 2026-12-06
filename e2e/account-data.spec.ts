import { expect, test, type Page } from './fixtures'

// Saved places belong to one account: signing out (or switching) never shows the previous
// account's places, even for a moment, and leaves none of them in this browser.

const REF = 'fbumdslhguoytlhlrkyr'
const USER_A = 'aaaaaaaa-1111-4111-8111-111111111111'
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const fav = (id: string, title: string) => ({ id, title, subtitle: 'Test', latitude: 40.75, longitude: -73.98 })
const snap = (title: string) => ({ favorites: [fav(`id-${title}`, title)], recents: [], updatedAt: '2026-12-01T00:00:00.000Z' })

async function signedInAs(page: Page, userId: string, extra: Record<string, unknown> = {}) {
  const exp = Math.floor(Date.now() / 1000) + 3600
  const session = {
    access_token: `${b64({ alg: 'HS256' })}.${b64({ sub: userId, role: 'authenticated', exp })}.sig`,
    refresh_token: 'refresh', token_type: 'bearer', expires_in: 3600, expires_at: exp,
    user: { id: userId, aud: 'authenticated', role: 'authenticated', email: 'a@example.com', user_metadata: { full_name: 'Alpha Tester' }, app_metadata: {} },
  }
  await page.addInitScript(([key, value, more]) => {
    if (sessionStorage.getItem('seeded')) return // only on the first load
    sessionStorage.setItem('seeded', '1')
    localStorage.setItem(key, value)
    for (const [k, v] of Object.entries(more)) localStorage.setItem(k, JSON.stringify(v))
  }, [`sb-${REF}-auth-token`, JSON.stringify(session), extra] as const)
  await page.route('**/rest/v1/sync_snapshots**', (r) => r.request().method() === 'GET' ? r.fulfill({ json: [] }) : r.fulfill({ status: 201, json: [] }))
  await page.route('**/rest/v1/traffic_reports**', (r) => r.fulfill({ json: [] }))
  await page.route('**/auth/v1/logout**', (r) => r.fulfill({ status: 204, body: '' }))
}

test('signing out with Saved open never shows the account’s places again and leaves none behind', async ({ page }) => {
  await signedInAs(page, USER_A, {
    [`kova.snapshot.v2.user.${USER_A}`]: snap('Alpha Secret Place'),
    'kova.snapshot.v2.guest': snap('Guest Corner'),
  })
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  await expect(page.getByText('Alpha Secret Place')).toBeVisible()
  // The guest's place is offered for import, not mixed in.
  await expect(page.getByText('Guest Corner')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add to my account' })).toBeVisible()

  // Record any moment where the page already shows the signed-out state ("Sign in") while the
  // account's place is still on screen.
  await page.evaluate(() => {
    const w = window as unknown as { leaked: boolean }
    w.leaked = false
    new MutationObserver(() => { if (document.querySelector('button.signin') && document.body.innerText.includes('Alpha Secret Place')) w.leaked = true })
      .observe(document.body, { subtree: true, childList: true, characterData: true })
  })
  await page.getByRole('button', { name: /^Account:/ }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await expect(page.getByText('Guest Corner')).toBeVisible() // the signed-out copy
  await expect(page.getByText('Alpha Secret Place')).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { leaked: boolean }).leaked)).toBe(false)
  expect(await page.evaluate((k) => localStorage.getItem(k), `kova.snapshot.v2.user.${USER_A}`)).toBeNull()
})

test('the old shared key is never shown when nobody is signed in', async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('seeded')) return
    sessionStorage.setItem('seeded', '1')
    localStorage.setItem('kova.snapshot.v1', JSON.stringify({ favorites: [{ id: 'old', title: 'Someone Else’s Home', subtitle: '', latitude: 40.7, longitude: -74 }], recents: [], updatedAt: '2026-11-01T00:00:00.000Z' }))
  })
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  await expect(page.getByText('Someone Else’s Home')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Remove them from this browser' })).toBeVisible()
  await page.getByRole('button', { name: 'Remove them from this browser' }).click()
  expect(await page.evaluate(() => [localStorage.getItem('kova.snapshot.v1'), localStorage.getItem('kova.snapshot.v1.unowned')])).toEqual([null, null])
})
