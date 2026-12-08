import type { Route } from '@playwright/test'
import { expect, test, type Page } from './fixtures'

// Saved places belong to one account: signing out (or switching) never shows the previous
// account's places, even for a moment, and leaves none of them in this browser.

const REF = 'fbumdslhguoytlhlrkyr'
const USER_A = 'aaaaaaaa-1111-4111-8111-111111111111'
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const fav = (id: string, title: string) => ({ id, title, subtitle: 'Test', latitude: 40.75, longitude: -73.98 })
const snap = (title: string) => ({ favorites: [fav(`id-${title}`, title)], recents: [], updatedAt: '2026-12-01T00:00:00.000Z' })

/** The database's version, counted up by every accepted write (the newest-wins trigger). */
let serverVersion = 1
function confirmSnapshot(route: Route) {
  const { updated_at } = route.request().postDataJSON()
  return route.fulfill({ status: 200, json: [{ updated_at, version: ++serverVersion }] })
}
const REC = `kova.sync.v3.user.${USER_A}`
type Rec = { v: 3; rev: number; dirty: boolean; local: { favorites: unknown[]; recents: unknown[]; updatedAt: string }; base: unknown }
/** A change that hasn't reached the server (as after a failed push), written as the app writes one. */
async function setUnsent(page: Page, local: Rec['local']) {
  await page.evaluate(([k, v]) => {
    const rec = JSON.parse(localStorage.getItem(k) ?? 'null') as Rec | null
    localStorage.setItem(k, JSON.stringify({ v: 3, rev: (rec?.rev ?? 0) + 1, dirty: true, base: rec?.base ?? null, local: JSON.parse(v) }))
  }, [REC, JSON.stringify(local)] as const)
}
const record = (page: Page) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? 'null') as Rec | null, REC)

function sessionFor(userId: string, expiresIn = 3600) {
  const exp = Math.floor(Date.now() / 1000) + expiresIn
  return {
    access_token: `${b64({ alg: 'HS256' })}.${b64({ sub: userId, role: 'authenticated', exp })}.sig`,
    refresh_token: 'refresh', token_type: 'bearer', expires_in: expiresIn, expires_at: exp,
    user: { id: userId, aud: 'authenticated', role: 'authenticated', email: 'a@example.com', user_metadata: { full_name: 'Alpha Tester' }, app_metadata: {} },
  }
}

async function signedInAs(page: Page, userId: string, extra: Record<string, unknown> = {}, expiresIn = 3600) {
  const session = sessionFor(userId, expiresIn)
  await page.addInitScript(([key, value, more]) => {
    if (sessionStorage.getItem('seeded')) return // only on the first load
    sessionStorage.setItem('seeded', '1')
    localStorage.setItem(key, value)
    for (const [k, v] of Object.entries(more)) localStorage.setItem(k, JSON.stringify(v))
  }, [`sb-${REF}-auth-token`, JSON.stringify(session), extra] as const)
  await page.route('**/rest/v1/sync_snapshots**', (r) => r.request().method() === 'GET' ? r.fulfill({ json: [] }) : confirmSnapshot(r))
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
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => /^kova\.(sync|snapshot|pending|held)\./.test(k) && k.includes('.user.')))).toEqual([]) // the account's places never reach disk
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

test('places added before the first sync finishes join the account’s server copy instead of replacing it', async ({ page }) => {
  // Somewhere else than the phone's favourite (the import skips a place at the same spot).
  const guest = { favorites: [{ ...fav('id-guest', 'Guest Corner'), latitude: 40.70, longitude: -74.01 }], recents: [], updatedAt: '2026-12-01T00:00:00.000Z' }
  await signedInAs(page, USER_A, { 'kova.snapshot.v2.guest': guest })
  // The server copy (from the iPhone) arrives only when the test lets it.
  let release: () => void = () => {}
  const held = new Promise<void>((done) => { release = done })
  const pushes: { favorites: { title: string }[] }[] = []
  await page.route('**/rest/v1/sync_snapshots**', async (r) => {
    if (r.request().method() === 'GET') {
      await held
      return r.fulfill({ json: { favorites: [fav('id-phone', 'Phone Favourite')], recents: [], updated_at: '2026-12-01T00:00:00.000Z', version: 1 } })
    }
    pushes.push(r.request().postDataJSON())
    return confirmSnapshot(r)
  })
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  await page.getByRole('button', { name: 'Add to my account' }).click()
  await page.waitForTimeout(1500) // past the 800 ms push delay: nothing may be pushed yet
  expect(pushes).toHaveLength(0)
  release()
  await expect(page.getByText('Phone Favourite')).toBeVisible()
  await expect(page.getByText('Guest Corner')).toBeVisible()
  await expect.poll(() => pushes.length).toBeGreaterThan(0)
  const titles = pushes.at(-1)!.favorites.map((f) => f.title)
  expect(titles).toEqual(expect.arrayContaining(['Phone Favourite', 'Guest Corner']))
})

