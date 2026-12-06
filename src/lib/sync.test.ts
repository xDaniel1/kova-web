import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LEGACY_KEY, QUARANTINE_KEY, claimLegacy, clearImportable, clearPending, commitTo, discardQuarantine, forgetUser, importable, loadLocal, loadPending,
  localKey, mergeImport, pushRemote, quarantined, rebasePending, reconcile, saveLocal, savePending, SyncConflict, loadPendingBase, holdPending, heldPending, clearHeld, markUserSignOut, userSignedOut,
  verifyQuarantine, visibleSnapshot, type Snapshot,
} from './sync'
import { supabase, tidiedAuthURL } from './supabase'

const empty = (updatedAt: string): Snapshot => ({ favorites: [], recents: [], updatedAt })
const fav = (id: string, latitude = 40, longitude = -73) => ({ id, title: id, subtitle: '', latitude, longitude })
const recent = (id: string, date: string, latitude = 41) => ({ id, title: id, subtitle: '', latitude, longitude: -74, date })
const withFav = (id: string, updatedAt = '2026-11-01T00:00:00Z', lat = 40): Snapshot => ({ favorites: [fav(id, lat)], recents: [], updatedAt })

let storage: Map<string, string>
beforeEach(() => {
  storage = new Map()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  })
})

describe('reconcile', () => {
  it('keeps local when there is no remote row', () => {
    const local = empty('2026-11-01T00:00:00Z')
    expect(reconcile(local, null)).toBe(local)
  })
  it('prefers the newer snapshot', () => {
    const older = empty('2026-11-01T00:00:00Z')
    const newer = empty('2026-11-02T00:00:00Z')
    expect(reconcile(older, newer)).toBe(newer)
    expect(reconcile(newer, older)).toBe(newer)
  })
})

describe('local copies are per account', () => {
  it('each account and the signed-out copy have their own key', () => {
    saveLocal('user-a', withFav('a'))
    saveLocal('user-b', withFav('b'))
    saveLocal(null, withFav('guest'))
    expect(loadLocal('user-a').favorites.map((f) => f.id)).toEqual(['a'])
    expect(loadLocal('user-b').favorites.map((f) => f.id)).toEqual(['b'])
    expect(loadLocal(null).favorites.map((f) => f.id)).toEqual(['guest'])
    expect(localKey('user-a')).not.toBe(localKey(null))
  })
  it('a missing or malformed copy reads as empty', () => {
    storage.set(localKey('user-a'), '{"favorites": "nope"}')
    expect(loadLocal('user-a').favorites).toEqual([])
    expect(loadLocal('user-c').favorites).toEqual([])
  })
  it('signing out forgets that account’s copy and its pending change', () => {
    saveLocal('user-a', withFav('a'))
    savePending('user-a', withFav('a'))
    forgetUser('user-a')
    expect(loadLocal('user-a').favorites).toEqual([])
    expect(loadPending('user-a')).toBeNull()
  })
})

describe('pending writes', () => {
  it('a pending change is cleared only by the push that carried it', () => {
    const first = withFav('a', '2026-11-01T00:00:00Z')
    const second = withFav('a', '2026-11-02T00:00:00Z')
    savePending('user-a', first)
    savePending('user-a', second) // a newer edit replaced it before the first push finished
    clearPending('user-a', first)
    expect(loadPending('user-a')?.updatedAt).toBe(second.updatedAt)
    clearPending('user-a', second)
    expect(loadPending('user-a')).toBeNull()
  })
  it('pending changes are per account', () => {
    savePending('user-a', withFav('a'))
    expect(loadPending('user-b')).toBeNull()
  })
})

