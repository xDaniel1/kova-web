import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { REFRESH_INTERVAL_MS, createRefresher } from './remoteRefresh'

function harness(visible = true) {
  const state = { visible, now: 1_000_000, checkIns: 0, loads: 0 }
  const refresh = createRefresher({
    checkIn: () => void state.checkIns++,
    load: async () => void state.loads++,
    visible: () => state.visible,
    now: () => state.now,
  })
  return { state, refresh }
}

describe('remote refresh schedule', () => {
  it('checks in on every visible refresh, even inside the 30-second reload limit', async () => {
    const { state, refresh } = harness()
    await refresh(true) // the app opens
    state.now += 5_000
    await refresh() // the tab comes back 5 seconds later
    expect(state.checkIns).toBe(2) // reportClient itself keeps it to once per UTC hour
    expect(state.loads).toBe(1)
    state.now += REFRESH_INTERVAL_MS
    await refresh()
    expect(state.checkIns).toBe(3)
    expect(state.loads).toBe(2)
  })

  it('does not check in while the page is hidden, but still loads config', async () => {
    const { state, refresh } = harness(false)
    await refresh(true) // opened in a background tab or prerendered
    expect(state.checkIns).toBe(0)
    expect(state.loads).toBe(1)
    state.visible = true
    state.now += 1_000
    await refresh() // shown: visibilitychange
    expect(state.checkIns).toBe(1)
  })

  it('force reloads inside the limit (sign-in or sign-out)', async () => {
    const { state, refresh } = harness()
    await refresh(true)
    await refresh(true)
    expect(state.loads).toBe(2)
  })

  it('is what useRemoteControls checks in with', () => {
    const src = readFileSync(new URL('./useRemoteControls.ts', import.meta.url), 'utf8')
    expect(src).toMatch(/createRefresher\(\{[\s\S]*checkIn: \(\) => void reportClient\(\)/)
    expect(src).toMatch(/visible: \(\) => typeof document === 'undefined' \|\| document\.visibilityState === 'visible'/)
    expect(src).toMatch(/addEventListener\('visibilitychange'/)
  })
})