test('signing out sends an unsynced change first, then removes the account’s copy', async ({ page }) => {
  const pending = { favorites: [fav('id-new', 'Unsynced Place')], recents: [], updatedAt: '2026-12-04T00:00:00.000Z' }
  await signedInAs(page, USER_A, { [`kova.snapshot.v2.user.${USER_A}`]: snap('Alpha Secret Place'), [`kova.synced.v2.user.${USER_A}`]: 1 })
  const pushes: { favorites: { title: string }[] }[] = []
  let failPushes = false
  await page.route('**/rest/v1/sync_snapshots**', (r) => {
    if (r.request().method() === 'GET') return r.fulfill({ json: [] })
    if (failPushes) return r.fulfill({ status: 500, json: { message: 'down' } })
    pushes.push(r.request().postDataJSON())
    return confirmSnapshot(r)
  })
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  await expect(page.getByText('Alpha Secret Place')).toBeVisible()
  await expect.poll(() => pushes.length).toBeGreaterThan(0) // the first sync is done
  // A change that hasn't reached the server (as after a failed push).
  failPushes = true
  await setUnsent(page, pending)
  // The push fails: the user is asked, and keeping the account signed in keeps the change.
  const asked = page.waitForEvent('dialog')
  await page.getByRole('button', { name: /^Account:/ }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await (await asked).dismiss()
  await expect(page.getByRole('button', { name: /^Account:/ })).toBeVisible()
  expect((await record(page))?.dirty).toBe(true)
  // The push works now: signing out sends the change, then nothing of the account is left.
  failPushes = false
  await page.getByRole('button', { name: /^Account:/ }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  expect(pushes.at(-1)!.favorites.map((f) => f.title)).toEqual(['Unsynced Place'])
  const left = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('.user.')))
  expect(left).toEqual([])
})

test('a write the server skipped (another device wrote first) is not taken as synced: the change is rebased and sent again', async ({ page }) => {
  const base = snap('Alpha Secret Place')
  const pending = { favorites: [...base.favorites, fav('id-new', 'Unsynced Place')], recents: [], updatedAt: '2026-12-04T00:00:00.000Z' }
  await signedInAs(page, USER_A, {
    [`kova.snapshot.v2.user.${USER_A}`]: base, [`kova.synced.v2.user.${USER_A}`]: 1,
    [`kova.pending.v2.user.${USER_A}`]: pending, [`kova.pending-base.v2.user.${USER_A}`]: { pendingAt: pending.updatedAt, base },
  })
  const phone = { favorites: [...base.favorites, fav('id-phone', 'Phone Place')], recents: [], updated_at: '2026-12-05T00:00:00.000Z', version: 2 }
  let phoneWrote = false
  const writes: { url: string; body: { favorites: { title: string }[] } }[] = []
  await page.route('**/rest/v1/sync_snapshots**', (r) => {
    if (r.request().method() === 'GET') return r.fulfill({ json: phoneWrote ? phone : { favorites: base.favorites, recents: [], updated_at: base.updatedAt, version: 1 } })
    writes.push({ url: r.request().url(), body: r.request().postDataJSON() })
    if (writes.length === 1) {
      phoneWrote = true // the phone's newer copy landed first: the conditional update matches no row
      return r.fulfill({ status: 200, json: [] })
    }
    return confirmSnapshot(r)
  })
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  await expect.poll(() => writes.length, { timeout: 15_000 }).toBeGreaterThan(1)
  expect(decodeURIComponent(writes[0].url)).toContain('version=eq.1')
  expect(decodeURIComponent(writes[1].url)).toContain('version=eq.2')
  expect(writes[1].body.favorites.map((f) => f.title).sort()).toEqual(['Alpha Secret Place', 'Phone Place', 'Unsynced Place'])
  await expect(page.getByText('Phone Place')).toBeVisible()
  await expect.poll(async () => (await record(page))?.dirty).toBe(false)
})