describe('the old shared key', () => {
  it('signed in when first seen: still quarantined, never given to that account (it may be another account’s places)', () => {
    storage.set(LEGACY_KEY, JSON.stringify(withFav('old')))
    claimLegacy()
    expect(storage.has(LEGACY_KEY)).toBe(false)
    expect(loadLocal('user-a').favorites).toEqual([])
    expect(loadLocal(null).favorites).toEqual([])
    expect(quarantined()?.favorites.map((f) => f.id)).toEqual(['old'])
  })
  it('signed out when first seen: quarantined, never shown, imported or offered except for removal', () => {
    storage.set(LEGACY_KEY, JSON.stringify(withFav('old')))
    claimLegacy()
    expect(storage.has(LEGACY_KEY)).toBe(false)
    expect(loadLocal(null).favorites).toEqual([])
    expect(loadLocal('user-a').favorites).toEqual([])
    expect(importable()).toBeNull() // not part of the guest import
    expect(quarantined()?.favorites.map((f) => f.id)).toEqual(['old'])
    discardQuarantine()
    expect(quarantined()).toBeNull()
  })
  it('an account’s own copy is left alone; the old key is quarantined', () => {
    saveLocal('user-a', withFav('mine'))
    storage.set(LEGACY_KEY, JSON.stringify(withFav('old')))
    claimLegacy()
    expect(loadLocal('user-a').favorites.map((f) => f.id)).toEqual(['mine'])
    expect(quarantined()).not.toBeNull()
  })
  it('the quarantine is dropped once an account’s server copy already holds all of it', () => {
    storage.set(QUARANTINE_KEY, JSON.stringify({ favorites: [fav('f1')], recents: [recent('r1', '2026-11-01T00:00:00Z')], updatedAt: '2026-11-01T00:00:00Z' }))
    expect(verifyQuarantine({ favorites: [fav('f1')], recents: [], updatedAt: '2026-11-02T00:00:00Z' })).toBe(false)
    expect(quarantined()).not.toBeNull()
    expect(verifyQuarantine({ favorites: [fav('f1'), fav('f2')], recents: [recent('r1', '2026-11-01T00:00:00Z')], updatedAt: '2026-11-02T00:00:00Z' })).toBe(true)
    expect(quarantined()).toBeNull()
  })
  it('an empty or broken old key is simply removed', () => {
    storage.set(LEGACY_KEY, 'garbage')
    claimLegacy()
    expect(storage.has(LEGACY_KEY)).toBe(false)
    expect(storage.has(QUARANTINE_KEY)).toBe(false)
  })
})

describe('owner and places change together', () => {
  it('while the new owner’s copy isn’t loaded, nothing shows — never the previous owner’s', () => {
    const state = { owner: 'user-a', snap: withFav('a') }
    expect(visibleSnapshot(state, 'user-a').favorites.map((f) => f.id)).toEqual(['a'])
    expect(visibleSnapshot(state, 'user-b').favorites).toEqual([])
    expect(visibleSnapshot(state, null).favorites).toEqual([])
  })
  it('a change made for an owner that is no longer current is dropped', () => {
    const state = { owner: 'user-b', snap: withFav('b') }
    expect(commitTo(state, 'user-a', () => ({ favorites: [] }), '2026-12-01T00:00:00Z')).toBe(state)
    const next = commitTo(state, 'user-b', (s) => ({ favorites: [...s.favorites, fav('c', 45)] }), '2026-12-01T00:00:00Z')
    expect(next.snap.favorites.map((f) => f.id)).toEqual(['b', 'c'])
    expect(next.snap.updatedAt).toBe('2026-12-01T00:00:00.000Z')
  })
  it('a change always moves the snapshot time forward, even with a clock behind the stored copy', () => {
    const state = { owner: 'user-a', snap: withFav('a', '2026-12-05T00:00:00.000Z') }
    const next = commitTo(state, 'user-a', () => ({ favorites: [] }), '2026-12-01T00:00:00Z')
    expect(next.snap.updatedAt).toBe('2026-12-05T00:00:00.001Z')
  })
})

describe('importing places saved while signed out', () => {
  it('offers only the guest copy, and nothing when it is empty', () => {
    expect(importable()).toBeNull()
    saveLocal(null, withFav('guest', '2026-11-01T00:00:00Z', 40))
    storage.set(QUARANTINE_KEY, JSON.stringify(withFav('old', '2026-10-01T00:00:00Z', 42)))
    expect(importable()?.favorites.map((f) => f.id)).toEqual(['guest'])
    clearImportable()
    expect(importable()).toBeNull()
    expect(quarantined()).not.toBeNull() // the import never touches the quarantine
  })
  it('adds only places the account doesn’t have (by id or spot), keeps recents newest first', () => {
    const account: Snapshot = { favorites: [fav('a', 40, -73)], recents: [recent('r1', '2026-11-03T00:00:00Z')], updatedAt: '2026-11-03T00:00:00Z' }
    const guest: Snapshot = {
      favorites: [fav('a', 1, 1), fav('same-spot', 40, -73), fav('new', 45, -70)],
      recents: [recent('r2', '2026-11-04T00:00:00Z', 42), recent('r1', '2026-11-01T00:00:00Z')],
      updatedAt: '2026-11-04T00:00:00Z',
    }
    const merged = mergeImport(account, guest)
    expect(merged.favorites.map((f) => f.id)).toEqual(['a', 'new'])
    expect(merged.recents.map((r) => r.id)).toEqual(['r2', 'r1'])
    expect(merged.favorites[0].latitude).toBe(40) // the account's own entry wins
  })
})

