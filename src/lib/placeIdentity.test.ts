import { describe, expect, it } from 'vitest'
import { favoriteFrom, reopenedPlace } from './favorites'
import {
  backfillingAddress, collapsingFavorites, distanceMeters, favoriteMatching, identityOf, isSameNamedPlace, kept, mergingFavorites, newestPerPlace, oneFavoritePerRole,
  places, starMatch,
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

describe('distance on the WGS84 ellipsoid, as iOS measures it', () => {
  // CLLocation.distance(from:) on macOS (CoreLocation), for [lat1, lon1, lat2, lon2, metres].
  const reference: [number, number, number, number, number][] = [
    [40.7, -73.9, 40.700810810810815, -73.9, 90.039017],
    [40.7, -73.9, 40.7, -73.89880000000001, 101.417994],
    [40.7128, -74.006, 40.8075, -73.9626, 11136.596373],
    [0.0001, 0.0001, 0.0009, 0.0001, 88.459421],
    [0.5, 10.0, 0.5, 10.0009, 100.183752],
    [60.17, 24.94, 60.1708, 24.9415, 121.976630],
    [-33.8688, 151.2093, -33.8695, 151.2101, 107.273929],
    [78.22, 15.65, 78.2208, 15.6545, 136.026909],
    [28.5383, -81.43, 28.5383, -81.379, 4991.305843],
    [40.7536, -73.9838, 40.75362, -73.98381, 2.376112],
    [51.5, -0.12, 51.5006, -0.1194, 78.689786],
    [-54.8, -68.3, -54.8007, -68.3012, 109.671910],
    [35.0, 179.9995, 35.0, -179.9995, 91.288170],
    [89.9, 0.0, 89.9005, 45.0, 8527.467706],
    [19.43, -99.13, 19.4307, -99.1294, 99.873882],
    [40.0, -100.0, 40.0009, -100.0, 99.931177],
    [1.0, 1.0, 1.0, 1.0, 0],
  ]
  it('matches CLLocation to within a millimetre at 100 m', () => {
    for (const [lat1, lon1, lat2, lon2, metres] of reference) {
      const d = distanceMeters({ latitude: lat1, longitude: lon1 }, { latitude: lat2, longitude: lon2 })
      expect(Math.abs(d - metres), `${lat1},${lon1} → ${lat2},${lon2}`).toBeLessThan(Math.max(1e-3, metres * 1e-7))
    }
  })
  it('is symmetric and decides the 100 m limit as iOS does', () => {
    const a = { latitude: 40.0, longitude: -100.0 }
    const b = { latitude: 40.0009, longitude: -100.0 }
    expect(distanceMeters(a, b)).toBeCloseTo(distanceMeters(b, a), 9)
    // 99.93 m on the ellipsoid (a sphere says 100.08 m): one place by the strict rule, on both apps.
    expect(same(fav('Gym', 'Oak St', 40.0, -100.0), fav('Gym', 'Oak St', 40.0009, -100.0))).toBe(true)
  })
})

describe('titles, subtitles and addresses compare in Unicode NFC', () => {
  it('an "é" typed as one character or as e plus an accent is one place, and one star', () => {
    const composed = fav('Café Lumière', 'Rue de l’Église', 48.85, 2.35)
    const decomposed = fav('Café Lumière', 'Rue de l’Église', 48.85, 2.35)
    expect(same(composed, decomposed)).toBe(true)
    expect(ids(collapsingFavorites([composed, decomposed]))).toEqual([composed.id])
    expect(favoriteMatching([composed], tap('Café Lumière', 48.85, 2.35))?.id).toBe(composed.id)
    const home = fav('1 Rue Véron', '', 48.88, 2.33, { isAddress: true, address: '1 Rue Véron, Paris' })
    const again = fav('1 Rue Véron', '', 48.88, 2.33, { isAddress: true, address: '1 Rue Véron, Paris' })
    expect(same(home, again)).toBe(true)
  })
})

describe('a guest import’s skipped copies', () => {
  it('give the account’s copy the details it lacks, by id and by the strict rule; its own win', () => {
    const account = fav('Joe’s Coffee', 'Coffee shop', 40.70, -73.90, { emoji: '🍩' })
    const guest = fav('Joe’s Coffee', 'Coffee shop', 40.7002, -73.90, { customTitle: 'Mom’s coffee', emoji: '☕️', colorHex: '#00FF00' })
    const merged = mergingFavorites([account], [guest])
    expect(ids(merged)).toEqual([account.id])
    expect(merged[0]).toMatchObject({ customTitle: 'Mom’s coffee', emoji: '🍩', colorHex: '#00FF00', latitude: 40.70 })
    const byID = mergingFavorites([account], [{ ...account, customTitle: 'Renamed as a guest', emoji: '☕️' }])
    expect(byID).toHaveLength(1)
    expect(byID[0]).toMatchObject({ customTitle: 'Renamed as a guest', emoji: '🍩' })
  })
  it('an address skipped as renamed at one spot gives nothing, and stays on the guest list', () => {
    const a1 = fav('100 Main St', '', 40.75360, -73.98380, { isAddress: true, address: '100 Main St, Springfield, IL 62701' })
    const a2 = fav('100 Main Street', '', 40.75362, -73.98381, { isAddress: true, address: '100 Main St, Springfield, IL 62701', customTitle: 'Office' })
    const merged = mergingFavorites([a1], [a2])
    expect(ids(merged)).toEqual([a1.id])
    expect(merged[0].customTitle ?? null).toBeNull()
    expect(kept(snap([a2]), merged, []).favorites).toEqual([])
  })
})

describe('kept: what a guest import may take off the guest list', () => {
  it('a strict match comes off only when the account’s copy carries every detail the guest copy has', () => {
    const guest = fav('Joe’s Coffee', 'Coffee shop', 40.70, -73.90, { customTitle: 'Mom’s coffee' })
    const account = fav('Joe’s Coffee', 'Coffee shop', 40.7002, -73.90, { customTitle: 'Work coffee' })
    expect(kept(snap([guest]), [account], []).favorites).toEqual([])
    // Through the import: the account's name wins, so the guest copy stays.
    const merged = mergeImport(snap([account]), snap([guest]))
    expect(merged.favorites.map((f) => f.customTitle)).toEqual(['Work coffee'])
    expect(kept(snap([guest]), merged.favorites, []).favorites).toEqual([])
    expect(kept(snap([{ ...guest, customTitle: null, emoji: '☕️' }]), [{ ...account, customTitle: null, emoji: '🍩' }], []).favorites).toEqual([])
    expect(kept(snap([{ ...guest, customTitle: null, colorHex: '#00FF00' }]), [{ ...account, customTitle: null, colorHex: '#FF0000' }], []).favorites).toEqual([])
    // Details the import gave the account's copy, or the same ones, or none: it comes off.
    const filled = mergeImport(snap([{ ...account, customTitle: null }]), snap([guest])).favorites
    expect(filled[0].customTitle).toBe('Mom’s coffee')
    expect(kept(snap([guest]), filled, []).favorites).toEqual([guest])
    expect(kept(snap([guest]), [{ ...account, customTitle: 'Mom’s coffee', emoji: '🍩' }], []).favorites).toEqual([guest])
    expect(kept(snap([{ ...guest, customTitle: '' }]), [account], []).favorites).toHaveLength(1)
  })
  it('the exact place with the same details comes off whatever its id; a matching id alone isn’t enough', () => {
    const guest = fav('Gym', 'Gym St', 40.70, -73.90, { role: 'work' })
    expect(kept(snap([guest]), [{ ...guest, id: uid(), role: null }], []).favorites).toEqual([guest])
    expect(kept(snap([guest]), [{ ...guest, latitude: 40.7020 }], []).favorites).toEqual([])
    expect(kept(snap([guest]), [fav('Gym', 'Oak St', 40.70, -73.90)], []).favorites).toEqual([])
    expect(kept(snap([guest]), [fav('Gym', 'Gym St', 40.8075, -73.9626)], []).favorites).toEqual([])
  })
  it('a recent comes off only when the account holds its group: R10 at the end of a chain stays', () => {
    const visit = (metresNorth: number, minutesAgo: number, title = 'Joe’s Coffee'): RecentSearch => ({
      id: uid(), title, subtitle: 'Coffee shop', latitude: 40.70 + metresNorth / 111_000, longitude: -73.90,
      date: new Date(Date.parse(T) - minutesAgo * 60_000).toISOString(),
    })
    const r10 = visit(0, 100), r20 = visit(90, 20), r30 = visit(180, 30)
    const newer = Array.from({ length: 28 }, (_, i) => visit(0, i + 1, `Newer ${i}`))
    const merged = mergeImport(snap([], [...newer, r20, r30]), snap([], [r10])).recents
    expect(merged.some((r) => r.id === r10.id)).toBe(false) // three places; R10, the oldest, is past the 30
    expect(merged.some((r) => r.id === r20.id) && merged.some((r) => r.id === r30.id)).toBe(true)
    expect(kept(snap([], [r10]), [], merged).recents).toEqual([])
    // Without R30 the two visits are one place and the account keeps the newer: R10 comes off.
    const held = mergeImport(snap([], [...newer, r20]), snap([], [r10])).recents
    expect(held.some((r) => r.id === r10.id)).toBe(false)
    expect(kept(snap([], [r10]), [], held).recents).toEqual([r10])
    expect(kept(snap([], [r10]), [], [r20, r30, r10]).recents).toEqual([r10])
    // The same id 220 m off isn't this place.
    expect(kept(snap([], [r10]), [], [{ ...r10, latitude: 40.7020 }]).recents).toEqual([])
  })
})

describe('one favorite per role after a sync merge', () => {
  it('two devices making different favorites Home: the earliest keeps it, every favorite stays', () => {
    const office = fav('Office', 'HQ', 40.70, -74.00)
    const flat = fav('Flat', 'Elm St', 40.72, -73.95)
    // Both synced without a role; the iPad made the office Home, this browser (offline) the flat.
    const base: ServerCopy = { ...snap([office, flat]), version: 1 }
    const remote = { ...snap([{ ...office, role: 'home' as const }, flat]), version: 2 }
    const local = snap([office, { ...flat, role: 'home' }])
    const merged = rebasePending(base, local, remote, '2026-12-02T00:00:00.000Z')
    expect(ids(merged.favorites)).toEqual([office.id, flat.id])
    expect(merged.favorites.map((f) => f.role ?? null)).toEqual(['home', null])
    expect(oneFavoritePerRole([{ ...flat, role: 'home' }, { ...office, role: 'home' }, fav('W', 'x', 1, 1, { role: 'work' })]).map((f) => f.role ?? null))
      .toEqual(['home', null, 'work'])
  })
})

describe('an address the web saved before isAddress existed', () => {
  // Saved from a Mapbox address result by an earlier web build: no isAddress, no address.
  const fifth = { title: '350 5th Ave', subtitle: '350 5th Ave, New York, NY 10118', latitude: 40.74844, longitude: -73.98566 }
  const result: Place = { ...fifth, isAddress: true, address: '350 5th Ave, New York, NY 10118, United States' }
  const legacy = () => fav(fifth.title, fifth.subtitle, fifth.latitude, fifth.longitude, { customTitle: 'Office' })

  it('lights the star for the same address result, under the same title only', () => {
    const old = legacy()
    expect(identityOf(old).kindUnknown).toBe(true)
    expect(favoriteMatching([old], result)?.id).toBe(old.id)
    // A map tap on the building (its own subtitle), 20 m off: the address reach, as for an address.
    expect(favoriteMatching([old], { title: fifth.title, subtitle: 'New York, NY 10118', latitude: 40.74862, longitude: -73.98566, isAddress: true, address: null })?.id).toBe(old.id)
    // Another name at the spot never matches a favorite of unknown kind.
    expect(favoriteMatching([old], { ...result, title: '350 Fifth Avenue' })).toBeUndefined()
    // Nor does the same title 150 m away.
    expect(favoriteMatching([old], { ...result, latitude: 40.74979 })).toBeUndefined()
    // A business of unknown kind still matches business results as before.
    const cafe = fav('Joe’s Coffee', '9 Main St', 40.7, -73.9)
    expect(favoriteMatching([cafe], tap('Joe’s Coffee', 40.70005, -73.9))?.id).toBe(cafe.id)
    // An address saved as one never matches a business result.
    expect(favoriteMatching([{ ...old, isAddress: true }], { ...fifth })).toBeUndefined()
  })

  it('is written as the address it is when edited from that result: the same title and subtitle within 10 m', () => {
    const old = legacy()
    const other = fav('Joe’s Coffee', '9 Main St', 40.7, -73.9)
    const filled = backfillingAddress([other, old], result, old.id)!
    expect(filled[0]).toBe(other)
    expect(filled[1]).toEqual({ ...old, isAddress: true, address: result.address })
    // Only the favorite acted on: an edit to another favorite leaves this one alone.
    expect(backfillingAddress([other, old], result, other.id)).toBeNull()
    expect(backfillingAddress([other, old], result, 'gone')).toBeNull()
    // Nothing to do: already filled, not an address result, another title or subtitle, or 15 m away.
    expect(backfillingAddress(filled, result, old.id)).toBeNull()
    expect(backfillingAddress([old], { ...fifth }, old.id)).toBeNull()
    expect(backfillingAddress([old], { ...result, title: '352 5th Ave' }, old.id)).toBeNull()
    expect(backfillingAddress([old], { ...result, subtitle: 'New York, NY 10118' }, old.id)).toBeNull()
    expect(backfillingAddress([old], { ...result, latitude: 40.74858 }, old.id)).toBeNull()
    const nowhere = fav(fifth.title, fifth.subtitle, 0, 0)
    expect(backfillingAddress([nowhere], { ...result, latitude: 0, longitude: 0 }, nowhere.id)).toBeNull()
    // An address saved as one (or carrying its own address) is never rewritten.
    const saved = { ...old, isAddress: true, address: 'Elsewhere' }
    expect(backfillingAddress([saved], result, saved.id)).toBeNull()
  })

  it('never turns a business named after its street line into an address', () => {
    // iOS saves every business without isAddress, as the web does: of unknown kind like an old web
    // address, but with the business's own subtitle, never Mapbox's place_formatted.
    const tower = fav('432 Park Avenue', 'Residential tower · Midtown', 40.76164, -73.97197, { customTitle: 'Aunt’s' })
    const towerAddress: Place = {
      title: '432 Park Avenue', subtitle: '432 Park Avenue, New York, NY 10022', latitude: 40.76169, longitude: -73.97197,
      isAddress: true, address: '432 Park Avenue, New York, NY 10022, United States',
    }
    expect(backfillingAddress([tower], towerAddress, tower.id)).toBeNull()
    // The review's repro: an iPhone Work favorite and Mapbox's address result 6 m away.
    const rock = fav('30 Rockefeller Plaza', 'Office building · Midtown', 40.75874, -73.97870, { role: 'work' })
    const rockAddress: Place = {
      title: '30 Rockefeller Plaza', subtitle: '30 Rockefeller Plaza, New York, NY 10112', latitude: 40.75879, longitude: -73.97872,
      isAddress: true, address: '30 Rockefeller Plaza, New York, NY 10112, United States',
    }
    expect(distanceMeters(rock, rockAddress)).toBeLessThan(10)
    expect(backfillingAddress([rock], rockAddress, rock.id)).toBeNull()

    // Review L2: a POI the web saves under its street line, whose subtitle is Mapbox's full address
    // (as an address result's is), within 10 m of the address result. Written as a business
    // (`isAddress: false`), it is a known kind and never backfilled.
    const parkPOI: Place = { title: '432 Park Avenue', subtitle: '432 Park Avenue, New York, NY 10022', latitude: 40.76164, longitude: -73.97197, kind: 'building' }
    const saved = favoriteFrom(parkPOI, 'POI')
    expect(saved.isAddress).toBe(false)
    expect(identityOf(saved).kindUnknown).toBeUndefined()
    expect(distanceMeters(saved, towerAddress)).toBeLessThan(10)
    expect(backfillingAddress([saved], towerAddress, saved.id)).toBeNull()
    // The same save from before this change (no kind written) still is: the gap this closes.
    const { isAddress: _unwritten, ...older } = saved
    expect(backfillingAddress([older], towerAddress, older.id)?.[0].isAddress).toBe(true)
    // `false` reads as iOS reads it: not an address, by the strict rule and the star alike.
    expect(identityOf(saved).isAddress).toBe(identityOf(older).isAddress)
    expect(favoriteMatching([saved], towerAddress)).toBeUndefined() // a business never lights an address's star
    expect(favoriteMatching([saved], parkPOI)?.id).toBe('POI')
    // An address result is still saved as one.
    expect(favoriteFrom(towerAddress, 'ADDR')).toMatchObject({ isAddress: true, address: towerAddress.address })
    // So the business result still lights its star, and starring it saves no duplicate.
    expect(favoriteMatching([rock], { title: rock.title, subtitle: rock.subtitle, latitude: rock.latitude, longitude: rock.longitude })?.id).toBe(rock.id)
  })

  it('then merges with a duplicate saved since by the strict rule, here and on iOS', () => {
    const old = legacy()
    const duplicate = favoriteFrom(result, uid())
    // Before: two kinds, two places (iOS reads a missing isAddress as false too).
    expect(same(old, duplicate)).toBe(false)
    expect(collapsingFavorites([old, duplicate])).toHaveLength(2)
    const [filled] = backfillingAddress([old], result, old.id)!
    // iOS's PlaceIdentity.isSameNamedPlace compares isAddress == true, title, subtitle, address and
    // 100 m: all now equal, as written to the snapshot.
    expect(JSON.parse(JSON.stringify(filled))).toMatchObject({ isAddress: true, address: duplicate.address, title: duplicate.title, subtitle: duplicate.subtitle })
    expect(same(filled, duplicate)).toBe(true)
    expect(collapsingFavorites([filled, duplicate])).toEqual([filled])
    // Through a sync: this browser's backfill onto a server copy holding the duplicate.
    expect(syncMerge(snap([filled]), snap([filled, duplicate])).favorites).toEqual([filled])
  })
})