/** A sync_snapshots row on a fake server that behaves like PostgREST with the newest-wins trigger:
 *  conditional updates match only the stored version, a first write only creates the row. A write
 *  can be held (`hold()`) until the test releases it, as a slow network would. */
function fakeSnapshotServer(initial: { favorites: unknown[]; recents: unknown[]; updated_at: string } | null) {
  const state = { row: initial ? { ...initial, version: 1 } : null, writes: 0 }
  let gate: Promise<void> | null = null
  let held = false
  const handle = async (r: Route) => {
    const req = r.request()
    if (req.method() === 'GET') return r.fulfill({ json: state.row ?? [] })
    state.writes++
    if (gate) {
      held = true
      await gate
    }
    const body = req.postDataJSON() as { favorites: unknown[]; recents: unknown[]; updated_at: string }
    const expected = /version=eq\.(\d+)/.exec(req.url())?.[1]
    const matches = expected === undefined ? state.row === null : !!state.row && Number(expected) === state.row.version
    if (!matches) return r.fulfill({ status: 200, json: [] })
    state.row = { favorites: body.favorites, recents: body.recents, updated_at: body.updated_at, version: (state.row?.version ?? 0) + 1 }
    return r.fulfill({ status: 200, json: [{ updated_at: body.updated_at, version: state.row.version }] })
  }
  let release = () => {}
  return {
    state, handle,
    hold() { held = false; gate = new Promise<void>((done) => { release = () => { gate = null; done() } }) },
    release: () => release(),
    isHolding: () => held,
  }
}
const ids = (server: ReturnType<typeof fakeSnapshotServer>) => (server.state.row?.favorites as { id: string }[]).map((f) => f.id).join()

test('two tabs of one account: edits made at once in both tabs all stick, neither brings the other’s back', async ({ page, context }) => {
  const server = fakeSnapshotServer({ favorites: [fav('p1', 'Place One'), fav('p2', 'Place Two'), fav('p3', 'Place Three')], recents: [], updated_at: '2026-12-01T00:00:00.000Z' })
  const open = async (tab: Page) => {
    await signedInAs(tab, USER_A, { [`kova.synced.v2.user.${USER_A}`]: 1 })
    await tab.route('**/rest/v1/sync_snapshots**', server.handle)
    await tab.goto('/')
    await tab.getByRole('button', { name: /^Saved/ }).click()
    await expect(tab.getByText('Place Two')).toBeVisible()
  }
  await open(page)
  const tabB = await context.newPage()
  await open(tabB)
  // Tab A removes one place; its push is still in flight when tab B, which hasn't heard of it yet,
  // removes another straight away.
  server.hold()
  await page.getByRole('button', { name: 'Remove Place One' }).click()
  await expect.poll(server.isHolding).toBe(true)
  await tabB.getByRole('button', { name: 'Remove Place Two' }).click()
  server.release()
  await expect.poll(() => ids(server), { timeout: 15_000 }).toBe('p3')
  for (const tab of [page, tabB]) {
    await expect(tab.getByText('Place One')).toHaveCount(0)
    await expect(tab.getByText('Place Two')).toHaveCount(0)
    await expect(tab.getByText('Place Three')).toBeVisible()
  }
  await expect.poll(async () => (await record(page))?.dirty).toBe(false)
  await tabB.close()
})