describe('tidying the sign-in redirect', () => {
  it('removes the PKCE code and OAuth errors but keeps the view', () => {
    expect(tidiedAuthURL('https://app.kovamaps.com/?place=40.7,-73.9&code=abc')).toBe('/?place=40.7%2C-73.9')
    expect(tidiedAuthURL('https://app.kovamaps.com/?error=access_denied&error_description=x')).toBe('/')
    expect(tidiedAuthURL('https://app.kovamaps.com/#')).toBe('/')
    expect(tidiedAuthURL('https://app.kovamaps.com/#access_token=x&refresh_token=y')).toBe('/')
    expect(tidiedAuthURL('https://app.kovamaps.com/?search=coffee')).toBeNull()
  })
})

describe('the first reconcile of a session (hydrate)', () => {
  const now = '2026-12-05T12:00:00Z'
  const server: Snapshot = { favorites: [fav('home'), fav('work', 41), fav('gym', 42)], recents: [recent('r1', '2026-11-30T00:00:00Z')], updatedAt: '2026-12-01T00:00:00Z' }

  it('a never-synced copy changed before the fetch finished adds to the server copy, never replaces it', async () => {
    const { hydrate } = await import('./sync')
    // New browser: the user saved one place (stamped now) before the server copy arrived.
    const local: Snapshot = { favorites: [fav('cafe', 43)], recents: [], updatedAt: '2026-12-05T11:59:00Z' }
    const { snap, push } = hydrate(local, server, false, now)
    expect(push).toBe(true)
    expect(snap.favorites.map((f) => f.id)).toEqual(['home', 'work', 'gym', 'cafe'])
    expect(snap.recents.map((r) => r.id)).toEqual(['r1'])
    expect(snap.updatedAt).toBe(now)
  })

  it('guest places imported before the fetch finished are added the same way', async () => {
    const { hydrate } = await import('./sync')
    const imported = mergeImport(empty('1970-01-01T00:00:00.000Z'), { favorites: [fav('guest', 44)], recents: [], updatedAt: '2026-12-05T11:00:00Z' })
    const { snap } = hydrate({ ...imported, updatedAt: '2026-12-05T11:59:00Z' }, server, false, now)
    expect(snap.favorites).toHaveLength(4)
  })

  it('a never-synced copy with nothing new takes the server copy as is, and pushes nothing', async () => {
    const { hydrate } = await import('./sync')
    const { snap, push } = hydrate({ favorites: [fav('home')], recents: [], updatedAt: '2026-12-05T11:59:00Z' }, server, false, now)
    expect(push).toBe(false)
    expect(snap).toBe(server)
  })

  it('a copy synced before is newest-wins, so a deletion sticks', async () => {
    const { hydrate } = await import('./sync')
    const deleted: Snapshot = { favorites: [fav('home')], recents: [], updatedAt: '2026-12-02T00:00:00Z' }
    const { snap, push } = hydrate(deleted, server, true, now)
    expect(snap).toBe(deleted)
    expect(push).toBe(true)
    expect(hydrate(empty('2026-11-01T00:00:00Z'), server, true, now)).toEqual({ snap: server, push: false })
  })

  it('no server copy yet: the local copy is pushed (creates it)', async () => {
    const { hydrate } = await import('./sync')
    const local = withFav('a')
    expect(hydrate(local, null, false, now)).toEqual({ snap: local, push: true })
  })

  it('sign-out forgets that the account was synced, so the next sign-in merges again', async () => {
    const { markSynced, wasSynced } = await import('./sync')
    markSynced('u1')
    expect(wasSynced('u1')).toBe(true)
    expect(wasSynced('u2')).toBe(false)
    forgetUser('u1')
    expect(wasSynced('u1')).toBe(false)
  })
})

