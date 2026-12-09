import { describe, expect, it } from 'vitest'
import { favoriteFrom, reopenedPlace } from './favorites'
import {
  collapsingFavorites, distanceMeters, favoriteMatching, identityOf, isSameNamedPlace, mergingFavorites, newestPerPlace, places, starMatch,
} from './placeIdentity'
import { mergeImport, rebasePending, type ServerCopy, type Snapshot } from './sync'
import type { FavoritePlace, Place, RecentSearch } from './types'

// Mirrors the iOS Build 85 cases (WaypointTests/SecurityHardeningTests.swift, SyncMergeTests.swift):
// both apps sync one snapshot, so they must agree on what is one place.

let next = 0
const uid = () => `ID-${++next}`
const fav = (title: string, subtitle: string, latitude: number, longitude: number, extra: Partial<FavoritePlace> = {}): FavoritePlace =>
  ({ id: uid(), title, subtitle, latitude, longitude, ...extra })
const tap = (title: string, latitude: number, longitude: number, subtitle = ''): Place => ({ title, subtitle, latitude, longitude })
const same = (a: FavoritePlace, b: FavoritePlace) => isSameNamedPlace(identityOf(a), identityOf(b))
const ids = (list: { id: string }[]) => list.map((x) => x.id)
const idSet = (list: { id: string }[]) => new Set(ids(list))

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items]
  return items.flatMap((first, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [first, ...rest]))
}

const T = '2026-12-01T00:00:00.000Z'
const snap = (favorites: FavoritePlace[], recents: RecentSearch[] = []): Snapshot => ({ favorites, recents, updatedAt: T })
/** A sync merge: this browser's unsent `local` (made against an empty server copy, version 1) onto
 *  the server's newer `remote` (version 2), as syncAccount does after a conflict. */
function syncMerge(local: Snapshot, remote: Snapshot): Snapshot {
  const base: ServerCopy = { ...snap([]), version: 1 }
  return rebasePending(base, local, { ...remote, version: 2 } as ServerCopy, '2026-12-02T00:00:00.000Z')
}
/** The same with no known base (a new browser's first sync: add only). */
const firstSync = (local: Snapshot, remote: Snapshot) => rebasePending(null, local, remote, '2026-12-02T00:00:00.000Z')
const visits = (order: FavoritePlace[], sameIds = false): RecentSearch[] => order.map((f, i) => ({
  id: sameIds ? f.id : uid(), title: f.title, subtitle: f.subtitle, latitude: f.latitude, longitude: f.longitude,
  date: new Date(Date.parse(T) - i * 60_000).toISOString(),
}))

/** Two branches with one name 67 m apart, each with its street line and a custom name, and a copy
 *  saved from a map tap between them with no subtitle (~33 m from each). */
function branches() {
  const a = fav('Starbucks', '123 Main St', 40.75000, -73.98000, { customTitle: 'Morning coffee' })
  const b = fav('Starbucks', '', 40.75030, -73.98000)
  const c = fav('Starbucks', '456 Broadway', 40.75060, -73.98000, { customTitle: 'Office coffee' })
  return { a, b, c }
}

/** Three copies of one name and street line, 90 m apart in a row: A–B and B–C match, A–C (180 m) don't. */
const airportChain = () => ['Gate 10 coffee', 'Gate 20 coffee', 'Gate 30 coffee'].map((name, i) =>
  fav('Starbucks', '1 Airport Blvd', 28.43000 + i * 0.00081, -81.30000, { customTitle: name }))