test('a place saved and then removed while the save is still being sent ends up removed', async ({ page }) => {
  // Two places at different spots (Save/Saved matches a place by where it is).
  const server = fakeSnapshotServer({ favorites: [fav('p1', 'Place One'), { ...fav('p2', 'Place Two'), latitude: 40.70, longitude: -74.01 }], recents: [], updated_at: '2026-12-01T00:00:00.000Z' })
  await signedInAs(page, USER_A, { [`kova.synced.v2.user.${USER_A}`]: 1 })
  await page.route('**/rest/v1/sync_snapshots**', server.handle)
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  await page.getByRole('button', { name: 'Place One Test', exact: true }).click()
  const toggle = page.locator('.round-actions button').nth(1) // Save / Saved
  // Unsave it and let that land, so the next step is a fresh save.
  await expect(toggle).toHaveText(/Saved$/)
  await toggle.click()
  await expect.poll(() => ids(server)).toBe('p2')
  // Save it again; while that push is in flight, unsave it.
  const before = server.state.row!.version
  server.hold()
  await toggle.click()
  await expect.poll(server.isHolding).toBe(true)
  await expect(toggle).toHaveText(/Saved$/)
  await toggle.click()
  await expect(toggle).toHaveText(/Save$/)
  server.release()
  // The save landed first (one version); the removal made during it was still unsent, and went
  // next (a second version), so the server ends without the place.
  await expect.poll(() => server.state.row!.version, { timeout: 15_000 }).toBe(before + 2)
  expect(ids(server)).toBe('p2')
  await expect.poll(async () => (await record(page))?.dirty).toBe(false)
  expect((await record(page))?.local.favorites).toHaveLength(1)
})

test('a push that is answered after sign-out never brings the account’s copy back', async ({ page }) => {
  const server = fakeSnapshotServer({ favorites: [fav('p1', 'Place One'), { ...fav('p2', 'Place Two'), latitude: 40.70, longitude: -74.01 }], recents: [], updated_at: '2026-12-01T00:00:00.000Z' })
  await signedInAs(page, USER_A, { [`kova.synced.v2.user.${USER_A}`]: 1 })
  await page.route('**/rest/v1/sync_snapshots**', server.handle)
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  await expect(page.getByText('Place Two')).toBeVisible()
  // A removal whose push is still waiting for the server when the user signs out.
  server.hold()
  await page.getByRole('button', { name: 'Remove Place One' }).click()
  await expect.poll(server.isHolding).toBe(true)
  page.once('dialog', (d) => void d.accept()) // "haven't synced yet. Sign out anyway?"
  await page.getByRole('button', { name: /^Account:/ }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible({ timeout: 15_000 })
  // Now the push is answered (it landed): nothing of the account may reappear.
  server.release()
  await expect.poll(() => ids(server)).toBe('p2')
  await page.waitForTimeout(500)
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => /^kova\.(sync|snapshot|pending|held)\./.test(k) && k.includes('.user.')))).toEqual([]) // the account's places never reach disk
  await expect(page.getByText('Place Two')).toHaveCount(0)
})

test('a session refused as revoked when the page opens leaves nothing of that account behind', async ({ page }) => {
  // The stored access token has already expired, so the page's first act is a refresh, which the
  // server refuses: the session was signed out everywhere while this browser was closed.
  await signedInAs(page, USER_A, {
    [`kova.snapshot.v2.user.${USER_A}`]: snap('Alpha Secret Place'),
    [`kova.pending.v2.user.${USER_A}`]: { ...snap('Unsent Place'), updatedAt: '2026-12-04T00:00:00.000Z' },
  }, -60)
  await page.route('**/auth/v1/token**', (r) => r.fulfill({ status: 400, json: { error: 'invalid_grant', error_description: 'Invalid Refresh Token: Refresh Token Not Found' } }))
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('.user.')))).toEqual([])
})

