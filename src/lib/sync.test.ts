import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LEGACY_KEY, QUARANTINE_KEY, claimLegacy, clearImportable, commitTo, discardQuarantine, forgetUser, importable, loadLocal, loadRecord, editLocal, saveGuest,
  localKey, mergeImport, mergeImportRecordingSpots, pushRemote, quarantined, rebasePending, SyncConflict, ClockAhead, SyncPaused, syncAccount, holdPending, heldPending, clearHeld, restoreHeld, sweepHeld, editGuest, importLanded,
  markUserSignOut, userSignedOut, sessionTag, resetClockSkew, listReadCount, setSessionCheck, endAccount, locked, heldOffer, HeldChanged, discardHeld, StorageFailed, syncNow, HELD_FOR_MS, verifyQuarantine, visibleSnapshot, type ServerCopy, type Snapshot, type SyncDeps,
} from './sync'
import { supabase, tidiedAuthURL } from './supabase'
import { kept } from './placeIdentity'
import { conflicting, passAnswers, takingGuestDetails, type PendingRemoval } from './guestImport'
import { displayTitle, type FavoritePlace } from './types'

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
    key: (i: number) => [...storage.keys()][i] ?? null,
    get length() { return storage.size },
  })
})

const ids = (s: Snapshot) => s.favorites.map((f) => f.id)
const addFav = (id: string, lat = 40) => (s: Snapshot) => ({ favorites: [...s.favorites, fav(id, lat)] })
const dropFav = (id: string) => (s: Snapshot) => ({ favorites: s.favorites.filter((f) => f.id !== id) })

describe('local copies are per account', () => {
  it('each account and the signed-out copy have their own key', async () => {
    await editLocal('user-a', addFav('a'))
    await editLocal('user-b', addFav('b'))
    await saveGuest(withFav('guest'))
    expect(ids(loadLocal('user-a'))).toEqual(['a'])
    expect(ids(loadLocal('user-b'))).toEqual(['b'])
    expect(ids(loadLocal(null))).toEqual(['guest'])
    expect(localKey('user-a')).not.toBe(localKey(null))
  })
  it('a missing or malformed copy reads as empty', () => {
    storage.set(localKey('user-a'), '{"v": 3, "local": {"favorites": "nope"}}')
    expect(loadLocal('user-a').favorites).toEqual([])
    expect(loadLocal('user-c').favorites).toEqual([])
  })
  it('signing out forgets that account’s copy, its unsent edits and any older keys', async () => {
    await editLocal('user-a', addFav('a'))
    storage.set('kova.sync-base.v2.user.user-a', '{}')
    forgetUser('user-a')
    expect(loadLocal('user-a').favorites).toEqual([])
    expect([...storage.keys()].filter((k) => k.includes('user-a'))).toEqual([])
  })
})