describe('a dentist and a bank at one spot', () => {
  it('are two places to the star, a sync, an import and the recents (0 m, empty subtitles)', () => {
    const dentist = fav('Smile Dental', '', 40.75360, -73.98380)
    const bank = fav('Chase Bank', '', 40.75360, -73.98380)
    expect(same(dentist, bank)).toBe(false)
    expect(starMatch(identityOf(dentist), identityOf(bank))).toBeNull()
    const bankTap = tap('Chase Bank', 40.75360, -73.98380)
    expect(favoriteMatching([dentist], bankTap)).toBeUndefined()
    // Saving the bank keeps the dentist.
    const saved = [dentist, favoriteFrom(bankTap)]
    expect(saved.map((f) => f.title)).toEqual(['Smile Dental', 'Chase Bank'])
    expect(favoriteMatching(saved, bankTap)?.title).toBe('Chase Bank')
    expect(ids(collapsingFavorites([dentist, bank]))).toEqual([dentist.id, bank.id])
    expect(ids(syncMerge(snap([bank]), snap([dentist])).favorites)).toEqual([dentist.id, bank.id])
    expect(ids(firstSync(snap([bank]), snap([dentist])).favorites)).toEqual([dentist.id, bank.id])
    expect(ids(mergeImport(snap([dentist]), snap([bank])).favorites)).toEqual([dentist.id, bank.id])
    expect(newestPerPlace(visits([dentist, bank]), 30).map((r) => r.title)).toEqual(['Smile Dental', 'Chase Bank'])
  })
  it('a guest import never gives the bank’s Home to the dentist; the same name still carries it', () => {
    const dentist = fav('Smile Dental', 'Suite 200', 40.75360, -73.98380)
    const bank = fav('First Bank', 'Ground floor', 40.75360, -73.98380, { role: 'home' })
    const merged = mergingFavorites([dentist], [bank])
    expect(ids(merged)).toEqual([dentist.id, bank.id])
    expect(merged[0].role ?? null).toBeNull()
    expect(merged[1].role).toBe('home')
    const sameName = fav('Smile Dental', 'Suite 200', 40.75361, -73.98380, { role: 'home' })
    const carried = mergingFavorites([dentist], [sameName])
    expect(ids(carried)).toEqual([dentist.id])
    expect(carried[0].role).toBe('home')
  })
})

describe('a chain of copies reaching past 100 m', () => {
  it('stays whole in all six orders: collapse, sync, first sync, import and recents', () => {
    const chain = airportChain()
    const [a, b, c] = chain
    expect(distanceMeters(a, b)).toBeGreaterThan(89)
    expect(distanceMeters(a, b)).toBeLessThan(100)
    expect(same(a, b)).toBe(true)
    expect(same(b, c)).toBe(true)
    expect(same(a, c)).toBe(false)
    const all = idSet(chain)
    const names = new Set(chain.map((f) => f.customTitle))
    const orders = permutations(chain)
    expect(orders).toHaveLength(6)
    for (const order of orders) {
      const label = order.map((f) => f.customTitle).join(', ')
      const collapsed = collapsingFavorites(order)
      expect(ids(collapsed), `collapse: ${label}`).toEqual(ids(order)) // nothing dropped or moved
      expect(new Set(collapsed.map((f) => f.customTitle)), label).toEqual(names)
      for (const split of [1, 2]) {
        const local = snap(order.slice(0, split)), remote = snap(order.slice(split))
        const merged = syncMerge(local, remote).favorites
        expect(idSet(merged), `sync ${split}: ${label}`).toEqual(all)
        expect(new Set(merged.map((f) => f.customTitle)), `sync ${split}: ${label}`).toEqual(names)
        expect(idSet(firstSync(local, remote).favorites), `first sync ${split}: ${label}`).toEqual(all)
        expect(idSet(mergeImport(remote, local).favorites), `import ${split}: ${label}`).toEqual(all)
      }
      const recents = visits(order, true)
      expect(idSet(syncMerge(snap([], recents.slice(0, 1)), snap([], recents.slice(1))).recents), `recents sync: ${label}`).toEqual(all)
      expect(idSet(mergeImport(snap([], recents.slice(0, 1)), snap([], recents.slice(1))).recents), `recents import: ${label}`).toEqual(all)
    }
  })
  it('copies that all match (40 m end to end) collapse to the earliest in every order, keeping role and details', () => {
    const tight = airportChain().map((copy, i) => fav(copy.title, copy.subtitle, 28.43000 + i * 0.00018, copy.longitude, {
      id: copy.id, customTitle: i === 2 ? 'Gate 30 coffee' : null, emoji: i === 1 ? '☕️' : null, role: i === 2 ? 'work' : null,
    }))
    for (const order of permutations(tight)) {
      const collapsed = collapsingFavorites(order)
      expect(ids(collapsed)).toEqual([order[0].id])
      expect(collapsed[0].role).toBe('work')
      expect(collapsed[0].emoji).toBe('☕️')
      expect(collapsed[0].customTitle).toBe('Gate 30 coffee')
      const merged = syncMerge(snap(order.slice(1)), snap(order.slice(0, 1))).favorites
      expect(ids(merged)).toEqual([order[0].id]) // the server's copy is the earliest
      expect(merged[0].role).toBe('work')
      expect(ids(newestPerPlace(visits(order, true), 30))).toEqual([order[0].id]) // the newest visit
    }
  })
  it('groups only whole cliques; one id is one entry even inside a chain', () => {
    const chain = airportChain()
    expect(places(chain, (f) => f.id, same)).toEqual([[0], [1], [2]])
    expect(places([chain[0], chain[1]], (f) => f.id, same)).toEqual([[0, 1]])
    const again = { ...chain[2], colorHex: '#00FF00' }
    expect(places([...chain, again], (f) => f.id, same)).toEqual([[0], [1], [2, 3]])
    expect(places([], (f: FavoritePlace) => f.id, same)).toEqual([])
  })
})