test('a sign-out the user didn’t ask for (expired session) keeps the unsent change and offers it at the next sign-in', async ({ page }) => {
  await page.clock.install()
  const pending = { favorites: [...snap('Alpha Secret Place').favorites, fav('id-new', 'Unsent Place')], recents: [], updatedAt: '2026-12-04T00:00:00.000Z' }
  await signedInAs(page, USER_A, { [`kova.snapshot.v2.user.${USER_A}`]: snap('Alpha Secret Place'), [`kova.synced.v2.user.${USER_A}`]: 1 }, 150)
  let down = false
  const pushes: { favorites: { title: string }[] }[] = []
  await page.route('**/rest/v1/sync_snapshots**', (r) => {
    if (r.request().method() === 'GET') return down ? r.fulfill({ status: 500, json: { message: 'down' } }) : r.fulfill({ json: { favorites: snap('Alpha Secret Place').favorites, recents: [], updated_at: '2026-12-01T00:00:00.000Z', version: 1 } })
    pushes.push(r.request().postDataJSON())
    return confirmSnapshot(r)
  })
  // The session timed out: refreshing fails for good.
  await page.route('**/auth/v1/token**', (r) => r.fulfill({ status: 400, json: { error_code: 'session_expired', msg: 'Session expired' } }))
  await page.goto('/')
  await expect(page.getByRole('button', { name: /^Account:/ })).toBeVisible()
  // Synced once (so the edit has a known base), then the server goes down and an edit stays unsent.
  await expect.poll(async () => (await record(page))?.base).not.toBeNull()
  down = true
  await setUnsent(page, pending)
  // Past the access token's expiry: the next refresh fails and the session is gone.
  for (let i = 0; i < 8; i++) await page.clock.runFor(30_000)
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible({ timeout: 15_000 })
  // Nothing of the account is shown or left in its normal places; only the unsent edit is held.
  const keys = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('.user.')))
  expect(keys).toEqual([`kova.held.v3.user.${USER_A}`])
  const held = await page.evaluate((k) => localStorage.getItem(k) ?? '', `kova.held.v3.user.${USER_A}`)
  expect(held).toContain('Unsent Place')
  expect(held).not.toContain('Alpha Secret Place') // a place the edit didn't touch is not kept
  // Signing in again as the same account offers it; accepting sends it.
  down = false
  await page.evaluate(([k, v]) => localStorage.setItem(k, v), [`sb-${REF}-auth-token`, JSON.stringify(sessionFor(USER_A))] as const)
  page.once('dialog', (d) => void d.accept())
  await page.reload()
  await expect.poll(() => pushes.length, { timeout: 15_000 }).toBeGreaterThan(0)
  expect(pushes.at(-1)!.favorites.map((f) => f.title)).toContain('Unsent Place')
  expect(pushes.at(-1)!.favorites.map((f) => f.title)).toContain('Alpha Secret Place')
  expect(await page.evaluate((k) => localStorage.getItem(k), `kova.held.v3.user.${USER_A}`)).toBeNull()
})