describe('rebasing pending changes onto a newer server copy', () => {
  const base: Snapshot = { favorites: [fav('a'), fav('b')], recents: [], updatedAt: '2026-12-01T00:00:00.000Z' }
  it('keeps another device’s additions and deletions, and applies ours', () => {
    const local: Snapshot = { favorites: [fav('a'), fav('b'), fav('mine', 44)], recents: [], updatedAt: '2026-12-02T00:00:00.000Z' }
    const remote: Snapshot = { favorites: [fav('b'), fav('phone', 45)], recents: [], updatedAt: '2026-12-03T00:00:00.000Z' }
    const out = rebasePending(base, local, remote, '2026-12-02T12:00:00.000Z')
    expect(out.favorites.map((f) => f.id).sort()).toEqual(['b', 'mine', 'phone'])
    expect(out.updatedAt).toBe('2026-12-03T00:00:00.001Z')
  })
  it('a place we deleted stays deleted; one we edited wins', () => {
    const local: Snapshot = { favorites: [{ ...fav('b'), title: 'Renamed' }], recents: [], updatedAt: '2026-12-02T00:00:00.000Z' }
    const remote: Snapshot = { favorites: [fav('a'), fav('b'), fav('phone', 45)], recents: [], updatedAt: '2026-12-03T00:00:00.000Z' }
    const out = rebasePending(base, local, remote, '2026-12-04T00:00:00.000Z')
    expect(out.favorites.map((f) => [f.id, f.title])).toEqual([['b', 'Renamed'], ['phone', 'phone']])
    expect(out.updatedAt).toBe('2026-12-04T00:00:00.000Z')
  })
  it('without a recorded base nothing on the server is lost', () => {
    const local: Snapshot = { favorites: [fav('mine', 44)], recents: [], updatedAt: '2026-12-02T00:00:00.000Z' }
    const remote: Snapshot = { favorites: [fav('phone', 45)], recents: [], updatedAt: '2026-12-03T00:00:00.000Z' }
    expect(rebasePending(null, local, remote, '2026-12-04T00:00:00.000Z').favorites.map((f) => f.id).sort()).toEqual(['mine', 'phone'])
  })
  it('an unchanged server copy takes the pending copy as is, order included', () => {
    const local: Snapshot = { favorites: [fav('b'), fav('a')], recents: [], updatedAt: '2026-12-02T00:00:00.000Z' }
    const remote = { ...base, updatedAt: '2026-12-01T00:00:00+00:00' }
    expect(rebasePending(base, local, remote, '2026-12-02T00:00:01.000Z').favorites.map((f) => f.id)).toEqual(['b', 'a'])
  })
  it('a pending change keeps the base it was first made against, whichever tab adds to it', () => {
    const later = { ...base, favorites: [fav('a')], updatedAt: '2026-12-03T00:00:00.000Z' }
    savePending('user-a', withFav('x', '2026-12-04T00:00:00.000Z'), { base })
    // Another tab, whose last server copy is newer, adds to the same pending change.
    savePending('user-a', withFav('y', '2026-12-04T00:00:01.000Z'), { base: later })
    expect(loadPendingBase('user-a')).toEqual(base)
    // A rebase onto a server copy replaces it.
    savePending('user-a', withFav('z', '2026-12-05T00:00:00.000Z'), { base: later, replace: true })
    expect(loadPendingBase('user-a')).toEqual(later)
    expect(loadPendingBase('user-b')).toBeNull()
  })
  it('a base record that doesn’t belong to the pending copy is ignored', () => {
    savePending('user-a', withFav('x', '2026-12-04T00:00:00.000Z'), { base })
    storage.set('kova.pending.v2.user.user-a', JSON.stringify(withFav('other', '2026-12-04T09:00:00.000Z')))
    expect(loadPendingBase('user-a')).toBeNull()
  })
  it('the pending base leaves with the pending change and with sign-out', () => {
    const p = withFav('x', '2026-12-04T00:00:00.000Z')
    savePending('user-a', p, { base })
    clearPending('user-a', p)
    expect(storage.has('kova.pending-base.v2.user.user-a')).toBe(false)
    savePending('user-a', p, { base })
    storage.set('kova.sync-base.v2.user.user-a', JSON.stringify(base)) // the old shared key
    forgetUser('user-a')
    expect([...storage.keys()].filter((k) => k.includes('user-a'))).toEqual([])
  })
  it('a pending copy is cleared only by an identical pushed copy', () => {
    const snap = withFav('a', '2026-12-01T00:00:00.000Z')
    savePending('user-a', snap)
    clearPending('user-a', { ...snap, favorites: [fav('other')] })
    expect(loadPending('user-a')).not.toBeNull()
    clearPending('user-a', { ...snap })
    expect(loadPending('user-a')).toBeNull()
  })
})