describe('a copy with no subtitle between two branches', () => {
  it('never folds the branches together, in every order', () => {
    const { a, b, c } = branches()
    expect(same(a, b)).toBe(false)
    expect(same(b, c)).toBe(false)
    expect(same(a, c)).toBe(false)
    const all = new Set([a.id, b.id, c.id])
    for (const order of permutations([a, b, c])) {
      const label = order.map((f) => f.subtitle || '(none)').join(', ')
      const collapsed = collapsingFavorites(order)
      expect(idSet(collapsed), label).toEqual(all)
      expect(collapsed.find((f) => f.id === a.id)?.customTitle).toBe('Morning coffee')
      expect(collapsed.find((f) => f.id === c.id)?.customTitle).toBe('Office coffee')
      const merged = syncMerge(snap(order.slice(0, 1)), snap(order.slice(1))).favorites
      expect(idSet(merged), `sync ${label}`).toEqual(all)
      expect(merged.find((f) => f.id === c.id)?.customTitle).toBe('Office coffee')
      expect(idSet(mergeImport(snap(order.slice(0, 1)), snap(order.slice(1))).favorites), `import ${label}`).toEqual(all)
      const recents = visits(order)
      const synced = syncMerge(snap([], recents.slice(0, 1)), snap([], recents.slice(1))).recents
      expect(new Set(synced.map((r) => r.subtitle)), `recents ${label}`).toEqual(new Set(['123 Main St', '', '456 Broadway']))
      expect(mergeImport(snap([], recents.slice(0, 1)), snap([], recents.slice(1))).recents).toHaveLength(3)
    }
  })
  it('a map tap on the other branch (67 m) doesn’t light the star; within 30 m it does, and the nearest wins', () => {
    const { a, b } = branches()
    const otherBranch = tap('Starbucks', 40.75060, -73.98000)
    expect(favoriteMatching([a], otherBranch)).toBeUndefined()
    // Its star saves the other branch rather than unsaving A.
    const saved = [a, favoriteFrom(otherBranch)]
    expect(saved).toHaveLength(2)
    expect(favoriteMatching(saved, otherBranch)?.subtitle).toBe('')
    expect(favoriteMatching([a], tap('Starbucks', 40.75020, -73.98000))?.id).toBe(a.id) // ~22 m
    expect(favoriteMatching([a], tap('Starbucks', 40.75030, -73.98000))).toBeUndefined() // ~33 m
    const between = tap('Starbucks', 40.75025, -73.98000) // ~28 m from A, ~6 m from B
    expect(favoriteMatching([a, b], between)?.id).toBe(b.id)
    // Toggling removes only the matched id.
    const match = favoriteMatching([a, b], between)!
    expect(ids([a, b].filter((f) => f.id !== match.id))).toEqual([a.id])
    // Equal subtitles reach 100 m.
    expect(favoriteMatching([a], tap('Starbucks', 40.75060, -73.98000, '123 Main St'))?.id).toBe(a.id)
  })
})

describe('roles through a merge', () => {
  const office = (extra: Partial<FavoritePlace> = {}) => fav('Office', 'HQ', 40.70000, -74.00000, extra)
  it('a collapsed copy’s role moves to the kept one, never doubled; two roles keep two entries', () => {
    const mine = office()
    const theirs = office({ role: 'work' })
    const merged = syncMerge(snap([theirs]), snap([mine])).favorites
    expect(ids(merged)).toEqual([mine.id])
    expect(merged[0].role).toBe('work')
    // Another favorite already holds Work: the kept copy doesn't take a second one.
    const elsewhere = fav('Studio', 'Queens', 40.74, -73.92, { role: 'work' })
    const withWork = collapsingFavorites([mine, elsewhere, theirs])
    expect(withWork.filter((f) => f.role === 'work').map((f) => f.id)).toEqual([elsewhere.id])
    // Two copies holding different roles both stay.
    const home = office({ role: 'home' })
    const both = collapsingFavorites([home, theirs])
    expect(new Set(both.map((f) => f.role))).toEqual(new Set(['home', 'work']))
    // Two dropped copies each holding Work: one kept copy takes it, only once.
    const gym = fav('Gym', 'Queens', 40.74, -73.92)
    const gymThere = fav('Gym', 'Queens', 40.74, -73.92, { role: 'work' })
    const disputed = collapsingFavorites([mine, gym, theirs, gymThere])
    expect(ids(disputed)).toEqual([mine.id, gym.id])
    expect(disputed.filter((f) => f.role === 'work').map((f) => f.id)).toEqual([mine.id])
  })
  it('details the kept copy lacks are filled from the collapsed one; its own win', () => {
    const kept = office({ customTitle: 'Mine' })
    const dropped = office({ customTitle: 'Theirs', emoji: '💼', colorHex: '#00704A' })
    const [one] = collapsingFavorites([kept, dropped])
    expect(one).toMatchObject({ id: kept.id, customTitle: 'Mine', emoji: '💼', colorHex: '#00704A' })
  })
  it('a guest import: the same id holding another role is kept under a new id; a role held elsewhere is dropped', () => {
    const mine = fav('Smile Dental', 'Suite 200', 40.75360, -73.98380, { role: 'home' })
    const theirs = { ...mine, role: 'work' as const }
    const merged = mergingFavorites([mine], [theirs])
    expect(merged.map((f) => f.role)).toEqual(['home', 'work'])
    expect(merged[1].id).not.toBe(mine.id)
    const work = office({ role: 'work' })
    expect(ids(mergingFavorites([mine, work], [theirs]))).toEqual([mine.id, work.id])
  })
})