test('a session revoked by “sign out everywhere” keeps nothing of the account, not even unsent edits', async ({ page }) => {
  await page.clock.install()
  await signedInAs(page, USER_A, { [`kova.snapshot.v2.user.${USER_A}`]: snap('Alpha Secret Place'), [`kova.synced.v2.user.${USER_A}`]: 1 }, 150)
  await page.route('**/rest/v1/sync_snapshots**', (r) => r.fulfill({ status: 500, json: { message: 'down' } }))
  await page.route('**/auth/v1/token**', (r) => r.fulfill({ status: 400, json: { error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token: Refresh Token Not Found' } }))
  await page.goto('/')
  await expect(page.getByRole('button', { name: /^Account:/ })).toBeVisible()
  await setUnsent(page, { favorites: [fav('id-new', 'Unsent Place')], recents: [], updatedAt: '2026-12-04T00:00:00.000Z' })
  for (let i = 0; i < 8; i++) await page.clock.runFor(30_000)
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible({ timeout: 15_000 })
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => /^kova\.(sync|snapshot|pending|held)\./.test(k) && k.includes('.user.')))).toEqual([]) // the account's places never reach disk
})

test('a signed-in user’s photo requests carry the day’s photo ticket', async ({ page }) => {
  await signedInAs(page, USER_A)
  const ticketAuth: string[] = []
  page.on('request', (r) => { if (r.url().includes('/functions/v1/google/photo-ticket')) ticketAuth.push(r.headers()['authorization'] ?? '') })
  await page.goto('/')
  await expect.poll(() => ticketAuth.length).toBeGreaterThan(0)
  expect(ticketAuth[0]).toMatch(/^Bearer \S+\.\S+\.\S+$/)
  const photos: string[] = []
  page.on('request', (r) => { if (r.url().includes('/functions/v1/google/places/photo')) photos.push(r.url()) })
  await page.getByRole('button', { name: 'Coffee' }).click()
  await expect.poll(() => photos.length, { timeout: 30_000 }).toBeGreaterThan(0)
  for (const u of photos) expect(new URL(u).searchParams.get('t')).toMatch(/^\d{10}\.[0-9a-f]{64}\.[0-9a-f]{32}$/)
})

test('a tab shown again after its photo ticket ran out gets a new one at once, not at its next timer', async ({ page }) => {
  await signedInAs(page, USER_A)
  const asks: number[] = []
  // A ticket whose window ends in one second; the page's own renewal timer is at least 30 s away.
  await page.route('**/functions/v1/google/photo-ticket', (r) => {
    if (r.request().method() !== 'POST') return r.fallback() // CORS preflight: the shared mock
    asks.push(Date.now())
    // Only the first ticket runs out at once; the renewed one is good for an hour.
    const secondsLeft = asks.length === 1 ? 1 : 3_600
    return r.fulfill({ json: { ticket: `2026120508.${'a'.repeat(64)}.${'b'.repeat(32)}`, window: '2026120508', secondsLeft }, headers: { 'Access-Control-Allow-Origin': '*' } })
  })
  await page.goto('/')
  await expect.poll(() => asks.length).toBe(1)
  await page.waitForTimeout(1500)
  expect(asks).toHaveLength(1) // no request while the tab stays hidden from view (no event)
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect.poll(() => asks.length, { timeout: 5_000 }).toBe(2)
  // Shown again while the ticket is still good: nothing is asked.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.waitForTimeout(500)
  expect(asks).toHaveLength(2)
})

test('signing out while Auth is down still ends the session here and removes the account’s copy', async ({ page }) => {
  await signedInAs(page, USER_A, { [`kova.snapshot.v2.user.${USER_A}`]: snap('Alpha Secret Place') })
  await page.route('**/auth/v1/logout**', (r) => r.fulfill({ status: 503, json: { message: 'unavailable' } }))
  await page.goto('/')
  await page.getByRole('button', { name: /^Account:/ }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  const left = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('.user.') || k.includes('auth-token')))
  expect(left).toEqual([])
})

