import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LEGACY_KEY, QUARANTINE_KEY, claimLegacy, clearImportable, clearPending, commitTo, discardQuarantine, forgetUser, importable, loadLocal, loadPending,
  localKey, mergeImport, quarantined, reconcile, saveLocal, savePending, verifyQuarantine, visibleSnapshot, type Snapshot,
} from './sync'
import { tidiedAuthURL } from './supabase'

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
  it('signed in when first seen: it becomes that account’s copy (the old app had synced it)', () => {
    storage.set(LEGACY_KEY, JSON.stringify(withFav('old')))
    claimLegacy('user-a')
    expect(storage.has(LEGACY_KEY)).toBe(false)
    expect(loadLocal('user-a').favorites.map((f) => f.id)).toEqual(['old'])
    expect(loadLocal(null).favorites).toEqual([])
    expect(quarantined()).toBeNull()
  })
  it('signed out when first seen: quarantined, never shown, imported or offered except for removal', () => {
    storage.set(LEGACY_KEY, JSON.stringify(withFav('old')))
    claimLegacy(null)
    expect(storage.has(LEGACY_KEY)).toBe(false)
    expect(loadLocal(null).favorites).toEqual([])
    expect(loadLocal('user-a').favorites).toEqual([])
    expect(importable()).toBeNull() // not part of the guest import
    expect(quarantined()?.favorites.map((f) => f.id)).toEqual(['old'])
    discardQuarantine()
    expect(quarantined()).toBeNull()
  })
  it('an account that already has a copy doesn’t take the old key; it is quarantined', () => {
    saveLocal('user-a', withFav('mine'))
    storage.set(LEGACY_KEY, JSON.stringify(withFav('old')))
    claimLegacy('user-a')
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
    claimLegacy(null)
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
    expect(next.snap.updatedAt).toBe('2026-12-01T00:00:00Z')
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