describe('the star', () => {
  it('a reopened favorite lights its star, even renamed, and unsaving it removes that favorite', () => {
    const saved = fav('Smile Dental', '123 Main St, New York', 40.75360, -73.98380, { customTitle: 'My dentist' })
    const reopened = reopenedPlace(saved)
    expect(reopened.subtitle).toBe(saved.subtitle)
    expect(favoriteMatching([saved], reopened)?.id).toBe(saved.id)
    expect([saved].filter((f) => f.id !== favoriteMatching([saved], reopened)!.id)).toEqual([])
    // From its recent too.
    const [recent] = visits([saved])
    expect(favoriteMatching([saved], recent)?.id).toBe(saved.id)
    // A saved address (from iOS) reopens as one, with its full address.
    const address = fav('100 Main St', '', 40.75000, -73.98000, { isAddress: true, address: '100 Main St, Springfield, NJ' })
    expect(reopenedPlace(address)).toMatchObject({ isAddress: true, address: '100 Main St, Springfield, NJ' })
    expect(favoriteMatching([address], reopenedPlace(address))?.id).toBe(address.id)
  })
  it('matches the same title within 10 m whatever the subtitles; not farther, nor another title', () => {
    const saved = fav('Smile Dental', 'Suite 200, 123 Main St', 40.75360, -73.98380)
    const shown = (title: string, latitude: number) => tap(title, latitude, -73.98380, '123 Main St, New York, NY 10018')
    expect(favoriteMatching([saved], shown('Smile Dental', 40.75366))?.id).toBe(saved.id) // ~7 m
    expect(favoriteMatching([saved], shown('Smile Dental', 40.75380))).toBeUndefined() // ~22 m
    expect(favoriteMatching([saved], shown('Chase Bank', 40.75360))).toBeUndefined()
    // A merge still needs equal subtitles.
    expect(same(saved, fav('Smile Dental', '123 Main St, New York, NY 10018', 40.75366, -73.98380))).toBe(false)
  })
  it('another name for an address needs the full addresses to agree, within 10 m', () => {
    const saved = identityOf({ title: '100 Main St', subtitle: '', latitude: 40.75, longitude: -73.98, isAddress: true, address: '100 Main St, Springfield, NJ' })
    expect(starMatch(saved, identityOf({ title: '102 Main St', subtitle: '', latitude: 40.75, longitude: -73.98, isAddress: true, address: '102 Main St, Springfield, NJ' }))).toBeNull()
    expect(starMatch(saved, identityOf({ title: '100 Main Street', subtitle: '', latitude: 40.75, longitude: -73.98, isAddress: true, address: null }))).not.toBeNull()
    expect(starMatch(saved, identityOf({ title: '100 Main Street', subtitle: '', latitude: 40.7502, longitude: -73.98, isAddress: true, address: null }))).toBeNull() // ~22 m
  })
  it('with no position on either side the names decide; with one only, never', () => {
    const unplaced = fav('Smile Dental', '', 0, 0)
    const unplacedSaved = fav('Smile Dental', '123 Main St, Orlando', 0, 0)
    expect(starMatch(identityOf(unplacedSaved), identityOf(unplaced))).toBeNull()
    expect(same(unplaced, unplacedSaved)).toBe(false)
    expect(same(unplacedSaved, fav('Smile Dental', '123 Main St, Orlando', 0, 0))).toBe(true)
    expect(same(unplacedSaved, fav('Smile Dental', '123 Main St, Orlando', 28.5, -81.4))).toBe(false)
  })
})