test('if the first merged push fails, sign-out sends the whole merged copy, never the partial one', async ({ page }) => {
  const guest = { favorites: [{ ...fav('id-guest', 'Guest Corner'), latitude: 40.70, longitude: -74.01 }], recents: [], updatedAt: '2026-12-01T00:00:00.000Z' }
  // Never synced on this browser, with a change made before the first sync (as after an import).
  await signedInAs(page, USER_A, {
    [`kova.snapshot.v2.user.${USER_A}`]: { ...guest, updatedAt: '2026-12-05T00:00:00.000Z' },
    [`kova.pending.v2.user.${USER_A}`]: { ...guest, updatedAt: '2026-12-05T00:00:00.000Z' },
  })
  let failPushes = true
  const pushes: { favorites: { title: string }[] }[] = []
  await page.route('**/rest/v1/sync_snapshots**', (r) => {
    if (r.request().method() === 'GET') return r.fulfill({ json: { favorites: [fav('id-phone', 'Phone Favourite')], recents: [], updated_at: '2026-12-01T00:00:00.000Z', version: 1 } })
    if (failPushes) return r.fulfill({ status: 500, json: { message: 'down' } })
    pushes.push(r.request().postDataJSON())
    return confirmSnapshot(r)
  })
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  await expect(page.getByText('Phone Favourite')).toBeVisible()
  failPushes = false
  await page.getByRole('button', { name: /^Account:/ }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  expect(pushes.at(-1)!.favorites.map((f) => f.title)).toEqual(expect.arrayContaining(['Phone Favourite', 'Guest Corner']))
})

test('a change made just before the first sync never goes out afterwards as a partial copy', async ({ page }) => {
  const guest = { favorites: [{ ...fav('id-guest', 'Guest Corner'), latitude: 40.70, longitude: -74.01 }], recents: [], updatedAt: '2026-12-01T00:00:00.000Z' }
  await signedInAs(page, USER_A, { 'kova.snapshot.v2.guest': guest })
  let release: () => void = () => {}
  const held = new Promise<void>((done) => { release = done })
  const pushes: { favorites: { title: string }[] }[] = []
  await page.route('**/rest/v1/sync_snapshots**', async (r) => {
    if (r.request().method() === 'GET') {
      await held
      return r.fulfill({ json: { favorites: [fav('id-phone', 'Phone Favourite')], recents: [], updated_at: '2026-12-01T00:00:00.000Z', version: 1 } })
    }
    pushes.push(r.request().postDataJSON())
    return confirmSnapshot(r)
  })
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  // The change's push timer (800 ms) fires only after the first sync has finished.
  await page.getByRole('button', { name: 'Add to my account' }).click()
  release()
  await expect(page.getByText('Phone Favourite')).toBeVisible()
  await page.waitForTimeout(1500)
  expect(pushes.length).toBeGreaterThan(0)
  for (const p of pushes) expect(p.favorites.map((f) => f.title)).toContain('Phone Favourite')
})

test('signing out closes a saved place and Back doesn’t bring it (or its label) back', async ({ page }) => {
  await signedInAs(page, USER_A, { [`kova.snapshot.v2.user.${USER_A}`]: snap('Alpha Secret Place'), [`kova.synced.v2.user.${USER_A}`]: 1 })
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  await page.getByRole('button', { name: 'Alpha Secret Place Test', exact: true }).click()
  await expect.poll(() => page.evaluate(() => history.state?.kovaView)).toEqual(expect.any(String))
  expect(page.url()).not.toContain('Alpha')
  await expect(page.getByRole('heading', { name: 'Alpha Secret Place' }).first()).toBeVisible()
  await page.getByRole('button', { name: /^Account:/ }).click()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  expect(page.url()).not.toContain('Alpha')
  await expect(page.getByText('Alpha Secret Place')).toHaveCount(0)
  await page.goBack()
  await page.waitForTimeout(500)
  expect(page.url()).not.toContain('Alpha')
  await expect(page.getByText('Alpha Secret Place')).toHaveCount(0)
  // A reload of an entry made for the account, after sign-out, shows nothing of it either.
  await page.evaluate(() => history.pushState({ owner: 'aaaaaaaa-1111-4111-8111-111111111111' }, '', '/?place=40.750000,-73.980000&q=Alpha%20Secret%20Place'))
  await page.reload()
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
  await page.waitForTimeout(500)
  expect(page.url()).not.toContain('Alpha')
  await expect(page.getByText('Alpha Secret Place')).toHaveCount(0)
})

test('a signed-in view supports Back but is discarded on reload', async ({ page }) => {
  await signedInAs(page, USER_A, { [`kova.snapshot.v2.user.${USER_A}`]: snap('Alpha Secret Place'), [`kova.synced.v2.user.${USER_A}`]: 1 })
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  await page.getByRole('button', { name: 'Alpha Secret Place Test', exact: true }).click()
  await expect.poll(() => page.evaluate(() => history.state?.kovaView)).toEqual(expect.any(String))
  expect(page.url()).not.toContain('Alpha')
  await page.getByRole('button', { name: 'Close', exact: true }).first().click()
  await page.goBack()
  await expect(page.getByRole('heading', { name: 'Alpha Secret Place' }).first()).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: /^Account:/ })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Alpha Secret Place' })).toHaveCount(0)
  expect(page.url()).not.toContain('Alpha')
})

test('signing out while sync is paused asks before dropping changes that couldn’t be sent', async ({ page }) => {
  await page.route('**/rest/v1/app_config*', (r) => r.fulfill({ json: [{ key: 'features', value: { sync: false } }] }))
  await signedInAs(page, USER_A, { [`kova.snapshot.v2.user.${USER_A}`]: snap('Alpha Secret Place') })
  await page.goto('/')
  await expect(page.getByRole('button', { name: /^Account:/ })).toBeVisible()
  await setUnsent(page, { favorites: [fav('id-new', 'Paused Change')], recents: [], updatedAt: '2026-12-04T00:00:00.000Z' })
  let asked = 0
  page.once('dialog', (d) => { asked++; void d.dismiss() })
  await page.getByRole('button', { name: /^Account:/ }).click()
  await expect(page.getByText('Sync is paused right now')).toBeVisible()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect.poll(() => asked).toBe(1)
  await expect(page.getByRole('button', { name: /^Account:/ })).toBeVisible()
  expect((await record(page))?.dirty).toBe(true)
})