describe('pushRemote', () => {
  type Call = [string, ...unknown[]]
  function fakeTable(rows: { updated_at: string }[] | null, error: unknown = null) {
    const calls: Call[] = []
    const chain = {
      upsert: (...a: unknown[]) => (calls.push(['upsert', ...a]), chain),
      update: (...a: unknown[]) => (calls.push(['update', ...a]), chain),
      eq: (...a: unknown[]) => (calls.push(['eq', ...a]), chain),
      select: (...a: unknown[]) => (calls.push(['select', ...a]), Promise.resolve({ data: rows, error })),
    }
    vi.spyOn(supabase, 'from').mockReturnValue(chain as never)
    return calls
  }
  const snap = withFav('a', '2026-12-02T00:00:00.000Z')
  it('updates only the version it reconciled, and accepts the echoed row', async () => {
    const calls = fakeTable([{ updated_at: '2026-12-02T00:00:00+00:00' }])
    await pushRemote('user-a', snap, '2026-12-01T00:00:00.123456+00:00')
    expect(calls.map((c) => c[0])).toEqual(['update', 'eq', 'eq', 'select'])
    expect(calls[2]).toEqual(['eq', 'updated_at', '2026-12-01T00:00:00.123456+00:00'])
  })
  it('a write the database skipped (no row back) is a conflict, not a success', async () => {
    fakeTable([])
    await expect(pushRemote('user-a', snap, '2026-12-01T00:00:00Z')).rejects.toBeInstanceOf(SyncConflict)
  })
  it('a first write only creates the row; an existing row makes it a conflict', async () => {
    const calls = fakeTable([])
    await expect(pushRemote('user-a', snap, null)).rejects.toBeInstanceOf(SyncConflict)
    expect(calls[0][0]).toBe('upsert')
    expect(calls[0][2]).toEqual({ ignoreDuplicates: true })
  })
  it('a row with another time is a conflict; a database error is passed on', async () => {
    fakeTable([{ updated_at: '2026-12-09T00:00:00Z' }])
    await expect(pushRemote('user-a', snap, '2026-12-01T00:00:00Z')).rejects.toBeInstanceOf(SyncConflict)
    fakeTable(null, { code: '40001', message: 'stale snapshot' })
    await expect(pushRemote('user-a', snap, '2026-12-01T00:00:00Z')).rejects.toBeInstanceOf(SyncConflict)
    fakeTable(null, { message: 'down' })
    await expect(pushRemote('user-a', snap, '2026-12-01T00:00:00Z')).rejects.toEqual({ message: 'down' })
  })
})

describe('a sign-out the user didn’t ask for', () => {
  const base: Snapshot = { favorites: [fav('a')], recents: [], updatedAt: '2026-12-01T00:00:00.000Z' }
  it('keeps the unsent change aside for the same account only, for 30 days', () => {
    const p = withFav('x', '2026-12-04T00:00:00.000Z')
    savePending('user-a', p, { base })
    holdPending('user-a', 1_000)
    forgetUser('user-a', { keepHeld: true })
    expect(loadPending('user-a')).toBeNull()
    expect(heldPending('user-b', 2_000)).toBeNull()
    expect(heldPending('user-a', 2_000)).toEqual({ pending: p, base })
    expect(heldPending('user-a', 1_000 + 31 * 86_400_000)).toBeNull()
    expect(heldPending('user-a', 2_000)).toBeNull() // the expired one was dropped
  })
  it('a sign-out the user asked for drops it; so does clearing it', () => {
    savePending('user-a', withFav('x'))
    holdPending('user-a')
    forgetUser('user-a')
    expect(heldPending('user-a')).toBeNull()
    savePending('user-a', withFav('x'))
    holdPending('user-a')
    clearHeld('user-a')
    expect(heldPending('user-a')).toBeNull()
  })
  it('a sign-out the user asked for is recognised for a minute, in any tab, without storing who', () => {
    expect(userSignedOut(10_000)).toBe(false)
    markUserSignOut(10_000)
    expect(userSignedOut(30_000)).toBe(true)
    expect(userSignedOut(80_000)).toBe(false)
    expect([...storage.values()].join()).toBe('10000')
  })
})