describe('one record per account, edited inside its lock', () => {
  it('edits from two tabs at once build on each other (read from storage, not a tab’s state)', async () => {
    await Promise.all([editLocal('user-a', addFav('x')), editLocal('user-a', addFav('y', 41))])
    const rec = loadRecord('user-a')
    expect(ids(rec.local).sort()).toEqual(['x', 'y'])
    expect(rec.rev).toBe(2)
    expect(rec.dirty).toBe(true)
  })
  it('an edit is stamped after both the last edit and the server copy, even with a slow clock', async () => {
    storage.set(localKey('user-a'), JSON.stringify({ v: 3, rev: 0, dirty: false, local: withFav('a', '2026-12-05T00:00:00.000Z'), base: { ...withFav('a', '2026-12-05T00:00:00.000Z'), version: 3 } }))
    const rec = await editLocal('user-a', dropFav('a'), Date.parse('2026-12-01T00:00:00Z'))
    expect(rec.local.updatedAt).toBe('2026-12-05T00:00:00.001Z')
  })
  it('an earlier build’s copy and unsent change become one record, and the old keys go', async () => {
    const base = { ...withFav('a', '2026-12-01T00:00:00.000Z') }
    const pending = { favorites: [fav('a'), fav('b', 41)], recents: [], updatedAt: '2026-12-02T00:00:00.000Z' }
    storage.set('kova.snapshot.v2.user.user-a', JSON.stringify(base))
    storage.set('kova.pending.v2.user.user-a', JSON.stringify(pending))
    storage.set('kova.pending-base.v2.user.user-a', JSON.stringify({ pendingAt: pending.updatedAt, base }))
    storage.set('kova.synced.v2.user.user-a', '1')
    const rec = loadRecord('user-a')
    expect(ids(rec.local)).toEqual(['a', 'b'])
    expect(rec.dirty).toBe(true)
    expect(rec.base).toEqual({ ...base, version: null }) // fetched again before any write
    // Reading writes nothing; the first (session-checked) write stores the record and drops the old keys.
    expect(storage.has(localKey('user-a'))).toBe(false)
    await editLocal('user-a', addFav('c', 42))
    expect([...storage.keys()].filter((k) => k.includes('user-a'))).toEqual([localKey('user-a')])
    expect(ids(loadRecord('user-a').local)).toEqual(['a', 'b', 'c'])
  })
  it('an earlier build’s copy never reconciled with the server is unsent, with no base (adds only)', () => {
    storage.set('kova.snapshot.v2.user.user-a', JSON.stringify(withFav('a')))
    expect(loadRecord('user-a')).toMatchObject({ dirty: true, base: null })
    storage.clear()
    storage.set('kova.snapshot.v2.user.user-b', JSON.stringify(withFav('a')))
    storage.set('kova.synced.v2.user.user-b', '1')
    expect(loadRecord('user-b')).toMatchObject({ dirty: false })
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
    storage.set(localKey('user-a'), JSON.stringify({ v: 3, rev: 0, dirty: false, local: withFav('mine'), base: null }))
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
  it('offers only the guest copy, and nothing when it is empty', async () => {
    expect(importable()).toBeNull()
    await saveGuest(withFav('guest', '2026-11-01T00:00:00Z', 40))
    storage.set(QUARANTINE_KEY, JSON.stringify(withFav('old', '2026-10-01T00:00:00Z', 42)))
    expect(importable()?.favorites.map((f) => f.id)).toEqual(['guest'])
    await clearImportable(importable()!)
    expect(importable()).toBeNull()
    expect(quarantined()).not.toBeNull() // the import never touches the quarantine
  })
  it('a signed-out edit changes the stored copy, not this tab’s older one', async () => {
    await saveGuest(withFav('mine', '2026-11-01T00:00:00Z', 40))
    // Another signed-out tab saved a place since this tab loaded.
    await saveGuest({ ...withFav('mine', '2026-11-01T00:00:00Z', 40), favorites: [fav('mine', 40), fav('theirs', 39)], updatedAt: '2026-11-02T00:00:00.000Z' })
    const snap = await editGuest(addFav('new', 38), Date.parse('2026-11-01T12:00:00Z'))
    expect(ids(snap)).toEqual(['mine', 'theirs', 'new'])
    expect(ids(loadLocal(null))).toEqual(['mine', 'theirs', 'new'])
    expect(snap.updatedAt).toBe('2026-11-02T00:00:00.001Z') // never older than what it replaced
  })
  it('with storage blocked or full, signed-out edits carry on in memory: a second save never wipes the first', async () => {
    const real = localStorage
    expect(loadLocal(null).favorites).toEqual([]) // read while storage works: nothing signed-out yet
    const blocked = () => { throw new DOMException('blocked', 'SecurityError') }
    vi.stubGlobal('localStorage', { ...real, getItem: blocked, setItem: blocked, removeItem: blocked })
    await editGuest(addFav('A', 40))
    const snap = await editGuest(addFav('B', 41))
    expect(ids(snap)).toEqual(['A', 'B'])
    expect(ids(loadLocal(null))).toEqual(['A', 'B'])
    // Full (reads work, writes throw): storage still holds the older copy, the tab keeps the newer one.
    vi.stubGlobal('localStorage', { ...real, setItem: () => { throw new DOMException('quota', 'QuotaExceededError') } })
    expect(ids(await editGuest(addFav('C', 42)))).toEqual(['A', 'B', 'C'])
    expect(storage.has('kova.snapshot.v2.guest')).toBe(false)
    // Storage working again: the next write stores the whole copy, and reads come from storage again.
    vi.stubGlobal('localStorage', real)
    expect(ids(await editGuest(addFav('D', 43)))).toEqual(['A', 'B', 'C', 'D'])
    expect(ids(JSON.parse(storage.get('kova.snapshot.v2.guest')!))).toEqual(['A', 'B', 'C', 'D'])
    storage.set('kova.snapshot.v2.guest', JSON.stringify(withFav('other-tab')))
    expect(ids(loadLocal(null))).toEqual(['other-tab'])
  })
  it('two signed-out tabs: edits this tab couldn’t store are merged by id onto another tab’s newer copy', async () => {
    const real = localStorage
    await saveGuest({ ...withFav('A', '2026-11-01T00:00:00.000Z', 40), favorites: [fav('A', 40), fav('gone', 44)] })
    expect(ids(loadLocal(null))).toEqual(['A', 'gone']) // this tab's read
    // Storage full for this tab: it saves B and removes "gone", in memory only.
    vi.stubGlobal('localStorage', { ...real, setItem: () => { throw new DOMException('quota', 'QuotaExceededError') } })
    await editGuest(addFav('B', 41))
    await editGuest(dropFav('gone'))
    // Meanwhile the other tab (whose writes work) saves C onto what it read.
    storage.set('kova.snapshot.v2.guest', JSON.stringify({ favorites: [fav('A', 40), fav('gone', 44), fav('C', 42)], recents: [], updatedAt: '2026-11-03T00:00:00.000Z' }))
    // This tab's next read takes the other tab's copy and re-applies its own unsaved changes.
    expect(ids(loadLocal(null))).toEqual(['A', 'C', 'B'])
    // Storage works again: the next edit stores everything, neither tab's places lost.
    vi.stubGlobal('localStorage', real)
    const snap = await editGuest(addFav('D', 43))
    expect(ids(snap)).toEqual(['A', 'C', 'B', 'D'])
    expect(ids(JSON.parse(storage.get('kova.snapshot.v2.guest')!))).toEqual(['A', 'C', 'B', 'D'])
    expect(Date.parse(snap.updatedAt)).toBeGreaterThan(Date.parse('2026-11-03T00:00:00.000Z'))
  })
  it('a tab that began with nothing stored keeps its memory-only places, even at another tab’s spot', async () => {
    const real = localStorage
    expect(loadLocal(null).favorites).toEqual([]) // nothing stored when this tab read
    vi.stubGlobal('localStorage', { ...real, setItem: () => { throw new DOMException('quota', 'QuotaExceededError') } })
    await editGuest(addFav('mine', 40))
    await editGuest((s) => ({ recents: [{ id: 'r1', title: 'r', subtitle: '', latitude: 1, longitude: 1, date: '2026-11-05T00:00:00.000Z' }], favorites: s.favorites }))
    // The other tab stores a different place at the same spot, and the same place under another id.
    storage.set('kova.snapshot.v2.guest', JSON.stringify({ favorites: [{ ...fav('theirs', 40), title: 'theirs' }], recents: [], updatedAt: '2026-11-03T00:00:00.000Z' }))
    expect(ids(loadLocal(null))).toEqual(['theirs', 'mine']) // same spot, not the same entry: both kept
    expect(loadLocal(null).recents.map((r) => r.id)).toEqual(['r1'])
    vi.stubGlobal('localStorage', real)
    await editGuest((s) => s)
    expect(ids(JSON.parse(storage.get('kova.snapshot.v2.guest')!))).toEqual(['theirs', 'mine'])
  })
  it('…but an identical entry under another id is not added twice', async () => {
    const real = localStorage
    expect(loadLocal(null).favorites).toEqual([])
    vi.stubGlobal('localStorage', { ...real, setItem: () => { throw new DOMException('quota', 'QuotaExceededError') } })
    await editGuest(addFav('mine', 40))
    storage.set('kova.snapshot.v2.guest', JSON.stringify({ favorites: [{ ...fav('mine', 40), id: 'copy' }], recents: [], updatedAt: '2026-11-03T00:00:00.000Z' }))
    // Same content except the id: only the stored one stays.
    const merged = ids(loadLocal(null))
    vi.stubGlobal('localStorage', real)
    await editGuest((s) => s)
    expect(merged).toEqual(['copy'])
  })
  it('an import counts as landed only when the server copy holds every imported place', () => {
    const incoming = withFav('g', '2026-11-01T00:00:00Z', 45)
    expect(importLanded(copy(['a'], '2026-12-01T00:00:00.000Z', 1), incoming)).toBe(false)
    expect(importLanded({ ...copy(['a'], '2026-12-01T00:00:00.000Z', 1), favorites: [fav('a', 41), fav('g', 45)] }, incoming)).toBe(true)
    // The same place under another id (merged, not duplicated) counts too; another name at the spot doesn't.
    expect(importLanded({ ...copy([], '2026-12-01T00:00:00.000Z', 1), favorites: [{ ...fav('other', 45), title: 'g' }] }, incoming)).toBe(true)
    expect(importLanded({ ...copy([], '2026-12-01T00:00:00.000Z', 1), favorites: [fav('other', 45)] }, incoming)).toBe(false)
  })
  it('a place another signed-out tab saves while the account write is queued survives the import', async () => {
    const shown = withFav('guest', '2026-11-01T00:00:00Z', 40)
    await saveGuest(shown)
    const incoming = importable()!
    // The import's account write waits behind another operation on the account.
    let release!: () => void
    const busy = locked('kova-local:user-a', () => new Promise<void>((r) => { release = r }))
    const imported = editLocal('user-a', (s) => mergeImport(s, incoming)).then(() => clearImportable(incoming))
    // Meanwhile a signed-out tab saves another place (its copy: the shown one plus the new place).
    await saveGuest({ ...shown, favorites: [...shown.favorites, fav('later', 39)], updatedAt: '2026-11-02T00:00:00.000Z' })
    release()
    await busy
    await imported
    expect(ids(loadLocal('user-a'))).toEqual(['guest'])
    expect(importable()?.favorites.map((f) => f.id)).toEqual(['later']) // only what was imported went
    // A guest write queued behind the clear lands after it, never undone by it.
    let hold!: () => void
    const guestBusy = locked('kova-guest', () => new Promise<void>((r) => { hold = r }))
    const clear = clearImportable(importable()!)
    const save = saveGuest(withFav('newest', '2026-11-03T00:00:00Z', 38))
    hold()
    await Promise.all([guestBusy, clear, save])
    expect(importable()?.favorites.map((f) => f.id)).toEqual(['newest'])
  })
  it('clears only the guest copies the account really holds (kept), as the app’s import does', async () => {
    await editLocal('user-a', () => ({ favorites: [
      { ...fav('cafe', 40, -73), title: 'Cafe', subtitle: 'Gate St' },
      { ...fav('gym', 41, -73), title: 'Gym', subtitle: 'Oak St', emoji: '🏋️' },
    ] }))
    await saveGuest({
      favorites: [
        { ...fav('g-cafe', 40.0003, -73), title: 'Cafe', subtitle: 'Gate St', customTitle: 'Gate 40' },
        { ...fav('g-gym', 41, -73), title: 'Gym', subtitle: 'Oak St', emoji: '💪' },
        { ...fav('g-new', 45, -70), title: 'Library', subtitle: 'Elm St' },
      ],
      recents: [], updatedAt: '2026-11-01T00:00:00Z',
    })
    const incoming = importable()!
    await editLocal('user-a', (s) => mergeImport(s, incoming))
    const account = loadLocal('user-a')
    expect(account.favorites.map((f) => f.id)).toEqual(['cafe', 'gym', 'g-new'])
    expect(account.favorites[0].customTitle).toBe('Gate 40') // a detail the account's copy lacked
    const held = kept(incoming, account.favorites, account.recents)
    await clearImportable({ ...incoming, ...held })
    // The gym's own emoji conflicts with the account's: it stays, and is offered again.
    expect(importable()?.favorites.map((f) => f.id)).toEqual(['g-gym'])
    // Everything held: the guest copy goes.
    await clearImportable({ ...importable()!, ...kept(importable()!, [{ ...account.favorites[1], emoji: '💪' }], []) })
    expect(importable()).toBeNull()
  })
  it('adds only places the account doesn’t have (by id or the strict place rule), keeps recents newest first', () => {
    const account: Snapshot = { favorites: [fav('a', 40, -73)], recents: [recent('r1', '2026-11-03T00:00:00Z')], updatedAt: '2026-11-03T00:00:00Z' }
    const guest: Snapshot = {
      favorites: [fav('a', 40.0002, -73), { ...fav('same-place', 40, -73), title: 'a' }, fav('other-name', 40, -73), fav('new', 45, -70)],
      recents: [recent('r2', '2026-11-04T00:00:00Z', 42), recent('r1', '2026-11-01T00:00:00Z')],
      updatedAt: '2026-11-04T00:00:00Z',
    }
    const merged = mergeImport(account, guest)
    expect(merged.favorites.map((f) => f.id)).toEqual(['a', 'other-name', 'new']) // another name at the spot is another place
    expect(merged.recents.map((r) => r.id)).toEqual(['r2', 'r1'])
    expect(merged.recents[1].date).toBe('2026-11-03T00:00:00Z') // one per place: its newest visit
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

const copy = (favs: string[], updatedAt: string, version: number | null): ServerCopy => ({ favorites: favs.map((id, i) => fav(id, 40 + i)), recents: [], updatedAt, version })

/** A fake server row with versions and the database's rules; `during` runs while a push is in flight. */
function fakeServer(initial: ServerCopy | null) {
  let row = initial
  const log: string[] = []
  let during: (() => Promise<void>) | null = null
  let refuse: Error[] = []
  const deps: SyncDeps = {
    current: () => true,
    fetch: async () => (log.push('fetch'), row && { ...row }),
    push: async (_id, snap, expected) => {
      log.push(`push@${expected}:${ids(snap).join('+')}`)
      if (during) {
        const d = during
        during = null
        await d()
      }
      const err = refuse.shift()
      if (err) throw err
      if ((row?.version ?? null) !== expected) throw new SyncConflict('changed')
      row = { ...snap, version: (row?.version ?? 0) + 1 }
      return { version: row.version!, updatedAt: snap.updatedAt }
    },
  }
  return {
    deps, log,
    get row() { return row },
    set row(r) { row = r },
    whilePushing(fn: () => Promise<void>) { during = fn },
    refuseWith(...errors: Error[]) { refuse = errors },
  }
}

describe('restored add-only entries while unsent', () => {
  beforeEach(() => resetClockSkew())
  it('restored add-only entries stay add-only through a conflict rebase', async () => {
    const server = fakeServer(copy(['a'], '2026-12-01T00:00:00.000Z', 1))
    await syncAccount('r', server.deps, { fetchFirst: true })
    storage.set('kova.held.v3.user.r', JSON.stringify({ v: 4, batches: [{ heldAt: Date.now() - 1_000, edits: { addOnly: true, favorites: { set: [fav('n1', 47), fav('n2', 48)], removed: [] }, recents: { set: [], removed: [] } } }] }))
    await restoreHeld('r', (await heldOffer('r'))!)
    expect(loadRecord('r').addOnly!.favorites.sort()).toEqual(['n1', 'n2'])
    // Before the push lands, another device writes 'n1' (its own version) and n2's place under its own id.
    server.row = { ...server.row!, favorites: [fav('a', 40), { ...fav('n1', 47), title: 'device n1' }, { ...fav('other', 48), title: 'n2' }], version: 2 }
    const rec = await syncAccount('r', server.deps)
    expect(server.row!.favorites.find((f) => f.id === 'n1')!.title).toBe('device n1') // not replaced
    expect(ids(server.row!).sort()).toEqual(['a', 'n1', 'other']) // n2 folded into the same place on the server
    expect(rec.addOnly).toBeUndefined() // landed: nothing add-only left
  })
  it('an add-only entry the user then edits is theirs, and is sent as edited', async () => {
    await editLocal('r2', addFav('x', 40))
    storage.set('kova.sync.v3.user.r2', JSON.stringify({ ...JSON.parse(storage.get('kova.sync.v3.user.r2')!), addOnly: { favorites: ['x'], recents: [] } }))
    await editLocal('r2', (s) => ({ favorites: s.favorites.map((f) => ({ ...f, title: 'renamed' })) }))
    expect(loadRecord('r2').addOnly).toEqual({ favorites: [], recents: [] })
  })
})

describe('syncing an account (syncAccount)', () => {
  beforeEach(() => resetClockSkew())
  it('a clean copy takes the server copy at the first sync, and sends nothing', async () => {
    const server = fakeServer(copy(['home', 'work'], '2026-12-01T00:00:00.000Z', 4))
    const rec = await syncAccount('u', server.deps, { fetchFirst: true })
    expect(ids(rec.local)).toEqual(['home', 'work'])
    expect(rec).toMatchObject({ dirty: false, base: { version: 4 } })
    expect(server.log).toEqual(['fetch'])
  })
  it('with no known base, unsent places only add to the server copy, never overwrite or remove', async () => {
    const server = fakeServer(copy(['home', 'work'], '2026-12-01T00:00:00.000Z', 4))
    // A new browser: the user renamed "home" (same id) and added a cafe before the first fetch.
    await editLocal('u', () => ({ favorites: [{ ...fav('home', 40), title: 'Mine' }, fav('cafe', 45)] }))
    const rec = await syncAccount('u', server.deps, { fetchFirst: true })
    expect(server.row!.favorites.map((f) => [f.id, f.title])).toEqual([['home', 'home'], ['work', 'work'], ['cafe', 'cafe']])
    expect(rec.dirty).toBe(false)
  })
  it('sends edits conditional on the base version, and the base becomes what landed', async () => {
    const server = fakeServer(copy(['a'], '2026-12-01T00:00:00.000Z', 1))
    await syncAccount('u', server.deps, { fetchFirst: true })
    await editLocal('u', addFav('b', 41))
    const rec = await syncAccount('u', server.deps)
    expect(server.log.at(-1)).toBe('push@1:a+b')
    expect(rec).toMatchObject({ dirty: false, base: { version: 2 } })
    expect(ids(rec.base!)).toEqual(['a', 'b'])
  })
  it('an edit made while a push is in flight stays unsent, against what landed, and goes next', async () => {
    const server = fakeServer(copy([], '2026-12-01T00:00:00.000Z', 1))
    await syncAccount('u', server.deps, { fetchFirst: true })
    await editLocal('u', addFav('x'))
    // Another tab removes the place just added while the push carrying it is in flight.
    server.whilePushing(async () => void (await editLocal('u', dropFav('x'))))
    const rec = await syncAccount('u', server.deps)
    expect(server.log.slice(1)).toEqual(['push@1:x', 'push@2:'])
    expect(server.row!.favorites).toEqual([])
    expect(rec.dirty).toBe(false)
  })
  it('the base moves to the pushed copy when a newer edit remains, so the next rebase keeps both', async () => {
    const server = fakeServer(copy(['a'], '2026-12-01T00:00:00.000Z', 1))
    await syncAccount('u', server.deps, { fetchFirst: true })
    await editLocal('u', addFav('b', 41))
    server.whilePushing(async () => void (await editLocal('u', addFav('c', 42))))
    const rec = await syncAccount('u', server.deps)
    expect(ids(rec.base!)).toEqual(['a', 'b', 'c'])
    expect(server.log.slice(1)).toEqual(['push@1:a+b', 'push@2:a+b+c'])
  })
  it('a conflict fetches the server copy, applies only our edits to it, and pushes again', async () => {
    const server = fakeServer(copy(['a', 'b'], '2026-12-01T00:00:00.000Z', 1))
    await syncAccount('u', server.deps, { fetchFirst: true })
    await editLocal('u', dropFav('a'))
    server.row = copy(['a', 'b', 'phone'], '2026-12-01T00:01:00.000Z', 2) // another device wrote
    const rec = await syncAccount('u', server.deps)
    expect(server.log.slice(1)).toEqual(['push@1:b', 'fetch', 'push@2:b+phone'])
    expect(ids(rec.local)).toEqual(['b', 'phone'])
    expect(Date.parse(rec.local.updatedAt)).toBeGreaterThan(Date.parse('2026-12-01T00:01:00.000Z'))
  })
  it('a clock more than 5 minutes fast is corrected from the database time and retried once', async () => {
    const server = fakeServer(copy(['a'], '2026-12-01T00:00:00.000Z', 1))
    await syncAccount('u', server.deps, { fetchFirst: true })
    await editLocal('u', addFav('b', 41), Date.parse('2026-12-01T09:00:00Z'))
    server.refuseWith(new ClockAhead(Date.parse('2026-12-01T00:30:00Z')))
    const rec = await syncAccount('u', server.deps)
    expect(rec.dirty).toBe(false)
    expect(server.row!.updatedAt).toBe('2026-12-01T00:30:00.000Z')
    expect(syncNow()).toBeLessThan(Date.now()) // later edits are stamped from the corrected clock
    await editLocal('u', addFav('c', 42), Date.parse('2026-12-01T09:00:00Z'))
    server.refuseWith(new ClockAhead(Date.parse('2026-12-01T00:30:00Z')), new ClockAhead(Date.parse('2026-12-01T00:30:00Z')))
    await expect(syncAccount('u', server.deps)).rejects.toBeInstanceOf(ClockAhead)
    expect(loadRecord('u').dirty).toBe(true) // kept, unsent
  })
  it('a refused time whose base copy is itself in the future reads the server copy again, then sends', async () => {
    const dbNow = Date.now()
    const future = new Date(dbNow + 9 * 3_600_000).toISOString()
    const server = fakeServer(copy(['a'], future, 1)) // stamped by a fast clock
    await syncAccount('u', server.deps, { fetchFirst: true })
    await editLocal('u', addFav('b', 41))
    // The database moved that row back to its own time (and moved its version on).
    server.row = { ...server.row!, updatedAt: new Date(dbNow).toISOString(), version: 2 }
    server.refuseWith(new ClockAhead(dbNow))
    const rec = await syncAccount('u', server.deps)
    expect(server.log.slice(1)).toEqual(['push@1:a+b', 'fetch', 'push@2:a+b'])
    expect(rec.dirty).toBe(false)
    expect(Date.parse(server.row!.updatedAt)).toBeLessThan(Date.parse(future)) // not stamped after the future copy
  })
  it('equal-content edits are not sent; endless conflicts end in a SyncConflict; a paused sync stops', async () => {
    const server = fakeServer(copy(['a'], '2026-12-01T00:00:00.000Z', 1))
    await syncAccount('u', server.deps, { fetchFirst: true })
    await editLocal('u', addFav('b', 41))
    server.refuseWith(...Array.from({ length: 10 }, () => new SyncConflict('x')))
    await expect(syncAccount('u', server.deps)).rejects.toBeInstanceOf(SyncConflict)
    await expect(syncAccount('u', { ...server.deps, current: () => false })).rejects.toBeInstanceOf(SyncPaused)
  })
})

const realNavigator = globalThis.navigator
/** As in a browser without Web Locks (Node itself has navigator.locks). */
function withoutWebLocks() {
  beforeEach(() => void vi.stubGlobal('navigator', {}))
  afterEach(() => void vi.stubGlobal('navigator', realNavigator))
}

describe('a browser without Web Locks: account data stays in this tab’s memory', () => {
  withoutWebLocks()
  it('edits, syncs and sign-outs work, and nothing of the account reaches localStorage', async () => {
    const server = fakeServer(copy(['a'], '2026-12-01T00:00:00.000Z', 1))
    await syncAccount('mem', server.deps, { fetchFirst: true })
    await editLocal('mem', addFav('b', 41))
    expect(ids(loadLocal('mem'))).toEqual(['a', 'b'])
    expect([...storage.keys()].filter((k) => k.includes('.user.'))).toEqual([])
    const rec = await syncAccount('mem', server.deps)
    expect(rec.dirty).toBe(false)
    expect(ids(server.row!)).toEqual(['a', 'b'])
    // An expiry keeps nothing (no held edits), and the account leaves memory.
    await editLocal('mem', addFav('c', 42))
    await endAccount('mem', { hold: true })
    expect(await heldOffer('mem')).toBeNull()
    expect(loadLocal('mem').favorites).toEqual([])
    expect([...storage.keys()].filter((k) => k.includes('.user.'))).toEqual([])
  })
  it('an earlier build’s copy left on disk is not read into the tab, and goes at sign-out', async () => {
    storage.set('kova.snapshot.v2.user.mem2', JSON.stringify(withFav('a')))
    expect(loadLocal('mem2').favorites).toEqual([])
    await endAccount('mem2', { hold: false })
    expect(storage.has('kova.snapshot.v2.user.mem2')).toBe(false)
  })
  it('held keys left on disk (from a browser update or an earlier build) are removed at startup', async () => {
    storage.set('kova.held.v3.user.left', JSON.stringify({ v: 4, batches: [{ heldAt: Date.now(), edits: {} }] }))
    await sweepHeld()
    expect(storage.has('kova.held.v3.user.left')).toBe(false)
  })
  it('the one-tab offer lock simply runs (there is only this tab’s copy)', async () => {
    expect(await locked('kova-held:m', () => 'ran', { ifAvailable: true })).toBe('ran')
  })
})

describe('a session that ends while a push or edit is in flight', () => {
  let signedIn = true
  beforeEach(() => {
    signedIn = true
    setSessionCheck((tag) => signedIn && tag === 's1')
  })
  it('a push that lands after sign-out never brings the account’s copy back', async () => {
    const server = fakeServer(copy(['a'], '2026-12-01T00:00:00.000Z', 1))
    const deps = { ...server.deps, session: 's1' }
    await syncAccount('u', deps, { fetchFirst: true })
    await editLocal('u', addFav('b', 41), undefined, 's1')
    // Sign-out (in any tab) happens while the push is waiting for its answer.
    server.whilePushing(async () => {
      signedIn = false
      await endAccount('u', { hold: false })
    })
    await expect(syncAccount('u', deps)).rejects.toBeInstanceOf(SyncPaused)
    expect([...storage.keys()].filter((k) => k.includes('.user.'))).toEqual([])
  })
  it('an earlier build’s copy is not migrated (written) for an ended session', async () => {
    storage.set('kova.snapshot.v2.user.u', JSON.stringify(withFav('a')))
    signedIn = false
    await expect(editLocal('u', addFav('x'), undefined, 's1')).rejects.toBeInstanceOf(SyncPaused)
    expect(storage.has(localKey('u'))).toBe(false)
  })
  it('an edit queued for an ended session, or with no session, writes nothing', async () => {
    signedIn = false
    await expect(editLocal('u', addFav('x'), undefined, 's1')).rejects.toBeInstanceOf(SyncPaused)
    signedIn = true
    await expect(editLocal('u', addFav('x'), undefined, '')).rejects.toBeInstanceOf(SyncPaused)
    await expect(editLocal('u', addFav('x'), undefined, 'another-session')).rejects.toBeInstanceOf(SyncPaused)
    expect(storage.size).toBe(0)
  })
  it('ending an account waits for an edit already holding the lock, then removes it too', async () => {
    const edit = editLocal('u', addFav('x'), undefined, 's1')
    const end = endAccount('u', { hold: true })
    await Promise.all([edit, end])
    expect(storage.has(localKey('u'))).toBe(false)
    expect(heldPending('u')).not.toBeNull() // held, since this end was not asked for
  })
})

describe('rebasing unsent edits onto a newer server copy', () => {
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
  it('without a recorded base nothing on the server is changed or lost: missing places are added', () => {
    // 'dupe' is the server's 'phone' saved again (same name and spot); 'bank' is another name there.
    const local: Snapshot = { favorites: [{ ...fav('phone', 45), title: 'Old name' }, fav('mine', 44), { ...fav('dupe', 45), title: 'phone', emoji: '☕️' }, { ...fav('bank', 45), title: 'bank' }], recents: [], updatedAt: '2026-12-02T00:00:00.000Z' }
    const remote: Snapshot = { favorites: [fav('phone', 45)], recents: [], updatedAt: '2026-12-03T00:00:00.000Z' }
    const out = rebasePending(null, local, remote, '2026-12-04T00:00:00.000Z')
    expect(out.favorites.map((f) => [f.id, f.title])).toEqual([['phone', 'phone'], ['mine', 'mine'], ['bank', 'bank']])
    expect(out.favorites[0].emoji).toBe('☕️') // the server's copy kept, filled from the folded one
  })
  it('an unchanged server copy (same version) takes the local copy as is, order included', () => {
    const local: Snapshot = { favorites: [fav('b'), fav('a')], recents: [], updatedAt: '2026-12-02T00:00:00.000Z' }
    expect(rebasePending({ ...base, version: 3 } as ServerCopy, local, { ...base, version: 3 } as ServerCopy, '2026-12-02T00:00:01.000Z').favorites.map((f) => f.id)).toEqual(['b', 'a'])
  })
})

describe('pushRemote', () => {
  type Call = [string, ...unknown[]]
  function fakeTable(rows: { updated_at: string; version?: number }[] | null, error: unknown = null) {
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
  it('updates only the version it reconciled, and returns the new version', async () => {
    const calls = fakeTable([{ updated_at: '2026-12-02T00:00:00+00:00', version: 8 }])
    expect(await pushRemote('user-a', snap, 7)).toEqual({ version: 8, updatedAt: '2026-12-02T00:00:00+00:00' })
    expect(calls.map((c) => c[0])).toEqual(['update', 'eq', 'eq', 'select'])
    expect(calls[2]).toEqual(['eq', 'version', 7])
    expect(calls[3]).toEqual(['select', 'updated_at, version'])
  })
  it('a write the database skipped (no row back) is a conflict, not a success', async () => {
    fakeTable([])
    await expect(pushRemote('user-a', snap, 7)).rejects.toBeInstanceOf(SyncConflict)
  })
  it('a first write only creates the row; an existing row makes it a conflict', async () => {
    const calls = fakeTable([])
    await expect(pushRemote('user-a', snap, null)).rejects.toBeInstanceOf(SyncConflict)
    expect(calls[0][0]).toBe('upsert')
    expect(calls[0][2]).toEqual({ ignoreDuplicates: true })
  })
  it('a write the database clamped (Tower’s touch trigger) is a conflict once, then clean, nothing lost, no loop', async () => {
    const server = fakeServer(copy(['a'], '2026-12-01T00:00:00.000Z', 1))
    await syncAccount('c', server.deps, { fetchFirst: true })
    await editLocal('c', addFav('w', 45))
    let pushes = 0
    let editDuringFirst = true
    const deps: SyncDeps = {
      ...server.deps,
      // The real pushRemote against a table that accepts the write but stamps its own time.
      push: async (id, sent, expected) => {
        pushes++
        const clamped = new Date(Date.parse(sent.updatedAt) - 1_234).toISOString()
        const version = server.row!.version! + 1
        server.row = { ...sent, updatedAt: clamped, version }
        fakeTable([{ updated_at: clamped, version }])
        if (editDuringFirst) {
          editDuringFirst = false
          await editLocal('c', addFav('during', 46)) // made while the clamped write is in flight
        }
        return pushRemote(id, sent, expected)
      },
    }
    const rec = await syncAccount('c', deps)
    expect(rec.dirty).toBe(false)
    expect(ids(rec.local).sort()).toEqual(['a', 'during', 'w'])
    expect(ids(server.row!).sort()).toEqual(['a', 'during', 'w'])
    expect(pushes).toBe(2) // the first write, then the edit made meanwhile; no loop
    expect(rec.base!.version).toBe(server.row!.version)
    expect(server.log.filter((l) => l === 'fetch')).toHaveLength(3) // first sync, then one refetch per clamped write
  })
  it('40001 and a row with another time are conflicts; 23514 names the database time; others pass on', async () => {
    fakeTable([{ updated_at: '2026-12-09T00:00:00Z', version: 2 }])
    await expect(pushRemote('user-a', snap, 1)).rejects.toBeInstanceOf(SyncConflict)
    fakeTable(null, { code: '40001', message: 'stale snapshot' })
    await expect(pushRemote('user-a', snap, 1)).rejects.toBeInstanceOf(SyncConflict)
    fakeTable(null, { code: '23514', message: 'future', details: 'server_time=2026-12-01T00:30:00.000Z' })
    await expect(pushRemote('user-a', snap, 1)).rejects.toMatchObject({ serverTime: Date.parse('2026-12-01T00:30:00.000Z') })
    fakeTable(null, { message: 'down' })
    await expect(pushRemote('user-a', snap, 1)).rejects.toEqual({ message: 'down' })
    // A 23514 without server_time= (Tower's size cap) is not a clock problem.
    const sizeCap = { code: '23514', message: 'sync snapshot too large', details: null }
    fakeTable(null, sizeCap)
    await expect(pushRemote('user-a', snap, 1)).rejects.toEqual(sizeCap)
    fakeTable(null, { code: '23514', message: 'future', details: 'server_time=garbage' })
    await expect(pushRemote('user-a', snap, 1)).rejects.not.toBeInstanceOf(ClockAhead)
  })
})

describe('a session that ended without the user asking', () => {
  const server = () => fakeServer(copy(['a', 'b'], '2026-12-01T00:00:00.000Z', 1))
  it('keeps only the unsent edits (not the account’s places), for the same account, for 48 hours', async () => {
    const s = server()
    await syncAccount('user-a', s.deps, { fetchFirst: true })
    await editLocal('user-a', (x) => ({ favorites: [...x.favorites.filter((f) => f.id !== 'a'), fav('new', 47)] }))
    holdPending('user-a', 1_000)
    forgetUser('user-a', { keepHeld: true })
    const held = storage.get('kova.held.v3.user.user-a')!
    expect(held).not.toContain('"b"') // an unchanged place is not kept
    expect(heldPending('user-b', 2_000)).toBeNull()
    expect(heldPending('user-a', 2_000)).toEqual({ addOnly: false, favorites: { set: [fav('new', 47)], removed: ['a'] }, recents: { set: [], removed: [] } })
    expect(heldPending('user-a', 1_000 + HELD_FOR_MS + 1)).toBeNull()
    expect(heldPending('user-a', 2_000)).not.toBeNull() // reading never prunes; the next hold (under the lock) does
    await editLocal('user-a', addFav('later', 50))
    holdPending('user-a', 1_000 + HELD_FOR_MS + 2)
    expect(JSON.parse(storage.get('kova.held.v3.user.user-a')!).batches.map((x: { heldAt: number }) => x.heldAt)).toEqual([1_000 + HELD_FOR_MS + 2])
  })
  it('restoring adds the held edits to the current copy, keeping what is unsent there too', async () => {
    const s = server()
    await syncAccount('user-a', s.deps, { fetchFirst: true })
    await editLocal('user-a', addFav('held', 47))
    holdPending('user-a')
    forgetUser('user-a', { keepHeld: true })
    await syncAccount('user-a', s.deps, { fetchFirst: true })
    await editLocal('user-a', addFav('fresh', 48)) // unsent in this session already
    const rec = await restoreHeld('user-a', (await heldOffer('user-a'))!)
    expect(ids(rec.local)).toEqual(['a', 'b', 'fresh', 'held'])
    expect(rec.dirty).toBe(true)
    expect(heldPending('user-a')).toBeNull()
  })
  it('a sign-out the user asked for drops it; so does clearing it; nothing unsent keeps nothing', async () => {
    await editLocal('user-a', addFav('x'))
    holdPending('user-a')
    forgetUser('user-a')
    expect(heldPending('user-a')).toBeNull()
    await editLocal('user-a', addFav('x'))
    holdPending('user-a')
    clearHeld('user-a')
    expect(heldPending('user-a')).toBeNull()
    holdPending('user-z')
    expect(storage.has('kova.held.v3.user.user-z')).toBe(false)
  })
  it('an earlier build’s held change moves to the new key with its original time; an expired one is dropped', async () => {
    const base = { ...withFav('a', '2026-12-01T00:00:00.000Z') }
    const pending = { favorites: [fav('a'), fav('new', 47)], recents: [], updatedAt: '2026-12-02T00:00:00.000Z' }
    storage.set('kova.held.v2.user.user-a', JSON.stringify({ heldAt: 1_000, pending, base }))
    await editLocal('user-a', addFav('z', 49)) // the record's own v2 migration leaves it alone
    expect(heldPending('user-a', 2_000)).toEqual({ addOnly: false, favorites: { set: [fav('new', 47)], removed: [] }, recents: { set: [], removed: [] } })
    expect(storage.has('kova.held.v2.user.user-a')).toBe(true) // reading never writes
    expect(heldPending('user-a', 1_000 + HELD_FOR_MS + 1)).toBeNull() // expires on its original clock
    // The next hold (inside the account lock) carries it into the new record, then drops the old key.
    holdPending('user-a', 3_000)
    expect(storage.has('kova.held.v2.user.user-a')).toBe(false)
    expect(JSON.parse(storage.get('kova.held.v3.user.user-a')!).batches.map((b: { heldAt: number }) => b.heldAt)).toEqual([1_000, 3_000])
  })
  it('a second expired session adds a batch; each batch expires 48 hours after its own time', async () => {
    const s = server()
    await syncAccount('user-a', s.deps, { fetchFirst: true })
    await editLocal('user-a', addFav('one', 47))
    holdPending('user-a', 1_000)
    forgetUser('user-a', { keepHeld: true })
    await syncAccount('user-a', s.deps, { fetchFirst: true })
    await editLocal('user-a', dropFav('a'))
    holdPending('user-a', 2_000 + HELD_FOR_MS / 2)
    const both = heldPending('user-a', 3_000 + HELD_FOR_MS / 2)!
    expect(both.favorites.set.map((f) => f.id)).toEqual(['one'])
    expect(both.favorites.removed).toEqual(['a'])
    // Past the first batch's 48 hours: only the second is left (the later hold didn't renew it).
    const later = heldPending('user-a', 1_000 + HELD_FOR_MS + 1)!
    expect(later.favorites.set).toEqual([])
    expect(later.favorites.removed).toEqual(['a'])
    expect(heldPending('user-a', 2_000 + HELD_FOR_MS * 1.5 + 1)).toBeNull()
  })
  it('an offer is a read-only snapshot; accepting or discarding it re-checks revision and expiry under the lock', async () => {
    await editLocal('user-a', addFav('one', 47))
    const t0 = Date.now()
    holdPending('user-a', t0)
    const before = storage.get('kova.held.v3.user.user-a')
    const offer = (await heldOffer('user-a', t0 + 1))!
    expect(storage.get('kova.held.v3.user.user-a')).toBe(before) // offering wrote nothing
    // Meanwhile another expired session added a batch: the answer to the old offer does nothing.
    await editLocal('user-a', addFav('two', 48))
    holdPending('user-a', t0 + 2)
    await expect(restoreHeld('user-a', offer)).rejects.toBeInstanceOf(HeldChanged)
    expect(await discardHeld('user-a', offer)).toBe(false)
    // An offer whose batch expired while the user was deciding is refused too.
    const fresh = (await heldOffer('user-a', t0 + 3))!
    await expect(restoreHeld('user-a', fresh, undefined, t0 + HELD_FOR_MS + 1)).rejects.toBeInstanceOf(HeldChanged)
    expect(heldPending('user-a', t0 + 3)).not.toBeNull()
    // Answered against what is held now, it applies and clears.
    expect(await discardHeld('user-a', (await heldOffer('user-a', t0 + 4))!, t0 + 4)).toBe(true)
    expect(heldPending('user-a', t0 + 4)).toBeNull()
  })
  it('a full storage is reported, and nothing the failed write would replace is removed', async () => {
    const realSet = localStorage.setItem
    const full = (prefix: string) => vi.stubGlobal('localStorage', { ...localStorage, setItem: (k: string, v: string) => { if (k.startsWith(prefix)) throw new DOMException('quota', 'QuotaExceededError'); realSet(k, v) } })
    // The record from an earlier build's keys: the old keys stay when the new record can't be stored.
    storage.set('kova.snapshot.v2.user.q', JSON.stringify(withFav('a')))
    full('kova.sync.v3.')
    await expect(editLocal('q', addFav('b', 41))).rejects.toBeInstanceOf(StorageFailed)
    expect(storage.has('kova.snapshot.v2.user.q')).toBe(true)
    // Held edits: a restore that can't store the merged copy leaves them held.
    storage.set('kova.held.v3.user.q', JSON.stringify({ v: 4, batches: [{ heldAt: Date.now(), edits: { addOnly: false, favorites: { set: [fav('h', 46)], removed: [] }, recents: { set: [], removed: [] } } }] }))
    await expect(restoreHeld('q', (await heldOffer('q'))!)).rejects.toBeInstanceOf(StorageFailed)
    expect(await heldOffer('q')).not.toBeNull()
    // An earlier build's held change stays when the new held record can't be stored.
    storage.set('kova.held.v2.user.q', JSON.stringify({ heldAt: Date.now(), pending: withFav('p', '2026-12-02T00:00:00.000Z'), base: null }))
    full('kova.held.v3.')
    expect(() => holdPending('q')).toThrow(StorageFailed)
    expect(storage.has('kova.held.v2.user.q')).toBe(true)
    // An expiry whose hold can't be stored, even after freeing the account's copy, still forgets the
    // account's places and reports the loss (never silent).
    storage.set('kova.snapshot.v2.user.q', JSON.stringify(withFav('a')))
    expect(await endAccount('q', { hold: true })).toEqual({ lost: true })
    expect(storage.has('kova.snapshot.v2.user.q')).toBe(false)
    expect(storage.has('kova.held.v2.user.q')).toBe(true)
  })
  it('an expiry with storage full frees the account’s copy and keeps only the unsent edits', async () => {
    const realSet = localStorage.setItem
    await editLocal('c', addFav('unsent', 45))
    // Full while the account's full copy is still stored; room once it goes.
    vi.stubGlobal('localStorage', { ...localStorage, setItem: (k: string, v: string) => { if (k.startsWith('kova.held.') && storage.has('kova.sync.v3.user.c')) throw new DOMException('quota', 'QuotaExceededError'); realSet(k, v) } })
    expect(await endAccount('c', { hold: true })).toEqual({ lost: false })
    expect(storage.has('kova.sync.v3.user.c')).toBe(false)
    expect(heldPending('c')!.favorites.set.map((f) => f.id)).toEqual(['unsent'])
  })
  it('merged held batches keep add-only per entry: a no-base batch never overwrites the server’s entries', async () => {
    const s = server()
    await syncAccount('user-a', s.deps, { fetchFirst: true }) // the account has 'a' and 'b'
    const now = Date.now()
    const plain = (set: ReturnType<typeof fav>[], removed: string[] = []) => ({ addOnly: false, favorites: { set, removed }, recents: { set: [], removed: [] } })
    const noBase = (set: ReturnType<typeof fav>[]) => ({ addOnly: true, favorites: { set, removed: [] }, recents: { set: [], removed: [] } })
    // Batch 1 had no base: its 'a' (other content) and a place at b's spot may only add.
    // Batch 2 was an ordinary edit: it renames nothing of the server's but adds 'n2'.
    const bSpot = loadLocal('user-a').favorites.find((f) => f.id === 'b')!
    storage.set('kova.held.v3.user.user-a', JSON.stringify({ v: 4, batches: [
      { heldAt: now - 2_000, edits: noBase([{ ...fav('a', 10), title: 'stale a' }, { ...fav('dup', 0), title: bSpot.title, latitude: bSpot.latitude, longitude: bSpot.longitude }, fav('n1', 11)]) },
      { heldAt: now - 1_000, edits: plain([fav('n2', 12)]) },
    ] }))
    const offer = (await heldOffer('user-a'))!
    expect(offer.edits.addOnly).toBe(false)
    expect(offer.edits.favorites.addOnly?.sort()).toEqual(['a', 'dup', 'n1'])
    const rec = await restoreHeld('user-a', offer)
    expect(rec.local.favorites.find((f) => f.id === 'a')!.title).not.toBe('stale a') // the server's 'a' kept
    expect(ids(rec.local).sort()).toEqual(['a', 'b', 'n1', 'n2']) // 'dup' (the same place as 'b') folded into it
  })
  it('a later ordinary edit of an add-only entry is applied normally', () => {
    const now = Date.now()
    storage.set('kova.held.v3.user.user-c', JSON.stringify({ v: 4, batches: [
      { heldAt: now - 2_000, edits: { addOnly: true, favorites: { set: [fav('x', 10)], removed: [] }, recents: { set: [], removed: [] } } },
      { heldAt: now - 1_000, edits: { addOnly: false, favorites: { set: [{ ...fav('x', 10), title: 'renamed' }], removed: [] }, recents: { set: [], removed: [] } } },
    ] }))
    expect(heldPending('user-c')!.favorites.addOnly).toEqual([])
  })
  it('the startup sweep drops expired batches and removes keys left empty, for accounts that never sign in again', async () => {
    const edits = (id: string) => ({ addOnly: true, favorites: { set: [fav(id, 40)], removed: [] }, recents: { set: [], removed: [] } })
    storage.set('kova.held.v3.user.gone', JSON.stringify({ v: 4, batches: [{ heldAt: 1_000, edits: edits('old') }] }))
    storage.set('kova.held.v2.user.gone2', JSON.stringify({ heldAt: 1_000, pending: withFav('p'), base: null }))
    storage.set('kova.held.v3.user.mixed', JSON.stringify({ v: 4, batches: [{ heldAt: 1_000, edits: edits('old') }, { heldAt: HELD_FOR_MS, edits: edits('new') }] }))
    const keep = JSON.stringify({ v: 4, batches: [{ heldAt: HELD_FOR_MS, edits: edits('fresh') }] })
    storage.set('kova.held.v3.user.fresh', keep)
    await sweepHeld(HELD_FOR_MS + 2_000)
    expect(storage.has('kova.held.v3.user.gone')).toBe(false)
    expect(storage.has('kova.held.v2.user.gone2')).toBe(false)
    expect(JSON.parse(storage.get('kova.held.v3.user.mixed')!).batches.map((x: { heldAt: number }) => x.heldAt)).toEqual([HELD_FOR_MS])
    expect(storage.get('kova.held.v3.user.fresh')).toBe(keep) // untouched
  })
  it('the sweep reads the time once the lock is its own: a batch another tab held meanwhile survives', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const t0 = Date.now()
      const edits = { addOnly: true, favorites: { set: [fav('x', 40)], removed: [] }, recents: { set: [], removed: [] } }
      storage.set('kova.held.v3.user.race', JSON.stringify({ v: 4, batches: [{ heldAt: t0, edits }] }))
      let release!: () => void
      const busy = locked('kova-local:race', () => new Promise<void>((r) => { release = r }))
      const sweep = sweepHeld()
      // Another tab, holding the lock, holds a new batch ten minutes later (well past the skew allowance).
      vi.setSystemTime(t0 + 10 * 60_000)
      await editLocal('race2', addFav('y', 41)) // unrelated account
      storage.set('kova.held.v3.user.race', JSON.stringify({ v: 4, batches: [{ heldAt: t0, edits }, { heldAt: t0 + 10 * 60_000, edits }] }))
      release()
      await Promise.all([busy, sweep])
      expect(JSON.parse(storage.get('kova.held.v3.user.race')!).batches).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })
  it('a batch stamped a little ahead (another tab’s clock) is fresh; far ahead, it is invalid', () => {
    const edits = { addOnly: true, favorites: { set: [fav('x', 40)], removed: [] }, recents: { set: [], removed: [] } }
    storage.set('kova.held.v3.user.skew', JSON.stringify({ v: 4, batches: [{ heldAt: 10_000 + 60_000, edits }] }))
    expect(heldPending('skew', 10_000)).not.toBeNull()
    storage.set('kova.held.v3.user.skew', JSON.stringify({ v: 4, batches: [{ heldAt: 10_000 + 6 * 60_000, edits }] }))
    expect(heldPending('skew', 10_000)).toBeNull()
  })
  it('the sweep waits for the account’s lock', async () => {
    storage.set('kova.held.v3.user.busy', JSON.stringify({ v: 4, batches: [{ heldAt: 1_000, edits: { addOnly: true, favorites: { set: [], removed: [] }, recents: { set: [], removed: [] } } }] }))
    let release!: () => void
    const busy = locked('kova-local:busy', () => new Promise<void>((r) => { release = r }))
    const sweep = sweepHeld(HELD_FOR_MS + 2_000)
    await Promise.resolve()
    expect(storage.has('kova.held.v3.user.busy')).toBe(true)
    release()
    await Promise.all([busy, sweep])
    expect(storage.has('kova.held.v3.user.busy')).toBe(false)
  })
  it('restore and discard read the time once the lock is theirs: an offer that expired while queued is refused', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await editLocal('t', addFav('h', 44))
      holdPending('t')
      const offer = (await heldOffer('t'))!
      let release!: () => void
      const busy = locked('kova-local:t', () => new Promise<void>((r) => { release = r }))
      const restore = restoreHeld('t', offer)
      const discard = discardHeld('t', offer)
      vi.setSystemTime(Date.now() + HELD_FOR_MS + 1) // expires while both wait for the lock
      release()
      await busy
      await expect(restore).rejects.toBeInstanceOf(HeldChanged)
      expect(await discard).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
  it('the offer is built from one read under the account lock: a hold in progress is included whole', async () => {
    await editLocal('o', addFav('first', 43))
    holdPending('o', 1_000)
    let release!: () => void
    const busy = locked('kova-local:o', () => new Promise<void>((r) => { release = r }))
    const pending = heldOffer('o', 2_000)
    // Another session's hold lands while the offer waits for the lock.
    await editLocal('o2', addFav('x', 42)) // unrelated account: not blocked
    storage.set('kova.held.v3.user.o', JSON.stringify({ v: 4, batches: [...JSON.parse(storage.get('kova.held.v3.user.o')!).batches, { heldAt: 1_500, edits: { addOnly: true, favorites: { set: [fav('second', 41)], removed: [] }, recents: { set: [], removed: [] } } }] }))
    release()
    await busy
    const offer = (await pending)!
    expect(offer.edits.favorites.set.map((f) => f.id).sort()).toEqual(['first', 'second'])
    expect(await discardHeld('o', offer, 2_000)).toBe(true)
  })
  it('a sign-out the user asked for names its session, is seen for a minute in any tab, and keeps no account id', () => {
    const tag = sessionTag('user-a', 'session-1')
    expect(userSignedOut(tag, 10_000)).toBe(false)
    markUserSignOut(tag, 10_000)
    expect(userSignedOut(tag, 30_000)).toBe(true)
    expect(userSignedOut(sessionTag('user-a', 'session-2'), 30_000)).toBe(false)
    expect(userSignedOut(sessionTag('user-b', 'session-1'), 30_000)).toBe(false)
    expect(userSignedOut(tag, 80_000)).toBe(false)
    expect([...storage.values()].join()).not.toContain('user-a')
  })
})

// iOS AccountIsolationTests.testUsingThePhonesVersionDuringASyncIsNotUndoneByThatSync (Build 85
// round 15, integration/build-85 at 0cbad91f).
describe('"Use this browser’s version" during a sync', () => {
  beforeEach(() => resetClockSkew())
  it('is not answered by the pass that read the record before it; the read after it takes the guest copy off', async () => {
    const accountCafe: FavoritePlace = { id: 'A', title: 'Cafe', subtitle: 'Gate St', latitude: 40.75, longitude: -73.98, customTitle: 'Work coffee' }
    const guestCafe: FavoritePlace = { id: 'G', title: 'Cafe', subtitle: 'Gate St', latitude: 40.75, longitude: -73.98, customTitle: 'Mom’s coffee' }
    const server = fakeServer({ favorites: [accountCafe], recents: [], updatedAt: '2026-12-01T00:00:00.000Z', version: 1 })
    await syncAccount('u', server.deps, { fetchFirst: true })
    const conflict = conflicting([guestCafe], loadRecord('u').local.favorites)
    expect(conflict).toEqual({ favorites: [guestCafe], accountNames: ['Work coffee'], spots: {} })

    // A pass with something to send reads the record, then waits on the server; the choice is made
    // and stored meanwhile.
    await editLocal('u', addFav('gym', 45))
    const sent: string[][] = []
    const readBefore = listReadCount()
    let pending: PendingRemoval | null = null
    const deps: SyncDeps = {
      ...server.deps,
      push: async (id, snap, expected) => {
        sent.push(snap.favorites.map((f) => f.customTitle ?? f.title))
        if (!pending) {
          await editLocal('u', (s) => ({ favorites: takingGuestDetails(s.favorites, conflict!.favorites) }))
          pending = { accountID: 'u', afterRead: listReadCount() }
        }
        return server.deps.push(id, snap, expected)
      },
    }
    const pass = await syncAccount('u', deps)
    // The first round read before the choice: it would not have answered for it.
    expect(sent[0]).toEqual(['Work coffee', 'gym'])
    expect(pending!.afterRead).toBe(readBefore + 1)
    expect(passAnswers(pending!, pending, 'u', { read: readBefore + 1 })).toBe(false)
    // It sent the choice in a round that read the record afterwards, and that read answers.
    expect(sent.at(-1)).toEqual(['Mom’s coffee', 'gym'])
    expect(pass.read).toBeGreaterThan(pending!.afterRead)
    expect(passAnswers(pending!, pending, 'u', pass)).toBe(true)
    expect(pass.dirty).toBe(false)
    expect(server.row!.favorites.find((f) => f.id === 'A')?.customTitle).toBe('Mom’s coffee')
    expect(kept({ favorites: [guestCafe], recents: [] }, pass.base!.favorites, []).favorites).toEqual([guestCafe]) // the guest copy comes off
    expect(conflicting([guestCafe], pass.base!.favorites)).toBeNull() // and the question doesn't come back
    // A sign-out or account change meanwhile clears the removal: nothing answers it.
    expect(passAnswers(pending!, null, 'u', pass)).toBe(false)
  })
  it('each read of the record is counted, and a pass reports its last', async () => {
    const server = fakeServer(copy(['a'], '2026-12-01T00:00:00.000Z', 1))
    const before = listReadCount()
    const first = await syncAccount('u', server.deps, { fetchFirst: true })
    expect(first.read).toBe(before + 1)
    await editLocal('u', addFav('b', 41))
    const second = await syncAccount('u', server.deps)
    expect(second.read).toBe(before + 2)
    expect(listReadCount()).toBe(before + 2)
  })
})

describe('iOS round 16: an ambiguous guest address through an import and a sync', () => {
  beforeEach(() => resetClockSkew())
  it('renames neither neighbour, offers nothing, and leaves the guest list (testAnAmbiguousGuestAddressRenamesNoNeighbourThroughASync)', async () => {
    const a102: FavoritePlace = { id: 'A102', title: '102 Main St', subtitle: '', latitude: 40.75360 + 7 / 111_000, longitude: -73.98380, isAddress: true, address: '102 Main St, Springfield, IL 62701' }
    const a100: FavoritePlace = { id: 'A100', title: '100 Main St', subtitle: '', latitude: 40.75360, longitude: -73.98380, isAddress: true, address: '100 Main St, Springfield, IL 62701' }
    const guestCopy: FavoritePlace = { id: 'G', title: '100 Main Street', subtitle: '', latitude: 40.75362, longitude: -73.98380, isAddress: true, address: null }
    await saveGuest({ favorites: [guestCopy], recents: [], updatedAt: '2026-11-01T00:00:00.000Z' })
    const server = fakeServer({ favorites: [a102, a100], recents: [], updatedAt: '2026-12-01T00:00:00.000Z', version: 1 })
    await syncAccount('u', server.deps, { fetchFirst: true })
    // The import, as App.importGuestPlaces runs it: merged and stored, synced, then only what the
    // account holds leaves the guest copy.
    const incoming = importable()!
    expect(incoming.favorites).toEqual([guestCopy])
    await editLocal('u', (s) => {
      const merged = mergeImport(s, incoming)
      return { favorites: merged.favorites, recents: merged.recents }
    })
    const pass = await syncAccount('u', server.deps)
    expect(pass.dirty).toBe(false)
    expect(server.row!.favorites.map((f) => f.id)).toEqual(['A102', 'A100', 'G']) // added as its own
    expect(server.row!.favorites.slice(0, 2).map(displayTitle)).toEqual(['102 Main St', '100 Main St']) // neither renamed
    expect(conflicting(incoming.favorites, pass.base!.favorites)).toBeNull() // no choice that names neither
    const held = kept(incoming, pass.base!.favorites, pass.base!.recents)
    expect(held.favorites).toEqual([guestCopy])
    await clearImportable({ ...incoming, favorites: held.favorites, recents: held.recents })
    expect(importable()).toBeNull() // the guest copy comes off, and nothing is offered at the next sign-in
  })
})

// iOS Build 85 round 17 (integration/build-85 at 4c5dd468): AccountIsolationTests
// testANeighboursFullAddressWaitsForTheChoiceThroughASync.
describe('iOS round 17: a neighbour’s full address through an import and a sync', () => {
  beforeEach(() => resetClockSkew())
  it('waits for the choice: the server never gets it from the import or "Keep account version" (testANeighboursFullAddressWaitsForTheChoiceThroughASync)', async () => {
    const full = '102 Main St, Springfield, IL 62701'
    for (const useGuest of [true, false]) {
      const u = useGuest ? 'u-guest' : 'u-account'
      const account100: FavoritePlace = { id: 'A100', title: '100 Main St', subtitle: '', latitude: 40.75360, longitude: -73.98380, isAddress: true, address: null }
      const guest102: FavoritePlace = { id: 'G102', title: '102 Main St', subtitle: '', latitude: 40.75360 + 7 / 111_000, longitude: -73.98380, isAddress: true, address: full }
      await saveGuest({ favorites: [guest102], recents: [], updatedAt: '2026-11-01T00:00:00.000Z' })
      const server = fakeServer({ favorites: [account100], recents: [], updatedAt: '2026-12-01T00:00:00.000Z', version: 1 })
      await syncAccount(u, server.deps, { fetchFirst: true })
      // The import, as App.importGuestPlaces runs it: merged and stored (recording the match), synced,
      // then only what the account holds leaves the guest copy, and the rest is asked about.
      const incoming = importable()!
      let spots = {}
      await editLocal(u, (s) => {
        const merged = mergeImportRecordingSpots(s, incoming)
        spots = merged.spots
        return { favorites: merged.snapshot.favorites, recents: merged.snapshot.recents }
      })
      expect(spots).toEqual({ G102: 'A100' })
      const pass = await syncAccount(u, server.deps)
      expect(pass.dirty).toBe(false)
      expect(server.row!.favorites).toEqual([account100]) // the import gives the server no neighbour's address
      expect(loadRecord(u).local.favorites).toEqual([account100])
      const held = kept(incoming, pass.base!.favorites, pass.base!.recents, spots)
      expect(held.favorites).toEqual([])
      await clearImportable({ ...incoming, favorites: held.favorites, recents: held.recents })
      const conflict = conflicting(incoming.favorites, pass.base!.favorites, spots)
      expect(conflict).toEqual({ favorites: [guest102], accountNames: ['100 Main St'], spots: { G102: 'A100' } })

      // The choice, as App.resolveConflict runs it.
      let leaving = conflict!.favorites
      if (useGuest) {
        await editLocal(u, (s) => ({ favorites: takingGuestDetails(s.favorites, conflict!.favorites, conflict!.spots) }))
        const after = await syncAccount(u, server.deps)
        expect(after.dirty).toBe(false)
        expect(server.row!.favorites.map((f) => f.id)).toEqual(['A100']) // nothing added
        expect(server.row!.favorites.map((f) => f.address)).toEqual([full]) // the person chose it
        expect(server.row!.favorites.map(displayTitle)).toEqual(['102 Main St'])
        leaving = kept({ favorites: conflict!.favorites, recents: [] }, after.base!.favorites, [], conflict!.spots).favorites
      } else {
        const after = await syncAccount(u, server.deps)
        expect(server.row!.favorites).toEqual([account100]) // the account's copy is unchanged
        expect(after.base!.favorites).toEqual([account100])
      }
      await clearImportable({ favorites: leaving, recents: [], updatedAt: importable()?.updatedAt ?? '' })
      expect(importable()).toBeNull() // either way it comes off
    }
  })
})