test('without Web Locks, imported signed-out places leave this browser only once the server holds them', async ({ page }) => {
  // A browser without Web Locks: the account's copy lives only in this tab's memory.
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'locks', { get: () => undefined, configurable: true }))
  const guest = { favorites: [{ ...fav('id-guest', 'Guest Corner'), latitude: 40.70, longitude: -74.01 }], recents: [], updatedAt: '2026-11-01T00:00:00.000Z' }
  await signedInAs(page, USER_A, { 'kova.snapshot.v2.guest': guest })
  const server = fakeSnapshotServer({ favorites: [fav('id-phone', 'Phone Favourite')], recents: [], updated_at: '2026-12-01T00:00:00.000Z' })
  let down = true
  await page.route('**/rest/v1/sync_snapshots**', (r) => (r.request().method() !== 'GET' && down ? r.fulfill({ status: 500, json: { message: 'down' } }) : server.handle(r)))
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  await expect(page.getByText('Phone Favourite')).toBeVisible()
  const guestKept = () => page.evaluate(() => localStorage.getItem('kova.snapshot.v2.guest') !== null)
  // The push fails: the places show in this tab, but the signed-out copy stays.
  await page.getByRole('button', { name: 'Add to my account' }).click()
  await expect(page.getByText('Guest Corner')).toBeVisible()
  await expect(page.getByText(/keeps its signed-out copy/)).toBeVisible()
  expect(await guestKept()).toBe(true)
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => /^kova\.(sync|snapshot|pending|held)\./.test(k) && k.includes('.user.')))).toEqual([]) // the account's places never reach disk
  // Once a sync lands them on the server, the signed-out copy goes.
  down = false
  await page.getByRole('button', { name: 'Add to my account' }).click()
  await expect.poll(guestKept).toBe(false)
  expect(ids(server)).toBe('id-phone,id-guest')
})

test('importing adds exactly the places offered; one saved in another tab since then is offered again', async ({ page }) => {
  const g1 = { ...fav('id-g1', 'Offered Corner'), latitude: 40.70, longitude: -74.01 }
  const g2 = { ...fav('id-g2', 'Later Corner'), latitude: 40.71, longitude: -74.02 }
  await signedInAs(page, USER_A, { 'kova.snapshot.v2.guest': { favorites: [g1], recents: [], updatedAt: '2026-11-01T00:00:00.000Z' } })
  const server = fakeSnapshotServer({ favorites: [fav('id-phone', 'Phone Favourite')], recents: [], updated_at: '2026-12-01T00:00:00.000Z' })
  await page.route('**/rest/v1/sync_snapshots**', server.handle)
  await page.goto('/')
  await page.getByRole('button', { name: /^Saved/ }).click()
  await expect(page.getByText('One place was saved on this device while signed out')).toBeVisible()
  // Another (signed-out) tab saves a second place after the offer was shown.
  await page.evaluate((places) => localStorage.setItem('kova.snapshot.v2.guest', JSON.stringify({ favorites: places, recents: [], updatedAt: '2026-11-02T00:00:00.000Z' })), [g1, g2])
  await page.getByRole('button', { name: 'Add to my account' }).click()
  await expect.poll(() => ids(server), { timeout: 10_000 }).toBe('id-phone,id-g1')
  await expect(page.getByText('Later Corner')).toHaveCount(0)
  // The later place stays in the signed-out copy and is offered on its own.
  await expect(page.getByText('One place was saved on this device while signed out')).toBeVisible()
  const left = await page.evaluate(() => JSON.parse(localStorage.getItem('kova.snapshot.v2.guest') ?? 'null')?.favorites.map((f: { id: string }) => f.id))
  expect(left).toEqual(['id-g2'])
})
